import { AgentRuntimeError } from "../../runtime/contracts.ts";
import type { AgentRuntime } from "../../runtime/agent-runtime.ts";
import type { AgentRunResult } from "../../runtime/contracts.ts";

export interface DesktopRunRequest {
  readonly protocolVersion: 1;
  readonly requestId: string;
  readonly operation: "run";
  readonly userId: string;
  readonly input: string;
  readonly systemInstruction?: string;
  readonly maxOutputTokens?: number;
}

export interface DesktopRunResult {
  readonly sessionId: string;
  readonly userId: string;
  readonly agentId: string;
  readonly providerId: string;
  readonly model?: string;
  readonly text: string;
  readonly finishReason: AgentRunResult["finishReason"];
  readonly providerTurns: number;
  readonly toolExecutions: AgentRunResult["toolExecutions"];
  readonly completedAtMs: number;
}

export type DesktopBridgeResponse =
  | Readonly<{ protocolVersion: 1; requestId: string; ok: true; result: DesktopRunResult }>
  | Readonly<{ protocolVersion: 1; requestId: string; ok: false; error: Readonly<{ code: string; message: string }> }>;

function requireText(value: unknown, label: string, maximum: number): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maximum || value.includes("\u0000")) {
    throw new TypeError(label + " must be non-empty text within its size limit");
  }
  return value;
}

function normalizeRequest(source: DesktopRunRequest): DesktopRunRequest {
  if (source === null || typeof source !== "object" || Array.isArray(source)) {
    throw new TypeError("Desktop bridge request must be an object");
  }
  const prototype = Object.getPrototypeOf(source);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError("Desktop bridge request must be a plain object");
  }
  const keys = Reflect.ownKeys(source);
  const expected = [
    "input", "operation", "protocolVersion", "requestId", "userId",
    ...(Object.hasOwn(source, "systemInstruction") ? ["systemInstruction"] : []),
    ...(Object.hasOwn(source, "maxOutputTokens") ? ["maxOutputTokens"] : []),
  ].sort();
  if (
    keys.length !== expected.length ||
    keys.some((key) => typeof key !== "string") ||
    (keys as string[]).sort().some((key, index) => key !== expected[index])
  ) throw new TypeError("Desktop bridge request contains unsupported fields");
  const read = (key: string): unknown => {
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    if (descriptor === undefined || descriptor.enumerable !== true || !("value" in descriptor)) {
      throw new TypeError("Desktop bridge requests must use enumerable data properties");
    }
    return descriptor.value;
  };
  if (read("protocolVersion") !== 1 || read("operation") !== "run") {
    throw new TypeError("Desktop bridge protocol version or operation is unsupported");
  }
  const requestId = requireText(read("requestId"), "requestId", 128);
  const userId = requireText(read("userId"), "userId", 256);
  const input = requireText(read("input"), "input", 32_768);
  const systemInstruction = Object.hasOwn(source, "systemInstruction")
    ? requireText(read("systemInstruction"), "systemInstruction", 16_384)
    : undefined;
  const maxOutputTokens = Object.hasOwn(source, "maxOutputTokens") ? read("maxOutputTokens") : undefined;
  if (maxOutputTokens !== undefined && (
    typeof maxOutputTokens !== "number" ||
    !Number.isSafeInteger(maxOutputTokens) ||
    maxOutputTokens < 1 ||
    maxOutputTokens > 32_000
  )) throw new RangeError("maxOutputTokens must be between 1 and 32000");
  return Object.freeze({
    protocolVersion: 1,
    requestId,
    operation: "run",
    userId,
    input,
    ...(systemInstruction === undefined ? {} : { systemInstruction }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
  });
}

function toDesktopResult(result: AgentRunResult): DesktopRunResult {
  return Object.freeze({
    sessionId: result.sessionId,
    userId: result.userId,
    agentId: result.agentId,
    providerId: result.providerId,
    ...(result.model === undefined ? {} : { model: result.model }),
    text: result.text,
    finishReason: result.finishReason,
    providerTurns: result.providerTurns,
    toolExecutions: result.toolExecutions,
    completedAtMs: result.completedAtMs,
  });
}

/** Versioned desktop IPC boundary; process transport and UI permissions remain host-owned. */
export class DesktopRuntimeBridge {
  readonly #runtime: AgentRuntime;

  constructor(runtime: AgentRuntime) {
    this.#runtime = runtime;
  }

  async handle(source: DesktopRunRequest, signal?: AbortSignal): Promise<DesktopBridgeResponse> {
    let requestId = "invalid-request";
    try {
      const request = normalizeRequest(source);
      requestId = request.requestId;
      signal?.throwIfAborted();
      const result = await this.#runtime.run({
        userId: request.userId,
        input: request.input,
        ...(request.systemInstruction === undefined ? {} : { systemInstruction: request.systemInstruction }),
        ...(request.maxOutputTokens === undefined ? {} : { maxOutputTokens: request.maxOutputTokens }),
        ...(signal === undefined ? {} : { signal }),
      });
      return Object.freeze({
        protocolVersion: 1,
        requestId,
        ok: true,
        result: toDesktopResult(result),
      });
    } catch (error) {
      const code = signal?.aborted === true
        ? "ABORTED"
        : error instanceof AgentRuntimeError
          ? error.code
          : error instanceof Error && error.name === "AbortError"
            ? "ABORTED"
            : "RUNTIME_FAILURE";
      return Object.freeze({
        protocolVersion: 1,
        requestId,
        ok: false,
        error: Object.freeze({
          code,
          message: code === "ABORTED" ? "The runtime request was cancelled." : "The runtime request could not be completed.",
        }),
      });
    }
  }
}
