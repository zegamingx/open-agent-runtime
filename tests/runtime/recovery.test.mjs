import test from "node:test";
import assert from "node:assert/strict";
import { assessTaskRecovery } from "../../src/index.ts";

function task(overrides = {}) {
  return {
    taskId: "task-1",
    conversationId: "conversation-1",
    userId: "user-1",
    agentId: "agent-1",
    providerId: "provider-1",
    revision: 2,
    status: "running",
    phase: "tool-dispatching",
    createdAtMs: 1,
    updatedAtMs: 2,
    checkpoint: {
      schemaVersion: 1,
      activeToolDispatch: {
        requestId: "request-1",
        toolCallId: "call-1",
        toolId: "files.write",
        action: "create",
      },
    },
    ...overrides,
  };
}

function audit(status, overrides = {}) {
  return {
    eventId: "event-1",
    sequence: 1,
    eventType: "tool.execution",
    timestampMs: 2,
    requestId: "request-1",
    userId: "user-1",
    agentId: "agent-1",
    toolId: "files.write",
    action: "create",
    status,
    code: status === "executed" ? "TOOL_EXECUTED" : "AUTHORIZED",
    ...overrides,
  };
}

test("permits safe recovery only before the executor write-ahead boundary", () => {
  const result = assessTaskRecovery(task(), [], true);
  assert.equal(result.disposition, "safe-to-dispatch");
  assert.equal(result.requestId, "request-1");
});

test("allows retry after a verified pre-authorization outcome", () => {
  const result = assessTaskRecovery(task(), [audit("approval-required")], true);
  assert.equal(result.disposition, "safe-to-dispatch");
  assert.equal(result.matchingAuditEvents, 1);
});

test("does not infer safe dispatch from an unverified empty audit list", () => {
  const result = assessTaskRecovery(task(), [], false);
  assert.equal(result.disposition, "manual-reconciliation-required");
});

test("requires manual reconciliation after authorization without completion", () => {
  const result = assessTaskRecovery(task(), [audit("authorized")], true);
  assert.equal(result.disposition, "manual-reconciliation-required");
  assert.match(result.reason, /must not be replayed/);
});

test("requires manual reconciliation when execution is audited but its result was not checkpointed", () => {
  const result = assessTaskRecovery(task(), [audit("authorized"), audit("executed", { eventId: "event-2", sequence: 2 })], true);
  assert.equal(result.disposition, "manual-reconciliation-required");
  assert.match(result.reason, /lacks a verified tool result/);
});

test("allows provider-pending and tool-pending recovery without an in-flight dispatch", () => {
  for (const phase of ["provider-pending", "tool-pending"]) {
    const result = assessTaskRecovery(task({ phase }), [], true);
    assert.equal(result.disposition, "safe-to-resume");
  }
});

test("flags awaiting-provider separately because retry may duplicate provider cost", () => {
  const result = assessTaskRecovery(task({ phase: "awaiting-provider" }), [], true);
  assert.equal(result.disposition, "provider-retry-required");
});

test("returns terminal for already completed tasks", () => {
  const result = assessTaskRecovery(task({ status: "completed", phase: "terminal" }), [], true);
  assert.equal(result.disposition, "terminal");
});

test("rejects malformed active dispatch checkpoint", () => {
  assert.throws(
    () => assessTaskRecovery(task({ checkpoint: { schemaVersion: 1 } }), [], true),
    /activeToolDispatch/,
  );
});

test("fails closed when a request ID is associated with a different owner or tool", () => {
  const result = assessTaskRecovery(task(), [audit("authorized", { userId: "other-user" })], true);
  assert.equal(result.disposition, "manual-reconciliation-required");
});
