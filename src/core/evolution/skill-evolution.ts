import { randomUUID } from "node:crypto";
import {
  createSkillCandidate,
  normalizeSkillCandidateDraft,
  normalizeSkillCandidate,
  verifySkillEvaluationReport,
} from "../evaluation/skill-evaluator.ts";
import type {
  SkillCandidate,
  SkillCandidateDraft,
  SkillEvaluationReport,
  SkillEvaluationSuite,
  SkillEvaluator,
} from "../evaluation/skill-evaluator.ts";

export interface SkillCandidateGenerationRequest {
  readonly skillName: string;
  readonly task: string;
  readonly baseRevision: string;
}

export interface SkillCandidateGenerator {
  generate(
    candidateId: string,
    request: SkillCandidateGenerationRequest,
    signal: AbortSignal,
  ): Promise<SkillCandidateDraft>;
}

export interface SkillEvolutionAuditEvent {
  readonly type:
    | "candidate.generated"
    | "candidate.evaluated"
    | "promotion.approved"
    | "promotion.completed";
  readonly candidateId: string;
  readonly candidateDigest: string;
  readonly occurredAtMs: number;
  readonly runId?: string;
  readonly reportDigest?: string;
  readonly approvalId?: string;
  readonly stableRevision?: string;
}

export interface SkillEvolutionAudit {
  /** Append metadata only. Never include task prompts, skill content, or provider outputs. */
  append(event: SkillEvolutionAuditEvent): Promise<void>;
}

export interface SkillPromotionApproval {
  readonly approvalId: string;
  readonly approvedBy: string;
  readonly approvedAtMs: number;
  readonly signature: string;
}

export interface SkillPromotionRequest {
  readonly candidateId: string;
  readonly candidateDigest: string;
  readonly evaluationRunId: string;
  readonly reason: string;
}

export interface SkillEvolutionRepository {
  saveCandidate(candidate: SkillCandidate): Promise<void>;
  getCandidate(candidateId: string): Promise<SkillCandidate | undefined>;
  markCandidateAudited(candidateId: string): Promise<void>;
  isCandidateAudited(candidateId: string): Promise<boolean>;
  saveEvaluation(report: SkillEvaluationReport): Promise<void>;
  getEvaluation(runId: string): Promise<SkillEvaluationReport | undefined>;
  markEvaluationAudited(runId: string, reportDigest: string): Promise<void>;
  isEvaluationAudited(runId: string, reportDigest: string): Promise<boolean>;
  /** Must be an atomic, durable, single-use claim keyed by candidate, report, and approval. */
  claimPromotion(candidateId: string, runId: string, approvalId: string): Promise<boolean>;
  completePromotion(candidateId: string, runId: string, stableRevision: string): Promise<void>;
}

export interface SkillPromotionGate {
  /** This callback must obtain an explicit human decision from a trusted host UI or operator. */
  request(request: SkillPromotionRequest): Promise<SkillPromotionApproval | null>;
}

export interface SkillPromotionApprovalVerifier {
  /** Verify signer identity, signature, freshness, and binding to the requested candidate/report. */
  verify(
    approval: SkillPromotionApproval,
    request: SkillPromotionRequest,
  ): Promise<boolean>;
}

export interface ImmutableSkillPromotionStore {
  /**
   * Atomically creates a new immutable stable version and rejects any existing target version.
   * Implementations must never edit an already-promoted stable skill in place.
   */
  promote(
    candidate: SkillCandidate,
    approval: SkillPromotionApproval,
    idempotencyKey: string,
  ): Promise<{ readonly stableRevision: string }>;
}

export interface SkillEvolutionCoordinatorOptions {
  readonly generator: SkillCandidateGenerator;
  readonly repository: SkillEvolutionRepository;
  readonly evaluator: SkillEvaluator;
  readonly audit: SkillEvolutionAudit;
  readonly approvalGate: SkillPromotionGate;
  readonly approvalVerifier: SkillPromotionApprovalVerifier;
  readonly promotionStore: ImmutableSkillPromotionStore;
  readonly now?: () => number;
  readonly createId?: () => string;
}

export class SkillPromotionRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SkillPromotionRejectedError";
  }
}

export class SkillPromotionOutcomeUncertainError extends Error {
  readonly candidateId: string;
  readonly evaluationRunId: string;

  constructor(candidateId: string, evaluationRunId: string, cause: unknown) {
    super("Skill promotion outcome is uncertain and requires host reconciliation.", { cause });
    this.name = "SkillPromotionOutcomeUncertainError";
    this.candidateId = candidateId;
    this.evaluationRunId = evaluationRunId;
  }
}

/**
 * Coordinates candidate generation, cross-provider evaluation, human approval, and immutable promotion.
 * The normal runtime does not receive this coordinator or its promotion capabilities.
 */
export class SkillEvolutionCoordinator {
  readonly #options: SkillEvolutionCoordinatorOptions;
  readonly #now: () => number;
  readonly #createId: () => string;

  constructor(options: SkillEvolutionCoordinatorOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#createId = options.createId ?? randomUUID;
  }

  async generateCandidate(
    requestSource: SkillCandidateGenerationRequest,
    signal?: AbortSignal,
  ): Promise<SkillCandidate> {
    const request = Object.freeze({
      skillName: requireText(requestSource.skillName, "skillName", 64),
      task: requireText(requestSource.task, "generation task", 16_384),
      baseRevision: requireText(requestSource.baseRevision, "baseRevision", 256),
    });
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(request.skillName)) {
      throw new TypeError("skillName is invalid");
    }
    const candidateId = requireText(this.#createId(), "candidateId", 128);
    const controllerSignal = signal === undefined
      ? new AbortController().signal
      : signal;
    controllerSignal.throwIfAborted();
    const draft = normalizeSkillCandidateDraft(await this.#options.generator.generate(
      candidateId,
      request,
      controllerSignal,
    ));
    if (draft.skillName !== request.skillName || draft.baseRevision !== request.baseRevision) {
      throw new TypeError("Generated candidate must preserve its requested skill identity and base revision");
    }
    const candidate = createSkillCandidate(candidateId, this.#now(), draft);
    await this.#options.repository.saveCandidate(candidate);
    await this.#options.audit.append(Object.freeze({
      type: "candidate.generated",
      candidateId,
      candidateDigest: candidate.digest,
      occurredAtMs: this.#now(),
    }));
    await this.#options.repository.markCandidateAudited(candidateId);
    return candidate;
  }

  async evaluateCandidate(
    candidateId: string,
    suites: readonly SkillEvaluationSuite[],
    providerIds: readonly string[],
    signal?: AbortSignal,
  ): Promise<SkillEvaluationReport> {
    const candidate = await this.#requireCandidate(candidateId);
    if (!await this.#options.repository.isCandidateAudited(candidateId)) {
      throw new SkillPromotionRejectedError("Candidate generation is not present in the trusted audit history");
    }
    const report = await this.#options.evaluator.evaluate(candidate, suites, providerIds, signal);
    if (report.candidateId !== candidateId || report.candidateDigest !== candidate.digest) {
      throw new SkillPromotionRejectedError("Evaluation report does not match the stored immutable candidate");
    }
    await this.#options.repository.saveEvaluation(report);
    await this.#options.audit.append(Object.freeze({
      type: "candidate.evaluated",
      candidateId,
      candidateDigest: candidate.digest,
      runId: report.runId,
      reportDigest: report.reportDigest,
      occurredAtMs: this.#now(),
    }));
    await this.#options.repository.markEvaluationAudited(report.runId, report.reportDigest);
    return report;
  }

  async promoteCandidate(
    candidateId: string,
    evaluationRunId: string,
    reason: string,
  ): Promise<string> {
    const candidate = await this.#requireCandidate(candidateId);
    const report = await this.#options.repository.getEvaluation(evaluationRunId);
    if (
      report === undefined ||
      report.candidateId !== candidateId ||
      report.candidateDigest !== candidate.digest ||
      report.passed !== true ||
      !verifySkillEvaluationReport(report) ||
      !await this.#options.repository.isEvaluationAudited(evaluationRunId, report.reportDigest)
    ) {
      throw new SkillPromotionRejectedError("Promotion requires a matching, passing, audited evaluation report");
    }
    const request: SkillPromotionRequest = Object.freeze({
      candidateId,
      candidateDigest: candidate.digest,
      evaluationRunId,
      reason: requireText(reason, "promotion reason", 1_024),
    });
    const approval = await this.#options.approvalGate.request(request);
    if (approval === null) {
      throw new SkillPromotionRejectedError("A human release approval was not granted");
    }
    if (
      requireText(approval.approvalId, "approvalId", 128) === "" ||
      requireText(approval.approvedBy, "approvedBy", 256) === "" ||
      requireText(approval.signature, "approval signature", 4_096) === ""
    ) {
      throw new SkillPromotionRejectedError("Human approval receipt is invalid");
    }
    requireTimestamp(approval.approvedAtMs, "approvedAtMs");
    if (!await this.#options.approvalVerifier.verify(approval, request)) {
      throw new SkillPromotionRejectedError("Human approval signature or candidate binding is invalid");
    }
    const claimed = await this.#options.repository.claimPromotion(
      candidateId,
      evaluationRunId,
      approval.approvalId,
    );
    if (!claimed) {
      throw new SkillPromotionRejectedError("This candidate evaluation already has a promotion claim");
    }
    let stableRevision: string;
    try {
      // The single-use claim is durable before this point. Any later failure requires reconciliation.
      await this.#options.audit.append(Object.freeze({
        type: "promotion.approved",
        candidateId,
        candidateDigest: candidate.digest,
        runId: evaluationRunId,
        approvalId: approval.approvalId,
        occurredAtMs: this.#now(),
      }));
      const result = await this.#options.promotionStore.promote(
        candidate,
        approval,
        candidateId + ":" + evaluationRunId + ":" + approval.approvalId,
      );
      stableRevision = requireText(result.stableRevision, "stableRevision", 256);
      await this.#options.repository.completePromotion(candidateId, evaluationRunId, stableRevision);
      await this.#options.audit.append(Object.freeze({
        type: "promotion.completed",
        candidateId,
        candidateDigest: candidate.digest,
        runId: evaluationRunId,
        approvalId: approval.approvalId,
        stableRevision,
        occurredAtMs: this.#now(),
      }));
    } catch (cause) {
      throw new SkillPromotionOutcomeUncertainError(candidateId, evaluationRunId, cause);
    }
    return stableRevision;
  }

  async #requireCandidate(candidateId: string): Promise<SkillCandidate> {
    const id = requireText(candidateId, "candidateId", 128);
    const candidate = await this.#options.repository.getCandidate(id);
    if (candidate === undefined) throw new SkillPromotionRejectedError("Skill candidate does not exist");
    return normalizeSkillCandidate(candidate);
  }
}

function requireText(value: unknown, label: string, maximum: number): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maximum || value.includes("\u0000")) {
    throw new TypeError(label + " must be non-empty text within its size limit");
  }
  return value;
}

function requireTimestamp(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(label + " must be a non-negative safe integer");
  }
  return value;
}
