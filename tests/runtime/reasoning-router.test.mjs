import test from "node:test";
import assert from "node:assert/strict";
import {
  ReasoningBudgetError,
  ReasoningRouter,
  classifyReasoningTask,
  compareReasoningMetrics,
} from "../../src/core/reasoning/reasoning-router.ts";

function task(signals = {}) {
  return {
    id: "task-one",
    prompt: "Solve the supplied task with the stated constraints.",
    signals: {
      estimatedSteps: 1,
      ambiguity: 0.1,
      dependencyCount: 0,
      hasConflictingConstraints: false,
      ...signals,
    },
  };
}

function artifact(text, tokensUsed = 10, costMicros = 100) {
  return { text, tokensUsed, costMicros };
}

function engine(overrides = {}) {
  return {
    executeDirect: async () => artifact("direct answer"),
    createPlan: async () => [
      { id: "inspect", instruction: "Inspect the inputs" },
      { id: "synthesize", instruction: "Synthesize the result" },
    ],
    executeStep: async (_task, step, previous) =>
      artifact([...previous, step.id].join(" -> ")),
    generateCandidate: async (_task, index) =>
      artifact(index === 1 ? "best candidate" : "candidate " + index, 20, 150),
    scoreCandidate: async (_task, candidate) => ({
      score: candidate.text === "best candidate" ? 0.95 : 0.5,
      tokensUsed: 0,
      costMicros: 0,
    }),
    ...overrides,
  };
}

test("routes low-complexity work through the bounded direct path", async () => {
  assert.equal(classifyReasoningTask(task().signals), "direct");
  let directCalls = 0;
  const router = new ReasoningRouter(engine({
    executeDirect: async () => {
      directCalls += 1;
      return artifact("direct answer");
    },
  }));
  const result = await router.run(task());
  assert.equal(result.strategy, "direct");
  assert.equal(result.text, "direct answer");
  assert.equal(result.stepCount, 0);
  assert.equal(result.candidateCount, 0);
  assert.equal(directCalls, 1);
});

test("routes dependent tasks through a bounded sequential plan", async () => {
  assert.equal(classifyReasoningTask(task({ estimatedSteps: 4, dependencyCount: 1 }).signals), "plan");
  const seenContexts = [];
  const router = new ReasoningRouter(engine({
    executeStep: async (_task, step, previous) => {
      seenContexts.push(previous);
      return artifact("result-" + step.id);
    },
  }), { maxPlanSteps: 3 });
  const result = await router.run(task({ estimatedSteps: 4, dependencyCount: 1 }));
  assert.equal(result.strategy, "plan");
  assert.equal(result.stepCount, 2);
  assert.equal(result.text, "result-inspect\nresult-synthesize");
  assert.equal(seenContexts[1].length, 1);
  assert.equal(seenContexts[1][0], "result-inspect");
});

test("routes ambiguous tasks through bounded candidate voting with deterministic tie handling", async () => {
  assert.equal(classifyReasoningTask(task({ ambiguity: 0.8 }).signals), "vote");
  let generated = 0;
  const router = new ReasoningRouter(engine({
    generateCandidate: async (_task, index) => {
      generated += 1;
      return artifact(index === 1 ? "best candidate" : "candidate " + index, 20, 150);
    },
  }), { maxCandidates: 3 });
  const result = await router.run(task({ ambiguity: 0.8 }));
  assert.equal(result.strategy, "vote");
  assert.equal(result.text, "best candidate");
  assert.equal(result.candidateCount, 3);
  assert.equal(result.qualityScore, 0.95);
  assert.equal(generated, 3);
});

test("rejects an oversized plan before executing any step", async () => {
  let executed = 0;
  const router = new ReasoningRouter(engine({
    createPlan: async () => Array.from({ length: 3 }, (_, index) => ({
      id: "step-" + index,
      instruction: "Perform bounded work",
    })),
    executeStep: async () => {
      executed += 1;
      return artifact("unexpected");
    },
  }), { maxPlanSteps: 2 });
  await assert.rejects(
    router.run(task({ estimatedSteps: 4 })),
    ReasoningBudgetError,
  );
  assert.equal(executed, 0);
});

test("enforces aggregate token and cost budgets across candidates and scoring", async () => {
  const router = new ReasoningRouter(engine(), {
    maxCandidates: 3,
    budget: { maxTokens: 25 },
  });
  await assert.rejects(
    router.run(task({ hasConflictingConstraints: true })),
    ReasoningBudgetError,
  );
});

test("propagates caller cancellation into the engine", async () => {
  const controller = new AbortController();
  controller.abort(new Error("cancelled by host"));
  let invoked = false;
  const router = new ReasoningRouter(engine({
    executeDirect: async (_task, signal) => {
      invoked = true;
      signal.throwIfAborted();
      return artifact("unreachable");
    },
  }));
  await assert.rejects(router.run(task(), controller.signal));
  assert.equal(invoked, true);
});

test("compares paired quality, latency, token, and cost metrics without overstating results", () => {
  const report = compareReasoningMetrics(
    [
      { taskId: "a", qualityScore: 0.5, latencyMs: 100, tokensUsed: 100, costMicros: 100 },
      { taskId: "b", qualityScore: 0.6, latencyMs: 200, tokensUsed: 120, costMicros: 120 },
    ],
    [
      { taskId: "a", qualityScore: 0.8, latencyMs: 150, tokensUsed: 130, costMicros: 140 },
      { taskId: "b", qualityScore: 0.7, latencyMs: 250, tokensUsed: 140, costMicros: 150 },
    ],
  );
  assert.equal(report.qualityImproved, true);
  assert.ok(Math.abs(report.qualityGain - 0.2) < 1e-9);
  assert.equal(report.latencyChangeRatio, 4 / 3);
  assert.ok(Math.abs(report.tokenChangeRatio - (135 / 110)) < 1e-9);
  assert.ok(Math.abs(report.costChangeRatio - (145 / 110)) < 1e-9);
  assert.throws(() => compareReasoningMetrics(
    [{ taskId: "a", qualityScore: 0.4, latencyMs: 1, tokensUsed: 1, costMicros: 1 }],
    [{ taskId: "b", qualityScore: 0.5, latencyMs: 1, tokensUsed: 1, costMicros: 1 }],
  ), /task sets must match/);
});
