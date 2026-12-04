# ADR-0027: Anchor Runtime Audit History Outside SQLite

- Status: Accepted
- Date: 2026-12-04

## Context

SqliteRuntimeStore authenticates its append-only metadata event chain with an external HMAC key. This detects modification and reordering but cannot distinguish the current database from an older, internally valid backup. Tool execution must fail closed when the local audit history is behind the host's last accepted checkpoint.

## Decision

- Add a host-owned `ExternalAuditCheckpointStore` with authenticated linearizable/read-after-write `read` and atomic compare-and-advance operations.
- Bind a stable, unique `auditCheckpointId` to one runtime audit history.
- Store only the monotonically increasing sequence and event hash outside SQLite. The checkpoint service must be in a separate backup/restore trust domain.
- On every audit append, verify that the external head is an ancestor of the local chain before the SQLite write, then advance it after the local transaction commits.
- Expose `verifyExternalAuditCheckpoint()` for host startup verification, `readAuditEventsWithExternalCheckpoint()` for guarded audit reads, and `readLocalAuditCheckpoint()` for explicit first-time enrollment of an existing authoritative history.
- Treat an external head ahead of local SQLite, a same-sequence hash mismatch, malformed metadata, a non-ancestor checkpoint, or checkpoint service failure as an integrity error.
- Permit automatic genesis enrollment only for an empty database. A non-empty database without an anchor requires explicit host-controlled enrollment; it is never silently re-enrolled.
- If SQLite commits but external advancement fails, return an uncertain append failure; do not dispatch a tool handler. A later startup may reconcile an external head that is behind the authenticated local chain.

## Consequences

Local database rollback to an older valid HMAC snapshot is detectable once the external checkpoint is enrolled and protected. The core does not select or implement a remote KMS/TPM/WORM provider; the host supplies durable checkpoint custody and atomic compare-and-advance semantics. Deployments that omit the external checkpoint retain local tamper evidence only and must not claim anti-rollback protection.
