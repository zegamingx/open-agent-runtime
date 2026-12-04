import test from "node:test";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import {
  lstatSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { FileSystemTaskWorkspaceManager } from "../../src/core/orchestrator/filesystem-task-workspace-manager.ts";

test("creates unique private workspaces and resolves opaque IDs only through the host manager", async (t) => {
  const parent = mkdtempSync(join(tmpdir(), "oar-workspace-manager-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const manager = new FileSystemTaskWorkspaceManager({ rootPath: join(parent, "private") });
  const controller = new AbortController();
  const graphBinding = createHash("sha256").update("graph-1", "utf8").digest("hex").slice(0, 12);

  const first = await manager.create({
    graphId: "graph-1", nodeId: "node-a", attempt: 1,
    workspaceId: "workspace-" + graphBinding + "-" + "a".repeat(36),
    signal: controller.signal,
  });
  const second = await manager.create({
    graphId: "graph-1", nodeId: "node-b", attempt: 1,
    workspaceId: "workspace-" + graphBinding + "-" + "b".repeat(36),
    signal: controller.signal,
  });

  assert.notEqual(first.id, second.id);
  const firstPath = manager.resolveWorkspacePath(first.id);
  const secondPath = manager.resolveWorkspacePath(second.id);
  assert.notEqual(firstPath, secondPath);
  assert.equal(realpathSync(firstPath), firstPath);
  assert.equal((lstatSync(firstPath).mode & 0o777).toString(8), "700");
  assert.equal((lstatSync(secondPath).mode & 0o777).toString(8), "700");

  first.dispose();
  assert.throws(() => manager.resolveWorkspacePath(first.id), /not active/);
  assert.throws(() => lstatSync(firstPath), { code: "ENOENT" });

  manager.disposeAll();
  assert.throws(() => manager.resolveWorkspacePath(second.id), /not active/);

  const orphanId = "workspace-" + graphBinding + "-" + "c".repeat(36);
  const orphanPath = join(parent, "private", orphanId);
  mkdirSync(orphanPath, { mode: 0o700 });
  manager.disposeOrphaned({
    graphId: "graph-1",
    nodeId: "crashed",
    attempt: 2,
    workspaceId: orphanId,
  });
  assert.throws(() => lstatSync(orphanPath), { code: "ENOENT" });
  manager.disposeOrphaned({
    graphId: "graph-1",
    nodeId: "crashed",
    attempt: 2,
    workspaceId: orphanId,
  });
});

test("rejects a symlink as the private workspace root", (t) => {
  const parent = mkdtempSync(join(tmpdir(), "oar-workspace-symlink-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const target = join(parent, "target");
  const link = join(parent, "link");
  mkdirSync(target, { mode: 0o700 });
  symlinkSync(target, link, "dir");

  assert.throws(
    () => new FileSystemTaskWorkspaceManager({ rootPath: link }),
    /EEXIST|real directory|symlink/,
  );
});

test("rejects invalid opaque workspace IDs and unknown IDs", (t) => {
  const parent = mkdtempSync(join(tmpdir(), "oar-workspace-id-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const manager = new FileSystemTaskWorkspaceManager({ rootPath: join(parent, "private") });
  assert.throws(() => manager.resolveWorkspacePath("../escape"), /invalid/);
  assert.throws(() => manager.resolveWorkspacePath("not-active"), /not active/);
  assert.throws(() => manager.disposeOrphaned({
    graphId: "different-graph",
    nodeId: "node-a",
    attempt: 1,
    workspaceId: "workspace-" +
      createHash("sha256").update("different-graph", "utf8").digest("hex").slice(0, 12) +
      "-" + "d".repeat(36),
  }), /identity is invalid/);
});
