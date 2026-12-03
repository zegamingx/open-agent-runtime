import test from "node:test";
import assert from "node:assert/strict";
import { validateTaskGraph } from "../../src/core/orchestrator/task-graph.ts";
import { TaskGraphScheduler } from "../../src/core/orchestrator/task-graph-scheduler.ts";
import { InMemoryTaskGraphJournal } from "../../src/core/orchestrator/task-graph-journal.ts";

function makeOptions(overrides = {}) {
  const workspaceIds = [];
  const disposed = [];
  return {
    workspaceIds,
    disposed,
    options: {
      maxParallel: 2,
      maxTotalRuntimeMs: 5_000,
      maxNodeInputBytes: 64 * 1024,
      maxNodeOutputBytes: 64 * 1024,
      maxTotalOutputBytes: 256 * 1024,
      workspaceManager: {
        async create({ graphId, nodeId, attempt }) {
          const id = graphId + "-" + nodeId + "-" + String(attempt);
          workspaceIds.push(id);
          return {
            id,
            dispose() { disposed.push(id); },
          };
        },
      },
      async execute({ nodeId, input, dependencies, workspaceId }) {
        return { nodeId, input, dependencies, workspaceId };
      },
      async review() {
        return { approved: true, findings: [], reviewerId: "reviewer.independent" };
      },
      ...overrides,
    },
  };
}

test("validates DAG references, duplicate IDs and cycles before work starts", () => {
  assert.throws(() => validateTaskGraph({
    id: "graph-invalid",
    nodes: [
      { id: "first", dependsOn: ["missing"], input: null },
    ],
  }), /unknown dependency/);

  assert.throws(() => validateTaskGraph({
    id: "graph-cycle",
    nodes: [
      { id: "first", dependsOn: ["second"], input: null },
      { id: "second", dependsOn: ["first"], input: null },
    ],
  }), /cycle/);

  assert.throws(() => validateTaskGraph({
    id: "graph-duplicate",
    nodes: [
      { id: "first", dependsOn: [], input: null },
      { id: "first", dependsOn: [], input: null },
    ],
  }), /duplicate node IDs/);
});

test("takes immutable JSON input snapshots before asynchronous execution", () => {
  const input = { nested: { value: "before" } };
  const graph = validateTaskGraph({
    id: "graph-snapshot",
    nodes: [{ id: "one", dependsOn: [], input }],
  });
  input.nested.value = "after";
  assert.deepEqual(graph.nodes[0].input, { nested: { value: "before" } });
  assert.equal(Object.isFrozen(graph.nodes[0].input), true);
  assert.equal(Object.isFrozen(graph.nodes[0].input.nested), true);
});

test("schedules independent nodes concurrently and exposes only reviewed dependency outputs", async () => {
  let active = 0;
  let maxActive = 0;
  const promoted = [];
  const harness = makeOptions({
    async execute(context) {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      active -= 1;
      return { nodeId: context.nodeId, dependencies: context.dependencies };
    },
    async review({ nodeId }) {
      return { approved: true, findings: ["reviewed " + nodeId], reviewerId: "reviewer.second" };
    },
    promoter: {
      async promote({ nodeId, review }) {
        promoted.push({ nodeId, reviewerId: review.reviewerId });
      },
    },
  });
  const scheduler = new TaskGraphScheduler(harness.options);
  const result = await scheduler.run({
    id: "graph-parallel",
    nodes: [
      { id: "prepare-a", dependsOn: [], input: { source: "A" } },
      { id: "prepare-b", dependsOn: [], input: { source: "B" } },
      { id: "integrate", dependsOn: ["prepare-a", "prepare-b"], input: { merge: true }, promote: true },
    ],
  });

  assert.equal(result.status, "completed");
  assert.ok(maxActive <= 2);
  assert.equal(maxActive, 2);
  const integrate = result.nodes.find((node) => node.nodeId === "integrate");
  assert.equal(integrate.status, "completed");
  assert.deepEqual(integrate.output.dependencies, {
    "prepare-a": { nodeId: "prepare-a", dependencies: {} },
    "prepare-b": { nodeId: "prepare-b", dependencies: {} },
  });
  assert.deepEqual(promoted, [{ nodeId: "integrate", reviewerId: "reviewer.second" }]);
  assert.equal(harness.workspaceIds.length, 3);
  assert.deepEqual(new Set(harness.workspaceIds).size, 3);
  assert.equal(harness.disposed.length, 3);
});

test("rejected review blocks descendants while unrelated branches can complete", async () => {
  const executions = [];
  const harness = makeOptions({
    failFast: false,
    async execute({ nodeId }) {
      executions.push(nodeId);
      return { candidate: nodeId };
    },
    async review({ nodeId }) {
      return {
        approved: nodeId !== "unsafe",
        findings: nodeId === "unsafe" ? ["Missing independent validation."] : [],
        reviewerId: "reviewer.independent",
      };
    },
    promoter: { async promote() { throw new Error("must not be called for rejected output"); } },
  });
  const result = await new TaskGraphScheduler(harness.options).run({
    id: "graph-review",
    nodes: [
      { id: "unsafe", dependsOn: [], input: null, promote: true },
      { id: "safe", dependsOn: [], input: null },
      { id: "downstream", dependsOn: ["unsafe"], input: null },
    ],
  });

  assert.equal(result.status, "failed");
  assert.equal(result.nodes.find((node) => node.nodeId === "unsafe").status, "review-rejected");
  assert.equal(result.nodes.find((node) => node.nodeId === "downstream").status, "blocked");
  assert.equal(result.nodes.find((node) => node.nodeId === "safe").status, "completed");
  assert.deepEqual(executions.sort(), ["safe", "unsafe"]);
  assert.equal(harness.disposed.length, 2);
});

test("retries only with an explicit host policy and creates a fresh workspace per attempt", async () => {
  let calls = 0;
  const harness = makeOptions({
    maxAttempts: 2,
    async execute({ workspaceId }) {
      calls += 1;
      if (calls === 1) throw new Error("transient workspace-local failure");
      return { workspaceId, completed: true };
    },
    shouldRetry(error, node, attempt) {
      return node.id === "retryable" && attempt === 1 && error instanceof Error;
    },
  });
  const result = await new TaskGraphScheduler(harness.options).run({
    id: "graph-retry",
    nodes: [{ id: "retryable", dependsOn: [], input: null, maxAttempts: 2 }],
  });

  assert.equal(result.status, "completed");
  assert.equal(result.nodes[0].attempts, 2);
  assert.equal(calls, 2);
  assert.equal(harness.workspaceIds.length, 2);
  assert.notEqual(harness.workspaceIds[0], harness.workspaceIds[1]);
  assert.deepEqual(new Set(harness.disposed), new Set(harness.workspaceIds));
});

test("does not retry failed tasks when the host has not supplied a retry policy", async () => {
  let calls = 0;
  const harness = makeOptions({
    async execute() {
      calls += 1;
      throw new Error("uncertain task result");
    },
  });
  const result = await new TaskGraphScheduler(harness.options).run({
    id: "graph-no-retry",
    nodes: [{ id: "once", dependsOn: [], input: null, maxAttempts: 5 }],
  });
  assert.equal(result.status, "failed");
  assert.equal(result.nodes[0].attempts, 1);
  assert.equal(calls, 1);
});

test("marks promotion failures as needs-attention and never releases dependent work", async () => {
  const executed = [];
  const harness = makeOptions({
    async execute({ nodeId }) {
      executed.push(nodeId);
      return { change: nodeId };
    },
    promoter: {
      async promote() {
        throw new Error("integration boundary failed after request");
      },
    },
  });
  const result = await new TaskGraphScheduler(harness.options).run({
    id: "graph-promote-failure",
    nodes: [
      { id: "candidate", dependsOn: [], input: null, promote: true },
      { id: "consumer", dependsOn: ["candidate"], input: null },
    ],
  });
  assert.equal(result.status, "needs-attention");
  assert.equal(result.nodes.find((node) => node.nodeId === "candidate").status, "needs-attention");
  assert.equal(result.nodes.find((node) => node.nodeId === "consumer").status, "blocked");
  assert.deepEqual(executed, ["candidate"]);
});

test("fails closed when workspace cleanup fails", async () => {
  const harness = makeOptions({
    workspaceManager: {
      async create() {
        return { id: "workspace-leak", dispose() { throw new Error("cleanup"); } };
      },
    },
  });
  const result = await new TaskGraphScheduler(harness.options).run({
    id: "graph-cleanup",
    nodes: [{ id: "write", dependsOn: [], input: null }],
  });
  assert.equal(result.status, "needs-attention");
  assert.equal(result.nodes[0].failureCode, "WORKSPACE_CLEANUP_FAILED");
});

test("requires a host promoter for nodes that request promotion", async () => {
  const harness = makeOptions();
  const scheduler = new TaskGraphScheduler(harness.options);
  await assert.rejects(
    scheduler.run({
      id: "graph-no-promoter",
      nodes: [{ id: "publish", dependsOn: [], input: null, promote: true }],
    }),
    /host-owned promoter/,
  );
});

test("honors cancellation and cleans up its active workspace", async () => {
  const controller = new AbortController();
  const harness = makeOptions({
    async execute({ signal }) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      signal.throwIfAborted();
      return { shouldNotReach: true };
    },
  });
  const running = new TaskGraphScheduler(harness.options).run({
    id: "graph-cancel",
    nodes: [{ id: "slow", dependsOn: [], input: null }],
  }, { signal: controller.signal });
  setTimeout(() => controller.abort(), 5);
  const result = await running;
  assert.equal(result.status, "cancelled");
  assert.equal(result.nodes[0].status, "cancelled");
  assert.equal(harness.disposed.length, 1);
});


test("persists graph and node lifecycle metadata before releasing dependency outputs", async () => {
  const journal = new InMemoryTaskGraphJournal();
  const harness = makeOptions();
  const scheduler = new TaskGraphScheduler({ ...harness.options, journal });
  const result = await scheduler.run({
    id: "graph-journaled",
    nodes: [
      { id: "first", dependsOn: [], input: { privatePrompt: "never journal this" } },
      { id: "second", dependsOn: ["first"], input: { useResult: true } },
    ],
  });
  assert.equal(result.status, "completed");
  const events = journal.snapshot();
  assert.deepEqual(events.map((event) => event.type), [
    "graph.started",
    "node.started",
    "node.completed",
    "node.started",
    "node.completed",
    "graph.completed",
  ]);
  assert.equal(events.every((event) => !Object.hasOwn(event, "input")), true);
  assert.equal(events.every((event) => !Object.hasOwn(event, "output")), true);
  assert.equal(events.every((event) => !Object.hasOwn(event, "privatePrompt")), true);
});

test("fails closed without executing a node when the write-ahead journal is unavailable", async () => {
  let executions = 0;
  const journal = {
    async append() {
      throw new Error("durable storage unavailable");
    },
  };
  const harness = makeOptions({
    async execute() {
      executions += 1;
      return { shouldNeverRun: true };
    },
  });
  const scheduler = new TaskGraphScheduler({ ...harness.options, journal });
  await assert.rejects(
    scheduler.run({
      id: "graph-journal-unavailable",
      nodes: [{ id: "must-not-run", dependsOn: [], input: null }],
    }),
    /Task graph journal write failed/,
  );
  assert.equal(executions, 0);
  assert.equal(harness.workspaceIds.length, 0);
});
