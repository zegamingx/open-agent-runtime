import type {
  ModelProvider,
  ProviderRequest,
  ProviderResponse,
  ProviderContinuation,
  ProviderJsonValue,
  ProposedToolCall,
  ProviderToolDefinition,
} from "../provider.ts";

export interface OpenAIResponsesProviderOptions {
  readonly apiKey: string;
  readonly model: string;
  readonly baseUrl?: string;
  readonly storeResponses?: boolean;
  readonly timeoutMs?: number;
  readonly fetcher?: typeof fetch;
}

export class OpenAIResponsesProviderError extends Error {
  readonly statusCode: number | undefined;
  readonly requestId: string | undefined;

  constructor(message: string, options: { statusCode?: number; requestId?: string; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "OpenAIResponsesProviderError";
    this.statusCode = options.statusCode;
    this.requestId = options.requestId;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function normalizeBaseUrl(value: string | undefined): string {
  const candidate = value ?? "https://api.openai.com/v1";
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch (error) {
    throw new TypeError("baseUrl must be an absolute HTTP(S) URL", { cause: error });
  }

  const isLoopback = parsed.hostname === "localhost" ||
    parsed.hostname === "127.0.0.1" ||
    parsed.hostname === "[::1]";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    throw new TypeError("baseUrl must use HTTPS; HTTP is allowed only for loopback development endpoints");
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new TypeError("baseUrl must not embed credentials");
  }
  if (parsed.search.length > 0 || parsed.hash.length > 0) {
    throw new TypeError("baseUrl must not contain a query string or fragment");
  }
  return candidate.replace(/\/+$/, "");
}

function parseResponse(
  payload: unknown,
  defaultModel: string,
  requestId: string | undefined,
  tools: readonly ProviderToolDefinition[] | undefined,
): ProviderResponse {
  const root = asRecord(payload);
  if (root === undefined) {
    throw new OpenAIResponsesProviderError("Responses API returned a non-object JSON payload");
  }

  const status = readString(root["status"]);
  if (status === "failed" || status === "cancelled") {
    throw new OpenAIResponsesProviderError("Responses API did not complete the generation");
  }
  if (status !== "completed" && status !== "incomplete") {
    throw new OpenAIResponsesProviderError("Responses API returned an unsupported response status");
  }
  if (!Array.isArray(root["output"])) {
    throw new OpenAIResponsesProviderError("Responses API payload is missing the output item array");
  }

  const textParts: string[] = [];
  const toolCalls: ProposedToolCall[] = [];
  const toolsByName = new Map((tools ?? []).map((tool) => [tool.name, tool]));
  for (const rawItem of root["output"]) {
    const item = asRecord(rawItem);
    if (item === undefined) continue;

    if (item["type"] === "message" && Array.isArray(item["content"])) {
      for (const rawContent of item["content"]) {
        const content = asRecord(rawContent);
        if (content === undefined) continue;
        if (content["type"] === "output_text") {
          const text = readString(content["text"]);
          if (text !== undefined) textParts.push(text);
        } else if (content["type"] === "refusal") {
          const refusal = readString(content["refusal"]);
          if (refusal !== undefined) textParts.push(refusal);
        }
      }
    } else if (item["type"] === "function_call") {
      const callId = readString(item["call_id"]);
      const name = readString(item["name"]);
      const argumentsText = readString(item["arguments"]);
      if (callId === undefined || name === undefined || argumentsText === undefined) {
        throw new OpenAIResponsesProviderError("Responses API returned a malformed function_call item");
      }

      let parsedArguments: unknown;
      try {
        parsedArguments = JSON.parse(argumentsText);
      } catch (error) {
        throw new OpenAIResponsesProviderError("Responses API returned invalid function-call JSON", {
          cause: error,
        });
      }
      if (
        typeof parsedArguments !== "object" ||
        parsedArguments === null ||
        Array.isArray(parsedArguments)
      ) {
        throw new OpenAIResponsesProviderError("Responses API function-call arguments must be a JSON object");
      }

      if (callId.length > 64) throw new OpenAIResponsesProviderError("Responses API returned an oversized function call ID");
      const registeredTool = toolsByName.get(name);
      toolCalls.push({
        id: callId,
        toolId: registeredTool?.toolId ?? name,
        action: registeredTool?.action ?? "call",
        arguments: parsedArguments,
      });
    }
  }

  const outputText = textParts.join("");
  if (outputText.length === 0 && toolCalls.length === 0) {
    throw new OpenAIResponsesProviderError("Responses API returned no assistant text or tool call");
  }

  const incompleteDetails = asRecord(root["incomplete_details"]);
  const incompleteReason = incompleteDetails === undefined
    ? undefined
    : readString(incompleteDetails["reason"]);
  const finishReason = toolCalls.length > 0
    ? "tool-calls"
    : status === "completed"
      ? "stop"
      : incompleteReason === "max_output_tokens"
        ? "length"
        : incompleteReason === "content_filter"
          ? "content-filter"
          : "incomplete";

  const continuation: ProviderContinuation = Object.freeze({
    providerId: "openai-responses",
    items: root["output"] as unknown as ProviderJsonValue[],
  });
  return Object.freeze({
    text: outputText,
    finishReason,
    ...(toolCalls.length === 0 ? {} : { toolCalls: Object.freeze(toolCalls) }),
    ...(requestId === undefined ? {} : { providerRequestId: requestId }),
    model: readString(root["model"]) ?? defaultModel,
    providerContinuation: continuation,
  });
}

/**
 * OpenAI Responses API adapter. The core runtime remains SDK/vendor agnostic.
 * API keys are injected by trusted host code and are never read from prompts.
 */
export class OpenAIResponsesProvider implements ModelProvider {
  readonly id = "openai-responses";
  readonly #apiKey: string;
  readonly #model: string;
  readonly #baseUrl: string;
  readonly #storeResponses: boolean;
  readonly #timeoutMs: number;
  readonly #fetcher: typeof fetch;

  constructor(options: OpenAIResponsesProviderOptions) {
    if (options.apiKey.trim().length === 0) {
      throw new TypeError("apiKey must be a non-empty string");
    }
    if (options.model.trim().length === 0) {
      throw new TypeError("model must be a non-empty string");
    }
    this.#apiKey = options.apiKey.trim();
    this.#model = options.model.trim();
    this.#baseUrl = normalizeBaseUrl(options.baseUrl);
    this.#storeResponses = options.storeResponses ?? false;
    this.#timeoutMs = options.timeoutMs ?? 90_000;
    this.#fetcher = options.fetcher ?? globalThis.fetch;

    if (!Number.isSafeInteger(this.#timeoutMs) || this.#timeoutMs < 1) {
      throw new RangeError("timeoutMs must be a positive safe integer");
    }
    if (typeof this.#fetcher !== "function") {
      throw new TypeError("fetcher must be a function");
    }
  }

  async generate(request: ProviderRequest, signal?: AbortSignal): Promise<ProviderResponse> {
    if (
      request.temperature !== undefined &&
      (!Number.isFinite(request.temperature) || request.temperature < 0 || request.temperature > 2)
    ) {
      throw new TypeError("temperature must be a finite number between 0 and 2");
    }
    if (
      request.maxOutputTokens !== undefined &&
      (!Number.isSafeInteger(request.maxOutputTokens) || request.maxOutputTokens < 1)
    ) {
      throw new TypeError("maxOutputTokens must be a positive safe integer");
    }

    const timeoutSignal = AbortSignal.timeout(this.#timeoutMs);
    const requestSignal = signal === undefined
      ? timeoutSignal
      : AbortSignal.any([signal, timeoutSignal]);
    const toolsByIdentity = new Map(
      (request.tools ?? []).map((tool) => [JSON.stringify([tool.toolId, tool.action]), tool.name]),
    );
    const input = request.messages.flatMap<Record<string, unknown>>((message): Record<string, unknown>[] => {
      if (message.role === "tool") {
        if (typeof message.toolCallId !== "string" || message.toolCallId.trim().length === 0) {
          throw new TypeError("tool messages must include a non-empty toolCallId");
        }
        return [{ type: "function_call_output", call_id: message.toolCallId, output: message.content }];
      }
      if (message.role === "assistant" && message.providerContinuation?.providerId === this.id) {
        return message.providerContinuation.items.map((item): Record<string, unknown> => {
          if (item === null || typeof item !== "object" || Array.isArray(item)) {
            throw new TypeError("provider continuation items must be JSON objects");
          }
          return item as Record<string, unknown>;
        });
      }
      if (message.role === "assistant" && message.toolCalls !== undefined) {
        const items: Record<string, unknown>[] = [];
        if (message.content.length > 0) items.push({ role: "assistant", content: message.content });
        for (const call of message.toolCalls) items.push({
          type: "function_call", call_id: call.id,
          name: toolsByIdentity.get(JSON.stringify([call.toolId, call.action])) ?? call.toolId,
          arguments: JSON.stringify(call.arguments),
        });
        return items;
      }
      return [{ role: message.role, content: message.content }];
    });
    const body = {
      model: this.#model,
      input,
      store: this.#storeResponses,
      ...(request.tools === undefined || request.tools.length === 0 ? {} : {
        tools: request.tools.map((tool) => ({
          type: "function", name: tool.name, description: tool.description,
          parameters: tool.parameters, strict: false,
        })),
      }),
      ...(request.maxOutputTokens === undefined ? {} : { max_output_tokens: request.maxOutputTokens }),
      ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
    };

    let response: Response;
    try {
      response = await this.#fetcher(this.#baseUrl + "/responses", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + this.#apiKey,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(body),
        signal: requestSignal,
        redirect: "error",
      });
    } catch (error) {
      if (requestSignal.aborted) throw error;
      throw new OpenAIResponsesProviderError("Unable to reach the configured Responses API endpoint", {
        cause: error,
      });
    }

    const requestId = response.headers.get("x-request-id") ?? undefined;
    if (!response.ok) {
      throw new OpenAIResponsesProviderError(
        "Responses API returned HTTP " + String(response.status),
        { statusCode: response.status, ...(requestId === undefined ? {} : { requestId }) },
      );
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      if (requestSignal.aborted) throw error;
      throw new OpenAIResponsesProviderError("Responses API returned invalid JSON", {
        ...(requestId === undefined ? {} : { requestId }),
        cause: error,
      });
    }
    return parseResponse(payload, this.#model, requestId, request.tools);
  }
}
