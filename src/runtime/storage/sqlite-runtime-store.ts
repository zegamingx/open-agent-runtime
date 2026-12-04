import {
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
import {
  createJsonSnapshot,
  type ApprovalStore,
  type AuthorizationRequest,
} from "../../core/security/policy.ts";
import type { ToolAuditSink, ToolExecutionAuditEvent } from "../tools/tool-executor.ts";

export interface AuditCheckpoint {
  readonly sequence: number;
  readonly eventHash: string;
}

/**
 * Host-owned monotonic checkpoint service. Implementations must authenticate their
 * storage, provide linearizable/read-after-write reads, and provide atomic
 * compare-and-advance semantics across processes.
 */
export interface ExternalAuditCheckpointStore {
  read(checkpointId: string): Promise<AuditCheckpoint | null>;
  advance(
    checkpointId: string,
    expected: AuditCheckpoint | null,
    next: AuditCheckpoint,
  ): Promise<boolean>;
}

export interface SqliteRuntimeStoreOptions {
  readonly databasePath: string;
  /** Stable 256-bit key from an OS keystore or external secret manager. Never store it beside the DB. */
  readonly approvalKey: Uint8Array;
  /** Separate stable 256-bit key used to authenticate the append-only audit chain. */
  readonly auditKey: Uint8Array;
  readonly busyTimeoutMs?: number;
  readonly maxApprovalParameterBytes?: number;
  /** Stable host-owned identity for the external rollback checkpoint. */
  readonly auditCheckpointId?: string;
  /** Must live outside this SQLite database and outside its backup/restore domain. */
  readonly auditCheckpointStore?: ExternalAuditCheckpointStore;
}

interface ApprovalRow {
  readonly user_id: string;
  readonly agent_id: string;
  readonly tool_id: string;
  readonly action: string;
  readonly capability: string;
  readonly parameter_hmac: string;
  readonly expires_at_ms: number;
  readonly consumed_at_ms: number | null;
}

interface AuditHeadRow {
  readonly sequence: number;
  readonly event_hash: string;
  readonly head_mac: string;
}

interface AuditRow {
  readonly sequence: number;
  readonly event_id: string;
  readonly event_json: string;
  readonly previous_hash: string;
  readonly event_hash: string;
}

export interface PersistentToolAuditEvent extends ToolExecutionAuditEvent {
  readonly eventId: string;
  readonly sequence: number;
}

export class AuditIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuditIntegrityError";
  }
}

const SCHEMA_VERSION = 2;
const ZERO_HASH = "0".repeat(64);
const MIN_KEY_BYTES = 32;
const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_APPROVAL_PARAMETER_BYTES = 64 * 1024;

const CREATE_SCHEMA_SQL = [
  "CREATE TABLE IF NOT EXISTS runtime_approvals (",
  "  token_hash TEXT PRIMARY KEY,",
  "  user_id TEXT NOT NULL,",
  "  agent_id TEXT NOT NULL,",
  "  tool_id TEXT NOT NULL,",
  "  action TEXT NOT NULL,",
  "  capability TEXT NOT NULL,",
  "  parameter_hmac TEXT NOT NULL CHECK(length(parameter_hmac) = 64),",
  "  issued_at_ms INTEGER NOT NULL,",
  "  expires_at_ms INTEGER NOT NULL,",
  "  consumed_at_ms INTEGER,",
  "  CHECK(expires_at_ms > issued_at_ms),",
  "  CHECK(consumed_at_ms IS NULL OR consumed_at_ms >= issued_at_ms)",
  ") STRICT, WITHOUT ROWID;",
  "CREATE INDEX IF NOT EXISTS runtime_approvals_expiry_idx ON runtime_approvals(expires_at_ms);",
  "CREATE TABLE IF NOT EXISTS runtime_audit_events (",
  "  sequence INTEGER PRIMARY KEY,",
  "  event_id TEXT NOT NULL UNIQUE,",
  "  event_json TEXT NOT NULL,",
  "  previous_hash TEXT NOT NULL CHECK(length(previous_hash) = 64),",
  "  event_hash TEXT NOT NULL UNIQUE CHECK(length(event_hash) = 64)",
  ") STRICT;",
  "CREATE UNIQUE INDEX IF NOT EXISTS runtime_audit_authorization_request_unique_idx",
  "ON runtime_audit_events(json_extract(event_json, '$.requestId'))",
  "WHERE json_extract(event_json, '$.status') = 'authorized';",
  "CREATE TABLE IF NOT EXISTS runtime_audit_head (",
  "  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),",
  "  sequence INTEGER NOT NULL CHECK(sequence >= 0),",
  "  event_hash TEXT NOT NULL CHECK(length(event_hash) = 64),",
  "  head_mac TEXT NOT NULL CHECK(length(head_mac) = 64)",
  ") STRICT;",
  "CREATE TRIGGER IF NOT EXISTS runtime_audit_no_update",
  "BEFORE UPDATE ON runtime_audit_events",
  "BEGIN SELECT RAISE(ABORT, 'runtime audit events are append-only'); END;",
  "CREATE TRIGGER IF NOT EXISTS runtime_audit_no_delete",
  "BEFORE DELETE ON runtime_audit_events",
  "BEGIN SELECT RAISE(ABORT, 'runtime audit events are append-only'); END;",
].join("\n");

function requireNonEmpty(value: string, label: string): void {
  if (typeof value !== "string" || value.trim().length === 0 || value.includes("\u0000")) {
    throw new TypeError(label + " must be a non-empty string without NUL");
  }
}

function requireTimestamp(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(label + " must be a non-negative safe-integer timestamp");
  }
}

function hmacHex(key: Buffer, message: string): string {
  return createHmac("sha256", key).update(message, "utf8").digest("hex");
}

function tokenHash(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function equalHex(left: string, right: string): boolean {
  if (!/^[a-f0-9]{64}$/.test(left) || !/^[a-f0-9]{64}$/.test(right)) {
    return false;
  }
  return timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}

function approvalBindingMatches(row: ApprovalRow, request: AuthorizationRequest): boolean {
  return (
    row.user_id === request.userId &&
    row.agent_id === request.agentId &&
    row.tool_id === request.toolId &&
    row.action === request.action &&
    row.capability === request.capability
  );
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

function canonicalAuditEvent(event: ToolAuditEventShape): string {
  return JSON.stringify({
    eventType: "tool.execution",
    timestampMs: event.timestampMs,
    requestId: event.requestId,
    userId: event.userId,
    agentId: event.agentId,
    toolId: event.toolId,
    action: event.action,
    status: event.status,
    code: event.code,
  });
}

interface ToolAuditEventShape {
  readonly timestampMs: number;
  readonly requestId: string;
  readonly userId: string;
  readonly agentId: string;
  readonly toolId: string;
  readonly action: string;
  readonly status: ToolExecutionAuditEvent["status"];
  readonly code: string;
}

/**
 * Durable approvals and append-only audit storage.
 *
 * Approval IDs are 256-bit random bearer tokens; only their SHA-256 hashes are
 * stored. Parameter bindings use HMAC-SHA-256 and a key held outside the DB.
 * Approval consumption uses BEGIN IMMEDIATE plus a conditional UPDATE, so
 * separate connections/processes cannot consume one approval twice.
 *
 * Audit entries are metadata-only and HMAC chained. The audit key is external.
 * A local-only chain detects modification/reordering but cannot prove that an
 * attacker has not restored an older valid backup without an external checkpoint.
 */
export class SqliteRuntimeStore implements ApprovalStore, ToolAuditSink {
  readonly #database: InstanceType<typeof Database>;
  readonly #approvalKey: Buffer;
  readonly #auditKey: Buffer;
  readonly #maxApprovalParameterBytes: number;
  readonly #auditCheckpointId: string | undefined;
  readonly #auditCheckpointStore: ExternalAuditCheckpointStore | undefined;
  #closed = false;

  constructor(options: SqliteRuntimeStoreOptions) {
    if (!isAbsolute(options.databasePath)) {
      throw new TypeError("databasePath must be absolute");
    }
    if (options.approvalKey.byteLength < MIN_KEY_BYTES) {
      throw new RangeError("approvalKey must contain at least 32 bytes");
    }
    if (options.auditKey.byteLength < MIN_KEY_BYTES) {
      throw new RangeError("auditKey must contain at least 32 bytes");
    }

    const approvalKey = Buffer.from(options.approvalKey);
    const auditKey = Buffer.from(options.auditKey);
    if (
      approvalKey.length === auditKey.length &&
      timingSafeEqual(approvalKey, auditKey)
    ) {
      approvalKey.fill(0);
      auditKey.fill(0);
      throw new TypeError("approvalKey and auditKey must be distinct");
    }

    if (
      (options.auditCheckpointId === undefined) !==
      (options.auditCheckpointStore === undefined)
    ) {
      approvalKey.fill(0);
      auditKey.fill(0);
      throw new TypeError("auditCheckpointId and auditCheckpointStore must be configured together");
    }
    const auditCheckpointId = options.auditCheckpointId;
    if (
      auditCheckpointId !== undefined &&
      (
        auditCheckpointId.trim().length === 0 ||
        auditCheckpointId.length > 256 ||
        auditCheckpointId.includes("\u0000")
      )
    ) {
      approvalKey.fill(0);
      auditKey.fill(0);
      throw new TypeError("auditCheckpointId must be a non-empty identifier of at most 256 characters");
    }
    if (
      options.auditCheckpointStore !== undefined &&
      (
        typeof options.auditCheckpointStore.read !== "function" ||
        typeof options.auditCheckpointStore.advance !== "function"
      )
    ) {
      approvalKey.fill(0);
      auditKey.fill(0);
      throw new TypeError("auditCheckpointStore must implement read and atomic advance");
    }

    const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
    if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 1) {
      approvalKey.fill(0);
      auditKey.fill(0);
      throw new RangeError("busyTimeoutMs must be a positive safe integer");
    }
    this.#maxApprovalParameterBytes =
      options.maxApprovalParameterBytes ?? DEFAULT_MAX_APPROVAL_PARAMETER_BYTES;
    this.#auditCheckpointId = auditCheckpointId;
    this.#auditCheckpointStore = options.auditCheckpointStore;
    if (
      !Number.isSafeInteger(this.#maxApprovalParameterBytes) ||
      this.#maxApprovalParameterBytes < 1
    ) {
      approvalKey.fill(0);
      auditKey.fill(0);
      throw new RangeError("maxApprovalParameterBytes must be a positive safe integer");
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

    this.#approvalKey = approvalKey;
    this.#auditKey = auditKey;
    let database: InstanceType<typeof Database>;
    try {
      database = new Database(options.databasePath, { timeout: busyTimeoutMs });
    } catch (error) {
      this.#approvalKey.fill(0);
      this.#auditKey.fill(0);
      throw error;
    }
    this.#database = database;
    try {
      if (!existedBeforeOpen && process.platform !== "win32") {
        chmodSync(options.databasePath, 0o600);
      }
      this.#configureDatabase();
      this.#initializeSchema();
      this.verifyAuditIntegrity();
    } catch (error) {
      if (database.open) database.close();
      this.#approvalKey.fill(0);
      this.#auditKey.fill(0);
      this.#closed = true;
      throw error;
    }
  }

  async issue(
    request: AuthorizationRequest,
    expiresAtMs: number,
    nowMs: number = Date.now(),
  ): Promise<string> {
    this.#assertOpen();
    this.#validateRequestIdentity(request);
    requireTimestamp(nowMs, "nowMs");
    requireTimestamp(expiresAtMs, "expiresAtMs");
    if (expiresAtMs <= nowMs) {
      throw new RangeError("Approval expiry must be later than nowMs");
    }

    const snapshot = createJsonSnapshot(
      request.parameters,
      this.#maxApprovalParameterBytes,
    );
    const parameterHmac = hmacHex(
      this.#approvalKey,
      "oar-approval-parameters-v1\n" + snapshot.canonical,
    );
    const approvalId = "apr_" + randomBytes(32).toString("base64url");
    const hashedToken = tokenHash(approvalId);
    const transaction = this.#database.transaction(() => {
      this.#database.prepare(
        "INSERT INTO runtime_approvals (" +
          "token_hash, user_id, agent_id, tool_id, action, capability, " +
          "parameter_hmac, issued_at_ms, expires_at_ms, consumed_at_ms" +
          ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)",
      ).run(
        hashedToken,
        request.userId,
        request.agentId,
        request.toolId,
        request.action,
        request.capability,
        parameterHmac,
        nowMs,
        expiresAtMs,
      );
    });
    transaction.immediate();
    return approvalId;
  }

  async consume(
    approvalId: string,
    request: AuthorizationRequest,
    nowMs: number,
  ): Promise<{ readonly ok: boolean; readonly code: string }> {
    this.#assertOpen();
    if (typeof approvalId !== "string" || !approvalId.startsWith("apr_")) {
      return { ok: false, code: "APPROVAL_NOT_FOUND" };
    }

    try {
      this.#validateRequestIdentity(request);
      requireTimestamp(nowMs, "nowMs");
    } catch {
      return { ok: false, code: "INVALID_PARAMETERS" };
    }

    let parameterHmac: string;
    try {
      const snapshot = createJsonSnapshot(
        request.parameters,
        this.#maxApprovalParameterBytes,
      );
      parameterHmac = hmacHex(
        this.#approvalKey,
        "oar-approval-parameters-v1\n" + snapshot.canonical,
      );
    } catch {
      return { ok: false, code: "INVALID_PARAMETERS" };
    }

    const hashedToken = tokenHash(approvalId);
    const transaction = this.#database.transaction((): {
      readonly ok: boolean;
      readonly code: string;
    } => {
      const row = this.#database.prepare(
        "SELECT user_id, agent_id, tool_id, action, capability, " +
          "parameter_hmac, expires_at_ms, consumed_at_ms " +
          "FROM runtime_approvals WHERE token_hash = ?",
      ).get(hashedToken) as ApprovalRow | undefined;

      if (row === undefined) return { ok: false, code: "APPROVAL_NOT_FOUND" };
      if (row.consumed_at_ms !== null) {
        return { ok: false, code: "APPROVAL_ALREADY_USED" };
      }
      if (row.expires_at_ms <= nowMs) {
        return { ok: false, code: "APPROVAL_EXPIRED" };
      }
      if (!approvalBindingMatches(row, request)) {
        return { ok: false, code: "APPROVAL_BINDING_MISMATCH" };
      }
      if (!equalHex(row.parameter_hmac, parameterHmac)) {
        return { ok: false, code: "APPROVAL_PARAMETERS_MISMATCH" };
      }

      const update = this.#database.prepare(
        "UPDATE runtime_approvals SET consumed_at_ms = ? " +
          "WHERE token_hash = ? AND consumed_at_ms IS NULL AND expires_at_ms > ?",
      ).run(nowMs, hashedToken, nowMs);
      if (update.changes !== 1) {
        return { ok: false, code: "APPROVAL_ALREADY_USED" };
      }
      return { ok: true, code: "APPROVAL_CONSUMED" };
    });
    return transaction.immediate();
  }

  async append(event: ToolExecutionAuditEvent): Promise<void> {
    this.#assertOpen();
    await this.#synchronizeExternalAuditCheckpoint();
    requireTimestamp(event.timestampMs, "timestampMs");
    this.#validateAuditText(event.requestId, "requestId");
    this.#validateAuditText(event.userId, "userId");
    this.#validateAuditText(event.agentId, "agentId");
    this.#validateAuditText(event.toolId, "toolId");
    this.#validateAuditText(event.action, "action");
    this.#validateAuditText(event.status, "status");
    this.#validateAuditText(event.code, "code");

    // Whitelist fields: callers cannot smuggle arguments, prompts, or outputs into audit storage.
    const normalized: ToolAuditEventShape = Object.freeze({
      timestampMs: event.timestampMs,
      requestId: event.requestId,
      userId: event.userId,
      agentId: event.agentId,
      toolId: event.toolId,
      action: event.action,
      status: event.status,
      code: event.code,
    });
    const eventJson = canonicalAuditEvent(normalized);
    const eventId = randomUUID();

    const transaction = this.#database.transaction(() => {
      // The partial unique index on requestId is the concurrency-safe
      // idempotency fence for write-ahead authorization events.
      const head = this.#database.prepare(
        "SELECT sequence, event_hash, head_mac FROM runtime_audit_head WHERE singleton = 1",
      ).get() as AuditHeadRow | undefined;
      if (head === undefined || !this.#verifyHead(head)) {
        throw new AuditIntegrityError("Audit head authentication failed");
      }

      const nextSequence = head.sequence + 1;
      const eventHash = hmacHex(
        this.#auditKey,
        "oar-audit-event-v1\n" +
          String(nextSequence) +
          "\n" +
          head.event_hash +
          "\n" +
          eventId +
          "\n" +
          eventJson,
      );
      const headMac = this.#headMac(nextSequence, eventHash);
      this.#database.prepare(
        "INSERT INTO runtime_audit_events " +
          "(sequence, event_id, event_json, previous_hash, event_hash) " +
          "VALUES (?, ?, ?, ?, ?)",
      ).run(nextSequence, eventId, eventJson, head.event_hash, eventHash);
      this.#database.prepare(
        "UPDATE runtime_audit_head SET sequence = ?, event_hash = ?, head_mac = ? WHERE singleton = 1",
      ).run(nextSequence, eventHash, headMac);
    });
    transaction.immediate();
    await this.#synchronizeExternalAuditCheckpoint();
  }

  async readAuditEventsWithExternalCheckpoint(): Promise<readonly PersistentToolAuditEvent[]> {
    this.#assertOpen();
    await this.verifyExternalAuditCheckpoint();
    return this.readAuditEvents();
  }

  readAuditEvents(): readonly PersistentToolAuditEvent[] {
    this.#assertOpen();
    this.verifyAuditIntegrity();
    const rows = this.#database.prepare(
      "SELECT sequence, event_id, event_json FROM runtime_audit_events ORDER BY sequence ASC",
    ).all() as Array<{
      readonly sequence: number;
      readonly event_id: string;
      readonly event_json: string;
    }>;

    return Object.freeze(rows.map((row) => {
      const parsed = JSON.parse(row.event_json) as ToolAuditEventShape;
      return Object.freeze({
        eventId: row.event_id,
        sequence: row.sequence,
        eventType: "tool.execution" as const,
        timestampMs: parsed.timestampMs,
        requestId: parsed.requestId,
        userId: parsed.userId,
        agentId: parsed.agentId,
        toolId: parsed.toolId,
        action: parsed.action,
        status: parsed.status,
        code: parsed.code,
      });
    }));
  }

  /**
   * Verifies the local HMAC chain against a host-owned monotonic checkpoint.
   * If the database is ahead of the external head (for example, a crash after
   * SQLite commit but before checkpoint advancement), it safely advances the
   * external head. A database older than the external head is rejected as rollback.
   */
  /**
   * Returns the authenticated local head for explicit first-time enrollment
   * of an existing database into a host-owned checkpoint service.
   * Only call this after the host has independently established that this is
   * the authoritative database, not a restored backup.
   */
  readLocalAuditCheckpoint(): AuditCheckpoint {
    this.#assertOpen();
    this.verifyAuditIntegrity();
    const head = this.#database.prepare(
      "SELECT sequence,event_hash,head_mac FROM runtime_audit_head WHERE singleton=1",
    ).get() as AuditHeadRow | undefined;
    if (head === undefined || !this.#verifyHead(head)) {
      throw new AuditIntegrityError("Local audit head authentication failed");
    }
    return Object.freeze({ sequence: head.sequence, eventHash: head.event_hash });
  }

  async verifyExternalAuditCheckpoint(): Promise<void> {
    this.#assertOpen();
    this.verifyAuditIntegrity();
    await this.#synchronizeExternalAuditCheckpoint();
  }

  verifyAuditIntegrity(): void {
    this.#assertOpen();
    const head = this.#database.prepare(
      "SELECT sequence, event_hash, head_mac FROM runtime_audit_head WHERE singleton = 1",
    ).get() as AuditHeadRow | undefined;
    if (head === undefined || !this.#verifyHead(head)) {
      throw new AuditIntegrityError("Audit head is missing or its HMAC is invalid");
    }

    const rows = this.#database.prepare(
      "SELECT sequence, event_id, event_json, previous_hash, event_hash " +
        "FROM runtime_audit_events ORDER BY sequence ASC",
    ).all() as AuditRow[];

    let expectedSequence = 1;
    let previousHash = ZERO_HASH;
    for (const row of rows) {
      if (row.sequence !== expectedSequence || row.previous_hash !== previousHash) {
        throw new AuditIntegrityError("Audit sequence or previous hash is invalid");
      }
      const expectedHash = hmacHex(
        this.#auditKey,
        "oar-audit-event-v1\n" +
          String(row.sequence) +
          "\n" +
          previousHash +
          "\n" +
          row.event_id +
          "\n" +
          row.event_json,
      );
      if (!equalHex(row.event_hash, expectedHash)) {
        throw new AuditIntegrityError(
          "Audit event HMAC is invalid at sequence " + String(row.sequence),
        );
      }
      previousHash = row.event_hash;
      expectedSequence += 1;
    }

    if (head.sequence !== rows.length || head.event_hash !== previousHash) {
      throw new AuditIntegrityError("Audit head does not match the append-only event chain");
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#database.close();
    this.#approvalKey.fill(0);
    this.#auditKey.fill(0);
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
      throw new Error("Database schema is newer than this runtime supports");
    }
    if (version === SCHEMA_VERSION) return;

    const transaction = this.#database.transaction(() => {
      this.#database.exec(CREATE_SCHEMA_SQL);
      const existingHead = this.#database.prepare(
        "SELECT sequence, event_hash, head_mac FROM runtime_audit_head WHERE singleton = 1",
      ).get() as AuditHeadRow | undefined;

      if (existingHead === undefined) {
        const eventCountRow = this.#database.prepare(
          "SELECT COUNT(*) AS count FROM runtime_audit_events",
        ).get() as { readonly count: number };
        if (eventCountRow.count !== 0) {
          throw new AuditIntegrityError("Audit events exist without an authenticated audit head");
        }
        this.#database.prepare(
          "INSERT INTO runtime_audit_head (singleton, sequence, event_hash, head_mac) VALUES (1, 0, ?, ?)",
        ).run(ZERO_HASH, this.#headMac(0, ZERO_HASH));
      } else if (!this.#verifyHead(existingHead)) {
        throw new AuditIntegrityError("Existing audit head does not match the configured audit key");
      }
      this.#database.pragma("user_version = " + String(SCHEMA_VERSION));
    });
    transaction.exclusive();
  }

  async #synchronizeExternalAuditCheckpoint(): Promise<void> {
    const checkpointStore = this.#auditCheckpointStore;
    const checkpointId = this.#auditCheckpointId;
    if (checkpointStore === undefined || checkpointId === undefined) return;

    for (let attempt = 0; attempt < 8; attempt += 1) {
      // Read the external head first. Every accepted external advance follows a committed
      // SQLite write, so the subsequent local read observes at least that database head.
      const externalSource = await checkpointStore.read(checkpointId);
      const head = this.#database.prepare(
        "SELECT sequence,event_hash,head_mac FROM runtime_audit_head WHERE singleton=1",
      ).get() as AuditHeadRow | undefined;
      if (head === undefined || !this.#verifyHead(head)) {
        throw new AuditIntegrityError("Local audit head authentication failed during external checkpoint verification");
      }
      if (!Number.isSafeInteger(head.sequence) || head.sequence < 0) {
        throw new AuditIntegrityError("Local audit sequence is invalid");
      }
      let external: AuditCheckpoint | null = null;
      if (externalSource !== null) {
        if (
          typeof externalSource !== "object" ||
          !Number.isSafeInteger(externalSource.sequence) ||
          externalSource.sequence < 0 ||
          typeof externalSource.eventHash !== "string" ||
          !/^[a-f0-9]{64}$/u.test(externalSource.eventHash)
        ) {
          throw new AuditIntegrityError("External audit checkpoint is malformed");
        }
        external = Object.freeze({
          sequence: externalSource.sequence,
          eventHash: externalSource.eventHash,
        });
      }

      if (external === null && head.sequence !== 0) {
        throw new AuditIntegrityError(
          "External audit checkpoint is missing for a non-empty history; explicit trusted enrollment is required",
        );
      }

      if (external !== null) {
        if (external.sequence > head.sequence) {
          throw new AuditIntegrityError(
            "Runtime audit database is older than the external checkpoint; rollback or stale restore detected",
          );
        }
        if (external.sequence === head.sequence) {
          if (external.eventHash !== head.event_hash) {
            throw new AuditIntegrityError("Runtime audit head diverges from the external checkpoint");
          }
          return;
        }
        const ancestor = external.sequence === 0
          ? ZERO_HASH
          : (
            this.#database.prepare(
              "SELECT event_hash FROM runtime_audit_events WHERE sequence=?",
            ).get(external.sequence) as { readonly event_hash: string } | undefined
          )?.event_hash;
        if (ancestor !== external.eventHash) {
          throw new AuditIntegrityError("External audit checkpoint is not an ancestor of the local event chain");
        }
      }

      const next: AuditCheckpoint = Object.freeze({
        sequence: head.sequence,
        eventHash: head.event_hash,
      });
      if (await checkpointStore.advance(checkpointId, external, next)) return;
    }

    throw new AuditIntegrityError(
      "External audit checkpoint changed concurrently too many times; refusing to continue",
    );
  }

  #headMac(sequence: number, eventHash: string): string {
    return hmacHex(
      this.#auditKey,
      "oar-audit-head-v1\n" + String(sequence) + "\n" + eventHash,
    );
  }

  #verifyHead(head: AuditHeadRow): boolean {
    return equalHex(head.head_mac, this.#headMac(head.sequence, head.event_hash));
  }

  #validateRequestIdentity(request: AuthorizationRequest): void {
    requireNonEmpty(request.requestId, "requestId");
    requireNonEmpty(request.userId, "userId");
    requireNonEmpty(request.agentId, "agentId");
    requireNonEmpty(request.toolId, "toolId");
    requireNonEmpty(request.action, "action");
    requireNonEmpty(request.capability, "capability");
  }

  #validateAuditText(value: string, label: string): void {
    requireNonEmpty(value, label);
    if (value.length > 1024) {
      throw new RangeError(label + " exceeds the 1024-character audit limit");
    }
  }

  #assertOpen(): void {
    if (this.#closed || !this.#database.open) {
      throw new Error("SQLite runtime store is closed");
    }
  }
}
