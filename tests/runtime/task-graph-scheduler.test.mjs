import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { validateTaskGraph } from "../../src/core/orchestrator/task-graph.ts";
import { TaskGraphScheduler } from "../../src/core/orchestrator/task-graph-scheduler.ts";
import {
  InMemoryTaskGraphJournal,
  SqliteTaskGraphJournal,
} from "../../src/core/orchestrator/task-graph-journal.ts";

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
        async create({ workspaceId }) {
          const id = workspaceId;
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
      async create({ workspaceId }) {
        return { id: workspaceId, dispose() { throw new Error("cleanup"); } };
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


test("resumes a durable DAG from encrypted completed outputs without replaying an interrupted node", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "oar-task-graph-scheduler-resume-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "recovery.sqlite");
  const journalKey = Buffer.alloc(32, 0x19);
  const recoveryEncryptionKey = Buffer.alloc(32, 0x29);
  const graph = {
    id: "scheduler-recovery",
    nodes: [
      { id: "prepare", dependsOn: [], input: { secret: "never-journal-input" } },
      { id: "interrupted", dependsOn: ["prepare"], input: { step: "uncertain" } },
      { id: "downstream", dependsOn: ["interrupted"], input: null },
      { id: "independent", dependsOn: ["prepare"], input: { safe: true } },
    ],
  };
  const originalStore = new SqliteTaskGraphJournal({
    databasePath,
    journalKey,
    recoveryEncryptionKey,
  });
  const originalLease = await originalStore.startGraph(
    validateTaskGraph(graph),
    "scheduler-before-restart",
    1_000,
  );
  const preparedOutput = { artifact: "restored-from-encrypted-checkpoint" };
  await originalStore.appendWithLease(originalLease, {
    graphId: graph.id,
    type: "node.started",
    nodeId: "prepare",
    attempt: 1,
    workspaceId: "workspace-" + "1".repeat(36),
    occurredAtMs: 2,
  });
  await originalStore.completeNodeWithLease(originalLease, {
    graphId: graph.id,
    type: "node.completed",
    nodeId: "prepare",
    attempt: 1,
    outputBytes: Buffer.byteLength(JSON.stringify(preparedOutput), "utf8"),
    occurredAtMs: 3,
  }, preparedOutput);
  const interruptedWorkspace = "workspace-" + "2".repeat(36);
  await originalStore.appendWithLease(originalLease, {
    graphId: graph.id,
    type: "node.started",
    nodeId: "interrupted",
    attempt: 1,
    workspaceId: interruptedWorkspace,
    occurredAtMs: 4,
  });
  originalStore.close();

  await new Promise((resolve) => setTimeout(resolve, 1_100));
  const recoveryStore = new SqliteTaskGraphJournal({
    databasePath,
    journalKey,
    recoveryEncryptionKey,
  });
  const executed = [];
  const orphaned = [];
  const harnessWorkspaceIds = [];
  const harnessDisposed = [];
  const harness = makeOptions({
    failFast: false,
    recoveryStore,
    journal: recoveryStore,
    workspaceManager: {
      async create({ workspaceId }) {
        harnessWorkspaceIds.push(workspaceId);
        return {
          id: workspaceId,
          dispose() { harnessDisposed.push(workspaceId); },
        };
      },
      async disposeOrphaned(input) {
        orphaned.push(input);
      },
    },
    async execute({ nodeId, dependencies }) {
      executed.push(nodeId);
      return {
        nodeId,
        inherited: dependencies.prepare,
      };
    },
  });
  const result = await new TaskGraphScheduler(harness.options).resume(graph.id);

  assert.equal(result.status, "needs-attention");
  assert.deepEqual(executed, ["independent"]);
  assert.deepEqual(orphaned, [{
    graphId: graph.id,
    nodeId: "interrupted",
    attempt: 1,
    workspaceId: interruptedWorkspace,
  }]);
  assert.equal(result.nodes.find((node) => node.nodeId === "prepare").status, "completed");
  assert.deepEqual(result.nodes.find((node) => node.nodeId === "prepare").output, preparedOutput);
  assert.equal(result.nodes.find((node) => node.nodeId === "interrupted").status, "needs-attention");
  assert.equal(result.nodes.find((node) => node.nodeId === "downstream").status, "blocked");
  assert.equal(result.nodes.find((node) => node.nodeId === "independent").status, "completed");
  assert.deepEqual(
    result.nodes.find((node) => node.nodeId === "independent").output.inherited,
    preparedOutput,
  );
  assert.equal(harnessWorkspaceIds.length, 1);
  assert.equal(harnessDisposed.length, 1);
  recoveryStore.verifyIntegrity();
  recoveryStore.close();
});

test("requires durable recovery storage before a graph can be resumed", async () => {
  const harness = makeOptions();
  await assert.rejects(
    new TaskGraphScheduler(harness.options).resume("missing-graph"),
    /requires a durable recoveryStore/,
  );
});


test("cleans a failed node's prior workspace while preserving failure and continuing independent branches", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "oar-task-graph-failed-workspace-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "recovery.sqlite");
  const journalKey = Buffer.alloc(32, 0x71);
  const recoveryEncryptionKey = Buffer.alloc(32, 0x72);
  const graph = {
    id: "scheduler-failed-workspace",
    nodes: [
      { id: "failed", dependsOn: [], input: null },
      { id: "blocked", dependsOn: ["failed"], input: null },
      { id: "independent", dependsOn: [], input: null },
    ],
  };
  const graphSource = validateTaskGraph(graph);
  const oldStore = new SqliteTaskGraphJournal({ databasePath, journalKey, recoveryEncryptionKey });
  const oldLease = await oldStore.startGraph(graphSource, "old-failed-process", 1_000);
  const orphanWorkspaceId = "workspace-failed-process";
  await oldStore.appendWithLease(oldLease, {
    graphId: graph.id,
    type: "node.started",
    nodeId: "failed",
    attempt: 1,
    workspaceId: orphanWorkspaceId,
    occurredAtMs: 2,
  });
  await oldStore.appendWithLease(oldLease, {
    graphId: graph.id,
    type: "node.failed",
    nodeId: "failed",
    attempt: 1,
    workspaceId: orphanWorkspaceId,
    outputBytes: 4,
    failureCode: "EXECUTOR_FAILED",
    occurredAtMs: 3,
  });
  await oldStore.appendWithLease(oldLease, {
    graphId: graph.id,
    type: "graph.failed",
    failureCode: "TASK_GRAPH_FAILED",
    occurredAtMs: 4,
  });
  oldStore.close();

  await new Promise((resolve) => setTimeout(resolve, 1_100));
  const recoveryStore = new SqliteTaskGraphJournal({ databasePath, journalKey, recoveryEncryptionKey });
  const disposedOrphans = [];
  const executed = [];
  const harness = makeOptions({
    failFast: false,
    journal: recoveryStore,
    recoveryStore,
    workspaceManager: {
      async create({ workspaceId }) {
        return { id: workspaceId, dispose() {} };
      },
      async disposeOrphaned(input) {
        disposedOrphans.push(input);
      },
    },
    async execute({ nodeId }) {
      executed.push(nodeId);
      return { nodeId, completed: true };
    },
  });
  const result = await new TaskGraphScheduler(harness.options).resume(graph.id);

  assert.equal(result.status, "failed");
  assert.deepEqual(executed, ["independent"]);
  assert.deepEqual(disposedOrphans, [{
    graphId: graph.id,
    nodeId: "failed",
    attempt: 1,
    workspaceId: orphanWorkspaceId,
  }]);
  assert.equal(result.nodes.find((node) => node.nodeId === "failed").status, "failed");
  assert.equal(result.nodes.find((node) => node.nodeId === "blocked").status, "blocked");
  assert.equal(result.nodes.find((node) => node.nodeId === "independent").status, "completed");
  recoveryStore.verifyIntegrity();
  recoveryStore.close();
});


test("bounds durable recovery output budgets to the encrypted checkpoint capacities", () => {
  const harness = makeOptions({ recoveryStore: {} });
  assert.throws(
    () => new TaskGraphScheduler({
      ...harness.options,
      maxNodeOutputBytes: 16 * 1024 * 1024 + 1,
    }),
    /16 MiB/,
  );
  assert.throws(
    () => new TaskGraphScheduler({
      ...harness.options,
      maxTotalOutputBytes: 128 * 1024 * 1024 + 1,
    }),
    /128 MiB/,
  );
});


test("renews an active recovery lease so a second process cannot steal a long-running graph", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "oar-task-graph-lease-heartbeat-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "recovery.sqlite");
  const journalKey = Buffer.alloc(32, 0x81);
  const recoveryEncryptionKey = Buffer.alloc(32, 0x82);
  const activeStore = new SqliteTaskGraphJournal({ databasePath, journalKey, recoveryEncryptionKey });
  const secondStore = new SqliteTaskGraphJournal({ databasePath, journalKey, recoveryEncryptionKey });
  t.after(() => {
    try { activeStore.close(); } catch { /* already closed */ }
    try { secondStore.close(); } catch { /* already closed */ }
  });
  let executionStarted = false;
  const harness = makeOptions({
    journal: activeStore,
    recoveryStore: activeStore,
    recoveryLeaseMs: 1_000,
    async execute() {
      executionStarted = true;
      await new Promise((resolve) => setTimeout(resolve, 1_400));
      return { completed: true };
    },
  });
  const running = new TaskGraphScheduler(harness.options).run({
    id: "graph-heartbeat",
    nodes: [{ id: "long-running", dependsOn: [], input: null }],
  });

  for (let attempt = 0; attempt < 50 && !executionStarted; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(executionStarted, true);
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  await assert.rejects(
    secondStore.claimRecovery("graph-heartbeat", "competing-process", 5_000),
    /still leased by another active scheduler/,
  );
  const result = await running;
  assert.equal(result.status, "completed");
  activeStore.verifyIntegrity();
});
