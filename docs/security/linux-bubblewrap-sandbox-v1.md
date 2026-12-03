# Linux Bubblewrap Sandbox v1

## Scope and security boundary

LinuxBubblewrapSandbox runs only host-allowlisted executables inside Bubblewrap namespaces. It invokes an absolute executable plus an argument vector; it never assembles shell command strings.

This is a Linux-only backend. It requires Bubblewrap 0.12.0 or newer, util-linux prlimit, and a pre-delegated cgroup-v2 subtree with cpu, memory, and pids controllers enabled. It fails closed if a required namespace flag, user namespace, cgroup controller, permission check, or kernel control is unavailable.

Bubblewrap constructs the namespaces and mount layout; OAR supplies the actual security policy. OAR creates an empty root, mounts /usr read-only, mounts the selected host input snapshot read-only at /input, and provides bounded writable tmpfs at /workspace and /tmp. Host home directories, credentials, sockets, D-Bus, /sys, and the host network are not mounted. The environment is cleared.

## Namespace and capability policy

Each run requires:
- a new user namespace;
- a new PID namespace;
- a new IPC namespace;
- a new network namespace (no external network interface);
- a new UTS namespace;
- a new cgroup namespace;
- --disable-userns and --assert-userns-disabled to prevent nested user namespaces;
- --cap-drop ALL;
- --new-session and --die-with-parent.

The backend verifies Bubblewrap advertises these options before it accepts work. It does not use --not-a-security-boundary, try/unshare fallback flags, or --share-net.

## Process and resource limits

A dedicated cgroup-v2 child group is created for each invocation. The trusted launcher joins that cgroup before starting prlimit or Bubblewrap, so all descendants inherit the cgroup membership. The host must delegate a subtree and enable cpu, memory, and pids controllers before starting OAR. OAR does not change the root/system cgroup configuration.

The per-run cgroup configures:
- memory.max and memory.oom.group;
- pids.max;
- cpu.max.

The outer process also receives RLIMIT_CPU, RLIMIT_FSIZE, RLIMIT_NOFILE, and RLIMIT_CORE=0. A host-side wall-clock timer, AbortSignal, and bounded combined stdout/stderr output terminate the cgroup. /workspace and /tmp are each bounded tmpfs mounts.

## Inputs and executable allowlist

The host creates immutable input snapshots under a private owner-only workspace root. The model receives a workspace ID, never a filesystem path. The backend validates the ID and mounts the selected snapshot read-only at /input. A host-only adapter fixes the executable; model output controls argv only. The executable must be root-owned, not group/other writable, and resolve under /usr (the read-only mount).

The first version returns bounded UTF-8 stdout/stderr and metadata. It does not export files generated inside /workspace. Artifact extraction requires a separate validation and promotion design.

## Seccomp syscall filtering

Every Bubblewrap invocation receives a host-generated compiled cBPF program through an inherited, read-only file descriptor. The profile verifies the syscall audit architecture before evaluating syscall numbers, rejects x32 on x86_64, returns EPERM for the blocked syscall set, and allows other syscalls. The supported host ABIs are x86_64 and AArch64; unsupported architectures fail closed before the command is started.

The deny set blocks namespace and mount manipulation, process inspection/injection, kernel module and kexec interfaces, BPF, perf events, keyring operations, userfaultfd, io_uring setup, and newer mount API entry points. This is an attack-surface reduction filter, not a syscall allowlist. It does not make arbitrary tool binaries safe, and the syscall set must be reviewed against the executable workload. The host profile is passed to Bubblewrap as a compiled array of native little-endian `sock_filter` records, matching the format required by `--seccomp FD`.

## Required host setup

- Install Bubblewrap 0.12.0 or newer from a trusted OS package source.
- Install util-linux prlimit.
- Delegate a cgroup-v2 child subtree and enable cpu, memory, and pids controllers there.
- Create a private workspace root and immutable input snapshots.
- Register only the host executables required by each tool.

## Limitations and residual risk

- The seccomp profile is a deny filter rather than a complete per-executable allowlist.
- There are no Windows or macOS sandbox backends.
- The sandbox can still encounter kernel vulnerabilities; host kernel patching and least-privilege host service configuration remain required.
- Host-root compromise and administrator modification of delegated cgroups/workspaces are outside this threat model.
- Generated artifacts remain ephemeral until a separate promotion protocol is implemented.
