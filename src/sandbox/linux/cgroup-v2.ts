import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statfsSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { randomUUID } from "node:crypto";

export interface CgroupV2Limits {
  readonly memoryBytes: number;
  readonly maxProcesses: number;
  readonly cpuQuotaCores: number;
}

export interface CgroupV2Lease {
  readonly path: string;
  readonly procsPath: string;
  killAll(): void;
  cleanup(timeoutMs?: number): Promise<void>;
}

export class CgroupV2UnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CgroupV2UnavailableError";
  }
}

function requirePositiveInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(label + " must be a positive safe integer");
  }
}

function readWords(path: string): ReadonlySet<string> {
  return new Set(
    readFileSync(path, "utf8")
      .trim()
      .split(/\s+/u)
      .filter(Boolean),
  );
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * Uses a pre-delegated cgroup-v2 subtree. OAR never enables controllers in a
 * host/system cgroup or writes limits outside this dedicated subtree.
 */
export class CgroupV2Manager {
  readonly #root: string;

  constructor(rootPath: string) {
    if (!isAbsolute(rootPath)) {
      throw new TypeError("cgroupRoot must be an absolute path");
    }
    const metadata = lstatSync(rootPath);
    if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
      throw new CgroupV2UnavailableError("cgroupRoot must be a real directory, not a symlink");
    }

    this.#root = realpathSync(rootPath);
    if (statfsSync(this.#root).type !== 0x63677270) {
      throw new CgroupV2UnavailableError("cgroupRoot is not mounted on a cgroup-v2 filesystem");
    }
    for (const file of [
      "cgroup.controllers",
      "cgroup.subtree_control",
      "cgroup.procs",
    ]) {
      if (!existsSync(join(this.#root, file))) {
        throw new CgroupV2UnavailableError("cgroupRoot is not a cgroup-v2 directory");
      }
    }

    const available = readWords(join(this.#root, "cgroup.controllers"));
    const enabled = readWords(join(this.#root, "cgroup.subtree_control"));
    for (const controller of ["cpu", "memory", "pids"]) {
      if (!available.has(controller) || !enabled.has(controller)) {
        throw new CgroupV2UnavailableError(
          "The delegated cgroup-v2 subtree must enable cpu, memory, and pids controllers",
        );
      }
    }
  }

  create(limits: CgroupV2Limits): CgroupV2Lease {
    requirePositiveInteger(limits.memoryBytes, "memoryBytes");
    requirePositiveInteger(limits.maxProcesses, "maxProcesses");
    if (
      !Number.isFinite(limits.cpuQuotaCores) ||
      limits.cpuQuotaCores < 0.05 ||
      limits.cpuQuotaCores > 64
    ) {
      throw new RangeError("cpuQuotaCores must be between 0.05 and 64");
    }

    const childPath = join(this.#root, "oar-" + randomUUID());
    mkdirSync(childPath, { mode: 0o700 });

    try {
      const requiredFiles = [
        "cgroup.procs",
        "cgroup.kill",
        "cgroup.events",
        "memory.max",
        "memory.oom.group",
        "pids.max",
        "cpu.max",
      ];
      for (const file of requiredFiles) {
        if (!existsSync(join(childPath, file))) {
          throw new CgroupV2UnavailableError(
            "The kernel does not expose required cgroup-v2 control '" + file + "'",
          );
        }
      }

      const cpuPeriod = 100_000;
      const cpuQuota = Math.max(
        1_000,
        Math.floor(limits.cpuQuotaCores * cpuPeriod),
      );
      writeFileSync(join(childPath, "memory.max"), String(limits.memoryBytes));
      writeFileSync(join(childPath, "memory.oom.group"), "1");
      writeFileSync(join(childPath, "pids.max"), String(limits.maxProcesses));
      writeFileSync(join(childPath, "cpu.max"), String(cpuQuota) + " " + String(cpuPeriod));
    } catch (error) {
      try {
        writeFileSync(join(childPath, "cgroup.kill"), "1");
        rmdirSync(childPath);
      } catch {
        // Leave an unusable cgroup visible for host-side cleanup and diagnosis.
      }
      throw error;
    }

    let cleaned = false;
    const killAll = (): void => {
      if (!cleaned) {
        writeFileSync(join(childPath, "cgroup.kill"), "1");
      }
    };

    const cleanup = async (timeoutMs: number = 2_000): Promise<void> => {
      if (cleaned) return;
      requirePositiveInteger(timeoutMs, "cleanup timeoutMs");
      killAll();
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const events = readFileSync(join(childPath, "cgroup.events"), "utf8");
        const populatedLine = events.split("\n").find((line) => line.startsWith("populated "));
        if (populatedLine === "populated 0") {
          rmdirSync(childPath);
          cleaned = true;
          return;
        }
        await delay(20);
      }
      throw new Error(
        "Sandbox cgroup still contains processes after the cleanup deadline: " +
          basename(childPath),
      );
    };

    return Object.freeze({
      path: childPath,
      procsPath: join(childPath, "cgroup.procs"),
      killAll,
      cleanup,
    });
  }
}
