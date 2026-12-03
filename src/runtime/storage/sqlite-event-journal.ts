import { createHmac, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import Database from "better-sqlite3";
import type {
  RuntimeEvent,
  RuntimeEventJournal,
  RuntimeEventType,
} from "../event-journal.ts";

export interface SqliteRuntimeEventJournalOptions {
  /** Use a dedicated file, separate from SqliteRuntimeStore because their migrations are independent. */
  readonly databasePath: string;
  /** Stable 256-bit key from an OS keystore or external secret manager. Never store it beside the DB. */
  readonly eventKey: Uint8Array;
  readonly busyTimeoutMs?: number;
}

export interface RuntimeSessionSummary {
  readonly sessionId: string;
  readonly userId: string;
  readonly agentId: string;
  readonly providerId: string;
  readonly startedAtMs: number;
  readonly updatedAtMs: number;
  readonly lastSequence: number;
  readonly status: "running" | "completed" | "failed";
  readonly failureCode?: string;
}

export interface RuntimeEventReadOptions {
  readonly afterSequence?: number;
  readonly limit?: number;
}

export class RuntimeEventIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RuntimeEventIntegrityError";
  }
}

interface EventHeadRow {
  readonly sequence: number;
  readonly event_hash: string;
  readonly head_mac: string;
}

interface EventRow {
  readonly sequence: number;
  readonly event_id: string;
  readonly occurred_at_ms: number;
  readonly event_type: string;
  readonly session_id: string;
  readonly user_id: string;
  readonly agent_id: string;
  readonly provider_id: string;
  readonly event_json: string;
  readonly previous_hash: string;
  readonly event_hash: string;
}

interface SessionState {
  readonly lastEvent: RuntimeEvent;
}

const SCHEMA_VERSION = 1;
const ZERO_HASH = "0".repeat(64);
const MIN_KEY_BYTES = 32;
const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
const MAX_SQLITE_BUSY_TIMEOUT_MS = 2_147_483_647;
const MAX_ID_LENGTH = 256;
const MAX_PAGE_SIZE = 1_000;
const EVENT_TYPES: readonly RuntimeEventType[] = [
  "run.started",
  "provider.requested",
  "provider.responded",
  "run.completed",
  "run.failed",
];
const FAILURE_CODES = new Set([
  "INVALID_REQUEST",
  "ABORTED",
  "PROVIDER_FAILURE",
  "PROVIDER_PROTOCOL_ERROR",
  "OUTPUT_LIMIT_EXCEEDED",
  "TOOL_EXECUTION_NOT_AVAILABLE",
  "JOURNAL_FAILURE",
  "CONTEXT_LIMIT_EXCEEDED",
  "PROVIDER_TURN_LIMIT_EXCEEDED",
  "TOOL_CALL_LIMIT_EXCEEDED",
  "TOOL_EXECUTION_FAILED",
  "APPROVAL_RESOLUTION_FAILED",
]);
const FINISH_REASONS = new Set([
  "stop",
  "length",
  "content-filter",
  "incomplete",
  "tool-calls",
]);
const ALLOWED_TRANSITIONS: Readonly<Record<RuntimeEventType, readonly RuntimeEventType[]>> = {
  "run.started": ["provider.requested", "run.failed"],
  "provider.requested": ["provider.responded", "run.failed"],
  "provider.responded": ["provider.requested", "run.completed", "run.failed"],
  "run.completed": [],
  "run.failed": [],
};

const CREATE_SCHEMA_SQL = [
  "CREATE TABLE IF NOT EXISTS runtime_event_journal_events (",
  "  sequence INTEGER PRIMARY KEY CHECK(sequence > 0),",
  "  event_id TEXT NOT NULL UNIQUE,",
  "  occurred_at_ms INTEGER NOT NULL CHECK(occurred_at_ms >= 0),",
  "  event_type TEXT NOT NULL CHECK(event_type IN (",
  "    'run.started', 'provider.requested', 'provider.responded',",
  "    'run.completed', 'run.failed'",
  "  )),",
  "  session_id TEXT NOT NULL,",
  "  user_id TEXT NOT NULL,",
  "  agent_id TEXT NOT NULL,",
  "  provider_id TEXT NOT NULL,",
  "  event_json TEXT NOT NULL,",
  "  previous_hash TEXT NOT NULL CHECK(length(previous_hash) = 64),",
  "  event_hash TEXT NOT NULL UNIQUE CHECK(length(event_hash) = 64)",
  ") STRICT;",
  "CREATE INDEX IF NOT EXISTS runtime_event_journal_session_idx " +
    "ON runtime_event_journal_events(session_id, sequence);",
  "CREATE INDEX IF NOT EXISTS runtime_event_journal_user_idx " +
    "ON runtime_event_journal_events(user_id, event_type, sequence);",
  "CREATE TABLE IF NOT EXISTS runtime_event_journal_head (",
  "  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),",
  "  sequence INTEGER NOT NULL CHECK(sequence >= 0),",
  "  event_hash TEXT NOT NULL CHECK(length(event_hash) = 64),",
  "  head_mac TEXT NOT NULL CHECK(length(head_mac) = 64)",
  ") STRICT;",
  "CREATE TRIGGER IF NOT EXISTS runtime_event_journal_no_update",
  "BEFORE UPDATE ON runtime_event_journal_events",
  "BEGIN SELECT RAISE(ABORT, 'runtime journal events are append-only'); END;",
  "CREATE TRIGGER IF NOT EXISTS runtime_event_journal_no_delete",
  "BEFORE DELETE ON runtime_event_journal_events",
  "BEGIN SELECT RAISE(ABORT, 'runtime journal events are append-only'); END;",
].join("\n");

function requireNonEmpty(
  value: unknown,
  label: string,
  maxLength = MAX_ID_LENGTH,
): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.includes("\u0000") ||
    value.length > maxLength
  ) {
    throw new TypeError(label + " must be a non-empty string within its length limit");
  }
  return value;
}

function requireTimestamp(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(label + " must be a non-negative safe-integer timestamp");
  }
  return value;
}

function requireCount(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(label + " must be a non-negative safe integer");
  }
  return value;
}

function hmacHex(key: Buffer, message: string): string {
  return createHmac("sha256", key).update(message, "utf8").digest("hex");
}

function equalHex(left: string, right: string): boolean {
  if (!/^[a-f0-9]{64}$/.test(left) || !/^[a-f0-9]{64}$/.test(right)) {
    return false;
  }
  return timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}

function verifyPrivatePermissions(path: string, directory: boolean): void {
  if (process.platform === "win32") return;
  const metadata = lstatSync(path);
  if (metadata.isSymbolicLink()) {
    throw new TypeError("Database paths must not be symbolic links");
  }
  if (directory ? !metadata.isDirectory() : !metadata.isFile()) {
    throw new TypeError(directory ? "Database parent must be a directory" : "Database must be a regular file");
  }
  const getEffectiveUid = process.geteuid;
  if (typeof getEffectiveUid !== "function") {
    throw new Error("The runtime platform does not expose an effective user ID");
  }
  if (metadata.uid !== getEffectiveUid()) {
    throw new Error("Database paths must be owned by the effective runtime user");
  }
  if ((metadata.mode & 0o077) !== 0) {
    throw new Error(
      (directory ? "Database directory" : "Database file") +
        " must not grant group or other permissions",
    );
  }
}

function normalizeEventData(
  type: RuntimeEventType,
  value: unknown,
): Readonly<Record<string, string | number | boolean>> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Runtime event data must be a plain metadata object");
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError("Runtime event data must not have a custom prototype");
  }
  const ownKeys = Reflect.ownKeys(value);
  if (ownKeys.some((key) => typeof key !== "string")) {
    throw new TypeError("Runtime event data must not contain symbol keys");
  }

  const keys = (ownKeys as string[]).sort();
  const values: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      descriptor === undefined ||
      descriptor.enumerable !== true ||
      !("value" in descriptor)
    ) {
      throw new TypeError("Runtime event data must use enumerable data properties only");
    }
    // Capture the descriptor value once. Never re-read a Proxy-backed source property.
    values[key] = descriptor.value;
  }

  const requireExactKeys = (expected: readonly string[]): void => {
    const expectedKeys = [...expected].sort();
    if (
      keys.length !== expectedKeys.length ||
      keys.some((key, index) => key !== expectedKeys[index])
    ) {
      throw new TypeError("Runtime event data does not match the metadata contract for " + type);
    }
  };

  switch (type) {
    case "run.started": {
      requireExactKeys(["inputCharacters", "hasSystemInstruction"]);
      const inputCharacters = requireCount(values["inputCharacters"], "inputCharacters");
      const hasSystemInstruction = values["hasSystemInstruction"];
      if (typeof hasSystemInstruction !== "boolean") {
        throw new TypeError("hasSystemInstruction must be a boolean");
      }
      return Object.freeze({ inputCharacters, hasSystemInstruction });
    }
    case "provider.requested": {
      requireExactKeys(["messageCount"]);
      const messageCount = requireCount(values["messageCount"], "messageCount");
      if (messageCount < 1) throw new RangeError("messageCount must be at least one");
      return Object.freeze({ messageCount });
    }
    case "provider.responded": {
      requireExactKeys(["outputCharacters", "finishReason", "proposedToolCalls"]);
      const outputCharacters = requireCount(values["outputCharacters"], "outputCharacters");
      const finishReason = values["finishReason"];
      const proposedToolCalls = requireCount(values["proposedToolCalls"], "proposedToolCalls");
      if (typeof finishReason !== "string" || !FINISH_REASONS.has(finishReason)) {
        throw new TypeError("finishReason is not supported");
      }
      return Object.freeze({ outputCharacters, finishReason, proposedToolCalls });
    }
    case "run.completed": {
      requireExactKeys(["durationMs", "outputCharacters"]);
      const durationMs = requireCount(values["durationMs"], "durationMs");
      const outputCharacters = requireCount(values["outputCharacters"], "outputCharacters");
      return Object.freeze({ durationMs, outputCharacters });
    }
    case "run.failed": {
      requireExactKeys(["failureCode"]);
      const failureCode = values["failureCode"];
      if (typeof failureCode !== "string" || !FAILURE_CODES.has(failureCode)) {
        throw new TypeError("failureCode is not a supported runtime failure code");
      }
      return Object.freeze({ failureCode });
    }
  }
}

function normalizeEvent(event: Omit<RuntimeEvent, "sequence">): Omit<RuntimeEvent, "sequence"> {
  if (event === null || typeof event !== "object" || Array.isArray(event)) {
    throw new TypeError("Runtime event must be a plain object");
  }
  const prototype = Object.getPrototypeOf(event);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError("Runtime event must not have a custom prototype");
  }

  const ownKeys = Reflect.ownKeys(event);
  if (ownKeys.some((key) => typeof key !== "string")) {
    throw new TypeError("Runtime event must not contain symbol keys");
  }
  const keys = (ownKeys as string[]).sort();
  const expectedKeys = [
    "agentId",
    "data",
    "eventId",
    "occurredAtMs",
    "providerId",
    "sessionId",
    "type",
    "userId",
  ];
  if (
    keys.length !== expectedKeys.length ||
    keys.some((key, index) => key !== expectedKeys[index])
  ) {
    throw new TypeError("Runtime event does not match the lifecycle event contract");
  }

  const values: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(event, key);
    if (
      descriptor === undefined ||
      descriptor.enumerable !== true ||
      !("value" in descriptor)
    ) {
      throw new TypeError("Runtime event must use enumerable data properties only");
    }
    values[key] = descriptor.value;
  }

  const typeValue = values["type"];
  if (typeof typeValue !== "string" || !EVENT_TYPES.includes(typeValue as RuntimeEventType)) {
    throw new TypeError("Runtime event type is not supported");
  }
  const type = typeValue as RuntimeEventType;

  return Object.freeze({
    eventId: requireNonEmpty(values["eventId"], "eventId"),
    occurredAtMs: requireTimestamp(values["occurredAtMs"] as number, "occurredAtMs"),
    type,
    sessionId: requireNonEmpty(values["sessionId"], "sessionId"),
    userId: requireNonEmpty(values["userId"], "userId", Number.MAX_SAFE_INTEGER),
    agentId: requireNonEmpty(values["agentId"], "agentId"),
    providerId: requireNonEmpty(values["providerId"], "providerId"),
    data: normalizeEventData(type, values["data"]),
  });
}

function canonicalEvent(event: Omit<RuntimeEvent, "sequence">): string {
  return JSON.stringify(event);
}

function assertTransition(event: RuntimeEvent, previous: RuntimeEvent | undefined): void {
  if (previous === undefined) {
    if (event.type !== "run.started") {
      throw new TypeError("A runtime session must begin with run.started");
    }
    return;
  }
  if (
    event.userId !== previous.userId ||
    event.agentId !== previous.agentId ||
    event.providerId !== previous.providerId
  ) {
    throw new TypeError("Runtime session identity cannot change during a run");
  }
  const allowed = ALLOWED_TRANSITIONS[previous.type];
  if (!allowed.includes(event.type)) {
    throw new TypeError(
      "Invalid runtime session transition from " + previous.type + " to " + event.type,
    );
  }
}

function toRuntimeEvent(
  row: Pick<EventRow, "sequence" | "event_json">,
): RuntimeEvent {
  const parsed = JSON.parse(row.event_json) as Omit<RuntimeEvent, "sequence">;
  return Object.freeze({ ...normalizeEvent(parsed), sequence: row.sequence });
}

function summarizeSession(events: readonly RuntimeEvent[]): RuntimeSessionSummary | undefined {
  const first = events[0];
  const last = events.at(-1);
  if (first === undefined || last === undefined || first.type !== "run.started") return undefined;
  const status = last.type === "run.completed"
    ? "completed"
    : last.type === "run.failed"
      ? "failed"
      : "running";
  const failureCode = last.type === "run.failed" ? last.data["failureCode"] : undefined;
  return Object.freeze({
    sessionId: first.sessionId,
    userId: first.userId,
    agentId: first.agentId,
    providerId: first.providerId,
    startedAtMs: first.occurredAtMs,
    updatedAtMs: last.occurredAtMs,
    lastSequence: last.sequence,
    status,
    ...(typeof failureCode === "string" ? { failureCode } : {}),
  });
}

/**
 * Durable, metadata-only session journal. Events are append-only and HMAC chained;
 * prompts, model output, tool arguments, credentials, and message transcripts are rejected.
 */
export class SqliteRuntimeEventJournal implements RuntimeEventJournal {
  readonly #database: InstanceType<typeof Database>;
  readonly #eventKey: Buffer;
  #closed = false;

  constructor(options: SqliteRuntimeEventJournalOptions) {
    if (!isAbsolute(options.databasePath)) {
      throw new TypeError("databasePath must be absolute");
    }
    if (options.databasePath !== options.databasePath.trim()) {
      throw new TypeError("databasePath must not contain leading or trailing whitespace");
    }
    if (options.eventKey.byteLength < MIN_KEY_BYTES) {
      throw new RangeError("eventKey must contain at least 32 bytes");
    }
    const eventKey = Buffer.from(options.eventKey);
    let database: InstanceType<typeof Database> | undefined;
    try {
      const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
      if (
        !Number.isSafeInteger(busyTimeoutMs) ||
        busyTimeoutMs < 1 ||
        busyTimeoutMs > MAX_SQLITE_BUSY_TIMEOUT_MS
      ) {
        throw new RangeError(
          "busyTimeoutMs must be an integer from 1 through " + String(MAX_SQLITE_BUSY_TIMEOUT_MS),
        );
      }

      const parentDirectory = dirname(options.databasePath);
      mkdirSync(parentDirectory, { recursive: true, mode: 0o700 });
      verifyPrivatePermissions(parentDirectory, true);

      const existedBeforeOpen = existsSync(options.databasePath);
      if (existedBeforeOpen) {
        const metadata = lstatSync(options.databasePath);
        if (metadata.isSymbolicLink() || !metadata.isFile()) {
          throw new TypeError("Database path must be a regular, non-symlink file");
        }
        verifyPrivatePermissions(options.databasePath, false);
      }

      database = new Database(options.databasePath, { timeout: busyTimeoutMs });
      this.#database = database;
      this.#eventKey = eventKey;
      if (!existedBeforeOpen && process.platform !== "win32") {
        chmodSync(options.databasePath, 0o600);
      }
      this.#configureDatabase();
      this.#initializeSchema();
      this.verifyIntegrity();
    } catch (error) {
      if (database !== undefined && database.open) database.close();
      eventKey.fill(0);
      this.#closed = true;
      throw error;
    }
  }

  async append(event: Omit<RuntimeEvent, "sequence">): Promise<RuntimeEvent> {
    this.#assertOpen();
    const normalized = normalizeEvent(event);
    const eventJson = canonicalEvent(normalized);
    const transaction = this.#database.transaction(() => {
      // Verify the complete authenticated chain inside the write transaction.
      // A database can be modified externally after construction; never append
      // new events to a journal that has become invalid while this instance is open.
      this.#verifyIntegrity();
      this.#verifyExpectedTriggers();

      const head = this.#database.prepare(
        "SELECT sequence, event_hash, head_mac FROM runtime_event_journal_head WHERE singleton = 1",
      ).get() as EventHeadRow | undefined;
      if (head === undefined || !this.#verifyHead(head)) {
        throw new RuntimeEventIntegrityError("Runtime event journal head authentication failed");
      }

      const previousRow = this.#database.prepare(
        "SELECT sequence, event_id, occurred_at_ms, event_type, session_id, user_id, " +
          "agent_id, provider_id, event_json, previous_hash, event_hash " +
          "FROM runtime_event_journal_events WHERE session_id = ? ORDER BY sequence DESC LIMIT 1",
      ).get(normalized.sessionId) as EventRow | undefined;
      const previous = previousRow === undefined ? undefined : toRuntimeEvent(previousRow);
      const nextEvent = Object.freeze({ ...normalized, sequence: head.sequence + 1 });
      assertTransition(nextEvent, previous);

      const nextSequence = head.sequence + 1;
      if (!Number.isSafeInteger(nextSequence)) {
        throw new RangeError("Runtime event journal sequence exceeded the safe integer range");
      }
      const eventHash = this.#eventHash(nextSequence, head.event_hash, normalized.eventId, eventJson);
      const headMac = this.#headMac(nextSequence, eventHash);
      const insertResult = this.#database.prepare(
        "INSERT INTO runtime_event_journal_events (" +
          "sequence, event_id, occurred_at_ms, event_type, session_id, user_id, " +
          "agent_id, provider_id, event_json, previous_hash, event_hash" +
          ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        nextSequence,
        normalized.eventId,
        normalized.occurredAtMs,
        normalized.type,
        normalized.sessionId,
        normalized.userId,
        normalized.agentId,
        normalized.providerId,
        eventJson,
        head.event_hash,
        eventHash,
      );
      if (insertResult.changes !== 1) {
        throw new RuntimeEventIntegrityError("Runtime event insert did not write exactly one row");
      }

      const updateResult = this.#database.prepare(
        "UPDATE runtime_event_journal_head SET sequence = ?, event_hash = ?, head_mac = ? " +
          "WHERE singleton = 1",
      ).run(nextSequence, eventHash, headMac);
      if (updateResult.changes !== 1) {
        throw new RuntimeEventIntegrityError("Runtime event journal head update did not write exactly one row");
      }
      return Object.freeze({ ...normalized, sequence: nextSequence });
    });
    return transaction.immediate() as RuntimeEvent;
  }

  readSessionEvents(
    sessionId: string,
    options: RuntimeEventReadOptions = {},
  ): readonly RuntimeEvent[] {
    this.#assertOpen();
    requireNonEmpty(sessionId, "sessionId");
    const afterSequence = options.afterSequence ?? 0;
    const limit = options.limit ?? 200;
    if (!Number.isSafeInteger(afterSequence) || afterSequence < 0) {
      throw new RangeError("afterSequence must be a non-negative safe integer");
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
      throw new RangeError("limit must be between 1 and " + String(MAX_PAGE_SIZE));
    }
    const transaction = this.#database.transaction(() => {
      this.#verifyIntegrity();
      const rows = this.#database.prepare(
        "SELECT sequence, event_json FROM runtime_event_journal_events " +
          "WHERE session_id = ? AND sequence > ? ORDER BY sequence ASC LIMIT ?",
      ).all(sessionId, afterSequence, limit) as Array<Pick<EventRow, "sequence" | "event_json">>;
      return Object.freeze(rows.map((row) => toRuntimeEvent(row)));
    });
    return transaction.deferred();
  }

  getSession(sessionId: string): RuntimeSessionSummary | undefined {
    this.#assertOpen();
    requireNonEmpty(sessionId, "sessionId");
    const transaction = this.#database.transaction(() => {
      this.#verifyIntegrity();
      const rows = this.#database.prepare(
        "SELECT sequence, event_json FROM runtime_event_journal_events " +
          "WHERE session_id = ? ORDER BY sequence ASC",
      ).all(sessionId) as Array<Pick<EventRow, "sequence" | "event_json">>;
      return summarizeSession(rows.map((row) => toRuntimeEvent(row)));
    });
    return transaction.deferred();
  }

  listSessions(userId: string, limit = 50): readonly RuntimeSessionSummary[] {
    this.#assertOpen();
    requireNonEmpty(userId, "userId", Number.MAX_SAFE_INTEGER);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new RangeError("limit must be between 1 and 100");
    }
    const transaction = this.#database.transaction(() => {
      this.#verifyIntegrity();
      const rows = this.#database.prepare(
        "SELECT session_id FROM runtime_event_journal_events " +
          "WHERE user_id = ? AND event_type = 'run.started' " +
          "ORDER BY sequence DESC LIMIT ?",
      ).all(userId, limit) as Array<{ readonly session_id: string }>;
      const summaries: RuntimeSessionSummary[] = [];
      for (const row of rows) {
        const events = this.#database.prepare(
          "SELECT sequence, event_json FROM runtime_event_journal_events " +
            "WHERE session_id = ? ORDER BY sequence ASC",
        ).all(row.session_id) as Array<Pick<EventRow, "sequence" | "event_json">>;
        const summary = summarizeSession(events.map((event) => toRuntimeEvent(event)));
        if (summary !== undefined) summaries.push(summary);
      }
      return Object.freeze(summaries);
    });
    return transaction.deferred();
  }

  verifyIntegrity(): void {
    this.#assertOpen();
    const transaction = this.#database.transaction(() => this.#verifyIntegrity());
    transaction.deferred();
  }

  #verifyIntegrity(): void {
    this.#assertOpen();
    const head = this.#database.prepare(
      "SELECT sequence, event_hash, head_mac FROM runtime_event_journal_head WHERE singleton = 1",
    ).get() as EventHeadRow | undefined;
    if (head === undefined || !this.#verifyHead(head)) {
      throw new RuntimeEventIntegrityError("Runtime event journal head is missing or unauthenticated");
    }

    const rows = this.#database.prepare(
      "SELECT sequence, event_id, occurred_at_ms, event_type, session_id, user_id, " +
        "agent_id, provider_id, event_json, previous_hash, event_hash " +
        "FROM runtime_event_journal_events ORDER BY sequence ASC",
    ).all() as EventRow[];

    let expectedSequence = 1;
    let previousHash = ZERO_HASH;
    const sessions = new Map<string, SessionState>();
    try {
      for (const row of rows) {
        if (row.sequence !== expectedSequence || row.previous_hash !== previousHash) {
          throw new RuntimeEventIntegrityError("Runtime event sequence or previous hash is invalid");
        }
        const event = toRuntimeEvent(row);
        if (
          event.eventId !== row.event_id ||
          event.occurredAtMs !== row.occurred_at_ms ||
          event.type !== row.event_type ||
          event.sessionId !== row.session_id ||
          event.userId !== row.user_id ||
          event.agentId !== row.agent_id ||
          event.providerId !== row.provider_id ||
          canonicalEvent({
            eventId: event.eventId,
            occurredAtMs: event.occurredAtMs,
            type: event.type,
            sessionId: event.sessionId,
            userId: event.userId,
            agentId: event.agentId,
            providerId: event.providerId,
            data: event.data,
          }) !== row.event_json
        ) {
          throw new RuntimeEventIntegrityError("Runtime event columns do not match the authenticated payload");
        }
        const previous = sessions.get(event.sessionId);
        assertTransition(event, previous?.lastEvent);
        sessions.set(event.sessionId, { lastEvent: event });

        const expectedHash = this.#eventHash(
          row.sequence,
          previousHash,
          row.event_id,
          row.event_json,
        );
        if (!equalHex(row.event_hash, expectedHash)) {
          throw new RuntimeEventIntegrityError(
            "Runtime event HMAC is invalid at sequence " + String(row.sequence),
          );
        }
        previousHash = row.event_hash;
        expectedSequence += 1;
      }
    } catch (error) {
      if (error instanceof RuntimeEventIntegrityError) throw error;
      const detail = error instanceof Error ? error.message : "invalid event payload";
      throw new RuntimeEventIntegrityError("Runtime event journal contains invalid data: " + detail);
    }

    if (head.sequence !== rows.length || head.event_hash !== previousHash) {
      throw new RuntimeEventIntegrityError("Runtime event journal head does not match its event chain");
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#database.close();
    this.#eventKey.fill(0);
    this.#closed = true;
  }

  #configureDatabase(): void {
    this.#database.pragma("journal_mode = WAL");
    this.#database.pragma("synchronous = FULL");
    this.#database.pragma("foreign_keys = ON");
    this.#database.pragma("trusted_schema = OFF");
    this.#database.pragma("secure_delete = ON");
  }

  #initializeSchema(): void {
    const version = Number(this.#database.pragma("user_version", { simple: true }));
    if (version > SCHEMA_VERSION) {
      throw new Error("Runtime event journal schema is newer than this runtime supports");
    }
    const transaction = this.#database.transaction(() => {
      this.#database.exec(CREATE_SCHEMA_SQL);
      this.#verifyExpectedTriggers();

      const existingHead = this.#database.prepare(
        "SELECT sequence, event_hash, head_mac FROM runtime_event_journal_head WHERE singleton = 1",
      ).get() as EventHeadRow | undefined;
      if (existingHead === undefined) {
        if (version !== 0) {
          throw new RuntimeEventIntegrityError(
            "Initialized runtime event journal is missing its authenticated head",
          );
        }
        const eventCount = this.#database.prepare(
          "SELECT COUNT(*) AS count FROM runtime_event_journal_events",
        ).get() as { readonly count: number };
        if (eventCount.count !== 0) {
          throw new RuntimeEventIntegrityError("Runtime events exist without an authenticated journal head");
        }
        this.#database.prepare(
          "INSERT INTO runtime_event_journal_head (singleton, sequence, event_hash, head_mac) " +
            "VALUES (1, 0, ?, ?)",
        ).run(ZERO_HASH, this.#headMac(0, ZERO_HASH));
      } else if (!this.#verifyHead(existingHead)) {
        throw new RuntimeEventIntegrityError("Existing runtime event head does not match the configured key");
      }
      this.#database.pragma("user_version = " + String(SCHEMA_VERSION));
    });
    transaction.exclusive();
  }

  #verifyExpectedTriggers(): void {
    const triggers = this.#database.prepare(
      "SELECT name, tbl_name, sql FROM sqlite_master " +
        "WHERE type = 'trigger' AND tbl_name IN (?, ?)",
    ).all("runtime_event_journal_events", "runtime_event_journal_head") as Array<{
      readonly name: string;
      readonly tbl_name: string;
      readonly sql: string | null;
    }>;
    const expected = new Map<string, { readonly table: string; readonly sql: string }>([
      [
        "runtime_event_journal_no_update",
        {
          table: "runtime_event_journal_events",
          sql: "create trigger runtime_event_journal_no_update before update on " +
            "runtime_event_journal_events begin select raise(abort, 'runtime journal events are append-only'); end",
        },
      ],
      [
        "runtime_event_journal_no_delete",
        {
          table: "runtime_event_journal_events",
          sql: "create trigger runtime_event_journal_no_delete before delete on " +
            "runtime_event_journal_events begin select raise(abort, 'runtime journal events are append-only'); end",
        },
      ],
    ]);
    if (triggers.length !== expected.size) {
      throw new RuntimeEventIntegrityError("Runtime event journal has unexpected write triggers");
    }
    for (const trigger of triggers) {
      const definition = expected.get(trigger.name);
      const normalizedSql = trigger.sql?.replace(/\s+/g, " ").trim().replace(/;$/, "").toLowerCase();
      if (
        definition === undefined ||
        trigger.tbl_name !== definition.table ||
        normalizedSql !== definition.sql
      ) {
        throw new RuntimeEventIntegrityError("Runtime event journal write trigger definition is invalid");
      }
    }
  }

  #eventHash(sequence: number, previousHash: string, eventId: string, eventJson: string): string {
    return hmacHex(
      this.#eventKey,
      "oar-runtime-event-v1\n" +
        String(sequence) + "\n" +
        previousHash + "\n" +
        eventId + "\n" +
        eventJson,
    );
  }

  #headMac(sequence: number, eventHash: string): string {
    return hmacHex(
      this.#eventKey,
      "oar-runtime-event-head-v1\n" + String(sequence) + "\n" + eventHash,
    );
  }

  #verifyHead(head: EventHeadRow): boolean {
    return equalHex(head.head_mac, this.#headMac(head.sequence, head.event_hash));
  }

  #assertOpen(): void {
    if (this.#closed || !this.#database.open) {
      throw new Error("SQLite runtime event journal is closed");
    }
  }
}