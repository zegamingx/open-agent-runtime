# Tool Policy Prototype v1

## Scope

The TypeScript policy module provides a deterministic decision point before any tool adapter is invoked. It is not a tool executor, durable approval service, sandbox, or operating-system security boundary.

## Policy definition

Each registered action is identified by toolId and action and declares:
- required capability: read, write-nonsensitive, write-sensitive, execute, or network;
- risk: routine or sensitive;
- optional allowlist of agent identities.

Duplicate tool/action registrations and unsupported capability/risk values are rejected. Unregistered actions are denied.

## Authorization sequence

1. Validate request identity fields.
2. Look up the exact tool/action policy.
3. Require the request capability to match the registered capability.
4. Enforce the optional agent allowlist.
5. Accept only finite, acyclic JSON parameters made of plain objects and arrays.
6. For routine actions, deny unexpected approval references and otherwise return allow.
7. For sensitive actions, return approval-required unless a host-issued approval reference is supplied.
8. Consume approval only when user, agent, tool, action, capability, expiry, and canonicalized parameters match exactly.
9. Mark the approval consumed before returning allow, preventing replay in the same runtime isolate.
10. Return a deeply frozen authorizedAction snapshot containing the exact identity, tool, action, capability, and parameter values that passed authorization.

## Approval ownership

Only trusted host code may call ApprovalLedger.issue(). Model output, skill text, retrieved documents, tool descriptions, and agents must never create approvals. The approval reference must not be exposed as a general model capability.

The initial ledger is in-memory and scoped to one runtime process. Production requires durable storage, an authenticated approval UI, concurrency control across runtime instances, expiry cleanup, and an auditable approval event.

## Audit data

Audit events include request and identity metadata, tool/action identifiers, a decision code, and timestamp. They exclude raw parameters and parameter digests.

## Required follow-up before execution

- Add JSON Schema or equivalent validation for every registered action.
- Add a tool executor that revalidates policy at the side-effect boundary.
- Implement OS-enforced process isolation with filesystem and network controls.
- Add resource limits and cancellation.
- Persist append-only audit events with secret redaction.
- Use a durable, authenticated approval ledger with atomic single-use consumption.
- Add adversarial tests for concurrency, malicious accessors/proxies, approval race conditions, and cross-agent authorization.

An allow decision must never be treated as proof that a side effect executed or succeeded.


## Immutable parameter snapshot and TOCTOU protection

The policy engine copies the JSON parameter tree into a canonical JSON snapshot and deeply freezes the resulting object before it crosses an asynchronous boundary. For sensitive actions, approval verification uses that same snapshot. When the decision is allow, the decision contains an authorizedAction value with the immutable snapshot.

A future executor must accept the policy decision and execute only the authorizedAction returned by that decision. It must not re-read parameters from the original model proposal, request object, mutable application state, or a second lookup. The snapshot is an in-process immutable value; it does not replace action-specific schema validation, OS isolation, or durable audit.

The snapshot is returned only for allow decisions. Denied and approval-required decisions do not expose an authorizedAction.


## Trusted host tool execution

The first ToolRegistry/ToolExecutor implementation accepts only trusted in-process host handlers. The host registers the action schema and capability. Ajv compiles synchronous schemas in strict mode with coercion, default insertion, additional-property removal, format evaluation, and asynchronous validation disabled. The schema root must declare type: object.

Model-proposed arguments are snapshotted and validated before the policy decision. The handler receives only the deeply frozen authorizedAction.parameters from an allow decision.

The executor writes metadata-only authorization audit information before dispatch. Audit failure prevents handler invocation. A completion-audit failure after handler execution is reported as an uncertain outcome, not success. The current sink is in-memory only. Arbitrary host processes, scripts, hooks, and MCP servers remain disabled; this executor is not an OS sandbox.


## Process execution boundary

The generic ToolExecutor never launches a process. A process-capable host handler must call an OS sandbox backend. The first supported backend is LinuxBubblewrapSandbox, which requires Bubblewrap 0.12.0 or newer plus a pre-delegated cgroup-v2 subtree. The associated handler binds a host-fixed executable and resolves an immutable input snapshot ID outside the model. The model supplies argument-vector strings only; it cannot select executable paths, workspace paths, environment variables, or sandbox flags.
