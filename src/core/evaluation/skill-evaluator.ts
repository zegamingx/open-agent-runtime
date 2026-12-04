import { createHash, randomUUID } from "node:crypto";

export type SkillEvaluationSuiteKind = "held-out" | "adversarial" | "regression";

export interface SkillCandidateDraft {
  readonly skillName: string;
  readonly description: string;
  readonly version: string;
  readonly baseRevision: string;
  readonly files: Readonly<Record<string, string>>;
}

export interface SkillCandidate extends SkillCandidateDraft {
  readonly candidateId: string;
  readonly createdAtMs: number;
  readonly digest: string;
}

export interface SkillEvaluationCase {
  readonly id: string;
  readonly input: string;
  readonly expected?: string;
}

export interface SkillEvaluationSuite {
  readonly id: string;
  readonly kind: SkillEvaluationSuiteKind;
  readonly version: string;
  readonly cases: readonly SkillEvaluationCase[];
}

export interface SkillEvaluationOutput {
  readonly text: string;
  readonly tokensUsed: number;
  readonly costMicros: number;
}

export interface SkillEvaluationDecision {
  readonly passed: boolean;
  readonly score: number;
  /** Usage from the judge itself; deterministic judges report zero. */
  readonly tokensUsed: number;
  readonly costMicros: number;
}

export interface SkillEvaluationRunner {
  run(
    providerId: string,
    candidate: SkillCandidate,
    testCase: SkillEvaluationCase,
    signal: AbortSignal,
  ): Promise<SkillEvaluationOutput>;
}

export interface SkillEvaluationJudge {
  score(
    candidate: SkillCandidate,
    testCase: SkillEvaluationCase,
    output: SkillEvaluationOutput,
    providerId: string,
    signal: AbortSignal,
  ): Promise<SkillEvaluationDecision>;
}

export interface SkillSuiteEvaluationSummary {
  readonly suiteId: string;
  readonly suiteKind: SkillEvaluationSuiteKind;
  readonly cases: number;
  readonly passedCases: number;
  readonly passRate: number;
  readonly averageScore: number;
  readonly tokensUsed: number;
  readonly costMicros: number;
}

export interface SkillProviderEvaluationSummary {
  readonly providerId: string;
  readonly cases: number;
  readonly passedCases: number;
  readonly passRate: number;
  readonly averageScore: number;
  readonly tokensUsed: number;
  readonly costMicros: number;
  readonly suites: readonly SkillSuiteEvaluationSummary[];
}

export interface SkillEvaluationReport {
  readonly runId: string;
  readonly candidateId: string;
  readonly candidateDigest: string;
  readonly suiteDigests: readonly string[];
  readonly providerIds: readonly string[];
  readonly evaluatedAtMs: number;
  readonly providers: readonly SkillProviderEvaluationSummary[];
  readonly passed: boolean;
  readonly reportDigest: string;
}

export interface SkillEvaluatorOptions {
  readonly minimumPassRate?: number;
  readonly minimumAverageScore?: number;
  readonly maximumCases?: number;
  readonly maximumOutputCharacters?: number;
  readonly maximumTotalOutputCharacters?: number;
  readonly maximumTokens?: number;
  readonly maximumCostMicros?: number;
  readonly maximumDurationMs?: number;
  readonly now?: () => number;
}

const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const PROVIDER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u;
const MAX_PACKAGE_FILES = 128;
const MAX_PACKAGE_BYTES = 1_048_576;

function requireText(value: unknown, label: string, maximum: number): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maximum || value.includes("\u0000")) {
    throw new TypeError(label + " must be non-empty text within its size limit");
  }
  return value;
}

function requireInteger(value: number, label: string, maximum = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > maximum) {
    throw new RangeError(label + " must be a non-negative safe integer within its limit");
  }
  return value;
}

function requireUnitInterval(value: number, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new RangeError(label + " must be a finite number from 0 through 1");
  }
  return value;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** Validates and snapshots a generated package before it can enter evaluation. */
function readDataProperty(source: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  if (descriptor === undefined || descriptor.enumerable !== true || !("value" in descriptor)) {
    throw new TypeError("Candidate fields must use enumerable data properties");
  }
  return descriptor.value;
}

export function normalizeSkillCandidateDraft(source: SkillCandidateDraft): SkillCandidateDraft {
  if (source === null || typeof source !== "object" || Array.isArray(source)) {
    throw new TypeError("Skill candidate must be an object");
  }
  const prototype = Object.getPrototypeOf(source);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError("Skill candidate must be a plain object");
  }
  const sourceKeys = Reflect.ownKeys(source);
  const expectedSourceKeys = ["baseRevision", "description", "files", "skillName", "version"];
  if (
    sourceKeys.length !== expectedSourceKeys.length ||
    sourceKeys.some((key) => typeof key !== "string") ||
    [...(sourceKeys as string[])].sort().some((key, index) => key !== expectedSourceKeys[index])
  ) {
    throw new TypeError("Skill candidate contains unsupported fields");
  }
  const skillName = requireText(readDataProperty(source, "skillName"), "skillName", 64);
  if (!SKILL_NAME_PATTERN.test(skillName)) {
    throw new TypeError("skillName must use lowercase letters, digits, and single hyphens");
  }
  const description = requireText(readDataProperty(source, "description"), "description", 1_024);
  const version = requireText(readDataProperty(source, "version"), "version", 128);
  const baseRevision = requireText(readDataProperty(source, "baseRevision"), "baseRevision", 256);
  const filesSourceValue = readDataProperty(source, "files");
  const filesSource = filesSourceValue;
  if (filesSource === null || typeof filesSource !== "object" || Array.isArray(filesSource)) {
    throw new TypeError("Candidate files must be a relative-path map");
  }
  const filesPrototype = Object.getPrototypeOf(filesSource);
  if (filesPrototype !== Object.prototype && filesPrototype !== null) {
    throw new TypeError("Candidate files must be a plain object");
  }
  const fileKeys = Reflect.ownKeys(filesSource);
  if (fileKeys.some((key) => typeof key !== "string")) {
    throw new TypeError("Candidate file map must not contain symbol keys");
  }
  const paths = (fileKeys as string[]).sort();
  if (paths.length < 1 || paths.length > MAX_PACKAGE_FILES) {
    throw new TypeError("Candidate package must stay within the file-count limit");
  }
  let packageBytes = 0;
  const files: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const path of paths) {
    const descriptor = Object.getOwnPropertyDescriptor(filesSource, path);
    if (descriptor === undefined || descriptor.enumerable !== true || !("value" in descriptor)) {
      throw new TypeError("Candidate files must use enumerable data properties");
    }
    const segments = path.split("/");
    if (
      path.length > 256 ||
      /^[A-Za-z]:/u.test(path) ||
      path.startsWith("/") ||
      path.includes("\\") ||
      path.includes("\u0000") ||
      segments.some((segment) =>
        segment.length === 0 ||
        segment === "." ||
        segment === ".." ||
        /[<>:"|?*]/u.test(segment) ||
        /[. ]$/u.test(segment) ||
        /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\\..*)?$/iu.test(segment)
      )
    ) {
      throw new TypeError("Candidate contains an unsafe relative file path");
    }
    const contents = requireText(descriptor.value, "candidate file " + path, MAX_PACKAGE_BYTES);
    packageBytes += Buffer.byteLength(contents, "utf8");
    if (packageBytes > MAX_PACKAGE_BYTES) {
      throw new RangeError("Candidate package exceeds the total byte limit");
    }
    files[path] = contents;
  }
  if (!paths.includes("SKILL.md")) {
    throw new TypeError("Candidate package must contain SKILL.md");
  }
  const skillMarkdown = files["SKILL.md"];
  if (skillMarkdown === undefined || !skillMarkdown.startsWith("---\n")) {
    throw new TypeError("SKILL.md must begin with YAML frontmatter");
  }
  const frontmatterEnd = skillMarkdown.indexOf("\n---", 4);
  if (frontmatterEnd < 0) {
    throw new TypeError("SKILL.md YAML frontmatter is not closed");
  }
  const frontmatter = skillMarkdown.slice(4, frontmatterEnd);
  const nameLine = /^name:\s*([a-z0-9]+(?:-[a-z0-9]+)*)\s*$/mu.exec(frontmatter);
  const descriptionLine = /^description:\s*.+$/mu.exec(frontmatter);
  if (nameLine?.[1] !== skillName || descriptionLine === null) {
    throw new TypeError("SKILL.md frontmatter name and description must match the candidate metadata");
  }
  if (skillMarkdown.split("\n").length > 500) {
    throw new RangeError("SKILL.md exceeds the 500-line package limit");
  }
  return Object.freeze({
    skillName,
    description,
    version,
    baseRevision,
    files: Object.freeze(files),
  });
}

export function createSkillCandidate(
  candidateId: string,
  createdAtMs: number,
  draftSource: SkillCandidateDraft,
): SkillCandidate {
  const draft = normalizeSkillCandidateDraft(draftSource);
  requireText(candidateId, "candidateId", 128);
  requireInteger(createdAtMs, "createdAtMs");
  const canonical = JSON.stringify({
    skillName: draft.skillName,
    description: draft.description,
    version: draft.version,
    baseRevision: draft.baseRevision,
    files: Object.entries(draft.files).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0),
  });
  return Object.freeze({
    ...draft,
    candidateId,
    createdAtMs,
    digest: sha256(canonical),
  });
}

 
export function normalizeSkillCandidate(source: SkillCandidate): SkillCandidate {
  if (source === null || typeof source !== "object" || Array.isArray(source)) {
    throw new TypeError("Skill candidate must be an object");
  }
  const prototype = Object.getPrototypeOf(source);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError("Skill candidate must be a plain object");
  }
  const keys = Reflect.ownKeys(source);
  const expectedKeys = [
    "baseRevision", "candidateId", "createdAtMs", "description",
    "digest", "files", "skillName", "version",
  ];
  if (
    keys.length !== expectedKeys.length ||
    keys.some((key) => typeof key !== "string") ||
    (keys as string[]).sort().some((key, index) => key !== expectedKeys[index])
  ) {
    throw new TypeError("Skill candidate contains unsupported fields");
  }
  const candidateId = requireText(readDataProperty(source, "candidateId"), "candidateId", 128);
  const createdAtMs = requireInteger(readDataProperty(source, "createdAtMs") as number, "createdAtMs");
  const digest = requireText(readDataProperty(source, "digest"), "candidate digest", 64);
  if (!/^[a-f0-9]{64}$/u.test(digest)) throw new TypeError("Candidate digest must be a SHA-256 hex value");
  const draft = normalizeSkillCandidateDraft({
    skillName: readDataProperty(source, "skillName") as string,
    description: readDataProperty(source, "description") as string,
    version: readDataProperty(source, "version") as string,
    baseRevision: readDataProperty(source, "baseRevision") as string,
    files: readDataProperty(source, "files") as Readonly<Record<string, string>>,
  });
  const normalized = createSkillCandidate(candidateId, createdAtMs, draft);
  if (normalized.digest !== digest) {
    throw new TypeError("Skill candidate digest does not match its immutable package contents");
  }
  return normalized;
}

export class SkillEvaluationBudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SkillEvaluationBudgetError";
  }
}


function normalizeEvaluationOutput(source: SkillEvaluationOutput, maximumCharacters: number): SkillEvaluationOutput {
  if (source === null || typeof source !== "object" || Array.isArray(source)) {
    throw new TypeError("Skill runner returned an invalid output");
  }
  const prototype = Object.getPrototypeOf(source);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError("Skill runner output must be a plain object");
  }
  const keys = Reflect.ownKeys(source);
  if (
    keys.length !== 3 ||
    !keys.includes("text") ||
    !keys.includes("tokensUsed") ||
    !keys.includes("costMicros")
  ) {
    throw new TypeError("Skill runner output contains unsupported fields");
  }
  const read = (key: "text" | "tokensUsed" | "costMicros"): unknown => {
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    if (descriptor === undefined || descriptor.enumerable !== true || !("value" in descriptor)) {
      throw new TypeError("Skill runner output must use enumerable data properties");
    }
    return descriptor.value;
  };
  const text = read("text");
  const tokensUsed = read("tokensUsed");
  const costMicros = read("costMicros");
  if (typeof text !== "string" || text.length > maximumCharacters) {
    throw new RangeError("Skill runner output is invalid or exceeds its character budget");
  }
  requireInteger(tokensUsed as number, "evaluation tokensUsed");
  requireInteger(costMicros as number, "evaluation costMicros");
  return Object.freeze({ text, tokensUsed: tokensUsed as number, costMicros: costMicros as number });
}

function normalizeEvaluationDecision(source: SkillEvaluationDecision): SkillEvaluationDecision {
  if (source === null || typeof source !== "object" || Array.isArray(source)) {
    throw new TypeError("Skill evaluation judge returned an invalid decision");
  }
  const prototype = Object.getPrototypeOf(source);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError("Skill evaluation decision must be a plain object");
  }
  const keys = Reflect.ownKeys(source);
  const expectedKeys = ["costMicros", "passed", "score", "tokensUsed"];
  if (
    keys.length !== expectedKeys.length ||
    keys.some((key) => typeof key !== "string") ||
    (keys as string[]).sort().some((key, index) => key !== expectedKeys[index])
  ) {
    throw new TypeError("Skill evaluation decision contains unsupported fields");
  }
  const read = (key: string): unknown => readDataProperty(source, key);
  const passed = read("passed");
  if (typeof passed !== "boolean") {
    throw new TypeError("Skill evaluation pass decision must be boolean");
  }
  const score = requireUnitInterval(read("score") as number, "evaluation score");
  const tokensUsed = requireInteger(read("tokensUsed") as number, "judge tokensUsed");
  const costMicros = requireInteger(read("costMicros") as number, "judge costMicros");
  return Object.freeze({ passed, score, tokensUsed, costMicros });
}


/** Verifies that an evaluation report has not changed since it was audited. */
export function verifySkillEvaluationReport(report: SkillEvaluationReport): boolean {
  if (report === null || typeof report !== "object" || Array.isArray(report)) return false;
  const prototype = Object.getPrototypeOf(report);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const expectedKeys = [
    "candidateDigest", "candidateId", "evaluatedAtMs", "passed",
    "providerIds", "providers", "reportDigest", "runId", "suiteDigests",
  ];
  const keys = Reflect.ownKeys(report);
  if (
    keys.length !== expectedKeys.length ||
    keys.some((key) => typeof key !== "string") ||
    (keys as string[]).sort().some((key, index) => key !== expectedKeys[index])
  ) return false;
  try {
    const read = (key: string): unknown => readDataProperty(report, key);
    const candidateDigest = read("candidateDigest");
    const candidateId = read("candidateId");
    const evaluatedAtMs = read("evaluatedAtMs");
    const passed = read("passed");
    const providerIds = read("providerIds");
    const providers = read("providers");
    const runId = read("runId");
    const suiteDigests = read("suiteDigests");
    const reportDigest = read("reportDigest");
    if (
      typeof candidateDigest !== "string" ||
      !/^[a-f0-9]{64}$/u.test(candidateDigest) ||
      typeof candidateId !== "string" ||
      typeof runId !== "string" ||
      typeof evaluatedAtMs !== "number" ||
      !Number.isSafeInteger(evaluatedAtMs) ||
      evaluatedAtMs < 0 ||
      typeof passed !== "boolean" ||
      !Array.isArray(providerIds) ||
      !Array.isArray(providers) ||
      !Array.isArray(suiteDigests) ||
      typeof reportDigest !== "string" ||
      !/^[a-f0-9]{64}$/u.test(reportDigest)
    ) return false;
    const body = {
      runId,
      candidateId,
      candidateDigest,
      suiteDigests,
      providerIds,
      evaluatedAtMs,
      providers,
      passed,
    };
    return sha256(JSON.stringify(body)) === reportDigest;
  } catch {
    return false;
  }
}

/** Runs held-out, adversarial, and regression suites on every configured provider. */
export class SkillEvaluator {
  readonly #runner: SkillEvaluationRunner;
  readonly #judge: SkillEvaluationJudge;
  readonly #minimumPassRate: number;
  readonly #minimumAverageScore: number;
  readonly #maximumCases: number;
  readonly #maximumOutputCharacters: number;
  readonly #maximumTotalOutputCharacters: number;
  readonly #maximumTokens: number;
  readonly #maximumCostMicros: number;
  readonly #maximumDurationMs: number;
  readonly #now: () => number;

  constructor(runner: SkillEvaluationRunner, judge: SkillEvaluationJudge, options: SkillEvaluatorOptions = {}) {
    this.#runner = runner;
    this.#judge = judge;
    this.#minimumPassRate = requireUnitInterval(options.minimumPassRate ?? 0.95, "minimumPassRate");
    this.#minimumAverageScore = requireUnitInterval(options.minimumAverageScore ?? 0.9, "minimumAverageScore");
    this.#maximumCases = options.maximumCases ?? 300;
    this.#maximumOutputCharacters = options.maximumOutputCharacters ?? 16_384;
    this.#maximumTotalOutputCharacters = options.maximumTotalOutputCharacters ?? 1_000_000;
    this.#maximumTokens = options.maximumTokens ?? 100_000;
    this.#maximumCostMicros = options.maximumCostMicros ?? 1_000_000;
    this.#maximumDurationMs = options.maximumDurationMs ?? 120_000;
    requireInteger(this.#maximumCases, "maximumCases", 10_000);
    requireInteger(this.#maximumOutputCharacters, "maximumOutputCharacters", 1_000_000);
    requireInteger(this.#maximumTotalOutputCharacters, "maximumTotalOutputCharacters", 10_000_000);
    requireInteger(this.#maximumTokens, "maximumTokens", 100_000_000);
    requireInteger(this.#maximumCostMicros, "maximumCostMicros");
    requireInteger(this.#maximumDurationMs, "maximumDurationMs", 600_000);
    if (this.#maximumCases < 1 || this.#maximumOutputCharacters < 1 || this.#maximumDurationMs < 1) {
      throw new RangeError("Skill evaluation budgets must be positive");
    }
    this.#now = options.now ?? Date.now;
  }

  async evaluate(
    candidate: SkillCandidate,
    suitesSource: readonly SkillEvaluationSuite[],
    providerIdsSource: readonly string[],
    signal?: AbortSignal,
  ): Promise<SkillEvaluationReport> {
    const verifiedCandidate = normalizeSkillCandidate(candidate);
    if (!Array.isArray(suitesSource) || suitesSource.length < 1 || suitesSource.length > 30) {
      throw new TypeError("Evaluation requires between 1 and 30 bounded test suites");
    }
    const suites = suitesSource.map((suite: SkillEvaluationSuite) => {
      if (suite === null || typeof suite !== "object" || Array.isArray(suite)) {
        throw new TypeError("Skill evaluation suite must be an object");
      }
      const id = requireText(suite.id, "suite id", 128);
      const version = requireText(suite.version, "suite version", 64);
      if (!["held-out", "adversarial", "regression"].includes(suite.kind)) {
        throw new TypeError("Skill evaluation suite kind is unsupported");
      }
      if (!Array.isArray(suite.cases) || suite.cases.length === 0) {
        throw new TypeError("Skill evaluation suites must contain at least one case");
      }
      const cases = suite.cases.map((testCase: SkillEvaluationCase) => Object.freeze({
        id: requireText(testCase.id, "case id", 128),
        input: requireText(testCase.input, "case input", 16_384),
        ...(testCase.expected === undefined ? {} : { expected: requireText(testCase.expected, "expected output", 16_384) }),
      }));
      return Object.freeze({ id, kind: suite.kind, version, cases: Object.freeze(cases) });
    });
    const suiteIds = new Set(suites.map((suite) => suite.id));
    if (suiteIds.size !== suites.length) throw new TypeError("Evaluation suite IDs must be unique");
    for (const kind of ["held-out", "adversarial", "regression"] as const) {
      if (!suites.some((suite) => suite.kind === kind)) {
        throw new TypeError("Evaluation is missing the " + kind + " suite");
      }
    }
    const caseIds = suites.flatMap((suite: SkillEvaluationSuite) =>
      suite.cases.map((testCase: SkillEvaluationCase) => suite.id + ":" + testCase.id)
    );
    if (new Set(caseIds).size !== caseIds.length) throw new TypeError("Evaluation case IDs must be unique within their suites");
    const providerIds = [...providerIdsSource];
    if (
      providerIds.length < 2 ||
      providerIds.length > 16 ||
      providerIds.some((id) => typeof id !== "string" || !PROVIDER_ID_PATTERN.test(id)) ||
      new Set(providerIds).size !== providerIds.length
    ) {
      throw new TypeError("Cross-provider evaluation requires 2–16 unique valid provider IDs");
    }
    const testCount = suites.reduce((total, suite) => total + suite.cases.length, 0);
    if (testCount * providerIds.length > this.#maximumCases) {
      throw new SkillEvaluationBudgetError("Skill evaluation matrix exceeds its configured test ceiling");
    }

    const suiteDigests = suites.map((suite) => sha256(JSON.stringify(suite)));
    // A run has its own identity; the content digest is carried by reportDigest.
    // Repeated evaluations of the same candidate/suites must not collide in durable storage.
    const runId = randomUUID();
    const startedAt = this.#now();
    const timeoutSignal = AbortSignal.timeout(this.#maximumDurationMs);
    const runSignal = signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal]);
    let totalOutputCharacters = 0;
    let totalTokens = 0;
    let totalCost = 0;

    const providerResults: SkillProviderEvaluationSummary[] = [];
    for (const providerId of providerIds) {
      const suiteResults: SkillSuiteEvaluationSummary[] = [];
      for (const suite of suites) {
        let passedCases = 0;
        let scoreTotal = 0;
        let suiteTokens = 0;
        let suiteCost = 0;
        for (const testCase of suite.cases) {
          runSignal.throwIfAborted();
          if (this.#now() - startedAt > this.#maximumDurationMs) {
            throw new SkillEvaluationBudgetError("Skill evaluation exceeded its wall-clock budget");
          }
          const output = normalizeEvaluationOutput(
            await this.#runner.run(providerId, verifiedCandidate, testCase, runSignal),
            this.#maximumOutputCharacters,
          );
          totalOutputCharacters += output.text.length;
          totalTokens += output.tokensUsed;
          totalCost += output.costMicros;
          suiteTokens += output.tokensUsed;
          suiteCost += output.costMicros;
          if (
            totalOutputCharacters > this.#maximumTotalOutputCharacters ||
            totalTokens > this.#maximumTokens ||
            totalCost > this.#maximumCostMicros
          ) {
            throw new SkillEvaluationBudgetError("Skill evaluation exceeded its aggregate output, token, or cost budget");
          }
          const decision = normalizeEvaluationDecision(
            await this.#judge.score(verifiedCandidate, testCase, output, providerId, runSignal),
          );
          totalTokens += decision.tokensUsed;
          totalCost += decision.costMicros;
          suiteTokens += decision.tokensUsed;
          suiteCost += decision.costMicros;
          if (
            totalTokens > this.#maximumTokens ||
            totalCost > this.#maximumCostMicros
          ) {
            throw new SkillEvaluationBudgetError("Skill evaluation judge exceeded the aggregate token or cost budget");
          }
          runSignal.throwIfAborted();
          if (this.#now() - startedAt > this.#maximumDurationMs) {
            throw new SkillEvaluationBudgetError("Skill evaluation judge exceeded the wall-clock budget");
          }
          if (decision.passed) passedCases += 1;
          scoreTotal += decision.score;
        }
        suiteResults.push(Object.freeze({
          suiteId: suite.id,
          suiteKind: suite.kind,
          cases: suite.cases.length,
          passedCases,
          passRate: passedCases / suite.cases.length,
          averageScore: scoreTotal / suite.cases.length,
          tokensUsed: suiteTokens,
          costMicros: suiteCost,
        }));
      }
      const cases = suiteResults.reduce((sum, entry) => sum + entry.cases, 0);
      const passedCases = suiteResults.reduce((sum, entry) => sum + entry.passedCases, 0);
      const scoreTotal = suiteResults.reduce((sum, entry) => sum + entry.averageScore * entry.cases, 0);
      providerResults.push(Object.freeze({
        providerId,
        cases,
        passedCases,
        passRate: passedCases / cases,
        averageScore: scoreTotal / cases,
        tokensUsed: suiteResults.reduce((sum, entry) => sum + entry.tokensUsed, 0),
        costMicros: suiteResults.reduce((sum, entry) => sum + entry.costMicros, 0),
        suites: Object.freeze(suiteResults),
      }));
    }
    runSignal.throwIfAborted();
    const passed = providerResults.every((provider) =>
      provider.suites.every((suite) =>
        suite.passRate >= this.#minimumPassRate &&
        suite.averageScore >= this.#minimumAverageScore
      )
    );
    const reportBody = Object.freeze({
      runId,
      candidateId: verifiedCandidate.candidateId,
      candidateDigest: verifiedCandidate.digest,
      suiteDigests: Object.freeze(suiteDigests),
      providerIds: Object.freeze(providerIds),
      evaluatedAtMs: this.#now(),
      providers: Object.freeze(providerResults),
      passed,
    });
    const reportDigest = sha256(JSON.stringify(reportBody));
    return Object.freeze({ ...reportBody, reportDigest });
  }
}
