# Trusted Tool Registry and Executor v1

## Scope

The ToolExecutor dispatches only trusted, in-process host handlers. Tool definitions and handlers are never loaded from model responses, skill packages, or remote registries. AgentRuntime may expose registry schemas to a provider, but provider-visible names are mapped back to host tool/action identities before dispatch. ToolExecutor itself does not start processes. A host handler that needs process execution must use a reviewed platform sandbox adapter such as LinuxBubblewrapSandbox; it must never call child_process directly.

The ToolExecutor is not an operating-system sandbox. The LinuxBubblewrapSandbox adapter is the only current process-execution path and is Linux-only. Do not register a handler that shells out directly, executes an untrusted script on the host, or bypasses the host executable allowlist.

## Registration

Each host-registered tool action declares a lowercase tool identifier, action, required capability, JSON Schema input contract, and trusted host handler.

Identifiers are bounded to 128 characters. Duplicate tool/action registrations fail at construction. Schemas compile once with Ajv 8.20.0 in strict synchronous mode. The validator does not coerce values, insert defaults, remove additional properties, or evaluate format annotations. Asynchronous schemas are rejected. The root schema must declare type: object.

The policy engine independently registers the matching tool/action and capability. An absent policy entry is denied. A registry entry alone never authorizes execution.

## Invocation sequence

1. Validate host-supplied request identity fields.
2. Look up a registered tool/action. Unknown tools are rejected.
3. Canonicalize model arguments into a detached, deeply frozen JSON snapshot and enforce the argument byte limit. Proxy-backed values, non-finite numbers, cycles, accessors, symbols, exotic prototypes, and sparse arrays are rejected.
4. Validate that snapshot against the host-registered JSON Schema.
5. Build the authorization request using the capability from the trusted tool registration; do not accept capability or risk values from model arguments.
6. Invoke the policy engine. Sensitive actions require host-issued approval bound to the same user, agent, tool, action, capability, and canonical parameters.
7. Require an allow decision containing authorizedAction. Do not execute from the original request or model proposal.
8. Write a metadata-only authorization event before dispatch. If the audit sink is unavailable, do not call the handler.
9. Invoke the host handler with authorizedAction.parameters, which is deeply frozen, and the host-derived identity context.
10. Snapshot and size-check the result. Write a metadata-only completion event. If completion audit fails after handler execution, report an uncertain outcome rather than claiming success.

## Limits and trust assumptions

- Default maximum arguments: 64 KiB of canonical UTF-8 JSON.
- Default maximum result: 64 KiB of canonical UTF-8 JSON.
- Handlers receive an AbortSignal when supplied. Cancellation is cooperative; JavaScript cannot forcibly stop a handler that ignores it.
- Handler errors and schema validation details are not copied into execution results or audit records.
- InMemoryToolAuditLog is for tests/development only. SqliteRuntimeStore provides a durable metadata-only HMAC-chained audit sink; its external key and local backup-rollback limitation are documented in docs/security/sqlite-runtime-store-v1.md.
- A normal host handler may access filesystem or network resources. Such handlers must be reviewed and scoped. The sandboxed command adapter limits a child process using Bubblewrap and cgroup-v2, but it is Linux-only and has documented residual risks.
- Tool outputs are untrusted data. AgentRuntime serializes only bounded JSON results and status codes into tool messages; host handlers must still sanitize sensitive content before returning it.
- Provider tool calls execute sequentially. The runtime bounds provider turns, calls per turn, total calls, argument bytes, context characters, and cumulative assistant output.
- Approval references are resolved only through an optional host callback after the executor reports approval-required. The callback must verify authenticated approval and return an already-issued token; it must not authorize an action solely because the model proposed it.
- If a handler or completion-audit failure leaves the side-effect outcome uncertain, the runtime stops and does not ask the provider to retry.

## Required follow-up before production

- A host key-management integration that loads separate approval/audit keys from the OS keystore or an external secret manager.
- An external monotonic audit checkpoint to detect restoration of an older valid database backup.
- Per-action schema versioning and a schema evolution policy.
- Seccomp syscall filtering and an independently tested OS sandbox adapter for any process, script, hook, or MCP-server execution.
- Network egress, filesystem, CPU, memory, process-count, and wall-clock limits at the OS boundary.
- Adversarial tests for hostile tool output, handler cancellation, result serialization, approval races, and audit recovery.


## Sandboxed command adapter

createSandboxedCommandHandler binds one executable path in trusted host configuration and uses a host WorkspaceResolver to obtain an immutable input snapshot ID. The model supplies only argv values, validated against SANDBOXED_COMMAND_INPUT_SCHEMA. It cannot choose the executable, filesystem path, environment, Bubblewrap flags, cgroup, or workspace identifier.

The current Bubblewrap backend exposes the input snapshot read-only at /input and bounded tmpfs at /workspace and /tmp. It returns stdout/stderr and metadata only. It does not export generated files.
