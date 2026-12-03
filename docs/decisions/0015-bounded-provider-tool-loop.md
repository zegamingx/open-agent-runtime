# ADR-0015: Bounded Provider Tool Loop

- Status: Accepted
- Date: 2026-12-03

## Context

The first AgentRuntime performed one provider request and rejected every tool proposal. ToolRegistry and ToolExecutor already provided host-owned schemas, default-deny authorization, parameter-bound approval, trusted handlers, and metadata-only audit, but runtime did not connect those contracts. The Responses adapter lacked function-call and tool-result history for stateless continuation.

## Decision

- Add a bounded provider-neutral loop. Tool calls are dispatched sequentially and only through a host-supplied ToolExecutor.
- Expose tool definitions derived from host registrations. Never expose handlers, capability policy, approval references, or mutable schema internals.
- Deep-freeze host schemas before exposing them to provider adapters.
- Normalize proposed calls into immutable JSON snapshots; reject malformed identities, extra fields, duplicate call IDs, and non-JSON arguments.
- Bound provider turns, calls per turn, total calls, argument bytes, accumulated context characters, and cumulative assistant output characters.
- Permit an optional host approval resolver to return an already-issued token only after authenticated host approval. Model output cannot supply or mint approval references.
- Send bounded JSON results as correlated tool messages and treat tool output as untrusted data.
- Stop on failed or uncertain side-effect outcomes; never ask the provider to blindly retry them.
- Extend provider-neutral messages with assistant tool-call history, tool-result messages, and opaque transient provider continuation data.
- The Responses adapter replays complete prior output items for stateless store=false continuation, including reasoning items, and appends function_call_output items correlated by call_id. Provider function names and schemas are host-derived; strict=false is explicit because host-side schema validation is authoritative.
- Permit repeated provider.requested/provider.responded pairs within one run. The runtime journal remains metadata-only; detailed tool audit stays in the separate authenticated audit store.

## Consequences

- Provider adapters can request registered host tools and receive correlated results without bypassing the security engine.
- Parallel tool execution and automatic retries remain deferred.
- ToolExecutor is not an OS sandbox. Any process, script, hook, or MCP-server execution still requires a supported sandbox adapter.
- Provider continuation items exist only in memory for the active run and are excluded from journal records and public run results.
- This decision does not provide multi-run conversation restoration, durable task state, crash recovery, or provider resume after process restart.
- Live provider integration and end-to-end sandbox verification remain outstanding.
