import {
  lstatSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import type { TaskWorkspace, TaskWorkspaceManager } from "./task-graph-scheduler.ts";

export interface FileSystemTaskWorkspaceManagerOptions {
  readonly rootPath: string;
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
    readonly signal: AbortSignal;
  }): Promise<TaskWorkspace> {
    input.signal.throwIfAborted();
    if (
      typeof input.graphId !== "string" ||
      typeof input.nodeId !== "string" ||
      !Number.isSafeInteger(input.attempt) ||
      input.attempt < 1
    ) {
      throw new TypeError("Task workspace identity is invalid");
    }

    const path = mkdtempSync(join(this.#rootPath, "workspace-"));
    const id = basename(path);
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
