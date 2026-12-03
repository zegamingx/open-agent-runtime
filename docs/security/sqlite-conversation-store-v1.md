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
- A failed or interrupted tool-dispatching run is surfaced as needs-attention. The runtime never automatically replays that dispatch; the host must reconcile the request ID against the durable tool audit before deciding what to do.
- A task recorded in tool-dispatching has an uncertain side-effect outcome after a process crash. It must not be replayed automatically until the host reconciles the request ID with durable tool audit and, where necessary, a human confirms the outcome.
- `assessTaskRecovery` is a pure classification function. It requires audit events read through an integrity-verifying audit reader; an unverified empty audit list is never proof of non-dispatch. Provider-pending and tool-pending are classified as safe to resume, awaiting-provider as a provider retry that may duplicate cost, and tool-dispatching as safe to dispatch only when the verified audit chain contains no matching authorization event. Authorization without completion, execution without a persisted result, or inconsistent audit sequences require manual reconciliation. This function does not itself resume or dispatch work.
- AEAD detects row tampering and scope substitution, but a database-only attacker can restore an older valid database backup. Detecting rollback requires an external monotonic checkpoint.
- The host must protect and back up the encryption key separately from the database. Key loss makes encrypted records unrecoverable.

## Data handling

- Provider continuation items may contain private reasoning or provider response state. They are encrypted if deliberately persisted in conversation messages; they are never written to the metadata-only event journal.
- Tool outputs are stored only when deliberately included in a checkpoint. Handlers must redact secrets and unnecessary personal data before returning results.
- This store provides local persistence, not authorization by itself. Every read is scoped to user and agent identity.
