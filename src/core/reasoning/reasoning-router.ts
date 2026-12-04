export type ReasoningMode = "direct" | "plan" | "vote";

export interface ReasoningSignals {
  readonly estimatedSteps: number;
  readonly ambiguity: number;
  readonly dependencyCount: number;
  readonly hasConflictingConstraints: boolean;
}

export interface ReasoningTask {
  readonly id: string;
  readonly prompt: string;
  readonly signals: ReasoningSignals;
}

export interface ReasoningBudget {
  readonly maxInputCharacters: number;
  readonly maxOutputCharacters: number;
  readonly maxTotalOutputCharacters: number;
  readonly maxTokens: number;
  readonly maxCostMicros: number;
  readonly maxDurationMs: number;
}

export interface ReasoningArtifact {
  readonly text: string;
  readonly tokensUsed: number;
  readonly costMicros: number;
}

export interface ReasoningPlanStep {
  readonly id: string;
  readonly instruction: string;
}

export interface ReasoningCandidateScore {
  readonly score: number;
  readonly tokensUsed: number;
  readonly costMicros: number;
}

/** Implementations are host-owned. Model output never changes the route or budget. */
export interface ReasoningEngine {
  executeDirect(task: ReasoningTask, signal: AbortSignal): Promise<ReasoningArtifact>;
  createPlan(
    task: ReasoningTask,
    maximumSteps: number,
    signal: AbortSignal,
  ): Promise<readonly ReasoningPlanStep[]>;
  executeStep(
    task: ReasoningTask,
    step: ReasoningPlanStep,
    previousOutputs: readonly string[],
    signal: AbortSignal,
  ): Promise<ReasoningArtifact>;
  generateCandidate(
    task: ReasoningTask,
    candidateIndex: number,
    signal: AbortSignal,
  ): Promise<ReasoningArtifact>;
  scoreCandidate(
    task: ReasoningTask,
    candidate: ReasoningArtifact,
    candidateIndex: number,
    signal: AbortSignal,
  ): Promise<ReasoningCandidateScore>;
}

export interface ReasoningRouterOptions {
  readonly maxPlanSteps?: number;
  readonly maxCandidates?: number;
  readonly budget?: Partial<ReasoningBudget>;
  readonly now?: () => number;
}

export interface ReasoningRunResult {
  readonly taskId: string;
  readonly strategy: ReasoningMode;
  readonly text: string;
  readonly durationMs: number;
  readonly tokensUsed: number;
  readonly costMicros: number;
  readonly stepCount: number;
  readonly candidateCount: number;
  readonly qualityScore?: number;
}

export interface ReasoningMetric {
  readonly taskId: string;
  readonly qualityScore: number;
  readonly latencyMs: number;
  readonly tokensUsed: number;
  readonly costMicros: number;
}

export interface ReasoningBenchmarkSummary {
  readonly taskCount: number;
  readonly baseline: Readonly<{
    averageQuality: number;
    averageLatencyMs: number;
    averageTokens: number;
    averageCostMicros: number;
  }>;
  readonly advanced: Readonly<{
    averageQuality: number;
    averageLatencyMs: number;
    averageTokens: number;
    averageCostMicros: number;
  }>;
  readonly qualityGain: number;
  readonly latencyChangeRatio: number | null;
  readonly tokenChangeRatio: number | null;
  readonly costChangeRatio: number | null;
  readonly qualityImproved: boolean;
}

const DEFAULT_BUDGET: ReasoningBudget = Object.freeze({
  maxInputCharacters: 32_768,
  maxOutputCharacters: 16_384,
  maxTotalOutputCharacters: 65_536,
  maxTokens: 32_000,
  maxCostMicros: 100_000,
  maxDurationMs: 60_000,
});

const TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const PLAN_STEP_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

export class ReasoningBudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReasoningBudgetError";
  }
}

function requireInteger(value: number, label: string, minimum: number, maximum: number): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new RangeError(label + " must be an integer between " + minimum + " and " + maximum);
  }
  return value;
}

function requireScore(value: number, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new RangeError(label + " must be a finite score from 0 through 1");
  }
  return value;
}

function normalizeTask(source: ReasoningTask, maxInputCharacters: number): ReasoningTask {
  if (source === null || typeof source !== "object" || Array.isArray(source)) {
    throw new TypeError("Reasoning task must be an object");
  }
  if (typeof source.id !== "string" || !TASK_ID_PATTERN.test(source.id)) {
    throw new TypeError("Reasoning task ID is invalid");
  }
  if (
    typeof source.prompt !== "string" ||
    source.prompt.trim().length === 0 ||
    source.prompt.length > maxInputCharacters
  ) {
    throw new RangeError("Reasoning prompt is empty or exceeds the input character budget");
  }
  const signals = source.signals;
  if (signals === null || typeof signals !== "object" || Array.isArray(signals)) {
    throw new TypeError("Reasoning signals must be an object");
  }
  requireInteger(signals.estimatedSteps, "estimatedSteps", 1, 10_000);
  requireInteger(signals.dependencyCount, "dependencyCount", 0, 10_000);
  if (
    typeof signals.ambiguity !== "number" ||
    !Number.isFinite(signals.ambiguity) ||
    signals.ambiguity < 0 ||
    signals.ambiguity > 1 ||
    typeof signals.hasConflictingConstraints !== "boolean"
  ) {
    throw new TypeError("Reasoning ambiguity and conflict signals are invalid");
  }
  return Object.freeze({
    id: source.id,
    prompt: source.prompt,
    signals: Object.freeze({
      estimatedSteps: signals.estimatedSteps,
      ambiguity: signals.ambiguity,
      dependencyCount: signals.dependencyCount,
      hasConflictingConstraints: signals.hasConflictingConstraints,
    }),
  });
}

/** Deterministic routing based only on host-derived task metadata. */
export function classifyReasoningTask(signals: ReasoningSignals): ReasoningMode {
  if (
    signals.hasConflictingConstraints ||
    signals.ambiguity >= 0.7 ||
    signals.dependencyCount >= 3
  ) {
    return "vote";
  }
  if (
    signals.estimatedSteps > 2 ||
    signals.ambiguity >= 0.25 ||
    signals.dependencyCount > 0
  ) {
    return "plan";
  }
  return "direct";
}

function normalizeArtifact(source: ReasoningArtifact, maxOutputCharacters: number): ReasoningArtifact {
  if (source === null || typeof source !== "object" || Array.isArray(source)) {
    throw new TypeError("Reasoning engine returned an invalid artifact");
  }
  const prototype = Object.getPrototypeOf(source);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError("Reasoning artifact must be a plain object");
  }
  const keys = Reflect.ownKeys(source);
  if (
    keys.length !== 3 ||
    !keys.includes("text") ||
    !keys.includes("tokensUsed") ||
    !keys.includes("costMicros")
  ) {
    throw new TypeError("Reasoning artifact contains unsupported fields");
  }
  const read = (key: "text" | "tokensUsed" | "costMicros"): unknown => {
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    if (descriptor === undefined || !descriptor.enumerable || !("value" in descriptor)) {
      throw new TypeError("Reasoning artifact must use enumerable data properties");
    }
    return descriptor.value;
  };
  const text = read("text");
  const tokensUsed = read("tokensUsed");
  const costMicros = read("costMicros");
  if (
    typeof text !== "string" ||
    text.length === 0 ||
    text.length > maxOutputCharacters
  ) {
    throw new RangeError("Reasoning output is empty or exceeds its per-output character budget");
  }
  requireInteger(tokensUsed as number, "tokensUsed", 0, Number.MAX_SAFE_INTEGER);
  requireInteger(costMicros as number, "costMicros", 0, Number.MAX_SAFE_INTEGER);
  return Object.freeze({ text, tokensUsed: tokensUsed as number, costMicros: costMicros as number });
}

function normalizePlan(
  source: readonly ReasoningPlanStep[],
  maximumSteps: number,
): readonly ReasoningPlanStep[] {
  if (!Array.isArray(source) || source.length === 0 || source.length > maximumSteps) {
    throw new ReasoningBudgetError("Reasoning plan is empty or exceeds the configured step limit");
  }
  const seen = new Set<string>();
  const steps = source.map((step) => {
    if (step === null || typeof step !== "object" || Array.isArray(step)) {
      throw new TypeError("Reasoning plan contains an invalid step");
    }
    if (typeof step.id !== "string" || !PLAN_STEP_ID_PATTERN.test(step.id) || seen.has(step.id)) {
      throw new TypeError("Reasoning plan step IDs must be unique and valid");
    }
    if (
      typeof step.instruction !== "string" ||
      step.instruction.trim().length === 0 ||
      step.instruction.length > 4_096
    ) {
      throw new TypeError("Reasoning plan step instruction is empty or too large");
    }
    seen.add(step.id);
    return Object.freeze({ id: step.id, instruction: step.instruction });
  });
  return Object.freeze(steps);
}

function average(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0) / values.length;
}

/** Runs bounded direct, sequential-plan, or candidate-voting reasoning. */
export class ReasoningRouter {
  readonly #engine: ReasoningEngine;
  readonly #maxPlanSteps: number;
  readonly #maxCandidates: number;
  readonly #budget: ReasoningBudget;
  readonly #now: () => number;

  constructor(engine: ReasoningEngine, options: ReasoningRouterOptions = {}) {
    this.#engine = engine;
    this.#maxPlanSteps = requireInteger(options.maxPlanSteps ?? 8, "maxPlanSteps", 1, 32);
    this.#maxCandidates = requireInteger(options.maxCandidates ?? 3, "maxCandidates", 2, 5);
    this.#budget = Object.freeze({ ...DEFAULT_BUDGET, ...options.budget });
    requireInteger(this.#budget.maxInputCharacters, "maxInputCharacters", 1, 1_000_000);
    requireInteger(this.#budget.maxOutputCharacters, "maxOutputCharacters", 1, 1_000_000);
    requireInteger(this.#budget.maxTotalOutputCharacters, "maxTotalOutputCharacters", 1, 2_000_000);
    requireInteger(this.#budget.maxTokens, "maxTokens", 1, 10_000_000);
    requireInteger(this.#budget.maxCostMicros, "maxCostMicros", 0, Number.MAX_SAFE_INTEGER);
    requireInteger(this.#budget.maxDurationMs, "maxDurationMs", 1, 120_000);
    this.#now = options.now ?? Date.now;
  }

  async run(taskSource: ReasoningTask, signal?: AbortSignal): Promise<ReasoningRunResult> {
    const task = normalizeTask(taskSource, this.#budget.maxInputCharacters);
    const startedAt = this.#now();
    const timeoutSignal = AbortSignal.timeout(this.#budget.maxDurationMs);
    const runSignal = signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal]);
    let tokensUsed = 0;
    let costMicros = 0;
    let totalOutputCharacters = 0;

    const checkBudget = (): void => {
      runSignal.throwIfAborted();
      if (this.#now() - startedAt > this.#budget.maxDurationMs) {
        throw new ReasoningBudgetError("Reasoning exceeded its wall-clock budget");
      }
    };
    const consume = (source: ReasoningArtifact): ReasoningArtifact => {
      checkBudget();
      const artifact = normalizeArtifact(source, this.#budget.maxOutputCharacters);
      tokensUsed += artifact.tokensUsed;
      costMicros += artifact.costMicros;
      totalOutputCharacters += artifact.text.length;
      if (
        !Number.isSafeInteger(tokensUsed) ||
        tokensUsed > this.#budget.maxTokens ||
        !Number.isSafeInteger(costMicros) ||
        costMicros > this.#budget.maxCostMicros ||
        totalOutputCharacters > this.#budget.maxTotalOutputCharacters
      ) {
        throw new ReasoningBudgetError("Reasoning exceeded its aggregate token, cost, or output budget");
      }
      return artifact;
    };
    const consumeScore = (source: ReasoningCandidateScore): number => {
      if (source === null || typeof source !== "object" || Array.isArray(source)) {
        throw new TypeError("Reasoning scorer returned an invalid score");
      }
      const score = requireScore(source.score, "candidate score");
      requireInteger(source.tokensUsed, "scorer tokensUsed", 0, Number.MAX_SAFE_INTEGER);
      requireInteger(source.costMicros, "scorer costMicros", 0, Number.MAX_SAFE_INTEGER);
      tokensUsed += source.tokensUsed;
      costMicros += source.costMicros;
      if (
        !Number.isSafeInteger(tokensUsed) ||
        tokensUsed > this.#budget.maxTokens ||
        !Number.isSafeInteger(costMicros) ||
        costMicros > this.#budget.maxCostMicros
      ) {
        throw new ReasoningBudgetError("Candidate scoring exceeded its aggregate token or cost budget");
      }
      checkBudget();
      return score;
    };

    const strategy = classifyReasoningTask(task.signals);
    let text = "";
    let stepCount = 0;
    let candidateCount = 0;
    let qualityScore: number | undefined;

    if (strategy === "direct") {
      text = consume(await this.#engine.executeDirect(task, runSignal)).text;
    } else if (strategy === "plan") {
      const steps = normalizePlan(
        await this.#engine.createPlan(task, this.#maxPlanSteps, runSignal),
        this.#maxPlanSteps,
      );
      const outputs: string[] = [];
      for (const step of steps) {
        checkBudget();
        const artifact = consume(await this.#engine.executeStep(
          task,
          step,
          Object.freeze([...outputs]),
          runSignal,
        ));
        outputs.push(artifact.text);
      }
      text = outputs.join("\n");
      if (text.length > this.#budget.maxOutputCharacters) {
        throw new ReasoningBudgetError("Combined reasoning plan output exceeds the output character budget");
      }
      stepCount = steps.length;
    } else {
      const candidates: Array<{ artifact: ReasoningArtifact; score: number }> = [];
      for (let index = 0; index < this.#maxCandidates; index += 1) {
        checkBudget();
        const artifact = consume(await this.#engine.generateCandidate(task, index, runSignal));
        const score = consumeScore(await this.#engine.scoreCandidate(task, artifact, index, runSignal));
        candidates.push({ artifact, score });
      }
      candidates.sort((left, right) => right.score - left.score);
      const winner = candidates[0];
      if (winner === undefined) throw new ReasoningBudgetError("Candidate voting produced no candidate");
      text = winner.artifact.text;
      qualityScore = winner.score;
      candidateCount = candidates.length;
    }

    checkBudget();
    const durationMs = Math.max(0, this.#now() - startedAt);
    return Object.freeze({
      taskId: task.id,
      strategy,
      text,
      durationMs,
      tokensUsed,
      costMicros,
      stepCount,
      candidateCount,
      ...(qualityScore === undefined ? {} : { qualityScore }),
    });
  }
}

/** Compares paired task measurements; it never labels an unmeasured strategy as better. */
export function compareReasoningMetrics(
  baselineSource: readonly ReasoningMetric[],
  advancedSource: readonly ReasoningMetric[],
): ReasoningBenchmarkSummary {
  if (
    !Array.isArray(baselineSource) ||
    !Array.isArray(advancedSource) ||
    baselineSource.length === 0 ||
    baselineSource.length !== advancedSource.length
  ) {
    throw new TypeError("Reasoning benchmark requires equally sized, non-empty paired metric sets");
  }
  const normalize = (entries: readonly ReasoningMetric[]): Map<string, ReasoningMetric> => {
    const map = new Map<string, ReasoningMetric>();
    for (const entry of entries) {
      if (
        entry === null ||
        typeof entry !== "object" ||
        typeof entry.taskId !== "string" ||
        entry.taskId.length === 0 ||
        map.has(entry.taskId)
      ) {
        throw new TypeError("Reasoning benchmark task IDs must be non-empty and unique");
      }
      requireScore(entry.qualityScore, "qualityScore");
      requireInteger(entry.latencyMs, "latencyMs", 0, Number.MAX_SAFE_INTEGER);
      requireInteger(entry.tokensUsed, "tokensUsed", 0, Number.MAX_SAFE_INTEGER);
      requireInteger(entry.costMicros, "costMicros", 0, Number.MAX_SAFE_INTEGER);
      map.set(entry.taskId, Object.freeze({ ...entry }));
    }
    return map;
  };
  const baseline = normalize(baselineSource);
  const advanced = normalize(advancedSource);
  if ([...baseline.keys()].some((taskId) => !advanced.has(taskId))) {
    throw new TypeError("Reasoning benchmark task sets must match exactly");
  }

  const baselineValues = [...baseline.values()];
  const advancedValues = [...advanced.values()];
  const baselineQuality = average(baselineValues.map((entry) => entry.qualityScore));
  const advancedQuality = average(advancedValues.map((entry) => entry.qualityScore));
  const baselineLatency = average(baselineValues.map((entry) => entry.latencyMs));
  const advancedLatency = average(advancedValues.map((entry) => entry.latencyMs));
  const baselineTokens = average(baselineValues.map((entry) => entry.tokensUsed));
  const advancedTokens = average(advancedValues.map((entry) => entry.tokensUsed));
  const baselineCost = average(baselineValues.map((entry) => entry.costMicros));
  const advancedCost = average(advancedValues.map((entry) => entry.costMicros));

  return Object.freeze({
    taskCount: baselineValues.length,
    baseline: Object.freeze({
      averageQuality: baselineQuality,
      averageLatencyMs: baselineLatency,
      averageTokens: baselineTokens,
      averageCostMicros: baselineCost,
    }),
    advanced: Object.freeze({
      averageQuality: advancedQuality,
      averageLatencyMs: advancedLatency,
      averageTokens: advancedTokens,
      averageCostMicros: advancedCost,
    }),
    qualityGain: advancedQuality - baselineQuality,
    latencyChangeRatio: baselineLatency === 0 ? (advancedLatency === 0 ? 1 : null) : advancedLatency / baselineLatency,
    tokenChangeRatio: baselineTokens === 0 ? (advancedTokens === 0 ? 1 : null) : advancedTokens / baselineTokens,
    costChangeRatio: baselineCost === 0 ? (advancedCost === 0 ? 1 : null) : advancedCost / baselineCost,
    qualityImproved: advancedQuality > baselineQuality,
  });
}
