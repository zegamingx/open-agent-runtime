import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { buildLinuxSeccompProfile } from "./seccomp-profile.ts";
import type { Readable } from "node:stream";
import { CgroupV2Manager, type CgroupV2Limits } from "./cgroup-v2.ts";

export interface LinuxSandboxLimits {
  readonly maxRuntimeMs: number;
  readonly maxCpuSeconds: number;
  readonly memoryBytes: number;
  readonly maxProcesses: number;
  readonly workspaceBytes: number;
  readonly temporaryBytes: number;
  readonly maxFileBytes: number;
  readonly maxOpenFiles: number;
  readonly maxOutputBytes: number;
  readonly cpuQuotaCores: number;
}

export interface LinuxBubblewrapSandboxOptions {
  readonly bubblewrapPath: string;
  readonly prlimitPath: string;
  readonly cgroupRoot: string;
  readonly workspaceRoot: string;
  readonly allowedExecutables: readonly string[];
  readonly limits?: Partial<LinuxSandboxLimits>;
  readonly readyTimeoutMs?: number;
  readonly cgroupCleanupTimeoutMs?: number;
}

export interface LinuxSandboxInvocation {
  readonly executable: string;
  readonly arguments: readonly string[];
  /** Host-issued ID for an immutable input snapshot; never a user-supplied path. */
  readonly inputWorkspaceId: string;
  readonly signal?: AbortSignal;
  /** Trusted host label used for audit correlation; not passed to the sandbox. */
  readonly requestId: string;
}

export type LinuxSandboxStatus =
  | "completed"
  | "process-failed"
  | "timed-out"
  | "aborted"
  | "output-limit-exceeded";

export interface LinuxSandboxResult {
  readonly status: LinuxSandboxStatus;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly outputBytes: number;
  readonly durationMs: number;
  readonly requestId: string;
}

export class LinuxSandboxUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "LinuxSandboxUnavailableError";
  }
}

const DEFAULT_LIMITS: LinuxSandboxLimits = Object.freeze({
  maxRuntimeMs: 60_000,
  maxCpuSeconds: 30,
  memoryBytes: 512 * 1024 * 1024,
  maxProcesses: 32,
  workspaceBytes: 256 * 1024 * 1024,
  temporaryBytes: 64 * 1024 * 1024,
  maxFileBytes: 16 * 1024 * 1024,
  maxOpenFiles: 64,
  maxOutputBytes: 48 * 1024,
  cpuQuotaCores: 1,
});

const MINIMUM_BWRAP_VERSION = Object.freeze([0, 12, 0] as const);
const LAUNCHER_PATH = fileURLToPath(new URL("./cgroup-launcher.mjs", import.meta.url));
const WORKSPACE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u;
const MAX_ARGUMENT_COUNT = 128;
const MAX_ARGUMENT_BYTES = 128 * 1024;
const SECCOMP_PROFILE_FD = 4;

interface SeccompProfileFile {
  readonly fd: number;
  close(): void;
  remove(): void;
}

function createSeccompProfileFile(workspaceRoot: string): SeccompProfileFile {
  const directory = mkdtempSync(join(workspaceRoot, ".oar-seccomp-"));
  const profilePath = join(directory, "filter.bpf");
  let fd: number | undefined;
  try {
    writeFileSync(profilePath, buildLinuxSeccompProfile(process.arch), {
      flag: "wx",
      mode: 0o600,
    });
    fd = openSync(profilePath, "r");
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    rmSync(directory, { recursive: true, force: true });
    throw new LinuxSandboxUnavailableError("Unable to prepare the seccomp profile", {
      cause: error,
    });
  }
  if (fd === undefined) {
    rmSync(directory, { recursive: true, force: true });
    throw new LinuxSandboxUnavailableError("Seccomp profile descriptor was not opened");
  }

  let descriptorOpen = true;
  let removed = false;
  return Object.freeze({
    fd,
    close(): void {
      if (!descriptorOpen) return;
      descriptorOpen = false;
      closeSync(fd);
    },
    remove(): void {
      if (removed) return;
      removed = true;
      if (descriptorOpen) {
        descriptorOpen = false;
        closeSync(fd);
      }
      rmSync(directory, { recursive: true, force: true });
    },
  });
}

function compareVersions(left: readonly number[], right: readonly number[]): number {
  for (let index = 0; index < 3; index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

export function parseBubblewrapVersion(output: string): readonly number[] {
  const match = /bubblewrap\s+(\d+)\.(\d+)\.(\d+)/iu.exec(output);
  if (match === null) {
    throw new LinuxSandboxUnavailableError("Unable to identify the Bubblewrap version");
  }
  return Object.freeze([
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
  ]);
}

function requirePositiveInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(label + " must be a positive safe integer");
  }
}

function verifyRootOwnedExecutable(path: string, label: string): string {
  if (!isAbsolute(path)) {
    throw new TypeError(label + " must be an absolute path");
  }
  const metadata = lstatSync(path);
  if (metadata.isSymbolicLink() || !metadata.isFile()) {
    throw new LinuxSandboxUnavailableError(label + " must be a regular non-symlink file");
  }
  if (metadata.uid !== 0) {
    throw new LinuxSandboxUnavailableError(label + " must be owned by root");
  }
  if (
    (metadata.mode & 0o022) !== 0 ||
    (metadata.mode & 0o111) === 0 ||
    (metadata.mode & 0o6000) !== 0
  ) {
    throw new LinuxSandboxUnavailableError(
      label + " must be executable and not writable by group or other users",
    );
  }
  return realpathSync(path);
}

function currentEffectiveUid(): number {
  const getEffectiveUid = process.geteuid;
  if (typeof getEffectiveUid !== "function") {
    throw new LinuxSandboxUnavailableError("The runtime platform has no effective-user-ID API");
  }
  return getEffectiveUid();
}

function verifyPrivateWorkspaceRoot(path: string): string {
  if (!isAbsolute(path)) {
    throw new TypeError("workspaceRoot must be an absolute path");
  }
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const metadata = lstatSync(path);
  if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
    throw new LinuxSandboxUnavailableError("workspaceRoot must be a real directory");
  }
  if (metadata.uid !== currentEffectiveUid()) {
    throw new LinuxSandboxUnavailableError("workspaceRoot must be owned by the runtime user");
  }
  if ((metadata.mode & 0o077) !== 0) {
    throw new LinuxSandboxUnavailableError("workspaceRoot must have owner-only permissions");
  }
  return realpathSync(path);
}

function verifyInputWorkspace(root: string, workspaceId: string): string {
  if (!WORKSPACE_ID_PATTERN.test(workspaceId)) {
    throw new TypeError("inputWorkspaceId is not a valid host workspace identifier");
  }
  const candidate = join(root, workspaceId);
  const metadata = lstatSync(candidate);
  if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
    throw new LinuxSandboxUnavailableError("Input workspace must be a real directory");
  }
  const resolved = realpathSync(candidate);
  const pathFromRoot = relative(root, resolved);
  if (
    pathFromRoot.length === 0 ||
    pathFromRoot === ".." ||
    pathFromRoot.startsWith(".." + sep) ||
    isAbsolute(pathFromRoot)
  ) {
    throw new LinuxSandboxUnavailableError("Input workspace resolves outside workspaceRoot");
  }
  if (metadata.uid !== currentEffectiveUid() || (metadata.mode & 0o022) !== 0) {
    throw new LinuxSandboxUnavailableError(
      "Input workspace must be owned by the runtime user and not writable by group/other",
    );
  }
  return resolved;
}

function validateLimits(
  configured: Partial<LinuxSandboxLimits> | undefined,
): LinuxSandboxLimits {
  const limits = Object.freeze({ ...DEFAULT_LIMITS, ...configured });
  for (const key of [
    "maxRuntimeMs",
    "maxCpuSeconds",
    "memoryBytes",
    "maxProcesses",
    "workspaceBytes",
    "temporaryBytes",
    "maxFileBytes",
    "maxOpenFiles",
    "maxOutputBytes",
  ] as const) {
    requirePositiveInteger(limits[key], key);
  }
  if (
    !Number.isFinite(limits.cpuQuotaCores) ||
    limits.cpuQuotaCores < 0.05 ||
    limits.cpuQuotaCores > 64
  ) {
    throw new RangeError("cpuQuotaCores must be between 0.05 and 64");
  }
  return limits;
}

/**
 * Builds a new, empty rootfs using Bubblewrap. The host input snapshot is
 * mounted read-only at /input; /workspace and /tmp are bounded writable tmpfs.
 * No host home, socket, credential, process namespace, or network namespace is
 * shared into the sandbox. An architecture-checked seccomp filter is loaded
 * from a host-opened descriptor before the command is executed.
 */
export function buildBubblewrapArguments(options: {
  readonly inputWorkspacePath: string;
  readonly executable: string;
  readonly arguments: readonly string[];
  readonly workspaceBytes: number;
  readonly temporaryBytes: number;
}): readonly string[] {
  const args: string[] = [
    "--die-with-parent",
    "--new-session",
    "--unshare-user",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-net",
    "--unshare-uts",
    "--unshare-cgroup",
    "--disable-userns",
    "--assert-userns-disabled",
    "--cap-drop",
    "ALL",
    "--seccomp",
    String(SECCOMP_PROFILE_FD),
    "--hostname",
    "oar-sandbox",
    "--umask",
    "077",
    "--ro-bind",
    "/usr",
    "/usr",
    "--symlink",
    "usr/bin",
    "/bin",
    "--symlink",
    "usr/lib",
    "/lib",
  ];

  if (existsSync("/usr/sbin")) {
    args.push("--symlink", "usr/sbin", "/sbin");
  }
  if (existsSync("/usr/lib64")) {
    args.push("--symlink", "usr/lib64", "/lib64");
  }
  if (existsSync("/usr/lib32")) {
    args.push("--symlink", "usr/lib32", "/lib32");
  }

  args.push(
    "--dir",
    "/etc",
  );
  if (existsSync("/etc/ld.so.cache")) {
    args.push("--ro-bind", "/etc/ld.so.cache", "/etc/ld.so.cache");
  }

  args.push(
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--size",
    String(options.workspaceBytes),
    "--tmpfs",
    "/workspace",
    "--size",
    String(options.temporaryBytes),
    "--tmpfs",
    "/tmp",
    "--tmpfs",
    "/home",
    "--dir",
    "/home/oar",
    "--ro-bind",
    options.inputWorkspacePath,
    "/input",
    "--chdir",
    "/workspace",
    "--clearenv",
    "--setenv",
    "PATH",
    "/usr/bin:/bin",
    "--setenv",
    "HOME",
    "/home/oar",
    "--setenv",
    "LANG",
    "C",
    "--setenv",
    "LC_ALL",
    "C",
    "--setenv",
    "OAR_SANDBOX",
    "bubblewrap",
    options.executable,
    ...options.arguments,
  );
  return Object.freeze(args);
}

/** Linux-only Bubblewrap backend. Construction fails unless all enforcement dependencies are ready. */
export class LinuxBubblewrapSandbox {
  readonly #bubblewrapPath: string;
  readonly #prlimitPath: string;
  readonly #workspaceRoot: string;
  readonly #allowedExecutables: ReadonlySet<string>;
  readonly #limits: LinuxSandboxLimits;
  readonly #cgroups: CgroupV2Manager;
  readonly #readyTimeoutMs: number;
  readonly #cgroupCleanupTimeoutMs: number;

  constructor(options: LinuxBubblewrapSandboxOptions) {
    if (process.platform !== "linux") {
      throw new LinuxSandboxUnavailableError("Bubblewrap sandbox is supported only on Linux");
    }

    this.#bubblewrapPath = verifyRootOwnedExecutable(
      options.bubblewrapPath,
      "bubblewrapPath",
    );
    this.#prlimitPath = verifyRootOwnedExecutable(
      options.prlimitPath,
      "prlimitPath",
    );
    this.#workspaceRoot = verifyPrivateWorkspaceRoot(options.workspaceRoot);
    this.#limits = validateLimits(options.limits);
    this.#cgroups = new CgroupV2Manager(options.cgroupRoot);
    this.#readyTimeoutMs = options.readyTimeoutMs ?? 5_000;
    this.#cgroupCleanupTimeoutMs = options.cgroupCleanupTimeoutMs ?? 2_000;
    requirePositiveInteger(this.#readyTimeoutMs, "readyTimeoutMs");
    requirePositiveInteger(this.#cgroupCleanupTimeoutMs, "cgroupCleanupTimeoutMs");

    const versionResult = spawnSync(this.#bubblewrapPath, ["--version"], {
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: 8 * 1024,
      env: { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" },
    });
    if (versionResult.error !== undefined || versionResult.status !== 0) {
      throw new LinuxSandboxUnavailableError("Unable to run the configured Bubblewrap binary");
    }
    const version = parseBubblewrapVersion(versionResult.stdout);
    if (compareVersions(version, MINIMUM_BWRAP_VERSION) < 0) {
      throw new LinuxSandboxUnavailableError(
        "Bubblewrap 0.12.0 or newer is required for the hardened filesystem behavior",
      );
    }

    const help = spawnSync(this.#bubblewrapPath, ["--help"], {
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: 64 * 1024,
      env: { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" },
    });
    if (
      help.error !== undefined ||
      help.status !== 0 ||
      ![
        "--unshare-user",
        "--unshare-pid",
        "--unshare-ipc",
        "--unshare-net",
        "--unshare-uts",
        "--unshare-cgroup",
        "--disable-userns",
        "--assert-userns-disabled",
        "--cap-drop",
        "--seccomp",
        "--die-with-parent",
        "--new-session",
      ].every((feature) => help.stdout.includes(feature))
    ) {
      throw new LinuxSandboxUnavailableError(
        "Bubblewrap is missing one or more mandatory namespace/hardening options",
      );
    }

    this.#allowedExecutables = new Set(
      options.allowedExecutables.map((candidate) => {
        if (!isAbsolute(candidate)) {
          throw new TypeError("Every allowed executable must be an absolute path");
        }
        const path = verifyRootOwnedExecutable(candidate, "allowed executable");
        if (!path.startsWith("/usr/")) {
          throw new LinuxSandboxUnavailableError(
            "Allowed executables must resolve below the read-only /usr mount",
          );
        }
        return path;
      }),
    );
    if (this.#allowedExecutables.size === 0) {
      throw new LinuxSandboxUnavailableError("At least one host-allowlisted executable is required");
    }
  }

  async run(invocation: LinuxSandboxInvocation): Promise<LinuxSandboxResult> {
    if (
      typeof invocation.requestId !== "string" ||
      invocation.requestId.trim().length === 0 ||
      invocation.requestId.includes("\u0000")
    ) {
      throw new TypeError("requestId must be a non-empty string");
    }
    if (invocation.signal?.aborted === true) {
      return Object.freeze({
        status: "aborted",
        exitCode: null,
        stdout: "",
        stderr: "",
        outputBytes: 0,
        durationMs: 0,
        requestId: invocation.requestId,
      });
    }
    if (invocation.arguments.length > MAX_ARGUMENT_COUNT) {
      throw new RangeError("Sandbox command has too many arguments");
    }
    let argumentsBytes = 0;
    for (const argument of invocation.arguments) {
      if (typeof argument !== "string" || argument.includes("\u0000")) {
        throw new TypeError("Sandbox arguments must be NUL-free strings");
      }
      argumentsBytes += Buffer.byteLength(argument, "utf8");
    }
    if (argumentsBytes > MAX_ARGUMENT_BYTES) {
      throw new RangeError("Sandbox arguments exceed the configured argument byte limit");
    }

    if (!isAbsolute(invocation.executable)) {
      throw new TypeError("Sandbox executable must be an absolute path");
    }
    const executable = realpathSync(invocation.executable);
    if (!this.#allowedExecutables.has(executable)) {
      throw new LinuxSandboxUnavailableError("Executable is not registered in the host allowlist");
    }

    const inputWorkspacePath = verifyInputWorkspace(
      this.#workspaceRoot,
      invocation.inputWorkspaceId,
    );
    const bwrapArguments = buildBubblewrapArguments({
      inputWorkspacePath,
      executable,
      arguments: invocation.arguments,
      workspaceBytes: this.#limits.workspaceBytes,
      temporaryBytes: this.#limits.temporaryBytes,
    });

    const resourceLimits: CgroupV2Limits = Object.freeze({
      memoryBytes: this.#limits.memoryBytes,
      maxProcesses: this.#limits.maxProcesses,
      cpuQuotaCores: this.#limits.cpuQuotaCores,
    });
    const cgroup = this.#cgroups.create(resourceLimits);
    let seccompProfile: SeccompProfileFile;
    try {
      seccompProfile = createSeccompProfileFile(this.#workspaceRoot);
    } catch (error) {
      await cgroup.cleanup(this.#cgroupCleanupTimeoutMs).catch(() => undefined);
      throw error;
    }

    const processArguments = [
      "--cpu=" + String(this.#limits.maxCpuSeconds),
      "--fsize=" + String(this.#limits.maxFileBytes),
      "--nofile=" + String(this.#limits.maxOpenFiles),
      "--core=0",
      "--",
      this.#bubblewrapPath,
      ...bwrapArguments,
    ];

    const startedAtMs = Date.now();
    let child: ChildProcess;
    try {
      child = spawn(process.execPath, [LAUNCHER_PATH, cgroup.procsPath], {
        cwd: "/",
        env: { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" },
        detached: true,
        stdio: ["pipe", "pipe", "pipe", "pipe", seccompProfile.fd],
      });
      seccompProfile.close();
    } catch (error) {
      seccompProfile.remove();
      await cgroup.cleanup(this.#cgroupCleanupTimeoutMs).catch(() => undefined);
      throw new LinuxSandboxUnavailableError("Unable to launch the cgroup sandbox supervisor", {
        cause: error,
      });
    }

    const pid = child.pid;
    if (pid === undefined) {
      seccompProfile.remove();
      await cgroup.cleanup(this.#cgroupCleanupTimeoutMs).catch(() => undefined);
      throw new LinuxSandboxUnavailableError("The sandbox supervisor did not receive a process ID");
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let outputBytes = 0;
    let status: LinuxSandboxStatus | undefined;
    let didReachReady = false;
    let killStarted = false;

    const killAll = (): void => {
      if (killStarted) return;
      killStarted = true;
      try {
        cgroup.killAll();
      } catch {
        // The cgroup remains the primary process-tree boundary; use the process group too.
      }
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // The supervisor may already have exited.
      }
    };

    const collect = (target: Buffer[], chunk: Buffer): void => {
      const remaining = Math.max(0, this.#limits.maxOutputBytes - outputBytes);
      const accepted = chunk.subarray(0, remaining);
      if (accepted.length > 0) {
        target.push(Buffer.from(accepted));
        outputBytes += accepted.length;
      }
      if (accepted.length !== chunk.length) {
        status = "output-limit-exceeded";
        killAll();
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => collect(stdoutChunks, chunk));
    child.stderr?.on("data", (chunk: Buffer) => collect(stderrChunks, chunk));

    const abortHandler = (): void => {
      if (status === undefined) status = "aborted";
      killAll();
    };
    invocation.signal?.addEventListener("abort", abortHandler, { once: true });

    let timeout: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
      if (status === undefined) status = "timed-out";
      killAll();
    }, this.#limits.maxRuntimeMs);

    let readyTimeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const readyStream = child.stdio[3] as Readable | null;
      if (readyStream === null) {
        throw new LinuxSandboxUnavailableError("Sandbox supervisor has no readiness channel");
      }

      const readyPromise = new Promise<void>((resolve, reject) => {
        let received = "";
        readyStream.setEncoding("utf8");
        readyStream.on("data", (chunk: string) => {
          received += chunk;
          if (received.includes("READY\n")) {
            didReachReady = true;
            if (readyTimeout !== undefined) clearTimeout(readyTimeout);
            resolve();
          }
        });
        child.once("error", reject);
        child.once("close", () => {
          if (!didReachReady) {
            reject(new LinuxSandboxUnavailableError("Sandbox supervisor exited before cgroup attachment"));
          }
        });
        readyTimeout = setTimeout(() => {
          reject(new LinuxSandboxUnavailableError("Sandbox supervisor readiness timed out"));
        }, this.#readyTimeoutMs);
      });

      child.stdin?.on("error", () => {
        if (status === undefined) status = "process-failed";
        killAll();
      });
      child.stdin?.end(JSON.stringify({
        command: this.#prlimitPath,
        args: processArguments,
      }));
      await readyPromise;
    } catch (error) {
      if (status === undefined) status = "process-failed";
      killAll();
      clearTimeout(timeout);
      if (readyTimeout !== undefined) clearTimeout(readyTimeout);
      invocation.signal?.removeEventListener("abort", abortHandler);
      seccompProfile.remove();
      await cgroup.cleanup(this.#cgroupCleanupTimeoutMs).catch(() => undefined);
      throw error;
    }

    return await new Promise<LinuxSandboxResult>((resolve) => {
      child.once("close", async (exitCode) => {
        if (timeout !== undefined) clearTimeout(timeout);
        if (readyTimeout !== undefined) clearTimeout(readyTimeout);
        invocation.signal?.removeEventListener("abort", abortHandler);

        let finalStatus = status;
        if (finalStatus === undefined) {
          finalStatus = exitCode === 0 ? "completed" : "process-failed";
        }

        try {
          await cgroup.cleanup(this.#cgroupCleanupTimeoutMs);
        } catch {
          finalStatus = "process-failed";
        } finally {
          try {
            seccompProfile.remove();
          } catch {
            finalStatus = "process-failed";
          }
        }

        resolve(Object.freeze({
          status: finalStatus,
          exitCode,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
          outputBytes,
          durationMs: Math.max(0, Date.now() - startedAtMs),
          requestId: invocation.requestId,
        }));
      });
    });
  }
}
