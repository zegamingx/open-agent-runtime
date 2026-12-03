import { createJsonSnapshot } from "../security/policy.ts";
import type { JsonValue } from "../security/policy.ts";

export interface TaskGraphNode {
  readonly id: string;
  readonly dependsOn: readonly string[];
  readonly input: JsonValue;
  /** Candidate changes are promoted only after the independent reviewer approves them. */
  readonly promote?: boolean;
  /** Optional per-node retry ceiling; retries are disabled unless the host opts in. */
  readonly maxAttempts?: number;
}

export interface TaskGraph {
  readonly id: string;
  readonly nodes: readonly TaskGraphNode[];
}

export type TaskNodeStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "review-rejected"
  | "needs-attention"
  | "blocked"
  | "cancelled";

export interface ValidatedTaskGraph {
  readonly id: string;
  readonly nodes: readonly TaskGraphNode[];
  readonly topologicalOrder: readonly string[];
}

const TASK_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u;

function validateId(value: string, label: string): void {
  if (typeof value !== "string" || !TASK_ID_PATTERN.test(value)) {
    throw new TypeError(label + " must be 1–128 ASCII letters, digits, dots, underscores, or hyphens");
  }
}

/** Validates the complete graph, including dependency references and cycles, before execution starts. */
export function validateTaskGraph(
  graph: TaskGraph,
  maxNodes: number = 128,
  maxInputBytes: number = 256 * 1024,
): ValidatedTaskGraph {
  validateId(graph.id, "graph.id");
  if (!Array.isArray(graph.nodes) || graph.nodes.length === 0) {
    throw new TypeError("Task graph must contain at least one node");
  }
  if (!Number.isSafeInteger(maxNodes) || maxNodes < 1 || graph.nodes.length > maxNodes) {
    throw new RangeError("Task graph exceeds the configured node limit");
  }
  if (!Number.isSafeInteger(maxInputBytes) || maxInputBytes < 1) {
    throw new RangeError("maxInputBytes must be a positive safe integer");
  }

  const nodeById = new Map<string, TaskGraphNode>();
  const nodes: TaskGraphNode[] = [];
  for (const source of graph.nodes) {
    validateId(source.id, "node.id");
    if (nodeById.has(source.id)) throw new TypeError("Task graph contains duplicate node IDs");
    if (!Array.isArray(source.dependsOn)) throw new TypeError("Task node dependsOn must be an array");
    const dependencies = [...source.dependsOn];
    const uniqueDependencies = new Set<string>();
    for (const dependency of dependencies) {
      validateId(dependency, "dependency ID");
      if (dependency === source.id) throw new TypeError("Task node cannot depend on itself");
      if (uniqueDependencies.has(dependency)) throw new TypeError("Task node contains duplicate dependencies");
      uniqueDependencies.add(dependency);
    }
    if (source.maxAttempts !== undefined && (
      !Number.isSafeInteger(source.maxAttempts) || source.maxAttempts < 1 || source.maxAttempts > 5
    )) {
      throw new RangeError("Task node maxAttempts must be between 1 and 5");
    }
    const node: TaskGraphNode = Object.freeze({
      id: source.id,
      dependsOn: Object.freeze(dependencies),
      input: createJsonSnapshot(source.input, maxInputBytes).value,
      ...(source.promote === undefined ? {} : { promote: source.promote }),
      ...(source.maxAttempts === undefined ? {} : { maxAttempts: source.maxAttempts }),
    });
    nodeById.set(node.id, node);
    nodes.push(node);
  }

  for (const node of nodes) {
    for (const dependency of node.dependsOn) {
      if (!nodeById.has(dependency)) {
        throw new TypeError("Task node '" + node.id + "' references unknown dependency '" + dependency + "'");
      }
    }
  }

  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const node of nodes) {
    indegree.set(node.id, node.dependsOn.length);
    dependents.set(node.id, []);
  }
  for (const node of nodes) {
    for (const dependency of node.dependsOn) dependents.get(dependency)?.push(node.id);
  }

  const ready = nodes.filter((node) => node.dependsOn.length === 0).map((node) => node.id);
  const topologicalOrder: string[] = [];
  while (ready.length > 0) {
    const id = ready.shift();
    if (id === undefined) break;
    topologicalOrder.push(id);
    for (const dependent of dependents.get(id) ?? []) {
      const remaining = (indegree.get(dependent) ?? 0) - 1;
      indegree.set(dependent, remaining);
      if (remaining === 0) ready.push(dependent);
    }
  }
  if (topologicalOrder.length !== nodes.length) {
    throw new TypeError("Task graph contains a dependency cycle");
  }

  return Object.freeze({
    id: graph.id,
    nodes: Object.freeze(nodes),
    topologicalOrder: Object.freeze(topologicalOrder),
  });
}
