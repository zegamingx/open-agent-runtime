import type {
  ModelProvider,
  ProviderMessage,
  ProviderRequest,
  ProviderResponse,
} from "../providers/provider.ts";
import { AgentRuntimeError, RuntimeJournalError, ToolExecutionUnavailableError } from "./contracts.ts";
import type { AgentRunRequest, AgentRunResult } from "./contracts.ts";
import type { RuntimeEventJournal } from "./event-journal.ts";

export interface AgentRuntimeOptions {
  readonly provider: ModelProvider;
  readonly journal: RuntimeEventJournal;
  readonly agentId?: string;
  readonly maxInputCharacters?: number;
  readonly maxOutputCharacters?: number;
  readonly now?: () => number;
  readonly createId?: () => string;
}

const DEFAULT_MAX_INPUT_CHARACTERS = 32_000;
const DEFAULT_MAX_OUTPUT_CHARACTERS = 64_000;

function validateRequest(request: AgentRunRequest, maxInputCharacters: number): void {
  if (
    typeof request.userId !== "string" ||
    request.userId.trim().length === 0 ||
    request.userId.includes("\\u0000")
  ) {
    throw new AgentRuntimeError("INVALID_REQUEST", "userId must be a non-empty string.");
  }
  if (typeof request.input !== "string" || request.input.trim().length === 0) {
    throw new AgentRuntimeError("INVALID_REQUEST", "input must be a non-empty string.");
  }
  if (request.input.length > maxInputCharacters) {
    throw new AgentRuntimeError("INVALID_REQUEST", "input exceeds the configured character limit.");
  }
  if (
    request.systemInstruction !== undefined &&
    (typeof request.systemInstruction !== "string" || request.systemInstruction.length > maxInputCharacters)
  ) {
    throw new AgentRuntimeError("INVALID_REQUEST", "systemInstruction exceeds the configured character limit.");
  }
  if (
    request.maxOutputTokens !== undefined &&
    (!Number.isSafeInteger(request.maxOutputTokens) || request.maxOutputTokens < 1)
  ) {
    throw new AgentRuntimeError("INVALID_REQUEST", "maxOutputTokens must be a positive safe integer.");
  }
}

function validateProviderResponse(response: ProviderResponse): void {
  if (response === null || typeof response !== "object" || typeof response.text !== "string") {
    throw new AgentRuntimeError("PROVIDER_PROTOCOL_ERROR", "Provider returned an invalid response shape.");
  }
  const finishReasons = ["stop", "length", "content-filter", "incomplete", "tool-calls"] as const;
  if (!finishReasons.includes(response.finishReason)) {
    throw new AgentRuntimeError("PROVIDER_PROTOCOL_ERROR", "Provider returned an unsupported finish reason.");
  }
  if (response.toolCalls !== undefined && !Array.isArray(response.toolCalls)) {
    throw new AgentRuntimeError("PROVIDER_PROTOCOL_ERROR", "Provider toolCalls must be an array.");
  }
}

/** Single-agent, single-turn runtime. Tool execution remains disabled until a verified executor exists. */
export class AgentRuntime {
  readonly #provider: ModelProvider;
  readonly #journal: RuntimeEventJournal;
  readonly #agentId: string;
  readonly #maxInputCharacters: number;
  readonly #maxOutputCharacters: number;
  readonly #now: () => number;
  readonly #createId: () => string;

  constructor(options: AgentRuntimeOptions) {
    if (options.provider.id.trim().length === 0) {
      throw new TypeError("provider.id must be a non-empty string");
    }
    this.#provider = options.provider;
    this.#journal = options.journal;
    this.#agentId = options.agentId ?? "agent.default";
    if (this.#agentId.trim().length === 0) {
      throw new TypeError("agentId must be a non-empty string");
    }
    this.#maxInputCharacters = options.maxInputCharacters ?? DEFAULT_MAX_INPUT_CHARACTERS;
    this.#maxOutputCharacters = options.maxOutputCharacters ?? DEFAULT_MAX_OUTPUT_CHARACTERS;
    this.#now = options.now ?? Date.now;
    this.#createId = options.createId ?? (() => globalThis.crypto.randomUUID());

    if (!Number.isSafeInteger(this.#maxInputCharacters) || this.#maxInputCharacters < 1) {
      throw new RangeError("maxInputCharacters must be a positive safe integer");
    }
    if (!Number.isSafeInteger(this.#maxOutputCharacters) || this.#maxOutputCharacters < 1) {
      throw new RangeError("maxOutputCharacters must be a positive safe integer");
    }
  }

  async run(request: AgentRunRequest): Promise<AgentRunResult> {
    validateRequest(request, this.#maxInputCharacters);
    request.signal?.throwIfAborted();

    const sessionId = this.#createId();
    const startedAtMs = this.#now();
    const messages: ProviderMessage[] = [];
    if (request.systemInstruction !== undefined && request.systemInstruction.length > 0) {
      messages.push(Object.freeze({ role: "system", content: request.systemInstruction }));
    }
    messages.push(Object.freeze({ role: "user", content: request.input }));

    await this.#append("run.started", sessionId, request.userId, {
      inputCharacters: request.input.length,
      hasSystemInstruction: request.systemInstruction !== undefined,
    }, startedAtMs);

    try {
      request.signal?.throwIfAborted();
      await this.#append("provider.requested", sessionId, request.userId, {
        messageCount: messages.length,
      });

      const providerRequest: ProviderRequest = Object.freeze({
        messages: Object.freeze([...messages]),
        ...(request.maxOutputTokens === undefined ? {} : { maxOutputTokens: request.maxOutputTokens }),
      });
      const response = await this.#provider.generate(providerRequest, request.signal);
      request.signal?.throwIfAborted();
      validateProviderResponse(response);

      await this.#append("provider.responded", sessionId, request.userId, {
        outputCharacters: response.text.length,
        finishReason: response.finishReason,
        proposedToolCalls: response.toolCalls?.length ?? 0,
      });

      if ((response.toolCalls?.length ?? 0) > 0 || response.finishReason === "tool-calls") {
        throw new ToolExecutionUnavailableError();
      }
      if (response.text.length > this.#maxOutputCharacters) {
        throw new AgentRuntimeError(
          "OUTPUT_LIMIT_EXCEEDED",
          "Provider output exceeds the configured character limit.",
        );
      }

      const completedAtMs = this.#now();
      await this.#append("run.completed", sessionId, request.userId, {
        durationMs: Math.max(0, completedAtMs - startedAtMs),
        outputCharacters: response.text.length,
      }, completedAtMs);

      return Object.freeze({
        sessionId,
        userId: request.userId,
        agentId: this.#agentId,
        providerId: this.#provider.id,
        ...(response.model === undefined ? {} : { model: response.model }),
        text: response.text,
        finishReason: response.finishReason,
        messages: Object.freeze([...messages, Object.freeze({ role: "assistant", content: response.text })]),
        completedAtMs,
      });
    } catch (error) {
      const failureCode = this.#failureCode(error, request.signal);
      try {
        await this.#append("run.failed", sessionId, request.userId, {
          failureCode,
        });
      } catch (journalError) {
        throw new AggregateError(
          [error, journalError],
          "The run failed and its terminal journal event could not be persisted.",
          { cause: error },
        );
      }
      throw error;
    }
  }

  #failureCode(error: unknown, signal: AbortSignal | undefined): string {
    if (signal?.aborted === true || (error instanceof Error && error.name === "AbortError")) {
      return "ABORTED";
    }
    if (error instanceof AgentRuntimeError) return error.code;
    return "PROVIDER_FAILURE";
  }

  async #append(
    type: "run.started" | "provider.requested" | "provider.responded" | "run.completed" | "run.failed",
    sessionId: string,
    userId: string,
    data: Readonly<Record<string, string | number | boolean>>,
    occurredAtMs: number = this.#now(),
  ): Promise<void> {
    try {
      await this.#journal.append({
        eventId: this.#createId(),
        occurredAtMs,
        type,
        sessionId,
        userId,
        agentId: this.#agentId,
        providerId: this.#provider.id,
        data,
      });
    } catch (error) {
      throw new RuntimeJournalError(error);
    }
  }
}
