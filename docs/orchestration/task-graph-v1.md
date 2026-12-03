# Task Graph Orchestration v1

## Execution contract

The host submits a DAG containing a unique graph ID and uniquely identified nodes. Every node has a JSON input snapshot and an explicit dependency list. The complete graph is validated and cycle-checked before the scheduler creates a workspace or runs code.

Ready nodes run up to the configured concurrency ceiling. Each attempt receives a distinct private workspace. The model-facing execution context receives an opaque workspace ID, not a host filesystem path. A workspace manager must enforce owner-only permissions and must never return a workspace for another active attempt.

## Review and integration

Each node result is converted to bounded immutable JSON and passed to an independent reviewer. A rejected candidate is not made available to dependent nodes. A node marked for promotion uses a host-owned promoter after approval. The scheduler treats promotion exceptions as uncertain side effects and does not retry them automatically.

## Recovery and audit

Retries are disabled unless the host supplies an explicit retry policy. A retry uses a new workspace. The SQLite journal records graph and node lifecycle metadata with a global HMAC chain and append-only triggers. It does not store inputs, outputs, prompts, tool arguments, or workspace paths.

The initial scheduler runs inside one process. The journal supports post-restart lifecycle inspection, but the scheduler does not yet reconstruct in-flight graphs or encrypted node outputs after process restart. Such runs require host reconciliation rather than blind replay.

## Resource controls

The scheduler has explicit limits for graph node count, node input bytes, node output bytes, total output bytes, execution time, concurrency, and attempt count. Cancellation is propagated through AbortSignal. A node whose workspace cannot be removed, whose promotion result is uncertain, or whose lifecycle event cannot be recorded becomes needs-attention; dependent nodes are blocked.
