# ADR-0011: Add a Host-Owned Tool Registry and Policy-Gated Executor

- Status: Accepted
- Date: 2026-12-03

## Context

A policy decision must be connected to a concrete dispatch boundary. Tool schemas, handler identities, and capabilities cannot be accepted from model-generated definitions. Execution also must not read the original mutable model argument object after authorization.

## Decision

- Define tools only through host-owned registrations containing a tool identifier, action, capability, JSON Schema input contract, and trusted in-process handler.
- Validate identifiers and reject duplicate tool/action registrations.
- Compile synchronous JSON Schemas using exact-pinned Ajv 8.20.0 in strict mode.
- Disable coercion, property removal, default insertion, and format evaluation. Reject asynchronous schemas and require an object root schema.
- Canonicalize and deep-freeze argument JSON, enforce a 64 KiB default input bound, validate the detached snapshot, and pass only the policy decision's immutable authorizedAction.parameters to the handler.
- Build the policy request's capability from the host-owned tool registration; never accept capability or risk values from model arguments.
- Write a metadata-only authorization audit event before handler dispatch. If the audit sink fails, do not dispatch.
- Bound canonical JSON results to 64 KiB by default. Do not expose handler exception messages or raw arguments in results or audit events.
- Use an in-memory audit sink for development and tests only.
- Keep process execution outside ToolExecutor itself. Any host handler that needs a child process must use a separately reviewed platform sandbox adapter. Do not execute a shell, arbitrary script, hook, or MCP child process directly on the host.

## Consequences

- Tool calls have a schema and policy boundary before they reach trusted host handlers.
- Sensitive actions still require the policy engine's host-issued, parameter-bound approval.
- The executor uses immutable authorized snapshots and never dispatches original caller-owned arguments.
- Audit writes fail closed before handler dispatch, but the current in-memory sink is neither durable nor tamper-proof.
- A handler can still access host resources; only reviewed trusted handlers may be registered.
- Cancellation is cooperative for in-process handlers.
- A separate OS sandbox is required before running untrusted scripts or external processes.

## Validation

Tests cover schema validation, additional-property rejection, immutable dispatch parameters, unregistered policy denial, sensitive approvals, write-ahead audit failure, completion-audit uncertainty, sanitized handler failures, byte limits, cancellation, duplicate registration, asynchronous schema rejection, and Proxy input rejection.


## Follow-up through ADR-0013

ADR-0013 adds a Linux Bubblewrap/cgroup-v2 backend and a host-bound command handler adapter. This does not change the ToolExecutor's trust contract: the handler is host-registered, but the child process must be launched through the sandbox, with a fixed host executable and host-resolved workspace ID. Windows/macOS process execution remains unsupported.
