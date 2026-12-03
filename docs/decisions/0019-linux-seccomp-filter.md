# ADR-0019: Attach an Architecture-Checked Seccomp Filter to Linux Sandbox Runs

- Status: Accepted
- Date: 2026-12-04

## Context

The Bubblewrap backend already isolates namespaces and applies cgroup-v2 and rlimit resource controls, but it did not reduce the syscall surface available to an executed tool. Linux seccomp supports compiled classic BPF programs, and Bubblewrap can load such a program from an inherited file descriptor.

## Decision

- Generate a native little-endian cBPF `sock_filter` array in the trusted host process.
- Support x86_64 and AArch64 only; reject unsupported architectures and non-little-endian hosts.
- Check `seccomp_data.arch` before syscall-number checks and kill the process on an ABI mismatch.
- Reject x32 syscalls on x86_64 so that the x86_64 syscall-number deny rules cannot be bypassed by the alternate ABI.
- Return EPERM for namespace/mount manipulation, process inspection/injection, kernel module and kexec interfaces, BPF, perf events, keyring operations, userfaultfd, io_uring setup, and modern mount API entry points.
- Pass the compiled bytecode through an inherited descriptor to the cgroup launcher, preserve that descriptor through `prlimit`, and have Bubblewrap attach it before executing the host-allowlisted command.
- Never fall back to running the command without seccomp if filter generation, descriptor transfer, or Bubblewrap attachment fails.

## Consequences

- The sandbox reduces exposure to selected kernel interfaces without requiring a compiled native helper or a runtime libseccomp dependency.
- The profile is a denylist, not a syscall allowlist. Unlisted syscalls remain available, and each host-allowlisted executable still requires review.
- Kernel-level behavior must be exercised on a dedicated Linux runner with Bubblewrap and delegated cgroup-v2 controllers before M2 can close.
