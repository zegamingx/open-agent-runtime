import type { AgentRuntime } from "../../runtime/agent-runtime.ts";
import type { AgentRunResult } from "../../runtime/contracts.ts";

export interface MuseWorkflowDefinition {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly systemInstruction: string;
  readonly maximumInputCharacters?: number;
  readonly maximumOutputTokens?: number;
}

export interface MuseRuntimeConfiguration {
  readonly schemaVersion: 1;
  readonly defaultWorkflowId: string;
  readonly workflows: readonly MuseWorkflowDefinition[];
}

export interface MuseWorkflowInvocation {
  readonly workflowId?: string;
  readonly userId: string;
  readonly input: string;
  readonly signal?: AbortSignal;
}

export interface MuseWorkflowResult {
  readonly workflowId: string;
  readonly runtimeResult: AgentRunResult;
}

const WORKFLOW_ID = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/u;
const DEFAULT_MAX_INPUT_CHARACTERS = 32_768;
const DEFAULT_MAX_OUTPUT_TOKENS = 4_096;

function requireText(value: unknown, label: string, maximum: number): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maximum || value.includes("\u0000")) {
    throw new TypeError(label + " must be non-empty text within its size limit");
  }
  return value;
}

function requirePositiveInteger(value: number, label: string, maximum: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new RangeError(label + " must be a positive integer within its limit");
  }
  return value;
}

/** Validates a Muse-owned configuration without importing or depending on Muse packages. */
export function validateMuseRuntimeConfiguration(
  source: MuseRuntimeConfiguration,
): MuseRuntimeConfiguration {
  if (source === null || typeof source !== "object" || Array.isArray(source)) {
    throw new TypeError("Muse runtime configuration must be an object");
  }
  if (source.schemaVersion !== 1) throw new TypeError("Muse runtime configuration schema version is unsupported");
  if (!Array.isArray(source.workflows) || source.workflows.length < 1 || source.workflows.length > 64) {
    throw new RangeError("Muse configuration must contain between 1 and 64 workflows");
  }
  const ids = new Set<string>();
  const workflows = source.workflows.map((entry) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw new TypeError("Muse workflow definition must be an object");
    }
    const id = requireText(entry.id, "workflow id", 96);
    if (!WORKFLOW_ID.test(id) || ids.has(id)) throw new TypeError("Muse workflow IDs must be unique slugs");
    ids.add(id);
    const name = requireText(entry.name, "workflow name", 128);
    const description = requireText(entry.description, "workflow description", 1_024);
    const systemInstruction = requireText(entry.systemInstruction, "workflow system instruction", 16_384);
    const maximumInputCharacters = requirePositiveInteger(
      entry.maximumInputCharacters ?? DEFAULT_MAX_INPUT_CHARACTERS,
      "maximumInputCharacters",
      1_000_000,
    );
    const maximumOutputTokens = requirePositiveInteger(
      entry.maximumOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
      "maximumOutputTokens",
      32_000,
    );
    return Object.freeze({
      id,
      name,
      description,
      systemInstruction,
      maximumInputCharacters,
      maximumOutputTokens,
    });
  });
  const defaultWorkflowId = requireText(source.defaultWorkflowId, "defaultWorkflowId", 96);
  if (!ids.has(defaultWorkflowId)) throw new TypeError("Muse default workflow does not exist");
  return Object.freeze({
    schemaVersion: 1,
    defaultWorkflowId,
    workflows: Object.freeze(workflows),
  });
}

/**
 * Adapts validated Muse workflow profiles to AgentRuntime.
 * It never grants tool capabilities; all dispatch remains inside the host's existing policy boundary.
 */
export class MuseWorkflowAdapter {
  readonly #runtime: AgentRuntime;
  readonly #configuration: MuseRuntimeConfiguration;
  readonly #workflows: ReadonlyMap<string, MuseWorkflowDefinition>;

  constructor(runtime: AgentRuntime, configuration: MuseRuntimeConfiguration) {
    this.#runtime = runtime;
    this.#configuration = validateMuseRuntimeConfiguration(configuration);
    this.#workflows = new Map(this.#configuration.workflows.map((workflow) => [workflow.id, workflow]));
  }

  listWorkflows(): readonly MuseWorkflowDefinition[] {
    return this.#configuration.workflows;
  }

  async run(invocation: MuseWorkflowInvocation): Promise<MuseWorkflowResult> {
    const workflowId = invocation.workflowId ?? this.#configuration.defaultWorkflowId;
    const workflow = this.#workflows.get(workflowId);
    if (workflow === undefined) throw new TypeError("Requested Muse workflow is not configured");
    const userId = requireText(invocation.userId, "userId", 256);
    const input = requireText(invocation.input, "input", workflow.maximumInputCharacters ?? DEFAULT_MAX_INPUT_CHARACTERS);
    invocation.signal?.throwIfAborted();
    const runtimeResult = await this.#runtime.run({
      userId,
      input,
      systemInstruction: workflow.systemInstruction,
      maxOutputTokens: workflow.maximumOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
      ...(invocation.signal === undefined ? {} : { signal: invocation.signal }),
    });
    return Object.freeze({ workflowId, runtimeResult });
  }
}
