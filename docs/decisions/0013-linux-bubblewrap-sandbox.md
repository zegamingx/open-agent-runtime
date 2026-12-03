# ADR-0013: Add a Linux Bubblewrap and cgroup-v2 Sandbox Backend

- Status: Accepted
- Date: 2026-12-03

## Context

The trusted in-process ToolExecutor is not a process isolation boundary. Running arbitrary model-proposed commands, skill scripts, hooks, or MCP server processes directly on the host would violate the runtime security invariants. Linux provides mount/user/PID/network namespaces and cgroup-v2 resource controls; Bubblewrap constructs namespaces while OAR must define the policy.

## Decision

- Implement a Linux-only Bubblewrap backend.
- Require Bubblewrap 0.12.0 or newer and verify the installed binary advertises every mandatory namespace and hardening option.
- Require root-owned, non-group-writable, non-other-writable Bubblewrap, prlimit, and host-allowlisted executable files.
- Require a host-provisioned cgroup-v2 subtree with cpu, memory, and pids controllers already enabled. Do not alter system cgroup settings.
- Place the trusted launcher into a per-run cgroup before it starts any untrusted command; descendants inherit membership.
- Enforce memory.max, pids.max, cpu.max, RLIMIT_CPU, RLIMIT_FSIZE, RLIMIT_NOFILE, RLIMIT_CORE, wall-clock timeout, AbortSignal cancellation, output-byte bounds, and size-limited tmpfs mounts.
- Require user, PID, IPC, network, UTS, and cgroup namespaces. Disable nested user namespaces and assert that Bubblewrap has done so. Drop all capabilities.
- Mount /usr read-only and mount the host input snapshot read-only at /input. Do not mount host home, sockets, credentials, D-Bus, /sys, or host network.
- Expose only bounded writable tmpfs at /workspace and /tmp. Never bind the host input workspace writable.
- Provide a host-bound ToolHandler adapter that fixes the executable and resolves the input snapshot ID from trusted host context; model arguments contain argv only.
- Fail closed if any prerequisite or cgroup cleanup step fails.
- Do not attach a seccomp filter in this milestone; record it as remaining kernel attack-surface reduction work.

## Consequences

- Host-allowlisted commands can run as short-lived isolated Linux processes.
- Hosts without delegated cgroup-v2 controllers or required namespace support report sandbox unavailable; they never run a command unsandboxed.
- The first version returns stdout/stderr only; file-artifact extraction is future work.
- Bubblewrap and cgroups do not replace a seccomp filter, patched host kernel, or cautious handling of tool output.
- Windows and macOS require separate security-reviewed sandbox backends.

## Validation

Pure policy tests cover version parsing, mandatory namespace flags, disabled networking, read-only input and /usr mounts, cleared environment, bounded tmpfs, and fixed command-vector placement. Adapter tests prove the host fixes the executable and workspace resolver and the model controls argv only. Runtime construction probes Bubblewrap and verifies the delegated cgroup-v2 controllers before accepting invocations.
