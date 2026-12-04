import { createHash, randomUUID } from "node:crypto";
import { createJsonSnapshot } from "../security/policy.ts";
import type { JsonValue } from "../security/policy.ts";
import type { TaskGraph, TaskGraphNode, TaskNodeStatus, ValidatedTaskGraph } from "./task-graph.ts";
import { validateTaskGraph } from "./task-graph.ts";
import type {
  TaskGraphEventInput,
  TaskGraphJournal,
  TaskGraphRecoveryLease,
  TaskGraphRecoverySnapshot,
  TaskGraphRecoveryStore,
} from "./task-graph-journal.ts";
import { TaskGraphRecoveryError } from "./task-graph-journal.ts";

export interface TaskWorkspace {
  /** Opaque host-issued workspace identity; never a filesystem path. */
  readonly id: string;
  dispose(): Promise<void> | void;
}

export interface TaskWorkspaceManager {
  create(input: {
    readonly graphId: string;
    readonly nodeId: string;
    readonly attempt: number;
    /** Scheduler-issued ID is journaled before directory creation to close the crash window. */
    readonly workspaceId: string;
    readonly signal: AbortSignal;
  }): Promise<TaskWorkspace>;
  /**
   * Remove a workspace recorded by a previous process after its graph lease expires.
   * Must be idempotent (a missing directory is success) and must never follow symlinks.
   */
  disposeOrphaned?(input: {
    readonly graphId: string;
    readonly nodeId: string;
    readonly attempt: number;
    readonly workspaceId: string;
  }): Promise<void> | void;
}

export interface TaskNodeContext {
  readonly graphId: string;
  readonly nodeId: string;
  readonly attempt: number;
  readonly workspaceId: string;
  readonly input: JsonValue;
  readonly dependencies: Readonly<Record<string, JsonValue>>;
  readonly signal: AbortSignal;
}

export interface TaskReviewRequest {
  readonly graphId: string;
  readonly nodeId: string;
  readonly workspaceId: string;
  readonly output: JsonValue;
  readonly dependencies: Readonly<Record<string, JsonValue>>;
  readonly signal: AbortSignal;
}

export interface TaskReviewResult {
  readonly approved: boolean;
  readonly findings: readonly string[];
  readonly reviewerId: string;
}

export interface TaskPromoteRequest extends TaskReviewRequest {
  readonly review: TaskReviewResult;
}

export type TaskNodeExecutor = (context: TaskNodeContext) => Promise<unknown>;
export type TaskNodeReviewer = (request: TaskReviewRequest) => Promise<TaskReviewResult>;

export interface TaskResultPromoter {
  /** Host-owned integration boundary. It must apply changes only after independent approval. */
  promote(request: TaskPromoteRequest): Promise<void>;
}

export interface TaskGraphSchedulerOptions {
  readonly workspaceManager: TaskWorkspaceManager;
  readonly journal?: TaskGraphJournal;
  /** Enables encrypted graph/output checkpoints and fenced cross-process recovery. */
  readonly recoveryStore?: TaskGraphRecoveryStore;
  readonly recoveryLeaseMs?: number;
  readonly execute: TaskNodeExecutor;
  readonly review: TaskNodeReviewer;
  readonly promoter?: TaskResultPromoter;
  readonly shouldRetry?: (error: unknown, node: TaskGraphNode, attempt: number) => boolean;
  readonly maxParallel: number;
  readonly maxNodes?: number;
  readonly maxNodeInputBytes?: number;
  readonly maxTotalRuntimeMs: number;
  readonly maxNodeOutputBytes: number;
  readonly maxTotalOutputBytes: number;
  readonly maxAttempts?: number;
  readonly failFast?: boolean;
}

export interface TaskNodeExecutionSummary {
  readonly nodeId: string;
  readonly status: TaskNodeStatus;
  readonly attempts: number;
  readonly output?: JsonValue;
  readonly outputBytes: number;
  readonly findings: readonly string[];
  readonly failureCode?: string;
}

export interface TaskGraphResult {
  readonly graphId: string;
  readonly status: "completed" | "failed" | "cancelled" | "needs-attention";
  readonly nodes: readonly TaskNodeExecutionSummary[];
  readonly durationMs: number;
  readonly outputBytes: number;
}

class TaskGraphJournalWriteError extends Error {
  constructor(cause: unknown) {
    super("Task graph journal write failed", { cause });
    this.name = "TaskGraphJournalWriteError";
  }
}

function requirePositiveInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(label + " must be a positive safe integer");
  }
}

function validateWorkspaceId(value: string): void {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 128 ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(value)
  ) {
    throw new TypeError("Workspace manager returned an invalid opaque workspace ID");
  }
}

function validateReview(value: TaskReviewResult): TaskReviewResult {
  if (
    value === null ||
    typeof value !== "object" ||
    typeof value.approved !== "boolean" ||
    typeof value.reviewerId !== "string" ||
    value.reviewerId.trim().length === 0 ||
    value.reviewerId.length > 128 ||
    !Array.isArray(value.findings) ||
    value.findings.length > 64 ||
    value.findings.some((finding) =>
      typeof finding !== "string" || finding.length > 2_000
    )
  ) {
    throw new TypeError("Independent reviewer returned an invalid review result");
  }
  return Object.freeze({
    approved: value.approved,
    reviewerId: value.reviewerId,
    findings: Object.freeze(value.findings.map((finding) => finding.slice(0, 2_000))),
  });
}

function dependencySnapshot(
  node: TaskGraphNode,
  outputs: ReadonlyMap<string, JsonValue>,
): Readonly<Record<string, JsonValue>> {
  const entries: [string, JsonValue][] = [];
  for (const dependency of node.dependsOn) {
    const output = outputs.get(dependency);
    if (output === undefined) throw new Error("A dependency output is missing after a completed state");
    entries.push([dependency, output]);
  }
  return Object.freeze(Object.fromEntries(entries));
}

/**
 * Bounded DAG scheduler. Every attempt receives a distinct workspace. Outputs
 * are made visible to dependants only after review (and optional promotion)
 * succeeds. Retries are disabled unless the trusted host supplies a policy.
 */
export class TaskGraphScheduler {
  readonly #options: TaskGraphSchedulerOptions;

  constructor(options: TaskGraphSchedulerOptions) {
    requirePositiveInteger(options.maxParallel, "maxParallel");
    requirePositiveInteger(options.maxTotalRuntimeMs, "maxTotalRuntimeMs");
    requirePositiveInteger(options.maxNodeOutputBytes, "maxNodeOutputBytes");
    requirePositiveInteger(options.maxTotalOutputBytes, "maxTotalOutputBytes");
    if (options.recoveryStore !== undefined && options.maxNodeOutputBytes > 16 * 1024 * 1024) {
      throw new RangeError("Durable recovery limits each encrypted node output to 16 MiB");
    }
    if (options.recoveryStore !== undefined && options.maxTotalOutputBytes > 128 * 1024 * 1024) {
      throw new RangeError("Durable recovery limits aggregate encrypted node outputs to 128 MiB per graph");
    }
    const maxNodes = options.maxNodes ?? 128;
    requirePositiveInteger(maxNodes, "maxNodes");
    const maxNodeInputBytes = options.maxNodeInputBytes ?? 256 * 1024;
    requirePositiveInteger(maxNodeInputBytes, "maxNodeInputBytes");
    const maxAttempts = options.maxAttempts ?? 1;
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 5) {
      throw new RangeError("maxAttempts must be between 1 and 5");
    }
    if (
      typeof options.workspaceManager?.create !== "function" ||
      typeof options.execute !== "function" ||
      typeof options.review !== "function"
    ) {
      throw new TypeError("Workspace manager, node executor, and independent reviewer are required");
    }
    if (
      options.recoveryStore !== undefined &&
      options.journal !== undefined &&
      options.recoveryStore !== options.journal
    ) {
      throw new TypeError("A recovery store must also be the scheduler journal; separate event stores are not atomic");
    }
    const recoveryLeaseMs = options.recoveryLeaseMs ?? Math.max(
      30_000,
      Math.min(120_000, options.maxTotalRuntimeMs + 30_000),
    );
    if (
      !Number.isSafeInteger(recoveryLeaseMs) ||
      recoveryLeaseMs < 1_000 ||
      recoveryLeaseMs > 24 * 60 * 60 * 1_000
    ) {
      throw new RangeError("recoveryLeaseMs must be between 1000 ms and 24 hours");
    }
    this.#options = Object.freeze({
      ...options,
      maxNodes,
      maxNodeInputBytes,
      maxAttempts,
      recoveryLeaseMs,
      failFast: options.failFast ?? true,
    });
  }

  async run(
    graph: TaskGraph,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<TaskGraphResult> {
    const validated = validateTaskGraph(
      graph,
      this.#options.maxNodes ?? 128,
      this.#options.maxNodeInputBytes ?? 256 * 1024,
    );
    return this.#runValidated(validated, options);
  }

  async resume(
    graphId: string,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<TaskGraphResult> {
    const recoveryStore = this.#options.recoveryStore;
    if (recoveryStore === undefined) {
      throw new TaskGraphRecoveryError("Task graph resume requires a durable recoveryStore");
    }
    const snapshot = await recoveryStore.claimRecovery(
      graphId,
      randomUUID(),
      this.#options.recoveryLeaseMs ?? 30_000,
    );
    let validated: ValidatedTaskGraph;
    try {
      validated = validateTaskGraph(
        snapshot.graph,
        this.#options.maxNodes ?? 128,
        this.#options.maxNodeInputBytes ?? 256 * 1024,
      );
    } catch (error) {
      await recoveryStore.releaseLease(snapshot.lease).catch(() => undefined);
      throw new TaskGraphRecoveryError(
        "The recovered graph exceeds this scheduler instance's configured limits",
        { cause: error },
      );
    }
    if (
      validated.nodes.some((node) => node.promote === true) &&
      this.#options.promoter === undefined
    ) {
      await recoveryStore.releaseLease(snapshot.lease).catch(() => undefined);
      throw new TypeError("Task nodes requesting promotion require a host-owned promoter");
    }
    // Every persisted workspace belongs to the previous process: completed and reviewed
    // nodes have already disposed theirs and therefore carry no workspace ID.
    const orphanedWorkspaces = snapshot.nodes.filter((node) =>
      node.workspaceId !== undefined
    );
    if (orphanedWorkspaces.length > 0) {
      const disposeOrphaned = this.#options.workspaceManager.disposeOrphaned;
      if (disposeOrphaned === undefined) {
        await recoveryStore.releaseLease(snapshot.lease).catch(() => undefined);
        throw new TaskGraphRecoveryError(
          "Restart recovery found orphaned workspaces but the host workspace manager cannot dispose them",
        );
      }
      try {
        for (const node of orphanedWorkspaces) {
          const workspaceId = node.workspaceId;
          if (workspaceId === undefined) {
            throw new TaskGraphRecoveryError("Recovered orphan workspace identity is missing");
          }
          await disposeOrphaned.call(this.#options.workspaceManager, {
            graphId: snapshot.graph.id,
            nodeId: node.nodeId,
            attempt: node.attempts,
            workspaceId,
          });
        }
      } catch (cause) {
        await recoveryStore.releaseLease(snapshot.lease).catch(() => undefined);
        throw new TaskGraphRecoveryError(
          "A workspace from an interrupted node could not be safely cleaned up",
          { cause },
        );
      }
    }
    return this.#runValidated(validated, options, snapshot);
  }

  async #runValidated(
    validated: ValidatedTaskGraph,
    options: { readonly signal?: AbortSignal },
    recoverySnapshot?: TaskGraphRecoverySnapshot,
  ): Promise<TaskGraphResult> {
    const startedAtMs = Date.now();
    const nodeById = new Map(validated.nodes.map((node) => [node.id, node]));
    const recoveryStore = this.#options.recoveryStore;
    const leaseDurationMs = this.#options.recoveryLeaseMs ?? 30_000;
    let recoveryLease: TaskGraphRecoveryLease | undefined = recoverySnapshot?.lease;
    const recordEvent = async (event: Omit<TaskGraphEventInput, "occurredAtMs" | "graphId">): Promise<void> => {
      if (recoveryStore === undefined && this.#options.journal === undefined) return;
      const entry: TaskGraphEventInput = {
        ...event,
        graphId: validated.id,
        occurredAtMs: Date.now(),
      };
      try {
        if (recoveryStore !== undefined) {
          if (recoveryLease === undefined) throw new TaskGraphRecoveryError("Recovery lease is unavailable");
          await recoveryStore.appendWithLease(recoveryLease, entry);
        } else {
          await this.#options.journal?.append(entry);
        }
      } catch (cause) {
        throw new TaskGraphJournalWriteError(cause);
      }
    };
    const recordNodeCompleted = async (
      event: Omit<TaskGraphEventInput, "occurredAtMs" | "graphId">,
      output: JsonValue,
    ): Promise<void> => {
      if (recoveryStore !== undefined) {
        if (recoveryLease === undefined) throw new TaskGraphRecoveryError("Recovery lease is unavailable");
        try {
          await recoveryStore.completeNodeWithLease(recoveryLease, {
            ...event,
            graphId: validated.id,
            occurredAtMs: Date.now(),
          }, output);
        } catch (cause) {
          throw new TaskGraphJournalWriteError(cause);
        }
      } else {
        await recordEvent(event);
      }
    };
    if (validated.nodes.some((node) => node.promote === true) && this.#options.promoter === undefined) {
      throw new TypeError("Task nodes requesting promotion require a host-owned promoter");
    }
    if (recoveryStore !== undefined && recoveryLease === undefined) {
      recoveryLease = await recoveryStore.startGraph(
        validated,
        randomUUID(),
        leaseDurationMs,
      );
    } else if (recoveryStore === undefined) {
      await recordEvent({ type: "graph.started" });
    }
    const controller = new AbortController();
    const timeoutSignal = AbortSignal.timeout(this.#options.maxTotalRuntimeMs);
    const signals = [controller.signal, timeoutSignal];
    if (options.signal !== undefined) signals.push(options.signal);
    const signal = AbortSignal.any(signals);

    let leaseLost = false;
    let renewalPending = false;
    let renewalPromise: Promise<void> | undefined;
    const heartbeat = recoveryStore !== undefined && recoveryLease !== undefined
      ? setInterval(() => {
          if (renewalPending || leaseLost || controller.signal.aborted || recoveryLease === undefined) return;
          renewalPending = true;
          const currentLease = recoveryLease;
          renewalPromise = recoveryStore.renewLease(currentLease, leaseDurationMs)
            .then((renewed) => {
              if (
                recoveryLease !== undefined &&
                recoveryLease.ownerId === currentLease.ownerId &&
                recoveryLease.fencingToken === currentLease.fencingToken
              ) {
                recoveryLease = renewed;
              }
            })
            .catch(() => {
              leaseLost = true;
              controller.abort(new Error("Task graph recovery lease was lost"));
            })
            .finally(() => {
              renewalPending = false;
            });
        }, Math.max(250, Math.floor(leaseDurationMs / 3)))
      : undefined;
    heartbeat?.unref();

    const status = new Map<string, TaskNodeStatus>(
      validated.nodes.map((node): [string, TaskNodeStatus] => [node.id, "pending"]),
    );
    const summaries = new Map<string, TaskNodeExecutionSummary>();
    const outputs = new Map<string, JsonValue>();
    const usedWorkspaceIds = new Set<string>();
    let totalOutputBytes = recoverySnapshot?.totalOutputBytes ?? 0;
    if (recoverySnapshot !== undefined) {
      for (const recovered of recoverySnapshot.nodes) {
        status.set(recovered.nodeId, recovered.status);
        if (recovered.status === "completed") {
          if (recovered.output === undefined) {
            throw new TaskGraphRecoveryError("A recovered completed node is missing its encrypted output");
          }
          outputs.set(recovered.nodeId, recovered.output);
        }
        if (recovered.status !== "pending") {
          summaries.set(recovered.nodeId, Object.freeze({
            nodeId: recovered.nodeId,
            status: recovered.status,
            attempts: recovered.attempts,
            ...(recovered.output === undefined ? {} : { output: recovered.output }),
            outputBytes: recovered.outputBytes,
            findings: Object.freeze([]),
            ...(recovered.failureCode === undefined ? {} : { failureCode: recovered.failureCode }),
          }));
        }
      }
      if (
        this.#options.failFast === true &&
        recoverySnapshot.nodes.some((node) =>
          node.status !== "pending" &&
          node.status !== "completed"
        )
      ) {
        controller.abort(new Error("Recovered graph contains unfinished or uncertain work"));
      }
    }
    if (totalOutputBytes > this.#options.maxTotalOutputBytes) {
      if (heartbeat !== undefined) clearInterval(heartbeat);
      if (recoveryStore !== undefined && recoveryLease !== undefined) {
        await recoveryStore.releaseLease(recoveryLease).catch(() => undefined);
      }
      throw new TaskGraphRecoveryError("Recovered task graph output usage exceeds the configured total output budget");
    }

    const executeNode = async (node: TaskGraphNode): Promise<void> => {
      const maxAttempts = Math.min(
        node.maxAttempts ?? this.#options.maxAttempts ?? 1,
        this.#options.maxAttempts ?? 1,
      );
      const dependencies = dependencySnapshot(node, outputs);
      let attempts = 0;
      let lastFailureCode = "TASK_EXECUTION_FAILED";
      let finalFindings: readonly string[] = Object.freeze([]);

      while (attempts < maxAttempts) {
        attempts += 1;
        if (signal.aborted) {
          status.set(node.id, "cancelled");
          summaries.set(node.id, Object.freeze({
            nodeId: node.id, status: "cancelled", attempts: attempts - 1,
            outputBytes: 0, findings: finalFindings, failureCode: "ABORTED",
          }));
          return;
        }

        let workspace: TaskWorkspace | undefined;
        let output: JsonValue | undefined;
        let outputBytes = 0;
        let review: TaskReviewResult | undefined;
        let failure: unknown;
        let failureCode = "TASK_EXECUTION_FAILED";
        let retryAllowed = false;
  

        try {
          const graphBinding = createHash("sha256").update(validated.id, "utf8").digest("hex").slice(0, 12);
          const requestedWorkspaceId = "workspace-" + graphBinding + "-" + randomUUID();
          await recordEvent({
            type: "node.started",
            nodeId: node.id,
            attempt: attempts,
            workspaceId: requestedWorkspaceId,
          });
          signal.throwIfAborted();
          workspace = await this.#options.workspaceManager.create({
            graphId: validated.id,
            nodeId: node.id,
            attempt: attempts,
            workspaceId: requestedWorkspaceId,
            signal,
          });
          signal.throwIfAborted();
          validateWorkspaceId(workspace.id);
          if (workspace.id !== requestedWorkspaceId) {
            throw new Error("Workspace manager did not honor the scheduler-issued workspace identity");
          }
          if (usedWorkspaceIds.has(workspace.id)) {
            throw new Error("Workspace manager reused a workspace identity");
          }
          usedWorkspaceIds.add(workspace.id);

          const inputSnapshot = createJsonSnapshot(
            node.input,
            this.#options.maxNodeInputBytes ?? 256 * 1024,
          ).value;
          const rawOutput = await this.#options.execute(Object.freeze({
            graphId: validated.id,
            nodeId: node.id,
            attempt: attempts,
            workspaceId: workspace.id,
            input: inputSnapshot,
            dependencies,
            signal,
          }));
          signal.throwIfAborted();
          const outputSnapshot = createJsonSnapshot(rawOutput, this.#options.maxNodeOutputBytes);
          output = outputSnapshot.value;
          outputBytes = outputSnapshot.byteLength;
          totalOutputBytes += outputBytes;
          if (totalOutputBytes > this.#options.maxTotalOutputBytes) {
            failureCode = "TOTAL_OUTPUT_BUDGET_EXCEEDED";
            throw new RangeError("Task graph exceeded its cumulative output budget");
          }

          review = validateReview(await this.#options.review(Object.freeze({
            graphId: validated.id,
            nodeId: node.id,
            workspaceId: workspace.id,
            output,
            dependencies,
            signal,
          })));
          signal.throwIfAborted();
          finalFindings = review.findings;
          if (!review.approved) {
            await recordEvent({
              type: "node.review-rejected",
              nodeId: node.id,
              attempt: attempts,
              outputBytes,
              failureCode: "INDEPENDENT_REVIEW_REJECTED",
            });
            status.set(node.id, "review-rejected");
            summaries.set(node.id, Object.freeze({
              nodeId: node.id,
              status: "review-rejected",
              attempts,
              outputBytes,
              findings: finalFindings,
              failureCode: "INDEPENDENT_REVIEW_REJECTED",
            }));
            return;
          }

          if (node.promote === true) {
            try {
              await this.#options.promoter?.promote(Object.freeze({
                graphId: validated.id,
                nodeId: node.id,
                workspaceId: workspace.id,
                output,
                dependencies,
                signal,
                review,
              }));
            } catch (error) {
              failureCode = "PROMOTION_OUTCOME_UNCERTAIN";
              throw error;
            }
          }
        } catch (error) {
          failure = error;
          if (error instanceof TaskGraphJournalWriteError) {
            failureCode = "TASK_JOURNAL_FAILURE";
          } else if (failureCode !== "PROMOTION_OUTCOME_UNCERTAIN" && signal.aborted) {
            failureCode = "ABORTED";
          } else if (failureCode === "TASK_EXECUTION_FAILED") {
            failureCode = error instanceof RangeError
              ? "TASK_BUDGET_EXCEEDED"
              : "TASK_EXECUTION_FAILED";
          }

          if (
            failureCode !== "ABORTED" &&
            failureCode !== "TASK_JOURNAL_FAILURE" &&
            failureCode !== "PROMOTION_OUTCOME_UNCERTAIN" &&
            failureCode !== "WORKSPACE_CLEANUP_FAILED" &&
            attempts < maxAttempts &&
            this.#options.shouldRetry !== undefined
          ) {
            try {
              retryAllowed = this.#options.shouldRetry(error, node, attempts) === true;
            } catch {
              retryAllowed = false;
              failureCode = "RETRY_POLICY_FAILED";
            }
          }
        } finally {
          if (workspace !== undefined) {
            try {
              await workspace.dispose();
            } catch {
              failureCode = "WORKSPACE_CLEANUP_FAILED";
              failure = new Error("Workspace disposal failed");
            }
          }
        }

        if (failure === undefined && review?.approved === true) {
          if (output === undefined) {
            status.set(node.id, "failed");
            summaries.set(node.id, Object.freeze({
              nodeId: node.id, status: "failed", attempts, outputBytes,
              findings: finalFindings, failureCode: "TASK_OUTPUT_MISSING",
            }));
            return;
          }
          try {
            await recordNodeCompleted({
              type: "node.completed",
              nodeId: node.id,
              attempt: attempts,
              outputBytes,
            }, output);
          } catch {
            try {
              await recordEvent({
                type: "node.needs-attention",
                nodeId: node.id,
                attempt: attempts,
                workspaceId: requestedWorkspaceId,
                outputBytes,
                failureCode: "TASK_JOURNAL_FAILURE",
              });
            } catch {
              // The uncheckpointed completion remains recoverable only as needs-attention.
            }
            status.set(node.id, "needs-attention");
            summaries.set(node.id, Object.freeze({
              nodeId: node.id,
              status: "needs-attention",
              attempts,
              outputBytes,
              findings: finalFindings,
              failureCode: "TASK_JOURNAL_FAILURE",
            }));
            return;
          }
          status.set(node.id, "completed");
          outputs.set(node.id, output);
          summaries.set(node.id, Object.freeze({
            nodeId: node.id, status: "completed", attempts, output,
            outputBytes, findings: finalFindings,
          }));
          return;
        }

        if (
          failureCode === "WORKSPACE_CLEANUP_FAILED" ||
          failureCode === "PROMOTION_OUTCOME_UNCERTAIN" ||
          failureCode === "TASK_JOURNAL_FAILURE"
        ) {
          try {
            await recordEvent({
              type: "node.needs-attention",
              nodeId: node.id,
              attempt: attempts,
              workspaceId: requestedWorkspaceId,
              outputBytes,
              failureCode,
            });
          } catch {
            // The original unverified state remains needs-attention.
          }
          status.set(node.id, "needs-attention");
          summaries.set(node.id, Object.freeze({
            nodeId: node.id, status: "needs-attention", attempts, outputBytes,
            findings: finalFindings, failureCode,
          }));
          return;
        }
        if (failureCode === "ABORTED" || signal.aborted) {
          status.set(node.id, "cancelled");
          summaries.set(node.id, Object.freeze({
            nodeId: node.id, status: "cancelled", attempts, outputBytes,
            findings: finalFindings, failureCode: "ABORTED",
          }));
          return;
        }
        lastFailureCode = failureCode;
        if (retryAllowed) {
          try {
            // Persist failed-attempt output bytes before a new attempt can begin.
            await recordEvent({
              type: "node.failed",
              nodeId: node.id,
              attempt: attempts,
              workspaceId: requestedWorkspaceId,
              outputBytes,
              failureCode: lastFailureCode,
            });
          } catch {
            status.set(node.id, "needs-attention");
            summaries.set(node.id, Object.freeze({
              nodeId: node.id,
              status: "needs-attention",
              attempts,
              outputBytes,
              findings: finalFindings,
              failureCode: "TASK_JOURNAL_FAILURE",
            }));
            return;
          }
          continue;
        }
        try {
          await recordEvent({
            type: "node.failed",
            nodeId: node.id,
            attempt: attempts,
            workspaceId: requestedWorkspaceId,
            outputBytes,
            failureCode: lastFailureCode,
          });
        } catch {
          status.set(node.id, "needs-attention");
          summaries.set(node.id, Object.freeze({
            nodeId: node.id,
            status: "needs-attention",
            attempts,
            outputBytes,
            findings: finalFindings,
            failureCode: "TASK_JOURNAL_FAILURE",
          }));
          return;
        }
        status.set(node.id, "failed");
        summaries.set(node.id, Object.freeze({
          nodeId: node.id, status: "failed", attempts, outputBytes,
          findings: finalFindings, failureCode: lastFailureCode,
        }));
        return;
      }

      status.set(node.id, "failed");
      summaries.set(node.id, Object.freeze({
        nodeId: node.id, status: "failed", attempts,
        outputBytes: 0, findings: finalFindings, failureCode: lastFailureCode,
      }));
    };

    const active = new Map<string, Promise<string>>();
    while (true) {
      if (signal.aborted) {
        for (const node of validated.nodes) {
          if (status.get(node.id) !== "pending") continue;
          const hasUncompletedDependency = node.dependsOn.some((dependency) =>
            status.get(dependency) !== "completed"
          );
          const nextStatus: TaskNodeStatus = hasUncompletedDependency ? "blocked" : "cancelled";
          status.set(node.id, nextStatus);
          summaries.set(node.id, Object.freeze({
            nodeId: node.id,
            status: nextStatus,
            attempts: 0,
            outputBytes: 0,
            findings: Object.freeze([]),
            failureCode: hasUncompletedDependency ? "DEPENDENCY_NOT_COMPLETED" : "ABORTED",
          }));
        }
      }

      for (const node of validated.nodes) {
        if (status.get(node.id) !== "pending") continue;
        const dependencyStatuses = node.dependsOn.map((id) => status.get(id));
        if (dependencyStatuses.some((item) =>
          item === "failed" || item === "review-rejected" || item === "blocked" ||
          item === "cancelled" || item === "needs-attention"
        )) {
          status.set(node.id, "blocked");
          summaries.set(node.id, Object.freeze({
            nodeId: node.id, status: "blocked", attempts: 0,
            outputBytes: 0, findings: Object.freeze([]), failureCode: "DEPENDENCY_NOT_COMPLETED",
          }));
        }
      }

      if (!signal.aborted) {
        for (const id of validated.topologicalOrder) {
          if (active.size >= this.#options.maxParallel) break;
          if (status.get(id) !== "pending") continue;
          const node = nodeById.get(id);
          if (node === undefined) continue;
          if (!node.dependsOn.every((dependency) => status.get(dependency) === "completed")) continue;

          status.set(id, "running");
          const task = executeNode(node).catch((error: unknown) => {
            status.set(id, "needs-attention");
            summaries.set(id, Object.freeze({
              nodeId: id,
              status: "needs-attention",
              attempts: 0,
              outputBytes: 0,
              findings: Object.freeze([]),
              failureCode: error instanceof TaskGraphJournalWriteError
                ? "TASK_JOURNAL_FAILURE"
                : "SCHEDULER_INTERNAL_FAILURE",
            }));
          }).then(() => id);
          active.set(id, task);
        }
      }

      if (active.size === 0) {
        const unresolved = validated.nodes.filter((node) => status.get(node.id) === "pending");
        if (unresolved.length > 0) {
          for (const node of unresolved) {
            status.set(node.id, signal.aborted ? "cancelled" : "blocked");
            summaries.set(node.id, Object.freeze({
              nodeId: node.id,
              status: signal.aborted ? "cancelled" : "blocked",
              attempts: 0,
              outputBytes: 0,
              findings: Object.freeze([]),
              failureCode: signal.aborted ? "ABORTED" : "SCHEDULER_STALLED",
            }));
          }
        }
        break;
      }

      const completedId = await Promise.race(active.values());
      active.delete(completedId);
      const completedStatus = status.get(completedId);
      if (
        this.#options.failFast === true &&
        completedStatus !== "completed" &&
        completedStatus !== "running"
      ) {
        controller.abort(new Error("Task graph stopped after a node did not complete successfully"));
      }
    }

    const finishLease = async (): Promise<void> => {
      if (heartbeat !== undefined) clearInterval(heartbeat);
      if (renewalPromise !== undefined) await renewalPromise;
      if (recoveryStore !== undefined && recoveryLease !== undefined) {
        try {
          await recoveryStore.releaseLease(recoveryLease);
        } catch {
          // Expired or fenced leases are already unavailable to this scheduler.
        }
      }
    };

    const nodes: TaskNodeExecutionSummary[] = validated.nodes.map((node) => summaries.get(node.id) ?? Object.freeze({
      nodeId: node.id,
      status: status.get(node.id) ?? "blocked",
      attempts: 0,
      outputBytes: 0,
      findings: Object.freeze([]),
      failureCode: "TASK_RESULT_MISSING",
    }));
    for (const node of nodes) {
      if (node.status !== "blocked" && node.status !== "cancelled") continue;
      try {
        await recordEvent({
          type: node.status === "blocked" ? "node.blocked" : "node.cancelled",
          nodeId: node.nodeId,
          ...(node.attempts < 1 ? {} : { attempt: node.attempts }),
          outputBytes: node.outputBytes,
          failureCode: node.failureCode ?? (node.status === "cancelled" ? "ABORTED" : "DEPENDENCY_NOT_COMPLETED"),
        });
      } catch {
        const index = nodes.findIndex((entry) => entry.nodeId === node.nodeId);
        if (index >= 0) {
          nodes[index] = Object.freeze({
            ...node,
            status: "needs-attention",
            failureCode: "TASK_JOURNAL_FAILURE",
          });
        }
      }
    }
    const hasAttention = nodes.some((node) => node.status === "needs-attention");
    const allCompleted = nodes.every((node) => node.status === "completed");
    const allCancelled = nodes.every((node) => node.status === "cancelled");
    const finalStatus = hasAttention
      ? "needs-attention"
      : allCompleted
        ? "completed"
        : allCancelled
          ? "cancelled"
          : "failed";
    try {
      await recordEvent({
        type: finalStatus === "completed"
          ? "graph.completed"
          : finalStatus === "cancelled"
            ? "graph.cancelled"
            : finalStatus === "needs-attention"
              ? "graph.needs-attention"
              : "graph.failed",
        ...(finalStatus === "failed" ? { failureCode: "TASK_GRAPH_FAILED" } : {}),
        ...(finalStatus === "needs-attention" ? { failureCode: "TASK_GRAPH_NEEDS_ATTENTION" } : {}),
        ...(finalStatus === "cancelled" ? { failureCode: "ABORTED" } : {}),
      });
    } catch {
      await finishLease();
      return Object.freeze({
        graphId: validated.id,
        status: "needs-attention",
        nodes: Object.freeze(nodes),
        durationMs: Math.max(0, Date.now() - startedAtMs),
        outputBytes: totalOutputBytes,
      });
    }
    await finishLease();
    return Object.freeze({
      graphId: validated.id,
      status: finalStatus,
      nodes: Object.freeze(nodes),
      durationMs: Math.max(0, Date.now() - startedAtMs),
      outputBytes: totalOutputBytes,
    });
  }
}
