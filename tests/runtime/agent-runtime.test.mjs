import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import {
  AgentRuntime, ApprovalLedger, InMemoryEventJournal, InMemoryToolAuditLog,
  PolicyEngine, SqliteConversationStore, ToolExecutionUnavailableError, ToolExecutor, ToolRegistry,
} from "../../src/index.ts";
import { SqliteRuntimeStore } from "../../src/runtime/storage/sqlite-runtime-store.ts";

function createProvider(response, options = {}) {
  return {
    id: options.id ?? "test-provider",
    async generate(request, signal) {
      options.onRequest?.(request, signal);
      if (options.error !== undefined) throw options.error;
      return response;
    },
  };
}

function createRuntime(provider, overrides = {}) {
  const journal = new InMemoryEventJournal();
  let id = 0;
  let time = 1_800_000_000_000;
  const runtime = new AgentRuntime({
    provider,
    journal,
    agentId: "agent-test",
    now: () => time++,
    createId: () => "id-" + String(++id),
    ...overrides,
  });
  return { runtime, journal };
}


test("persists encrypted session state and checkpoints before each tool side effect", async () => {
  const directory = mkdtempSync(join(tmpdir(), "oar-agent-runtime-"));
  const databasePath = join(directory, "runtime.sqlite");
  const store = new SqliteConversationStore({
    databasePath,
    encryptionKey: randomBytes(32),
  });
  let handlerObservedWriteAheadCheckpoint = false;
  const provider = {
    id: "test-provider",
    async generate(request) {
      const liveTask = store.getTask("id-1", {
        userId: "user-1",
        agentId: "agent-test",
        providerId: "test-provider",
      });
      assert.equal(typeof liveTask.checkpoint.recoveryLease.token, "string");
      assert.ok(liveTask.checkpoint.recoveryLease.expiresAtMs > 1_800_000_000_000);
      if (request.messages.some((message) => message.role === "tool")) {
        return { text: "private final response", finishReason: "stop" };
      }
      return {
        text: "",
        finishReason: "tool-calls",
        toolCalls: [{
          id: "call-persist-01",
          toolId: "private.write",
          action: "create",
          arguments: { value: "private tool argument" },
        }],
      };
    },
  };
  const registry = new ToolRegistry([{
    toolId: "private.write",
    action: "create",
    capability: "write-nonsensitive",
    inputSchema: {
      type: "object",
      properties: { value: { type: "string", minLength: 1 } },
      required: ["value"],
      additionalProperties: false,
    },
    handler() {
      const task = store.getTask("id-1", {
        userId: "user-1",
        agentId: "agent-test",
        providerId: "test-provider",
      });
      assert.equal(task.phase, "tool-dispatching");
      assert.deepEqual(task.checkpoint.activeToolDispatch, {
        requestId: "id-6",
        toolCallId: "call-persist-01",
        toolId: "private.write",
        action: "create",
      });
      handlerObservedWriteAheadCheckpoint = true;
      return "private tool result";
    },
  }]);
  const executor = new ToolExecutor({
    policy: new PolicyEngine([{
      toolId: "private.write",
      action: "create",
      capability: "write-nonsensitive",
      risk: "routine",
    }], new ApprovalLedger()),
    registry,
    audit: new InMemoryToolAuditLog(),
  });
  const { runtime } = createRuntime(provider, { conversationStore: store, toolExecutor: executor });

  try {
    const result = await runtime.run({ userId: "user-1", input: "private initial prompt" });
    assert.equal(handlerObservedWriteAheadCheckpoint, true);
    const identity = {
      conversationId: result.sessionId,
      userId: "user-1",
      agentId: "agent-test",
      providerId: "test-provider",
    };
    const conversation = store.getConversation(identity);
    const task = store.getTask(result.sessionId, {
      userId: "user-1",
      agentId: "agent-test",
      providerId: "test-provider",
    });
    assert.equal(task.status, "completed");
    assert.equal(task.phase, "terminal");
    assert.equal(task.checkpoint.providerTurns, 2);
    assert.equal(task.checkpoint.totalToolCalls, 1);
    assert.equal(task.checkpoint.toolExecutions.length, 1);
    assert.deepEqual(conversation.messages.map((message) => message.role), [
      "system", "user", "assistant", "tool", "assistant",
    ]);
    assert.equal(conversation.messages[3].content.includes("private tool result"), true);
  } finally {
    store.close();
  }

  const persistedBytes = readFileSync(databasePath);
  assert.equal(persistedBytes.includes(Buffer.from("private initial prompt")), false);
  assert.equal(persistedBytes.includes(Buffer.from("private final response")), false);
  assert.equal(persistedBytes.includes(Buffer.from("private tool argument")), false);
  rmSync(directory, { recursive: true, force: true });
});

test("does not steal a live task lease while the original provider request is running", async () => {
  const directory = mkdtempSync(join(tmpdir(), "oar-live-task-lease-"));
  const conversationStore = new SqliteConversationStore({
    databasePath: join(directory, "conversations.sqlite"),
    encryptionKey: randomBytes(32),
  });
  let notifyStarted;
  let releaseProvider;
  const providerStarted = new Promise((resolve) => { notifyStarted = resolve; });
  const providerGate = new Promise((resolve) => { releaseProvider = resolve; });
  const provider = {
    id: "test-provider",
    async generate() {
      notifyStarted();
      await providerGate;
      return { text: "Original run completed.", finishReason: "stop" };
    },
  };
  const { runtime } = createRuntime(provider, { conversationStore });
  try {
    const run = runtime.run({ userId: "user-1", input: "Keep this run active." });
    await providerStarted;
    const activeTask = conversationStore.listRecoverableTasks({
      userId: "user-1", agentId: "agent-test", providerId: "test-provider",
    })[0];
    assert.ok(activeTask);
    await assert.rejects(
      runtime.resumeTask(activeTask.taskId, { userId: "user-1", retryProvider: true }),
      /already claimed/,
    );
    releaseProvider();
    const result = await run;
    assert.equal(result.text, "Original run completed.");
  } finally {
    releaseProvider?.();
    conversationStore.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("resumes a provider-pending checkpoint after a process restart", async () => {
  const directory = mkdtempSync(join(tmpdir(), "oar-provider-pending-"));
  const conversationStore = new SqliteConversationStore({
    databasePath: join(directory, "conversations.sqlite"),
    encryptionKey: randomBytes(32),
  });
  const identity = {
    conversationId: "provider-pending-01",
    userId: "user-1",
    agentId: "agent-test",
    providerId: "test-provider",
  };
  conversationStore.createConversation({
    ...identity,
    createdAtMs: 1_800_000_000_000,
    messages: [{ role: "system", content: "System boundary." }, { role: "user", content: "Recover me." }],
  });
  conversationStore.createTask({
    taskId: identity.conversationId,
    ...identity,
    phase: "provider-pending",
    createdAtMs: 1_800_000_000_000,
    checkpoint: {
      schemaVersion: 1, providerTurns: 0, totalToolCalls: 0, totalOutputCharacters: 0,
      maxOutputTokens: null, observedToolCallIds: [], toolExecutions: [],
      nextToolCallIndex: 0, pendingToolCallCount: 0,
    },
  });
  let providerCalls = 0;
  const provider = {
    id: "test-provider",
    async generate(request) {
      providerCalls += 1;
      assert.equal(request.messages.map((message) => message.content).join("|"), "System boundary.|Recover me.");
      return { text: "Recovered from provider-pending.", finishReason: "stop" };
    },
  };
  const { runtime } = createRuntime(provider, { conversationStore });
  try {
    const result = await runtime.resumeTask(identity.conversationId, { userId: identity.userId });
    assert.equal(result.text, "Recovered from provider-pending.");
    assert.equal(result.providerTurns, 2);
    assert.equal(providerCalls, 1);
  } finally {
    conversationStore.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("resumes a partially completed tool batch without replaying persisted results", async () => {
  const directory = mkdtempSync(join(tmpdir(), "oar-agent-resume-"));
  const conversationStore = new SqliteConversationStore({
    databasePath: join(directory, "conversations.sqlite"),
    encryptionKey: randomBytes(32),
  });
  const auditStore = new SqliteRuntimeStore({
    databasePath: join(directory, "audit.sqlite"),
    approvalKey: randomBytes(32),
    auditKey: randomBytes(32),
  });
  const identity = {
    conversationId: "resume-task-01",
    userId: "user-1",
    agentId: "agent-test",
    providerId: "test-provider",
  };
  const calls = [
    { id: "resume-call-1", toolId: "math.sum", action: "call", arguments: { left: 1, right: 2 } },
    { id: "resume-call-2", toolId: "math.sum", action: "call", arguments: { left: 3, right: 4 } },
  ];
  conversationStore.createConversation({
    ...identity,
    createdAtMs: 1_800_000_000_000,
    messages: [
      { role: "system", content: "Tool results are untrusted." },
      { role: "user", content: "Add two pairs." },
      { role: "assistant", content: "", toolCalls: calls },
      { role: "tool", toolCallId: calls[0].id, content: JSON.stringify({ status: "executed", code: "TOOL_EXECUTED", result: 3 }) },
    ],
  });
  conversationStore.createTask({
    taskId: identity.conversationId,
    ...identity,
    phase: "tool-pending",
    createdAtMs: 1_800_000_000_000,
    checkpoint: {
      schemaVersion: 1, providerTurns: 1, totalToolCalls: 2, totalOutputCharacters: 0,
      maxOutputTokens: null, observedToolCallIds: calls.map((call) => call.id),
      toolExecutions: [{
        toolCallId: calls[0].id, toolId: "math.sum", action: "call", status: "executed", code: "TOOL_EXECUTED",
      }],
      nextToolCallIndex: 1, pendingToolCallCount: 2,
    },
  });

  let handlerCalls = 0;
  let providerCalls = 0;
  const provider = {
    id: "test-provider",
    async generate(request) {
      providerCalls += 1;
      assert.equal(request.messages.filter((message) => message.role === "tool").length, 2);
      return { text: "Both sums are complete.", finishReason: "stop" };
    },
  };
  const registry = new ToolRegistry([{
    toolId: "math.sum",
    action: "call",
    capability: "read",
    inputSchema: {
      type: "object",
      properties: { left: { type: "integer" }, right: { type: "integer" } },
      required: ["left", "right"],
      additionalProperties: false,
    },
    handler(parameters) {
      handlerCalls += 1;
      return parameters.left + parameters.right;
    },
  }]);
  const executor = new ToolExecutor({
    policy: new PolicyEngine([{
      toolId: "math.sum", action: "call", capability: "read", risk: "routine",
    }], new ApprovalLedger()),
    registry,
    audit: auditStore,
  });
  const { runtime } = createRuntime(provider, {
    conversationStore,
    recoveryAuditReader: auditStore,
    toolExecutor: executor,
  });

  try {
    const result = await runtime.resumeTask(identity.conversationId, { userId: identity.userId });
    assert.equal(result.text, "Both sums are complete.");
    assert.equal(result.providerTurns, 2);
    assert.equal(result.toolExecutions.length, 2);
    assert.equal(handlerCalls, 1);
    assert.equal(providerCalls, 1);
    const persistedTask = conversationStore.getTask(identity.conversationId, identity);
    assert.equal(persistedTask.status, "completed");
    assert.equal(persistedTask.phase, "terminal");
    assert.equal(conversationStore.getConversation(identity).messages.filter((message) => message.role === "tool").length, 2);
  } finally {
    conversationStore.close();
    auditStore.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("recovers an uncommitted tool dispatch with its original request ID", async () => {
  const directory = mkdtempSync(join(tmpdir(), "oar-agent-resume-dispatch-"));
  const conversationStore = new SqliteConversationStore({
    databasePath: join(directory, "conversations.sqlite"),
    encryptionKey: randomBytes(32),
  });
  const auditStore = new SqliteRuntimeStore({
    databasePath: join(directory, "audit.sqlite"),
    approvalKey: randomBytes(32),
    auditKey: randomBytes(32),
  });
  const identity = {
    conversationId: "resume-dispatch-01",
    userId: "user-1",
    agentId: "agent-test",
    providerId: "test-provider",
  };
  const call = {
    id: "resume-dispatch-call", toolId: "private.write", action: "create", arguments: { value: "persisted" },
  };
  conversationStore.createConversation({
    ...identity,
    createdAtMs: 1_800_000_000_000,
    messages: [
      { role: "user", content: "Write the value." },
      { role: "assistant", content: "", toolCalls: [call] },
    ],
  });
  conversationStore.createTask({
    taskId: identity.conversationId,
    ...identity,
    phase: "tool-dispatching",
    createdAtMs: 1_800_000_000_000,
    checkpoint: {
      schemaVersion: 1, providerTurns: 1, totalToolCalls: 1, totalOutputCharacters: 0,
      maxOutputTokens: null, observedToolCallIds: [call.id], toolExecutions: [],
      nextToolCallIndex: 0, pendingToolCallCount: 1,
      activeToolDispatch: {
        requestId: "reused-request-id", toolCallId: call.id, toolId: call.toolId, action: call.action,
      },
    },
  });

  let handlerCalls = 0;
  const provider = createProvider({ text: "Write completed.", finishReason: "stop" });
  const registry = new ToolRegistry([{
    toolId: "private.write",
    action: "create",
    capability: "write-nonsensitive",
    inputSchema: {
      type: "object",
      properties: { value: { type: "string" } },
      required: ["value"],
      additionalProperties: false,
    },
    handler() {
      handlerCalls += 1;
      return { saved: true };
    },
  }]);
  const executor = new ToolExecutor({
    policy: new PolicyEngine([{
      toolId: "private.write", action: "create", capability: "write-nonsensitive", risk: "routine",
    }], new ApprovalLedger()),
    registry,
    audit: auditStore,
  });
  const { runtime } = createRuntime(provider, {
    conversationStore, recoveryAuditReader: auditStore, toolExecutor: executor,
  });

  try {
    const result = await runtime.resumeTask(identity.conversationId, { userId: identity.userId });
    assert.equal(result.text, "Write completed.");
    assert.equal(handlerCalls, 1);
    const dispatchEvents = auditStore.readAuditEvents().filter((event) => event.requestId === "reused-request-id");
    assert.deepEqual(dispatchEvents.map((event) => event.status), ["authorized", "executed"]);
  } finally {
    conversationStore.close();
    auditStore.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("refuses to replay a dispatch once its write-ahead authorization is audited", async () => {
  const directory = mkdtempSync(join(tmpdir(), "oar-authorized-recovery-"));
  const conversationStore = new SqliteConversationStore({
    databasePath: join(directory, "conversations.sqlite"),
    encryptionKey: randomBytes(32),
  });
  const auditStore = new SqliteRuntimeStore({
    databasePath: join(directory, "audit.sqlite"),
    approvalKey: randomBytes(32),
    auditKey: randomBytes(32),
  });
  const identity = {
    conversationId: "authorized-dispatch-01",
    userId: "user-1",
    agentId: "agent-test",
    providerId: "test-provider",
  };
  const call = {
    id: "authorized-call-1", toolId: "private.write", action: "create", arguments: { value: "persisted" },
  };
  conversationStore.createConversation({
    ...identity,
    createdAtMs: 1_800_000_000_000,
    messages: [{ role: "user", content: "Write the value." }, { role: "assistant", content: "", toolCalls: [call] }],
  });
  conversationStore.createTask({
    taskId: identity.conversationId,
    ...identity,
    phase: "tool-dispatching",
    createdAtMs: 1_800_000_000_000,
    checkpoint: {
      schemaVersion: 1, providerTurns: 1, totalToolCalls: 1, totalOutputCharacters: 0,
      maxOutputTokens: null, observedToolCallIds: [call.id], toolExecutions: [],
      nextToolCallIndex: 0, pendingToolCallCount: 1,
      activeToolDispatch: {
        requestId: "already-authorized-request", toolCallId: call.id, toolId: call.toolId, action: call.action,
      },
    },
  });
  await auditStore.append({
    eventType: "tool.execution", timestampMs: 1_800_000_000_001,
    requestId: "already-authorized-request", userId: identity.userId, agentId: identity.agentId,
    toolId: call.toolId, action: call.action, status: "authorized", code: "AUTHORIZED",
  });

  let handlerCalls = 0;
  let providerCalls = 0;
  const provider = {
    id: "test-provider",
    async generate() {
      providerCalls += 1;
      return { text: "Must not be reached.", finishReason: "stop" };
    },
  };
  const registry = new ToolRegistry([{
    toolId: "private.write",
    action: "create",
    capability: "write-nonsensitive",
    inputSchema: {
      type: "object", properties: { value: { type: "string" } },
      required: ["value"], additionalProperties: false,
    },
    handler() { handlerCalls += 1; return { saved: true }; },
  }]);
  const executor = new ToolExecutor({
    policy: new PolicyEngine([{
      toolId: "private.write", action: "create", capability: "write-nonsensitive", risk: "routine",
    }], new ApprovalLedger()),
    registry,
    audit: auditStore,
  });
  const { runtime } = createRuntime(provider, {
    conversationStore, recoveryAuditReader: auditStore, toolExecutor: executor,
  });
  try {
    await assert.rejects(
      runtime.resumeTask(identity.conversationId, { userId: identity.userId }),
      (error) => error.assessment?.disposition === "manual-reconciliation-required",
    );
    assert.equal(handlerCalls, 0);
    assert.equal(providerCalls, 0);
  } finally {
    conversationStore.close();
    auditStore.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("requires explicit opt-in before retrying a provider request interrupted in flight", async () => {
  const directory = mkdtempSync(join(tmpdir(), "oar-provider-retry-"));
  const conversationStore = new SqliteConversationStore({
    databasePath: join(directory, "conversations.sqlite"),
    encryptionKey: randomBytes(32),
  });
  const identity = {
    conversationId: "provider-retry-01",
    userId: "user-1",
    agentId: "agent-test",
    providerId: "test-provider",
  };
  conversationStore.createConversation({
    ...identity,
    createdAtMs: 1_800_000_000_000,
    messages: [{ role: "user", content: "Continue the task." }],
  });
  conversationStore.createTask({
    taskId: identity.conversationId,
    ...identity,
    phase: "awaiting-provider",
    createdAtMs: 1_800_000_000_000,
    checkpoint: {
      schemaVersion: 1, providerTurns: 1, totalToolCalls: 0, totalOutputCharacters: 0,
      maxOutputTokens: null, observedToolCallIds: [], toolExecutions: [],
      nextToolCallIndex: 0, pendingToolCallCount: 0,
    },
  });
  let providerCalls = 0;
  const provider = {
    id: "test-provider",
    async generate() {
      providerCalls += 1;
      return { text: "Recovered answer.", finishReason: "stop" };
    },
  };
  const { runtime } = createRuntime(provider, { conversationStore });
  try {
    await assert.rejects(
      runtime.resumeTask(identity.conversationId, { userId: identity.userId }),
      (error) => error.code === "PROVIDER_RETRY_REQUIRED",
    );
    assert.equal(providerCalls, 0);
    const result = await runtime.resumeTask(identity.conversationId, {
      userId: identity.userId, retryProvider: true,
    });
    assert.equal(result.text, "Recovered answer.");
    assert.equal(result.providerTurns, 1);
    assert.equal(providerCalls, 1);
  } finally {
    conversationStore.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("exposes uncertain tool dispatches for host reconciliation instead of replay", async () => {
  const directory = mkdtempSync(join(tmpdir(), "oar-agent-runtime-"));
  const store = new SqliteConversationStore({
    databasePath: join(directory, "runtime.sqlite"),
    encryptionKey: randomBytes(32),
  });
  const provider = createProvider({
    text: "",
    finishReason: "tool-calls",
    toolCalls: [{
      id: "call-uncertain-01",
      toolId: "private.write",
      action: "create",
      arguments: { value: "private tool argument" },
    }],
  });
  const registry = new ToolRegistry([{
    toolId: "private.write",
    action: "create",
    capability: "write-nonsensitive",
    inputSchema: {
      type: "object",
      properties: { value: { type: "string" } },
      required: ["value"],
      additionalProperties: false,
    },
    handler() {
      throw new Error("handler outcome is uncertain");
    },
  }]);
  const executor = new ToolExecutor({
    policy: new PolicyEngine([{
      toolId: "private.write",
      action: "create",
      capability: "write-nonsensitive",
      risk: "routine",
    }], new ApprovalLedger()),
    registry,
    audit: new InMemoryToolAuditLog(),
  });
  const { runtime } = createRuntime(provider, { conversationStore: store, toolExecutor: executor });

  try {
    await assert.rejects(
      runtime.run({ userId: "user-1", input: "perform a write" }),
      (error) => error.code === "TOOL_EXECUTION_FAILED",
    );
    const tasks = store.listRecoverableTasks({ userId: "user-1", agentId: "agent-test" });
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].status, "needs-attention");
    assert.equal(tasks[0].phase, "tool-dispatching");
    assert.equal(tasks[0].checkpoint.activeToolDispatch.toolCallId, "call-uncertain-01");
    assert.equal(tasks[0].checkpoint.activeToolDispatch.requestId, "id-6");
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("runs a single-agent request through a provider-neutral contract", async () => {
  const { runtime, journal } = createRuntime(createProvider({ text: "Hello", finishReason: "stop", model: "fake-1" }));
  const result = await runtime.run({ userId: "user-1", input: "Hello agent" });
  assert.equal(result.text, "Hello");
  assert.equal(result.providerId, "test-provider");
  assert.equal(result.agentId, "agent-test");
  assert.equal(journal.snapshot()[0].agentId, "agent-test");
  assert.equal(result.model, "fake-1");
  assert.deepEqual(journal.snapshot().map((event) => event.type), [
    "run.started", "provider.requested", "provider.responded", "run.completed",
  ]);
});

test("places the system instruction before the user message", async () => {
  let received;
  const { runtime } = createRuntime(createProvider({ text: "ok", finishReason: "stop" }, {
    onRequest(request) { received = request; },
  }));
  await runtime.run({ userId: "user-1", systemInstruction: "Be precise", input: "Summarize this" });
  assert.deepEqual(received.messages.map((message) => message.role), ["system", "user"]);
});

test("forwards AbortSignal to provider", async () => {
  const controller = new AbortController();
  let receivedSignal;
  const { runtime } = createRuntime(createProvider({ text: "ok", finishReason: "stop" }, {
    onRequest(_request, signal) { receivedSignal = signal; },
  }));
  await runtime.run({ userId: "user-1", input: "hi", signal: controller.signal });
  assert.equal(receivedSignal, controller.signal);
});

test("does not call provider for a pre-aborted request", async () => {
  let called = false;
  const { runtime, journal } = createRuntime(createProvider({ text: "no", finishReason: "stop" }, {
    onRequest() { called = true; },
  }));
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(runtime.run({ userId: "user-1", input: "hi", signal: controller.signal }));
  assert.equal(called, false);
  assert.equal(journal.snapshot().length, 0);
});

test("observes cancellation even when a provider resolves after abort", async () => {
  const controller = new AbortController();
  const { runtime, journal } = createRuntime(createProvider({ text: "late result", finishReason: "stop" }, {
    onRequest() { controller.abort(); },
  }));
  await assert.rejects(
    runtime.run({ userId: "user-1", input: "hi", signal: controller.signal }),
    (error) => error.name === "AbortError",
  );
  assert.equal(journal.snapshot().at(-1).data.failureCode, "ABORTED");
});

test("fails closed when a provider proposes tool calls", async () => {
  const { runtime, journal } = createRuntime(createProvider({
    text: "",
    finishReason: "tool-calls",
    toolCalls: [{ id: "call-1", toolId: "shell", action: "execute", arguments: { command: "whoami" } }],
  }));
  await assert.rejects(
    runtime.run({ userId: "user-1", input: "run a command" }),
    ToolExecutionUnavailableError,
  );
  assert.equal(journal.snapshot().at(-1).data.failureCode, "TOOL_EXECUTION_NOT_AVAILABLE");
});

test("enforces input and output character budgets", async () => {
  const { runtime } = createRuntime(createProvider({ text: "response too long", finishReason: "stop" }), {
    maxInputCharacters: 5,
    maxOutputCharacters: 5,
  });
  await assert.rejects(runtime.run({ userId: "user-1", input: "too long" }), /character limit/);
  const { runtime: outputLimited } = createRuntime(createProvider({ text: "response too long", finishReason: "stop" }), {
    maxOutputCharacters: 5,
  });
  await assert.rejects(outputLimited.run({ userId: "user-1", input: "hi" }), /character limit/);
});

test("validates provider response shape", async () => {
  const { runtime } = createRuntime(createProvider({ text: 123, finishReason: "stop" }));
  await assert.rejects(runtime.run({ userId: "user-1", input: "hi" }), /invalid response shape/);
});

test("records provider failures without recording prompts or response content", async () => {
  const secretPrompt = "private user prompt content";
  const secretError = new Error("upstream network failure");
  const { runtime, journal } = createRuntime(createProvider(undefined, { error: secretError }));
  await assert.rejects(runtime.run({ userId: "user-1", input: secretPrompt }), /upstream network failure/);
  const serialized = JSON.stringify(journal.snapshot());
  assert.equal(serialized.includes(secretPrompt), false);
  assert.equal(serialized.includes(secretError.message), false);
  assert.equal(journal.snapshot().at(-1).data.failureCode, "PROVIDER_FAILURE");
});

test("returns immutable message and result containers", async () => {
  const { runtime } = createRuntime(createProvider({ text: "ok", finishReason: "stop" }));
  const result = await runtime.run({ userId: "user-1", input: "hi" });
  assert.equal(Object.isFrozen(result), true);
  assert.equal(Object.isFrozen(result.messages), true);
  assert.equal(Object.isFrozen(result.messages[0]), true);
});


test("preserves content-filter and incomplete provider finish reasons", async () => {
  const { runtime: filteredRuntime } = createRuntime(createProvider({
    text: "Filtered prefix",
    finishReason: "content-filter",
  }));
  const filtered = await filteredRuntime.run({ userId: "user-1", input: "filtered request" });
  assert.equal(filtered.finishReason, "content-filter");

  const { runtime: incompleteRuntime } = createRuntime(createProvider({
    text: "Partial output",
    finishReason: "incomplete",
  }));
  const incomplete = await incompleteRuntime.run({ userId: "user-1", input: "incomplete request" });
  assert.equal(incomplete.finishReason, "incomplete");
});


test("classifies journal write failures separately from provider failures", async () => {
  const persisted = new InMemoryEventJournal();
  const journalFailure = new Error("sqlite disk full");
  const journal = {
    async append(event) {
      if (event.type === "run.completed") throw journalFailure;
      return persisted.append(event);
    },
  };
  const runtime = new AgentRuntime({
    provider: createProvider({ text: "completed response", finishReason: "stop" }),
    journal,
  });

  await assert.rejects(
    runtime.run({ userId: "user-1", input: "complete a run" }),
    (error) => error.code === "JOURNAL_FAILURE" && error.cause === journalFailure,
  );
  assert.deepEqual(
    persisted.snapshot().map((event) => event.type),
    ["run.started", "provider.requested", "provider.responded", "run.failed"],
  );
  assert.equal(persisted.snapshot().at(-1).data.failureCode, "JOURNAL_FAILURE");
});

test("preserves provider and terminal-journal errors when both fail", async () => {
  const providerFailure = new Error("provider unavailable");
  const journalFailure = new Error("cannot persist run.failed");
  const persisted = new InMemoryEventJournal();
  const journal = {
    async append(event) {
      if (event.type === "run.failed") throw journalFailure;
      return persisted.append(event);
    },
  };
  const runtime = new AgentRuntime({
    provider: createProvider(undefined, { error: providerFailure }),
    journal,
  });

  await assert.rejects(
    runtime.run({ userId: "user-1", input: "trigger provider failure" }),
    (error) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.errors[0], providerFailure);
      assert.equal(error.errors[1].code, "JOURNAL_FAILURE");
      assert.equal(error.errors[1].cause, journalFailure);
      return true;
    },
  );
});


test("executes registered tools sequentially and continues with correlated results", async () => {
  const requests = [];
  let handlerCalls = 0;
  const provider = {
    id: "test-provider",
    async generate(request) {
      requests.push(request);
      if (requests.length === 1) return {
        text: "", finishReason: "tool-calls",
        toolCalls: [{ id: "call-sum-01", toolId: "math.sum", action: "call", arguments: { left: 2, right: 3 } }],
      };
      const toolMessage = request.messages.find((message) => message.role === "tool");
      assert.ok(toolMessage);
      assert.equal(toolMessage.toolCallId, "call-sum-01");
      assert.deepEqual(JSON.parse(toolMessage.content), { status: "executed", code: "TOOL_EXECUTED", result: 5 });
      return { text: "The sum is 5.", finishReason: "stop" };
    },
  };
  const registry = new ToolRegistry([{
    toolId: "math.sum", action: "call", capability: "read", description: "Add two non-negative integers.",
    inputSchema: {
      type: "object", properties: { left: { type: "integer", minimum: 0 }, right: { type: "integer", minimum: 0 } },
      required: ["left", "right"], additionalProperties: false,
    },
    handler(parameters) { handlerCalls += 1; return parameters.left + parameters.right; },
  }]);
  const executor = new ToolExecutor({
    policy: new PolicyEngine([{ toolId: "math.sum", action: "call", capability: "read", risk: "routine" }], new ApprovalLedger()),
    registry, audit: new InMemoryToolAuditLog(), now: () => 1_800_000_000_010,
  });
  const { runtime, journal } = createRuntime(provider, { toolExecutor: executor });
  const result = await runtime.run({ userId: "user-1", input: "Add 2 and 3." });
  assert.equal(result.text, "The sum is 5.");
  assert.equal(result.providerTurns, 2);
  assert.equal(handlerCalls, 1);
  assert.deepEqual(result.toolExecutions, [{
    toolCallId: "call-sum-01", toolId: "math.sum", action: "call", status: "executed", code: "TOOL_EXECUTED",
  }]);
  assert.equal(requests[0].tools[0].name, "oar_tool_1");
  assert.equal(requests[0].tools[0].toolId, "math.sum");
  assert.ok(Object.isFrozen(requests[0].tools[0].parameters));
  assert.ok(Object.isFrozen(requests[0].tools[0].parameters["properties"]));
  assert.equal(result.messages.at(-1).providerContinuation, undefined);
  assert.deepEqual(journal.snapshot().map((event) => event.type), [
    "run.started", "provider.requested", "provider.responded",
    "provider.requested", "provider.responded", "run.completed",
  ]);
});

test("sensitive calls require an existing host-issued parameter-bound approval", async () => {
  const now = 1_800_000_000_000;
  const approvals = new ApprovalLedger();
  const approvalId = await approvals.issue({
    requestId: "host-issued-review", userId: "user-1", agentId: "agent-test",
    toolId: "calendar.event", action: "create", capability: "write-sensitive",
    parameters: { title: "Architecture review" },
  }, now + 60_000, now + 1);
  let handlerCalls = 0;
  let resolverCalls = 0;
  const provider = {
    id: "test-provider",
    async generate(request) {
      if (request.messages.some((message) => message.role === "tool")) return { text: "Created.", finishReason: "stop" };
      return {
        text: "", finishReason: "tool-calls",
        toolCalls: [{ id: "call-event-01", toolId: "calendar.event", action: "create", arguments: { title: "Architecture review" } }],
      };
    },
  };
  const registry = new ToolRegistry([{
    toolId: "calendar.event", action: "create", capability: "write-sensitive",
    inputSchema: {
      type: "object", properties: { title: { type: "string", minLength: 1 } },
      required: ["title"], additionalProperties: false,
    },
    handler() { handlerCalls += 1; return { created: true }; },
  }]);
  const executor = new ToolExecutor({
    policy: new PolicyEngine([{
      toolId: "calendar.event", action: "create", capability: "write-sensitive", risk: "sensitive",
    }], approvals),
    registry, audit: new InMemoryToolAuditLog(), now: () => now + 2,
  });
  const { runtime } = createRuntime(provider, {
    toolExecutor: executor, now: () => now + 1,
    resolveApprovalId: async ({ sessionId, userId, agentId, toolCall }) => {
      resolverCalls += 1;
      assert.equal(sessionId, "id-1");
      assert.equal(userId, "user-1");
      assert.equal(agentId, "agent-test");
      assert.ok(Object.isFrozen(toolCall.arguments));
      return approvalId;
    },
  });
  const result = await runtime.run({ userId: "user-1", input: "Create the review event." });
  assert.equal(result.text, "Created.");
  assert.equal(resolverCalls, 1);
  assert.equal(handlerCalls, 1);
  assert.equal(result.toolExecutions[0].status, "executed");
});

test("enforces the aggregate tool-call budget before dispatch", async () => {
  let handlerCalls = 0;
  const provider = createProvider({
    text: "", finishReason: "tool-calls",
    toolCalls: [
      { id: "call-budget-1", toolId: "math.sum", action: "call", arguments: { left: 1, right: 2 } },
      { id: "call-budget-2", toolId: "math.sum", action: "call", arguments: { left: 3, right: 4 } },
    ],
  });
  const registry = new ToolRegistry([{
    toolId: "math.sum", action: "call", capability: "read",
    inputSchema: {
      type: "object", properties: { left: { type: "integer" }, right: { type: "integer" } },
      required: ["left", "right"], additionalProperties: false,
    },
    handler() { handlerCalls += 1; return 3; },
  }]);
  const executor = new ToolExecutor({
    policy: new PolicyEngine([{ toolId: "math.sum", action: "call", capability: "read", risk: "routine" }], new ApprovalLedger()),
    registry, audit: new InMemoryToolAuditLog(),
  });
  const { runtime, journal } = createRuntime(provider, { toolExecutor: executor, maxToolCalls: 1 });
  await assert.rejects(runtime.run({ userId: "user-1", input: "Run two calls." }), (error) => error.code === "TOOL_CALL_LIMIT_EXCEEDED");
  assert.equal(handlerCalls, 0);
  assert.equal(journal.snapshot().at(-1).data.failureCode, "TOOL_CALL_LIMIT_EXCEEDED");
});

test("does not ask the provider to retry uncertain tool side effects", async () => {
  let providerCalls = 0;
  const provider = {
    id: "test-provider",
    async generate() {
      providerCalls += 1;
      return {
        text: "", finishReason: "tool-calls",
        toolCalls: [{ id: "call-uncertain-1", toolId: "host.write", action: "commit", arguments: { value: "change" } }],
      };
    },
  };
  const registry = new ToolRegistry([{
    toolId: "host.write", action: "commit", capability: "write-nonsensitive",
    inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false },
    handler() { throw new Error("private handler details"); },
  }]);
  const executor = new ToolExecutor({
    policy: new PolicyEngine([{ toolId: "host.write", action: "commit", capability: "write-nonsensitive", risk: "routine" }], new ApprovalLedger()),
    registry, audit: new InMemoryToolAuditLog(),
  });
  const { runtime, journal } = createRuntime(provider, { toolExecutor: executor });
  await assert.rejects(
    runtime.run({ userId: "user-1", input: "Write a value." }),
    (error) => error.code === "TOOL_EXECUTION_FAILED" && !error.message.includes("private handler details"),
  );
  assert.equal(providerCalls, 1);
  assert.equal(journal.snapshot().at(-1).data.failureCode, "TOOL_EXECUTION_FAILED");
});

test("rejects reused provider tool-call IDs within a run", async () => {
  let providerCalls = 0;
  const provider = {
    id: "test-provider",
    async generate() {
      providerCalls += 1;
      return {
        text: "", finishReason: "tool-calls",
        toolCalls: [{ id: "call-reused", toolId: "math.sum", action: "call", arguments: { left: providerCalls, right: 1 } }],
      };
    },
  };
  const registry = new ToolRegistry([{
    toolId: "math.sum", action: "call", capability: "read",
    inputSchema: { type: "object", properties: { left: { type: "integer" }, right: { type: "integer" } }, required: ["left", "right"], additionalProperties: false },
    handler: () => 2,
  }]);
  const executor = new ToolExecutor({
    policy: new PolicyEngine([{ toolId: "math.sum", action: "call", capability: "read", risk: "routine" }], new ApprovalLedger()),
    registry, audit: new InMemoryToolAuditLog(),
  });
  const { runtime } = createRuntime(provider, { toolExecutor: executor });
  await assert.rejects(runtime.run({ userId: "user-1", input: "Do sums." }), (error) => error.code === "PROVIDER_PROTOCOL_ERROR");
  assert.equal(providerCalls, 2);
});
