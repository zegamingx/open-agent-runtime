import test from "node:test";
import assert from "node:assert/strict";
import { ApprovalLedger, PolicyEngine } from "../../src/core/security/policy.ts";
import {
  InMemoryToolAuditLog,
  ToolExecutor,
} from "../../src/runtime/tools/tool-executor.ts";
import { ToolRegistry } from "../../src/runtime/tools/tool-registry.ts";

const now = 1_800_000_000_000;

const sumSchema = {
  type: "object",
  properties: {
    left: { type: "integer", minimum: 0 },
    right: { type: "integer", minimum: 0 },
  },
  required: ["left", "right"],
  additionalProperties: false,
};

function createExecutor(options = {}) {
  const approvals = options.approvals ?? new ApprovalLedger();
  const policy = options.policy ?? new PolicyEngine([
    {
      toolId: "math.sum",
      action: "call",
      capability: "read",
      risk: "routine",
    },
    {
      toolId: "calendar.event",
      action: "create",
      capability: "write-sensitive",
      risk: "sensitive",
    },
  ], approvals);

  let handlerCalls = 0;
  const registry = new ToolRegistry([
    {
      toolId: "math.sum",
      action: "call",
      capability: "read",
      inputSchema: sumSchema,
      handler: (parameters) => {
        handlerCalls += 1;
        return parameters.left + parameters.right;
      },
    },
    {
      toolId: "calendar.event",
      action: "create",
      capability: "write-sensitive",
      inputSchema: {
        type: "object",
        properties: { title: { type: "string", minLength: 1 } },
        required: ["title"],
        additionalProperties: false,
      },
      handler: (parameters) => {
        handlerCalls += 1;
        return { created: true, title: parameters.title };
      },
    },
  ]);
  const audit = options.audit ?? new InMemoryToolAuditLog();
  const executor = new ToolExecutor({
    policy,
    registry,
    audit,
    now: () => now + 1,
    maxArgumentBytes: options.maxArgumentBytes ?? 4096,
    maxResultBytes: options.maxResultBytes ?? 4096,
  });
  return {
    executor,
    approvals,
    audit,
    getHandlerCalls: () => handlerCalls,
  };
}

function mathRequest(overrides = {}) {
  return {
    requestId: "request-01",
    userId: "user-01",
    agentId: "agent-planner",
    toolId: "math.sum",
    action: "call",
    arguments: { left: 2, right: 3 },
    ...overrides,
  };
}

test("validates schema and executes a trusted host-registered handler", async () => {
  const { executor, audit, getHandlerCalls } = createExecutor();
  const result = await executor.execute(mathRequest());
  assert.equal(result.status, "executed");
  assert.equal(result.result, 5);
  assert.equal(result.policyCode, "AUTHORIZED");
  assert.equal(getHandlerCalls(), 1);
  assert.deepEqual(
    audit.snapshot().map((event) => event.status),
    ["authorized", "executed"],
  );
});

test("passes only the detached immutable authorized snapshot to the handler", async () => {
  const original = { left: 2, right: 3 };
  let observed;
  const registry = new ToolRegistry([{
    toolId: "math.sum",
    action: "call",
    capability: "read",
    inputSchema: sumSchema,
    handler: (parameters) => {
      observed = parameters;
      return parameters.left + parameters.right;
    },
  }]);
  const executor = new ToolExecutor({
    policy: new PolicyEngine([{
      toolId: "math.sum",
      action: "call",
      capability: "read",
      risk: "routine",
    }], new ApprovalLedger()),
    registry,
    audit: new InMemoryToolAuditLog(),
    now: () => now + 1,
  });
  const pending = executor.execute(mathRequest({ arguments: original }));
  original.left = 1000;
  const result = await pending;
  assert.equal(result.status, "executed");
  assert.equal(result.result, 5);
  assert.notEqual(observed, original);
  assert.equal(Object.isFrozen(observed), true);
  assert.throws(() => { observed.left = 1000; }, TypeError);
});

test("rejects invalid arguments before handler execution", async () => {
  const { executor, getHandlerCalls } = createExecutor();
  const result = await executor.execute(
    mathRequest({ arguments: { left: "2", right: 3 } }),
  );
  assert.equal(result.status, "invalid-arguments");
  assert.equal(result.code, "TOOL_SCHEMA_VALIDATION_FAILED");
  assert.equal(getHandlerCalls(), 0);
});

test("rejects additional properties instead of silently removing them", async () => {
  const { executor, getHandlerCalls } = createExecutor();
  const result = await executor.execute(mathRequest({
    arguments: { left: 2, right: 3, command: "not-allowed" },
  }));
  assert.equal(result.status, "invalid-arguments");
  assert.equal(getHandlerCalls(), 0);
});

test("denies actions missing a matching policy registration", async () => {
  const registry = new ToolRegistry([{
    toolId: "math.sum",
    action: "call",
    capability: "read",
    inputSchema: sumSchema,
    handler: () => 5,
  }]);
  const executor = new ToolExecutor({
    policy: new PolicyEngine([], new ApprovalLedger()),
    registry,
    audit: new InMemoryToolAuditLog(),
    now: () => now,
  });
  const result = await executor.execute(mathRequest());
  assert.equal(result.status, "denied");
  assert.equal(result.code, "TOOL_ACTION_NOT_REGISTERED");
});

test("sensitive action requires exact host-issued approval", async () => {
  const { executor, approvals, getHandlerCalls } = createExecutor();
  const request = {
    requestId: "request-02",
    userId: "user-01",
    agentId: "agent-planner",
    toolId: "calendar.event",
    action: "create",
    capability: "write-sensitive",
    parameters: { title: "Architecture review" },
  };
  const missing = await executor.execute({
    ...request,
    arguments: request.parameters,
  });
  assert.equal(missing.status, "approval-required");
  assert.equal(getHandlerCalls(), 0);

  const approvalId = await approvals.issue(request, now + 60_000, now);
  const authorized = await executor.execute({
    ...request,
    arguments: request.parameters,
    approvalId,
  });
  assert.equal(authorized.status, "executed");
  assert.deepEqual(authorized.result, {
    created: true,
    title: "Architecture review",
  });
  assert.equal(getHandlerCalls(), 1);
});

test("does not dispatch when write-ahead audit is unavailable", async () => {
  const { executor, getHandlerCalls } = createExecutor({
    audit: { async append() { throw new Error("storage unavailable"); } },
  });
  const result = await executor.execute(mathRequest());
  assert.equal(result.status, "failed");
  assert.equal(result.code, "AUDIT_UNAVAILABLE");
  assert.equal(getHandlerCalls(), 0);
});

test("does not report success when completion audit fails", async () => {
  let auditCalls = 0;
  let handlerCalls = 0;
  const registry = new ToolRegistry([{
    toolId: "math.sum",
    action: "call",
    capability: "read",
    inputSchema: sumSchema,
    handler: () => {
      handlerCalls += 1;
      return 5;
    },
  }]);
  const executor = new ToolExecutor({
    policy: new PolicyEngine([{
      toolId: "math.sum",
      action: "call",
      capability: "read",
      risk: "routine",
    }], new ApprovalLedger()),
    registry,
    audit: {
      async append() {
        auditCalls += 1;
        if (auditCalls === 2) throw new Error("commit failed");
      },
    },
    now: () => now,
  });
  const result = await executor.execute(mathRequest());
  assert.equal(handlerCalls, 1);
  assert.equal(result.status, "failed");
  assert.equal(result.code, "AUDIT_COMMIT_FAILED_OUTCOME_UNKNOWN");
});

test("sanitizes handler errors and keeps arguments out of audit events", async () => {
  const privateValue = "private-secret-value";
  const registry = new ToolRegistry([{
    toolId: "math.sum",
    action: "call",
    capability: "read",
    inputSchema: sumSchema,
    handler: () => { throw new Error(privateValue); },
  }]);
  const audit = new InMemoryToolAuditLog();
  const executor = new ToolExecutor({
    policy: new PolicyEngine([{
      toolId: "math.sum",
      action: "call",
      capability: "read",
      risk: "routine",
    }], new ApprovalLedger()),
    registry,
    audit,
    now: () => now,
  });
  const result = await executor.execute(mathRequest());
  assert.equal(result.status, "failed");
  assert.equal(result.code, "TOOL_HANDLER_OUTCOME_UNKNOWN");
  assert.equal(JSON.stringify(audit.snapshot()).includes(privateValue), false);
});

test("rejects oversized arguments and oversized results", async () => {
  const smallArgumentLimit = createExecutor({ maxArgumentBytes: 8 });
  const largeArguments = await smallArgumentLimit.executor.execute(
    mathRequest({ arguments: { left: 123456, right: 654321 } }),
  );
  assert.equal(largeArguments.status, "invalid-arguments");

  const registry = new ToolRegistry([{
    toolId: "math.sum",
    action: "call",
    capability: "read",
    inputSchema: sumSchema,
    handler: () => "x".repeat(500),
  }]);
  const executor = new ToolExecutor({
    policy: new PolicyEngine([{
      toolId: "math.sum",
      action: "call",
      capability: "read",
      risk: "routine",
    }], new ApprovalLedger()),
    registry,
    audit: new InMemoryToolAuditLog(),
    maxResultBytes: 16,
    now: () => now,
  });
  const largeOutput = await executor.execute(mathRequest());
  assert.equal(largeOutput.status, "failed");
  assert.equal(largeOutput.code, "TOOL_RESULT_INVALID_OR_TOO_LARGE_OUTCOME_UNKNOWN");
});

test("rejects unknown tools", async () => {
  const { executor } = createExecutor();
  const result = await executor.execute(
    mathRequest({ toolId: "shell.exec", action: "run" }),
  );
  assert.equal(result.status, "unknown-tool");
  assert.equal(result.code, "TOOL_NOT_REGISTERED");
});

test("rejects pre-aborted invocation before handler dispatch", async () => {
  const { executor, getHandlerCalls } = createExecutor();
  const controller = new AbortController();
  controller.abort();
  const result = await executor.execute(
    mathRequest({ signal: controller.signal }),
  );
  assert.equal(result.status, "aborted");
  assert.equal(getHandlerCalls(), 0);
});

test("rejects duplicate registrations and invalid identifiers", () => {
  const registration = {
    toolId: "math.sum",
    action: "call",
    capability: "read",
    inputSchema: sumSchema,
    handler: () => 1,
  };
  assert.throws(
    () => new ToolRegistry([registration, registration]),
    /Duplicate tool registration/,
  );
  assert.throws(
    () => new ToolRegistry([{ ...registration, toolId: "Shell EXEC" }]),
    /lowercase tool identifier/,
  );
});

test("rejects asynchronous JSON Schema validators", () => {
  assert.throws(
    () => new ToolRegistry([{
      toolId: "async.validate",
      action: "call",
      capability: "read",
      inputSchema: { $async: true, type: "object" },
      handler: () => "not-executed",
    }]),
    /Asynchronous JSON Schemas/,
  );
});

test("rejects Proxy-backed model arguments without invoking proxy traps", async () => {
  let trapCalls = 0;
  const proxied = new Proxy({ left: 2, right: 3 }, {
    ownKeys() {
      trapCalls += 1;
      return ["left", "right"];
    },
    getPrototypeOf() {
      trapCalls += 1;
      return Object.prototype;
    },
  });
  const { executor, getHandlerCalls } = createExecutor();
  const result = await executor.execute(mathRequest({ arguments: proxied }));
  assert.equal(result.status, "invalid-arguments");
  assert.equal(result.code, "INVALID_JSON_ARGUMENTS");
  assert.equal(trapCalls, 0);
  assert.equal(getHandlerCalls(), 0);
});
