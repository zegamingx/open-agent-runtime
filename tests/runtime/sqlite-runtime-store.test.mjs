import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync, statSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import {
  ApprovalLedger,
  PolicyEngine,
} from "../../src/core/security/policy.ts";
import {
  AuditIntegrityError,
  SqliteRuntimeStore,
} from "../../src/runtime/storage/sqlite-runtime-store.ts";

const now = 1_800_000_000_000;

function createDirectory() {
  return mkdtempSync(join(tmpdir(), "oar-sqlite-store-"));
}

function createKeys() {
  return { approvalKey: randomBytes(32), auditKey: randomBytes(32) };
}

function createRequest(overrides = {}) {
  return {
    requestId: "request-001",
    userId: "user-001",
    agentId: "agent-planner",
    toolId: "calendar.event",
    action: "create",
    capability: "write-sensitive",
    parameters: {
      title: "Architecture review",
      guests: ["reviewer@example.test"],
    },
    ...overrides,
  };
}

function openStore(directory, keys = createKeys()) {
  const store = new SqliteRuntimeStore({
    databasePath: join(directory, "runtime.sqlite"),
    ...keys,
  });
  return { store, keys };
}

test("persists parameter-bound approvals across process-store restarts", async () => {
  const directory = createDirectory();
  const keys = createKeys();
  const request = createRequest();
  const first = openStore(directory, keys);
  const approvalId = await first.store.issue(request, now + 60_000, now);
  first.store.close();

  const second = openStore(directory, keys);
  const engine = new PolicyEngine([{
    toolId: "calendar.event",
    action: "create",
    capability: "write-sensitive",
    risk: "sensitive",
  }], second.store);
  const decision = await engine.authorize({ ...request, approvalId }, now + 1);
  assert.equal(decision.effect, "allow");
  assert.deepEqual(decision.authorizedAction?.parameters, request.parameters);

  const replay = await engine.authorize({ ...request, approvalId }, now + 2);
  assert.equal(replay.effect, "deny");
  assert.equal(replay.code, "APPROVAL_ALREADY_USED");
  second.store.close();
  rmSync(directory, { recursive: true, force: true });
});

test("atomic approval consumption allows only one of two independent SQLite connections", async () => {
  const directory = createDirectory();
  const keys = createKeys();
  const first = openStore(directory, keys);
  const second = openStore(directory, keys);
  const request = createRequest();
  const approvalId = await first.store.issue(request, now + 60_000, now);

  const results = await Promise.all([
    first.store.consume(approvalId, request, now + 1),
    second.store.consume(approvalId, request, now + 1),
  ]);
  assert.equal(results.filter(result => result.ok).length, 1);
  assert.equal(
    results.filter(result => !result.ok && result.code === "APPROVAL_ALREADY_USED").length,
    1,
  );

  first.store.close();
  second.store.close();
  rmSync(directory, { recursive: true, force: true });
});

test("rejects changed parameters and identity without consuming the approval", async () => {
  const directory = createDirectory();
  const { store } = openStore(directory);
  const request = createRequest();
  const approvalId = await store.issue(request, now + 60_000, now);

  const wrongIdentity = await store.consume(approvalId, {
    ...request,
    userId: "other-user",
  }, now + 1);
  assert.equal(wrongIdentity.code, "APPROVAL_BINDING_MISMATCH");

  const wrongParameters = await store.consume(approvalId, {
    ...request,
    parameters: { ...request.parameters, title: "Changed" },
  }, now + 2);
  assert.equal(wrongParameters.code, "APPROVAL_PARAMETERS_MISMATCH");

  const correct = await store.consume(approvalId, request, now + 3);
  assert.equal(correct.ok, true);
  store.close();
  rmSync(directory, { recursive: true, force: true });
});

test("persists metadata-only audit records and verifies the HMAC chain after restart", async () => {
  const directory = createDirectory();
  const keys = createKeys();
  const first = openStore(directory, keys);
  await first.store.append({
    eventType: "tool.execution",
    timestampMs: now,
    requestId: "request-001",
    userId: "user-001",
    agentId: "agent-planner",
    toolId: "documents.read",
    action: "get",
    status: "authorized",
    code: "AUTHORIZED",
    secretArgument: "must-not-be-persisted",
  });
  await assert.rejects(first.store.append({
    eventType: "tool.execution",
    timestampMs: now + 1,
    requestId: "request-001",
    userId: "user-001",
    agentId: "agent-planner",
    toolId: "documents.read",
    action: "get",
    status: "authorized",
    code: "AUTHORIZED",
  }));
  first.store.close();

  const second = openStore(directory, keys);
  const events = second.store.readAuditEvents();
  assert.equal(events.length, 1);
  assert.equal(events[0].sequence, 1);
  assert.equal(JSON.stringify(events).includes("must-not-be-persisted"), false);
  second.store.verifyAuditIntegrity();
  second.store.close();
  rmSync(directory, { recursive: true, force: true });
});

test("migrates schema v1 by adding the unique authorization idempotency index", async () => {
  const directory = createDirectory();
  const keys = createKeys();
  const first = openStore(directory, keys);
  await first.store.append({
    eventType: "tool.execution",
    timestampMs: now,
    requestId: "migration-request",
    userId: "user-001",
    agentId: "agent-planner",
    toolId: "documents.read",
    action: "get",
    status: "authorized",
    code: "AUTHORIZED",
  });
  first.store.close();

  const database = new Database(join(directory, "runtime.sqlite"));
  database.exec("DROP INDEX IF EXISTS runtime_audit_authorization_request_unique_idx; PRAGMA user_version = 1;");
  database.close();

  const migrated = openStore(directory, keys);
  const metadata = new Database(join(directory, "runtime.sqlite"));
  assert.equal(metadata.pragma("user_version", { simple: true }), 2);
  const index = metadata.prepare(
    "SELECT name FROM sqlite_master WHERE type='index' AND name=?",
  ).get("runtime_audit_authorization_request_unique_idx");
  assert.ok(index);
  metadata.close();
  assert.equal(migrated.store.readAuditEvents().length, 1);
  migrated.store.close();
  rmSync(directory, { recursive: true, force: true });
});

test("detects tampering with a persisted audit event", async () => {
  const directory = createDirectory();
  const keys = createKeys();
  const first = openStore(directory, keys);
  await first.store.append({
    eventType: "tool.execution",
    timestampMs: now,
    requestId: "request-001",
    userId: "user-001",
    agentId: "agent-planner",
    toolId: "documents.read",
    action: "get",
    status: "executed",
    code: "TOOL_EXECUTED",
  });
  first.store.close();

  const database = new Database(join(directory, "runtime.sqlite"));
  database.exec(
    "DROP TRIGGER runtime_audit_no_update; " +
    "UPDATE runtime_audit_events " +
    "SET event_json = replace(event_json, 'TOOL_EXECUTED', 'TOOL_TAMPERED') " +
    "WHERE sequence = 1;",
  );
  database.close();

  assert.throws(() => openStore(directory, keys), AuditIntegrityError);
  rmSync(directory, { recursive: true, force: true });
});

test("rejects a database opened with the wrong external audit key", async () => {
  const directory = createDirectory();
  const keys = createKeys();
  const first = openStore(directory, keys);
  await first.store.append({
    eventType: "tool.execution",
    timestampMs: now,
    requestId: "request-001",
    userId: "user-001",
    agentId: "agent-planner",
    toolId: "documents.read",
    action: "get",
    status: "executed",
    code: "TOOL_EXECUTED",
  });
  first.store.close();

  const wrongKeys = {
    approvalKey: keys.approvalKey,
    auditKey: randomBytes(32),
  };
  assert.throws(() => openStore(directory, wrongKeys), AuditIntegrityError);
  rmSync(directory, { recursive: true, force: true });
});

test("rejects weak, identical, or non-absolute key/database configuration", () => {
  const directory = createDirectory();
  const key = randomBytes(32);
  assert.throws(() => new SqliteRuntimeStore({
    databasePath: join(directory, "weak.sqlite"),
    approvalKey: randomBytes(16),
    auditKey: randomBytes(32),
  }), /at least 32 bytes/);

  assert.throws(() => new SqliteRuntimeStore({
    databasePath: join(directory, "same.sqlite"),
    approvalKey: key,
    auditKey: key,
  }), /must be distinct/);

  assert.throws(() => new SqliteRuntimeStore({
    databasePath: "relative.sqlite",
    approvalKey: randomBytes(32),
    auditKey: randomBytes(32),
  }), /must be absolute/);
  rmSync(directory, { recursive: true, force: true });
});

test("does not store approval tokens or raw parameter values in database tables", async () => {
  const directory = createDirectory();
  const { store } = openStore(directory);
  const privateValue = "highly-private-approval-title";
  const approvalId = await store.issue(
    createRequest({ parameters: { title: privateValue } }),
    now + 60_000,
    now,
  );
  await store.append({
    eventType: "tool.execution",
    timestampMs: now,
    requestId: "request-001",
    userId: "user-001",
    agentId: "agent-planner",
    toolId: "calendar.event",
    action: "create",
    status: "authorized",
    code: "AUTHORIZED",
  });
  store.close();

  const databaseFile = readFileSync(join(directory, "runtime.sqlite"));
  assert.equal(databaseFile.includes(Buffer.from(approvalId)), false);
  assert.equal(databaseFile.includes(Buffer.from(privateValue)), false);
  if (process.platform !== "win32") {
    const mode = statSync(join(directory, "runtime.sqlite")).mode & 0o777;
    assert.equal(mode & 0o077, 0);
  }
  rmSync(directory, { recursive: true, force: true });
});

test("in-memory approval ledger remains available for isolated unit tests", async () => {
  const ledger = new ApprovalLedger();
  const request = createRequest();
  const approvalId = await ledger.issue(request, now + 60_000, now);
  const result = await ledger.consume(approvalId, request, now + 1);
  assert.equal(result.ok, true);
});
