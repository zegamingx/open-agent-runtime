import {
  createJsonSnapshot,
  type AuditEvent,
  type AuthorizationRequest,
  type JsonValue,
  type PolicyDecision,
} from "../../core/security/policy.ts";
import type { PolicyEngine } from "../../core/security/policy.ts";
import type {
  ToolHandlerContext,
  ToolRegistry,
} from "./tool-registry.ts";
import type { ProviderToolDefinition } from "../../providers/provider.ts";

export interface ToolInvocationRequest {
  readonly requestId: string;
  readonly userId: string;
  readonly agentId: string;
  readonly toolId: string;
  readonly action: string;
  /** Untrusted provider/model arguments. Never pass this object to a handler. */
  readonly arguments: unknown;
  /** Host-issued only. Never map this field from model arguments. */
  readonly approvalId?: string;
  readonly signal?: AbortSignal;
}

export type ToolExecutionStatus =
  | "executed"
  | "denied"
  | "approval-required"
  | "invalid-arguments"
  | "unknown-tool"
  | "aborted"
  | "failed";

export interface ToolExecutionAuditEvent {
  readonly eventType: "tool.execution";
  readonly sequence?: number;
  readonly timestampMs: number;
  readonly requestId: string;
  readonly userId: string;
  readonly agentId: string;
  readonly toolId: string;
  readonly action: string;
  readonly status: ToolExecutionStatus | "authorized";
  readonly code: string;
}

export interface ToolAuditSink {
  append(event: ToolExecutionAuditEvent): Promise<void>;
}

export interface ToolExecutionResult {
  readonly status: ToolExecutionStatus;
  readonly code: string;
  readonly result?: JsonValue;
  readonly policyCode?: string;
  readonly authorizationAudit?: AuditEvent;
  readonly executionAudit?: ToolExecutionAuditEvent;
}

export interface ToolExecutorOptions {
  readonly policy: PolicyEngine;
  readonly registry: ToolRegistry;
  readonly audit: ToolAuditSink;
  readonly maxArgumentBytes?: number;
  readonly maxResultBytes?: number;
  readonly now?: () => number;
}

const DEFAULT_MAX_ARGUMENT_BYTES = 64 * 1024;
const DEFAULT_MAX_RESULT_BYTES = 64 * 1024;

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * Process-local audit sink for tests and development only.
 * It does not provide durable or tamper-resistant storage.
 */
export class InMemoryToolAuditLog implements ToolAuditSink {
  readonly #events: ToolExecutionAuditEvent[] = [];

  async append(event: ToolExecutionAuditEvent): Promise<void> {
    this.#events.push(
      Object.freeze({
        ...event,
        sequence: this.#events.length + 1,
      }),
    );
  }

  snapshot(): readonly ToolExecutionAuditEvent[] {
    return Object.freeze([...this.#events]);
  }
}

/**
 * Dispatches only trusted, in-process host handlers.
 *
 * This is not an OS sandbox and does not launch scripts, shells, hooks,
 * external processes, or MCP server processes.
 */
export class ToolExecutor {
  readonly #policy: PolicyEngine;
  readonly #registry: ToolRegistry;
  readonly #audit: ToolAuditSink;
  readonly #maxArgumentBytes: number;
  readonly #maxResultBytes: number;
  readonly #now: () => number;

  constructor(options: ToolExecutorOptions) {
    this.#policy = options.policy;
    this.#registry = options.registry;
    this.#audit = options.audit;
    this.#maxArgumentBytes =
      options.maxArgumentBytes ?? DEFAULT_MAX_ARGUMENT_BYTES;
    this.#maxResultBytes =
      options.maxResultBytes ?? DEFAULT_MAX_RESULT_BYTES;
    this.#now = options.now ?? Date.now;

    if (
      !Number.isSafeInteger(this.#maxArgumentBytes) ||
      this.#maxArgumentBytes < 1
    ) {
      throw new RangeError("maxArgumentBytes must be a positive safe integer");
    }
    if (
      !Number.isSafeInteger(this.#maxResultBytes) ||
      this.#maxResultBytes < 1
    ) {
      throw new RangeError("maxResultBytes must be a positive safe integer");
    }
  }

  /** Returns provider-visible definitions from the host-owned registry. */
  providerTools(): readonly ProviderToolDefinition[] {
    return this.#registry.providerTools();
  }

  async execute(request: ToolInvocationRequest): Promise<ToolExecutionResult> {
    this.#validateIdentity(request);
    if (isAborted(request.signal)) {
      return this.#finish(request, "aborted", "ABORTED");
    }

    const registered = this.#registry.get(request.toolId, request.action);
    if (registered === undefined) {
      return this.#finish(request, "unknown-tool", "TOOL_NOT_REGISTERED");
    }

    let argumentSnapshot: JsonValue;
    try {
      argumentSnapshot = createJsonSnapshot(
        request.arguments,
        this.#maxArgumentBytes,
      ).value;
    } catch {
      return this.#finish(
        request,
        "invalid-arguments",
        "INVALID_JSON_ARGUMENTS",
      );
    }

    if (!registered.validate(argumentSnapshot)) {
      return this.#finish(
        request,
        "invalid-arguments",
        "TOOL_SCHEMA_VALIDATION_FAILED",
      );
    }

    // Capability is sourced from trusted host registration, never model input.
    const authorizationRequest: AuthorizationRequest = Object.freeze({
      requestId: request.requestId,
      userId: request.userId,
      agentId: request.agentId,
      toolId: request.toolId,
      action: request.action,
      capability: registered.capability,
      parameters: argumentSnapshot,
      ...(request.approvalId === undefined
        ? {}
        : { approvalId: request.approvalId }),
    });

    let decision: PolicyDecision;
    try {
      decision = await this.#policy.authorize(
        authorizationRequest,
        this.#now(),
      );
    } catch {
      return this.#finish(
        request,
        "failed",
        "POLICY_EVALUATION_FAILED",
      );
    }

    if (decision.effect === "deny") {
      return this.#finish(request, "denied", decision.code, decision);
    }
    if (decision.effect === "approval-required") {
      return this.#finish(
        request,
        "approval-required",
        decision.code,
        decision,
      );
    }

    const authorizedAction = decision.authorizedAction;
    if (authorizedAction === undefined) {
      return this.#finish(
        request,
        "failed",
        "POLICY_SNAPSHOT_MISSING",
        decision,
      );
    }

    const authorizationEvent = this.#event(
      request,
      "authorized",
      "AUTHORIZED",
    );
    try {
      // Write-ahead audit: do not dispatch if authorization cannot be recorded.
      await this.#audit.append(authorizationEvent);
    } catch {
      return this.#finish(
        request,
        "failed",
        "AUDIT_UNAVAILABLE",
        decision,
      );
    }

    if (isAborted(request.signal)) {
      return this.#finish(request, "aborted", "ABORTED", decision);
    }

    const context: ToolHandlerContext = Object.freeze({
      requestId: authorizedAction.requestId,
      userId: authorizedAction.userId,
      agentId: authorizedAction.agentId,
      ...(request.signal === undefined
        ? {}
        : { signal: request.signal }),
    });

    let rawResult: unknown;
    try {
      // Critical invariant: only the immutable authorized snapshot reaches
      // the trusted handler, never the original provider argument object.
      rawResult = await registered.handler(
        authorizedAction.parameters,
        context,
      );
    } catch {
      // A side effect may have happened before a handler throws.
      return this.#finish(
        request,
        "failed",
        "TOOL_HANDLER_OUTCOME_UNKNOWN",
        decision,
      );
    }

    if (isAborted(request.signal)) {
      return this.#finish(
        request,
        "aborted",
        "ABORTED_AFTER_HANDLER_OUTCOME_UNKNOWN",
        decision,
      );
    }

    let result: JsonValue;
    try {
      result = createJsonSnapshot(
        rawResult,
        this.#maxResultBytes,
      ).value;
    } catch {
      return this.#finish(
        request,
        "failed",
        "TOOL_RESULT_INVALID_OR_TOO_LARGE_OUTCOME_UNKNOWN",
        decision,
      );
    }

    const completionEvent = this.#event(
      request,
      "executed",
      "TOOL_EXECUTED",
    );
    try {
      await this.#audit.append(completionEvent);
    } catch {
      // A side effect may have happened; never report verified success.
      return this.#finish(
        request,
        "failed",
        "AUDIT_COMMIT_FAILED_OUTCOME_UNKNOWN",
        decision,
      );
    }

    return Object.freeze({
      status: "executed",
      code: "TOOL_EXECUTED",
      result,
      policyCode: decision.code,
      authorizationAudit: decision.auditEvent,
      executionAudit: completionEvent,
    });
  }

  #validateIdentity(request: ToolInvocationRequest): void {
    const fields = [
      ["requestId", request.requestId],
      ["userId", request.userId],
      ["agentId", request.agentId],
      ["toolId", request.toolId],
      ["action", request.action],
    ] as const;

    for (const [label, value] of fields) {
      if (
        typeof value !== "string" ||
        value.trim().length === 0 ||
        value.includes("\u0000")
      ) {
        throw new TypeError(label + " must be a non-empty string");
      }
    }
  }

  async #finish(
    request: ToolInvocationRequest,
    status: ToolExecutionStatus,
    code: string,
    decision?: PolicyDecision,
  ): Promise<ToolExecutionResult> {
    const event = this.#event(request, status, code);
    try {
      await this.#audit.append(event);
    } catch {
      return Object.freeze({
        status: "failed",
        code: "AUDIT_UNAVAILABLE",
        ...(decision === undefined
          ? {}
          : {
              policyCode: decision.code,
              authorizationAudit: decision.auditEvent,
            }),
      });
    }
    return Object.freeze({
      status,
      code,
      ...(decision === undefined
        ? {}
        : {
            policyCode: decision.code,
            authorizationAudit: decision.auditEvent,
          }),
      executionAudit: event,
    });
  }

  #event(
    request: ToolInvocationRequest,
    status: ToolExecutionAuditEvent["status"],
    code: string,
  ): ToolExecutionAuditEvent {
    return Object.freeze({
      eventType: "tool.execution",
      timestampMs: this.#now(),
      requestId: request.requestId,
      userId: request.userId,
      agentId: request.agentId,
      toolId: request.toolId,
      action: request.action,
      status,
      code,
    });
  }
}
