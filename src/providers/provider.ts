export type MessageRole = "system" | "user" | "assistant" | "tool";
export type ProviderFinishReason = "stop" | "length" | "content-filter" | "incomplete" | "tool-calls";
export type ProviderJsonValue = null | boolean | number | string | readonly ProviderJsonValue[] | { readonly [key: string]: ProviderJsonValue };
/** Opaque provider output items required for stateless continuation. */
export interface ProviderContinuation {
  readonly providerId: string;
  readonly items: readonly ProviderJsonValue[];
}
export interface ProposedToolCall {
  readonly id: string;
  readonly toolId: string;
  readonly action: string;
  readonly arguments: unknown;
}
/** Host-derived function definition. Handlers and policy are never exposed. */
export interface ProviderToolDefinition {
  readonly name: string;
  readonly toolId: string;
  readonly action: string;
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
}
export interface ProviderMessage {
  readonly role: MessageRole;
  readonly content: string;
  readonly toolCallId?: string;
  readonly toolCalls?: readonly ProposedToolCall[];
  /** Transient adapter state; never stored in the journal or public result. */
  readonly providerContinuation?: ProviderContinuation;
}
export interface ProviderRequest {
  readonly messages: readonly ProviderMessage[];
  readonly tools?: readonly ProviderToolDefinition[];
  readonly temperature?: number;
  readonly maxOutputTokens?: number;
}
export interface ProviderResponse {
  readonly text: string;
  readonly finishReason: ProviderFinishReason;
  readonly toolCalls?: readonly ProposedToolCall[];
  readonly providerRequestId?: string;
  readonly model?: string;
  readonly providerContinuation?: ProviderContinuation;
}
export interface ModelProvider {
  readonly id: string;
  generate(request: ProviderRequest, signal?: AbortSignal): Promise<ProviderResponse>;
}
