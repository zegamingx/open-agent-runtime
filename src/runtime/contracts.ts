import type {
  ProviderFinishReason,
  ProviderMessage,
} from "../providers/provider.ts";

export interface AgentRunRequest {
  readonly userId: string;
  readonly input: string;
  readonly systemInstruction?: string;
  readonly maxOutputTokens?: number;
  readonly signal?: AbortSignal;
}

export interface AgentRunResult {
  readonly sessionId: string;
  readonly userId: string;
  readonly agentId: string;
  readonly providerId: string;
  readonly model?: string;
  readonly text: string;
  readonly finishReason: Exclude<ProviderFinishReason, "tool-calls">;
  readonly messages: readonly ProviderMessage[];
  readonly completedAtMs: number;
}

export type RuntimeFailureCode =
  | "INVALID_REQUEST"
  | "ABORTED"
  | "PROVIDER_FAILURE"
  | "PROVIDER_PROTOCOL_ERROR"
  | "OUTPUT_LIMIT_EXCEEDED"
  | "TOOL_EXECUTION_NOT_AVAILABLE";

export class AgentRuntimeError extends Error {
  readonly code: RuntimeFailureCode;

  constructor(code: RuntimeFailureCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "AgentRuntimeError";
    this.code = code;
  }
}

export class ToolExecutionUnavailableError extends AgentRuntimeError {
  constructor() {
    super(
      "TOOL_EXECUTION_NOT_AVAILABLE",
      "The provider proposed tool calls, but no verified execution boundary is enabled.",
    );
    this.name = "ToolExecutionUnavailableError";
  }
}
