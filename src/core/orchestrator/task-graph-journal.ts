import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
} from "node:fs";
import { dirname, isAbsolute } from "node:path";
import Database from "better-sqlite3";

export type TaskGraphEventType =
  | "graph.started"
  | "graph.completed"
  | "graph.failed"
  | "graph.cancelled"
  | "graph.needs-attention"
  | "node.started"
  | "node.completed"
  | "node.failed"
  | "node.review-rejected"
  | "node.blocked"
  | "node.cancelled"
  | "node.needs-attention";

export interface TaskGraphEventInput {
  readonly eventId?: string;
  readonly occurredAtMs: number;
  readonly graphId: string;
  readonly type: TaskGraphEventType;
  readonly nodeId?: string;
  readonly attempt?: number;
  readonly workspaceId?: string;
  readonly outputBytes?: number;
  readonly failureCode?: string;
}

export interface TaskGraphEvent extends TaskGraphEventInput {
  readonly eventId: string;
  readonly sequence: number;
}

export interface TaskGraphJournal {
  append(event: TaskGraphEventInput): Promise<TaskGraphEvent>;
}

export class TaskGraphJournalIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaskGraphJournalIntegrityError";
  }
}

export interface SqliteTaskGraphJournalOptions {
  readonly databasePath: string;
  /** Stable external 256-bit key; never store it in or beside the database. */
  readonly journalKey: Uint8Array;
  readonly busyTimeoutMs?: number;
}

interface EventRow {
  readonly sequence: number;
  readonly event_id: string;
  readonly graph_id: string;
  readonly node_id: string | null;
  readonly event_type: string;
  readonly occurred_at_ms: number;
  readonly attempt: number | null;
  readonly workspace_id: string | null;
  readonly output_bytes: number | null;
  readonly failure_code: string | null;
  readonly event_json: string;
  readonly previous_hash: string;
  readonly event_hash: string;
}

interface HeadRow {
  readonly sequence: number;
  readonly event_hash: string;
  readonly head_mac: string;
}

const SCHEMA_VERSION = 1;
const MIN_KEY_BYTES = 32;
const MAX_BUSY_TIMEOUT_MS = 2_147_483_647;
const ZERO_HASH = "0".repeat(64);
const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
const EVENT_TYPES: readonly TaskGraphEventType[] = [
  "graph.started", "graph.completed", "graph.failed", "graph.cancelled", "graph.needs-attention",
  "node.started", "node.completed", "node.failed", "node.review-rejected", "node.blocked",
  "node.cancelled", "node.needs-attention",
];

const CREATE_SCHEMA_SQL = [
  "CREATE TABLE IF NOT EXISTS task_graph_journal_events (",
  "  sequence INTEGER PRIMARY KEY CHECK(sequence > 0),",
  "  event_id TEXT NOT NULL UNIQUE,",
  "  graph_id TEXT NOT NULL,",
  "  node_id TEXT,",
  "  event_type TEXT NOT NULL CHECK(event_type IN (",
  "    'graph.started','graph.completed','graph.failed','graph.cancelled','graph.needs-attention',",
  "    'node.started','node.completed','node.failed','node.review-rejected','node.blocked',",
  "    'node.cancelled','node.needs-attention'",
  "  )),",
  "  occurred_at_ms INTEGER NOT NULL CHECK(occurred_at_ms >= 0),",
  "  attempt INTEGER CHECK(attempt IS NULL OR attempt > 0),",
  "  workspace_id TEXT,",
  "  output_bytes INTEGER CHECK(output_bytes IS NULL OR output_bytes >= 0),",
  "  failure_code TEXT,",
  "  event_json TEXT NOT NULL,",
  "  previous_hash TEXT NOT NULL CHECK(length(previous_hash) = 64),",
  "  event_hash TEXT NOT NULL UNIQUE CHECK(length(event_hash) = 64)",
  ") STRICT;",
  "CREATE INDEX IF NOT EXISTS task_graph_journal_graph_idx",
  "  ON task_graph_journal_events(graph_id, sequence);",
  "CREATE TABLE IF NOT EXISTS task_graph_journal_head (",
  "  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),",
  "  sequence INTEGER NOT NULL CHECK(sequence >= 0),",
  "  event_hash TEXT NOT NULL CHECK(length(event_hash) = 64),",
  "  head_mac TEXT NOT NULL CHECK(length(head_mac) = 64)",
  ") STRICT;",
  "CREATE TABLE IF NOT EXISTS task_graph_journal_meta (",
  "  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),",
  "  schema_version INTEGER NOT NULL",
  ") STRICT;",
  "CREATE TRIGGER IF NOT EXISTS task_graph_journal_no_update",
  "BEFORE UPDATE ON task_graph_journal_events",
  "BEGIN SELECT RAISE(ABORT, 'task graph journal is append-only'); END;",
  "CREATE TRIGGER IF NOT EXISTS task_graph_journal_no_delete",
  "BEFORE DELETE ON task_graph_journal_events",
  "BEGIN SELECT RAISE(ABORT, 'task graph journal is append-only'); END;",
].join("\n");

function requireString(value: unknown, label: string, maximum = 256): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > maximum ||
    value.includes("\u0000")
  ) {
    throw new TypeError(label + " must be a non-empty NUL-free string within its length limit");
  }
  return value;
}

function requireCount(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(label + " must be a non-negative safe integer");
  }
  return value;
}

function requirePositiveCount(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(label + " must be a positive safe integer");
  }
  return value;
}

type NormalizedTaskGraphEvent = Omit<TaskGraphEventInput, "eventId"> & {
  readonly eventId: string;
};

function normalizeEvent(input: TaskGraphEventInput): NormalizedTaskGraphEvent {
  if (input === null || typeof input !== "object") {
    throw new TypeError("Task graph event must be an object");
  }
  const type = input.type;
  if (!EVENT_TYPES.includes(type)) throw new TypeError("Task graph event type is unsupported");
  const graphId = requireString(input.graphId, "graphId", 128);
  const occurredAtMs = requireCount(input.occurredAtMs, "occurredAtMs");
  const eventId = input.eventId === undefined ? randomUUID() : requireString(input.eventId, "eventId", 128);
  const nodeEvent = type.startsWith("node.");
  const nodeId = input.nodeId === undefined ? undefined : requireString(input.nodeId, "nodeId", 128);
  if (nodeEvent && nodeId === undefined) throw new TypeError("Node events must include nodeId");
  if (!nodeEvent && nodeId !== undefined) throw new TypeError("Graph events must not include nodeId");
  const attempt = input.attempt === undefined ? undefined : requirePositiveCount(input.attempt, "attempt");
  const workspaceId = input.workspaceId === undefined
    ? undefined
    : requireString(input.workspaceId, "workspaceId", 128);
  const outputBytes = input.outputBytes === undefined
    ? undefined
    : requireCount(input.outputBytes, "outputBytes");
  const failureCode = input.failureCode === undefined
    ? undefined
    : requireString(input.failureCode, "failureCode", 128);

  if (type === "node.started" && (attempt === undefined || workspaceId === undefined)) {
    throw new TypeError("node.started requires attempt and opaque workspaceId metadata");
  }
  if (type === "node.completed" && (attempt === undefined || outputBytes === undefined)) {
    throw new TypeError("node.completed requires attempt and outputBytes");
  }
  if (
    (type === "node.failed" || type === "node.needs-attention" || type === "node.blocked") &&
    failureCode === undefined
  ) {
    throw new TypeError(type + " requires a failureCode");
  }

  return Object.freeze({
    eventId,
    occurredAtMs,
    graphId,
    type,
    ...(nodeId === undefined ? {} : { nodeId }),
    ...(attempt === undefined ? {} : { attempt }),
    ...(workspaceId === undefined ? {} : { workspaceId }),
    ...(outputBytes === undefined ? {} : { outputBytes }),
    ...(failureCode === undefined ? {} : { failureCode }),
  });
}

function eventJson(event: TaskGraphEventInput): string {
  return JSON.stringify({
    eventId: event.eventId,
    occurredAtMs: event.occurredAtMs,
    graphId: event.graphId,
    type: event.type,
    ...(event.nodeId === undefined ? {} : { nodeId: event.nodeId }),
    ...(event.attempt === undefined ? {} : { attempt: event.attempt }),
    ...(event.workspaceId === undefined ? {} : { workspaceId: event.workspaceId }),
    ...(event.outputBytes === undefined ? {} : { outputBytes: event.outputBytes }),
    ...(event.failureCode === undefined ? {} : { failureCode: event.failureCode }),
  });
}

function hmacHex(key: Buffer, value: string): string {
  return createHmac("sha256", key).update(value, "utf8").digest("hex");
}

function equalHex(left: string, right: string): boolean {
  if (!/^[a-f0-9]{64}$/u.test(left) || !/^[a-f0-9]{64}$/u.test(right)) return false;
  return timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}

function hashEvent(key: Buffer, sequence: number, previousHash: string, json: string): string {
  return hmacHex(key, "oar-task-graph-event-v1\0" + String(sequence) + "\0" + previousHash + "\0" + json);
}

function headMac(key: Buffer, sequence: number, hash: string): string {
  return hmacHex(key, "oar-task-graph-head-v1\0" + String(sequence) + "\0" + hash);
}

function verifyRowMetadata(row: EventRow): TaskGraphEventInput {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.event_json);
  } catch {
    throw new TaskGraphJournalIntegrityError("Task graph journal event JSON is invalid");
  }
  const event = normalizeEvent(parsed as TaskGraphEventInput);
  if (
    eventJson(event) !== row.event_json ||
    event.eventId !== row.event_id ||
    event.graphId !== row.graph_id ||
    (event.nodeId ?? null) !== row.node_id ||
    event.type !== row.event_type ||
    event.occurredAtMs !== row.occurred_at_ms ||
    (event.attempt ?? null) !== row.attempt ||
    (event.workspaceId ?? null) !== row.workspace_id ||
    (event.outputBytes ?? null) !== row.output_bytes ||
    (event.failureCode ?? null) !== row.failure_code
  ) {
    throw new TaskGraphJournalIntegrityError("Task graph journal indexed metadata differs from its authenticated event");
  }
  return event;
}

function verifyPrivatePath(path: string, directory: boolean): void {
  if (process.platform === "win32") return;
  const metadata = lstatSync(path);
  if (metadata.isSymbolicLink()) throw new TypeError("SQLite journal paths must not be symlinks");
  if (directory ? !metadata.isDirectory() : !metadata.isFile()) {
    throw new TypeError(directory ? "SQLite parent must be a directory" : "SQLite journal must be a regular file");
  }
  const getEffectiveUid = process.geteuid;
  if (typeof getEffectiveUid !== "function" || metadata.uid !== getEffectiveUid()) {
    throw new Error("SQLite journal paths must be owned by the effective runtime user");
  }
  if ((metadata.mode & 0o077) !== 0) {
    throw new Error("SQLite journal paths must not grant group or other permissions");
  }
}

export class InMemoryTaskGraphJournal implements TaskGraphJournal {
  readonly #events: TaskGraphEvent[] = [];

  async append(input: TaskGraphEventInput): Promise<TaskGraphEvent> {
    const event = normalizeEvent(input);
    const stored = Object.freeze({ ...event, sequence: this.#events.length + 1 });
    this.#events.push(stored);
    return stored;
  }

  snapshot(): readonly TaskGraphEvent[] {
    return Object.freeze([...this.#events]);
  }
}

/**
 * Dedicated append-only metadata journal with an external HMAC key. It never
 * stores task inputs, prompts, model outputs, tool arguments, or workspace paths.
 */
export class SqliteTaskGraphJournal implements TaskGraphJournal {
  readonly #database: Database.Database;
  readonly #key: Buffer;
  #closed = false;

  constructor(options: SqliteTaskGraphJournalOptions) {
    if (!isAbsolute(options.databasePath) || options.databasePath.trim() !== options.databasePath) {
      throw new TypeError("databasePath must be a trimmed absolute path");
    }
    if (!(options.journalKey instanceof Uint8Array) || options.journalKey.byteLength < MIN_KEY_BYTES) {
      throw new TypeError("journalKey must contain at least 256 bits");
    }
    const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
    if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 1 || busyTimeoutMs > MAX_BUSY_TIMEOUT_MS) {
      throw new RangeError("busyTimeoutMs must be between 1 and 2147483647");
    }

    const parent = dirname(options.databasePath);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    verifyPrivatePath(parent, true);
    if (existsSync(options.databasePath)) verifyPrivatePath(options.databasePath, false);
    this.#key = Buffer.from(options.journalKey);
    this.#database = new Database(options.databasePath);
    try {
      if (process.platform !== "win32") chmodSync(options.databasePath, 0o600);
      this.#database.pragma("foreign_keys = ON");
      this.#database.pragma("journal_mode = DELETE");
      this.#database.pragma("synchronous = FULL");
      this.#database.pragma("trusted_schema = OFF");
      this.#database.pragma("busy_timeout = " + String(busyTimeoutMs));
      this.#initialize();
      this.verifyIntegrity();
    } catch (error) {
      this.#database.close();
      this.#key.fill(0);
      throw error;
    }
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error("Task graph journal is closed");
  }

  #initialize(): void {
    const transaction = this.#database.transaction(() => {
      this.#database.exec(CREATE_SCHEMA_SQL);
      const metadata = this.#database.prepare(
        "SELECT schema_version FROM task_graph_journal_meta WHERE singleton = 1",
      ).get() as { schema_version: number } | undefined;
      if (metadata === undefined) {
        const count = this.#database.prepare(
          "SELECT COUNT(*) AS count FROM task_graph_journal_events",
        ).get() as { count: number };
        if (count.count !== 0) throw new TaskGraphJournalIntegrityError("Task graph events exist without schema metadata");
        this.#database.prepare(
          "INSERT INTO task_graph_journal_meta(singleton, schema_version) VALUES (1, ?)",
        ).run(SCHEMA_VERSION);
        this.#database.prepare(
          "INSERT INTO task_graph_journal_head(singleton, sequence, event_hash, head_mac) VALUES (1, 0, ?, ?)",
        ).run(ZERO_HASH, headMac(this.#key, 0, ZERO_HASH));
      } else if (metadata.schema_version !== SCHEMA_VERSION) {
        throw new TaskGraphJournalIntegrityError("Task graph journal schema version is unsupported");
      }
      const head = this.#database.prepare(
        "SELECT sequence, event_hash, head_mac FROM task_graph_journal_head WHERE singleton = 1",
      ).get() as HeadRow | undefined;
      if (head === undefined) throw new TaskGraphJournalIntegrityError("Task graph journal head is missing");
    });
    transaction.immediate();
  }

  verifyIntegrity(): void {
    this.#assertOpen();
    const read = this.#database.transaction((): void => {
      const head = this.#database.prepare(
        "SELECT sequence, event_hash, head_mac FROM task_graph_journal_head WHERE singleton = 1",
      ).get() as HeadRow | undefined;
      if (head === undefined) throw new TaskGraphJournalIntegrityError("Task graph journal head is missing");
      if (!equalHex(head.head_mac, headMac(this.#key, head.sequence, head.event_hash))) {
        throw new TaskGraphJournalIntegrityError("Task graph journal head authentication failed");
      }

      const rows = this.#database.prepare(
        "SELECT sequence,event_id,graph_id,node_id,event_type,occurred_at_ms,attempt,workspace_id,output_bytes,failure_code,event_json,previous_hash,event_hash FROM task_graph_journal_events ORDER BY sequence",
      ).all() as EventRow[];
      let sequence = 0;
      let previousHash = ZERO_HASH;
      for (const row of rows) {
        sequence += 1;
        if (row.sequence !== sequence || row.previous_hash !== previousHash) {
          throw new TaskGraphJournalIntegrityError("Task graph journal sequence or hash chain is invalid");
        }
        const expected = hashEvent(this.#key, row.sequence, row.previous_hash, row.event_json);
        if (!equalHex(row.event_hash, expected)) {
          throw new TaskGraphJournalIntegrityError("Task graph journal event authentication failed");
        }
        verifyRowMetadata(row);
        previousHash = row.event_hash;
      }
      if (head.sequence !== sequence || head.event_hash !== previousHash) {
        throw new TaskGraphJournalIntegrityError("Task graph journal head does not match event rows");
      }
    });
    read.deferred();
  }

  async append(input: TaskGraphEventInput): Promise<TaskGraphEvent> {
    this.#assertOpen();
    const event = normalizeEvent(input);
    const json = eventJson(event);
    const append = this.#database.transaction((): TaskGraphEvent => {
      this.#verifyWithinWrite();
      const head = this.#database.prepare(
        "SELECT sequence, event_hash FROM task_graph_journal_head WHERE singleton = 1",
      ).get() as { sequence: number; event_hash: string } | undefined;
      if (head === undefined) throw new TaskGraphJournalIntegrityError("Task graph journal head is missing");
      const sequence = head.sequence + 1;
      const hash = hashEvent(this.#key, sequence, head.event_hash, json);
      const inserted = this.#database.prepare(
        "INSERT INTO task_graph_journal_events(sequence,event_id,graph_id,node_id,event_type,occurred_at_ms,attempt,workspace_id,output_bytes,failure_code,event_json,previous_hash,event_hash) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
      ).run(
        sequence,
        event.eventId,
        event.graphId,
        event.nodeId ?? null,
        event.type,
        event.occurredAtMs,
        event.attempt ?? null,
        event.workspaceId ?? null,
        event.outputBytes ?? null,
        event.failureCode ?? null,
        json,
        head.event_hash,
        hash,
      );
      if (inserted.changes !== 1) throw new TaskGraphJournalIntegrityError("Task graph event insert did not write exactly one row");
      const updated = this.#database.prepare(
        "UPDATE task_graph_journal_head SET sequence = ?, event_hash = ?, head_mac = ? WHERE singleton = 1",
      ).run(sequence, hash, headMac(this.#key, sequence, hash));
      if (updated.changes !== 1) throw new TaskGraphJournalIntegrityError("Task graph journal head update did not write exactly one row");
      return Object.freeze({ ...event, sequence });
    });
    const result = append.immediate();
    this.verifyIntegrity();
    return result;
  }

  #verifyWithinWrite(): void {
    const head = this.#database.prepare(
      "SELECT sequence, event_hash, head_mac FROM task_graph_journal_head WHERE singleton = 1",
    ).get() as HeadRow | undefined;
    if (head === undefined || !equalHex(head.head_mac, headMac(this.#key, head.sequence, head.event_hash))) {
      throw new TaskGraphJournalIntegrityError("Task graph journal head authentication failed");
    }
    const rows = this.#database.prepare(
      "SELECT sequence,event_id,graph_id,node_id,event_type,occurred_at_ms,attempt,workspace_id,output_bytes,failure_code,event_json,previous_hash,event_hash FROM task_graph_journal_events ORDER BY sequence",
    ).all() as EventRow[];
    let expectedSequence = 0;
    let previousHash = ZERO_HASH;
    for (const row of rows) {
      expectedSequence += 1;
      if (
        row.sequence !== expectedSequence ||
        row.previous_hash !== previousHash ||
        !equalHex(row.event_hash, hashEvent(this.#key, row.sequence, row.previous_hash, row.event_json))
      ) {
        throw new TaskGraphJournalIntegrityError("Task graph journal event chain verification failed");
      }
      verifyRowMetadata(row);
      previousHash = row.event_hash;
    }
    if (head.sequence !== expectedSequence || head.event_hash !== previousHash) {
      throw new TaskGraphJournalIntegrityError("Task graph journal head does not match event rows");
    }
  }

  readGraphEvents(graphId: string): readonly TaskGraphEvent[] {
    this.#assertOpen();
    const id = requireString(graphId, "graphId", 128);
    let events: readonly TaskGraphEvent[] = Object.freeze([]);
    const read = this.#database.transaction((): void => {
      this.#verifyWithinWrite();
      const rows = this.#database.prepare(
        "SELECT sequence, event_json FROM task_graph_journal_events WHERE graph_id = ? ORDER BY sequence",
      ).all(id) as Array<{ sequence: number; event_json: string }>;
      events = Object.freeze(rows.map((row) => {
        const parsed = normalizeEvent(JSON.parse(row.event_json) as TaskGraphEventInput);
        return Object.freeze({ ...parsed, sequence: row.sequence });
      }));
    });
    read.deferred();
    return events;
  }

  close(): void {
    if (this.#closed) return;
    this.#database.close();
    this.#key.fill(0);
    this.#closed = true;
  }
}
