# ADR-0018: Resumable runtime tasks

## Status

Accepted.

## Context

Encrypted conversation and task checkpoints made process recovery inspectable, but a classifier alone did not restore execution. A correct resume path must preserve the exact message history, counters, tool-call ordering, provider continuation items, owner identity, and side-effect boundary. It must not replay a tool whose authorization may already have reached a handler, and concurrent recovery attempts must not both take ownership.

## Decision

- `AgentRuntime.resumeTask(taskId, options)` loads conversation and task data under the requested user, configured agent, and configured provider identity.
- The runtime validates checkpoint schema/counters, the stored assistant tool-call batch, already-persisted tool results, and the next tool index before doing work.
- `provider-pending` continues from the persisted message sequence. `tool-pending` continues at the stored index, preserving completed tool outputs.
- `tool-dispatching` requires an integrity-verifying `RecoveryAuditReader`. A verified pre-authorization history permits redispatch using the original request ID. Any authorization or execution uncertainty remains manual reconciliation.
- Every active run receives an encrypted lease when its task is created and renews it on each checkpoint. SQLite task-revision compare-and-swap claims an expired recovery lease; a live lease prevents resume from taking over an in-flight provider/tool operation. The lease is encrypted as part of the task checkpoint and can be reclaimed after expiry.
- `SqliteRuntimeStore` rejects a second `authorized` event for the same request ID. This makes the write-ahead audit boundary an idempotency fence if an older process and a recovered runtime race.
- `awaiting-provider` is not retried implicitly; callers must explicitly set `retryProvider: true` because provider completion/cost may be uncertain. Each retry consumes another provider-turn budget unit, keeping repeated crash/retry cycles bounded.
- Terminal tasks and malformed, unverified, or mismatched states fail closed.

## Consequences

Recovery can continue safe provider/tool phases after process restart without re-running completed tool calls. Provider retry remains an explicit at-least-once operation. Tool execution is protected by both audit assessment and request-ID authorization uniqueness, but a tool whose authorization is already recorded still requires reconciliation rather than replay. The host remains responsible for supplying stable encryption/audit keys and the same durable audit reader used by ToolExecutor.

## Verification

Integration tests cover partially completed batches, same-request-ID dispatch recovery, explicit provider retry, atomic recovery claims, and duplicate authorization rejection. Provider live integration remains a separate milestone acceptance requirement.
