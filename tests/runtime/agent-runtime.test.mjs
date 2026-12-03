import test from "node:test";
import assert from "node:assert/strict";
import { AgentRuntime, InMemoryEventJournal, ToolExecutionUnavailableError } from "../../src/index.ts";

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
