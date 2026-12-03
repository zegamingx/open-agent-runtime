import test from "node:test";
import assert from "node:assert/strict";
import {
  createSandboxedCommandHandler,
  SANDBOXED_COMMAND_INPUT_SCHEMA,
} from "../../src/runtime/tools/sandboxed-command-handler.ts";

test("uses a host-fixed executable and resolves workspace through trusted host context", async () => {
  let observed;
  const handler = createSandboxedCommandHandler({
    executable: "/usr/bin/python3.12",
    workspaceResolver: {
      resolveInputWorkspaceId(context) {
        assert.equal(context.userId, "user-01");
        return "snapshot-0001";
      },
    },
    sandbox: {
      async run(invocation) {
        observed = invocation;
        return {
          status: "completed",
          exitCode: 0,
          stdout: "ok",
          stderr: "",
          outputBytes: 2,
          durationMs: 12,
          requestId: invocation.requestId,
        };
      },
    },
  });

  const controller = new AbortController();
  const result = await handler(
    { arguments: ["-c", "print('ok')"] },
    {
      requestId: "request-01",
      userId: "user-01",
      agentId: "agent-01",
      signal: controller.signal,
    },
  );

  assert.equal(observed.executable, "/usr/bin/python3.12");
  assert.deepEqual(observed.arguments, ["-c", "print('ok')"]);
  assert.equal(observed.inputWorkspaceId, "snapshot-0001");
  assert.equal(observed.signal, controller.signal);
  assert.deepEqual(result, {
    status: "completed",
    exitCode: 0,
    stdout: "ok",
    stderr: "",
    outputBytes: 2,
    durationMs: 12,
    requestId: "request-01",
  });
});

test("does not allow the model to select executable, workspace path, environment, or sandbox flags", async () => {
  let observed;
  const handler = createSandboxedCommandHandler({
    executable: "/usr/bin/git",
    workspaceResolver: {
      resolveInputWorkspaceId: () => "host-snapshot",
    },
    sandbox: {
      async run(invocation) {
        observed = invocation;
        return {
          status: "completed",
          exitCode: 0,
          stdout: "",
          stderr: "",
          outputBytes: 0,
          durationMs: 1,
          requestId: invocation.requestId,
        };
      },
    },
  });

  await handler(
    {
      arguments: ["status"],
      executable: "/bin/sh",
      workspacePath: "/etc",
      environment: { LD_PRELOAD: "/tmp/evil.so" },
      bubblewrapArgs: ["--share-net"],
    },
    {
      requestId: "request-02",
      userId: "user-01",
      agentId: "agent-01",
    },
  );

  assert.equal(observed.executable, "/usr/bin/git");
  assert.equal(observed.inputWorkspaceId, "host-snapshot");
  assert.deepEqual(observed.arguments, ["status"]);
  assert.equal(Object.hasOwn(observed, "environment"), false);
  assert.equal(Object.hasOwn(observed, "bubblewrapArgs"), false);
});

test("rejects invalid arguments even when invoked outside Ajv", async () => {
  const handler = createSandboxedCommandHandler({
    executable: "/usr/bin/git",
    workspaceResolver: { resolveInputWorkspaceId: () => "snapshot" },
    sandbox: {
      async run() {
        throw new Error("must not be called");
      },
    },
  });

  await assert.rejects(
    handler({ arguments: ["status", 1] }, {
      requestId: "request-03",
      userId: "user-01",
      agentId: "agent-01",
    }),
    /NUL-free strings/,
  );
});

test("rejects an unbounded argument list", async () => {
  const handler = createSandboxedCommandHandler({
    executable: "/usr/bin/git",
    workspaceResolver: { resolveInputWorkspaceId: () => "snapshot" },
    sandbox: {
      async run() {
        throw new Error("must not be called");
      },
    },
  });
  await assert.rejects(
    handler({ arguments: Array.from({ length: 129 }, () => "x") }, {
      requestId: "request-04",
      userId: "user-01",
      agentId: "agent-01",
    }),
    /bounded string array/,
  );
});

test("exports a strict object schema that rejects extra properties", () => {
  assert.equal(SANDBOXED_COMMAND_INPUT_SCHEMA.type, "object");
  assert.deepEqual(SANDBOXED_COMMAND_INPUT_SCHEMA.required, ["arguments"]);
  assert.equal(SANDBOXED_COMMAND_INPUT_SCHEMA.additionalProperties, false);
  assert.equal(SANDBOXED_COMMAND_INPUT_SCHEMA.properties.arguments.maxItems, 128);
});
