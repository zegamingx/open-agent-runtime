import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { copyFileSync, mkdtempSync, rmSync, statSync, readFileSync } from "node:fs";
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


function createExternalCheckpointStore() {
  const checkpoints = new Map();
  let failNextAdvance = false;
  let failNextRead = false;
  return {
    checkpoints,
    setFailNextAdvance(value) {
      failNextAdvance = value;
    },
    setFailNextRead(value) {
      failNextRead = value;
    },
    async read(checkpointId) {
      if (failNextRead) {
        failNextRead = false;
        throw new Error("external checkpoint read unavailable");
      }
      const current = checkpoints.get(checkpointId);
      return current === undefined ? null : Object.freeze({ ...current });
    },
    async advance(checkpointId, expected, next) {
      if (failNextAdvance) {
        failNextAdvance = false;
        throw new Error("external checkpoint service unavailable");
      }
      const current = checkpoints.get(checkpointId) ?? null;
      const equal = (left, right) =>
        left === null
          ? right === null
          : right !== null &&
            left.sequence === right.sequence &&
            left.eventHash === right.eventHash;
      if (!equal(current, expected)) return false;
      if (
        current !== null &&
        (
          next.sequence < current.sequence ||
          (next.sequence === current.sequence && next.eventHash !== current.eventHash)
        )
      ) return false;
      checkpoints.set(checkpointId, Object.freeze({ ...next }));
      return true;
    },
  };
}

function createAuditEvent(requestId, code = "AUTHORIZED") {
  return {
    eventType: "tool.execution",
    timestampMs: now,
    requestId,
    userId: "user-001",
    agentId: "agent-planner",
    toolId: "calendar.event",
    action: "create",
    status: "authorized",
    code,
  };
}

test("external monotonic checkpoint rejects a valid but rolled-back SQLite backup", async () => {
  const directory = createDirectory();
  const keys = createKeys();
  const checkpointId = "oar-production-runtime-audit";
  const checkpointStore = createExternalCheckpointStore();
  const databasePath = join(directory, "runtime.sqlite");
  const backupPath = join(directory, "runtime-before-second-event.sqlite");

  const first = new SqliteRuntimeStore({
    databasePath,
    ...keys,
    auditCheckpointId: checkpointId,
    auditCheckpointStore: checkpointStore,
  });
  await first.append(createAuditEvent("checkpoint-event-1"));
  await first.verifyExternalAuditCheckpoint();
  first.close();
  copyFileSync(databasePath, backupPath);

  const second = new SqliteRuntimeStore({
    databasePath,
    ...keys,
    auditCheckpointId: checkpointId,
    auditCheckpointStore: checkpointStore,
  });
  await second.append(createAuditEvent("checkpoint-event-2"));
  const currentHead = checkpointStore.checkpoints.get(checkpointId);
  assert.equal(currentHead.sequence, 2);
  second.close();

  copyFileSync(backupPath, databasePath);
  const restored = new SqliteRuntimeStore({
    databasePath,
    ...keys,
    auditCheckpointId: checkpointId,
    auditCheckpointStore: checkpointStore,
  });
  await assert.rejects(
    restored.verifyExternalAuditCheckpoint(),
    /older than the external checkpoint/,
  );
  await assert.rejects(
    restored.readAuditEventsWithExternalCheckpoint(),
    /older than the external checkpoint/,
  );
  await assert.rejects(
    restored.append(createAuditEvent("must-not-append-after-rollback")),
    /older than the external checkpoint/,
  );
  restored.close();
  rmSync(directory, { recursive: true, force: true });
});

test("recovers the crash window between a local audit commit and external checkpoint advancement", async () => {
  const directory = createDirectory();
  const keys = createKeys();
  const checkpointStore = createExternalCheckpointStore();
  const checkpointId = "oar-runtime-crash-window";
  const store = new SqliteRuntimeStore({
    databasePath: join(directory, "runtime.sqlite"),
    ...keys,
    auditCheckpointId: checkpointId,
    auditCheckpointStore: checkpointStore,
  });
  await store.verifyExternalAuditCheckpoint();
  assert.equal(checkpointStore.checkpoints.get(checkpointId).sequence, 0);

  checkpointStore.setFailNextAdvance(true);
  await assert.rejects(
    store.append(createAuditEvent("locally-committed-before-anchor")),
    /external checkpoint service unavailable/,
  );
  assert.equal(store.readAuditEvents().length, 1);
  assert.equal(checkpointStore.checkpoints.get(checkpointId).sequence, 0);

  await store.verifyExternalAuditCheckpoint();
  assert.equal(checkpointStore.checkpoints.get(checkpointId).sequence, 1);
  await store.append(createAuditEvent("second-event-after-reconciliation"));
  assert.equal(checkpointStore.checkpoints.get(checkpointId).sequence, 2);
  store.close();
  rmSync(directory, { recursive: true, force: true });
});

test("serializes checkpoint advancement across independent SQLite connections", async () => {
  const directory = createDirectory();
  const keys = createKeys();
  const checkpointStore = createExternalCheckpointStore();
  const checkpointId = "oar-runtime-concurrent-checkpoint";
  const options = {
    databasePath: join(directory, "runtime.sqlite"),
    ...keys,
    auditCheckpointId: checkpointId,
    auditCheckpointStore: checkpointStore,
  };
  const first = new SqliteRuntimeStore(options);
  const second = new SqliteRuntimeStore(options);
  await Promise.all([
    first.append(createAuditEvent("concurrent-event-1")),
    second.append(createAuditEvent("concurrent-event-2")),
  ]);
  await first.verifyExternalAuditCheckpoint();
  const events = first.readAuditEvents();
  const external = checkpointStore.checkpoints.get(checkpointId);
  assert.equal(events.length, 2);
  assert.equal(external.sequence, 2);
  const database = new Database(options.databasePath);
  const localHead = database.prepare(
    "SELECT sequence,event_hash FROM runtime_audit_head WHERE singleton=1",
  ).get();
  database.close();
  assert.equal(external.eventHash, localHead.event_hash);
  first.close();
  second.close();
  rmSync(directory, { recursive: true, force: true });
});

test("requires the external checkpoint identity and store to be configured together", () => {
  const directory = createDirectory();
  const keys = createKeys();
  assert.throws(() => new SqliteRuntimeStore({
    databasePath: join(directory, "incomplete.sqlite"),
    ...keys,
    auditCheckpointId: "missing-store",
  }), /must be configured together/);
  assert.throws(() => new SqliteRuntimeStore({
    databasePath: join(directory, "invalid-id.sqlite"),
    ...keys,
    auditCheckpointId: String.fromCharCode(0) + "invalid",
    auditCheckpointStore: createExternalCheckpointStore(),
  }), /non-empty identifier/);
  rmSync(directory, { recursive: true, force: true });
});


test("requires explicit trusted enrollment when enabling an external checkpoint on existing history", async () => {
  const directory = createDirectory();
  const keys = createKeys();
  const databasePath = join(directory, "runtime.sqlite");
  const original = new SqliteRuntimeStore({ databasePath, ...keys });
  await original.append(createAuditEvent("pre-checkpoint-event"));
  original.close();

  const checkpointId = "oar-existing-history-enrollment";
  const checkpointStore = createExternalCheckpointStore();
  const protectedStore = new SqliteRuntimeStore({
    databasePath,
    ...keys,
    auditCheckpointId: checkpointId,
    auditCheckpointStore: checkpointStore,
  });
  await assert.rejects(
    protectedStore.verifyExternalAuditCheckpoint(),
    /explicit trusted enrollment is required/,
  );
  const localHead = protectedStore.readLocalAuditCheckpoint();
  assert.equal(localHead.sequence, 1);
  assert.equal(await checkpointStore.advance(checkpointId, null, localHead), true);
  await protectedStore.verifyExternalAuditCheckpoint();
  assert.equal((await checkpointStore.read(checkpointId)).sequence, 1);
  protectedStore.close();
  rmSync(directory, { recursive: true, force: true });
});


test("rejects an external checkpoint with a same-sequence but divergent hash", async () => {
  const directory = createDirectory();
  const keys = createKeys();
  const checkpointStore = createExternalCheckpointStore();
  const checkpointId = "oar-runtime-checkpoint-divergence";
  const store = new SqliteRuntimeStore({
    databasePath: join(directory, "runtime.sqlite"),
    ...keys,
    auditCheckpointId: checkpointId,
    auditCheckpointStore: checkpointStore,
  });
  await store.append(createAuditEvent("checkpoint-divergence-event"));
  const current = checkpointStore.checkpoints.get(checkpointId);
  checkpointStore.checkpoints.set(checkpointId, {
    sequence: current.sequence,
    eventHash: "f".repeat(64),
  });
  await assert.rejects(
    store.verifyExternalAuditCheckpoint(),
    /diverges from the external checkpoint/,
  );
  store.close();
  rmSync(directory, { recursive: true, force: true });
});

test("checkpoint read failure before the write-ahead transaction prevents any local append", async () => {
  const directory = createDirectory();
  const keys = createKeys();
  const checkpointId = "oar-runtime-checkpoint-prewrite-failure";
  const checkpointStore = createExternalCheckpointStore();
  const store = new SqliteRuntimeStore({
    databasePath: join(directory, "runtime.sqlite"),
    ...keys,
    auditCheckpointId: checkpointId,
    auditCheckpointStore: checkpointStore,
  });
  await store.verifyExternalAuditCheckpoint();
  checkpointStore.setFailNextRead(true);
  await assert.rejects(
    store.append(createAuditEvent("must-not-be-written")),
    /external checkpoint read unavailable/,
  );
  assert.equal(store.readAuditEvents().length, 0);
  store.close();
  rmSync(directory, { recursive: true, force: true });
});
