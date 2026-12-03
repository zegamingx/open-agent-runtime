# Trusted Tool Registry and Executor v1

## Scope

The initial executor dispatches only trusted, in-process host handlers. Tool definitions and handlers are never loaded from model responses, skill packages, or remote registries. The executor does not launch shells, child processes, scripts, lifecycle hooks, or MCP server processes.

This component is not an operating-system sandbox. Do not register untrusted code or a handler that shells out to execute an untrusted script. Process and script execution remain blocked until an OS-enforced sandbox is implemented and verified.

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
- A host handler may access filesystem or network resources. Such handlers must be reviewed and scoped; this executor does not sandbox them.
- Tool outputs are untrusted data and must be sanitized before re-entering model context.

## Required follow-up before production

- A host key-management integration that loads separate approval/audit keys from the OS keystore or an external secret manager.
- An external monotonic audit checkpoint to detect restoration of an older valid database backup.
- Per-action schema versioning and a schema evolution policy.
- A verified OS sandbox for process, script, hook, and MCP-server execution.
- Network egress, filesystem, CPU, memory, process-count, and wall-clock limits at the OS boundary.
- Adversarial tests for hostile tool output, handler cancellation, result serialization, approval races, and audit recovery.
