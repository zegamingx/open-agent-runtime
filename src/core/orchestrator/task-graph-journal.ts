import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
} from "node:fs";
import { dirname, isAbsolute } from "node:path";
import Database from "better-sqlite3";
import { createJsonSnapshot } from "../security/policy.ts";
import type { JsonValue } from "../security/policy.ts";
import { validateTaskGraph } from "./task-graph.ts";
import type { TaskGraph, TaskNodeStatus, ValidatedTaskGraph } from "./task-graph.ts";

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
  /** SHA-256 binding for encrypted graph/output payloads; never contains payload data. */
  readonly payloadDigest?: string;
}

export interface TaskGraphEvent extends TaskGraphEventInput {
  readonly eventId: string;
  readonly sequence: number;
}

export interface TaskGraphJournal {
  append(event: TaskGraphEventInput): Promise<TaskGraphEvent>;
}

export interface TaskGraphRecoveryLease {
  readonly graphId: string;
  readonly ownerId: string;
  readonly fencingToken: number;
  readonly expiresAtMs: number;
}

export interface TaskGraphRecoveryNodeState {
  readonly nodeId: string;
  readonly status: TaskNodeStatus;
  readonly attempts: number;
  readonly outputBytes: number;
  readonly output?: JsonValue;
  readonly workspaceId?: string;
  readonly failureCode?: string;
}

export interface TaskGraphRecoverySnapshot {
  readonly graph: ValidatedTaskGraph;
  readonly lease: TaskGraphRecoveryLease;
  readonly nodes: readonly TaskGraphRecoveryNodeState[];
  readonly outputs: Readonly<Record<string, JsonValue>>;
  readonly totalOutputBytes: number;
}

export interface TaskGraphRecoveryStore extends TaskGraphJournal {
  /** Persists the immutable graph snapshot and graph.started event atomically. */
  startGraph(
    graph: ValidatedTaskGraph,
    ownerId: string,
    leaseDurationMs: number,
  ): Promise<TaskGraphRecoveryLease>;
  /** Claims an expired graph lease and marks interrupted node executions needs-attention. */
  claimRecovery(
    graphId: string,
    ownerId: string,
    leaseDurationMs: number,
  ): Promise<TaskGraphRecoverySnapshot>;
  renewLease(
    lease: TaskGraphRecoveryLease,
    leaseDurationMs: number,
  ): Promise<TaskGraphRecoveryLease>;
  releaseLease(lease: TaskGraphRecoveryLease): Promise<void>;
  appendWithLease(
    lease: TaskGraphRecoveryLease,
    event: TaskGraphEventInput,
  ): Promise<TaskGraphEvent>;
  /** Stores encrypted node output and appends node.completed in one SQLite transaction. */
  completeNodeWithLease(
    lease: TaskGraphRecoveryLease,
    event: TaskGraphEventInput,
    output: JsonValue,
  ): Promise<TaskGraphEvent>;
}

export class TaskGraphRecoveryError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "TaskGraphRecoveryError";
  }
}

export class TaskGraphLeaseConflictError extends TaskGraphRecoveryError {
  constructor(message: string) {
    super(message);
    this.name = "TaskGraphLeaseConflictError";
  }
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
  /** External 256-bit key, distinct from journalKey; enables encrypted DAG recovery. */
  readonly recoveryEncryptionKey?: Uint8Array;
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
  readonly payload_digest: string | null;
  readonly event_json: string;
  readonly previous_hash: string;
  readonly event_hash: string;
}

interface HeadRow {
  readonly sequence: number;
  readonly event_hash: string;
  readonly head_mac: string;
}

const SCHEMA_VERSION = 2;
const STATE_KEY_BYTES = 32;
const STATE_NONCE_BYTES = 12;
const STATE_TAG_BYTES = 16;
const MAX_RECOVERY_GRAPH_BYTES = 32 * 1024 * 1024;
const MAX_RECOVERY_NODE_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_RECOVERY_TOTAL_GRAPH_BYTES = 128 * 1024 * 1024;
const MAX_RECOVERY_TOTAL_OUTPUT_BYTES = 128 * 1024 * 1024;
const MAX_RECOVERY_GRAPH_COUNT = 1_024;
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
  "  payload_digest TEXT CHECK(payload_digest IS NULL OR length(payload_digest) = 64),",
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
  "CREATE TABLE IF NOT EXISTS task_graph_recovery_graphs (",
  "  graph_id TEXT PRIMARY KEY,",
  "  graph_digest TEXT NOT NULL CHECK(length(graph_digest) = 64),",
  "  created_at_ms INTEGER NOT NULL CHECK(created_at_ms >= 0),",
  "  nonce BLOB NOT NULL CHECK(length(nonce) = 12),",
  "  ciphertext BLOB NOT NULL,",
  "  auth_tag BLOB NOT NULL CHECK(length(auth_tag) = 16)",
  ") STRICT;",
  "CREATE TABLE IF NOT EXISTS task_graph_recovery_node_outputs (",
  "  graph_id TEXT NOT NULL,",
  "  node_id TEXT NOT NULL,",
  "  attempt INTEGER NOT NULL CHECK(attempt > 0),",
  "  output_digest TEXT NOT NULL CHECK(length(output_digest) = 64),",
  "  nonce BLOB NOT NULL CHECK(length(nonce) = 12),",
  "  ciphertext BLOB NOT NULL,",
  "  auth_tag BLOB NOT NULL CHECK(length(auth_tag) = 16),",
  "  PRIMARY KEY(graph_id,node_id),",
  "  FOREIGN KEY(graph_id) REFERENCES task_graph_recovery_graphs(graph_id)",
  ") STRICT;",
  "CREATE TABLE IF NOT EXISTS task_graph_recovery_leases (",
  "  graph_id TEXT PRIMARY KEY,",
  "  owner_id TEXT,",
  "  fencing_token INTEGER NOT NULL CHECK(fencing_token >= 1),",
  "  expires_at_ms INTEGER NOT NULL CHECK(expires_at_ms >= 0),",
  "  lease_mac TEXT NOT NULL CHECK(length(lease_mac) = 64),",
  "  FOREIGN KEY(graph_id) REFERENCES task_graph_recovery_graphs(graph_id)",
  ") STRICT;",
  "CREATE TRIGGER IF NOT EXISTS task_graph_recovery_graphs_no_update",
  "BEFORE UPDATE ON task_graph_recovery_graphs",
  "BEGIN SELECT RAISE(ABORT, 'task graph recovery snapshots are immutable'); END;",
  "CREATE TRIGGER IF NOT EXISTS task_graph_recovery_graphs_no_delete",
  "BEFORE DELETE ON task_graph_recovery_graphs",
  "BEGIN SELECT RAISE(ABORT, 'task graph recovery snapshots are immutable'); END;",
  "CREATE TRIGGER IF NOT EXISTS task_graph_recovery_outputs_no_update",
  "BEFORE UPDATE ON task_graph_recovery_node_outputs",
  "BEGIN SELECT RAISE(ABORT, 'task graph recovery outputs are immutable'); END;",
  "CREATE TRIGGER IF NOT EXISTS task_graph_recovery_outputs_no_delete",
  "BEFORE DELETE ON task_graph_recovery_node_outputs",
  "BEGIN SELECT RAISE(ABORT, 'task graph recovery outputs are immutable'); END;",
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
  const payloadDigest = input.payloadDigest === undefined
    ? undefined
    : requireString(input.payloadDigest, "payloadDigest", 64);
  if (payloadDigest !== undefined && !/^[a-f0-9]{64}$/u.test(payloadDigest)) {
    throw new TypeError("payloadDigest must be a SHA-256 hexadecimal digest");
  }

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
    ...(payloadDigest === undefined ? {} : { payloadDigest }),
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
    ...(event.payloadDigest === undefined ? {} : { payloadDigest: event.payloadDigest }),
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
    (event.failureCode ?? null) !== row.failure_code ||
    (event.payloadDigest ?? null) !== row.payload_digest
  ) {
    throw new TaskGraphJournalIntegrityError("Task graph journal indexed metadata differs from its authenticated event");
  }
  return event;
}


interface EncryptedStatePayload {
  readonly nonce: Buffer;
  readonly ciphertext: Buffer;
  readonly auth_tag: Buffer;
}

interface RecoveryGraphRow extends EncryptedStatePayload {
  readonly graph_id: string;
  readonly graph_digest: string;
  readonly created_at_ms: number;
}

interface RecoveryOutputRow extends EncryptedStatePayload {
  readonly graph_id: string;
  readonly node_id: string;
  readonly attempt: number;
  readonly output_digest: string;
}

interface RecoveryLeaseRow {
  readonly graph_id: string;
  readonly owner_id: string | null;
  readonly fencing_token: number;
  readonly expires_at_ms: number;
  readonly lease_mac: string;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function encryptState(key: Buffer, aad: string, plaintext: string): {
  readonly nonce: Buffer;
  readonly ciphertext: Buffer;
  readonly authTag: Buffer;
} {
  const nonce = randomBytes(STATE_NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Object.freeze({ nonce, ciphertext, authTag: cipher.getAuthTag() });
}

function decryptState(key: Buffer, aad: string, row: EncryptedStatePayload): string {
  if (
    !Buffer.isBuffer(row.nonce) ||
    row.nonce.byteLength !== STATE_NONCE_BYTES ||
    !Buffer.isBuffer(row.ciphertext) ||
    !Buffer.isBuffer(row.auth_tag) ||
    row.auth_tag.byteLength !== STATE_TAG_BYTES
  ) {
    throw new TaskGraphJournalIntegrityError("Encrypted task graph state has invalid binary fields");
  }
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, row.nonce);
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(row.auth_tag);
    return Buffer.concat([decipher.update(row.ciphertext), decipher.final()]).toString("utf8");
  } catch (cause) {
    throw new TaskGraphJournalIntegrityError("Encrypted task graph state authentication failed: " +
      (cause instanceof Error ? cause.name : "unknown error"));
  }
}

function validateLeaseDuration(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1_000 || value > 24 * 60 * 60 * 1_000) {
    throw new RangeError("leaseDurationMs must be between 1000 ms and 24 hours");
  }
  return value;
}

function validateLeaseOwner(value: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u.test(value)) {
    throw new TypeError("lease owner ID must be a bounded opaque identifier");
  }
  return value;
}

interface ProjectedNodeState {
  status: TaskNodeStatus;
  attempts: number;
  outputBytes: number;
  workspaceId?: string;
  failureCode?: string;
  outputEvent?: TaskGraphEvent;
}


function totalOutputBytesForEvents(events: readonly TaskGraphEvent[]): number {
  const attemptBytes = new Map<string, number>();
  for (const event of events) {
    if (
      !event.type.startsWith("node.") ||
      event.nodeId === undefined ||
      event.outputBytes === undefined
    ) continue;
    const key = event.nodeId + "\\0" + String(event.attempt ?? 0);
    const previous = attemptBytes.get(key) ?? 0;
    if (event.outputBytes > previous) attemptBytes.set(key, event.outputBytes);
  }
  let total = 0;
  for (const bytes of attemptBytes.values()) {
    total += bytes;
    if (!Number.isSafeInteger(total)) {
      throw new TaskGraphJournalIntegrityError("Recovered task graph output usage exceeds the safe integer range");
    }
  }
  return total;
}

function projectRecoveryNodeStates(
  graph: ValidatedTaskGraph,
  events: readonly TaskGraphEvent[],
): Map<string, ProjectedNodeState> {
  const states = new Map<string, ProjectedNodeState>(
    graph.nodes.map((node) => [node.id, {
      status: "pending",
      attempts: 0,
      outputBytes: 0,
    }]),
  );
  for (const event of events) {
    if (event.nodeId === undefined) continue;
    const state = states.get(event.nodeId);
    if (state === undefined) {
      throw new TaskGraphJournalIntegrityError("Task graph journal references an unknown node");
    }
    if (event.type === "node.started") {
      state.status = "running";
      state.attempts = event.attempt ?? state.attempts;
      state.outputBytes = 0;
      if (event.workspaceId === undefined) delete state.workspaceId;
      else state.workspaceId = event.workspaceId;
      delete state.failureCode;
      delete state.outputEvent;
    } else if (event.type === "node.completed") {
      state.status = "completed";
      state.attempts = event.attempt ?? state.attempts;
      state.outputBytes = event.outputBytes ?? 0;
      delete state.workspaceId;
      delete state.failureCode;
      state.outputEvent = event;
    } else if (event.type === "node.failed") {
      state.status = "failed";
      state.attempts = event.attempt ?? state.attempts;
      state.outputBytes = event.outputBytes ?? 0;
      if (event.workspaceId !== undefined) state.workspaceId = event.workspaceId;
      if (event.failureCode === undefined) delete state.failureCode;
      else state.failureCode = event.failureCode;
      delete state.outputEvent;
    } else if (event.type === "node.review-rejected") {
      state.status = "review-rejected";
      state.attempts = event.attempt ?? state.attempts;
      state.outputBytes = event.outputBytes ?? 0;
      delete state.workspaceId;
      if (event.failureCode === undefined) delete state.failureCode;
      else state.failureCode = event.failureCode;
      delete state.outputEvent;
    } else if (event.type === "node.blocked") {
      state.status = "blocked";
      state.attempts = event.attempt ?? state.attempts;
      delete state.workspaceId;
      if (event.failureCode === undefined) delete state.failureCode;
      else state.failureCode = event.failureCode;
      delete state.outputEvent;
    } else if (event.type === "node.cancelled") {
      state.status = "cancelled";
      state.attempts = event.attempt ?? state.attempts;
      state.outputBytes = event.outputBytes ?? state.outputBytes;
      delete state.workspaceId;
      if (event.failureCode === undefined) delete state.failureCode;
      else state.failureCode = event.failureCode;
      delete state.outputEvent;
    } else if (event.type === "node.needs-attention") {
      state.status = "needs-attention";
      state.attempts = event.attempt ?? state.attempts;
      state.outputBytes = event.outputBytes ?? state.outputBytes;
      if (event.workspaceId !== undefined) state.workspaceId = event.workspaceId;
      if (event.failureCode === undefined) delete state.failureCode;
      else state.failureCode = event.failureCode;
      delete state.outputEvent;
    }
  }
  return states;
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
export class SqliteTaskGraphJournal implements TaskGraphRecoveryStore {
  readonly #database!: Database.Database;
  readonly #key: Buffer;
  readonly #recoveryEncryptionKey: Buffer | undefined;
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
    if (
      options.recoveryEncryptionKey !== undefined &&
      (!(options.recoveryEncryptionKey instanceof Uint8Array) ||
        options.recoveryEncryptionKey.byteLength !== STATE_KEY_BYTES)
    ) {
      throw new TypeError("recoveryEncryptionKey must be exactly 256 bits");
    }

    const parent = dirname(options.databasePath);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    verifyPrivatePath(parent, true);
    if (existsSync(options.databasePath)) verifyPrivatePath(options.databasePath, false);

    const journalKey = Buffer.from(options.journalKey);
    const recoveryEncryptionKey = options.recoveryEncryptionKey === undefined
      ? undefined
      : Buffer.from(options.recoveryEncryptionKey);
    if (
      recoveryEncryptionKey !== undefined &&
      timingSafeEqual(recoveryEncryptionKey, journalKey.subarray(0, STATE_KEY_BYTES))
    ) {
      journalKey.fill(0);
      recoveryEncryptionKey.fill(0);
      throw new TypeError("Recovery encryption and journal authentication keys must be distinct");
    }
    this.#key = journalKey;
    this.#recoveryEncryptionKey = recoveryEncryptionKey;

    let database: Database.Database | undefined;
    try {
      database = new Database(options.databasePath);
      this.#database = database;
      if (process.platform !== "win32") chmodSync(options.databasePath, 0o600);
      this.#database.pragma("foreign_keys = ON");
      this.#database.pragma("journal_mode = DELETE");
      this.#database.pragma("synchronous = FULL");
      this.#database.pragma("trusted_schema = OFF");
      this.#database.pragma("busy_timeout = " + String(busyTimeoutMs));
      this.#initialize();
      this.verifyIntegrity();
    } catch (error) {
      if (database !== undefined && database.open) database.close();
      this.#key.fill(0);
      this.#recoveryEncryptionKey?.fill(0);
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
      const columns = this.#database.pragma("table_info(task_graph_journal_events)") as Array<{ name: string }>;
      if (!columns.some((column) => column.name === "payload_digest")) {
        this.#database.exec(
          "ALTER TABLE task_graph_journal_events ADD COLUMN payload_digest TEXT " +
          "CHECK(payload_digest IS NULL OR length(payload_digest) = 64)",
        );
      }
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
      } else if (metadata.schema_version === 1) {
        const head = this.#database.prepare(
          "SELECT sequence,event_hash,head_mac FROM task_graph_journal_head WHERE singleton=1",
        ).get() as HeadRow | undefined;
        if (head === undefined) throw new TaskGraphJournalIntegrityError("Cannot migrate a journal without an authenticated head");
        this.#database.prepare(
          "UPDATE task_graph_journal_meta SET schema_version=? WHERE singleton=1 AND schema_version=1",
        ).run(SCHEMA_VERSION);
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
        "SELECT sequence,event_id,graph_id,node_id,event_type,occurred_at_ms,attempt,workspace_id,output_bytes,failure_code,payload_digest,event_json,previous_hash,event_hash FROM task_graph_journal_events ORDER BY sequence",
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
      this.#verifyRecoveryPayloadsWithinTransaction();
    });
    read.deferred();
  }


  #appendWithinTransaction(
    event: NormalizedTaskGraphEvent,
    verifyExistingState: boolean = true,
  ): TaskGraphEvent {
    if (verifyExistingState) this.#verifyWithinWrite();
    const head = this.#database.prepare(
      "SELECT sequence, event_hash FROM task_graph_journal_head WHERE singleton = 1",
    ).get() as { sequence: number; event_hash: string } | undefined;
    if (head === undefined) throw new TaskGraphJournalIntegrityError("Task graph journal head is missing");
    const sequence = head.sequence + 1;
    if (!Number.isSafeInteger(sequence)) throw new TaskGraphJournalIntegrityError("Task graph journal sequence exceeded safe integer range");
    const json = eventJson(event);
    const hash = hashEvent(this.#key, sequence, head.event_hash, json);
    const inserted = this.#database.prepare(
      "INSERT INTO task_graph_journal_events(sequence,event_id,graph_id,node_id,event_type,occurred_at_ms,attempt,workspace_id,output_bytes,failure_code,payload_digest,event_json,previous_hash,event_hash) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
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
      event.payloadDigest ?? null,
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
  }

  #requireRecoveryKey(): Buffer {
    this.#assertOpen();
    if (this.#recoveryEncryptionKey === undefined) {
      throw new TaskGraphRecoveryError("Encrypted task graph recovery is disabled; provide a separate recoveryEncryptionKey");
    }
    return this.#recoveryEncryptionKey;
  }

  #leaseMac(graphId: string, ownerId: string | null, fencingToken: number, expiresAtMs: number): string {
    return hmacHex(
      this.#key,
      "oar-task-graph-recovery-lease-v1\\0" + graphId + "\\0" +
        (ownerId ?? "") + "\\0" + String(fencingToken) + "\\0" + String(expiresAtMs),
    );
  }

  #verifyLeaseRow(row: RecoveryLeaseRow): boolean {
    return equalHex(
      row.lease_mac,
      this.#leaseMac(row.graph_id, row.owner_id, row.fencing_token, row.expires_at_ms),
    );
  }

  #assertLeaseWithinTransaction(lease: TaskGraphRecoveryLease, now: number): void {
    const row = this.#database.prepare(
      "SELECT graph_id,owner_id,fencing_token,expires_at_ms,lease_mac FROM task_graph_recovery_leases WHERE graph_id=?",
    ).get(lease.graphId) as RecoveryLeaseRow | undefined;
    if (
      row === undefined ||
      !this.#verifyLeaseRow(row) ||
      row.owner_id !== lease.ownerId ||
      row.fencing_token !== lease.fencingToken ||
      row.expires_at_ms <= now
    ) {
      throw new TaskGraphLeaseConflictError("Task graph recovery lease is missing, expired, or fenced by another owner");
    }
  }

  #loadValidatedGraph(row: RecoveryGraphRow): ValidatedTaskGraph {
    const key = this.#requireRecoveryKey();
    const aad = "oar-task-graph-snapshot-v1\\0" + row.graph_id + "\\0" + row.graph_digest;
    const plaintext = decryptState(key, aad, row);
    if (sha256(plaintext) !== row.graph_digest) {
      throw new TaskGraphJournalIntegrityError("Encrypted task graph snapshot digest does not match its journal binding");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(plaintext);
    } catch {
      throw new TaskGraphJournalIntegrityError("Encrypted task graph snapshot JSON is invalid");
    }
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      Object.keys(parsed).sort().join(",") !== "id,nodes"
    ) {
      throw new TaskGraphJournalIntegrityError("Encrypted task graph snapshot has an invalid shape");
    }
    const graphSource = parsed as TaskGraph;
    const graph = validateTaskGraph(graphSource);
    const canonical = JSON.stringify({ id: graph.id, nodes: graph.nodes });
    if (Buffer.byteLength(canonical, "utf8") > MAX_RECOVERY_GRAPH_BYTES) {
      throw new TaskGraphJournalIntegrityError("Encrypted task graph snapshot exceeds the recovery size limit");
    }
    if (canonical !== plaintext || graph.id !== row.graph_id) {
      throw new TaskGraphJournalIntegrityError("Encrypted task graph snapshot is not canonical or has a mismatched ID");
    }
    return graph;
  }

  #readEventsWithinTransaction(graphId: string): readonly TaskGraphEvent[] {
    const rows = this.#database.prepare(
      "SELECT sequence,event_id,graph_id,node_id,event_type,occurred_at_ms,attempt,workspace_id,output_bytes,failure_code,payload_digest,event_json,previous_hash,event_hash FROM task_graph_journal_events WHERE graph_id=? ORDER BY sequence",
    ).all(graphId) as EventRow[];
    return Object.freeze(rows.map((row) => {
      const event = verifyRowMetadata(row);
      return Object.freeze({ ...event, sequence: row.sequence }) as TaskGraphEvent;
    }));
  }

  #loadRecoveryOutputsWithinTransaction(
    graph: ValidatedTaskGraph,
    states: ReadonlyMap<string, ProjectedNodeState>,
  ): Readonly<Record<string, JsonValue>> {
    const key = this.#requireRecoveryKey();
    const usage = this.#database.prepare(
      "SELECT COALESCE(SUM(length(ciphertext)),0) AS bytes " +
        "FROM task_graph_recovery_node_outputs WHERE graph_id=?",
    ).get(graph.id) as { readonly bytes: number };
    if (!Number.isSafeInteger(usage.bytes) || usage.bytes > MAX_RECOVERY_TOTAL_OUTPUT_BYTES) {
      throw new TaskGraphJournalIntegrityError("Encrypted task graph outputs exceed the 128 MiB recovery limit");
    }
    const rows = this.#database.prepare(
      "SELECT graph_id,node_id,attempt,output_digest,nonce,ciphertext,auth_tag FROM task_graph_recovery_node_outputs WHERE graph_id=? ORDER BY node_id",
    ).all(graph.id) as RecoveryOutputRow[];
    const rowByNode = new Map(rows.map((row) => [row.node_id, row]));
    const outputEntries: [string, JsonValue][] = [];
    for (const node of graph.nodes) {
      const state = states.get(node.id);
      if (state === undefined) throw new TaskGraphJournalIntegrityError("Recovered node state is missing");
      const row = rowByNode.get(node.id);
      if (state.status === "completed") {
        if (row === undefined || state.outputEvent === undefined) {
          throw new TaskGraphJournalIntegrityError("A completed node is missing its encrypted output checkpoint");
        }
        if (
          state.outputEvent.payloadDigest === undefined ||
          row.attempt !== state.attempts ||
          row.output_digest !== state.outputEvent.payloadDigest
        ) {
          throw new TaskGraphJournalIntegrityError("Encrypted node output metadata does not match node.completed");
        }
        const aad = "oar-task-node-output-v1\\0" + graph.id + "\\0" + node.id +
          "\\0" + String(row.attempt) + "\\0" + row.output_digest;
        const plaintext = decryptState(key, aad, row);
        if (sha256(plaintext) !== row.output_digest) {
          throw new TaskGraphJournalIntegrityError("Encrypted node output digest does not match its journal binding");
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(plaintext);
        } catch {
          throw new TaskGraphJournalIntegrityError("Encrypted node output JSON is invalid");
        }
        const snapshot = createJsonSnapshot(parsed, MAX_RECOVERY_NODE_OUTPUT_BYTES);
        if (JSON.stringify(snapshot.value) !== plaintext || snapshot.byteLength !== state.outputBytes) {
          throw new TaskGraphJournalIntegrityError("Encrypted node output is not canonical or its byte count differs");
        }
        outputEntries.push([node.id, snapshot.value]);
      } else if (row !== undefined) {
        throw new TaskGraphJournalIntegrityError("A node without a completed lifecycle event has a persisted output");
      }
    }
    if (rowByNode.size !== outputEntries.length) {
      throw new TaskGraphJournalIntegrityError("Task graph recovery contains an output for an unknown or unfinished node");
    }
    return Object.freeze(Object.fromEntries(outputEntries));
  }

  #buildRecoverySnapshotWithinTransaction(
    graph: ValidatedTaskGraph,
    events: readonly TaskGraphEvent[],
    lease: TaskGraphRecoveryLease,
  ): TaskGraphRecoverySnapshot {
    const states = projectRecoveryNodeStates(graph, events);
    const outputs = this.#loadRecoveryOutputsWithinTransaction(graph, states);
    const nodes = graph.nodes.map((node) => {
      const state = states.get(node.id);
      if (state === undefined) throw new TaskGraphJournalIntegrityError("Recovered node state is missing");
      const output = outputs[node.id];
      return Object.freeze({
        nodeId: node.id,
        status: state.status,
        attempts: state.attempts,
        outputBytes: state.outputBytes,
        ...(output === undefined ? {} : { output }),
        ...(state.workspaceId === undefined ? {} : { workspaceId: state.workspaceId }),
        ...(state.failureCode === undefined ? {} : { failureCode: state.failureCode }),
      });
    });
    const totalOutputBytes = totalOutputBytesForEvents(events);
    if (totalOutputBytes > MAX_RECOVERY_TOTAL_OUTPUT_BYTES) {
      throw new TaskGraphJournalIntegrityError("Recovered task graph output usage exceeds the 128 MiB recovery limit");
    }
    return Object.freeze({
      graph,
      lease,
      nodes: Object.freeze(nodes),
      outputs,
      totalOutputBytes,
    });
  }

  async append(input: TaskGraphEventInput): Promise<TaskGraphEvent> {
    this.#assertOpen();
    const event = normalizeEvent(input);
    const append = this.#database.transaction(() => {
      const recoveryGraph = this.#database.prepare(
        "SELECT 1 AS present FROM task_graph_recovery_graphs WHERE graph_id=?",
      ).get(event.graphId) as { present: number } | undefined;
      if (recoveryGraph !== undefined) {
        throw new TaskGraphLeaseConflictError("Recovery-enabled graphs require a valid fencing lease for every lifecycle event");
      }
      return this.#appendWithinTransaction(event);
    });
    const result = append.immediate();
    this.verifyIntegrity();
    return result;
  }


  #verifyRecoveryPayloadsWithinTransaction(): void {
    const graphUsage = this.#database.prepare(
      "SELECT COUNT(*) AS count,COALESCE(SUM(length(ciphertext)),0) AS bytes FROM task_graph_recovery_graphs",
    ).get() as { readonly count: number; readonly bytes: number };
    const outputUsage = this.#database.prepare(
      "SELECT COALESCE(SUM(length(ciphertext)),0) AS bytes FROM task_graph_recovery_node_outputs",
    ).get() as { readonly bytes: number };
    if (
      !Number.isSafeInteger(graphUsage.count) ||
      graphUsage.count > MAX_RECOVERY_GRAPH_COUNT ||
      !Number.isSafeInteger(graphUsage.bytes) ||
      graphUsage.bytes > MAX_RECOVERY_TOTAL_GRAPH_BYTES
    ) {
      throw new TaskGraphJournalIntegrityError("Encrypted recovery graph snapshots exceed their aggregate storage limits");
    }
    if (
      !Number.isSafeInteger(outputUsage.bytes) ||
      outputUsage.bytes > MAX_RECOVERY_TOTAL_OUTPUT_BYTES
    ) {
      throw new TaskGraphJournalIntegrityError("Encrypted recovery node outputs exceed the 128 MiB aggregate storage limit");
    }
    const graphRows = this.#database.prepare(
      "SELECT graph_id,graph_digest,created_at_ms,nonce,ciphertext,auth_tag FROM task_graph_recovery_graphs ORDER BY graph_id",
    ).all() as RecoveryGraphRow[];
    const recoveryGraphIds = new Set(graphRows.map((row) => row.graph_id));
    const outputGraphRows = this.#database.prepare(
      "SELECT DISTINCT graph_id FROM task_graph_recovery_node_outputs",
    ).all() as Array<{ readonly graph_id: string }>;
    if (outputGraphRows.some((row) => !recoveryGraphIds.has(row.graph_id))) {
      throw new TaskGraphJournalIntegrityError("Encrypted node outputs reference a missing graph snapshot");
    }
    const digestEvents = this.#database.prepare(
      "SELECT graph_id,payload_digest FROM task_graph_journal_events WHERE event_type='graph.started' AND payload_digest IS NOT NULL",
    ).all() as Array<{ readonly graph_id: string; readonly payload_digest: string }>;
    for (const entry of digestEvents) {
      if (!recoveryGraphIds.has(entry.graph_id)) {
        throw new TaskGraphJournalIntegrityError("An authenticated graph snapshot event has no encrypted recovery row");
      }
    }
    for (const row of graphRows) {
      const graph = this.#loadValidatedGraph(row);
      const events = this.#readEventsWithinTransaction(row.graph_id);
      const totalOutputBytes = totalOutputBytesForEvents(events);
      if (totalOutputBytes > MAX_RECOVERY_TOTAL_OUTPUT_BYTES) {
        throw new TaskGraphJournalIntegrityError("Authenticated task graph output events exceed the 128 MiB recovery limit");
      }
      const starts = events.filter((event) => event.type === "graph.started");
      const firstStart = starts[0];
      if (
        firstStart === undefined ||
        starts.some((event) => event.payloadDigest !== row.graph_digest) ||
        firstStart.occurredAtMs !== row.created_at_ms
      ) {
        throw new TaskGraphJournalIntegrityError("Encrypted graph snapshot is not bound to its lifecycle events");
      }
      const lease = this.#database.prepare(
        "SELECT graph_id,owner_id,fencing_token,expires_at_ms,lease_mac FROM task_graph_recovery_leases WHERE graph_id=?",
      ).get(row.graph_id) as RecoveryLeaseRow | undefined;
      if (lease === undefined || !this.#verifyLeaseRow(lease)) {
        throw new TaskGraphJournalIntegrityError("Recovery graph lease authentication failed");
      }
      const states = projectRecoveryNodeStates(graph, events);
      this.#loadRecoveryOutputsWithinTransaction(graph, states);
    }
    const orphanLeases = this.#database.prepare(
      "SELECT graph_id,owner_id,fencing_token,expires_at_ms,lease_mac FROM task_graph_recovery_leases",
    ).all() as RecoveryLeaseRow[];
    if (orphanLeases.length !== graphRows.length) {
      throw new TaskGraphJournalIntegrityError("Task graph recovery lease rows do not match encrypted graph snapshots");
    }
    for (const lease of orphanLeases) {
      if (!recoveryGraphIds.has(lease.graph_id) || !this.#verifyLeaseRow(lease)) {
        throw new TaskGraphJournalIntegrityError("An orphaned or unauthenticated recovery lease was found");
      }
    }
  }

  #verifyWithinWrite(): void {
    const head = this.#database.prepare(
      "SELECT sequence, event_hash, head_mac FROM task_graph_journal_head WHERE singleton = 1",
    ).get() as HeadRow | undefined;
    if (head === undefined || !equalHex(head.head_mac, headMac(this.#key, head.sequence, head.event_hash))) {
      throw new TaskGraphJournalIntegrityError("Task graph journal head authentication failed");
    }
    const rows = this.#database.prepare(
      "SELECT sequence,event_id,graph_id,node_id,event_type,occurred_at_ms,attempt,workspace_id,output_bytes,failure_code,payload_digest,event_json,previous_hash,event_hash FROM task_graph_journal_events ORDER BY sequence",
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
    this.#verifyRecoveryPayloadsWithinTransaction();
  }


  async startGraph(
    graphSource: ValidatedTaskGraph,
    ownerIdSource: string,
    leaseDurationMsSource: number,
  ): Promise<TaskGraphRecoveryLease> {
    const key = this.#requireRecoveryKey();
    const ownerId = validateLeaseOwner(ownerIdSource);
    const leaseDurationMs = validateLeaseDuration(leaseDurationMsSource);
    if (!Array.isArray(graphSource.nodes) || graphSource.nodes.length < 1) {
      throw new TypeError("Task graph recovery requires at least one validated node");
    }
    const graph = validateTaskGraph(
      { id: graphSource.id, nodes: graphSource.nodes },
      graphSource.nodes.length,
      MAX_RECOVERY_GRAPH_BYTES,
    );
    const graphJson = JSON.stringify({ id: graph.id, nodes: graph.nodes });
    if (Buffer.byteLength(graphJson, "utf8") > MAX_RECOVERY_GRAPH_BYTES) {
      throw new RangeError("Task graph recovery snapshot exceeds the configured 32 MiB ceiling");
    }
    const graphDigest = sha256(graphJson);
    const aad = "oar-task-graph-snapshot-v1\\0" + graph.id + "\\0" + graphDigest;
    const encrypted = encryptState(key, aad, graphJson);
    const transaction = this.#database.transaction((): TaskGraphRecoveryLease => {
      this.#verifyWithinWrite();
      this.#verifyRecoveryPayloadsWithinTransaction();
      const graphUsage = this.#database.prepare(
        "SELECT COUNT(*) AS count,COALESCE(SUM(length(ciphertext)),0) AS bytes FROM task_graph_recovery_graphs",
      ).get() as { readonly count: number; readonly bytes: number };
      if (
        graphUsage.count >= MAX_RECOVERY_GRAPH_COUNT ||
        graphUsage.bytes + encrypted.ciphertext.byteLength > MAX_RECOVERY_TOTAL_GRAPH_BYTES
      ) {
        throw new TaskGraphRecoveryError("The durable recovery store reached its graph snapshot capacity");
      }
      const existingEvents = this.#database.prepare(
        "SELECT COUNT(*) AS count FROM task_graph_journal_events WHERE graph_id=?",
      ).get(graph.id) as { readonly count: number };
      if (existingEvents.count !== 0) {
        throw new TaskGraphRecoveryError("A graph with prior lifecycle events cannot be initialized for encrypted recovery");
      }
      const existingGraph = this.#database.prepare(
        "SELECT 1 AS present FROM task_graph_recovery_graphs WHERE graph_id=?",
      ).get(graph.id) as { readonly present: number } | undefined;
      if (existingGraph !== undefined) {
        throw new TaskGraphRecoveryError("An encrypted recovery snapshot already exists for this graph ID");
      }
      const now = Date.now();
      const expiresAtMs = now + leaseDurationMs;
      if (!Number.isSafeInteger(expiresAtMs)) {
        throw new RangeError("Task graph recovery lease expiry exceeded safe integer range");
      }
      const lease: TaskGraphRecoveryLease = Object.freeze({
        graphId: graph.id,
        ownerId,
        fencingToken: 1,
        expiresAtMs,
      });
      const event = normalizeEvent({
        graphId: graph.id,
        type: "graph.started",
        occurredAtMs: now,
        payloadDigest: graphDigest,
      });
      const inserted = this.#database.prepare(
        "INSERT INTO task_graph_recovery_graphs(graph_id,graph_digest,created_at_ms,nonce,ciphertext,auth_tag) VALUES(?,?,?,?,?,?)",
      ).run(graph.id, graphDigest, now, encrypted.nonce, encrypted.ciphertext, encrypted.authTag);
      if (inserted.changes !== 1) {
        throw new TaskGraphRecoveryError("Task graph snapshot insert did not write exactly one row");
      }
      const leaseInsert = this.#database.prepare(
        "INSERT INTO task_graph_recovery_leases(graph_id,owner_id,fencing_token,expires_at_ms,lease_mac) VALUES(?,?,1,?,?)",
      ).run(graph.id, ownerId, expiresAtMs, this.#leaseMac(graph.id, ownerId, 1, expiresAtMs));
      if (leaseInsert.changes !== 1) throw new TaskGraphRecoveryError("Task graph initial lease did not persist");
      this.#appendWithinTransaction(event, false);
      return lease;
    });
    return transaction.immediate();
  }

  async appendWithLease(
    lease: TaskGraphRecoveryLease,
    input: TaskGraphEventInput,
  ): Promise<TaskGraphEvent> {
    this.#requireRecoveryKey();
    const event = normalizeEvent(input);
    if (event.graphId !== lease.graphId) throw new TypeError("Task graph event does not match its recovery lease");
    if (event.type === "graph.started" || event.type === "node.completed") {
      throw new TypeError("graph.started and node.completed require their atomic recovery checkpoint APIs");
    }
    const transaction = this.#database.transaction(() => {
      this.#assertLeaseWithinTransaction(lease, Date.now());
      const graphRow = this.#database.prepare(
        "SELECT graph_id,graph_digest,created_at_ms,nonce,ciphertext,auth_tag FROM task_graph_recovery_graphs WHERE graph_id=?",
      ).get(lease.graphId) as RecoveryGraphRow | undefined;
      if (graphRow === undefined) {
        throw new TaskGraphJournalIntegrityError("Recovery lease references a graph without an encrypted snapshot");
      }
      const graph = this.#loadValidatedGraph(graphRow);
      if (
        event.nodeId !== undefined &&
        !graph.nodes.some((node) => node.id === event.nodeId)
      ) {
        throw new TaskGraphJournalIntegrityError("Task graph event references a node outside the immutable graph");
      }
      return this.#appendWithinTransaction(event);
    });
    return transaction.immediate();
  }

  async completeNodeWithLease(
    lease: TaskGraphRecoveryLease,
    input: TaskGraphEventInput,
    output: JsonValue,
  ): Promise<TaskGraphEvent> {
    const key = this.#requireRecoveryKey();
    if (input.type !== "node.completed" || input.graphId !== lease.graphId || input.nodeId === undefined) {
      throw new TypeError("Encrypted output checkpoints require a matching node.completed event");
    }
    const outputSnapshot = createJsonSnapshot(output, MAX_RECOVERY_NODE_OUTPUT_BYTES);
    const outputJson = JSON.stringify(outputSnapshot.value);
    const outputDigest = sha256(outputJson);
    if (Buffer.byteLength(outputJson, "utf8") !== outputSnapshot.byteLength) {
      throw new TaskGraphRecoveryError("Node output snapshot byte count is inconsistent");
    }
    if (input.outputBytes !== outputSnapshot.byteLength) {
      throw new TypeError("node.completed outputBytes must match the encrypted output payload");
    }
    if (input.payloadDigest !== undefined && input.payloadDigest !== outputDigest) {
      throw new TypeError("node.completed payloadDigest does not match its output");
    }
    const event = normalizeEvent({ ...input, payloadDigest: outputDigest });
    if (event.attempt === undefined) throw new TypeError("node.completed requires an attempt");
    const aad = "oar-task-node-output-v1\\0" + lease.graphId + "\\0" + event.nodeId +
      "\\0" + String(event.attempt) + "\\0" + outputDigest;
    const encrypted = encryptState(key, aad, outputJson);
    const transaction = this.#database.transaction(() => {
      this.#verifyWithinWrite();
      this.#assertLeaseWithinTransaction(lease, Date.now());
      const graphRow = this.#database.prepare(
        "SELECT graph_id,graph_digest,created_at_ms,nonce,ciphertext,auth_tag FROM task_graph_recovery_graphs WHERE graph_id=?",
      ).get(lease.graphId) as RecoveryGraphRow | undefined;
      if (graphRow === undefined) {
        throw new TaskGraphJournalIntegrityError("Cannot checkpoint output for a graph without an encrypted graph snapshot");
      }
      const graph = this.#loadValidatedGraph(graphRow);
      if (!graph.nodes.some((node) => node.id === event.nodeId)) {
        throw new TaskGraphJournalIntegrityError("Node output checkpoint references a node outside the immutable graph");
      }
      const outputUsage = this.#database.prepare(
        "SELECT COALESCE(SUM(length(ciphertext)),0) AS bytes FROM task_graph_recovery_node_outputs",
      ).get() as { readonly bytes: number };
      if (
        !Number.isSafeInteger(outputUsage.bytes) ||
        outputUsage.bytes + encrypted.ciphertext.byteLength > MAX_RECOVERY_TOTAL_OUTPUT_BYTES
      ) {
        throw new TaskGraphRecoveryError("The durable recovery store reached its aggregate encrypted-output capacity");
      }
      const events = this.#readEventsWithinTransaction(lease.graphId);
      const states = projectRecoveryNodeStates(graph, events);
      const completedNodeId = event.nodeId;
      if (completedNodeId === undefined) {
        throw new TypeError("node.completed requires a node ID");
      }
      const state = states.get(completedNodeId);
      if (
        state === undefined ||
        state.status !== "running" ||
        state.attempts !== event.attempt
      ) {
        throw new TaskGraphLeaseConflictError("Node completion does not match its current durable started attempt");
      }
      const existingOutput = this.#database.prepare(
        "SELECT 1 AS present FROM task_graph_recovery_node_outputs WHERE graph_id=? AND node_id=?",
      ).get(lease.graphId, event.nodeId) as { present: number } | undefined;
      if (existingOutput !== undefined) {
        throw new TaskGraphJournalIntegrityError("A node already has an immutable encrypted output checkpoint");
      }
      const inserted = this.#database.prepare(
        "INSERT INTO task_graph_recovery_node_outputs(graph_id,node_id,attempt,output_digest,nonce,ciphertext,auth_tag) VALUES(?,?,?,?,?,?,?)",
      ).run(
        lease.graphId,
        event.nodeId,
        event.attempt,
        outputDigest,
        encrypted.nonce,
        encrypted.ciphertext,
        encrypted.authTag,
      );
      if (inserted.changes !== 1) throw new TaskGraphRecoveryError("Encrypted node output checkpoint did not insert exactly one row");
      return this.#appendWithinTransaction(event, false);
    });
    return transaction.immediate();
  }

  async renewLease(
    lease: TaskGraphRecoveryLease,
    leaseDurationMsSource: number,
  ): Promise<TaskGraphRecoveryLease> {
    this.#requireRecoveryKey();
    const leaseDurationMs = validateLeaseDuration(leaseDurationMsSource);
    let expiresAtMs = 0;
    const transaction = this.#database.transaction(() => {
      const now = Date.now();
      expiresAtMs = now + leaseDurationMs;
      if (!Number.isSafeInteger(expiresAtMs)) {
        throw new RangeError("Task graph recovery lease expiry exceeded safe integer range");
      }
      this.#assertLeaseWithinTransaction(lease, now);
      const updated = this.#database.prepare(
        "UPDATE task_graph_recovery_leases SET expires_at_ms=?,lease_mac=? WHERE graph_id=? AND owner_id=? AND fencing_token=? AND expires_at_ms>?",
      ).run(
        expiresAtMs,
        this.#leaseMac(lease.graphId, lease.ownerId, lease.fencingToken, expiresAtMs),
        lease.graphId,
        lease.ownerId,
        lease.fencingToken,
        now,
      );
      if (updated.changes !== 1) throw new TaskGraphLeaseConflictError("Task graph recovery lease renewal lost its fencing token");
    });
    transaction.immediate();
    return Object.freeze({ ...lease, expiresAtMs });
  }

  async releaseLease(lease: TaskGraphRecoveryLease): Promise<void> {
    this.#requireRecoveryKey();
    const transaction = this.#database.transaction(() => {
      this.#assertLeaseWithinTransaction(lease, Date.now());
      const updated = this.#database.prepare(
        "UPDATE task_graph_recovery_leases SET owner_id=NULL,expires_at_ms=0,lease_mac=? WHERE graph_id=? AND owner_id=? AND fencing_token=?",
      ).run(
        this.#leaseMac(lease.graphId, null, lease.fencingToken, 0),
        lease.graphId,
        lease.ownerId,
        lease.fencingToken,
      );
      if (updated.changes !== 1) throw new TaskGraphLeaseConflictError("Task graph recovery lease is no longer owned by this scheduler");
    });
    transaction.immediate();
  }

  async claimRecovery(
    graphIdSource: string,
    ownerIdSource: string,
    leaseDurationMsSource: number,
  ): Promise<TaskGraphRecoverySnapshot> {
    this.#requireRecoveryKey();
    const graphId = requireString(graphIdSource, "graphId", 128);
    const ownerId = validateLeaseOwner(ownerIdSource);
    const leaseDurationMs = validateLeaseDuration(leaseDurationMsSource);
    let snapshot: TaskGraphRecoverySnapshot | undefined;

    const transaction = this.#database.transaction(() => {
      this.#verifyWithinWrite();
      this.#verifyRecoveryPayloadsWithinTransaction();
      const graphRow = this.#database.prepare(
        "SELECT graph_id,graph_digest,created_at_ms,nonce,ciphertext,auth_tag FROM task_graph_recovery_graphs WHERE graph_id=?",
      ).get(graphId) as RecoveryGraphRow | undefined;
      if (graphRow === undefined) throw new TaskGraphRecoveryError("No encrypted recovery snapshot exists for this graph");
      const graph = this.#loadValidatedGraph(graphRow);
      const events = this.#readEventsWithinTransaction(graphId);
      const startEvents = events.filter((event) => event.type === "graph.started");
      const firstStart = startEvents[0];
      if (
        firstStart === undefined ||
        startEvents.some((event) => event.payloadDigest !== graphRow.graph_digest) ||
        firstStart.occurredAtMs !== graphRow.created_at_ms
      ) {
        throw new TaskGraphJournalIntegrityError("Graph snapshot is not bound to its authenticated graph.started events");
      }
      const latestStartSequence = startEvents.reduce(
        (latest, event) => Math.max(latest, event.sequence),
        0,
      );
      const terminal = events.find((event) =>
        event.sequence > latestStartSequence &&
        (event.type === "graph.completed" || event.type === "graph.cancelled")
      );
      if (terminal !== undefined) {
        throw new TaskGraphRecoveryError("A terminal task graph cannot be resumed automatically");
      }
      const leaseRow = this.#database.prepare(
        "SELECT graph_id,owner_id,fencing_token,expires_at_ms,lease_mac FROM task_graph_recovery_leases WHERE graph_id=?",
      ).get(graphId) as RecoveryLeaseRow | undefined;
      if (leaseRow === undefined || !this.#verifyLeaseRow(leaseRow)) {
        throw new TaskGraphJournalIntegrityError("Recovery graph is missing an authenticated lease row");
      }
      const recoveryNow = Date.now();
      const expiresAtMs = recoveryNow + leaseDurationMs;
      if (!Number.isSafeInteger(expiresAtMs)) {
        throw new RangeError("Task graph recovery lease expiry exceeded safe integer range");
      }
      if (leaseRow.owner_id !== null && leaseRow.expires_at_ms > recoveryNow) {
        throw new TaskGraphLeaseConflictError("Task graph is still leased by another active scheduler");
      }
      const fencingToken = leaseRow.fencing_token + 1;
      if (!Number.isSafeInteger(fencingToken)) throw new TaskGraphLeaseConflictError("Task graph fencing token exhausted");
      const leaseUpdate = this.#database.prepare(
        "UPDATE task_graph_recovery_leases SET owner_id=?,fencing_token=?,expires_at_ms=?,lease_mac=? WHERE graph_id=? AND fencing_token=?",
      ).run(
        ownerId,
        fencingToken,
        expiresAtMs,
        this.#leaseMac(graphId, ownerId, fencingToken, expiresAtMs),
        graphId,
        leaseRow.fencing_token,
      );
      if (leaseUpdate.changes !== 1) throw new TaskGraphLeaseConflictError("Task graph recovery lease claim lost a concurrent race");
      const lease: TaskGraphRecoveryLease = Object.freeze({
        graphId,
        ownerId,
        fencingToken,
        expiresAtMs,
      });

      const states = projectRecoveryNodeStates(graph, events);
      for (const node of graph.nodes) {
        const state = states.get(node.id);
        if (state?.status !== "running") continue;
        this.#appendWithinTransaction(normalizeEvent({
          graphId,
          type: "node.needs-attention",
          occurredAtMs: recoveryNow,
          nodeId: node.id,
          ...(state.attempts < 1 ? {} : { attempt: state.attempts }),
          ...(state.workspaceId === undefined ? {} : { workspaceId: state.workspaceId }),
          failureCode: "PROCESS_RESTARTED_DURING_EXECUTION",
        }), false);
      }
      this.#appendWithinTransaction(normalizeEvent({
        graphId,
        type: "graph.started",
        occurredAtMs: recoveryNow,
        payloadDigest: graphRow.graph_digest,
      }), false);
      const finalEvents = this.#readEventsWithinTransaction(graphId);
      snapshot = this.#buildRecoverySnapshotWithinTransaction(graph, finalEvents, lease);
    });
    transaction.immediate();
    if (snapshot === undefined) throw new TaskGraphRecoveryError("Task graph recovery snapshot was not constructed");
    return snapshot;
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
    this.#recoveryEncryptionKey?.fill(0);
    this.#closed = true;
  }
}
