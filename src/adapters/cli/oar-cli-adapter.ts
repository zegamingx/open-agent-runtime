import type { AgentRuntime } from "../../runtime/agent-runtime.ts";
import type { AgentRunResult } from "../../runtime/contracts.ts";

export interface OarCliRunOptions {
  readonly userId: string;
  readonly input: string;
  readonly systemInstruction?: string;
  readonly maxOutputTokens?: number;
}

export const OAR_CLI_HELP = [
  "OAR portable runtime adapter",
  "",
  "Usage:",
  "  oar run --user <id> --input <text> [--system-instruction <text>] [--max-output-tokens <count>]",
  "",
  "The adapter calls the injected AgentRuntime. It does not execute shell commands or load plugins.",
].join("\n");

function requireText(value: unknown, label: string, maximum: number): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maximum || value.includes("\u0000")) {
    throw new TypeError(label + " must be non-empty text within its size limit");
  }
  return value;
}

function parseTokenCount(value: string): number {
  if (!/^[1-9][0-9]{0,4}$/u.test(value)) throw new RangeError("max-output-tokens must be between 1 and 32000");
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed > 32_000) {
    throw new RangeError("max-output-tokens must be between 1 and 32000");
  }
  return parsed;
}

/** Strictly parses a single OAR run command. No shell, eval, or command chaining is supported. */
export function parseOarCliRunOptions(argumentsSource: readonly string[]): OarCliRunOptions {
  if (!Array.isArray(argumentsSource) || argumentsSource.length < 5 || argumentsSource[0] !== "run") {
    throw new TypeError("Expected: oar run --user <id> --input <text>");
  }
  const values = new Map<string, string>();
  const allowed = new Set(["--user", "--input", "--system-instruction", "--max-output-tokens"]);
  for (let index = 1; index < argumentsSource.length; index += 2) {
    const option = argumentsSource[index];
    const value = argumentsSource[index + 1];
    if (option === undefined || value === undefined || !allowed.has(option)) {
      throw new TypeError("CLI arguments contain an unknown option or missing value");
    }
    if (values.has(option)) throw new TypeError("CLI options must not be repeated");
    values.set(option, value);
  }
  const userId = requireText(values.get("--user"), "--user", 256);
  const input = requireText(values.get("--input"), "--input", 32_768);
  const systemInstruction = values.get("--system-instruction");
  const maximumOutput = values.get("--max-output-tokens");
  return Object.freeze({
    userId,
    input,
    ...(systemInstruction === undefined ? {} : {
      systemInstruction: requireText(systemInstruction, "--system-instruction", 16_384),
    }),
    ...(maximumOutput === undefined ? {} : { maxOutputTokens: parseTokenCount(maximumOutput) }),
  });
}

/** Thin command adapter. Process I/O and argument acquisition are owned by the host application. */
export class OarCliAdapter {
  readonly #runtime: AgentRuntime;

  constructor(runtime: AgentRuntime) {
    this.#runtime = runtime;
  }

  async execute(argumentsSource: readonly string[], signal?: AbortSignal): Promise<AgentRunResult> {
    const options = parseOarCliRunOptions(argumentsSource);
    signal?.throwIfAborted();
    return this.#runtime.run({
      ...options,
      ...(signal === undefined ? {} : { signal }),
    });
  }

  help(): string {
    return OAR_CLI_HELP;
  }
}
