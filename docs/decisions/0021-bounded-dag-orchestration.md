# ADR-0021: Bounded DAG Orchestration with Isolated Workspaces and Review Gates

- Status: Accepted
- Date: 2026-12-04

## Context

The runtime needs task decomposition without granting parallel workers shared write access or allowing candidate outputs to enter downstream context before validation. Concurrency, retries, cancellation, and resource use must remain bounded and controlled by the host.

## Decision

- Validate the complete task graph, dependency references, and acyclicity before executing any node.
- Snapshot every node input as bounded immutable JSON.
- Schedule only nodes whose dependencies completed successfully.
- Bound concurrent nodes, total runtime, per-node input/output bytes, total output bytes, and attempts.
- Create a unique private workspace for each attempt. Pass only the opaque workspace ID to task code; keep path resolution in trusted host code.
- Require an independent reviewer for every node output. Downstream nodes receive only reviewed outputs.
- Keep promotion in a separate host-owned adapter. A failed or uncertain promotion is never automatically retried.
- Disable retries unless a trusted host policy explicitly opts in. A retry receives a fresh workspace.
- Persist metadata-only graph lifecycle events to a dedicated SQLite HMAC journal. The external key is not stored with the database; event rows are append-only and verify sequence, HMAC chain, head, and indexed metadata.
- Treat failed cleanup, failed durable journaling, and uncertain promotion as needs-attention and block dependants.

## Consequences

- Independent DAG branches can run concurrently without sharing mutable workspace directories.
- The core does not decide that an action is safe to retry; the host retains that policy.
- The initial scheduler is single-process. Distributed leases and encrypted restart reconstruction for node outputs remain future work.
- The journal intentionally excludes task input, model output, tool arguments, and filesystem paths. It is an audit trail, not a resumable payload store.
