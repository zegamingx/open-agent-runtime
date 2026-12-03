import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import {
  InMemoryTaskGraphJournal,
  SqliteTaskGraphJournal,
} from "../../src/core/orchestrator/task-graph-journal.ts";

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
