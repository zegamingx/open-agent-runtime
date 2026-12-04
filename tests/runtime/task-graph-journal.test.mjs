import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import {
  InMemoryTaskGraphJournal,
  SqliteTaskGraphJournal,
  TaskGraphJournalIntegrityError,
  TaskGraphLeaseConflictError,
} from "../../src/core/orchestrator/task-graph-journal.ts";
import { validateTaskGraph } from "../../src/core/orchestrator/task-graph.ts";

function createGraphEvents() {
  return [
    { graphId: "graph-01", type: "graph.started", occurredAtMs: 1 },
    {
      graphId: "graph-01", type: "node.started", occurredAtMs: 2,
      nodeId: "prepare", attempt: 1, workspaceId: "workspace-01",
    },
    {
      graphId: "graph-01", type: "node.completed", occurredAtMs: 3,
      nodeId: "prepare", attempt: 1, outputBytes: 128,
    },
    { graphId: "graph-01", type: "graph.completed", occurredAtMs: 4 },
  ];
}

test("in-memory metadata journal sequences immutable events", async () => {
  const journal = new InMemoryTaskGraphJournal();
  for (const event of createGraphEvents()) await journal.append(event);
  const snapshot = journal.snapshot();
  assert.deepEqual(snapshot.map((event) => event.sequence), [1, 2, 3, 4]);
  assert.equal(snapshot[0].eventId.length > 0, true);
  assert.equal(Object.isFrozen(snapshot[0]), true);
  assert.equal(Object.hasOwn(snapshot[0], "prompt"), false);
  assert.equal(Object.hasOwn(snapshot[0], "output"), false);
});

test("SQLite task graph journal persists and authenticates the append-only metadata chain across restart", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "oar-task-graph-journal-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "task-graph.sqlite");
  const journalKey = Buffer.alloc(32, 0x5a);
  const journal = new SqliteTaskGraphJournal({ databasePath, journalKey });

  for (const event of createGraphEvents()) await journal.append(event);
  journal.verifyIntegrity();
  assert.equal(journal.readGraphEvents("graph-01").length, 4);
  assert.equal(journal.readGraphEvents("unknown").length, 0);
  const beforeClose = journal.readGraphEvents("graph-01");
  journal.close();

  const reopened = new SqliteTaskGraphJournal({ databasePath, journalKey });
  reopened.verifyIntegrity();
  const afterRestart = reopened.readGraphEvents("graph-01");
  assert.deepEqual(afterRestart, beforeClose);
  assert.equal(afterRestart[1].workspaceId, "workspace-01");
  assert.equal(Object.hasOwn(afterRestart[1], "workspacePath"), false);
  assert.equal(Object.hasOwn(afterRestart[1], "modelOutput"), false);
  reopened.close();
});

test("rejects malformed events, weak keys and unsafe database paths", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "oar-task-graph-invalid-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "journal.sqlite");
  const journal = new SqliteTaskGraphJournal({
    databasePath,
    journalKey: Buffer.alloc(32, 0x31),
  });
  await assert.rejects(journal.append({
    graphId: "graph-01",
    type: "node.started",
    occurredAtMs: 1,
    nodeId: "node-01",
  }), /requires attempt and opaque workspaceId/);
  await assert.rejects(journal.append({
    graphId: "graph-01",
    type: "node.failed",
    occurredAtMs: 1,
    nodeId: "node-01",
  }), /requires a failureCode/);
  journal.close();

  assert.throws(() => new SqliteTaskGraphJournal({
    databasePath,
    journalKey: Buffer.alloc(31, 0x31),
  }), /at least 256 bits/);
  assert.throws(() => new SqliteTaskGraphJournal({
    databasePath: "relative.sqlite",
    journalKey: Buffer.alloc(32, 0x31),
  }), /absolute path/);
  assert.throws(() => new SqliteTaskGraphJournal({
    databasePath: databasePath + " ",
    journalKey: Buffer.alloc(32, 0x31),
  }), /trimmed absolute path/);
});

test("detects direct SQLite metadata tampering even when the event JSON is unchanged", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "oar-task-graph-tamper-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "journal.sqlite");
  const key = Buffer.alloc(32, 0x2a);
  const journal = new SqliteTaskGraphJournal({ databasePath, journalKey: key });
  await journal.append({ graphId: "graph-01", type: "graph.started", occurredAtMs: 1 });
  journal.close();

  const database = new Database(databasePath);
  database.exec("DROP TRIGGER task_graph_journal_no_update");
  database.prepare("UPDATE task_graph_journal_events SET graph_id = ? WHERE sequence = 1").run("graph-forged");
  database.close();

  assert.throws(
    () => new SqliteTaskGraphJournal({ databasePath, journalKey: key }),
    /indexed metadata differs/,
  );
});

test("detects event JSON or hash-chain modification on reopen", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "oar-task-graph-hash-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "journal.sqlite");
  const key = Buffer.alloc(32, 0x19);
  const journal = new SqliteTaskGraphJournal({ databasePath, journalKey: key });
  await journal.append({ graphId: "graph-01", type: "graph.started", occurredAtMs: 1 });
  journal.close();

  const database = new Database(databasePath);
  database.exec("DROP TRIGGER task_graph_journal_no_update");
  database.prepare("UPDATE task_graph_journal_events SET event_json = ? WHERE sequence = 1")
    .run("{\"graphId\":\"forged\",\"type\":\"graph.started\",\"occurredAtMs\":1}");
  database.close();

  assert.throws(
    () => new SqliteTaskGraphJournal({ databasePath, journalKey: key }),
    /event authentication failed|indexed metadata differs/,
  );
});


function recoveryGraph() {
  return validateTaskGraph({
    id: "graph-recovery",
    nodes: [
      { id: "prepare", dependsOn: [], input: { secret: "private-input-must-not-leak" } },
      { id: "interrupted", dependsOn: ["prepare"], input: { step: "uncertain" } },
      { id: "downstream", dependsOn: ["interrupted"], input: null },
      { id: "independent", dependsOn: ["prepare"], input: { safe: true } },
    ],
  });
}

async function delay(milliseconds) {
  await new Promise((resolve) => setTimeout(resolve, milliseconds));
}

test("recovers encrypted DAG checkpoints after lease expiry and fences the previous process", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "oar-task-graph-recovery-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "recovery.sqlite");
  const journalKey = Buffer.alloc(32, 0x31);
  const recoveryEncryptionKey = Buffer.alloc(32, 0x72);
  const graph = recoveryGraph();
  const oldStore = new SqliteTaskGraphJournal({
    databasePath,
    journalKey,
    recoveryEncryptionKey,
  });
  const oldLease = await oldStore.startGraph(graph, "process-before-restart", 1_000);

  const output = { result: "encrypted-output-must-not-leak", approved: true };
  const outputBytes = Buffer.byteLength(JSON.stringify(output), "utf8");
  await assert.rejects(
    oldStore.completeNodeWithLease(oldLease, {
      graphId: graph.id,
      type: "node.completed",
      nodeId: "prepare",
      attempt: 1,
      occurredAtMs: 2,
      outputBytes,
    }, output),
    TaskGraphLeaseConflictError,
  );

  await oldStore.appendWithLease(oldLease, {
    graphId: graph.id,
    type: "node.started",
    nodeId: "prepare",
    attempt: 1,
    workspaceId: "workspace-" + "a".repeat(36),
    occurredAtMs: 3,
  });
  await oldStore.completeNodeWithLease(oldLease, {
    graphId: graph.id,
    type: "node.completed",
    nodeId: "prepare",
    attempt: 1,
    outputBytes,
    occurredAtMs: 4,
  }, output);
  await oldStore.appendWithLease(oldLease, {
    graphId: graph.id,
    type: "node.started",
    nodeId: "interrupted",
    attempt: 1,
    workspaceId: "workspace-" + "b".repeat(36),
    occurredAtMs: 5,
  });

  await assert.rejects(
    oldStore.claimRecovery(graph.id, "second-live-process", 5_000),
    TaskGraphLeaseConflictError,
  );
  oldStore.close();

  // The first process disappeared without releasing its lease.
  await delay(1_100);
  const reopened = new SqliteTaskGraphJournal({
    databasePath,
    journalKey,
    recoveryEncryptionKey,
  });
  const recovered = await reopened.claimRecovery(graph.id, "process-after-restart", 5_000);

  assert.equal(recovered.lease.fencingToken, oldLease.fencingToken + 1);
  assert.deepEqual(recovered.outputs.prepare, output);
  assert.equal(recovered.nodes.find((node) => node.nodeId === "prepare").status, "completed");
  assert.equal(recovered.nodes.find((node) => node.nodeId === "interrupted").status, "needs-attention");
  assert.equal(
    recovered.nodes.find((node) => node.nodeId === "interrupted").failureCode,
    "PROCESS_RESTARTED_DURING_EXECUTION",
  );
  assert.equal(
    recovered.nodes.find((node) => node.nodeId === "interrupted").workspaceId,
    "workspace-" + "b".repeat(36),
  );
  assert.equal(recovered.nodes.find((node) => node.nodeId === "downstream").status, "pending");
  assert.equal(recovered.nodes.find((node) => node.nodeId === "independent").status, "pending");

  await assert.rejects(
    reopened.appendWithLease(oldLease, {
      graphId: graph.id,
      type: "node.failed",
      nodeId: "prepare",
      attempt: 1,
      failureCode: "STALE_PROCESS_WRITE",
      occurredAtMs: 6,
    }),
    TaskGraphLeaseConflictError,
  );

  reopened.verifyIntegrity();
  reopened.close();
  const databaseBytes = readFileSync(databasePath);
  assert.equal(databaseBytes.includes(Buffer.from("private-input-must-not-leak")), false);
  assert.equal(databaseBytes.includes(Buffer.from("encrypted-output-must-not-leak")), false);
});

test("fails closed on wrong recovery encryption keys and lease-row tampering", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "oar-task-graph-recovery-tamper-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "recovery.sqlite");
  const journalKey = Buffer.alloc(32, 0x44);
  const recoveryEncryptionKey = Buffer.alloc(32, 0x55);
  const graph = validateTaskGraph({
    id: "graph-tamper",
    nodes: [{ id: "only", dependsOn: [], input: { private: true } }],
  });
  const store = new SqliteTaskGraphJournal({
    databasePath,
    journalKey,
    recoveryEncryptionKey,
  });
  await store.startGraph(graph, "process-owner", 5_000);
  store.close();

  assert.throws(() => new SqliteTaskGraphJournal({
    databasePath,
    journalKey,
    recoveryEncryptionKey: Buffer.alloc(32, 0x66),
  }), TaskGraphJournalIntegrityError);

  const rawDatabase = new Database(databasePath);
  rawDatabase.prepare(
    "UPDATE task_graph_recovery_leases SET expires_at_ms=expires_at_ms+1 WHERE graph_id=?",
  ).run(graph.id);
  rawDatabase.close();

  assert.throws(() => new SqliteTaskGraphJournal({
    databasePath,
    journalKey,
    recoveryEncryptionKey,
  }), /lease authentication failed/);
});


test("migrates a version-one metadata journal without changing its authenticated genesis", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "oar-task-graph-migration-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "legacy.sqlite");
  const journalKey = Buffer.alloc(32, 0x3c);
  const zeroHash = "0".repeat(64);
  const legacyEvent = {
    eventId: "legacy-event-1",
    occurredAtMs: 1,
    graphId: "legacy-graph",
    type: "graph.started",
  };
  const legacyEventJson = JSON.stringify(legacyEvent);
  const legacyEventHash = createHmac("sha256", journalKey)
    .update(
      "oar-task-graph-event-v1\0" + "1" + "\0" + zeroHash + "\0" + legacyEventJson,
      "utf8",
    )
    .digest("hex");
  const legacyHeadMac = createHmac("sha256", journalKey)
    .update("oar-task-graph-head-v1\0" + "1" + "\0" + legacyEventHash, "utf8")
    .digest("hex");
  const legacy = new Database(databasePath);
  legacy.exec(`
    CREATE TABLE task_graph_journal_events (
      sequence INTEGER PRIMARY KEY CHECK(sequence > 0),
      event_id TEXT NOT NULL UNIQUE,
      graph_id TEXT NOT NULL,
      node_id TEXT,
      event_type TEXT NOT NULL CHECK(event_type IN (
        'graph.started','graph.completed','graph.failed','graph.cancelled','graph.needs-attention',
        'node.started','node.completed','node.failed','node.review-rejected','node.blocked',
        'node.cancelled','node.needs-attention'
      )),
      occurred_at_ms INTEGER NOT NULL CHECK(occurred_at_ms >= 0),
      attempt INTEGER CHECK(attempt IS NULL OR attempt > 0),
      workspace_id TEXT,
      output_bytes INTEGER CHECK(output_bytes IS NULL OR output_bytes >= 0),
      failure_code TEXT,
      event_json TEXT NOT NULL,
      previous_hash TEXT NOT NULL CHECK(length(previous_hash) = 64),
      event_hash TEXT NOT NULL UNIQUE CHECK(length(event_hash) = 64)
    ) STRICT;
    CREATE TABLE task_graph_journal_head (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
      sequence INTEGER NOT NULL CHECK(sequence >= 0),
      event_hash TEXT NOT NULL CHECK(length(event_hash) = 64),
      head_mac TEXT NOT NULL CHECK(length(head_mac) = 64)
    ) STRICT;
    CREATE TABLE task_graph_journal_meta (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
      schema_version INTEGER NOT NULL
    ) STRICT;
    INSERT INTO task_graph_journal_meta(singleton,schema_version) VALUES(1,1);
  `);
  legacy.prepare(
    "INSERT INTO task_graph_journal_events(" +
      "sequence,event_id,graph_id,node_id,event_type,occurred_at_ms,attempt,workspace_id," +
      "output_bytes,failure_code,event_json,previous_hash,event_hash" +
    ") VALUES(1,?,?,NULL,'graph.started',1,NULL,NULL,NULL,NULL,?,?,?)",
  ).run("legacy-event-1", "legacy-graph", legacyEventJson, zeroHash, legacyEventHash);
  legacy.prepare(
    "INSERT INTO task_graph_journal_head(singleton,sequence,event_hash,head_mac) VALUES(1,1,?,?)",
  ).run(legacyEventHash, legacyHeadMac);
  legacy.close();
  chmodSync(databasePath, 0o600);

  const migrated = new SqliteTaskGraphJournal({ databasePath, journalKey });
  migrated.verifyIntegrity();
  const migratedEvents = migrated.readGraphEvents("legacy-graph");
  assert.equal(migratedEvents.length, 1);
  assert.equal(migratedEvents[0].eventId, "legacy-event-1");
  assert.equal(migratedEvents[0].sequence, 1);
  assert.equal(migrated.readGraphEvents("no-legacy-events").length, 0);
  migrated.close();

  const migratedDatabase = new Database(databasePath);
  const columns = migratedDatabase.pragma("table_info(task_graph_journal_events)")
    .map((column) => column.name);
  const metadata = migratedDatabase.prepare(
    "SELECT schema_version FROM task_graph_journal_meta WHERE singleton=1",
  ).get();
  migratedDatabase.close();
  assert.equal(columns.includes("payload_digest"), true);
  assert.equal(metadata.schema_version, 2);
});


test("preserves failed-node workspace identity for safe orphan cleanup after restart", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "oar-task-graph-orphan-failed-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "recovery.sqlite");
  const journalKey = Buffer.alloc(32, 0x61);
  const recoveryEncryptionKey = Buffer.alloc(32, 0x62);
  const graph = validateTaskGraph({
    id: "graph-failed-workspace",
    nodes: [{ id: "failed", dependsOn: [], input: null }],
  });
  const store = new SqliteTaskGraphJournal({ databasePath, journalKey, recoveryEncryptionKey });
  const lease = await store.startGraph(graph, "process-before-failure", 1_000);
  const workspaceId = "workspace-failed-process";
  await store.appendWithLease(lease, {
    graphId: graph.id,
    type: "node.started",
    nodeId: "failed",
    attempt: 1,
    workspaceId,
    occurredAtMs: 2,
  });
  await store.appendWithLease(lease, {
    graphId: graph.id,
    type: "node.review-rejected",
    nodeId: "failed",
    attempt: 1,
    outputBytes: 4,
    failureCode: "REVIEW_REJECTED",
    occurredAtMs: 3,
  });
  await store.appendWithLease(lease, {
    graphId: graph.id,
    type: "node.failed",
    nodeId: "failed",
    attempt: 1,
    workspaceId,
    outputBytes: 4,
    failureCode: "EXECUTOR_FAILED",
    occurredAtMs: 4,
  });
  await store.appendWithLease(lease, {
    graphId: graph.id,
    type: "graph.failed",
    failureCode: "TASK_GRAPH_FAILED",
    occurredAtMs: 5,
  });
  store.close();

  await new Promise((resolve) => setTimeout(resolve, 1_100));
  const reopened = new SqliteTaskGraphJournal({ databasePath, journalKey, recoveryEncryptionKey });
  const recovered = await reopened.claimRecovery(graph.id, "process-after-failure", 5_000);
  const failed = recovered.nodes.find((node) => node.nodeId === "failed");
  assert.equal(failed.status, "failed");
  assert.equal(failed.workspaceId, workspaceId);
  assert.equal(recovered.totalOutputBytes, 4);
  await reopened.releaseLease(recovered.lease);
  reopened.close();
});
