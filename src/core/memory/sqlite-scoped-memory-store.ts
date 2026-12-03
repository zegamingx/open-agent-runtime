import {
  createCipheriv,
  createDecipheriv,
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

export type MemoryScope = "user" | "agent" | "session" | "project";
export type MemorySourceKind =
  | "user-explicit"
  | "host-curated"
  | "task-completion"
  | "tool-observation"
  | "model-inference";
export type MemoryTrustLabel = "unverified" | "user-asserted" | "tool-observed" | "host-verified";

export interface MemoryAdmission {
  readonly scope: MemoryScope;
  readonly scopeId: string;
  readonly ownerId: string;
  readonly agentId: string;
  readonly sourceId: string;
  readonly sourceKind: MemorySourceKind;
  readonly trust: MemoryTrustLabel;
  readonly confidence: number;
  readonly content: string;
  readonly tags?: readonly string[];
  readonly createdAtMs: number;
  readonly expiresAtMs?: number;
  /** Trusted host identity that explicitly admitted this candidate. */
  readonly admittedBy: string;
}

export interface MemoryRecord {
  readonly id: string;
  readonly scope: MemoryScope;
  readonly scopeId: string;
  readonly ownerId: string;
  readonly agentId: string;
  readonly sourceId: string;
  readonly sourceKind: MemorySourceKind;
  readonly trust: MemoryTrustLabel;
  readonly confidence: number;
  readonly content: string;
  readonly tags: readonly string[];
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly expiresAtMs: number | null;
  readonly version: number;
}

export interface MemoryScopeFilter {
  readonly scope: MemoryScope;
  readonly scopeId: string;
}

export interface MemorySearchOptions {
  readonly ownerId: string;
  readonly agentId: string;
  readonly scopes: readonly MemoryScopeFilter[];
  readonly query: string;
  readonly nowMs: number;
  readonly limit?: number;
  readonly minimumConfidence?: number;
  readonly maximumCandidates?: number;
}

export interface ScoredMemoryRecord {
  readonly record: MemoryRecord;
  readonly score: number;
}

export interface MemoryCorrection {
  readonly recordId: string;
  readonly ownerId: string;
  readonly agentId: string;
  readonly expectedVersion: number;
  readonly content: string;
  readonly tags?: readonly string[];
  readonly confidence?: number;
  readonly correctedAtMs: number;
  readonly correctedBy: string;
}

export interface MemoryDeletion {
  readonly recordId: string;
  readonly ownerId: string;
  readonly agentId: string;
  readonly expectedVersion: number;
  readonly deletedAtMs: number;
  readonly deletedBy: string;
}

export interface SqliteScopedMemoryStoreOptions {
  readonly databasePath: string;
  /** External 256-bit AES-256-GCM key. Never store it with the SQLite database. */
  readonly encryptionKey: Uint8Array;
  /** Separate external 256-bit HMAC key for audit and record-set integrity. */
  readonly auditKey: Uint8Array;
  readonly busyTimeoutMs?: number;
  readonly maximumRecordBytes?: number;
  readonly minimumModelInferenceConfidence?: number;
}

export class MemoryIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MemoryIntegrityError";
  }
}

export class MemoryVersionConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MemoryVersionConflictError";
  }
}

interface MemoryRow {
  readonly record_id: string;
  readonly scope: string;
  readonly scope_id: string;
  readonly owner_id: string;
  readonly agent_id: string;
  readonly source_id: string;
  readonly source_kind: string;
  readonly trust_label: string;
  readonly confidence: number;
  readonly created_at_ms: number;
  readonly updated_at_ms: number;
  readonly expires_at_ms: number | null;
  readonly version: number;
  readonly nonce: Buffer;
  readonly ciphertext: Buffer;
  readonly auth_tag: Buffer;
}

interface AuditRow {
  readonly sequence: number;
  readonly event_id: string;
  readonly record_id: string;
  readonly event_json: string;
  readonly previous_hash: string;
  readonly event_hash: string;
}

interface AuditHeadRow {
  readonly sequence: number;
  readonly event_hash: string;
  readonly head_mac: string;
}

interface AuthenticatedMemoryState {
  readonly version: number;
  readonly deleted: boolean;
  readonly scope: MemoryScope;
  readonly scopeId: string;
  readonly ownerId: string;
  readonly agentId: string;
}

interface MemoryAuditEvent {
  readonly eventId: string;
  readonly recordId: string;
  readonly action: "admitted" | "corrected" | "deleted" | "expired";
  readonly occurredAtMs: number;
  readonly version: number;
  readonly scope: MemoryScope;
  readonly scopeId: string;
  readonly ownerId: string;
  readonly agentId: string;
  readonly actorId: string;
}

interface MemoryPayload {
  readonly content: string;
  readonly tags: readonly string[];
}

interface MemoryMetadata {
  readonly id: string;
  readonly scope: MemoryScope;
  readonly scopeId: string;
  readonly ownerId: string;
  readonly agentId: string;
  readonly sourceId: string;
  readonly sourceKind: MemorySourceKind;
  readonly trust: MemoryTrustLabel;
  readonly confidence: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly expiresAtMs: number | null;
  readonly version: number;
}

const SCHEMA_VERSION = 1;
const MIN_KEY_BYTES = 32;
const ZERO_HASH = "0".repeat(64);
const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
const MAX_BUSY_TIMEOUT_MS = 2_147_483_647;
const DEFAULT_MAXIMUM_RECORD_BYTES = 32 * 1024;
const DEFAULT_MAXIMUM_CANDIDATES = 1_000;
const DEFAULT_SEARCH_LIMIT = 20;

const SCOPES: readonly MemoryScope[] = ["user", "agent", "session", "project"];
const SOURCE_KINDS: readonly MemorySourceKind[] = [
  "user-explicit", "host-curated", "task-completion", "tool-observation", "model-inference",
];
const AUDIT_ACTIONS: readonly MemoryAuditEvent["action"][] = ["admitted", "corrected", "deleted", "expired"];
const TRUST_LABELS: readonly MemoryTrustLabel[] = [
  "unverified", "user-asserted", "tool-observed", "host-verified",
];

const SCHEMA_SQL = [
  "CREATE TABLE IF NOT EXISTS scoped_memory_meta (",
  "  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),",
  "  schema_version INTEGER NOT NULL",
  ") STRICT;",
  "CREATE TABLE IF NOT EXISTS scoped_memory_records (",
  "  record_id TEXT PRIMARY KEY,",
  "  scope TEXT NOT NULL CHECK(scope IN ('user','agent','session','project')),",
  "  scope_id TEXT NOT NULL,",
  "  owner_id TEXT NOT NULL,",
  "  agent_id TEXT NOT NULL,",
  "  source_id TEXT NOT NULL,",
  "  source_kind TEXT NOT NULL CHECK(source_kind IN ('user-explicit','host-curated','task-completion','tool-observation','model-inference')),",
  "  trust_label TEXT NOT NULL CHECK(trust_label IN ('unverified','user-asserted','tool-observed','host-verified')),",
  "  confidence REAL NOT NULL CHECK(confidence >= 0 AND confidence <= 1),",
  "  created_at_ms INTEGER NOT NULL CHECK(created_at_ms >= 0),",
  "  updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms >= created_at_ms),",
  "  expires_at_ms INTEGER CHECK(expires_at_ms IS NULL OR expires_at_ms > created_at_ms),",
  "  version INTEGER NOT NULL CHECK(version > 0),",
  "  nonce BLOB NOT NULL CHECK(length(nonce) = 12),",
  "  ciphertext BLOB NOT NULL,",
  "  auth_tag BLOB NOT NULL CHECK(length(auth_tag) = 16)",
  ") STRICT;",
  "CREATE INDEX IF NOT EXISTS scoped_memory_visibility_idx",
  "  ON scoped_memory_records(owner_id,agent_id,scope,scope_id,expires_at_ms);",
  "CREATE TABLE IF NOT EXISTS scoped_memory_audit_events (",
  "  sequence INTEGER PRIMARY KEY CHECK(sequence > 0),",
  "  event_id TEXT NOT NULL UNIQUE,",
  "  record_id TEXT NOT NULL,",
  "  event_json TEXT NOT NULL,",
  "  previous_hash TEXT NOT NULL CHECK(length(previous_hash) = 64),",
  "  event_hash TEXT NOT NULL UNIQUE CHECK(length(event_hash) = 64)",
  ") STRICT;",
  "CREATE TABLE IF NOT EXISTS scoped_memory_audit_head (",
  "  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),",
  "  sequence INTEGER NOT NULL CHECK(sequence >= 0),",
  "  event_hash TEXT NOT NULL CHECK(length(event_hash) = 64),",
  "  head_mac TEXT NOT NULL CHECK(length(head_mac) = 64)",
  ") STRICT;",
  "CREATE TRIGGER IF NOT EXISTS scoped_memory_audit_no_update",
  "BEFORE UPDATE ON scoped_memory_audit_events",
  "BEGIN SELECT RAISE(ABORT, 'scoped memory audit is append-only'); END;",
  "CREATE TRIGGER IF NOT EXISTS scoped_memory_audit_no_delete",
  "BEFORE DELETE ON scoped_memory_audit_events",
  "BEGIN SELECT RAISE(ABORT, 'scoped memory audit is append-only'); END;",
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

function requireTimestamp(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(label + " must be a non-negative safe integer");
  }
  return value;
}

function requireConfidence(value: unknown, label = "confidence"): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new RangeError(label + " must be a finite value from 0 through 1");
  }
  return value;
}

function validateTags(tags: readonly string[] | undefined): readonly string[] {
  if (tags === undefined) return Object.freeze([]);
  if (!Array.isArray(tags) || tags.length > 32) {
    throw new RangeError("Memory tags must contain no more than 32 items");
  }
  const seen = new Set<string>();
  const normalized = tags.map((tag) => {
    const value = requireString(tag, "tag", 64).normalize("NFKC");
    if (seen.has(value)) throw new TypeError("Memory tags must be unique");
    seen.add(value);
    return value;
  });
  return Object.freeze(normalized);
}

function validateScope(scope: unknown): MemoryScope {
  if (typeof scope !== "string" || !SCOPES.includes(scope as MemoryScope)) {
    throw new TypeError("Memory scope is unsupported");
  }
  return scope as MemoryScope;
}

function validateSourceKind(value: unknown): MemorySourceKind {
  if (typeof value !== "string" || !SOURCE_KINDS.includes(value as MemorySourceKind)) {
    throw new TypeError("Memory source kind is unsupported");
  }
  return value as MemorySourceKind;
}

function validateTrust(value: unknown): MemoryTrustLabel {
  if (typeof value !== "string" || !TRUST_LABELS.includes(value as MemoryTrustLabel)) {
    throw new TypeError("Memory trust label is unsupported");
  }
  return value as MemoryTrustLabel;
}

function validateScopeIdentity(scope: MemoryScope, scopeId: string, ownerId: string, agentId: string): void {
  if (scope === "user" && scopeId !== ownerId) {
    throw new TypeError("User-scoped memory must use ownerId as scopeId");
  }
  if (scope === "agent" && scopeId !== agentId) {
    throw new TypeError("Agent-scoped memory must use agentId as scopeId");
  }
}

function normalizeAdmission(
  input: MemoryAdmission,
  maximumRecordBytes: number,
  minimumModelInferenceConfidence: number,
): Omit<MemoryMetadata, "id" | "updatedAtMs" | "version"> & {
  readonly admittedBy: string;
  readonly payload: MemoryPayload;
} {
  const scope = validateScope(input.scope);
  const scopeId = requireString(input.scopeId, "scopeId");
  const ownerId = requireString(input.ownerId, "ownerId");
  const agentId = requireString(input.agentId, "agentId");
  validateScopeIdentity(scope, scopeId, ownerId, agentId);
  const sourceId = requireString(input.sourceId, "sourceId");
  const sourceKind = validateSourceKind(input.sourceKind);
  const trust = validateTrust(input.trust);
  const confidence = requireConfidence(input.confidence);
  if (sourceKind === "model-inference" && confidence < minimumModelInferenceConfidence) {
    throw new TypeError("Model-inferred memory is below the host admission confidence threshold");
  }
  const content = requireString(input.content, "content", maximumRecordBytes);
  if (Buffer.byteLength(content, "utf8") > maximumRecordBytes) {
    throw new RangeError("Memory content exceeds the configured byte limit");
  }
  const tags = validateTags(input.tags);
  const createdAtMs = requireTimestamp(input.createdAtMs, "createdAtMs");
  const expiresAtMs = input.expiresAtMs === undefined
    ? null
    : requireTimestamp(input.expiresAtMs, "expiresAtMs");
  if (expiresAtMs !== null && expiresAtMs <= createdAtMs) {
    throw new RangeError("expiresAtMs must be later than createdAtMs");
  }
  const admittedBy = requireString(input.admittedBy, "admittedBy");
  return Object.freeze({
    scope, scopeId, ownerId, agentId, sourceId, sourceKind, trust,
    confidence, createdAtMs, expiresAtMs, admittedBy,
    payload: Object.freeze({ content, tags }),
  });
}

function metadataFromRow(row: MemoryRow): MemoryMetadata {
  const scope = validateScope(row.scope);
  const sourceKind = validateSourceKind(row.source_kind);
  const trust = validateTrust(row.trust_label);
  const metadata: MemoryMetadata = Object.freeze({
    id: requireString(row.record_id, "recordId", 128),
    scope,
    scopeId: requireString(row.scope_id, "scopeId"),
    ownerId: requireString(row.owner_id, "ownerId"),
    agentId: requireString(row.agent_id, "agentId"),
    sourceId: requireString(row.source_id, "sourceId"),
    sourceKind,
    trust,
    confidence: requireConfidence(row.confidence),
    createdAtMs: requireTimestamp(row.created_at_ms, "createdAtMs"),
    updatedAtMs: requireTimestamp(row.updated_at_ms, "updatedAtMs"),
    expiresAtMs: row.expires_at_ms === null ? null : requireTimestamp(row.expires_at_ms, "expiresAtMs"),
    version: row.version,
  });
  validateScopeIdentity(metadata.scope, metadata.scopeId, metadata.ownerId, metadata.agentId);
  if (
    !Number.isSafeInteger(metadata.version) || metadata.version < 1 ||
    metadata.updatedAtMs < metadata.createdAtMs ||
    (metadata.expiresAtMs !== null && metadata.expiresAtMs <= metadata.createdAtMs)
  ) {
    throw new MemoryIntegrityError("Stored memory metadata violates its integrity contract");
  }
  return metadata;
}

function associatedData(metadata: MemoryMetadata): Buffer {
  return Buffer.from(JSON.stringify({
    id: metadata.id,
    scope: metadata.scope,
    scopeId: metadata.scopeId,
    ownerId: metadata.ownerId,
    agentId: metadata.agentId,
    sourceId: metadata.sourceId,
    sourceKind: metadata.sourceKind,
    trust: metadata.trust,
    confidence: metadata.confidence,
    createdAtMs: metadata.createdAtMs,
    updatedAtMs: metadata.updatedAtMs,
    expiresAtMs: metadata.expiresAtMs,
    version: metadata.version,
  }), "utf8");
}

function encryptPayload(key: Buffer, metadata: MemoryMetadata, payload: MemoryPayload): {
  readonly nonce: Buffer;
  readonly ciphertext: Buffer;
  readonly authTag: Buffer;
} {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(associatedData(metadata));
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Object.freeze({ nonce, ciphertext, authTag: cipher.getAuthTag() });
}

function decryptPayload(key: Buffer, metadata: MemoryMetadata, row: MemoryRow): MemoryPayload {
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, row.nonce);
    decipher.setAAD(associatedData(metadata));
    decipher.setAuthTag(row.auth_tag);
    const plaintext = Buffer.concat([
      decipher.update(row.ciphertext),
      decipher.final(),
    ]).toString("utf8");
    const parsed = JSON.parse(plaintext) as unknown;
    if (
      parsed === null || typeof parsed !== "object" || Array.isArray(parsed) ||
      typeof (parsed as Record<string, unknown>)["content"] !== "string" ||
      !Array.isArray((parsed as Record<string, unknown>)["tags"])
    ) {
      throw new Error("Memory payload has an invalid shape");
    }
    const payload = parsed as { content: string; tags: unknown[] };
    const tags = validateTags(payload.tags as string[]);
    return Object.freeze({ content: payload.content, tags });
  } catch (cause) {
    throw new MemoryIntegrityError("Encrypted memory payload authentication failed: " + String(cause));
  }
}

function toRecord(metadata: MemoryMetadata, payload: MemoryPayload): MemoryRecord {
  return Object.freeze({
    id: metadata.id,
    scope: metadata.scope,
    scopeId: metadata.scopeId,
    ownerId: metadata.ownerId,
    agentId: metadata.agentId,
    sourceId: metadata.sourceId,
    sourceKind: metadata.sourceKind,
    trust: metadata.trust,
    confidence: metadata.confidence,
    content: payload.content,
    tags: payload.tags,
    createdAtMs: metadata.createdAtMs,
    updatedAtMs: metadata.updatedAtMs,
    expiresAtMs: metadata.expiresAtMs,
    version: metadata.version,
  });
}

function hmacHex(key: Buffer, value: string): string {
  return createHmac("sha256", key).update(value, "utf8").digest("hex");
}

function equalHex(left: string, right: string): boolean {
  if (!/^[a-f0-9]{64}$/u.test(left) || !/^[a-f0-9]{64}$/u.test(right)) return false;
  return timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}

function auditHash(key: Buffer, sequence: number, previousHash: string, json: string): string {
  return hmacHex(key, "oar-memory-event-v1\0" + String(sequence) + "\0" + previousHash + "\0" + json);
}

function auditHeadMac(key: Buffer, sequence: number, hash: string): string {
  return hmacHex(key, "oar-memory-head-v1\0" + String(sequence) + "\0" + hash);
}

function normalizeAuditEvent(value: MemoryAuditEvent): MemoryAuditEvent {
  if (typeof value.action !== "string" || !AUDIT_ACTIONS.includes(value.action)) {
    throw new MemoryIntegrityError("Scoped memory audit action is unsupported");
  }
  return Object.freeze({
    eventId: requireString(value.eventId, "eventId", 128),
    recordId: requireString(value.recordId, "recordId", 128),
    action: value.action,
    occurredAtMs: requireTimestamp(value.occurredAtMs, "occurredAtMs"),
    version: requireTimestamp(value.version, "version"),
    scope: validateScope(value.scope),
    scopeId: requireString(value.scopeId, "scopeId"),
    ownerId: requireString(value.ownerId, "ownerId"),
    agentId: requireString(value.agentId, "agentId"),
    actorId: requireString(value.actorId, "actorId"),
  });
}

function auditJson(event: MemoryAuditEvent): string {
  return JSON.stringify({
    eventId: event.eventId,
    recordId: event.recordId,
    action: event.action,
    occurredAtMs: event.occurredAtMs,
    version: event.version,
    scope: event.scope,
    scopeId: event.scopeId,
    ownerId: event.ownerId,
    agentId: event.agentId,
    actorId: event.actorId,
  });
}

function wordTokens(value: string): readonly string[] {
  return Object.freeze(
    (value.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}_-]{2,}/gu) ?? [])
      .slice(0, 2_048),
  );
}

function lexicalScore(queryTokens: readonly string[], document: string, documentCount: number, frequencies: ReadonlyMap<string, number>): number {
  const tokens = wordTokens(document);
  if (tokens.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
  const averageLength = Math.max(1, tokens.length);
  let score = 0;
  for (const token of queryTokens) {
    const frequency = counts.get(token) ?? 0;
    if (frequency === 0) continue;
    const df = frequencies.get(token) ?? 0;
    const idf = Math.log(1 + (documentCount - df + 0.5) / (df + 0.5));
    const k1 = 1.2;
    const b = 0.75;
    const lengthNorm = frequency * (k1 + 1) /
      (frequency + k1 * (1 - b + b * averageLength / 128));
    score += idf * lengthNorm;
  }
  const normalizedQuery = queryTokens.join(" ");
  const normalizedDocument = document.normalize("NFKC").toLowerCase();
  if (normalizedDocument.includes(normalizedQuery)) score += 1.5;
  return score;
}

function verifyPrivatePath(path: string, directory: boolean): void {
  if (process.platform === "win32") return;
  const metadata = lstatSync(path);
  if (metadata.isSymbolicLink()) throw new TypeError("Memory database paths must not be symbolic links");
  if (directory ? !metadata.isDirectory() : !metadata.isFile()) {
    throw new TypeError(directory ? "Memory database parent must be a directory" : "Memory database must be a regular file");
  }
  const getEffectiveUid = process.geteuid;
  if (typeof getEffectiveUid !== "function" || metadata.uid !== getEffectiveUid()) {
    throw new Error("Memory database paths must be owned by the effective runtime user");
  }
  if ((metadata.mode & 0o077) !== 0) {
    throw new Error("Memory database paths must not grant group or other permissions");
  }
}

/**
 * Scope-isolated encrypted memory. Content and tags are AES-GCM encrypted;
 * owner/scope metadata stays queryable, while the HMAC audit chain authenticates
 * admissions, corrections, and deletions. Memory never participates in policy.
 */
export class SqliteScopedMemoryStore {
  readonly #database: Database.Database;
  readonly #encryptionKey: Buffer;
  readonly #auditKey: Buffer;
  readonly #maximumRecordBytes: number;
  readonly #minimumModelInferenceConfidence: number;
  #closed = false;

  constructor(options: SqliteScopedMemoryStoreOptions) {
    if (!isAbsolute(options.databasePath) || options.databasePath.trim() !== options.databasePath) {
      throw new TypeError("databasePath must be a trimmed absolute path");
    }
    if (!(options.encryptionKey instanceof Uint8Array) || options.encryptionKey.byteLength !== 32) {
      throw new TypeError("encryptionKey must contain exactly 256 bits");
    }
    if (!(options.auditKey instanceof Uint8Array) || options.auditKey.byteLength < MIN_KEY_BYTES) {
      throw new TypeError("auditKey must contain at least 256 bits");
    }
    if (Buffer.from(options.encryptionKey).equals(Buffer.from(options.auditKey))) {
      throw new TypeError("Memory encryption and audit keys must be distinct");
    }
    const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
    if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 1 || busyTimeoutMs > MAX_BUSY_TIMEOUT_MS) {
      throw new RangeError("busyTimeoutMs must be between 1 and 2147483647");
    }
    this.#maximumRecordBytes = options.maximumRecordBytes ?? DEFAULT_MAXIMUM_RECORD_BYTES;
    if (!Number.isSafeInteger(this.#maximumRecordBytes) || this.#maximumRecordBytes < 128) {
      throw new RangeError("maximumRecordBytes must be at least 128 bytes");
    }
    this.#minimumModelInferenceConfidence = requireConfidence(
      options.minimumModelInferenceConfidence ?? 0.9,
      "minimumModelInferenceConfidence",
    );

    const parent = dirname(options.databasePath);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    verifyPrivatePath(parent, true);
    if (existsSync(options.databasePath)) verifyPrivatePath(options.databasePath, false);
    this.#encryptionKey = Buffer.from(options.encryptionKey);
    this.#auditKey = Buffer.from(options.auditKey);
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
      this.#encryptionKey.fill(0);
      this.#auditKey.fill(0);
      throw error;
    }
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error("Scoped memory store is closed");
  }

  #initialize(): void {
    const transaction = this.#database.transaction(() => {
      this.#database.exec(SCHEMA_SQL);
      const metadata = this.#database.prepare(
        "SELECT schema_version FROM scoped_memory_meta WHERE singleton = 1",
      ).get() as { schema_version: number } | undefined;
      if (metadata === undefined) {
        const records = this.#database.prepare("SELECT COUNT(*) AS count FROM scoped_memory_records").get() as { count: number };
        const events = this.#database.prepare("SELECT COUNT(*) AS count FROM scoped_memory_audit_events").get() as { count: number };
        if (records.count !== 0 || events.count !== 0) {
          throw new MemoryIntegrityError("Memory records exist without schema metadata");
        }
        this.#database.prepare(
          "INSERT INTO scoped_memory_meta(singleton,schema_version) VALUES (1,?)",
        ).run(SCHEMA_VERSION);
        this.#database.prepare(
          "INSERT INTO scoped_memory_audit_head(singleton,sequence,event_hash,head_mac) VALUES (1,0,?,?)",
        ).run(ZERO_HASH, auditHeadMac(this.#auditKey, 0, ZERO_HASH));
      } else if (metadata.schema_version !== SCHEMA_VERSION) {
        throw new MemoryIntegrityError("Scoped memory schema version is unsupported");
      }
      const head = this.#database.prepare(
        "SELECT sequence,event_hash,head_mac FROM scoped_memory_audit_head WHERE singleton = 1",
      ).get() as AuditHeadRow | undefined;
      if (head === undefined) throw new MemoryIntegrityError("Scoped memory audit head is missing");
    });
    transaction.immediate();
  }

  #readRows(): MemoryRow[] {
    return this.#database.prepare(
      "SELECT record_id,scope,scope_id,owner_id,agent_id,source_id,source_kind,trust_label,confidence,created_at_ms,updated_at_ms,expires_at_ms,version,nonce,ciphertext,auth_tag FROM scoped_memory_records",
    ).all() as MemoryRow[];
  }

  #verifyAuditChain(): Map<string, AuthenticatedMemoryState> {
    const head = this.#database.prepare(
      "SELECT sequence,event_hash,head_mac FROM scoped_memory_audit_head WHERE singleton = 1",
    ).get() as AuditHeadRow | undefined;
    if (head === undefined || !equalHex(head.head_mac, auditHeadMac(this.#auditKey, head.sequence, head.event_hash))) {
      throw new MemoryIntegrityError("Scoped memory audit head authentication failed");
    }
    const rows = this.#database.prepare(
      "SELECT sequence,event_id,record_id,event_json,previous_hash,event_hash FROM scoped_memory_audit_events ORDER BY sequence",
    ).all() as AuditRow[];
    let sequence = 0;
    let previousHash = ZERO_HASH;
    const state = new Map<string, AuthenticatedMemoryState>();
    for (const row of rows) {
      sequence += 1;
      if (
        row.sequence !== sequence ||
        row.previous_hash !== previousHash ||
        !equalHex(row.event_hash, auditHash(this.#auditKey, row.sequence, row.previous_hash, row.event_json))
      ) {
        throw new MemoryIntegrityError("Scoped memory audit sequence or HMAC chain is invalid");
      }
      let parsed: unknown;
      try { parsed = JSON.parse(row.event_json); }
      catch {
        throw new MemoryIntegrityError("Scoped memory audit event JSON is invalid");
      }
      const event = normalizeAuditEvent(parsed as MemoryAuditEvent);
      if (event.eventId !== row.event_id || event.recordId !== row.record_id || auditJson(event) !== row.event_json) {
        throw new MemoryIntegrityError("Scoped memory audit indexed data is not canonical");
      }
      if (event.action === "admitted") {
        if (state.has(event.recordId) || event.version !== 1) {
          throw new MemoryIntegrityError("Scoped memory admission history is inconsistent");
        }
        state.set(event.recordId, {
          version: 1,
          deleted: false,
          scope: event.scope,
          scopeId: event.scopeId,
          ownerId: event.ownerId,
          agentId: event.agentId,
        });
      } else {
        const current = state.get(event.recordId);
        if (
          current === undefined ||
          current.deleted ||
          event.version !== current.version + (event.action === "corrected" ? 1 : 0) ||
          event.scope !== current.scope ||
          event.scopeId !== current.scopeId ||
          event.ownerId !== current.ownerId ||
          event.agentId !== current.agentId
        ) {
          throw new MemoryIntegrityError("Scoped memory update history is inconsistent");
        }
        if (event.action === "corrected") {
          state.set(event.recordId, {
            ...current,
            version: event.version,
            deleted: false,
          });
        } else {
          state.set(event.recordId, { ...current, deleted: true });
        }
      }
      previousHash = row.event_hash;
    }
    if (head.sequence !== sequence || head.event_hash !== previousHash) {
      throw new MemoryIntegrityError("Scoped memory audit head does not match its event chain");
    }
    return state;
  }

  #verifyIntegrityWithinTransaction(): void {
    const expected = this.#verifyAuditChain();
    const rows = this.#readRows();
    if (rows.length !== [...expected.values()].filter((value) => !value.deleted).length) {
      throw new MemoryIntegrityError("Scoped memory record set differs from its authenticated audit history");
    }
    const seen = new Set<string>();
    for (const row of rows) {
      const metadata = metadataFromRow(row);
      const state = expected.get(metadata.id);
      if (
        state === undefined ||
        state.deleted ||
        state.version !== metadata.version ||
        state.scope !== metadata.scope ||
        state.scopeId !== metadata.scopeId ||
        state.ownerId !== metadata.ownerId ||
        state.agentId !== metadata.agentId ||
        seen.has(metadata.id)
      ) {
        throw new MemoryIntegrityError("Scoped memory record metadata differs from its authenticated history");
      }
      const payload = decryptPayload(this.#encryptionKey, metadata, row);
      if (Buffer.byteLength(payload.content, "utf8") > this.#maximumRecordBytes) {
        throw new MemoryIntegrityError("Stored memory content exceeds the configured byte limit");
      }
      seen.add(metadata.id);
    }
  }

  verifyIntegrity(): void {
    this.#assertOpen();
    const read = this.#database.transaction(() => this.#verifyIntegrityWithinTransaction());
    read.deferred();
  }

  #appendAudit(eventInput: Omit<MemoryAuditEvent, "eventId">): void {
    const event = normalizeAuditEvent({ ...eventInput, eventId: randomUUID() });
    const json = auditJson(event);
    const head = this.#database.prepare(
      "SELECT sequence,event_hash,head_mac FROM scoped_memory_audit_head WHERE singleton = 1",
    ).get() as AuditHeadRow | undefined;
    if (head === undefined || !equalHex(head.head_mac, auditHeadMac(this.#auditKey, head.sequence, head.event_hash))) {
      throw new MemoryIntegrityError("Scoped memory audit head authentication failed before append");
    }
    const sequence = head.sequence + 1;
    const hash = auditHash(this.#auditKey, sequence, head.event_hash, json);
    const inserted = this.#database.prepare(
      "INSERT INTO scoped_memory_audit_events(sequence,event_id,record_id,event_json,previous_hash,event_hash) VALUES (?,?,?,?,?,?)",
    ).run(sequence, event.eventId, event.recordId, json, head.event_hash, hash);
    if (inserted.changes !== 1) throw new MemoryIntegrityError("Scoped memory audit insert did not write exactly one row");
    const updated = this.#database.prepare(
      "UPDATE scoped_memory_audit_head SET sequence=?,event_hash=?,head_mac=? WHERE singleton=1",
    ).run(sequence, hash, auditHeadMac(this.#auditKey, sequence, hash));
    if (updated.changes !== 1) throw new MemoryIntegrityError("Scoped memory audit head update did not write exactly one row");
  }

  #decrypt(row: MemoryRow): MemoryRecord {
    const metadata = metadataFromRow(row);
    return toRecord(metadata, decryptPayload(this.#encryptionKey, metadata, row));
  }

  admit(input: MemoryAdmission): MemoryRecord {
    this.#assertOpen();
    const normalized = normalizeAdmission(
      input,
      this.#maximumRecordBytes,
      this.#minimumModelInferenceConfidence,
    );
    const id = randomUUID();
    const metadata: MemoryMetadata = Object.freeze({
      id,
      scope: normalized.scope,
      scopeId: normalized.scopeId,
      ownerId: normalized.ownerId,
      agentId: normalized.agentId,
      sourceId: normalized.sourceId,
      sourceKind: normalized.sourceKind,
      trust: normalized.trust,
      confidence: normalized.confidence,
      createdAtMs: normalized.createdAtMs,
      updatedAtMs: normalized.createdAtMs,
      expiresAtMs: normalized.expiresAtMs,
      version: 1,
    });
    const encrypted = encryptPayload(this.#encryptionKey, metadata, normalized.payload);
    const insert = this.#database.transaction(() => {
      this.#verifyIntegrityWithinTransaction();
      this.#database.prepare(
        "INSERT INTO scoped_memory_records(record_id,scope,scope_id,owner_id,agent_id,source_id,source_kind,trust_label,confidence,created_at_ms,updated_at_ms,expires_at_ms,version,nonce,ciphertext,auth_tag) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      ).run(
        metadata.id, metadata.scope, metadata.scopeId, metadata.ownerId, metadata.agentId,
        metadata.sourceId, metadata.sourceKind, metadata.trust, metadata.confidence,
        metadata.createdAtMs, metadata.updatedAtMs, metadata.expiresAtMs, metadata.version,
        encrypted.nonce, encrypted.ciphertext, encrypted.authTag,
      );
      this.#appendAudit({
        recordId: id, action: "admitted", occurredAtMs: metadata.createdAtMs,
        version: 1, scope: metadata.scope, scopeId: metadata.scopeId,
        ownerId: metadata.ownerId, agentId: metadata.agentId, actorId: normalized.admittedBy,
      });
    });
    insert.immediate();
    return toRecord(metadata, normalized.payload);
  }

  correct(input: MemoryCorrection): MemoryRecord {
    this.#assertOpen();
    const id = requireString(input.recordId, "recordId", 128);
    const ownerId = requireString(input.ownerId, "ownerId");
    const agentId = requireString(input.agentId, "agentId");
    const expectedVersion = requireTimestamp(input.expectedVersion, "expectedVersion");
    if (expectedVersion < 1) throw new RangeError("expectedVersion must be positive");
    const correctedAtMs = requireTimestamp(input.correctedAtMs, "correctedAtMs");
    const correctedBy = requireString(input.correctedBy, "correctedBy");
    const content = requireString(input.content, "content", this.#maximumRecordBytes);
    if (Buffer.byteLength(content, "utf8") > this.#maximumRecordBytes) {
      throw new RangeError("Memory content exceeds the configured byte limit");
    }
    const tags = validateTags(input.tags);
    let result: MemoryRecord | undefined;
    const correction = this.#database.transaction(() => {
      this.#verifyIntegrityWithinTransaction();
      const row = this.#database.prepare(
        "SELECT record_id,scope,scope_id,owner_id,agent_id,source_id,source_kind,trust_label,confidence,created_at_ms,updated_at_ms,expires_at_ms,version,nonce,ciphertext,auth_tag FROM scoped_memory_records WHERE record_id=? AND owner_id=? AND agent_id=?",
      ).get(id, ownerId, agentId) as MemoryRow | undefined;
      if (row === undefined) throw new Error("Memory record was not found in the requested owner and agent scope");
      if (row.version !== expectedVersion) throw new MemoryVersionConflictError("Memory correction version is stale");
      const previous = metadataFromRow(row);
      if (correctedAtMs < previous.updatedAtMs) throw new RangeError("correctedAtMs must not move memory time backwards");
      if (previous.expiresAtMs !== null && correctedAtMs >= previous.expiresAtMs) {
        throw new Error("Expired memory cannot be corrected");
      }
      const confidence = input.confidence === undefined ? previous.confidence : requireConfidence(input.confidence);
      if (
        previous.sourceKind === "model-inference" &&
        confidence < this.#minimumModelInferenceConfidence
      ) {
        throw new TypeError("Corrected model-inferred memory is below the host admission confidence threshold");
      }
      const metadata: MemoryMetadata = Object.freeze({
        ...previous,
        confidence,
        updatedAtMs: correctedAtMs,
        version: previous.version + 1,
      });
      const payload: MemoryPayload = Object.freeze({ content, tags });
      const encrypted = encryptPayload(this.#encryptionKey, metadata, payload);
      const updated = this.#database.prepare(
        "UPDATE scoped_memory_records SET confidence=?,updated_at_ms=?,version=?,nonce=?,ciphertext=?,auth_tag=? WHERE record_id=? AND owner_id=? AND agent_id=? AND version=?",
      ).run(
        metadata.confidence, metadata.updatedAtMs, metadata.version,
        encrypted.nonce, encrypted.ciphertext, encrypted.authTag,
        id, ownerId, agentId, expectedVersion,
      );
      if (updated.changes !== 1) throw new MemoryVersionConflictError("Memory record changed during correction");
      this.#appendAudit({
        recordId: id, action: "corrected", occurredAtMs: correctedAtMs,
        version: metadata.version, scope: metadata.scope, scopeId: metadata.scopeId,
        ownerId, agentId, actorId: correctedBy,
      });
      result = toRecord(metadata, payload);
    });
    correction.immediate();
    return result as MemoryRecord;
  }

  delete(input: MemoryDeletion): boolean {
    this.#assertOpen();
    const id = requireString(input.recordId, "recordId", 128);
    const ownerId = requireString(input.ownerId, "ownerId");
    const agentId = requireString(input.agentId, "agentId");
    const expectedVersion = requireTimestamp(input.expectedVersion, "expectedVersion");
    if (expectedVersion < 1) throw new RangeError("expectedVersion must be positive");
    const deletedAtMs = requireTimestamp(input.deletedAtMs, "deletedAtMs");
    const deletedBy = requireString(input.deletedBy, "deletedBy");
    let deleted = false;
    const transaction = this.#database.transaction(() => {
      this.#verifyIntegrityWithinTransaction();
      const row = this.#database.prepare(
        "SELECT record_id,scope,scope_id,owner_id,agent_id,source_id,source_kind,trust_label,confidence,created_at_ms,updated_at_ms,expires_at_ms,version,nonce,ciphertext,auth_tag FROM scoped_memory_records WHERE record_id=? AND owner_id=? AND agent_id=?",
      ).get(id, ownerId, agentId) as MemoryRow | undefined;
      if (row === undefined) return;
      if (row.version !== expectedVersion) throw new MemoryVersionConflictError("Memory deletion version is stale");
      const metadata = metadataFromRow(row);
      if (deletedAtMs < metadata.updatedAtMs) throw new RangeError("deletedAtMs must not move memory time backwards");
      const removed = this.#database.prepare(
        "DELETE FROM scoped_memory_records WHERE record_id=? AND owner_id=? AND agent_id=? AND version=?",
      ).run(id, ownerId, agentId, expectedVersion);
      if (removed.changes !== 1) throw new MemoryVersionConflictError("Memory record changed during deletion");
      this.#appendAudit({
        recordId: id, action: "deleted", occurredAtMs: deletedAtMs,
        version: metadata.version, scope: metadata.scope, scopeId: metadata.scopeId,
        ownerId, agentId, actorId: deletedBy,
      });
      deleted = true;
    });
    transaction.immediate();
    return deleted;
  }

  purgeExpired(nowMs: number, maximumRecords = 100): number {
    this.#assertOpen();
    const now = requireTimestamp(nowMs, "nowMs");
    if (!Number.isSafeInteger(maximumRecords) || maximumRecords < 1 || maximumRecords > 1_000) {
      throw new RangeError("maximumRecords must be between 1 and 1000");
    }
    let removedCount = 0;
    const purge = this.#database.transaction(() => {
      this.#verifyIntegrityWithinTransaction();
      const rows = this.#database.prepare(
        "SELECT record_id,scope,scope_id,owner_id,agent_id,source_id,source_kind,trust_label,confidence,created_at_ms,updated_at_ms,expires_at_ms,version,nonce,ciphertext,auth_tag FROM scoped_memory_records WHERE expires_at_ms IS NOT NULL AND expires_at_ms <= ? ORDER BY expires_at_ms,record_id LIMIT ?",
      ).all(now, maximumRecords) as MemoryRow[];
      for (const row of rows) {
        const metadata = metadataFromRow(row);
        const removed = this.#database.prepare(
          "DELETE FROM scoped_memory_records WHERE record_id=? AND version=?",
        ).run(metadata.id, metadata.version);
        if (removed.changes !== 1) {
          throw new MemoryVersionConflictError("Expired memory changed during purge");
        }
        this.#appendAudit({
          recordId: metadata.id, action: "expired", occurredAtMs: now,
          version: metadata.version, scope: metadata.scope, scopeId: metadata.scopeId,
          ownerId: metadata.ownerId, agentId: metadata.agentId, actorId: "system.expiry",
        });
        removedCount += 1;
      }
    });
    purge.immediate();
    return removedCount;
  }

  search(options: MemorySearchOptions): readonly ScoredMemoryRecord[] {
    this.#assertOpen();
    const ownerId = requireString(options.ownerId, "ownerId");
    const agentId = requireString(options.agentId, "agentId");
    const query = requireString(options.query, "query", 2_048).normalize("NFKC");
    const queryTokens = [...new Set(wordTokens(query))];
    if (queryTokens.length === 0) return Object.freeze([]);
    const nowMs = requireTimestamp(options.nowMs, "nowMs");
    const limit = options.limit ?? DEFAULT_SEARCH_LIMIT;
    const maximumCandidates = options.maximumCandidates ?? DEFAULT_MAXIMUM_CANDIDATES;
    const minimumConfidence = requireConfidence(options.minimumConfidence ?? 0);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new RangeError("Memory search limit must be between 1 and 100");
    }
    if (!Number.isSafeInteger(maximumCandidates) || maximumCandidates < 1 || maximumCandidates > 10_000) {
      throw new RangeError("maximumCandidates must be between 1 and 10000");
    }
    if (!Array.isArray(options.scopes) || options.scopes.length === 0 || options.scopes.length > 16) {
      throw new TypeError("Memory search requires an explicit bounded scope allowlist");
    }
    const scopeFilters = options.scopes.map((filter) => Object.freeze({
      scope: validateScope(filter.scope),
      scopeId: requireString(filter.scopeId, "scopeId"),
    }));
    const uniqueScopeKeys = new Set(scopeFilters.map((filter) => JSON.stringify([filter.scope, filter.scopeId])));
    if (uniqueScopeKeys.size !== scopeFilters.length) throw new TypeError("Memory scope filters must be unique");
    for (const filter of scopeFilters) validateScopeIdentity(filter.scope, filter.scopeId, ownerId, agentId);

    let records: MemoryRecord[] = [];
    const read = this.#database.transaction(() => {
      this.#verifyIntegrityWithinTransaction();
      const scopeClause = scopeFilters.map(() => "(scope = ? AND scope_id = ?)").join(" OR ");
      const parameters: (string | number)[] = [ownerId, agentId, nowMs];
      for (const filter of scopeFilters) parameters.push(filter.scope, filter.scopeId);
      parameters.push(maximumCandidates);
      const rows = this.#database.prepare(
        "SELECT record_id,scope,scope_id,owner_id,agent_id,source_id,source_kind,trust_label,confidence,created_at_ms,updated_at_ms,expires_at_ms,version,nonce,ciphertext,auth_tag FROM scoped_memory_records WHERE owner_id=? AND agent_id=? AND (expires_at_ms IS NULL OR expires_at_ms > ?) AND (" + scopeClause + ") ORDER BY updated_at_ms DESC,record_id ASC LIMIT ?",
      ).all(...parameters) as MemoryRow[];
      records = rows
        .filter((row) => row.confidence >= minimumConfidence)
        .map((row) => this.#decrypt(row));
    });
    read.deferred();

    const frequencies = new Map<string, number>();
    for (const record of records) {
      const terms = new Set(wordTokens(record.content + " " + record.tags.join(" ")));
      for (const term of terms) frequencies.set(term, (frequencies.get(term) ?? 0) + 1);
    }
    const scored = records.map((record): ScoredMemoryRecord => Object.freeze({
      record,
      score: lexicalScore(queryTokens, record.content + " " + record.tags.join(" "), records.length, frequencies),
    })).filter((entry) => entry.score > 0);
    scored.sort((left, right) =>
      right.score - left.score ||
      right.record.updatedAtMs - left.record.updatedAtMs ||
      left.record.id.localeCompare(right.record.id),
    );
    return Object.freeze(scored.slice(0, limit));
  }

  auditEvents(): readonly Readonly<MemoryAuditEvent & { sequence: number }>[] {
    this.#assertOpen();
    let events: readonly Readonly<MemoryAuditEvent & { sequence: number }>[] = Object.freeze([]);
    const read = this.#database.transaction(() => {
      this.#verifyIntegrityWithinTransaction();
      const rows = this.#database.prepare(
        "SELECT sequence,event_json FROM scoped_memory_audit_events ORDER BY sequence",
      ).all() as Array<{ sequence: number; event_json: string }>;
      events = Object.freeze(rows.map((row) => Object.freeze({
        ...normalizeAuditEvent(JSON.parse(row.event_json) as MemoryAuditEvent),
        sequence: row.sequence,
      })));
    });
    read.deferred();
    return events;
  }

  close(): void {
    if (this.#closed) return;
    this.#database.close();
    this.#encryptionKey.fill(0);
    this.#auditKey.fill(0);
    this.#closed = true;
  }
}
