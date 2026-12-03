import type { JsonValue } from "../core/security/policy.ts";
import type { PersistentToolAuditEvent } from "./storage/sqlite-runtime-store.ts";
import type { StoredTask } from "./storage/sqlite-conversation-store.ts";

export type RecoveryDisposition =
  | "terminal"
  | "safe-to-resume"
  | "provider-retry-required"
  | "safe-to-dispatch"
  | "manual-reconciliation-required";

export interface TaskRecoveryAssessment {
  readonly taskId: string;
  readonly disposition: RecoveryDisposition;
  readonly reason: string;
  readonly requestId?: string;
  readonly matchingAuditEvents: number;
}

/** A host-supplied reader whose read method verifies the complete audit chain. */
export interface RecoveryAuditReader {
  readAuditEvents(): readonly PersistentToolAuditEvent[];
}

/** Raised when a persisted task cannot be resumed without guessing about side effects. */
export class TaskRecoveryError extends Error {
  readonly assessment: TaskRecoveryAssessment;

  constructor(assessment: TaskRecoveryAssessment) {
    super("Task recovery is not safe: " + assessment.disposition + ". " + assessment.reason);
    this.name = "TaskRecoveryError";
    this.assessment = assessment;
  }
}

/**
 * Classifies a persisted task without performing side effects.
 *
 * The caller must obtain auditEvents from a reader that verifies the complete
 * append-only audit chain (SqliteRuntimeStore.readAuditEvents does this).
 * An empty but unverified audit list is never evidence that dispatch did not
 * start.
 */
export function assessTaskRecovery(
  task: StoredTask,
  auditEvents: readonly PersistentToolAuditEvent[],
  auditIntegrityVerified: boolean,
): TaskRecoveryAssessment {
  if (task.status === "completed" || task.status === "failed" || task.status === "interrupted") {
    return Object.freeze({
      taskId: task.taskId,
      disposition: "terminal",
      reason: "The task already has a terminal persisted status.",
      matchingAuditEvents: 0,
    });
  }

  if (task.status === "needs-attention" && task.phase !== "tool-dispatching") {
    throw new TypeError("A needs-attention task must identify its uncertain tool dispatch.");
  }

  if (task.phase === "provider-pending" || task.phase === "tool-pending") {
    return Object.freeze({
      taskId: task.taskId,
      disposition: "safe-to-resume",
      reason: task.phase === "tool-pending"
        ? "No tool dispatch is in flight; the next tool index and conversation checkpoint are durable."
        : "No tool side effect is in flight; the provider request can be reconstructed from the encrypted conversation.",
      matchingAuditEvents: 0,
    });
  }

  if (task.phase === "awaiting-provider") {
    return Object.freeze({
      taskId: task.taskId,
      disposition: "provider-retry-required",
      reason: "The provider request may have completed before the process stopped. Retrying can incur duplicate provider cost, but no tool side effect is implied by this phase.",
      matchingAuditEvents: 0,
    });
  }

  const active = task.checkpoint["activeToolDispatch"];
  if (active === null || typeof active !== "object" || Array.isArray(active)) {
    throw new TypeError("Tool-dispatching task is missing a valid activeToolDispatch checkpoint.");
  }
  const dispatch = active as Readonly<Record<string, JsonValue>>;
  if (
    typeof dispatch["requestId"] !== "string" ||
    typeof dispatch["toolCallId"] !== "string" ||
    typeof dispatch["toolId"] !== "string" ||
    typeof dispatch["action"] !== "string"
  ) {
    throw new TypeError("Tool-dispatching task has an invalid activeToolDispatch identity.");
  }

  const requestId = dispatch["requestId"];
  const requestEvents = auditEvents.filter((event) => event.requestId === requestId);
  const identityMismatch = requestEvents.some((event) =>
    event.userId !== task.userId ||
    event.agentId !== task.agentId ||
    event.toolId !== dispatch["toolId"] ||
    event.action !== dispatch["action"]
  );
  const matches = requestEvents.filter((event) =>
    event.userId === task.userId &&
    event.agentId === task.agentId &&
    event.toolId === dispatch["toolId"] &&
    event.action === dispatch["action"]
  );

  if (!auditIntegrityVerified || identityMismatch) {
    return Object.freeze({
      taskId: task.taskId,
      disposition: "manual-reconciliation-required",
      reason: identityMismatch
        ? "The request ID appears in the audit chain with a different owner or tool identity; recovery must fail closed."
        : "The audit chain has not been verified; absence of an event cannot prove that the handler was not dispatched.",
      requestId,
      matchingAuditEvents: matches.length,
    });
  }

  const authorized = matches.filter((event) => event.status === "authorized");
  const executed = matches.filter((event) => event.status === "executed");
  const preDispatchStatuses = new Set([
    "approval-required", "denied", "invalid-arguments", "unknown-tool", "aborted", "failed",
  ]);
  if (
    authorized.length === 0 &&
    executed.length === 0 &&
    matches.every((event) => preDispatchStatuses.has(event.status))
  ) {
    return Object.freeze({
      taskId: task.taskId,
      disposition: "safe-to-dispatch",
      reason: matches.length === 0
        ? "The verified audit chain contains no authorization event for this request ID; ToolExecutor did not pass its write-ahead audit boundary."
        : "The request has only pre-authorization outcomes; no write-ahead authorization exists, so retrying with the same request ID cannot duplicate a handler dispatch.",
      requestId,
      matchingAuditEvents: matches.length,
    });
  }
  if (matches.length !== authorized.length + executed.length || authorized.length > 1 || executed.length > 1 || executed.length > authorized.length) {
    return Object.freeze({
      taskId: task.taskId,
      disposition: "manual-reconciliation-required",
      reason: "The audit history contains an unexpected or inconsistent sequence for this request ID.",
      requestId,
      matchingAuditEvents: matches.length,
    });
  }

  if (executed.length === 1) {
    return Object.freeze({
      taskId: task.taskId,
      disposition: "manual-reconciliation-required",
      reason: "The audit confirms handler execution, but the encrypted conversation lacks a verified tool result. Replaying could duplicate a side effect.",
      requestId,
      matchingAuditEvents: matches.length,
    });
  }

  return Object.freeze({
    taskId: task.taskId,
    disposition: "manual-reconciliation-required",
    reason: "A write-ahead authorization event exists, so dispatch may have started. The outcome is uncertain and must not be replayed.",
    requestId,
    matchingAuditEvents: matches.length,
  });
}
