# SQLite Runtime Event Journal v1

## Purpose and scope

SqliteRuntimeEventJournal is an optional durable implementation of RuntimeEventJournal. It persists a small, fixed set of runtime lifecycle events so a host can inspect sessions after restart. It is not a transcript store, a memory engine, or a tool-execution audit sink.

Use a dedicated database file. Do not point it at the database used by SqliteRuntimeStore: both classes own independent SQLite schema versions and migrations.

## Data contract

Only these event types are accepted:

| Event | Persisted metadata |
|---|---|
| run.started | Input character count; whether a system instruction was supplied |
| provider.requested | Message count |
| provider.responded | Output character count; provider finish reason; proposed tool-call count |
| run.completed | Duration; output character count |
| run.failed | A known runtime failure code |

The event validator enforces exact keys and primitive types for each event. It rejects additional fields, free-form prompt/output text, tool arguments, credential values, custom prototypes, NUL-containing identifiers, empty identifiers, and unsupported failure codes. User IDs accept the same non-blank Unicode and whitespace-bearing values as AgentRuntime; they are bound as SQLite parameters and are not interpolated into SQL. Other internal identifiers are bounded to 256 characters. The JOURNAL_FAILURE code distinguishes persistence errors from provider failures.

The single-turn state machine is:

run.started -> provider.requested -> provider.responded -> run.completed

A run may transition to run.failed from run.started, provider.requested, or provider.responded. Completed and failed sessions are terminal. Session, user, agent, and provider identities cannot change within a session. A summary marked running means no terminal event was durably recorded; after a process restart, the host must treat it as potentially interrupted, not proof that work is still executing.

## Integrity and storage

- Supply eventKey as at least 32 random bytes from an OS keystore or external secret manager.
- Keep eventKey outside the database directory and distinct from approval and tool-audit keys.
- The event stream is globally sequenced and HMAC chained with domain-separated event and head formats.
- SQLite transactions use BEGIN IMMEDIATE semantics for event append and state validation.
- Exactly two verified append-only triggers protect event rows; unrecognized triggers on the event or head tables cause the journal to fail closed.
- Append checks that the event insert and authenticated head update each change exactly one row; an unexpected schema object or row-count mismatch aborts the transaction.
- On open, the implementation verifies sequence continuity, previous hashes, event HMACs, head authentication, event metadata schema, and session transitions.
- Before every append, the implementation re-verifies the complete chain inside the same immediate write transaction. This prevents an already-open writer from extending a journal that was modified externally after startup.
- On reads, integrity verification and the subsequent event/session query execute inside one SQLite deferred read transaction, so both observe the same database snapshot and cannot be separated by an external writer's commit.
- The constructor rejects paths with leading/trailing whitespace before filesystem access because the SQLite driver normalizes its filename argument. Busy timeouts must be within the driver-supported signed 32-bit range.
- An initialized schema with a missing authenticated head is treated as corruption, even when its event table is empty; only a genuinely new schema may create a genesis head.
- On POSIX systems, the parent directory must be owned by the effective runtime user and grant no group/other permissions; the database file is created with mode 0600.

The local HMAC chain detects modification, reordering, truncation, and wrong-key use when the chain is verified. It cannot detect replacement with an older, internally valid database backup unless a trusted external monotonic checkpoint is maintained. Key rotation and checkpoint anchoring are not part of v1.

## Usage

\`\`\`ts
import { SqliteRuntimeEventJournal, AgentRuntime } from "open-agent-runtime";

const journal = new SqliteRuntimeEventJournal({
  databasePath: "/var/lib/oar/session-events.sqlite",
  eventKey: eventKeyFromHostKeystore,
});

const runtime = new AgentRuntime({
  provider,
  journal,
});

try {
  await runtime.run({ userId: "host-user-id", input: "Example request" });
} finally {
  journal.close();
}
\`\`\`

The host must keep the journal open for the lifetime of the runtime and close it during shutdown. If verification fails, initialization fails closed. The in-memory journal remains available when durable history is not required.

## Explicit limitations

- The runtime still executes one provider turn per AgentRuntime.run call.
- The journal does not retain message content, so it cannot reconstruct a conversation or resume a provider response.
- No automatic retention, export, key rotation, or remote checkpoint service is provided.
- Full-chain verification before every append and read is O(n) in retained event count. This deliberately favors fail-closed integrity over append throughput in v1; benchmark before adding checkpointing or compaction, and preserve verifiability if those are introduced.
