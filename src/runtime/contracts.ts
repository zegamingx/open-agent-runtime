import type { ProviderFinishReason, ProviderMessage } from "../providers/provider.ts";
import type { ToolExecutionStatus } from "./tools/tool-executor.ts";
export interface AgentRunRequest {
  readonly userId: string;
  readonly input: string;
  readonly systemInstruction?: string;
  readonly maxOutputTokens?: number;
  readonly signal?: AbortSignal;
}
export interface AgentToolExecutionSummary {
  readonly toolCallId: string;
  readonly toolId: string;
  readonly action: string;
  readonly status: ToolExecutionStatus;
  readonly code: string;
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
  readonly providerTurns: number;
  readonly toolExecutions: readonly AgentToolExecutionSummary[];
  readonly completedAtMs: number;
}
export type RuntimeFailureCode =
  | "INVALID_REQUEST" | "ABORTED" | "PROVIDER_FAILURE" | "PROVIDER_PROTOCOL_ERROR"
  | "OUTPUT_LIMIT_EXCEEDED" | "CONTEXT_LIMIT_EXCEEDED" | "PROVIDER_TURN_LIMIT_EXCEEDED"
  | "TOOL_CALL_LIMIT_EXCEEDED" | "TOOL_EXECUTION_FAILED" | "APPROVAL_RESOLUTION_FAILED"
  | "TOOL_EXECUTION_NOT_AVAILABLE" | "JOURNAL_FAILURE" | "TASK_NOT_FOUND"
  | "RECOVERY_STATE_INVALID" | "PROVIDER_RETRY_REQUIRED";
export class AgentRuntimeError extends Error {
  readonly code: RuntimeFailureCode;
  constructor(code: RuntimeFailureCode, message: string, options?: ErrorOptions) {
    super(message, options); this.name = "AgentRuntimeError"; this.code = code;
  }
}
export class RuntimeJournalError extends AgentRuntimeError {
  constructor(cause: unknown) {
    super("JOURNAL_FAILURE", "The runtime event journal could not persist a lifecycle event.", { cause });
    this.name = "RuntimeJournalError";
  }
}
export class ToolExecutionUnavailableError extends AgentRuntimeError {
  constructor() {
    super("TOOL_EXECUTION_NOT_AVAILABLE", "The provider proposed tool calls, but no verified execution boundary is enabled.");
    this.name = "ToolExecutionUnavailableError";
  }
}
