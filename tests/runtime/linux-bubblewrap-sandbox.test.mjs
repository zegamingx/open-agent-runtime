import test from "node:test";
import assert from "node:assert/strict";
import {
  buildBubblewrapArguments,
  parseBubblewrapVersion,
} from "../../src/sandbox/linux/bubblewrap-sandbox.ts";

test("parses Bubblewrap versions and fails on invalid output", () => {
  assert.deepEqual(parseBubblewrapVersion("bubblewrap 0.13.2\n"), [0, 13, 2]);
  assert.deepEqual(parseBubblewrapVersion("bubblewrap 1.0.0"), [1, 0, 0]);
  assert.throws(() => parseBubblewrapVersion("unknown version"), /Unable to identify/);
});

test("builds a restrictive rootfs with network and process namespace isolation", () => {
  const args = buildBubblewrapArguments({
    inputWorkspacePath: "/srv/oar/snapshots/task-001",
    executable: "/usr/bin/python3.12",
    arguments: ["-c", "print('isolated')"],
    workspaceBytes: 64 * 1024 * 1024,
    temporaryBytes: 8 * 1024 * 1024,
  });

  assert.ok(args.includes("--unshare-user"));
  assert.ok(args.includes("--unshare-pid"));
  assert.ok(args.includes("--unshare-ipc"));
  assert.ok(args.includes("--unshare-net"));
  assert.ok(args.includes("--unshare-uts"));
  assert.ok(args.includes("--unshare-cgroup"));
  assert.ok(args.includes("--assert-userns-disabled"));
  assert.ok(args.includes("--disable-userns"));
  assert.ok(args.includes("--cap-drop"));
  assert.ok(args.includes("ALL"));
  assert.ok(args.includes("--new-session"));
  assert.ok(args.includes("--die-with-parent"));
  assert.ok(args.includes("--clearenv"));
  assert.ok(args.includes("--proc"));
  assert.ok(args.includes("--dev"));
  assert.ok(args.includes("--ro-bind"));
  assert.ok(args.includes("/srv/oar/snapshots/task-001"));
  assert.ok(args.includes("/input"));
  assert.equal(args.includes("--share-net"), false);
});

test("uses bounded writable tmpfs mounts and does not bind the host workspace writable", () => {
  const args = buildBubblewrapArguments({
    inputWorkspacePath: "/srv/oar/snapshots/task-002",
    executable: "/usr/bin/node",
    arguments: ["--version"],
    workspaceBytes: 128 * 1024 * 1024,
    temporaryBytes: 16 * 1024 * 1024,
  });

  const workspaceSizeIndex = args.indexOf(String(128 * 1024 * 1024));
  assert.ok(workspaceSizeIndex >= 0);
  assert.equal(args[workspaceSizeIndex + 1], "--tmpfs");
  assert.equal(args[workspaceSizeIndex + 2], "/workspace");

  const inputBindIndex = args.findIndex((value, index) =>
    value === "--ro-bind" && args[index + 1] === "/srv/oar/snapshots/task-002",
  );
  assert.ok(inputBindIndex >= 0);
  assert.equal(args[inputBindIndex + 2], "/input");
  assert.equal(args.includes("--bind"), false);
});

test("clears the environment and provides only fixed safe environment variables", () => {
  const args = buildBubblewrapArguments({
    inputWorkspacePath: "/srv/oar/snapshots/task-003",
    executable: "/usr/bin/node",
    arguments: [],
    workspaceBytes: 32 * 1024 * 1024,
    temporaryBytes: 8 * 1024 * 1024,
  });

  const envStart = args.indexOf("--clearenv");
  assert.ok(envStart >= 0);
  assert.deepEqual(args.slice(envStart), [
    "--clearenv",
    "--setenv", "PATH", "/usr/bin:/bin",
    "--setenv", "HOME", "/home/oar",
    "--setenv", "LANG", "C",
    "--setenv", "LC_ALL", "C",
    "--setenv", "OAR_SANDBOX", "bubblewrap",
    "/usr/bin/node",
  ]);
});

test("places the command and arguments after all namespace/mount policy flags", () => {
  const args = buildBubblewrapArguments({
    inputWorkspacePath: "/srv/oar/snapshots/task-004",
    executable: "/usr/bin/git",
    arguments: ["status", "--short"],
    workspaceBytes: 32 * 1024 * 1024,
    temporaryBytes: 8 * 1024 * 1024,
  });
  assert.deepEqual(args.slice(-3), ["/usr/bin/git", "status", "--short"]);
});

test("does not pass host credentials, home directories, or network sockets into the sandbox", () => {
  const args = buildBubblewrapArguments({
    inputWorkspacePath: "/srv/oar/snapshots/task-005",
    executable: "/usr/bin/node",
    arguments: [],
    workspaceBytes: 32 * 1024 * 1024,
    temporaryBytes: 8 * 1024 * 1024,
  });
  const joined = args.join(" ");
  assert.equal(joined.includes(process.env.HOME ?? "__no-home__"), false);
  assert.equal(joined.includes("/run/user/"), false);
  assert.equal(joined.includes("/var/run/"), false);
  assert.equal(joined.includes("SSH_AUTH_SOCK"), false);
  assert.equal(joined.includes("OPENAI_API_KEY"), false);
});

test("mounts the host executable filesystem read-only", () => {
  const args = buildBubblewrapArguments({
    inputWorkspacePath: "/srv/oar/snapshots/task-006",
    executable: "/usr/bin/node",
    arguments: [],
    workspaceBytes: 32 * 1024 * 1024,
    temporaryBytes: 8 * 1024 * 1024,
  });
  const roUsr = args.findIndex((value, index) =>
    value === "--ro-bind" && args[index + 1] === "/usr" && args[index + 2] === "/usr",
  );
  assert.ok(roUsr >= 0);
});
