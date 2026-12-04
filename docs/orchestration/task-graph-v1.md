# Task Graph Orchestration v1

## Execution contract

The host submits a DAG containing a unique graph ID and uniquely identified nodes. Every node has a JSON input snapshot and an explicit dependency list. The complete graph is validated and cycle-checked before the scheduler creates a workspace or runs code.

Ready nodes run up to the configured concurrency ceiling. Each attempt receives a distinct private workspace. The model-facing execution context receives a scheduler-issued opaque workspace ID, not a host filesystem path. The scheduler journals `node.started` with that ID before it asks the host workspace manager to create the directory. This order lets recovery clean the intended directory even if the process exits during workspace creation.

## Review and integration

Each node result is converted to bounded immutable JSON and passed to an independent reviewer. A rejected candidate is not made available to dependent nodes. A node marked for promotion uses a host-owned promoter after approval. Promotion exceptions are treated as uncertain side effects and are never automatically retried.

Retries are disabled unless the host supplies an explicit retry policy. A retry uses a new attempt number and a fresh workspace. The scheduler bounds graph size, node input/output bytes, total output bytes, wall-clock duration, concurrency, and attempt count.

## Durable recovery mode

Pass the same `SqliteTaskGraphJournal` instance as `recoveryStore` (and optionally `journal`) to `TaskGraphScheduler`. Construct the store with two stable, externally managed keys:

- `journalKey`: at least 256 bits for the append-only HMAC event chain and fencing-lease MACs.
- `recoveryEncryptionKey`: exactly 256 bits for AES-256-GCM graph and node-output checkpoints. It must be distinct from the journal key.

Neither key is stored in the SQLite database. They must be available after restart from an OS keystore or another trusted secret manager. Losing either key intentionally makes recovery fail closed.

Recovery storage is bounded independently of host configuration: one encrypted graph snapshot is limited to 32 MiB, one node output to 16 MiB, aggregate graph snapshots to 128 MiB per database, aggregate encrypted outputs to 128 MiB per database, and the database may contain at most 1,024 recovery graphs. The scheduler rejects recovery configurations whose per-node or per-graph output budgets exceed these ceilings. Full integrity verification checks the bounds before materializing encrypted payloads.

The store writes a canonical graph snapshot encrypted with AES-256-GCM. Its SHA-256 digest is bound into the authenticated `graph.started` event. Each successfully reviewed node output is encrypted and inserted in the same SQLite transaction that appends `node.completed`; the event binds the output digest, attempt, and canonical output byte count. Graph snapshots and output checkpoints are immutable. Integrity checks verify the HMAC event chain, encrypted payload authentication, digest bindings, event-to-row metadata, and lease MACs.

A durable lease contains an owner ID, monotonically increasing fencing token, expiry, and HMAC. The scheduler renews the lease while it runs. Every event append and output checkpoint is accepted only from the current owner/token while the database lease is unexpired. When a new process claims an expired lease, the token is incremented atomically, fencing writes from the former process.

Example wiring:

```ts
const recoveryStore = new SqliteTaskGraphJournal({
  databasePath: "/var/lib/oar/task-graphs.sqlite",
  journalKey: loadExternalJournalKey(),
  recoveryEncryptionKey: loadExternalRecoveryEncryptionKey(),
});

const scheduler = new TaskGraphScheduler({
  workspaceManager,
  journal: recoveryStore,
  recoveryStore,
  execute,
  review,
  maxParallel: 4,
  maxTotalRuntimeMs: 60_000,
  maxNodeOutputBytes: 256 * 1024,
  maxTotalOutputBytes: 2 * 1024 * 1024,
});

// Initial execution:
const firstResult = await scheduler.run(graph);

// On a later process start, after reopening the same database with the same keys:
const resumedResult = await scheduler.resume(graph.id);
```

### Recovery policy

- Completed nodes are restored from authenticated encrypted outputs; they are not executed again.
- Pending nodes may continue only when every dependency is completed.
- A node with `node.started` but no durable `node.completed` when the previous process disappears becomes `needs-attention` with `PROCESS_RESTARTED_DURING_EXECUTION`. It is never replayed automatically because an external side effect may already have happened.
- The old attempt's opaque workspace ID is passed to `TaskWorkspaceManager.disposeOrphaned`. The filesystem manager removes that exact private directory without following symlinks. A custom manager must implement equivalent safe cleanup.
- Dependants of failed, rejected, cancelled, blocked, or needs-attention nodes remain blocked. With `failFast: false`, independent pending branches can still finish; with the default `failFast: true`, recovered unfinished states stop new work.
- A terminal completed or cancelled graph cannot be resumed. Failed/needs-attention graph epochs may be reopened to continue independent pending branches, but their failed/uncertain nodes are preserved and never silently reset.
- A lease loss aborts the active signal and prevents subsequent journal writes. Hosts must propagate cancellation to external work and use idempotency keys or manual reconciliation for actions whose result may be uncertain.

## Scope and limitations

Durable recovery is designed for multiple OAR processes sharing a local SQLite database on one host. It is not a distributed multi-host scheduler and must not rely on a network filesystem with unverified SQLite locking semantics. The journal does not make an external action transactional: a process can lose its lease after an executor has already caused an external side effect. Such a node remains needs-attention instead of being replayed. The host supplies workspace cleanup, provider cancellation, external idempotency, key custody, and operator reconciliation.
