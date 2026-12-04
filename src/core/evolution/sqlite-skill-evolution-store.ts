import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import Database from "better-sqlite3";
import {
  normalizeSkillCandidate,
  verifySkillEvaluationReport,
} from "../evaluation/skill-evaluator.ts";
import type { SkillCandidate, SkillEvaluationReport } from "../evaluation/skill-evaluator.ts";
import type {
  SkillEvolutionAudit,
  SkillEvolutionAuditEvent,
  SkillEvolutionRepository,
} from "./skill-evolution.ts";

export interface SqliteSkillEvolutionStoreOptions {
  readonly databasePath: string;
  /** External 256-bit AES key. Never store it beside the database. */
  readonly encryptionKey: Uint8Array;
  /** External HMAC key, distinct from the encryption key and all other OAR keys. */
  readonly auditKey: Uint8Array;
  readonly busyTimeoutMs?: number;
}

export class SkillEvolutionStoreIntegrityError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SkillEvolutionStoreIntegrityError";
  }
}

interface EncryptedRow {
  readonly nonce: Buffer;
  readonly ciphertext: Buffer;
  readonly auth_tag: Buffer;
  readonly candidate_digest?: string;
  readonly report_digest?: string;
  readonly candidate_id?: string;
}

interface AuditHeadRow {
  readonly sequence: number;
  readonly event_hash: string;
  readonly head_mac: string;
}

interface AuditRow {
  readonly sequence: number;
  readonly event_json: string;
  readonly previous_hash: string;
  readonly event_hash: string;
}

const SCHEMA_VERSION = 1;
const ZERO_HASH = "0".repeat(64);
const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
const MAX_BUSY_TIMEOUT_MS = 2_147_483_647;
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

const CREATE_SCHEMA_SQL = [
  "CREATE TABLE IF NOT EXISTS skill_candidates (",
  "  candidate_id TEXT PRIMARY KEY,",
  "  candidate_digest TEXT NOT NULL CHECK(length(candidate_digest) = 64),",
  "  created_at_ms INTEGER NOT NULL CHECK(created_at_ms >= 0),",
  "  nonce BLOB NOT NULL CHECK(length(nonce) = 12),",
  "  ciphertext BLOB NOT NULL,",
  "  auth_tag BLOB NOT NULL CHECK(length(auth_tag) = 16)",
  ") STRICT;",
  "CREATE TABLE IF NOT EXISTS skill_evaluations (",
  "  run_id TEXT PRIMARY KEY,",
  "  candidate_id TEXT NOT NULL,",
  "  candidate_digest TEXT NOT NULL CHECK(length(candidate_digest) = 64),",
  "  report_digest TEXT NOT NULL CHECK(length(report_digest) = 64),",
  "  passed INTEGER NOT NULL CHECK(passed IN (0, 1)),",
  "  nonce BLOB NOT NULL CHECK(length(nonce) = 12),",
  "  ciphertext BLOB NOT NULL,",
  "  auth_tag BLOB NOT NULL CHECK(length(auth_tag) = 16)",
  ") STRICT;",
  "CREATE TABLE IF NOT EXISTS skill_promotion_claims (",
  "  candidate_id TEXT NOT NULL,",
  "  run_id TEXT NOT NULL,",
  "  approval_id TEXT NOT NULL UNIQUE,",
  "  stable_revision TEXT,",
  "  PRIMARY KEY(candidate_id, run_id)",
  ") STRICT;",
  "CREATE TABLE IF NOT EXISTS skill_evolution_audit_events (",
  "  sequence INTEGER PRIMARY KEY CHECK(sequence > 0),",
  "  event_json TEXT NOT NULL,",
  "  previous_hash TEXT NOT NULL CHECK(length(previous_hash) = 64),",
  "  event_hash TEXT NOT NULL UNIQUE CHECK(length(event_hash) = 64)",
  ") STRICT;",
  "CREATE TABLE IF NOT EXISTS skill_evolution_audit_head (",
  "  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),",
  "  sequence INTEGER NOT NULL CHECK(sequence >= 0),",
  "  event_hash TEXT NOT NULL CHECK(length(event_hash) = 64),",
  "  head_mac TEXT NOT NULL CHECK(length(head_mac) = 64)",
  ") STRICT;",
  "CREATE INDEX IF NOT EXISTS skill_evaluations_candidate_idx ON skill_evaluations(candidate_id);",
  "CREATE TRIGGER IF NOT EXISTS skill_candidates_no_update BEFORE UPDATE ON skill_candidates",
  "BEGIN SELECT RAISE(ABORT, 'skill candidates are immutable'); END;",
  "CREATE TRIGGER IF NOT EXISTS skill_candidates_no_delete BEFORE DELETE ON skill_candidates",
  "BEGIN SELECT RAISE(ABORT, 'skill candidates are immutable'); END;",
  "CREATE TRIGGER IF NOT EXISTS skill_evaluations_no_update BEFORE UPDATE ON skill_evaluations",
  "BEGIN SELECT RAISE(ABORT, 'skill evaluations are immutable'); END;",
  "CREATE TRIGGER IF NOT EXISTS skill_evaluations_no_delete BEFORE DELETE ON skill_evaluations",
  "BEGIN SELECT RAISE(ABORT, 'skill evaluations are immutable'); END;",
  "CREATE TRIGGER IF NOT EXISTS skill_evolution_audit_no_update BEFORE UPDATE ON skill_evolution_audit_events",
  "BEGIN SELECT RAISE(ABORT, 'skill evolution audit is append-only'); END;",
  "CREATE TRIGGER IF NOT EXISTS skill_evolution_audit_no_delete BEFORE DELETE ON skill_evolution_audit_events",
  "BEGIN SELECT RAISE(ABORT, 'skill evolution audit is append-only'); END;",
].join("\n");

function requireText(value: unknown, label: string, maximum = 256): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > maximum ||
    value.includes("\u0000")
  ) {
    throw new TypeError(label + " must be non-empty text within its size limit");
  }
  return value;
}

function requireTimestamp(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(label + " must be a non-negative safe integer");
  }
  return value;
}

function hmacHex(key: Buffer, value: string): string {
  return createHmac("sha256", key).update(value, "utf8").digest("hex");
}

function equalHex(left: string, right: string): boolean {
  if (!/^[a-f0-9]{64}$/u.test(left) || !/^[a-f0-9]{64}$/u.test(right)) return false;
  return timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}

function verifyPrivatePermissions(path: string, isDirectory: boolean): void {
  if (process.platform === "win32") return;
  const metadata = lstatSync(path);
  if (metadata.isSymbolicLink()) throw new TypeError("Skill evolution database paths must not be symbolic links");
  if (isDirectory ? !metadata.isDirectory() : !metadata.isFile()) {
    throw new TypeError(isDirectory ? "Database parent must be a directory" : "Database must be a regular file");
  }
  const getEffectiveUid = process.geteuid;
  if (typeof getEffectiveUid !== "function" || metadata.uid !== getEffectiveUid()) {
    throw new Error("Skill evolution database paths must be owned by the effective runtime user");
  }
  if ((metadata.mode & 0o077) !== 0) {
    throw new Error("Skill evolution database paths must not grant group or other permissions");
  }
}

function normalizeAuditEvent(source: SkillEvolutionAuditEvent): SkillEvolutionAuditEvent {
  if (source === null || typeof source !== "object" || Array.isArray(source)) {
    throw new TypeError("Skill evolution audit event must be an object");
  }
  const prototype = Object.getPrototypeOf(source);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError("Skill evolution audit event must be a plain object");
  }
  const keys = Reflect.ownKeys(source);
  if (keys.some((key) => typeof key !== "string")) {
    throw new TypeError("Skill evolution audit event must not contain symbol keys");
  }
  const values: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of keys as string[]) {
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    if (descriptor === undefined || descriptor.enumerable !== true || !("value" in descriptor)) {
      throw new TypeError("Skill evolution audit event must use enumerable data properties");
    }
    values[key] = descriptor.value;
  }
  const type = values["type"];
  const expectedByType: Readonly<Record<string, readonly string[]>> = {
    "candidate.generated": ["candidateDigest", "candidateId", "occurredAtMs", "type"],
    "candidate.evaluated": ["candidateDigest", "candidateId", "occurredAtMs", "reportDigest", "runId", "type"],
    "promotion.approved": ["approvalId", "candidateDigest", "candidateId", "occurredAtMs", "runId", "type"],
    "promotion.completed": ["approvalId", "candidateDigest", "candidateId", "occurredAtMs", "runId", "stableRevision", "type"],
  };
  if (typeof type !== "string" || expectedByType[type] === undefined) {
    throw new TypeError("Skill evolution audit event type is unsupported");
  }
  const expected = expectedByType[type];
  const actual = (keys as string[]).sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new TypeError("Skill evolution audit event contains unsupported metadata");
  }
  const candidateId = requireText(values["candidateId"], "candidateId", 128);
  const candidateDigest = requireText(values["candidateDigest"], "candidateDigest", 64);
  if (!/^[a-f0-9]{64}$/u.test(candidateDigest)) throw new TypeError("candidateDigest must be SHA-256 hex");
  const occurredAtMs = requireTimestamp(values["occurredAtMs"], "occurredAtMs");
  if (type === "candidate.generated") {
    return Object.freeze({ type, candidateId, candidateDigest, occurredAtMs });
  }
  const runId = requireText(values["runId"], "runId", 128);
  if (type === "candidate.evaluated") {
    const reportDigest = requireText(values["reportDigest"], "reportDigest", 64);
    if (!/^[a-f0-9]{64}$/u.test(reportDigest)) throw new TypeError("reportDigest must be SHA-256 hex");
    return Object.freeze({ type, candidateId, candidateDigest, runId, reportDigest, occurredAtMs });
  }
  const approvalId = requireText(values["approvalId"], "approvalId", 128);
  if (type === "promotion.approved") {
    return Object.freeze({ type, candidateId, candidateDigest, runId, approvalId, occurredAtMs });
  }
  const stableRevision = requireText(values["stableRevision"], "stableRevision", 256);
  return Object.freeze({
    type: "promotion.completed",
    candidateId,
    candidateDigest,
    runId,
    approvalId,
    stableRevision,
    occurredAtMs,
  });
}

function encrypt(
  key: Buffer,
  aad: string,
  plaintext: string,
): { readonly nonce: Buffer; readonly ciphertext: Buffer; readonly authTag: Buffer } {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Object.freeze({ nonce, ciphertext, authTag: cipher.getAuthTag() });
}

function decrypt(key: Buffer, aad: string, row: EncryptedRow): string {
  if (
    !Buffer.isBuffer(row.nonce) ||
    row.nonce.byteLength !== NONCE_BYTES ||
    !Buffer.isBuffer(row.ciphertext) ||
    !Buffer.isBuffer(row.auth_tag) ||
    row.auth_tag.byteLength !== TAG_BYTES
  ) {
    throw new SkillEvolutionStoreIntegrityError("Encrypted skill evolution record has invalid binary fields");
  }
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, row.nonce);
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(row.auth_tag);
    return Buffer.concat([decipher.update(row.ciphertext), decipher.final()]).toString("utf8");
  } catch (cause) {
    throw new SkillEvolutionStoreIntegrityError("Encrypted skill evolution record authentication failed", { cause });
  }
}

/** Encrypted immutable candidate/report storage with a separate authenticated audit chain. */
export class SqliteSkillEvolutionStore implements SkillEvolutionRepository, SkillEvolutionAudit {
  readonly #database: InstanceType<typeof Database>;
  readonly #encryptionKey: Buffer;
  readonly #auditKey: Buffer;
  #closed = false;

  constructor(options: SqliteSkillEvolutionStoreOptions) {
    if (!isAbsolute(options.databasePath)) throw new TypeError("databasePath must be absolute");
    if (options.databasePath !== options.databasePath.trim()) {
      throw new TypeError("databasePath must not contain leading or trailing whitespace");
    }
    if (options.encryptionKey.byteLength !== KEY_BYTES || options.auditKey.byteLength < KEY_BYTES) {
      throw new RangeError("Skill evolution encryption key must be 32 bytes and audit key at least 32 bytes");
    }
    const encryptionKey = Buffer.from(options.encryptionKey);
    const auditKey = Buffer.from(options.auditKey);
    if (timingSafeEqual(encryptionKey, auditKey.subarray(0, KEY_BYTES))) {
      encryptionKey.fill(0);
      auditKey.fill(0);
      throw new TypeError("Skill evolution encryption and audit keys must be distinct");
    }

    let database: InstanceType<typeof Database> | undefined;
    try {
      const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
      if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 1 || busyTimeoutMs > MAX_BUSY_TIMEOUT_MS) {
        throw new RangeError("busyTimeoutMs must be between 1 and " + String(MAX_BUSY_TIMEOUT_MS));
      }
      const parentDirectory = dirname(options.databasePath);
      mkdirSync(parentDirectory, { recursive: true, mode: 0o700 });
      verifyPrivatePermissions(parentDirectory, true);
      if (process.platform !== "win32" && !existsSync(options.databasePath)) {
        try {
          const descriptor = openSync(options.databasePath, "wx", 0o600);
          closeSync(descriptor);
        } catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
        }
      }
      const existedBeforeOpen = existsSync(options.databasePath);
      if (existedBeforeOpen) {
        const metadata = lstatSync(options.databasePath);
        if (metadata.isSymbolicLink() || !metadata.isFile()) {
          throw new TypeError("Database path must be a regular, non-symlink file");
        }
        if (process.platform !== "win32") verifyPrivatePermissions(options.databasePath, false);
      }
      database = new Database(options.databasePath, { timeout: busyTimeoutMs });
      this.#database = database;
      this.#encryptionKey = encryptionKey;
      this.#auditKey = auditKey;
      this.#configureDatabase();
      this.#initializeSchema();
      this.verifyIntegrity();
    } catch (error) {
      if (database !== undefined && database.open) database.close();
      encryptionKey.fill(0);
      auditKey.fill(0);
      this.#closed = true;
      throw error;
    }
  }

  async saveCandidate(candidateSource: SkillCandidate): Promise<void> {
    this.#assertOpen();
    const candidate = normalizeSkillCandidate(candidateSource);
    const plaintext = JSON.stringify(candidate);
    const aad = "oar-skill-candidate-v1\n" + candidate.candidateId + "\n" + candidate.digest;
    const encrypted = encrypt(this.#encryptionKey, aad, plaintext);
    const transaction = this.#database.transaction(() => {
      this.#verifyAuditWithinTransaction();
      const inserted = this.#database.prepare(
        "INSERT INTO skill_candidates(candidate_id,candidate_digest,created_at_ms,nonce,ciphertext,auth_tag) VALUES(?,?,?,?,?,?)",
      ).run(
        candidate.candidateId,
        candidate.digest,
        candidate.createdAtMs,
        encrypted.nonce,
        encrypted.ciphertext,
        encrypted.authTag,
      );
      if (inserted.changes !== 1) throw new SkillEvolutionStoreIntegrityError("Candidate insert did not persist exactly one row");
    });
    transaction.immediate();
  }

  async getCandidate(candidateId: string): Promise<SkillCandidate | undefined> {
    this.#assertOpen();
    const id = requireText(candidateId, "candidateId", 128);
    let candidate: SkillCandidate | undefined;
    const transaction = this.#database.transaction(() => {
      this.#verifyAuditWithinTransaction();
      const row = this.#database.prepare(
        "SELECT candidate_id,candidate_digest,created_at_ms,nonce,ciphertext,auth_tag FROM skill_candidates WHERE candidate_id=?",
      ).get(id) as (EncryptedRow & { readonly candidate_id: string; readonly created_at_ms: number }) | undefined;
      if (row === undefined) return;
      const aad = "oar-skill-candidate-v1\n" + row.candidate_id + "\n" + row.candidate_digest;
      const parsed = JSON.parse(decrypt(this.#encryptionKey, aad, row)) as SkillCandidate;
      candidate = normalizeSkillCandidate(parsed);
      if (candidate.candidateId !== row.candidate_id || candidate.digest !== row.candidate_digest || candidate.createdAtMs !== row.created_at_ms) {
        throw new SkillEvolutionStoreIntegrityError("Candidate database metadata does not match its encrypted payload");
      }
    });
    transaction.deferred();
    return candidate;
  }

  async markCandidateAudited(candidateId: string): Promise<void> {
    this.#assertOpen();
    const candidate = await this.getCandidate(candidateId);
    if (candidate === undefined) throw new SkillEvolutionStoreIntegrityError("Audited candidate is missing from encrypted storage");
    const found = this.readAuditEvents().some((event) =>
      event.type === "candidate.generated" &&
      event.candidateId === candidate.candidateId &&
      event.candidateDigest === candidate.digest
    );
    if (!found) throw new SkillEvolutionStoreIntegrityError("Candidate generation event is missing from the authenticated audit chain");
  }

  async isCandidateAudited(candidateId: string): Promise<boolean> {
    this.#assertOpen();
    const candidate = await this.getCandidate(candidateId);
    if (candidate === undefined) return false;
    return this.readAuditEvents().some((event) =>
      event.type === "candidate.generated" &&
      event.candidateId === candidate.candidateId &&
      event.candidateDigest === candidate.digest
    );
  }

  async saveEvaluation(reportSource: SkillEvaluationReport): Promise<void> {
    this.#assertOpen();
    if (!verifySkillEvaluationReport(reportSource)) {
      throw new TypeError("Skill evaluation report digest is invalid");
    }
    const report = reportSource;
    const candidate = await this.getCandidate(report.candidateId);
    if (candidate === undefined || candidate.digest !== report.candidateDigest) {
      throw new SkillEvolutionStoreIntegrityError("Evaluation report does not reference the stored candidate");
    }
    const plaintext = JSON.stringify(report);
    const aad = "oar-skill-evaluation-v1\n" + report.runId + "\n" + report.reportDigest;
    const encrypted = encrypt(this.#encryptionKey, aad, plaintext);
    const transaction = this.#database.transaction(() => {
      this.#verifyAuditWithinTransaction();
      const inserted = this.#database.prepare(
        "INSERT INTO skill_evaluations(run_id,candidate_id,candidate_digest,report_digest,passed,nonce,ciphertext,auth_tag) VALUES(?,?,?,?,?,?,?,?)",
      ).run(
        report.runId,
        report.candidateId,
        report.candidateDigest,
        report.reportDigest,
        report.passed ? 1 : 0,
        encrypted.nonce,
        encrypted.ciphertext,
        encrypted.authTag,
      );
      if (inserted.changes !== 1) throw new SkillEvolutionStoreIntegrityError("Evaluation insert did not persist exactly one row");
    });
    transaction.immediate();
  }

  async getEvaluation(runId: string): Promise<SkillEvaluationReport | undefined> {
    this.#assertOpen();
    const id = requireText(runId, "runId", 128);
    let report: SkillEvaluationReport | undefined;
    const transaction = this.#database.transaction(() => {
      this.#verifyAuditWithinTransaction();
      const row = this.#database.prepare(
        "SELECT run_id,candidate_id,candidate_digest,report_digest,passed,nonce,ciphertext,auth_tag FROM skill_evaluations WHERE run_id=?",
      ).get(id) as (EncryptedRow & { readonly run_id: string; readonly passed: number }) | undefined;
      if (row === undefined) return;
      const aad = "oar-skill-evaluation-v1\n" + row.run_id + "\n" + row.report_digest;
      const parsed = JSON.parse(decrypt(this.#encryptionKey, aad, row)) as SkillEvaluationReport;
      if (!verifySkillEvaluationReport(parsed)) {
        throw new SkillEvolutionStoreIntegrityError("Stored evaluation report digest does not verify");
      }
      if (
        parsed.runId !== row.run_id ||
        parsed.candidateId !== row.candidate_id ||
        parsed.candidateDigest !== row.candidate_digest ||
        parsed.reportDigest !== row.report_digest ||
        parsed.passed !== (row.passed === 1)
      ) {
        throw new SkillEvolutionStoreIntegrityError("Evaluation database metadata does not match its encrypted payload");
      }
      report = parsed;
    });
    transaction.deferred();
    return report;
  }

  async markEvaluationAudited(runId: string, reportDigest: string): Promise<void> {
    if (!await this.isEvaluationAudited(runId, reportDigest)) {
      throw new SkillEvolutionStoreIntegrityError("Evaluation event is missing from the authenticated audit chain");
    }
  }

  async isEvaluationAudited(runId: string, reportDigest: string): Promise<boolean> {
    this.#assertOpen();
    const report = await this.getEvaluation(runId);
    if (report === undefined || report.reportDigest !== reportDigest) return false;
    return this.readAuditEvents().some((event) =>
      event.type === "candidate.evaluated" &&
      event.runId === runId &&
      event.candidateId === report.candidateId &&
      event.candidateDigest === report.candidateDigest &&
      event.reportDigest === reportDigest
    );
  }

  async claimPromotion(candidateId: string, runId: string, approvalId: string): Promise<boolean> {
    this.#assertOpen();
    const candidate = await this.getCandidate(candidateId);
    const report = await this.getEvaluation(runId);
    if (
      candidate === undefined ||
      report === undefined ||
      report.candidateId !== candidateId ||
      report.candidateDigest !== candidate.digest ||
      report.passed !== true ||
      !await this.isEvaluationAudited(runId, report.reportDigest)
    ) {
      throw new SkillEvolutionStoreIntegrityError("Promotion claim requires an audited passing evaluation of the stored candidate");
    }
    const id = requireText(approvalId, "approvalId", 128);
    const transaction = this.#database.transaction(() => {
      this.#verifyAuditWithinTransaction();
      const result = this.#database.prepare(
        "INSERT OR IGNORE INTO skill_promotion_claims(candidate_id,run_id,approval_id,stable_revision) VALUES(?,?,?,NULL)",
      ).run(candidateId, runId, id);
      return result.changes === 1;
    });
    return transaction.immediate();
  }

  async completePromotion(candidateId: string, runId: string, stableRevision: string): Promise<void> {
    this.#assertOpen();
    const candidate = requireText(candidateId, "candidateId", 128);
    const evaluation = requireText(runId, "runId", 128);
    const revision = requireText(stableRevision, "stableRevision", 256);
    const transaction = this.#database.transaction(() => {
      this.#verifyAuditWithinTransaction();
      const result = this.#database.prepare(
        "UPDATE skill_promotion_claims SET stable_revision=? WHERE candidate_id=? AND run_id=? AND stable_revision IS NULL",
      ).run(revision, candidate, evaluation);
      if (result.changes !== 1) {
        throw new SkillEvolutionStoreIntegrityError("Promotion completion does not match a pending single-use claim");
      }
    });
    transaction.immediate();
  }

  async append(source: SkillEvolutionAuditEvent): Promise<void> {
    this.#assertOpen();
    const event = normalizeAuditEvent(source);
    const eventJson = JSON.stringify(event);
    const transaction = this.#database.transaction(() => {
      this.#verifyAuditWithinTransaction();
      this.#verifyAuditReferences(event);
      this.#appendAuditWithinTransaction(eventJson);
    });
    transaction.immediate();
  }

  readAuditEvents(): readonly SkillEvolutionAuditEvent[] {
    this.#assertOpen();
    let events: readonly SkillEvolutionAuditEvent[] = Object.freeze([]);
    const transaction = this.#database.transaction(() => {
      events = Object.freeze(this.#verifyAuditWithinTransaction());
    });
    transaction.deferred();
    return events;
  }

  verifyIntegrity(): void {
    this.#assertOpen();
    const transaction = this.#database.transaction(() => {
      this.#verifyAuditWithinTransaction();
      this.#verifyStoredRows();
    });
    transaction.deferred();
  }

  close(): void {
    if (this.#closed) return;
    this.#database.close();
    this.#encryptionKey.fill(0);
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
    if (version > SCHEMA_VERSION) throw new Error("Skill evolution schema is newer than this runtime supports");
    const transaction = this.#database.transaction(() => {
      this.#database.exec(CREATE_SCHEMA_SQL);
      const head = this.#database.prepare(
        "SELECT sequence,event_hash,head_mac FROM skill_evolution_audit_head WHERE singleton=1",
      ).get() as AuditHeadRow | undefined;
      if (head === undefined) {
        if (version !== 0) throw new SkillEvolutionStoreIntegrityError("Initialized skill evolution store is missing its audit head");
        const existingRows = this.#database.prepare(
          "SELECT " +
            "(SELECT COUNT(*) FROM skill_evolution_audit_events) + " +
            "(SELECT COUNT(*) FROM skill_candidates) + " +
            "(SELECT COUNT(*) FROM skill_evaluations) + " +
            "(SELECT COUNT(*) FROM skill_promotion_claims) AS count",
        ).get() as { readonly count: number };
        if (existingRows.count !== 0) {
          throw new SkillEvolutionStoreIntegrityError("Uninitialized skill evolution database contains persisted records");
        }
        this.#database.prepare(
          "INSERT INTO skill_evolution_audit_head(singleton,sequence,event_hash,head_mac) VALUES(1,0,?,?)",
        ).run(ZERO_HASH, this.#headMac(0, ZERO_HASH));
      } else if (!this.#verifyHead(head)) {
        throw new SkillEvolutionStoreIntegrityError("Skill evolution audit head does not authenticate with the configured key");
      }
      this.#database.pragma("user_version = " + String(SCHEMA_VERSION));
    });
    transaction.exclusive();
  }

  #verifyAuditWithinTransaction(): SkillEvolutionAuditEvent[] {
    const head = this.#database.prepare(
      "SELECT sequence,event_hash,head_mac FROM skill_evolution_audit_head WHERE singleton=1",
    ).get() as AuditHeadRow | undefined;
    if (head === undefined || !this.#verifyHead(head)) {
      throw new SkillEvolutionStoreIntegrityError("Skill evolution audit head is missing or unauthenticated");
    }
    const rows = this.#database.prepare(
      "SELECT sequence,event_json,previous_hash,event_hash FROM skill_evolution_audit_events ORDER BY sequence",
    ).all() as AuditRow[];
    let expectedSequence = 1;
    let previousHash = ZERO_HASH;
    const events: SkillEvolutionAuditEvent[] = [];
    try {
      for (const row of rows) {
        if (row.sequence !== expectedSequence || row.previous_hash !== previousHash) {
          throw new SkillEvolutionStoreIntegrityError("Skill evolution audit sequence or previous hash is invalid");
        }
        const event = normalizeAuditEvent(JSON.parse(row.event_json) as SkillEvolutionAuditEvent);
        if (JSON.stringify(event) !== row.event_json) {
          throw new SkillEvolutionStoreIntegrityError("Skill evolution audit payload is not canonical");
        }
        const expectedHash = hmacHex(
          this.#auditKey,
          "oar-skill-evolution-audit-v1\n" + String(row.sequence) + "\n" + previousHash + "\n" + row.event_json,
        );
        if (!equalHex(row.event_hash, expectedHash)) {
          throw new SkillEvolutionStoreIntegrityError("Skill evolution audit HMAC is invalid at sequence " + String(row.sequence));
        }
        this.#verifyAuditReferences(event);
        events.push(event);
        previousHash = row.event_hash;
        expectedSequence += 1;
      }
    } catch (error) {
      if (error instanceof SkillEvolutionStoreIntegrityError) throw error;
      throw new SkillEvolutionStoreIntegrityError("Skill evolution audit contains invalid data", { cause: error });
    }
    if (head.sequence !== rows.length || head.event_hash !== previousHash) {
      throw new SkillEvolutionStoreIntegrityError("Skill evolution audit head does not match its event chain");
    }
    return events;
  }

  #verifyHead(head: AuditHeadRow): boolean {
    if (
      !Number.isSafeInteger(head.sequence) ||
      head.sequence < 0 ||
      !/^[a-f0-9]{64}$/u.test(head.event_hash) ||
      !/^[a-f0-9]{64}$/u.test(head.head_mac)
    ) return false;
    return equalHex(head.head_mac, this.#headMac(head.sequence, head.event_hash));
  }

  #headMac(sequence: number, eventHash: string): string {
    return hmacHex(this.#auditKey, "oar-skill-evolution-head-v1\n" + String(sequence) + "\n" + eventHash);
  }

  #appendAuditWithinTransaction(eventJson: string): void {
    const head = this.#database.prepare(
      "SELECT sequence,event_hash,head_mac FROM skill_evolution_audit_head WHERE singleton=1",
    ).get() as AuditHeadRow | undefined;
    if (head === undefined || !this.#verifyHead(head)) {
      throw new SkillEvolutionStoreIntegrityError("Cannot append to an unauthenticated skill evolution head");
    }
    const sequence = head.sequence + 1;
    if (!Number.isSafeInteger(sequence)) throw new RangeError("Skill evolution audit sequence exceeded safe integer range");
    const eventHash = hmacHex(
      this.#auditKey,
      "oar-skill-evolution-audit-v1\n" + String(sequence) + "\n" + head.event_hash + "\n" + eventJson,
    );
    const insert = this.#database.prepare(
      "INSERT INTO skill_evolution_audit_events(sequence,event_json,previous_hash,event_hash) VALUES(?,?,?,?)",
    ).run(sequence, eventJson, head.event_hash, eventHash);
    if (insert.changes !== 1) throw new SkillEvolutionStoreIntegrityError("Skill evolution audit append did not insert one row");
    const update = this.#database.prepare(
      "UPDATE skill_evolution_audit_head SET sequence=?,event_hash=?,head_mac=? WHERE singleton=1",
    ).run(sequence, eventHash, this.#headMac(sequence, eventHash));
    if (update.changes !== 1) throw new SkillEvolutionStoreIntegrityError("Skill evolution audit head did not update one row");
  }

  #verifyAuditReferences(event: SkillEvolutionAuditEvent): void {
    const candidateRow = this.#database.prepare(
      "SELECT candidate_id,candidate_digest,created_at_ms,nonce,ciphertext,auth_tag FROM skill_candidates WHERE candidate_id=?",
    ).get(event.candidateId) as (EncryptedRow & { readonly candidate_id: string; readonly created_at_ms: number }) | undefined;
    if (candidateRow === undefined || candidateRow.candidate_digest !== event.candidateDigest) {
      throw new SkillEvolutionStoreIntegrityError("Audit event does not match an encrypted candidate record");
    }
    if (event.type === "candidate.generated") return;
    const evaluationRow = this.#database.prepare(
      "SELECT run_id,candidate_id,candidate_digest,report_digest,passed,nonce,ciphertext,auth_tag FROM skill_evaluations WHERE run_id=?",
    ).get(event.runId) as (EncryptedRow & { readonly run_id: string; readonly passed: number }) | undefined;
    if (
      evaluationRow === undefined ||
      evaluationRow.candidate_id !== event.candidateId ||
      evaluationRow.candidate_digest !== event.candidateDigest
    ) {
      throw new SkillEvolutionStoreIntegrityError("Audit event does not match an encrypted evaluation record");
    }
    if (event.type === "candidate.evaluated" && evaluationRow.report_digest !== event.reportDigest) {
      throw new SkillEvolutionStoreIntegrityError("Evaluation audit digest does not match the immutable report");
    }
    if (event.type === "promotion.approved" || event.type === "promotion.completed") {
      const claim = this.#database.prepare(
        "SELECT approval_id,stable_revision FROM skill_promotion_claims WHERE candidate_id=? AND run_id=?",
      ).get(event.candidateId, event.runId) as { readonly approval_id: string; readonly stable_revision: string | null } | undefined;
      if (claim === undefined || claim.approval_id !== event.approvalId) {
        throw new SkillEvolutionStoreIntegrityError("Promotion audit event does not match its single-use claim");
      }
      if (event.type === "promotion.completed" && claim.stable_revision !== event.stableRevision) {
        throw new SkillEvolutionStoreIntegrityError("Promotion completion event does not match its stable revision");
      }
    }
  }

  #verifyStoredRows(): void {
    const candidateRows = this.#database.prepare(
      "SELECT candidate_id,candidate_digest,created_at_ms,nonce,ciphertext,auth_tag FROM skill_candidates ORDER BY candidate_id",
    ).all() as Array<EncryptedRow & { readonly candidate_id: string; readonly created_at_ms: number }>;
    for (const row of candidateRows) {
      const aad = "oar-skill-candidate-v1\n" + row.candidate_id + "\n" + row.candidate_digest;
      const candidate = normalizeSkillCandidate(JSON.parse(decrypt(this.#encryptionKey, aad, row)) as SkillCandidate);
      if (candidate.candidateId !== row.candidate_id || candidate.digest !== row.candidate_digest || candidate.createdAtMs !== row.created_at_ms) {
        throw new SkillEvolutionStoreIntegrityError("Stored candidate metadata does not match its authenticated payload");
      }
    }
    const evaluationRows = this.#database.prepare(
      "SELECT run_id,candidate_id,candidate_digest,report_digest,passed,nonce,ciphertext,auth_tag FROM skill_evaluations ORDER BY run_id",
    ).all() as Array<EncryptedRow & { readonly run_id: string; readonly passed: number }>;
    for (const row of evaluationRows) {
      const aad = "oar-skill-evaluation-v1\n" + row.run_id + "\n" + row.report_digest;
      const report = JSON.parse(decrypt(this.#encryptionKey, aad, row)) as SkillEvaluationReport;
      if (
        !verifySkillEvaluationReport(report) ||
        report.runId !== row.run_id ||
        report.candidateId !== row.candidate_id ||
        report.candidateDigest !== row.candidate_digest ||
        report.reportDigest !== row.report_digest ||
        report.passed !== (row.passed === 1)
      ) {
        throw new SkillEvolutionStoreIntegrityError("Stored evaluation metadata does not match its authenticated payload");
      }
    }
  }

  #assertOpen(): void {
    if (this.#closed || !this.#database.open) throw new Error("Skill evolution store is closed");
  }
}
