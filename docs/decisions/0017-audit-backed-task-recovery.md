# ADR-0017: Audit-Backed Task Recovery Assessment

- Status: Accepted
- Date: 2026-12-03

## Context

A task checkpoint in tool-dispatching is written immediately before ToolExecutor is called. A process can stop before the executor's durable authorization event, after authorization but before the handler, during a side effect, or after execution audit but before the tool result is checkpointed. Retrying all such tasks would risk duplicate side effects.

## Decision

- Recovery assessment is a pure operation and never invokes providers or tools.
- The caller supplies audit events from a reader that has verified the complete append-only HMAC chain. An unverified empty list is not evidence that dispatch did not start.
- provider-pending and tool-pending phases are safe to resume because no tool dispatch is in flight in those checkpoints.
- awaiting-provider is classified separately: retrying the provider may duplicate provider cost, but it does not imply a tool side effect.
- For tool-dispatching, match the active request ID and the full owner/tool/action identity against the verified audit chain.
- If no matching authorization event exists, the dispatch has not crossed ToolExecutor's write-ahead audit boundary and is safe to dispatch.
- If authorization exists without completion, or execution is audited without a persisted tool result, require manual reconciliation. Never replay automatically.
- Unexpected audit sequences fail closed to manual reconciliation.

## Consequences

- Recovery decisions are explicit, testable, and independent from provider SDKs.
- This is an assessment API, not automatic task resume. The host still owns the resume operation and must preserve task revision checks, budgets, cancellation, and authorization.
