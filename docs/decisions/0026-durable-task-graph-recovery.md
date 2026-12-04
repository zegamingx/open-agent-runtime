# ADR-0026: Durable Single-Host Task Graph Recovery

- Status: Accepted
- Date: 2026-12-04

## Context

The initial DAG scheduler persists lifecycle metadata but cannot reconstruct completed dependency outputs after process restart. Replaying a node whose external side effect may already have occurred is unsafe. Recovery also needs to prevent two processes from concurrently owning the same graph and fencing writes from a former owner.

## Decision

- Add an optional recovery mode to `SqliteTaskGraphJournal`. The host provides a separate external 256-bit AES-256-GCM key; it is never stored with the database and must differ from the HMAC journal key.
- Persist immutable canonical graph snapshots and per-node output checkpoints. Bind graph/output SHA-256 digests, attempt numbers, and output byte counts to HMAC-authenticated lifecycle events. Bound graph snapshots to 32 MiB, each output to 16 MiB, aggregate graph snapshots to 128 MiB per database, aggregate encrypted outputs to 128 MiB per database, and recovery graphs to 1,024 per database.
- Commit an encrypted node output and its `node.completed` event in one SQLite transaction.
- Add owner/expiry leases with monotonically increasing fencing tokens. Authenticate each lease row with the external HMAC journal key and verify ownership/fencing on every write.
- Write `node.started` with a scheduler-issued workspace ID before creating the private workspace directory.
- Add `TaskGraphScheduler.resume(graphId)`. Restore completed outputs, claim an expired lease, clean the prior attempt's private workspace through the host manager, and schedule only pending nodes whose dependencies completed.
- Treat a node that was running at process loss as needs-attention. Never reset it to pending or automatically replay it; dependants remain blocked. Allow independent pending branches to continue only when the host opts out of fail-fast.
- Reject terminal completed/cancelled graphs from resume. Preserve failed and needs-attention node states across recovery epochs.

## Consequences

Completed DAG work can be restored across process restarts when the same local database and both external keys are available. Stale scheduler writes are fenced after lease expiry. This design provides single-host cross-process recovery, not distributed multi-host coordination. SQLite and the event journal cannot roll back or prove the outcome of an external side effect; uncertain in-flight nodes require host/operator reconciliation.
