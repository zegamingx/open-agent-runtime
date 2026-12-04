import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import type { TaskWorkspace, TaskWorkspaceManager } from "./task-graph-scheduler.ts";

export interface FileSystemTaskWorkspaceManagerOptions {
  readonly rootPath: string;
}

function graphWorkspaceBinding(graphId: string): string {
  return createHash("sha256").update(graphId, "utf8").digest("hex").slice(0, 12);
}

function effectiveUid(): number {
  const getEffectiveUid = process.geteuid;
  if (typeof getEffectiveUid !== "function") {
    throw new Error("Private task workspaces require a runtime with effective-user-ID support");
  }
  return getEffectiveUid();
}

function assertPrivateDirectory(path: string, ownerUid: number, label: string): string {
  const metadata = lstatSync(path);
  if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
    throw new Error(label + " must be a real directory and must not be a symlink");
  }
  if (metadata.uid !== ownerUid) {
    throw new Error(label + " must be owned by the OAR runtime user");
  }
  if ((metadata.mode & 0o077) !== 0) {
    throw new Error(label + " must have owner-only permissions (0700)");
  }
  return realpathSync(path);
}

/**
 * Creates one private directory per task attempt. Paths remain in the host
 * manager; the scheduler and model receive only opaque workspace IDs.
 */
export class FileSystemTaskWorkspaceManager implements TaskWorkspaceManager {
  readonly #rootPath: string;
  readonly #ownerUid: number;
  readonly #active = new Map<string, string>();

  constructor(options: FileSystemTaskWorkspaceManagerOptions) {
    if (!isAbsolute(options.rootPath)) {
      throw new TypeError("rootPath must be an absolute path");
    }
    this.#ownerUid = effectiveUid();
    mkdirSync(options.rootPath, { recursive: true, mode: 0o700 });
    this.#rootPath = assertPrivateDirectory(options.rootPath, this.#ownerUid, "workspace root");
  }

  async create(input: {
    readonly graphId: string;
    readonly nodeId: string;
    readonly attempt: number;
    readonly workspaceId: string;
    readonly signal: AbortSignal;
  }): Promise<TaskWorkspace> {
    input.signal.throwIfAborted();
    if (
      typeof input.graphId !== "string" ||
      typeof input.nodeId !== "string" ||
      !Number.isSafeInteger(input.attempt) ||
      input.attempt < 1 ||
      typeof input.workspaceId !== "string" ||
      !/^workspace-[0-9a-f]{12}-[0-9a-f-]{36}$/u.test(input.workspaceId) ||
      !input.workspaceId.startsWith("workspace-" + graphWorkspaceBinding(input.graphId) + "-")
    ) {
      throw new TypeError("Task workspace identity is invalid");
    }

    const id = input.workspaceId;
    const path = join(this.#rootPath, id);
    mkdirSync(path, { mode: 0o700 });
    let registered = false;
    try {
      const resolved = assertPrivateDirectory(path, this.#ownerUid, "task workspace");
      const relativePath = relative(this.#rootPath, resolved);
      if (
        relativePath.length === 0 ||
        relativePath === ".." ||
        relativePath.startsWith(".." + sep) ||
        isAbsolute(relativePath)
      ) {
        throw new Error("Created workspace escaped the configured root");
      }
      if (this.#active.has(id)) throw new Error("Workspace identity collision");
      this.#active.set(id, resolved);
      registered = true;
    } catch (error) {
      rmSync(path, { recursive: true, force: true });
      throw error;
    }
    if (!registered) throw new Error("Workspace registration did not complete");

    let disposed = false;
    return Object.freeze({
      id,
      dispose: (): void => {
        if (disposed) return;
        const activePath = this.#active.get(id);
        if (activePath === undefined) {
          disposed = true;
          return;
        }
        const resolved = assertPrivateDirectory(activePath, this.#ownerUid, "task workspace");
        if (resolved !== activePath) throw new Error("Task workspace path changed after creation");
        rmSync(activePath, { recursive: true, force: false });
        this.#active.delete(id);
        disposed = true;
      },
    });
  }

  /**
   * Removes a workspace left behind by a process whose graph recovery lease expired.
   * The caller must first obtain the graph's new fencing lease from the durable journal.
   * Repeated calls are safe: a missing workspace is treated as successful cleanup.
   */
  disposeOrphaned(input: {
    readonly graphId: string;
    readonly nodeId: string;
    readonly attempt: number;
    readonly workspaceId: string;
  }): void {
    if (
      typeof input.graphId !== "string" ||
      typeof input.nodeId !== "string" ||
      !Number.isSafeInteger(input.attempt) ||
      input.attempt < 1 ||
      typeof input.workspaceId !== "string" ||
      !/^workspace-[0-9a-f]{12}-[0-9a-f-]{36}$/u.test(input.workspaceId) ||
      !input.workspaceId.startsWith("workspace-" + graphWorkspaceBinding(input.graphId) + "-")
    ) {
      throw new TypeError("Orphaned workspace identity is invalid");
    }
    if (this.#active.has(input.workspaceId)) {
      throw new Error("Cannot dispose a workspace that is active in this process");
    }
    const candidatePath = join(this.#rootPath, input.workspaceId);
    let metadata: ReturnType<typeof lstatSync>;
    try {
      metadata = lstatSync(candidatePath);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
      throw error;
    }
    if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
      throw new Error("Orphaned workspace must be a real directory and must not be a symlink");
    }
    const resolved = assertPrivateDirectory(candidatePath, this.#ownerUid, "orphaned task workspace");
    const relativePath = relative(this.#rootPath, resolved);
    if (
      basename(resolved) !== input.workspaceId ||
      relativePath.length === 0 ||
      relativePath === ".." ||
      relativePath.startsWith(".." + sep) ||
      isAbsolute(relativePath)
    ) {
      throw new Error("Orphaned workspace escaped the configured root");
    }
    rmSync(resolved, { recursive: true, force: false });
  }

  /** Only trusted host adapters may resolve an opaque workspace ID to a path. */
  resolveWorkspacePath(workspaceId: string): string {
    if (
      typeof workspaceId !== "string" ||
      workspaceId.length === 0 ||
      workspaceId.length > 128 ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(workspaceId)
    ) {
      throw new TypeError("Workspace ID is invalid");
    }
    const path = this.#active.get(workspaceId);
    if (path === undefined) throw new Error("Workspace is not active");
    const resolved = assertPrivateDirectory(path, this.#ownerUid, "task workspace");
    if (resolved !== path) throw new Error("Task workspace path changed after creation");
    return resolved;
  }

  /** Cleanup for host shutdown; it never follows directory symlinks. */
  disposeAll(): void {
    for (const [id, path] of this.#active) {
      const resolved = assertPrivateDirectory(path, this.#ownerUid, "task workspace");
      if (resolved !== path) throw new Error("Task workspace path changed before shutdown cleanup");
      rmSync(path, { recursive: true, force: false });
      this.#active.delete(id);
    }
  }
}
