import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import {
  MemoryIntegrityError,
  MemoryVersionConflictError,
  SqliteScopedMemoryStore,
} from "../../src/core/memory/sqlite-scoped-memory-store.ts";

function createStore(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), "oar-scoped-memory-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "memory.sqlite");
  const encryptionKey = Buffer.alloc(32, 0x31);
  const auditKey = Buffer.alloc(32, 0x72);
  const store = new SqliteScopedMemoryStore({
    databasePath,
    encryptionKey,
    auditKey,
    ...options,
  });
  t.after(() => {
    try { store.close(); } catch { /* already closed by the test */ }
  });
  return { store, databasePath, encryptionKey, auditKey };
}

function admission(overrides = {}) {
  return {
    scope: "user",
    scopeId: "user-ada",
    ownerId: "user-ada",
    agentId: "agent-main",
    sourceId: "conversation-17",
    sourceKind: "user-explicit",
    trust: "user-asserted",
    confidence: 0.98,
    content: "The preferred deployment region is Jakarta.",
    tags: ["deployment", "region"],
    createdAtMs: 100,
    admittedBy: "host.memory-admission",
    ...overrides,
  };
}

test("encrypts durable memory content while preserving scoped lexical retrieval after restart", (t) => {
  const context = createStore(t);
  const record = context.store.admit(admission());
  assert.equal(record.scope, "user");
  assert.equal(record.version, 1);
  assert.deepEqual(record.tags, ["deployment", "region"]);

  context.store.close();
  const rawDatabase = readFileSync(context.databasePath);
  assert.equal(rawDatabase.includes(Buffer.from("preferred deployment region")), false);

  const reopened = new SqliteScopedMemoryStore({
    databasePath: context.databasePath,
    encryptionKey: context.encryptionKey,
    auditKey: context.auditKey,
  });
  t.after(() => {
    try { reopened.close(); } catch { /* already closed */ }
  });
  const results = reopened.search({
    ownerId: "user-ada",
    agentId: "agent-main",
    scopes: [{ scope: "user", scopeId: "user-ada" }],
    query: "deployment region Jakarta",
    nowMs: 200,
  });
  assert.equal(results.length, 1);
  assert.equal(results[0].record.id, record.id);
  assert.equal(results[0].record.content, record.content);
  assert.ok(results[0].score > 0);
});

test("prevents cross-user, cross-agent, and cross-scope retrieval", (t) => {
  const { store } = createStore(t);
  store.admit(admission());
  store.admit(admission({
    scopeId: "user-grace",
    ownerId: "user-grace",
    agentId: "agent-main",
    content: "Grace deployment region is Bandung.",
    sourceId: "conversation-18",
  }));
  store.admit(admission({
    ownerId: "user-ada",
    scope: "agent",
    scopeId: "agent-other",
    agentId: "agent-other",
    content: "Private alternate agent deployment region is Surabaya.",
    sourceId: "agent-observation-1",
  }));
  store.admit(admission({
    ownerId: "user-ada",
    scope: "session",
    scopeId: "session-9",
    content: "Session-only deployment target is Semarang.",
    sourceId: "session-9",
  }));

  const userResults = store.search({
    ownerId: "user-ada",
    agentId: "agent-main",
    scopes: [{ scope: "user", scopeId: "user-ada" }],
    query: "deployment region",
    nowMs: 200,
  });
  assert.equal(userResults.length, 1);
  assert.equal(userResults[0].record.content, "The preferred deployment region is Jakarta.");

  const sessionResults = store.search({
    ownerId: "user-ada",
    agentId: "agent-main",
    scopes: [{ scope: "session", scopeId: "session-9" }],
    query: "deployment target",
    nowMs: 200,
  });
  assert.equal(sessionResults.length, 1);
  assert.match(sessionResults[0].record.content, /Semarang/);

  const otherAgentScope = store.search({
    ownerId: "user-ada",
    agentId: "agent-main",
    scopes: [{ scope: "agent", scopeId: "agent-main" }],
    query: "deployment",
    nowMs: 200,
  });
  assert.equal(otherAgentScope.length, 0);
  assert.throws(() => store.search({
    ownerId: "user-ada",
    agentId: "agent-main",
    scopes: [{ scope: "user", scopeId: "user-grace" }],
    query: "deployment",
    nowMs: 200,
  }), /ownerId as scopeId/);
});

test("uses deterministic lexical ranking, confidence filtering, and explicit scope allowlists", (t) => {
  const { store } = createStore(t);
  const lessRelevant = store.admit(admission({
    content: "A general project status note with no region details.",
    sourceId: "source-general",
    createdAtMs: 100,
    confidence: 0.95,
  }));
  const moreRelevant = store.admit(admission({
    content: "Jakarta region deployment Jakarta region deployment.",
    sourceId: "source-jakarta",
    createdAtMs: 101,
    confidence: 0.99,
    tags: ["Jakarta"],
  }));
  store.admit(admission({
    content: "Low confidence draft about Jakarta deployment.",
    sourceId: "source-draft",
    createdAtMs: 102,
    confidence: 0.4,
  }));

  const results = store.search({
    ownerId: "user-ada",
    agentId: "agent-main",
    scopes: [{ scope: "user", scopeId: "user-ada" }],
    query: "Jakarta deployment region",
    nowMs: 200,
    minimumConfidence: 0.9,
    limit: 10,
  });
  assert.deepEqual(results.map((entry) => entry.record.id), [moreRelevant.id, lessRelevant.id]);
  assert.ok(results[0].score > results[1].score);
});

test("expires records during retrieval and purges them with an auditable event", (t) => {
  const { store } = createStore(t);
  const record = store.admit(admission({
    expiresAtMs: 150,
    createdAtMs: 100,
  }));
  const expiredResults = store.search({
    ownerId: "user-ada",
    agentId: "agent-main",
    scopes: [{ scope: "user", scopeId: "user-ada" }],
    query: "deployment",
    nowMs: 151,
  });
  assert.equal(expiredResults.length, 0);
  assert.throws(() => store.correct({
    recordId: record.id,
    ownerId: "user-ada",
    agentId: "agent-main",
    expectedVersion: 1,
    content: "Attempt to resurrect an expired memory.",
    correctedAtMs: 151,
    correctedBy: "host",
  }), /Expired memory cannot be corrected/);
  assert.equal(store.purgeExpired(151), 1);
  assert.equal(store.purgeExpired(152), 0);
  assert.deepEqual(store.auditEvents().map((event) => event.action), ["admitted", "expired"]);
  assert.equal(store.delete({
    recordId: record.id,
    ownerId: "user-ada",
    agentId: "agent-main",
    expectedVersion: 1,
    deletedAtMs: 160,
    deletedBy: "host",
  }), false);
});

test("corrects records with optimistic version checks and records provenance history", (t) => {
  const { store } = createStore(t);
  const initial = store.admit(admission());
  const corrected = store.correct({
    recordId: initial.id,
    ownerId: "user-ada",
    agentId: "agent-main",
    expectedVersion: 1,
    content: "The preferred deployment region is Yogyakarta.",
    tags: ["deployment", "region", "corrected"],
    correctedAtMs: 120,
    correctedBy: "host.correction-review",
  });
  assert.equal(corrected.version, 2);
  assert.match(corrected.content, /Yogyakarta/);
  assert.deepEqual(store.auditEvents().map((event) => event.action), ["admitted", "corrected"]);
  assert.throws(() => store.correct({
    recordId: initial.id,
    ownerId: "user-ada",
    agentId: "agent-main",
    expectedVersion: 1,
    content: "Stale correction.",
    correctedAtMs: 130,
    correctedBy: "host",
  }), MemoryVersionConflictError);
  assert.throws(() => store.correct({
    recordId: initial.id,
    ownerId: "different-user",
    agentId: "agent-main",
    expectedVersion: 2,
    content: "Unauthorized update.",
    correctedAtMs: 130,
    correctedBy: "host",
  }), /requested owner and agent scope/);
});

test("deletes with owner binding and optimistic concurrency", (t) => {
  const { store } = createStore(t);
  const record = store.admit(admission());
  assert.throws(() => store.delete({
    recordId: record.id,
    ownerId: "user-ada",
    agentId: "agent-main",
    expectedVersion: 99,
    deletedAtMs: 120,
    deletedBy: "host",
  }), MemoryVersionConflictError);
  assert.equal(store.delete({
    recordId: record.id,
    ownerId: "user-ada",
    agentId: "agent-main",
    expectedVersion: 1,
    deletedAtMs: 120,
    deletedBy: "host.user-request",
  }), true);
  assert.equal(store.search({
    ownerId: "user-ada",
    agentId: "agent-main",
    scopes: [{ scope: "user", scopeId: "user-ada" }],
    query: "deployment",
    nowMs: 130,
  }).length, 0);
  assert.deepEqual(store.auditEvents().map((event) => event.action), ["admitted", "deleted"]);
});

test("rejects weak model-inferred memory and invalid scope identity", (t) => {
  const { store } = createStore(t);
  assert.throws(() => store.admit(admission({
    sourceKind: "model-inference",
    trust: "unverified",
    confidence: 0.6,
  })), /below the host admission confidence threshold/);
  assert.throws(() => store.admit(admission({
    scope: "user",
    scopeId: "someone-else",
  })), /ownerId as scopeId/);
  assert.throws(() => store.admit(admission({
    content: "é".repeat(20 * 1024),
  })), /byte limit/);
  assert.throws(() => store.admit(admission({
    admittedBy: " ",
  })), /admittedBy/);
});

test("enforces distinct external encryption and audit keys", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "oar-memory-key-separation-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const sameKey = Buffer.alloc(32, 0x44);
  assert.throws(() => new SqliteScopedMemoryStore({
    databasePath: join(directory, "memory.sqlite"),
    encryptionKey: sameKey,
    auditKey: sameKey,
  }), /must be distinct/);
});

test("detects encrypted metadata tampering and HMAC audit tampering", async (t) => {
  const context = createStore(t);
  const record = context.store.admit(admission());
  context.store.close();
  const database = new Database(context.databasePath);
  database.prepare("UPDATE scoped_memory_records SET confidence = 0.1 WHERE record_id = ?")
    .run(record.id);
  database.close();

  assert.throws(() => new SqliteScopedMemoryStore({
    databasePath: context.databasePath,
    encryptionKey: context.encryptionKey,
    auditKey: context.auditKey,
  }), MemoryIntegrityError);
});

test("detects a forged audit record even if the SQLite append-only trigger is removed", (t) => {
  const context = createStore(t);
  context.store.admit(admission());
  context.store.close();
  const database = new Database(context.databasePath);
  database.exec("DROP TRIGGER scoped_memory_audit_no_update");
  database.prepare("UPDATE scoped_memory_audit_events SET record_id = ? WHERE sequence = 1")
    .run("forged-record");
  database.close();

  assert.throws(() => new SqliteScopedMemoryStore({
    databasePath: context.databasePath,
    encryptionKey: context.encryptionKey,
    auditKey: context.auditKey,
  }), MemoryIntegrityError);
});
