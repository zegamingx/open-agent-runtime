# SQLite Conversation and Task Store v1

SqliteConversationStore is the content-bearing persistence boundary. It is separate from SqliteRuntimeEventJournal (metadata-only lifecycle events) and SqliteRuntimeStore (approvals and tool audit).

## Encryption and storage

- Conversation messages and task checkpoints use AES-256-GCM.
- The caller supplies an exact 32-byte stable key from an OS keystore or external secret manager. The key is never stored in SQLite and is zeroed in process memory on close.
- Each row uses a fresh 96-bit nonce and a 128-bit authentication tag.
- Row identity, user/agent/provider scope, revision, lifecycle state, and timestamps are authenticated as AEAD associated data. Copying ciphertext to another owner, conversation, revision, or lifecycle state fails authentication.
- SQLite uses WAL, synchronous FULL, trusted_schema OFF, secure_delete ON, strict tables, foreign keys, and private POSIX database permissions.
- Conversation and task state checkpoints share one immediate transaction and optimistic revision checks. A stale writer cannot silently overwrite a newer checkpoint.
- Conversation history, task checkpoint payloads, and recovery query counts are bounded.

## Recovery semantics and limitations

- listRecoverableTasks returns running, interrupted, and needs-attention tasks only within the requested user and agent scope. The task phase distinguishes provider-pending, tool-pending, tool-dispatching, and awaiting-provider checkpoints.
- When AgentRuntime persistence is enabled, the runtime writes a checkpoint before every provider request and tool dispatch, and after each completed tool result. Conversation and task revisions advance atomically.
- `AgentRuntime.resumeTask` reloads the owner-scoped encrypted conversation and checkpoint, validates stored tool calls/results against the next-tool index, then continues the bounded provider/tool loop without re-running persisted tool results.
- Each active run receives an encrypted lease at task creation and renews it on every checkpoint. Recovery claims use task-revision compare-and-swap; a live lease blocks another runtime from taking over an in-flight provider/tool operation, while expired leases can be reclaimed.
- For `tool-dispatching`, the runtime reads the complete audit chain through the supplied `RecoveryAuditReader`. Only an integrity-verified history with no authorization/execution event (or only pre-authorization outcomes) permits dispatch, and the original request ID is reused.
- `SqliteRuntimeStore` enforces at most one write-ahead `authorized` audit event per request ID. This is the final idempotency guard if a recovered process races an earlier process at the tool boundary.
- `awaiting-provider` requires explicit `retryProvider: true`, because the previous request may have completed and retrying can incur duplicate provider cost. Authorization without a persisted result, audit-integrity failure, identity mismatch, and invalid checkpoint state require manual reconciliation.
- `assessTaskRecovery` remains a pure assessment API. It never dispatches tools or invokes a provider.
- AEAD detects row tampering and scope substitution, but a database-only attacker can restore an older valid database backup. Detecting rollback requires an external monotonic checkpoint.
- The host must protect and back up the encryption key separately from the database. Key loss makes encrypted records unrecoverable.

## Data handling

- Provider continuation items may contain private reasoning or provider response state. They are encrypted if deliberately persisted in conversation messages; they are never written to the metadata-only event journal.
- Tool outputs are stored only when deliberately included in a checkpoint. Handlers must redact secrets and unnecessary personal data before returning results.
- This store provides local persistence, not authorization by itself. Every read is scoped to user and agent identity.
