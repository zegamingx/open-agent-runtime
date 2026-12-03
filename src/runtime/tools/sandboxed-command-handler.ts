import type { JsonValue } from "../../core/security/policy.ts";
import type { ToolHandler, ToolHandlerContext } from "./tool-registry.ts";
import type {
  LinuxBubblewrapSandbox,
  LinuxSandboxResult,
} from "../../sandbox/linux/bubblewrap-sandbox.ts";

export interface SandboxWorkspaceResolver {
  /** Resolve an immutable host snapshot ID; never accept a filesystem path from model arguments. */
  resolveInputWorkspaceId(context: ToolHandlerContext): Promise<string> | string;
}

export interface SandboxedCommandHandlerOptions {
  readonly sandbox: Pick<LinuxBubblewrapSandbox, "run">;
  /** Fixed by the trusted host and checked by the sandbox executable allowlist. */
  readonly executable: string;
  readonly workspaceResolver: SandboxWorkspaceResolver;
}

export const SANDBOXED_COMMAND_INPUT_SCHEMA = Object.freeze({
  type: "object",
  properties: {
    arguments: {
      type: "array",
      maxItems: 128,
      items: {
        type: "string",
        maxLength: 8_192,
      },
    },
  },
  required: ["arguments"],
  additionalProperties: false,
} as const);

function isJsonRecord(
  value: JsonValue,
): value is { readonly [key: string]: JsonValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readArguments(parameters: JsonValue): readonly string[] {
  if (!isJsonRecord(parameters)) {
    throw new TypeError("Sandboxed command parameters must be an object");
  }
  const keys = Object.keys(parameters);
  if (keys.length !== 1 || keys[0] !== "arguments") {
    throw new TypeError("Sandboxed command parameters contain unexpected properties");
  }
  const rawArguments = parameters["arguments"];
  if (!Array.isArray(rawArguments) || rawArguments.length > 128) {
    throw new TypeError("Sandboxed command arguments must be a bounded string array");
  }
  const result: string[] = [];
  for (const value of rawArguments) {
    if (typeof value !== "string" || value.includes("\u0000") || value.length > 8_192) {
      throw new TypeError("Sandboxed command arguments must be bounded NUL-free strings");
    }
    result.push(value);
  }
  return Object.freeze(result);
}

function toToolResult(result: LinuxSandboxResult): JsonValue {
  return Object.freeze({
    status: result.status,
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    outputBytes: result.outputBytes,
    durationMs: result.durationMs,
    requestId: result.requestId,
  });
}

/**
 * Creates a ToolHandler adapter for one host-allowlisted executable.
 * The model controls only argv values; it never chooses an executable, path,
 * environment variable, workspace path, cgroup, or Bubblewrap option.
 */
export function createSandboxedCommandHandler(
  options: SandboxedCommandHandlerOptions,
): ToolHandler {
  if (typeof options.executable !== "string" || !options.executable.startsWith("/")) {
    throw new TypeError("A fixed absolute executable path is required");
  }

  return async (
    parameters: JsonValue,
    context: ToolHandlerContext,
  ): Promise<JsonValue> => {
    const args = readArguments(parameters);
    const inputWorkspaceId = await options.workspaceResolver.resolveInputWorkspaceId(context);
    const result = await options.sandbox.run({
      executable: options.executable,
      arguments: args,
      inputWorkspaceId,
      requestId: context.requestId,
      ...(context.signal === undefined ? {} : { signal: context.signal }),
    });
    return toToolResult(result);
  };
}
