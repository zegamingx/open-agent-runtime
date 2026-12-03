import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import {
  RuntimeEventIntegrityError,
  SqliteRuntimeEventJournal,
} from "../../src/runtime/storage/sqlite-event-journal.ts";

function createDirectory() {
  return mkdtempSync(join(tmpdir(), "oar-event-journal-"));
}

function createEventKey() {
  return randomBytes(32);
}

function openJournal(directory, eventKey) {
  return new SqliteRuntimeEventJournal({
    databasePath: join(directory, "events.sqlite"),
    eventKey,
  });
}

function createEvent(type, overrides = {}) {
  const identity = {
    sessionId: "session-001",
    userId: "user-001",
    agentId: "agent-default",
    providerId: "test-provider",
    ...overrides.identity,
  };
  const dataByType = {
    "run.started": { inputCharacters: 12, hasSystemInstruction: false },
    "provider.requested": { messageCount: 1 },
    "provider.responded": {
      outputCharacters: 18,
      finishReason: "stop",
      proposedToolCalls: 0,
    },
    "run.completed": { durationMs: 24, outputCharacters: 18 },
    "run.failed": { failureCode: "PROVIDER_FAILURE" },
  };
  return {
    eventId: overrides.eventId ?? "event-" + type,
    occurredAtMs: overrides.occurredAtMs ?? 1_800_000_000_000,
    type,
    ...identity,
    data: overrides.data ?? dataByType[type],
  };
}

async function appendCompletedSession(journal, sessionId = "session-001") {
  const identity = { identity: { sessionId } };
  await journal.append(createEvent("run.started", {
    ...identity,
    eventId: "event-started-" + sessionId,
  }));
  await journal.append(createEvent("provider.requested", {
    ...identity,
    eventId: "event-requested-" + sessionId,
  }));
  await journal.append(createEvent("provider.responded", {
    ...identity,
    eventId: "event-responded-" + sessionId,
  }));
  await journal.append(createEvent("run.completed", {
    ...identity,
    eventId: "event-completed-" + sessionId,
  }));
}

test("persists a complete metadata-only session across journal restarts", async () => {
  const directory = createDirectory();
  const eventKey = createEventKey();
  const first = openJournal(directory, eventKey);
  await appendCompletedSession(first);
  first.close();

  const second = openJournal(directory, eventKey);
  const events = second.readSessionEvents("session-001");
  assert.deepEqual(events.map((event) => event.type), [
    "run.started",
    "provider.requested",
    "provider.responded",
    "run.completed",
  ]);
  assert.deepEqual(events.map((event) => event.sequence), [1, 2, 3, 4]);

  const session = second.getSession("session-001");
  assert.equal(session.status, "completed");
  assert.equal(session.userId, "user-001");
  assert.equal(session.lastSequence, 4);
  assert.equal(second.listSessions("user-001")[0].sessionId, "session-001");
  second.close();
  rmSync(directory, { recursive: true, force: true });
});

test("supports bounded event pagination and stable global sequencing", async () => {
  const directory = createDirectory();
  const eventKey = createEventKey();
  const journal = openJournal(directory, eventKey);
  await appendCompletedSession(journal, "session-a");
  await appendCompletedSession(journal, "session-b");

  const page = journal.readSessionEvents("session-b", { afterSequence: 4, limit: 2 });
  assert.deepEqual(page.map((event) => event.sequence), [5, 6]);
  assert.throws(() => journal.readSessionEvents("session-b", { limit: 1_001 }), RangeError);
  assert.throws(() => journal.readSessionEvents("session-b", { afterSequence: -1 }), RangeError);
  assert.equal(journal.listSessions("user-001").length, 2);
  journal.close();
  rmSync(directory, { recursive: true, force: true });
});

test("enforces session lifecycle transitions and immutable session identity", async () => {
  const directory = createDirectory();
  const journal = openJournal(directory, createEventKey());
  await journal.append(createEvent("run.started"));

  await assert.rejects(
    journal.append(createEvent("run.started", { eventId: "event-duplicate-start" })),
    /must begin with run.started|Invalid runtime session transition/,
  );
  await assert.rejects(
    journal.append(createEvent("provider.responded", { eventId: "event-out-of-order" })),
    /Invalid runtime session transition/,
  );
  await assert.rejects(
    journal.append(createEvent("provider.requested", {
      eventId: "event-identity-change",
      identity: { providerId: "different-provider" },
    })),
    /identity cannot change/,
  );

  await journal.append(createEvent("provider.requested", { eventId: "event-requested" }));
  await journal.append(createEvent("provider.responded", { eventId: "event-responded" }));
  await journal.append(createEvent("run.completed", { eventId: "event-completed" }));
  await assert.rejects(
    journal.append(createEvent("run.failed", { eventId: "event-after-terminal" })),
    /Invalid runtime session transition/,
  );
  journal.close();
  rmSync(directory, { recursive: true, force: true });
});

test("rejects prompts, model output, and arbitrary payload keys from journal metadata", async () => {
  const directory = createDirectory();
  const journal = openJournal(directory, createEventKey());
  await assert.rejects(
    journal.append(createEvent("run.started", {
      data: {
        inputCharacters: 12,
        hasSystemInstruction: false,
        prompt: "must-not-be-stored",
      },
    })),
    /metadata contract/,
  );
  const symbolPayload = {
    inputCharacters: 12,
    hasSystemInstruction: false,
    [Symbol("hidden")]: "must-not-be-stored",
  };
  await assert.rejects(
    journal.append(createEvent("run.started", { data: symbolPayload })),
    /symbol keys/,
  );
  const hiddenPayload = { inputCharacters: 12, hasSystemInstruction: false };
  Object.defineProperty(hiddenPayload, "prompt", { value: "hidden", enumerable: false });
  await assert.rejects(
    journal.append(createEvent("run.started", { data: hiddenPayload })),
    /metadata contract|enumerable data properties only/,
  );
  const accessorPayload = { inputCharacters: 12, hasSystemInstruction: false };
  Object.defineProperty(accessorPayload, "hasSystemInstruction", {
    enumerable: true,
    get() { throw new Error("getter must not execute"); },
  });
  await assert.rejects(
    journal.append(createEvent("run.started", { data: accessorPayload })),
    /data properties only/,
  );
  await journal.append(createEvent("run.started"));
  await assert.rejects(
    journal.append(createEvent("run.failed", {
      data: { failureCode: "private-provider-error: secret" },
    })),
    /failureCode is not a supported/,
  );
  journal.close();

  const databaseBytes = readFileSync(join(directory, "events.sqlite"));
  assert.equal(databaseBytes.includes(Buffer.from("must-not-be-stored")), false);
  assert.equal(databaseBytes.includes(Buffer.from("private-provider-error")), false);
  rmSync(directory, { recursive: true, force: true });
});

test("detects event tampering and rejects an incorrect external HMAC key", async () => {
  const directory = createDirectory();
  const eventKey = createEventKey();
  const journal = openJournal(directory, eventKey);
  await journal.append(createEvent("run.started"));
  await journal.append(createEvent("provider.requested", { eventId: "event-requested" }));
  journal.close();

  const database = new Database(join(directory, "events.sqlite"));
  database.exec(
    "DROP TRIGGER runtime_event_journal_no_update; " +
      "UPDATE runtime_event_journal_events " +
      "SET event_json = replace(event_json, 'inputCharacters', 'tamperedField') " +
      "WHERE sequence = 1;",
  );
  database.close();

  assert.throws(() => openJournal(directory, eventKey), RuntimeEventIntegrityError);
  rmSync(directory, { recursive: true, force: true });

  const wrongKeyDirectory = createDirectory();
  const correctKey = createEventKey();
  const first = openJournal(wrongKeyDirectory, correctKey);
  await first.append(createEvent("run.started"));
  first.close();
  assert.throws(
    () => openJournal(wrongKeyDirectory, createEventKey()),
    RuntimeEventIntegrityError,
  );
  rmSync(wrongKeyDirectory, { recursive: true, force: true });
});

test("refuses to append after the open journal is tampered with externally", async () => {
  const directory = createDirectory();
  const eventKey = createEventKey();
  const journal = openJournal(directory, eventKey);
  await journal.append(createEvent("run.started"));

  const database = new Database(join(directory, "events.sqlite"));
  database.exec(
    "DROP TRIGGER runtime_event_journal_no_update; " +
      "UPDATE runtime_event_journal_events " +
      "SET event_json = replace(event_json, 'inputCharacters', 'tamperedField') " +
      "WHERE sequence = 1;",
  );
  database.close();

  assert.throws(
    () => journal.readSessionEvents("session-001"),
    RuntimeEventIntegrityError,
  );
  await assert.rejects(
    journal.append(createEvent("provider.requested", { eventId: "event-requested" })),
    RuntimeEventIntegrityError,
  );
  journal.close();
  rmSync(directory, { recursive: true, force: true });
});

test("requires a private database path and a strong external event key", () => {
  const directory = createDirectory();
  assert.throws(() => new SqliteRuntimeEventJournal({
    databasePath: "relative-events.sqlite",
    eventKey: createEventKey(),
  }), /must be absolute/);
  assert.throws(() => new SqliteRuntimeEventJournal({
    databasePath: join(directory, "weak.sqlite"),
    eventKey: randomBytes(16),
  }), /at least 32 bytes/);
  rmSync(directory, { recursive: true, force: true });
});

test("integrates with AgentRuntime and persists lifecycle metadata without conversation content", async () => {
  const { AgentRuntime } = await import("../../src/runtime/agent-runtime.ts");
  const directory = createDirectory();
  const eventKey = createEventKey();
  const journal = openJournal(directory, eventKey);
  let generatedId = 0;
  let clock = 1_900_000_000_000;
  const provider = {
    id: "test-provider",
    async generate() {
      return {
        text: "private model response",
        finishReason: "stop",
        model: "test-model",
      };
    },
  };
  const runtime = new AgentRuntime({
    provider,
    journal,
    createId: () => "runtime-id-" + String(++generatedId),
    now: () => clock++,
  });
  const runtimeUserId = "使用者 Nando@example.test";

  const result = await runtime.run({
    userId: runtimeUserId,
    input: "private prompt text",
  });
  journal.close();

  const reopened = openJournal(directory, eventKey);
  const events = reopened.readSessionEvents(result.sessionId);
  assert.deepEqual(events.map((event) => event.type), [
    "run.started",
    "provider.requested",
    "provider.responded",
    "run.completed",
  ]);
  assert.equal(reopened.getSession(result.sessionId).status, "completed");
  assert.equal(reopened.getSession(result.sessionId).userId, runtimeUserId);
  assert.equal(reopened.listSessions(runtimeUserId)[0].sessionId, result.sessionId);
  const persisted = JSON.stringify(events);
  assert.equal(persisted.includes("private prompt text"), false);
  assert.equal(persisted.includes("private model response"), false);
  assert.equal(persisted.includes("test-model"), false);
  reopened.close();
  rmSync(directory, { recursive: true, force: true });
});


test("captures Proxy-backed metadata values once and rejects event accessors without invoking them", async () => {
  const directory = createDirectory();
  const journal = openJournal(directory, createEventKey());
  await journal.append(createEvent("run.started"));
  await journal.append(createEvent("provider.requested", { eventId: "event-requested" }));

  let finishReasonReads = 0;
  const data = new Proxy({
    outputCharacters: 8,
    finishReason: "stop",
    proposedToolCalls: 0,
  }, {
    get(target, property, receiver) {
      if (property === "finishReason") {
        finishReasonReads += 1;
        return finishReasonReads === 1 ? "stop" : 42;
      }
      return Reflect.get(target, property, receiver);
    },
  });
  await journal.append(createEvent("provider.responded", {
    eventId: "event-responded",
    data,
  }));
  assert.equal(finishReasonReads, 0);
  assert.equal(journal.readSessionEvents("session-001")[2].data.finishReason, "stop");

  let typeReads = 0;
  const accessorEvent = createEvent("run.started", { eventId: "event-accessor" });
  Object.defineProperty(accessorEvent, "type", {
    enumerable: true,
    configurable: true,
    get() {
      typeReads += 1;
      return "run.started";
    },
  });
  await assert.rejects(
    journal.append(accessorEvent),
    /enumerable data properties only/,
  );
  assert.equal(typeReads, 0);
  journal.close();
  rmSync(directory, { recursive: true, force: true });
});

test("rejects additional write triggers before appending any event", async () => {
  const directory = createDirectory();
  const eventKey = createEventKey();
  const journal = openJournal(directory, eventKey);
  const database = new Database(join(directory, "events.sqlite"));
  database.exec(
    "CREATE TRIGGER unexpected_event_writer AFTER INSERT ON runtime_event_journal_events " +
      "BEGIN UPDATE runtime_event_journal_head SET sequence = sequence + 100 WHERE singleton = 1; END;",
  );
  database.close();

  await assert.rejects(
    journal.append(createEvent("run.started")),
    RuntimeEventIntegrityError,
  );
  journal.close();
  const persisted = new Database(join(directory, "events.sqlite"));
  const eventCount = persisted.prepare(
    "SELECT COUNT(*) AS count FROM runtime_event_journal_events",
  ).get().count;
  const head = persisted.prepare(
    "SELECT sequence FROM runtime_event_journal_head WHERE singleton = 1",
  ).get();
  persisted.close();
  assert.equal(eventCount, 0);
  assert.equal(head.sequence, 0);
  rmSync(directory, { recursive: true, force: true });
});

test("does not recreate a missing head in an already initialized empty journal", () => {
  const directory = createDirectory();
  const eventKey = createEventKey();
  const journal = openJournal(directory, eventKey);
  journal.close();

  const database = new Database(join(directory, "events.sqlite"));
  database.prepare("DELETE FROM runtime_event_journal_head WHERE singleton = 1").run();
  database.close();

  assert.throws(
    () => openJournal(directory, eventKey),
    RuntimeEventIntegrityError,
  );
  rmSync(directory, { recursive: true, force: true });
});

test("rejects driver-normalized paths and invalid busy timeouts before filesystem changes", () => {
  const directory = createDirectory();
  const eventKey = createEventKey();
  assert.throws(
    () => new SqliteRuntimeEventJournal({
      databasePath: join(directory, "trailing-space.sqlite "),
      eventKey,
    }),
    /leading or trailing whitespace/,
  );

  const timeoutDirectory = join(directory, "invalid-timeout-parent");
  assert.throws(
    () => new SqliteRuntimeEventJournal({
      databasePath: join(timeoutDirectory, "events.sqlite"),
      eventKey,
      busyTimeoutMs: 2_147_483_648,
    }),
    /2147483647/,
  );
  assert.equal(existsSync(timeoutDirectory), false);
  rmSync(directory, { recursive: true, force: true });
});


test("persists JOURNAL_FAILURE as a distinct terminal session outcome", async () => {
  const directory = createDirectory();
  const eventKey = createEventKey();
  const journal = openJournal(directory, eventKey);
  await journal.append(createEvent("run.started"));
  await journal.append(createEvent("run.failed", {
    eventId: "event-journal-failed",
    data: { failureCode: "JOURNAL_FAILURE" },
  }));
  const summary = journal.getSession("session-001");
  assert.equal(summary.status, "failed");
  assert.equal(summary.failureCode, "JOURNAL_FAILURE");
  journal.close();
  rmSync(directory, { recursive: true, force: true });
});


test("accepts repeated provider request/response cycles in one bounded session", async () => {
  const directory = createDirectory();
  const journal = openJournal(directory, createEventKey());
  await journal.append(createEvent("run.started", { eventId: "event-loop-started" }));
  await journal.append(createEvent("provider.requested", { eventId: "event-loop-request-1", data: { messageCount: 2 } }));
  await journal.append(createEvent("provider.responded", {
    eventId: "event-loop-response-1", data: { outputCharacters: 0, finishReason: "tool-calls", proposedToolCalls: 1 },
  }));
  await journal.append(createEvent("provider.requested", { eventId: "event-loop-request-2", data: { messageCount: 4 } }));
  await journal.append(createEvent("provider.responded", {
    eventId: "event-loop-response-2", data: { outputCharacters: 20, finishReason: "stop", proposedToolCalls: 0 },
  }));
  await journal.append(createEvent("run.completed", {
    eventId: "event-loop-completed", data: { durationMs: 30, outputCharacters: 20 },
  }));
  assert.deepEqual(journal.readSessionEvents("session-001").map((event) => event.type), [
    "run.started", "provider.requested", "provider.responded",
    "provider.requested", "provider.responded", "run.completed",
  ]);
  assert.equal(journal.getSession("session-001").status, "completed");
  journal.close();
  rmSync(directory, { recursive: true, force: true });
});
