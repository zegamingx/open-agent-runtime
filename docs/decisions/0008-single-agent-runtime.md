# ADR-0008: Start with a Single-Turn Provider-Neutral Runtime

- Status: Accepted
- Date: 2026-12-03

## Context

The architecture requires a working agent runtime before multi-agent orchestration, persistent memory, or self-evolving skills can be built. Early execution must not imply that model-generated tool calls can safely perform side effects before the security execution boundary is complete.

## Decision

- Define provider-neutral message, request, response, and tool-proposal contracts in the core source tree.
- Implement an initial single-turn AgentRuntime that invokes an injected ModelProvider.
- Enforce bounded input and output sizes, validate provider response shapes, propagate AbortSignal, and return immutable result/message containers.
- Bind an agent identity in trusted runtime configuration rather than accepting it from model output.
- Write metadata-only lifecycle events to an in-memory journal. Do not persist prompts, model output, raw tool arguments, or secrets in this journal.
- Reject provider responses containing proposed tool calls until a separately reviewed executor can revalidate authorization and enforce OS isolation.
- Keep provider SDKs outside core runtime contracts.

## Consequences

- The runtime can be tested without a paid provider or external service by injecting a deterministic test provider.
- The project has a genuine provider integration seam but does not yet ship a live provider adapter.
- Sessions and events are process-local and non-durable in this milestone.
- Tool execution, multi-turn retries, and conversation restoration remain future work.
- Returning an agent response is distinct from successfully executing a requested external action.
