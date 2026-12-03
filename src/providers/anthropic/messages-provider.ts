import type {
  ModelProvider, ProviderContinuation, ProviderJsonValue, ProviderMessage,
  ProviderRequest, ProviderResponse, ProviderToolDefinition, ProposedToolCall,
} from "../provider.ts";

export interface AnthropicMessagesProviderOptions {
  readonly apiKey: string;
  readonly model: string;
  readonly baseUrl?: string;
  readonly apiVersion?: string;
  readonly timeoutMs?: number;
  readonly maxOutputTokens?: number;
  readonly fetcher?: typeof fetch;
}

export class AnthropicMessagesProviderError extends Error {
  readonly statusCode: number | undefined;
  readonly requestId: string | undefined;
  constructor(message: string, options: { readonly statusCode?: number; readonly requestId?: string; readonly cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "AnthropicMessagesProviderError";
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
  const candidate = value ?? "https://api.anthropic.com/v1";
  let parsed: URL;
  try { parsed = new URL(candidate); }
  catch (error) { throw new TypeError("baseUrl must be an absolute HTTP(S) URL", { cause: error }); }
  const loopback = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
    throw new TypeError("baseUrl must use HTTPS; HTTP is allowed only for loopback development endpoints");
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) throw new TypeError("baseUrl must not embed credentials");
  if (parsed.search.length > 0 || parsed.hash.length > 0) throw new TypeError("baseUrl must not contain a query string or fragment");
  return candidate.replace(/\/+$/u, "");
}

function parseResponse(
  payload: unknown,
  defaultModel: string,
  requestId: string | undefined,
  tools: readonly ProviderToolDefinition[] | undefined,
): ProviderResponse {
  const root = asRecord(payload);
  if (root === undefined || root["type"] !== "message" || !Array.isArray(root["content"])) {
    throw new AnthropicMessagesProviderError("Messages API returned an invalid message payload");
  }
  const textParts: string[] = [];
  const toolCalls: ProposedToolCall[] = [];
  const toolsByName = new Map((tools ?? []).map((tool) => [tool.name, tool]));
  for (const rawBlock of root["content"]) {
    const block = asRecord(rawBlock);
    if (block === undefined) continue;
    if (block["type"] === "text") {
      const text = readString(block["text"]);
      if (text !== undefined) textParts.push(text);
    } else if (block["type"] === "tool_use") {
      const id = readString(block["id"]);
      const name = readString(block["name"]);
      const input = asRecord(block["input"]);
      if (id === undefined || name === undefined || input === undefined) {
        throw new AnthropicMessagesProviderError("Messages API returned a malformed tool_use block");
      }
      if (id.length === 0 || id.length > 128) throw new AnthropicMessagesProviderError("Messages API returned an invalid tool_use identifier");
      const registered = toolsByName.get(name);
      toolCalls.push(Object.freeze({
        id,
        toolId: registered?.toolId ?? name,
        action: registered?.action ?? "call",
        arguments: JSON.parse(JSON.stringify(input)) as unknown,
      }));
    }
  }
  const stopReason = readString(root["stop_reason"]);
  const finishReason = toolCalls.length > 0 || stopReason === "tool_use"
    ? "tool-calls"
    : stopReason === "max_tokens"
      ? "length"
      : stopReason === "refusal"
        ? "content-filter"
        : stopReason === "end_turn" || stopReason === "stop_sequence"
          ? "stop"
          : "incomplete";
  if (textParts.length === 0 && toolCalls.length === 0 && finishReason === "incomplete") {
    throw new AnthropicMessagesProviderError("Messages API returned no usable assistant content");
  }
  let encodedContent: string;
  try { encodedContent = JSON.stringify(root["content"]); }
  catch (error) {
    throw new AnthropicMessagesProviderError("Messages API returned non-JSON continuation content", { cause: error });
  }
  const continuation: ProviderContinuation = Object.freeze({
    providerId: "anthropic-messages",
    items: Object.freeze(JSON.parse(encodedContent) as ProviderJsonValue[]),
  });
  return Object.freeze({
    text: textParts.join(""),
    finishReason,
    ...(toolCalls.length === 0 ? {} : { toolCalls: Object.freeze(toolCalls) }),
    ...(requestId === undefined ? {} : { providerRequestId: requestId }),
    model: readString(root["model"]) ?? defaultModel,
    providerContinuation: continuation,
  });
}

function toApiMessages(
  messages: readonly ProviderMessage[],
  tools: readonly ProviderToolDefinition[] | undefined,
): { readonly system: string | undefined; readonly messages: readonly Record<string, unknown>[] } {
  const systemParts: string[] = [];
  const toolsByIdentity = new Map((tools ?? []).map((tool) => [JSON.stringify([tool.toolId, tool.action]), tool.name]));
  const result: Record<string, unknown>[] = [];
  for (const message of messages) {
    if (message.role === "system") {
      if (message.content.length > 0) systemParts.push(message.content);
      continue;
    }
    if (message.role === "tool") {
      if (typeof message.toolCallId !== "string" || message.toolCallId.trim().length === 0) {
        throw new TypeError("tool messages must include a non-empty toolCallId");
      }
      result.push({
        role: "user",
        content: [{ type: "tool_result", tool_use_id: message.toolCallId, content: message.content }],
      });
      continue;
    }
    if (message.role === "assistant" && message.providerContinuation?.providerId === "anthropic-messages") {
      result.push({ role: "assistant", content: message.providerContinuation.items });
      continue;
    }
    if (message.role === "assistant" && message.toolCalls !== undefined) {
      const content: Record<string, unknown>[] = [];
      if (message.content.length > 0) content.push({ type: "text", text: message.content });
      for (const call of message.toolCalls) {
        content.push({
          type: "tool_use",
          id: call.id,
          name: toolsByIdentity.get(JSON.stringify([call.toolId, call.action])) ?? call.toolId,
          input: call.arguments,
        });
      }
      result.push({ role: "assistant", content });
      continue;
    }
    result.push({ role: message.role, content: message.content });
  }
  return {
    system: systemParts.length === 0 ? undefined : systemParts.join("\n\n"),
    messages: Object.freeze(result.map((message) => Object.freeze(message))),
  };
}

/** Anthropic Messages API adapter using Node's standard Fetch API. */
export class AnthropicMessagesProvider implements ModelProvider {
  readonly id = "anthropic-messages";
  readonly #apiKey: string;
  readonly #model: string;
  readonly #baseUrl: string;
  readonly #apiVersion: string;
  readonly #timeoutMs: number;
  readonly #maxOutputTokens: number;
  readonly #fetcher: typeof fetch;

  constructor(options: AnthropicMessagesProviderOptions) {
    if (options.apiKey.trim().length === 0) throw new TypeError("apiKey must be a non-empty string");
    if (options.model.trim().length === 0) throw new TypeError("model must be a non-empty string");
    this.#apiKey = options.apiKey.trim();
    this.#model = options.model.trim();
    this.#baseUrl = normalizeBaseUrl(options.baseUrl);
    this.#apiVersion = options.apiVersion ?? "2026-10-21";
    this.#timeoutMs = options.timeoutMs ?? 90_000;
    this.#maxOutputTokens = options.maxOutputTokens ?? 1_024;
    this.#fetcher = options.fetcher ?? globalThis.fetch;
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(this.#apiVersion)) throw new TypeError("apiVersion must use YYYY-MM-DD format");
    if (!Number.isSafeInteger(this.#timeoutMs) || this.#timeoutMs < 1) throw new RangeError("timeoutMs must be a positive safe integer");
    if (!Number.isSafeInteger(this.#maxOutputTokens) || this.#maxOutputTokens < 1) throw new RangeError("maxOutputTokens must be a positive safe integer");
    if (typeof this.#fetcher !== "function") throw new TypeError("fetcher must be a function");
  }

  async generate(request: ProviderRequest, signal?: AbortSignal): Promise<ProviderResponse> {
    if (request.temperature !== undefined && (!Number.isFinite(request.temperature) || request.temperature < 0 || request.temperature > 1)) {
      throw new TypeError("temperature must be a finite number between 0 and 1");
    }
    if (request.maxOutputTokens !== undefined && (!Number.isSafeInteger(request.maxOutputTokens) || request.maxOutputTokens < 1)) {
      throw new TypeError("maxOutputTokens must be a positive safe integer");
    }
    const apiMessages = toApiMessages(request.messages, request.tools);
    if (apiMessages.messages.length === 0) throw new TypeError("At least one non-system message is required");
    const timeoutSignal = AbortSignal.timeout(this.#timeoutMs);
    const requestSignal = signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal]);
    const body = {
      model: this.#model,
      max_tokens: request.maxOutputTokens ?? this.#maxOutputTokens,
      messages: apiMessages.messages,
      ...(apiMessages.system === undefined ? {} : { system: apiMessages.system }),
      ...(request.tools === undefined || request.tools.length === 0 ? {} : {
        tools: request.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          input_schema: tool.parameters,
        })),
      }),
      ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
    };
    let response: Response;
    try {
      response = await this.#fetcher(this.#baseUrl + "/messages", {
        method: "POST",
        headers: {
          "x-api-key": this.#apiKey,
          "anthropic-version": this.#apiVersion,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify(body),
        signal: requestSignal,
        redirect: "error",
      });
    } catch (error) {
      if (requestSignal.aborted) throw error;
      throw new AnthropicMessagesProviderError("Unable to reach the configured Messages API endpoint", { cause: error });
    }
    const requestId = response.headers.get("request-id") ?? response.headers.get("x-request-id") ?? undefined;
    if (!response.ok) {
      throw new AnthropicMessagesProviderError("Messages API returned HTTP " + String(response.status), {
        statusCode: response.status,
        ...(requestId === undefined ? {} : { requestId }),
      });
    }
    let payload: unknown;
    try { payload = await response.json(); }
    catch (error) {
      if (requestSignal.aborted) throw error;
      throw new AnthropicMessagesProviderError("Messages API returned invalid JSON", {
        ...(requestId === undefined ? {} : { requestId }),
        cause: error,
      });
    }
    return parseResponse(payload, this.#model, requestId, request.tools);
  }
}
