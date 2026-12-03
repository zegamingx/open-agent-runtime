# ADR-0014: Persist Runtime Lifecycle Events in a Separate SQLite Journal

- Status: Accepted
- Date: 2026-12-03

## Context

The initial single-turn AgentRuntime records lifecycle metadata in an in-memory journal. Process restarts therefore erase the run history, making post-run inspection and reliable session status queries impossible. The runtime must not solve this by writing prompts, assistant output, tool arguments, or credentials into ordinary event storage.

The existing SqliteRuntimeStore has its own schema version and owns approval-consumption and tool-audit semantics. Sharing its database file with another independently versioned store would make migrations unsafe.

## Decision

- Add an optional SqliteRuntimeEventJournal implementing the existing RuntimeEventJournal contract.
- Use a dedicated SQLite database file, separate from SqliteRuntimeStore, because the stores own independent schema migrations.
- Authenticate the append-only event chain with a dedicated, stable 256-bit key supplied by a host keystore or external secret manager. Do not store the key beside the database or reuse approval/audit keys.
- Persist only the five currently defined lifecycle event types and their fixed metadata fields. Reject unknown event types, extra metadata keys, free-form content, unsupported failure codes, and invalid transitions.
- Enforce a single-turn session state machine and immutable user, agent, and provider identity inside an immediate SQLite transaction. User IDs preserve the runtime's non-blank Unicode/whitespace contract; NUL is rejected consistently.
- Use HMAC-SHA-256 with domain-separated event and head values, verified append-only triggers, exact insert/update row-count checks, private database permissions, and full chain verification on open, before every append (inside its write transaction), and inside the same read snapshot as each read query.
- Classify journal write failures with JOURNAL_FAILURE. Preserve both the original run failure and terminal journal failure if both occur.
- Keep InMemoryEventJournal as the zero-dependency option for ephemeral tests and applications.
- Do not persist prompts, assistant responses, conversation transcripts, tool arguments, secrets, or approval tokens. This journal is not a conversation-restoration mechanism.

## Consequences

- Applications can inspect session lifecycle and recover terminal/running status after a process restart without retaining model content.
- Session event history is durable and tamper-evident while the external key remains protected. Restoring an older valid database backup cannot be detected without an external monotonic checkpoint. A running summary after process restart means the last durable event was non-terminal; it does not prove a worker is still alive.
- The first version performs full integrity verification on open, before each append, and before read APIs. This is O(n) per operation and may require checkpointing or indexed verification in a later measured revision.
- A dedicated database file and a third independent external key are additional host configuration requirements.
- The runtime remains single-turn. Multi-turn conversation state, transcript encryption, and recovery/resumption are not implemented by this decision.
