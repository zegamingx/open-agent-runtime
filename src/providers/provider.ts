export type MessageRole = "system" | "user" | "assistant";
export type ProviderFinishReason =
  | "stop"
  | "length"
  | "content-filter"
  | "incomplete"
  | "tool-calls";

export interface ProviderMessage {
  readonly role: MessageRole;
  readonly content: string;
}

export interface ProviderRequest {
  readonly messages: readonly ProviderMessage[];
  readonly temperature?: number;
  readonly maxOutputTokens?: number;
}

export interface ProposedToolCall {
  readonly id: string;
  readonly toolId: string;
  readonly action: string;
  readonly arguments: unknown;
}

export interface ProviderResponse {
  readonly text: string;
  readonly finishReason: ProviderFinishReason;
  readonly toolCalls?: readonly ProposedToolCall[];
  readonly providerRequestId?: string;
  readonly model?: string;
}

export interface ModelProvider {
  readonly id: string;
  generate(request: ProviderRequest, signal?: AbortSignal): Promise<ProviderResponse>;
}
