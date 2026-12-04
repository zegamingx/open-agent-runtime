import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  MuseWorkflowAdapter,
  validateMuseRuntimeConfiguration,
} from "../../src/adapters/muse/muse-workflow-adapter.ts";
import {
  OarCliAdapter,
  OAR_CLI_HELP,
  parseOarCliRunOptions,
} from "../../src/adapters/cli/oar-cli-adapter.ts";
import {
  DesktopRuntimeBridge,
} from "../../src/adapters/desktop/desktop-runtime-bridge.ts";
import {
  AgentRuntimeError,
} from "../../src/runtime/contracts.ts";
import {
  EdgeProtocolError,
  Esp32EdgeAdapter,
  Esp32SerialTransport,
  LinuxEdgeAdapter,
  LinuxUnixSocketTransport,
} from "../../src/adapters/edge/edge-adapters.ts";

function runtime(result = {}) {
  const calls = [];
  return {
    calls,
    runtime: {
      run: async (request) => {
        calls.push(request);
        if (result.error !== undefined) throw result.error;
        return {
          sessionId: "session-1",
          userId: request.userId,
          agentId: "agent-1",
          providerId: "provider-1",
          model: "model-1",
          text: "completed",
          finishReason: "stop",
          messages: [{ role: "system", content: "private instructions" }],
          providerTurns: 1,
          toolExecutions: [],
          completedAtMs: 100,
        };
      },
    },
  };
}

function museConfiguration() {
  return {
    schemaVersion: 1,
    defaultWorkflowId: "research",
    workflows: [
      {
        id: "research",
        name: "Research",
        description: "Research with source-aware synthesis.",
        systemInstruction: "Use the configured research process.",
        maximumInputCharacters: 2_048,
        maximumOutputTokens: 512,
      },
    ],
  };
}

function encodeFrame(value) {
  const payload = new TextEncoder().encode(JSON.stringify(value));
  const frame = new Uint8Array(payload.length + 4);
  new DataView(frame.buffer).setUint32(0, payload.length, false);
  frame.set(payload, 4);
  return frame;
}

function decodeFrame(frame) {
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  return JSON.parse(new TextDecoder().decode(frame.subarray(4)));
}

function edgeTransport(options = {}) {
  const requests = [];
  return {
    requests,
    exchange: async (frame, signal) => {
      signal.throwIfAborted();
      const request = decodeFrame(frame);
      requests.push(request);
      if (options.fail === true) throw new Error("transport failure");
      if (request.operation === "hello") {
        return encodeFrame({
          protocolVersion: options.protocolVersion ?? 1,
          operation: "hello",
          platform: options.platform ?? request.expectedPlatform,
          deviceId: "device-1",
          modelId: "edge-model-1",
          capabilities: options.capabilities ?? ["text-generation"],
          maximumInputBytes: options.maximumInputBytes ?? 4_096,
          maximumOutputBytes: options.maximumOutputBytes ?? 2_048,
        });
      }
      return encodeFrame({
        protocolVersion: 1,
        operation: "result",
        requestId: request.requestId,
        text: options.output ?? "edge response",
      });
    },
  };
}

test("validates Muse workflow configuration and delegates through the host runtime", async () => {
  const context = runtime();
  const adapter = new MuseWorkflowAdapter(context.runtime, museConfiguration());
  assert.equal(adapter.listWorkflows().length, 1);
  const result = await adapter.run({ userId: "user-1", input: "Summarize this topic." });
  assert.equal(result.workflowId, "research");
  assert.equal(result.runtimeResult.text, "completed");
  assert.equal(context.calls[0].systemInstruction, "Use the configured research process.");
  assert.equal(context.calls[0].maxOutputTokens, 512);
  assert.equal(context.calls[0].userId, "user-1");

  assert.throws(() => validateMuseRuntimeConfiguration({
    ...museConfiguration(),
    workflows: [...museConfiguration().workflows, ...museConfiguration().workflows],
  }), /unique slugs/);
  await assert.rejects(
    adapter.run({ workflowId: "unconfigured", userId: "user-1", input: "Hi" }),
    /not configured/,
  );
  await assert.rejects(
    adapter.run({ userId: "user-1", input: "x".repeat(2_049) }),
    /size limit/,
  );
});

test("CLI parser accepts only explicit run options and rejects shell-like argument injection", async () => {
  const parsed = parseOarCliRunOptions([
    "run", "--user", "user-1", "--input", "inspect this patch",
    "--system-instruction", "Review only the supplied patch.",
    "--max-output-tokens", "1024",
  ]);
  assert.deepEqual(parsed, {
    userId: "user-1",
    input: "inspect this patch",
    systemInstruction: "Review only the supplied patch.",
    maxOutputTokens: 1024,
  });
  assert.throws(() => parseOarCliRunOptions([
    "run", "--user", "user-1", "--input", "hello", ";", "rm -rf",
  ]), /unknown option or missing value/);
  assert.throws(() => parseOarCliRunOptions([
    "run", "--user", "user-1", "--user", "other", "--input", "hello",
  ]), /must not be repeated/);
  assert.throws(() => parseOarCliRunOptions([
    "run", "--user", "user-1", "--input", "hello", "--max-output-tokens", "99999",
  ]), /between 1 and 32000/);

  const context = runtime();
  const adapter = new OarCliAdapter(context.runtime);
  const result = await adapter.execute(["run", "--user", "user-1", "--input", "hello"]);
  assert.equal(result.text, "completed");
  assert.equal(context.calls.length, 1);
  assert.match(adapter.help(), /oar run/);
  assert.match(OAR_CLI_HELP, /does not execute shell commands/);
});

test("desktop bridge returns a versioned sanitized result without internal message transcripts", async () => {
  const context = runtime();
  const bridge = new DesktopRuntimeBridge(context.runtime);
  const response = await bridge.handle({
    protocolVersion: 1,
    requestId: "desktop-1",
    operation: "run",
    userId: "user-1",
    input: "hello",
  });
  assert.equal(response.ok, true);
  if (response.ok) {
    assert.equal(response.requestId, "desktop-1");
    assert.equal(response.result.text, "completed");
    assert.equal("messages" in response.result, false);
    assert.equal("systemInstruction" in response.result, false);
  }

  const failureContext = runtime({
    error: new AgentRuntimeError("PROVIDER_FAILURE", "private provider internals"),
  });
  const failure = await new DesktopRuntimeBridge(failureContext.runtime).handle({
    protocolVersion: 1,
    requestId: "desktop-2",
    operation: "run",
    userId: "user-1",
    input: "hello",
  });
  assert.equal(failure.ok, false);
  if (!failure.ok) {
    assert.equal(failure.error.code, "PROVIDER_FAILURE");
    assert.equal(failure.error.message.includes("private provider internals"), false);
  }

  const invalid = await bridge.handle({
    protocolVersion: 1,
    requestId: "desktop-3",
    operation: "run",
    userId: "user-1",
    input: "hello",
    unexpected: true,
  });
  assert.equal(invalid.ok, false);
});

test("Linux edge adapter negotiates a bounded peer and exchanges a versioned generation frame", async () => {
  const context = edgeTransport({ maximumInputBytes: 512, maximumOutputBytes: 1_024 });
  const adapter = new LinuxEdgeAdapter(context);
  const signal = new AbortController().signal;
  const capabilities = await adapter.initialize(signal);
  assert.equal(capabilities.platform, "linux");
  assert.equal(capabilities.deviceId, "device-1");
  const result = await adapter.generate("edge input", 256, signal);
  assert.equal(result.text, "edge response");
  assert.equal(result.modelId, "edge-model-1");
  assert.equal(context.requests[0].operation, "hello");
  assert.equal(context.requests[1].operation, "generate");
  assert.equal("toolCalls" in context.requests[1], false);
});

test("ESP32 edge profile enforces its smaller limits and rejects peer capability escalation", async () => {
  const context = edgeTransport({ maximumInputBytes: 2_048, maximumOutputBytes: 2_048 });
  const adapter = new Esp32EdgeAdapter(context);
  const signal = new AbortController().signal;
  assert.equal((await adapter.initialize(signal)).platform, "esp32");
  await assert.rejects(
    adapter.generate("x".repeat(2_049), 1_024, signal),
    /negotiated edge peer limit/,
  );
  assert.throws(() => new Esp32EdgeAdapter(edgeTransport()).capabilities(), EdgeProtocolError);

  const escalated = new Esp32EdgeAdapter(edgeTransport({
    capabilities: ["text-generation", "shell-execution"],
  }));
  await assert.rejects(escalated.initialize(signal), /unsupported capability/);
});

test("edge handshake rejects wrong platform, version, and oversized outputs", async () => {
  const signal = new AbortController().signal;
  const wrongPlatform = new LinuxEdgeAdapter(edgeTransport({ platform: "esp32" }));
  await assert.rejects(wrongPlatform.initialize(signal), EdgeProtocolError);
  const wrongVersion = new LinuxEdgeAdapter(edgeTransport({ protocolVersion: 2 }));
  await assert.rejects(wrongVersion.initialize(signal), EdgeProtocolError);

  const oversizedOutput = new LinuxEdgeAdapter(edgeTransport({ output: "x".repeat(400) }));
  await oversizedOutput.initialize(signal);
  await assert.rejects(oversizedOutput.generate("hello", 32, signal), /exceeded the negotiated output-byte limit/);
});

test("edge transport honors caller cancellation before invoking a peer", async () => {
  const controller = new AbortController();
  controller.abort(new Error("cancelled"));
  const context = edgeTransport();
  const adapter = new LinuxEdgeAdapter(context);
  await assert.rejects(adapter.initialize(controller.signal));
  assert.equal(context.requests.length, 0);
});

test("Linux Unix-domain socket transport performs a real framed exchange with private permissions", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "oar-edge-linux-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const socketPath = join(directory, "edge.sock");
  const server = createServer((socket) => {
    let bytes = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      bytes = Buffer.concat([bytes, chunk]);
      if (bytes.length < 4) return;
      const payloadSize = bytes.readUInt32BE(0);
      if (bytes.length < payloadSize + 4) return;
      const request = JSON.parse(bytes.subarray(4, payloadSize + 4).toString("utf8"));
      const response = request.operation === "hello"
        ? {
            protocolVersion: 1, operation: "hello", platform: "linux",
            deviceId: "unix-device", modelId: "unix-model",
            capabilities: ["text-generation"], maximumInputBytes: 512, maximumOutputBytes: 512,
          }
        : {
            protocolVersion: 1, operation: "result", requestId: request.requestId,
            text: "served by unix socket",
          };
      socket.end(Buffer.from(encodeFrame(response)));
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  chmodSync(socketPath, 0o600);
  t.after(() => new Promise((resolve) => server.close(() => resolve())));

  const adapter = new LinuxEdgeAdapter(new LinuxUnixSocketTransport(socketPath));
  const signal = new AbortController().signal;
  const peer = await adapter.initialize(signal);
  assert.equal(peer.deviceId, "unix-device");
  const result = await adapter.generate("hello linux", 128, signal);
  assert.equal(result.text, "served by unix socket");
});

test("Linux Unix-domain socket transport rejects sockets exposed to group or other users", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "oar-edge-permissions-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const socketPath = join(directory, "edge.sock");
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  chmodSync(socketPath, 0o666);
  t.after(() => new Promise((resolve) => server.close(() => resolve())));
  const adapter = new LinuxEdgeAdapter(new LinuxUnixSocketTransport(socketPath));
  await assert.rejects(
    adapter.initialize(new AbortController().signal),
    /must be private/,
  );
});

test("ESP32 serial transport reassembles partial frames and routes bounded generation", async () => {
  class FakeSerialPort {
    listeners = new Set();
    write(data, callback) {
      const request = decodeFrame(data);
      const response = request.operation === "hello"
        ? {
            protocolVersion: 1, operation: "hello", platform: "esp32",
            deviceId: "esp32-device", modelId: "tiny-model",
            capabilities: ["text-generation"], maximumInputBytes: 1_024, maximumOutputBytes: 1_024,
          }
        : {
            protocolVersion: 1, operation: "result", requestId: request.requestId,
            text: "serial response",
          };
      const frame = encodeFrame(response);
      queueMicrotask(() => {
        for (const listener of this.listeners) {
          listener(frame.subarray(0, 3));
          listener(frame.subarray(3));
        }
      });
      callback(null);
      return true;
    }
    on(_event, listener) { this.listeners.add(listener); return this; }
    off(_event, listener) { this.listeners.delete(listener); return this; }
  }
  const serial = new FakeSerialPort();
  const adapter = new Esp32EdgeAdapter(new Esp32SerialTransport(serial));
  const signal = new AbortController().signal;
  const peer = await adapter.initialize(signal);
  assert.equal(peer.deviceId, "esp32-device");
  const result = await adapter.generate("sensor summary", 256, signal);
  assert.equal(result.text, "serial response");
  assert.equal(serial.listeners.size, 0);
});

test("ESP32 serial transport becomes poisoned after interruption until the host resets it", async () => {
  class InterruptedSerialPort {
    listeners = new Set();
    write(_data, callback) { callback(null); }
    on(_event, listener) { this.listeners.add(listener); return this; }
    off(_event, listener) { this.listeners.delete(listener); return this; }
  }
  const port = new InterruptedSerialPort();
  const serial = new Esp32SerialTransport(port, { timeoutMs: 10 });
  await assert.rejects(serial.exchange(encodeFrame({ operation: "hello" }), new AbortController().signal), /timed out/);
  await assert.rejects(serial.exchange(encodeFrame({ operation: "hello" }), new AbortController().signal), /requires a host reset/);
  serial.resetAfterHostRecovery();
  assert.equal(serial instanceof Esp32SerialTransport, true);
});

test("ESP32 edge adapter rejects unsupported advertised cancellation and streaming semantics", async () => {
  const adapter = new Esp32EdgeAdapter(edgeTransport({
    capabilities: ["text-generation", "cancel"],
  }));
  await assert.rejects(adapter.initialize(new AbortController().signal), /unsupported capability/);
});
