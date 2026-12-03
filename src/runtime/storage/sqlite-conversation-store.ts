import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import Database from "better-sqlite3";
import { createJsonSnapshot, type JsonValue } from "../../core/security/policy.ts";
import type { ProviderMessage } from "../../providers/provider.ts";

export type StoredTaskStatus = "running" | "completed" | "failed" | "interrupted" | "needs-attention";
export type StoredTaskPhase = "provider-pending" | "tool-pending" | "tool-dispatching" | "awaiting-provider" | "terminal";

export interface SqliteConversationStoreOptions {
  readonly databasePath: string;
  /** Stable AES-256 key from an OS keystore; never store it beside this database. */
  readonly encryptionKey: Uint8Array;
  readonly busyTimeoutMs?: number;
  readonly maxConversationBytes?: number;
  readonly maxTaskCheckpointBytes?: number;
}
export interface ConversationIdentity {
  readonly conversationId: string;
  readonly userId: string;
  readonly agentId: string;
  readonly providerId: string;
}
export interface StoredConversation extends ConversationIdentity {
  readonly revision: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly messages: readonly ProviderMessage[];
}
export interface StoredTask {
  readonly taskId: string;
  readonly conversationId: string;
  readonly userId: string;
  readonly agentId: string;
  readonly providerId: string;
  readonly revision: number;
  readonly status: StoredTaskStatus;
  readonly phase: StoredTaskPhase;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly checkpoint: Readonly<Record<string, JsonValue>>;
}
export interface CreateConversationInput extends ConversationIdentity {
  readonly messages: readonly ProviderMessage[];
  readonly createdAtMs: number;
}
export interface CreateTaskInput {
  readonly taskId: string;
  readonly conversationId: string;
  readonly userId: string;
  readonly agentId: string;
  readonly providerId: string;
  readonly phase: StoredTaskPhase;
  readonly checkpoint: Readonly<Record<string, JsonValue>>;
  readonly createdAtMs: number;
}
export interface ConversationCheckpointInput {
  readonly conversation: ConversationIdentity & {
    readonly expectedRevision: number;
    readonly messages: readonly ProviderMessage[];
  };
  readonly task: {
    readonly taskId: string;
    readonly userId: string;
    readonly agentId: string;
    readonly providerId: string;
    readonly expectedRevision: number;
    readonly status: StoredTaskStatus;
    readonly phase: StoredTaskPhase;
    readonly checkpoint: Readonly<Record<string, JsonValue>>;
  };
  readonly updatedAtMs: number;
}
export interface TaskReadOptions {
  readonly userId: string;
  readonly agentId: string;
  readonly providerId?: string;
  readonly limit?: number;
}

export interface RecoveryClaimInput {
  readonly taskId: string;
  readonly userId: string;
  readonly agentId: string;
  readonly providerId: string;
  readonly expectedRevision: number;
  readonly nowMs: number;
  readonly expiresAtMs: number;
  readonly token: string;
}

interface ConversationRow {
  readonly conversation_id: string; readonly user_id: string; readonly agent_id: string; readonly provider_id: string;
  readonly revision: number; readonly created_at_ms: number; readonly updated_at_ms: number;
  readonly nonce: Buffer; readonly ciphertext: Buffer; readonly auth_tag: Buffer;
}
interface TaskRow {
  readonly task_id: string; readonly conversation_id: string; readonly user_id: string;
  readonly agent_id: string; readonly provider_id: string; readonly revision: number;
  readonly status: StoredTaskStatus; readonly phase: StoredTaskPhase;
  readonly created_at_ms: number; readonly updated_at_ms: number;
  readonly nonce: Buffer; readonly ciphertext: Buffer; readonly auth_tag: Buffer;
}
interface CipherPayload { readonly nonce: Buffer; readonly ciphertext: Buffer; readonly authTag: Buffer; }

export class ConversationIntegrityError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options); this.name = "ConversationIntegrityError";
  }
}
export class ConversationConflictError extends Error {
  constructor(message: string) { super(message); this.name = "ConversationConflictError"; }
}

const SCHEMA_VERSION = 1;
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
const MAX_BUSY_TIMEOUT_MS = 2_147_483_647;
const DEFAULT_MAX_CONVERSATION_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_TASK_BYTES = 1024 * 1024;
const MAX_ID_LENGTH = 256;
const MAX_PAGE_SIZE = 500;
const MESSAGE_ROLES = new Set(["system", "user", "assistant", "tool"]);
const MESSAGE_KEYS = new Set(["role", "content", "toolCallId", "toolCalls", "providerContinuation"]);
const STATUSES: readonly StoredTaskStatus[] = ["running", "completed", "failed", "interrupted", "needs-attention"];
const PHASES: readonly StoredTaskPhase[] = ["provider-pending", "tool-pending", "tool-dispatching", "awaiting-provider", "terminal"];

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS oar_conversations (",
  " conversation_id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL, agent_id TEXT NOT NULL, provider_id TEXT NOT NULL,",
  " revision INTEGER NOT NULL CHECK(revision > 0), created_at_ms INTEGER NOT NULL CHECK(created_at_ms >= 0),",
  " updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms >= created_at_ms), nonce BLOB NOT NULL CHECK(length(nonce) = 12),",
  " ciphertext BLOB NOT NULL, auth_tag BLOB NOT NULL CHECK(length(auth_tag) = 16)",
  ") STRICT, WITHOUT ROWID;",
  "CREATE INDEX IF NOT EXISTS oar_conversations_owner_idx ON oar_conversations(user_id, agent_id, updated_at_ms);",
  "CREATE TABLE IF NOT EXISTS oar_tasks (",
  " task_id TEXT PRIMARY KEY NOT NULL, conversation_id TEXT NOT NULL, user_id TEXT NOT NULL, agent_id TEXT NOT NULL, provider_id TEXT NOT NULL,",
  " revision INTEGER NOT NULL CHECK(revision > 0),",
  " status TEXT NOT NULL CHECK(status IN ('running','completed','failed','interrupted','needs-attention')),",
  " phase TEXT NOT NULL CHECK(phase IN ('provider-pending','tool-pending','tool-dispatching','awaiting-provider','terminal')),",
  " created_at_ms INTEGER NOT NULL CHECK(created_at_ms >= 0), updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms >= created_at_ms),",
  " nonce BLOB NOT NULL CHECK(length(nonce) = 12), ciphertext BLOB NOT NULL, auth_tag BLOB NOT NULL CHECK(length(auth_tag) = 16),",
  " FOREIGN KEY(conversation_id) REFERENCES oar_conversations(conversation_id)",
  ") STRICT, WITHOUT ROWID;",
  "CREATE INDEX IF NOT EXISTS oar_tasks_recovery_idx ON oar_tasks(user_id, agent_id, status, updated_at_ms);",
].join("\n");

function requireText(value: unknown, label: string, maxLength = MAX_ID_LENGTH): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maxLength || value.includes("\u0000")) {
    throw new TypeError(label + " must be a non-empty string within its length limit");
  }
  return value;
}
function requireTimestamp(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(label + " must be a non-negative safe-integer timestamp");
  return value;
}
function requireRevision(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(label + " must be a positive safe integer");
  return value;
}
function validateTaskState(status: StoredTaskStatus, phase: StoredTaskPhase): void {
  if (!STATUSES.includes(status) || !PHASES.includes(phase)) throw new TypeError("Task status or phase is unsupported");
  if (["completed", "failed", "interrupted"].includes(status) && phase !== "terminal") {
    throw new TypeError("Terminal tasks must use the terminal phase");
  }
  if (status === "running" && phase === "terminal") throw new TypeError("Running tasks cannot use the terminal phase");
  if (status === "needs-attention" && phase !== "tool-dispatching") {
    throw new TypeError("Tasks requiring attention must identify an uncertain tool dispatch");
  }
}
function validateMessages(value: unknown, maxBytes: number): readonly ProviderMessage[] {
  const snapshot = createJsonSnapshot(value, maxBytes).value;
  if (!Array.isArray(snapshot)) throw new TypeError("Conversation messages must be an array");
  const messages: ProviderMessage[] = [];
  for (const candidate of snapshot) {
    if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) {
      throw new TypeError("Conversation messages must be JSON objects");
    }
    if (Object.keys(candidate).some((key) => !MESSAGE_KEYS.has(key))) throw new TypeError("Conversation message contains unsupported fields");
    const role = candidate["role"];
    const content = candidate["content"];
    if (typeof role !== "string" || !MESSAGE_ROLES.has(role) || typeof content !== "string") {
      throw new TypeError("Conversation message role or content is invalid");
    }
    if (candidate["toolCallId"] !== undefined && typeof candidate["toolCallId"] !== "string") {
      throw new TypeError("Conversation toolCallId must be a string");
    }
    messages.push(candidate as unknown as ProviderMessage);
  }
  return Object.freeze(messages);
}
function validateCheckpoint(value: unknown, maxBytes: number): Readonly<Record<string, JsonValue>> {
  const snapshot = createJsonSnapshot(value, maxBytes).value;
  if (snapshot === null || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    throw new TypeError("Task checkpoint must be a JSON object");
  }
  return snapshot as Readonly<Record<string, JsonValue>>;
}
function conversationAad(row: Pick<ConversationRow,
  "conversation_id" | "user_id" | "agent_id" | "provider_id" | "revision" | "created_at_ms" | "updated_at_ms"
>): string {
  return JSON.stringify(["oar-conversation-aes256gcm-v1", row.conversation_id, row.user_id, row.agent_id,
    row.provider_id, row.revision, row.created_at_ms, row.updated_at_ms]);
}
function taskAad(row: Pick<TaskRow,
  "task_id" | "conversation_id" | "user_id" | "agent_id" | "provider_id" | "revision" |
  "status" | "phase" | "created_at_ms" | "updated_at_ms"
>): string {
  return JSON.stringify(["oar-task-aes256gcm-v1", row.task_id, row.conversation_id, row.user_id,
    row.agent_id, row.provider_id, row.revision, row.status, row.phase, row.created_at_ms, row.updated_at_ms]);
}
function verifyPrivatePermissions(path: string, directory: boolean): void {
  if (process.platform === "win32") return;
  const metadata = lstatSync(path);
  if (metadata.isSymbolicLink()) throw new TypeError("Database paths must not be symbolic links");
  if (directory ? !metadata.isDirectory() : !metadata.isFile()) throw new TypeError("Database path has an unexpected file type");
  if (typeof process.geteuid !== "function" || metadata.uid !== process.geteuid()) {
    throw new Error("Database paths must be owned by the effective runtime user");
  }
  if ((metadata.mode & 0o077) !== 0) throw new Error("Database paths must not grant group or other permissions");
}
function encrypt(key: Buffer, plaintext: string, aad: string): CipherPayload {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Object.freeze({ nonce, ciphertext, authTag: cipher.getAuthTag() });
}
function decrypt(key: Buffer, row: Pick<CipherPayload, "nonce" | "ciphertext" | "authTag">, aad: string, maxBytes: number): string {
  if (row.nonce.length !== NONCE_BYTES || row.authTag.length !== TAG_BYTES || row.ciphertext.length > maxBytes) {
    throw new ConversationIntegrityError("Encrypted record has invalid bounds");
  }
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, row.nonce);
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(row.authTag);
    const plaintext = Buffer.concat([decipher.update(row.ciphertext), decipher.final()]);
    if (plaintext.length > maxBytes) throw new ConversationIntegrityError("Decrypted record exceeds its configured limit");
    return plaintext.toString("utf8");
  } catch (error) {
    if (error instanceof ConversationIntegrityError) throw error;
    throw new ConversationIntegrityError("Encrypted record authentication failed");
  }
}

/** Separate encrypted content store; never use it for metadata-only security events. */
export class SqliteConversationStore {
  readonly #database: InstanceType<typeof Database>;
  readonly #encryptionKey: Buffer;
  readonly #maxConversationBytes: number;
  readonly #maxTaskBytes: number;
  #closed = false;

  constructor(options: SqliteConversationStoreOptions) {
    if (typeof options.databasePath !== "string" || !isAbsolute(options.databasePath) ||
      options.databasePath.trim() !== options.databasePath || options.databasePath.includes("\u0000")) {
      throw new TypeError("databasePath must be absolute and contain no surrounding whitespace or NUL");
    }
    if (options.encryptionKey.byteLength !== KEY_BYTES) throw new RangeError("encryptionKey must contain exactly 32 bytes");
    const key = Buffer.from(options.encryptionKey);
    const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
    const maxConversationBytes = options.maxConversationBytes ?? DEFAULT_MAX_CONVERSATION_BYTES;
    const maxTaskBytes = options.maxTaskCheckpointBytes ?? DEFAULT_MAX_TASK_BYTES;
    if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 1 || busyTimeoutMs > MAX_BUSY_TIMEOUT_MS) {
      key.fill(0); throw new RangeError("busyTimeoutMs is outside the SQLite integer range");
    }
    for (const [label, size] of [["maxConversationBytes", maxConversationBytes], ["maxTaskCheckpointBytes", maxTaskBytes]] as const) {
      if (!Number.isSafeInteger(size) || size < 1) { key.fill(0); throw new RangeError(label + " must be positive"); }
    }
    const parent = dirname(options.databasePath);
    let database: InstanceType<typeof Database>;
    let databaseExistedBeforeOpen = false;
    try {
      mkdirSync(parent, { recursive: true, mode: 0o700 });
      verifyPrivatePermissions(parent, true);
      databaseExistedBeforeOpen = existsSync(options.databasePath);
      if (databaseExistedBeforeOpen) {
        const meta = lstatSync(options.databasePath);
        if (meta.isSymbolicLink() || !meta.isFile()) throw new TypeError("Database path must be a regular non-symlink file");
        verifyPrivatePermissions(options.databasePath, false);
      }
      database = new Database(options.databasePath, { timeout: busyTimeoutMs });
    } catch (error) { key.fill(0); throw error; }
    this.#database = database;
    this.#encryptionKey = key;
    this.#maxConversationBytes = maxConversationBytes;
    this.#maxTaskBytes = maxTaskBytes;
    try {
      // SQLite creates a new database file using the process umask. Tighten it
      // immediately after open, before the post-open permission verification.
      if (!databaseExistedBeforeOpen && process.platform !== "win32") {
        chmodSync(options.databasePath, 0o600);
      }
      this.#database.pragma("journal_mode = WAL");
      this.#database.pragma("synchronous = FULL");
      this.#database.pragma("trusted_schema = OFF");
      this.#database.pragma("secure_delete = ON");
      this.#database.pragma("foreign_keys = ON");
      this.#database.pragma("busy_timeout = " + busyTimeoutMs);
      const version = this.#database.pragma("user_version", { simple: true }) as number;
      if (version !== 0 && version !== SCHEMA_VERSION) throw new Error("Unsupported conversation store schema version: " + version);
      const migrate = this.#database.transaction(() => {
        this.#database.exec(SCHEMA);
        this.#database.pragma("user_version = " + SCHEMA_VERSION);
      });
      migrate.immediate();
      verifyPrivatePermissions(parent, true);
      verifyPrivatePermissions(options.databasePath, false);
    } catch (error) {
      this.#database.close();
      this.#encryptionKey.fill(0);
      this.#closed = true;
      throw error;
    }
  }

  createConversation(input: CreateConversationInput): StoredConversation {
    this.#assertOpen();
    const identity = this.#validateIdentity(input);
    const createdAtMs = requireTimestamp(input.createdAtMs, "createdAtMs");
    const messages = validateMessages(input.messages, this.#maxConversationBytes);
    const row = { conversation_id: identity.conversationId, user_id: identity.userId, agent_id: identity.agentId,
      provider_id: identity.providerId, revision: 1, created_at_ms: createdAtMs, updated_at_ms: createdAtMs };
    const cipher = encrypt(this.#encryptionKey, JSON.stringify(messages), conversationAad(row));
    try {
      this.#database.prepare("INSERT INTO oar_conversations (conversation_id,user_id,agent_id,provider_id,revision,created_at_ms,updated_at_ms,nonce,ciphertext,auth_tag) VALUES (?,?,?,?,?,?,?,?,?,?)")
        .run(row.conversation_id,row.user_id,row.agent_id,row.provider_id,row.revision,row.created_at_ms,row.updated_at_ms,cipher.nonce,cipher.ciphertext,cipher.authTag);
    } catch (error) {
      if (this.#isConstraint(error)) throw new ConversationConflictError("Conversation identifier already exists");
      throw error;
    }
    return Object.freeze({ ...identity, revision: 1, createdAtMs, updatedAtMs: createdAtMs, messages });
  }

  getConversation(identity: ConversationIdentity): StoredConversation | undefined {
    this.#assertOpen();
    const id = this.#validateIdentity(identity);
    const row = this.#database.prepare("SELECT * FROM oar_conversations WHERE conversation_id=? AND user_id=? AND agent_id=? AND provider_id=?")
      .get(id.conversationId,id.userId,id.agentId,id.providerId) as ConversationRow | undefined;
    return row === undefined ? undefined : this.#decodeConversation(row);
  }

  createTask(input: CreateTaskInput): StoredTask {
    this.#assertOpen();
    const taskId = requireText(input.taskId,"taskId");
    const conversationId = requireText(input.conversationId,"conversationId");
    const userId = requireText(input.userId,"userId");
    const agentId = requireText(input.agentId,"agentId");
    const providerId = requireText(input.providerId,"providerId");
    const createdAtMs = requireTimestamp(input.createdAtMs,"createdAtMs");
    validateTaskState("running",input.phase);
    const checkpoint = validateCheckpoint(input.checkpoint,this.#maxTaskBytes);
    const parent = this.#database.prepare("SELECT 1 AS found FROM oar_conversations WHERE conversation_id=? AND user_id=? AND agent_id=? AND provider_id=?")
      .get(conversationId,userId,agentId,providerId);
    if (parent === undefined) throw new ConversationConflictError("Task conversation does not exist for this owner");
    const row = { task_id:taskId,conversation_id:conversationId,user_id:userId,agent_id:agentId,provider_id:providerId,
      revision:1,status:"running" as const,phase:input.phase,created_at_ms:createdAtMs,updated_at_ms:createdAtMs };
    const cipher = encrypt(this.#encryptionKey,JSON.stringify(checkpoint),taskAad(row));
    try {
      this.#database.prepare("INSERT INTO oar_tasks (task_id,conversation_id,user_id,agent_id,provider_id,revision,status,phase,created_at_ms,updated_at_ms,nonce,ciphertext,auth_tag) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
        .run(row.task_id,row.conversation_id,row.user_id,row.agent_id,row.provider_id,row.revision,row.status,row.phase,row.created_at_ms,row.updated_at_ms,cipher.nonce,cipher.ciphertext,cipher.authTag);
    } catch (error) {
      if (this.#isConstraint(error)) throw new ConversationConflictError("Task identifier already exists");
      throw error;
    }
    return Object.freeze({ taskId,conversationId,userId,agentId,providerId,revision:1,status:"running",phase:input.phase,
      createdAtMs,updatedAtMs:createdAtMs,checkpoint });
  }

  getTask(taskIdValue: string, scope: TaskReadOptions): StoredTask | undefined {
    this.#assertOpen();
    const taskId = requireText(taskIdValue,"taskId");
    const userId = requireText(scope.userId,"userId");
    const agentId = requireText(scope.agentId,"agentId");
    const providerId = scope.providerId === undefined ? undefined : requireText(scope.providerId,"providerId");
    const row = this.#database.prepare("SELECT * FROM oar_tasks WHERE task_id=? AND user_id=? AND agent_id=? AND (? IS NULL OR provider_id=?)")
      .get(taskId,userId,agentId,providerId ?? null,providerId ?? null) as TaskRow | undefined;
    return row === undefined ? undefined : this.#decodeTask(row);
  }

  checkpoint(input: ConversationCheckpointInput): { readonly conversation: StoredConversation; readonly task: StoredTask } {
    this.#assertOpen();
    const identity = this.#validateIdentity(input.conversation);
    const conversationRevision = requireRevision(input.conversation.expectedRevision,"expectedConversationRevision");
    const taskId = requireText(input.task.taskId,"taskId");
    const taskUser = requireText(input.task.userId,"task.userId");
    const taskAgent = requireText(input.task.agentId,"task.agentId");
    const taskProvider = requireText(input.task.providerId,"task.providerId");
    if (taskUser!==identity.userId || taskAgent!==identity.agentId || taskProvider!==identity.providerId) {
      throw new TypeError("Conversation and task identities must match");
    }
    const taskRevision = requireRevision(input.task.expectedRevision,"expectedTaskRevision");
    validateTaskState(input.task.status,input.task.phase);
    const updatedAtMs = requireTimestamp(input.updatedAtMs,"updatedAtMs");
    const messages = validateMessages(input.conversation.messages,this.#maxConversationBytes);
    const checkpoint = validateCheckpoint(input.task.checkpoint,this.#maxTaskBytes);
    const tx = this.#database.transaction(() => {
      const conv = this.#database.prepare("SELECT conversation_id,user_id,agent_id,provider_id,revision,created_at_ms,updated_at_ms FROM oar_conversations WHERE conversation_id=? AND user_id=? AND agent_id=? AND provider_id=?")
        .get(identity.conversationId,identity.userId,identity.agentId,identity.providerId) as Omit<ConversationRow,"nonce"|"ciphertext"|"auth_tag"> | undefined;
      const task = this.#database.prepare("SELECT task_id,conversation_id,user_id,agent_id,provider_id,revision,status,phase,created_at_ms,updated_at_ms FROM oar_tasks WHERE task_id=? AND conversation_id=? AND user_id=? AND agent_id=? AND provider_id=?")
        .get(taskId,identity.conversationId,identity.userId,identity.agentId,identity.providerId) as Omit<TaskRow,"nonce"|"ciphertext"|"auth_tag"> | undefined;
      if (conv===undefined || task===undefined) throw new ConversationConflictError("Conversation or task no longer exists for this owner");
      if (conv.revision!==conversationRevision || task.revision!==taskRevision) throw new ConversationConflictError("Checkpoint revision is stale");
      if (updatedAtMs<conv.updated_at_ms || updatedAtMs<task.updated_at_ms) throw new RangeError("Checkpoint timestamps cannot move backwards");
      const nextConv={...conv,revision:conversationRevision+1,updated_at_ms:updatedAtMs};
      const nextTask={...task,revision:taskRevision+1,status:input.task.status,phase:input.task.phase,updated_at_ms:updatedAtMs};
      const convCipher=encrypt(this.#encryptionKey,JSON.stringify(messages),conversationAad(nextConv));
      const taskCipher=encrypt(this.#encryptionKey,JSON.stringify(checkpoint),taskAad(nextTask));
      const convResult=this.#database.prepare("UPDATE oar_conversations SET revision=?,updated_at_ms=?,nonce=?,ciphertext=?,auth_tag=? WHERE conversation_id=? AND user_id=? AND agent_id=? AND provider_id=? AND revision=?")
        .run(nextConv.revision,updatedAtMs,convCipher.nonce,convCipher.ciphertext,convCipher.authTag,
          identity.conversationId,identity.userId,identity.agentId,identity.providerId,conversationRevision);
      const taskResult=this.#database.prepare("UPDATE oar_tasks SET revision=?,status=?,phase=?,updated_at_ms=?,nonce=?,ciphertext=?,auth_tag=? WHERE task_id=? AND conversation_id=? AND user_id=? AND agent_id=? AND provider_id=? AND revision=?")
        .run(nextTask.revision,nextTask.status,nextTask.phase,updatedAtMs,taskCipher.nonce,taskCipher.ciphertext,taskCipher.authTag,
          taskId,identity.conversationId,identity.userId,identity.agentId,identity.providerId,taskRevision);
      if (convResult.changes!==1 || taskResult.changes!==1) throw new ConversationConflictError("Concurrent checkpoint update detected");
      return {
        conversation:Object.freeze({...identity,revision:nextConv.revision,createdAtMs:nextConv.created_at_ms,updatedAtMs,messages}),
        task:Object.freeze({taskId,conversationId:identity.conversationId,userId:identity.userId,agentId:identity.agentId,
          providerId:identity.providerId,revision:nextTask.revision,status:nextTask.status,phase:nextTask.phase,
          createdAtMs:nextTask.created_at_ms,updatedAtMs,checkpoint}),
      };
    });
    return tx.immediate();
  }

  /**
   * Atomically claims a recoverable task using its current revision.
   * The lease is encrypted with the checkpoint and renewed by subsequent
   * runtime checkpoints. A competing recovery attempt cannot claim the same
   * revision or replace a live lease.
   */
  claimRecovery(input: RecoveryClaimInput): StoredTask {
    this.#assertOpen();
    const taskId = requireText(input.taskId, "taskId");
    const userId = requireText(input.userId, "userId");
    const agentId = requireText(input.agentId, "agentId");
    const providerId = requireText(input.providerId, "providerId");
    const expectedRevision = requireRevision(input.expectedRevision, "expectedRevision");
    const nowMs = requireTimestamp(input.nowMs, "nowMs");
    const expiresAtMs = requireTimestamp(input.expiresAtMs, "expiresAtMs");
    const token = requireText(input.token, "token", 256);
    if (expiresAtMs <= nowMs || expiresAtMs - nowMs > 3_600_000) {
      throw new RangeError("Recovery lease must expire within one hour");
    }

    const tx = this.#database.transaction(() => {
      const row = this.#database.prepare(
        "SELECT * FROM oar_tasks WHERE task_id=? AND user_id=? AND agent_id=? AND provider_id=?",
      ).get(taskId, userId, agentId, providerId) as TaskRow | undefined;
      if (row === undefined) throw new ConversationConflictError("Task no longer exists for this owner");
      if (row.revision !== expectedRevision) throw new ConversationConflictError("Recovery claim revision is stale");
      const task = this.#decodeTask(row);
      if (
        task.status === "completed" || task.status === "failed" ||
        task.status === "interrupted" || task.phase === "terminal"
      ) {
        throw new ConversationConflictError("Terminal tasks cannot be claimed for recovery");
      }

      const existingLeaseValue = task.checkpoint["recoveryLease"];
      if (existingLeaseValue !== undefined) {
        if (
          existingLeaseValue === null || typeof existingLeaseValue !== "object" ||
          Array.isArray(existingLeaseValue)
        ) {
          throw new ConversationIntegrityError("Recovery lease checkpoint is malformed");
        }
        const existingLease = existingLeaseValue as Readonly<Record<string, JsonValue>>;
        const existingToken = existingLease["token"];
        const existingExpiry = existingLease["expiresAtMs"];
        if (
          typeof existingToken !== "string" ||
          typeof existingExpiry !== "number" ||
          !Number.isSafeInteger(existingExpiry)
        ) {
          throw new ConversationIntegrityError("Recovery lease checkpoint is malformed");
        }
        if (existingExpiry > nowMs) {
          throw new ConversationConflictError("Task is already claimed by another recovery attempt");
        }
      }

      const checkpoint = validateCheckpoint({
        ...task.checkpoint,
        recoveryLease: { token, expiresAtMs },
      }, this.#maxTaskBytes);
      const nextTask = {
        task_id: task.taskId,
        conversation_id: task.conversationId,
        user_id: task.userId,
        agent_id: task.agentId,
        provider_id: task.providerId,
        revision: task.revision + 1,
        status: "running" as const,
        phase: task.phase,
        created_at_ms: task.createdAtMs,
        updated_at_ms: Math.max(task.updatedAtMs, nowMs),
      };
      const cipher = encrypt(this.#encryptionKey, JSON.stringify(checkpoint), taskAad(nextTask));
      const result = this.#database.prepare(
        "UPDATE oar_tasks SET revision=?,status=?,updated_at_ms=?,nonce=?,ciphertext=?,auth_tag=? " +
        "WHERE task_id=? AND user_id=? AND agent_id=? AND provider_id=? AND revision=?",
      ).run(
        nextTask.revision, nextTask.status, nextTask.updated_at_ms,
        cipher.nonce, cipher.ciphertext, cipher.authTag,
        taskId, userId, agentId, providerId, expectedRevision,
      );
      if (result.changes !== 1) throw new ConversationConflictError("Concurrent recovery claim detected");
      return Object.freeze({
        taskId: nextTask.task_id,
        conversationId: nextTask.conversation_id,
        userId: nextTask.user_id,
        agentId: nextTask.agent_id,
        providerId: nextTask.provider_id,
        revision: nextTask.revision,
        status: nextTask.status,
        phase: nextTask.phase,
        createdAtMs: nextTask.created_at_ms,
        updatedAtMs: nextTask.updated_at_ms,
        checkpoint,
      });
    });
    return tx.immediate();
  }

  listRecoverableTasks(scope: TaskReadOptions): readonly StoredTask[] {
    this.#assertOpen();
    const userId = requireText(scope.userId,"userId");
    const agentId = requireText(scope.agentId,"agentId");
    const providerId = scope.providerId === undefined ? undefined : requireText(scope.providerId,"providerId");
    const limit = scope.limit ?? 100;
    if (!Number.isSafeInteger(limit) || limit<1 || limit>MAX_PAGE_SIZE) throw new RangeError("limit must be between 1 and 500");
    const rows=this.#database.prepare("SELECT * FROM oar_tasks WHERE user_id=? AND agent_id=? AND status IN ('running','interrupted','needs-attention') AND (? IS NULL OR provider_id=?) ORDER BY updated_at_ms,task_id LIMIT ?")
      .all(userId,agentId,providerId ?? null,providerId ?? null,limit) as TaskRow[];
    return Object.freeze(rows.map(row=>this.#decodeTask(row)));
  }

  close(): void {
    if(this.#closed)return;
    try{this.#database.close();}finally{this.#encryptionKey.fill(0);this.#closed=true;}
  }

  #decodeConversation(row: ConversationRow): StoredConversation {
    const plaintext=decrypt(this.#encryptionKey,{nonce:row.nonce,ciphertext:row.ciphertext,authTag:row.auth_tag},
      conversationAad(row),this.#maxConversationBytes);
    let parsed:unknown;
    try{parsed=JSON.parse(plaintext);}catch{throw new ConversationIntegrityError("Conversation payload is not valid JSON");}
    const messages=validateMessages(parsed,this.#maxConversationBytes);
    return Object.freeze({conversationId:row.conversation_id,userId:row.user_id,agentId:row.agent_id,providerId:row.provider_id,
      revision:row.revision,createdAtMs:row.created_at_ms,updatedAtMs:row.updated_at_ms,messages});
  }
  #decodeTask(row: TaskRow): StoredTask {
    const plaintext=decrypt(this.#encryptionKey,{nonce:row.nonce,ciphertext:row.ciphertext,authTag:row.auth_tag},
      taskAad(row),this.#maxTaskBytes);
    let parsed:unknown;
    try{parsed=JSON.parse(plaintext);}catch{throw new ConversationIntegrityError("Task checkpoint is not valid JSON");}
    const checkpoint=validateCheckpoint(parsed,this.#maxTaskBytes);
    validateTaskState(row.status,row.phase);
    return Object.freeze({taskId:row.task_id,conversationId:row.conversation_id,userId:row.user_id,agentId:row.agent_id,
      providerId:row.provider_id,revision:row.revision,status:row.status,phase:row.phase,
      createdAtMs:row.created_at_ms,updatedAtMs:row.updated_at_ms,checkpoint});
  }
  #validateIdentity(value: ConversationIdentity): ConversationIdentity {
    return Object.freeze({conversationId:requireText(value.conversationId,"conversationId"),
      userId:requireText(value.userId,"userId"),agentId:requireText(value.agentId,"agentId"),
      providerId:requireText(value.providerId,"providerId")});
  }
  #isConstraint(error: unknown): boolean {
    return error instanceof Error && error.message.toLowerCase().includes("constraint");
  }
  #assertOpen(): void {
    if(this.#closed||!this.#database.open)throw new Error("Conversation store is closed");
  }
}
