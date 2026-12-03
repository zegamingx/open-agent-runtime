# Security Policy

## Status

Open Agent Runtime is in early implementation. The TypeScript policy engine is a control-plane prototype only. It is not a production security boundary and must not be used to execute untrusted code or grant agents access to sensitive systems.

The initial approval ledger is in-memory. There is no durable approval service, tool executor, operating-system sandbox, filesystem isolation, or network egress enforcement yet.

## Reporting a vulnerability

Until a private security contact is configured, do not publish exploit details, credentials, personal data, or sensitive proof-of-concept material in public issues. Configure a private vulnerability reporting channel before publishing an executable release.

## Security design requirements

- Deny-by-default authorization for tools and capabilities.
- Least-privilege identities and scoped, short-lived credentials.
- Explicit, parameter-bound approval for sensitive or irreversible writes.
- OS-enforced process and filesystem isolation for untrusted code.
- Network access disabled unless a narrow policy permits it.
- Resource limits for CPU, memory, process count, output size, and runtime duration.
- Provenance and trust labels for skills, documents, tool output, and memory.
- Secret redaction before logs, traces, or model context.
- Append-only audit events for policy decisions, approvals, and side effects.
- Tests for prompt injection, tool misuse, memory poisoning, cross-agent privilege escalation, and sandbox escape.

## Current policy prototype

The policy prototype supports a default-deny tool/action allowlist, capability matching, optional agent identity allowlists, and host-issued approvals bound to user, agent, tool, action, capability, and canonicalized JSON parameters. Approvals expire and are single-use. Each allow decision returns a deeply frozen authorizedAction snapshot, and downstream executors must use that snapshot rather than caller-owned mutable parameters. Audit events omit raw parameters and their reusable digest.

This prototype does not execute tools. An allow decision is not sufficient to perform a side effect until the call is routed through a separately verified execution boundary.

## Threat model

The security model is informed by the OWASP Top 10 for Agentic Applications 2026. Map each applicable ASI category to a concrete control, test, and residual-risk statement before production use.

Reference: https://genai.owasp.org/top-10-for-agentic-applications-2026/


## Trusted tool executor prototype

The host-owned ToolRegistry and ToolExecutor accept only trusted in-process handlers registered by the application. Each action has a strict JSON Schema. The executor validates a detached immutable argument snapshot, invokes the policy engine, writes a metadata-only authorization event before dispatch, and passes only authorizedAction.parameters to the handler. It rejects arbitrary scripts, shells, hooks, and MCP child processes. InMemoryToolAuditLog and ApprovalLedger remain available for tests/development. SqliteRuntimeStore provides durable approval and audit storage with external HMAC keys, atomic single-use consumption, and chain verification. It still requires host key-management integration and an external checkpoint to detect backup rollback. The executor is not an OS sandbox; registered handlers can access host resources and therefore must remain reviewed trusted code.


## Linux Bubblewrap sandbox prototype

LinuxBubblewrapSandbox accepts only host-allowlisted, root-owned executables and places each run into a dedicated cgroup-v2 group before the command is started. It applies user, PID, IPC, network, UTS, and cgroup namespaces, disables nested user namespaces, drops capabilities, mounts /usr and the host input snapshot read-only, and creates bounded writable tmpfs mounts for /workspace and /tmp. The environment is cleared. Per-run cgroup controls enforce memory.max, pids.max, and cpu.max; prlimit enforces CPU time, file size, open-file count, and core-dump limits. A parent timeout, AbortSignal, and bounded output-byte limit terminate the cgroup.

Construction requires Bubblewrap 0.12.0 or newer and a host-delegated cgroup-v2 subtree with cpu, memory, and pids controllers already enabled. The runtime does not alter global cgroup settings. If user namespaces, cgroup controllers, Bubblewrap flags, permissions, or other prerequisites are missing, sandbox construction or execution fails closed. It must never fall back to unsandboxed process execution.

Every invocation also supplies an architecture-checked cBPF seccomp deny filter through Bubblewrap's `--seccomp` file-descriptor interface. The generated profile supports x86_64 and AArch64, rejects architecture mismatches and the x32 ABI, and denies selected kernel attack-surface syscalls (namespace/mount manipulation, ptrace/process-VM access, BPF, perf, keyring, module/kexec, userfaultfd, io_uring setup, and modern mount APIs). It is a denylist rather than a complete syscall allowlist; dedicated kernel-boundary integration verification remains required.

This first release does not load a seccomp syscall filter and does not export generated files from its bounded temporary workspace. It is Linux-only. A remote monotonic audit checkpoint is still required to detect restoration of an older valid SQLite database backup.
