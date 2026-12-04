import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, isAbsolute, resolve } from "node:path";

export type EdgePlatform = "linux" | "esp32";

export interface EdgeTransport {
  /** Exchange one complete length-framed payload. The host owns socket/serial lifecycle and permissions. */
  exchange(frame: Uint8Array, signal: AbortSignal): Promise<Uint8Array>;
}

export interface EdgePeerCapabilities {
  readonly protocolVersion: 1;
  readonly platform: EdgePlatform;
  readonly deviceId: string;
  readonly modelId: string;
  readonly capabilities: readonly string[];
  readonly maximumInputBytes: number;
  readonly maximumOutputBytes: number;
}

export interface EdgeGenerationResult {
  readonly requestId: string;
  readonly platform: EdgePlatform;
  readonly deviceId: string;
  readonly modelId: string;
  readonly text: string;
}

export class EdgeProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EdgeProtocolError";
  }
}

const EDGE_CAPABILITIES = new Set(["text-generation"]);
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

function requireText(value: unknown, label: string, maximum: number): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maximum || value.includes("\u0000")) {
    throw new TypeError(label + " must be non-empty text within its size limit");
  }
  return value;
}

function requirePositiveInteger(value: unknown, label: string, maximum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new RangeError(label + " must be a positive integer within its limit");
  }
  return value;
}

function encodeFrame(value: Readonly<Record<string, unknown>>, maximumBytes: number): Uint8Array {
  const payload = encoder.encode(JSON.stringify(value));
  if (payload.byteLength > maximumBytes) {
    throw new RangeError("Edge protocol frame exceeds the adapter's maximum frame size");
  }
  const frame = new Uint8Array(payload.byteLength + 4);
  new DataView(frame.buffer).setUint32(0, payload.byteLength, false);
  frame.set(payload, 4);
  return frame;
}

function decodeFrame(frame: Uint8Array, maximumBytes: number): Record<string, unknown> {
  if (!(frame instanceof Uint8Array) || frame.byteLength < 5 || frame.byteLength > maximumBytes + 4) {
    throw new EdgeProtocolError("Edge peer returned an invalid or oversized frame");
  }
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const payloadLength = view.getUint32(0, false);
  if (payloadLength < 2 || payloadLength !== frame.byteLength - 4 || payloadLength > maximumBytes) {
    throw new EdgeProtocolError("Edge peer frame length prefix does not match its payload");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(frame.subarray(4)));
  } catch (cause) {
    throw new EdgeProtocolError("Edge peer returned invalid UTF-8 JSON: " + (cause instanceof Error ? cause.message : "decode failure"));
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new EdgeProtocolError("Edge peer message must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

abstract class BoundedEdgeAdapter {
  readonly #platform: EdgePlatform;
  readonly #transport: EdgeTransport;
  readonly #maximumFrameBytes: number;
  readonly #maximumRequestedOutputBytes: number;
  #capabilities: EdgePeerCapabilities | undefined;

  protected constructor(
    platform: EdgePlatform,
    transport: EdgeTransport,
    maximumFrameBytes: number,
    maximumRequestedOutputBytes: number,
  ) {
    this.#platform = platform;
    this.#transport = transport;
    this.#maximumFrameBytes = maximumFrameBytes;
    this.#maximumRequestedOutputBytes = maximumRequestedOutputBytes;
  }

  async initialize(signal: AbortSignal): Promise<EdgePeerCapabilities> {
    signal.throwIfAborted();
    const request = encodeFrame({
      protocolVersion: 1,
      operation: "hello",
      expectedPlatform: this.#platform,
    }, this.#maximumFrameBytes);
    const response = decodeFrame(
      await this.#transport.exchange(request, signal),
      this.#maximumFrameBytes,
    );
    if (
      response["protocolVersion"] !== 1 ||
      response["operation"] !== "hello" ||
      response["platform"] !== this.#platform ||
      !Array.isArray(response["capabilities"])
    ) {
      throw new EdgeProtocolError("Edge peer handshake protocol or platform does not match");
    }
    const capabilities = response["capabilities"].map((entry) => requireText(entry, "capability", 64));
    if (capabilities.some((entry) => !EDGE_CAPABILITIES.has(entry)) || !capabilities.includes("text-generation")) {
      throw new EdgeProtocolError("Edge peer requested an unsupported capability or lacks text generation");
    }
    const maximumInputBytes = requirePositiveInteger(
      response["maximumInputBytes"],
      "maximumInputBytes",
      this.#maximumFrameBytes,
    );
    const maximumOutputBytes = requirePositiveInteger(
      response["maximumOutputBytes"],
      "maximumOutputBytes",
      this.#maximumRequestedOutputBytes,
    );
    const peer = Object.freeze({
      protocolVersion: 1 as const,
      platform: this.#platform,
      deviceId: requireText(response["deviceId"], "deviceId", 128),
      modelId: requireText(response["modelId"], "modelId", 128),
      capabilities: Object.freeze([...new Set(capabilities)]),
      maximumInputBytes,
      maximumOutputBytes,
    });
    this.#capabilities = peer;
    return peer;
  }

  capabilities(): EdgePeerCapabilities {
    if (this.#capabilities === undefined) {
      throw new EdgeProtocolError("Edge adapter must complete handshake before generation");
    }
    return this.#capabilities;
  }

  async generate(
    inputSource: string,
    maximumOutputBytesSource: number,
    signal: AbortSignal,
  ): Promise<EdgeGenerationResult> {
    const peer = this.capabilities();
    const input = requireText(inputSource, "input", 1_000_000);
    const inputBytes = encoder.encode(input);
    if (inputBytes.byteLength > peer.maximumInputBytes) {
      throw new RangeError("Input exceeds the negotiated edge peer limit");
    }
    const maximumOutputBytes = requirePositiveInteger(
      maximumOutputBytesSource,
      "maximumOutputBytes",
      Math.min(peer.maximumOutputBytes, this.#maximumRequestedOutputBytes),
    );
    const requestId = randomUUID();
    const request = encodeFrame({
      protocolVersion: 1,
      operation: "generate",
      requestId,
      input,
      maximumOutputBytes,
    }, this.#maximumFrameBytes);
    const response = decodeFrame(
      await this.#transport.exchange(request, signal),
      this.#maximumFrameBytes,
    );
    if (
      response["protocolVersion"] !== 1 ||
      response["operation"] !== "result" ||
      response["requestId"] !== requestId
    ) throw new EdgeProtocolError("Edge generation response does not match the request");
    const text = requireText(response["text"], "edge output", this.#maximumFrameBytes);
    if (encoder.encode(text).byteLength > maximumOutputBytes) {
      throw new EdgeProtocolError("Edge peer exceeded the negotiated output-byte limit");
    }
    return Object.freeze({
      requestId,
      platform: peer.platform,
      deviceId: peer.deviceId,
      modelId: peer.modelId,
      text,
    });
  }
}


function requireTransportLimits(maximumFrameBytes: number, timeoutMs: number): void {
  if (!Number.isSafeInteger(maximumFrameBytes) || maximumFrameBytes < 64 || maximumFrameBytes > 1_048_576) {
    throw new RangeError("maximumFrameBytes must be between 64 and 1048576");
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
    throw new RangeError("timeoutMs must be between 1 and 120000");
  }
}

/** Actual Linux Unix-domain socket transport with a private-socket permission check. */
export class LinuxUnixSocketTransport implements EdgeTransport {
  readonly #socketPath: string;
  readonly #maximumFrameBytes: number;
  readonly #timeoutMs: number;

  constructor(socketPath: string, options: { readonly maximumFrameBytes?: number; readonly timeoutMs?: number } = {}) {
    if (
      !isAbsolute(socketPath) ||
      socketPath !== resolve(socketPath) ||
      socketPath !== socketPath.trim() ||
      socketPath.includes("\\u0000")
    ) {
      throw new TypeError("Linux edge socket path must be an absolute, normalized path");
    }
    this.#socketPath = socketPath;
    this.#maximumFrameBytes = options.maximumFrameBytes ?? 1_048_576;
    this.#timeoutMs = options.timeoutMs ?? 5_000;
    requireTransportLimits(this.#maximumFrameBytes, this.#timeoutMs);
  }

  async exchange(frame: Uint8Array, signal: AbortSignal): Promise<Uint8Array> {
    signal.throwIfAborted();
    if (!(frame instanceof Uint8Array) || frame.byteLength < 5 || frame.byteLength > this.#maximumFrameBytes + 4) {
      throw new RangeError("Linux edge request frame is invalid or too large");
    }
    this.#verifySocketPermissions();
    return new Promise<Uint8Array>((resolve, reject) => {
      const socket = createConnection({ path: this.#socketPath });
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let expectedBytes: number | undefined;
      let settled = false;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const cleanup = (): void => {
        if (timeout !== undefined) clearTimeout(timeout);
        signal.removeEventListener("abort", onAbort);
        socket.removeListener("data", onData);
        socket.removeListener("error", onError);
        socket.removeListener("close", onClose);
      };
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        socket.destroy();
        reject(error);
      };
      const succeed = (response: Buffer): void => {
        if (settled) return;
        settled = true;
        cleanup();
        socket.end();
        resolve(new Uint8Array(response));
      };
      const onAbort = (): void => fail(new Error("Linux edge socket operation was aborted"));
      const onError = (error: Error): void => fail(error);
      const onClose = (): void => {
        if (!settled) fail(new Error("Linux edge socket closed before a complete response frame arrived"));
      };
      const onData = (chunk: Buffer): void => {
        totalBytes += chunk.byteLength;
        if (totalBytes > this.#maximumFrameBytes + 4) {
          fail(new RangeError("Linux edge peer exceeded the configured frame limit"));
          return;
        }
        chunks.push(Buffer.from(chunk));
        const combined = Buffer.concat(chunks, totalBytes);
        if (expectedBytes === undefined && combined.byteLength >= 4) {
          expectedBytes = combined.readUInt32BE(0);
          if (expectedBytes < 2 || expectedBytes > this.#maximumFrameBytes) {
            fail(new RangeError("Linux edge peer announced an invalid frame size"));
            return;
          }
        }
        if (expectedBytes !== undefined && combined.byteLength >= expectedBytes + 4) {
          if (combined.byteLength !== expectedBytes + 4) {
            fail(new Error("Linux edge peer sent trailing bytes after a complete response frame"));
            return;
          }
          succeed(combined);
        }
      };
      timeout = setTimeout(() => fail(new Error("Linux edge socket operation timed out")), this.#timeoutMs);
      signal.addEventListener("abort", onAbort, { once: true });
      socket.on("data", onData);
      socket.on("error", onError);
      socket.on("close", onClose);
      socket.once("connect", () => {
        if (signal.aborted) {
          onAbort();
          return;
        }
        socket.write(Buffer.from(frame));
      });
    });
  }

  #verifySocketPermissions(): void {
    const directory = lstatSync(dirname(this.#socketPath));
    const socket = lstatSync(this.#socketPath);
    if (directory.isSymbolicLink() || !directory.isDirectory()) {
      throw new TypeError("Linux edge socket parent must be a real directory");
    }
    if (!socket.isSocket()) throw new TypeError("Linux edge endpoint must be a Unix-domain socket");
    if (socket.isSymbolicLink()) throw new TypeError("Linux edge socket must not be a symbolic link");
    const getEffectiveUid = process.geteuid;
    if (
      typeof getEffectiveUid !== "function" ||
      directory.uid !== getEffectiveUid() ||
      socket.uid !== getEffectiveUid()
    ) throw new Error("Linux edge socket and parent directory must be owned by the runtime user");
    if ((directory.mode & 0o077) !== 0 || (socket.mode & 0o077) !== 0) {
      throw new Error("Linux edge socket must be private and its parent directory must be private");
    }
  }
}

/** Minimal serial-port shape; the host owns opening, selecting, and closing the physical port. */
export interface EdgeSerialPort {
  write(
    data: Uint8Array,
    callback: (error?: Error | null) => void,
  ): unknown;
  on(event: "data", listener: (chunk: Uint8Array) => void): unknown;
  off(event: "data", listener: (chunk: Uint8Array) => void): unknown;
}

/** ESP32 serial transport. It serializes exchanges and accepts partial serial reads safely. */
export class Esp32SerialTransport implements EdgeTransport {
  readonly #port: EdgeSerialPort;
  readonly #maximumFrameBytes: number;
  readonly #timeoutMs: number;
  #active = false;
  #poisoned = false;

  constructor(
    port: EdgeSerialPort,
    options: { readonly maximumFrameBytes?: number; readonly timeoutMs?: number } = {},
  ) {
    this.#port = port;
    this.#maximumFrameBytes = options.maximumFrameBytes ?? 16_384;
    this.#timeoutMs = options.timeoutMs ?? 5_000;
    requireTransportLimits(this.#maximumFrameBytes, this.#timeoutMs);
  }

  async exchange(frame: Uint8Array, signal: AbortSignal): Promise<Uint8Array> {
    signal.throwIfAborted();
    if (this.#poisoned) {
      throw new Error("ESP32 serial transport requires a host reset after an interrupted or invalid frame");
    }
    if (this.#active) throw new Error("ESP32 serial transport allows only one in-flight request");
    if (!(frame instanceof Uint8Array) || frame.byteLength < 5 || frame.byteLength > this.#maximumFrameBytes + 4) {
      throw new RangeError("ESP32 serial request frame is invalid or too large");
    }
    this.#active = true;
    try {
      return await new Promise<Uint8Array>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let expectedBytes: number | undefined;
        let settled = false;
        let timeout: ReturnType<typeof setTimeout> | undefined;
        const cleanup = (): void => {
          if (timeout !== undefined) clearTimeout(timeout);
          signal.removeEventListener("abort", onAbort);
          this.#port.off("data", onData);
        };
        const finishError = (error: Error): void => {
          if (settled) return;
          settled = true;
          this.#poisoned = true;
          cleanup();
          reject(error);
        };
        const finishSuccess = (response: Buffer): void => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(new Uint8Array(response));
        };
        const onAbort = (): void => finishError(new Error("ESP32 serial operation was aborted"));
        const onData = (chunk: Uint8Array): void => {
          totalBytes += chunk.byteLength;
          if (totalBytes > this.#maximumFrameBytes + 4) {
            finishError(new RangeError("ESP32 serial peer exceeded the configured frame limit"));
            return;
          }
          chunks.push(Buffer.from(chunk));
          const combined = Buffer.concat(chunks, totalBytes);
          if (expectedBytes === undefined && combined.byteLength >= 4) {
            expectedBytes = combined.readUInt32BE(0);
            if (expectedBytes < 2 || expectedBytes > this.#maximumFrameBytes) {
              finishError(new RangeError("ESP32 serial peer announced an invalid frame size"));
              return;
            }
          }
          if (expectedBytes !== undefined && combined.byteLength >= expectedBytes + 4) {
            if (combined.byteLength !== expectedBytes + 4) {
              finishError(new Error("ESP32 serial peer sent trailing bytes after a complete response frame"));
              return;
            }
            finishSuccess(combined);
          }
        };
        timeout = setTimeout(
          () => finishError(new Error("ESP32 serial operation timed out")),
          this.#timeoutMs,
        );
        signal.addEventListener("abort", onAbort, { once: true });
        this.#port.on("data", onData);
        this.#port.write(frame, (error) => {
          if (error !== undefined && error !== null) finishError(error);
        });
      });
    } catch (error) {
      this.#poisoned = true;
      throw error;
    } finally {
      this.#active = false;
    }
  }

  /** Call only after the host has physically reset/flushed the serial device. */
  resetAfterHostRecovery(): void {
    if (this.#active) throw new Error("Cannot reset ESP32 serial transport while a request is active");
    this.#poisoned = false;
  }
}

/** Linux edge profile. The host injects a local-socket transport and owns filesystem/socket permissions. */
export class LinuxEdgeAdapter extends BoundedEdgeAdapter {
  constructor(transport: EdgeTransport) {
    super("linux", transport, 1_048_576, 262_144);
  }
}

/** ESP32 edge profile. The host injects its serial transport; no serial package is loaded by the core. */
export class Esp32EdgeAdapter extends BoundedEdgeAdapter {
  constructor(transport: EdgeTransport) {
    super("esp32", transport, 16_384, 4_096);
  }
}
