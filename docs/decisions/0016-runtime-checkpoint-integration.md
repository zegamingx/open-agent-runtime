# ADR-0016: Integrate Encrypted Checkpoints at Runtime Boundaries

- Status: Accepted
- Date: 2026-12-03

## Context

The runtime already has a provider-neutral execution loop and a separately encrypted SQLite conversation/task store. Persisting only after a run would not make side effects recoverable: a process can stop after a tool handler starts but before its outcome is recorded.

## Decision

- Keep persistence optional and host-owned. The host supplies an initialized SqliteConversationStore and its encryption key; AgentRuntime never creates, derives, or stores the key.
- Persist conversation messages and task state together using the store's optimistic, atomic dual-row checkpoint.
- Write an awaiting-provider checkpoint before calling a model provider.
- Persist the assistant tool-call proposal as tool-pending before any handler is invoked.
- Write a tool-dispatching checkpoint with a host-generated request ID immediately before dispatch.
- Persist each verified tool result before progressing to the next call or provider turn.
- Mark an in-flight tool dispatch as needs-attention on failure. Never automatically repeat a tool whose outcome may be uncertain.
- Expose running, interrupted, and needs-attention tasks through owner-scoped recovery inspection.

## Consequences

- Encrypted transcript and task state survive process restarts without placing private content in the metadata-only event journal.
- A host can distinguish work waiting for a provider, pending tool dispatch, and an uncertain side effect.
- Automatic task resume and audit-backed reconciliation remain separate work. The runtime does not claim that a checkpoint alone makes a side effect idempotent.
