import test from "node:test";
import assert from "node:assert/strict";
import { ApprovalLedger, PolicyEngine } from "../../src/core/security/policy.ts";

const now = 1_800_000_000_000;

function makeRequest(overrides = {}) {
  return {
    requestId: "req-001",
    userId: "user-001",
    agentId: "agent-planner",
    toolId: "calendar.event",
    action: "create",
    capability: "write-sensitive",
    parameters: {
      title: "Architecture review",
      start: "2026-12-04T10:00:00+07:00",
      attendees: ["reviewer@example.test"],
    },
    ...overrides,
  };
}

function makeEngine(approvals, policies = [
  {
    toolId: "calendar.event",
    action: "create",
    capability: "write-sensitive",
    risk: "sensitive",
    allowedAgentIds: ["agent-planner"],
  },
  { toolId: "documents.read", action: "get", capability: "read", risk: "routine" },
]) {
  return new PolicyEngine(policies, approvals);
}

test("denies unregistered tool actions by default", async () => {
  const decision = await makeEngine(new ApprovalLedger()).authorize(
    makeRequest({ toolId: "shell.exec", action: "run" }), now,
  );
  assert.equal(decision.effect, "deny");
  assert.equal(decision.code, "TOOL_ACTION_NOT_REGISTERED");
});

test("denies capability mismatch", async () => {
  const decision = await makeEngine(new ApprovalLedger()).authorize(
    makeRequest({ capability: "execute" }), now,
  );
  assert.equal(decision.effect, "deny");
  assert.equal(decision.code, "CAPABILITY_MISMATCH");
});

test("denies agents not in the action allowlist", async () => {
  const decision = await makeEngine(new ApprovalLedger()).authorize(
    makeRequest({ agentId: "agent-research" }), now,
  );
  assert.equal(decision.effect, "deny");
  assert.equal(decision.code, "AGENT_NOT_ALLOWED");
});

test("routine read actions are allowed without approval", async () => {
  const decision = await makeEngine(new ApprovalLedger()).authorize(makeRequest({
    toolId: "documents.read",
    action: "get",
    capability: "read",
    parameters: { documentId: "doc-01" },
  }), now);
  assert.equal(decision.effect, "allow");
});

test("sensitive writes require explicit approval", async () => {
  const decision = await makeEngine(new ApprovalLedger()).authorize(makeRequest(), now);
  assert.equal(decision.effect, "approval-required");
  assert.equal(decision.code, "APPROVAL_REQUIRED");
});

test("approval binds user, agent, tool, action, capability, and exact parameters", async () => {
  const approvals = new ApprovalLedger();
  const engine = makeEngine(approvals);
  const request = makeRequest();
  const approvalId = await approvals.issue(request, now + 60_000, now);
  const decision = await engine.authorize({ ...request, approvalId }, now + 1);
  assert.equal(decision.effect, "allow");
  assert.equal(decision.auditEvent.approvalId, approvalId);
});

test("parameter binding is independent of object key order", async () => {
  const approvals = new ApprovalLedger();
  const engine = makeEngine(approvals);
  const request = makeRequest({ parameters: { title: "x", location: { city: "A", country: "B" } } });
  const approvalId = await approvals.issue(request, now + 60_000, now);
  const reordered = makeRequest({
    parameters: { location: { country: "B", city: "A" }, title: "x" },
    approvalId,
  });
  assert.equal((await engine.authorize(reordered, now + 1)).effect, "allow");
});

test("approval denies changed parameters", async () => {
  const approvals = new ApprovalLedger();
  const engine = makeEngine(approvals);
  const request = makeRequest();
  const approvalId = await approvals.issue(request, now + 60_000, now);
  const decision = await engine.authorize({
    ...request,
    parameters: { ...request.parameters, title: "Different meeting" },
    approvalId,
  }, now + 1);
  assert.equal(decision.effect, "deny");
  assert.equal(decision.code, "APPROVAL_PARAMETERS_MISMATCH");
});

test("approval denies a different user", async () => {
  const approvals = new ApprovalLedger();
  const engine = makeEngine(approvals);
  const request = makeRequest();
  const approvalId = await approvals.issue(request, now + 60_000, now);
  const decision = await engine.authorize({ ...request, userId: "other-user", approvalId }, now + 1);
  assert.equal(decision.effect, "deny");
  assert.equal(decision.code, "APPROVAL_BINDING_MISMATCH");
});

test("approval expires at the expiry timestamp", async () => {
  const approvals = new ApprovalLedger();
  const engine = makeEngine(approvals);
  const request = makeRequest();
  const approvalId = await approvals.issue(request, now + 100, now);
  const decision = await engine.authorize({ ...request, approvalId }, now + 100);
  assert.equal(decision.effect, "deny");
  assert.equal(decision.code, "APPROVAL_EXPIRED");
});

test("approval is single-use and cannot be replayed", async () => {
  const approvals = new ApprovalLedger();
  const engine = makeEngine(approvals);
  const request = makeRequest();
  const approvalId = await approvals.issue(request, now + 60_000, now);
  const first = await engine.authorize({ ...request, approvalId }, now + 1);
  const second = await engine.authorize({ ...request, approvalId }, now + 2);
  assert.equal(first.effect, "allow");
  assert.equal(second.effect, "deny");
  assert.equal(second.code, "APPROVAL_ALREADY_USED");
});

test("audit events omit raw parameters and their digest", async () => {
  const decision = await makeEngine(new ApprovalLedger()).authorize(makeRequest(), now);
  const serialized = JSON.stringify(decision.auditEvent);
  assert.equal(serialized.includes("reviewer@example.test"), false);
  assert.equal(serialized.includes("Architecture review"), false);
  assert.equal(Object.hasOwn(decision.auditEvent, "parameterDigest"), false);
});

test("rejects non-finite and cyclic parameters", async () => {
  const engine = makeEngine(new ApprovalLedger());
  const decision = await engine.authorize(makeRequest({ parameters: { amount: Number.NaN } }), now);
  assert.equal(decision.code, "INVALID_PARAMETERS");
  const cyclic = {};
  cyclic.self = cyclic;
  const cyclicDecision = await engine.authorize(makeRequest({ parameters: cyclic }), now);
  assert.equal(cyclicDecision.code, "INVALID_PARAMETERS");
});

test("denies unexpected approval references for routine actions", async () => {
  const decision = await makeEngine(new ApprovalLedger()).authorize(makeRequest({
    toolId: "documents.read",
    action: "get",
    capability: "read",
    parameters: { documentId: "doc-01" },
    approvalId: "apr_unexpected",
  }), now);
  assert.equal(decision.effect, "deny");
  assert.equal(decision.code, "UNEXPECTED_APPROVAL_REFERENCE");
});

test("rejects duplicate action policies", () => {
  const duplicate = { toolId: "documents.read", action: "get", capability: "read", risk: "routine" };
  assert.throws(
    () => new PolicyEngine([duplicate, duplicate], new ApprovalLedger()),
    /Duplicate tool policy/,
  );
});

test("sensitive capability cannot be configured as routine", () => {
  assert.throws(
    () => new PolicyEngine([{
      toolId: "calendar.event",
      action: "create",
      capability: "write-sensitive",
      risk: "routine",
    }], new ApprovalLedger()),
    /write-sensitive actions must use sensitive risk/,
  );
});


test("returns a deeply frozen parameter snapshot for authorized routine actions", async () => {
  const original = {
    nested: { label: "original" },
    tags: ["initial"],
  };
  const engine = makeEngine(new ApprovalLedger());
  const decision = await engine.authorize(makeRequest({
    toolId: "documents.read",
    action: "get",
    capability: "read",
    parameters: original,
  }), now);

  assert.equal(decision.effect, "allow");
  assert.ok(decision.authorizedAction);
  const approved = decision.authorizedAction.parameters;
  assert.equal(Object.isFrozen(approved), true);
  assert.equal(Object.isFrozen(approved.nested), true);
  assert.equal(Object.isFrozen(approved.tags), true);

  original.nested.label = "changed after authorization";
  original.tags.push("changed");
  assert.deepEqual(approved, { nested: { label: "original" }, tags: ["initial"] });
  assert.throws(() => { approved.nested.label = "tampered"; }, TypeError);
});

test("keeps approved parameters stable while sensitive approval verification awaits crypto", async () => {
  const approvals = new ApprovalLedger();
  const engine = makeEngine(approvals);
  const parameters = {
    title: "Approved title",
    attendee: { email: "reviewer@example.test" },
  };
  const request = makeRequest({ parameters });
  const approvalId = await approvals.issue(request, now + 60_000, now);
  const authorization = engine.authorize({ ...request, approvalId }, now + 1);

  // authorize() snapshots JSON synchronously before awaiting approval-digest verification.
  parameters.title = "Mutated while authorization is pending";
  parameters.attendee.email = "attacker@example.test";

  const decision = await authorization;
  assert.equal(decision.effect, "allow");
  assert.deepEqual(decision.authorizedAction.parameters, {
    title: "Approved title",
    attendee: { email: "reviewer@example.test" },
  });
});

test("does not expose an authorized action snapshot for denied decisions", async () => {
  const engine = makeEngine(new ApprovalLedger());
  const decision = await engine.authorize(makeRequest({
    toolId: "shell.exec",
    action: "run",
  }), now);
  assert.equal(decision.effect, "deny");
  assert.equal(Object.hasOwn(decision, "authorizedAction"), false);
});


test("rejects Proxy-backed parameter objects before reading their properties", async () => {
  let trapCalls = 0;
  const proxied = new Proxy({ value: 1 }, {
    ownKeys() { trapCalls += 1; return ["value"]; },
    getPrototypeOf() { trapCalls += 1; return Object.prototype; },
  });
  const engine = makeEngine(new ApprovalLedger());
  const decision = await engine.authorize(makeRequest({ parameters: proxied }), now);
  assert.equal(decision.effect, "deny");
  assert.equal(decision.code, "INVALID_PARAMETERS");
  assert.equal(trapCalls, 0);
});
