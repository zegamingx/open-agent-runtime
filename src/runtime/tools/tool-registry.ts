import {
  Ajv,
  type Schema,
  type ValidateFunction,
} from "ajv";
import type { Capability, JsonValue } from "../../core/security/policy.ts";
import type { ProviderToolDefinition } from "../../providers/provider.ts";

export interface ToolHandlerContext {
  readonly requestId: string;
  readonly userId: string;
  readonly agentId: string;
  readonly signal?: AbortSignal;
}

/** In-process trusted application function. Never populate this from model output. */
export type ToolHandler = (
  parameters: JsonValue,
  context: ToolHandlerContext,
) => Promise<unknown> | unknown;

export interface ToolRegistration {
  readonly toolId: string;
  readonly action: string;
  readonly capability: Capability;
  readonly inputSchema: Schema;
  readonly description?: string;
  readonly handler: ToolHandler;
}

export interface RegisteredTool {
  readonly toolId: string;
  readonly action: string;
  readonly capability: Capability;
  readonly validate: ValidateFunction<unknown>;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly providerToolName: string;
  readonly description: string;
  readonly handler: ToolHandler;
}

const IDENTIFIER_PATTERN = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;

function freezeJsonTree<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freezeJsonTree(child);
    Object.freeze(value);
  }
  return value;
}

function validateIdentifier(value: string, label: string): void {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 128 ||
    !IDENTIFIER_PATTERN.test(value)
  ) {
    throw new TypeError(
      label + " must be a lowercase tool identifier (maximum 128 characters)",
    );
  }
}

/**
 * Host-owned registry. Schemas compile once at registration time.
 *
 * Validation is synchronous and non-mutating: coercion, default insertion,
 * additional-property removal, and format evaluation are disabled.
 */
export class ToolRegistry {
  readonly #tools = new Map<string, RegisteredTool>();
  readonly #validator: Ajv;

  constructor(registrations: readonly ToolRegistration[]) {
    this.#validator = new Ajv({
      strict: true,
      allErrors: false,
      coerceTypes: false,
      removeAdditional: false,
      useDefaults: false,
      validateFormats: false,
      ownProperties: true,
    });

    for (const registration of registrations) {
      validateIdentifier(registration.toolId, "toolId");
      validateIdentifier(registration.action, "action");
      if (typeof registration.handler !== "function") {
        throw new TypeError("Tool handler must be a trusted host function");
      }

      const key = JSON.stringify([registration.toolId, registration.action]);
      if (this.#tools.has(key)) {
        throw new TypeError(
          "Duplicate tool registration for " +
            registration.toolId +
            "." +
            registration.action,
        );
      }

      const description = registration.description ?? (registration.toolId + " " + registration.action);
      if (typeof description !== "string" || description.trim().length === 0 || description.length > 1_024) {
        throw new TypeError("Tool description must be a non-empty string of at most 1024 characters");
      }

      // Tool definitions are trusted host configuration, never model data.
      const encodedSchema = JSON.stringify(registration.inputSchema);
      if (encodedSchema === undefined) {
        throw new TypeError("Tool inputSchema must be a JSON Schema object");
      }
      const schemaSnapshot = JSON.parse(encodedSchema) as Schema;
      if (
        typeof schemaSnapshot !== "object" ||
        schemaSnapshot === null ||
        (schemaSnapshot as { readonly type?: unknown }).type !== "object"
      ) {
        throw new TypeError("Tool inputSchema root must declare type: object");
      }
      if ((schemaSnapshot as { readonly $async?: unknown }).$async === true) {
        throw new TypeError(
          "Asynchronous JSON Schemas are not supported by the synchronous executor",
        );
      }

      const validate = this.#validator.compile(schemaSnapshot);
      freezeJsonTree(schemaSnapshot);
      this.#tools.set(
        key,
        Object.freeze({
          toolId: registration.toolId,
          action: registration.action,
          capability: registration.capability,
          validate,
          inputSchema: schemaSnapshot as unknown as Readonly<Record<string, unknown>>,
          providerToolName: "oar_tool_" + String(this.#tools.size + 1),
          description,
          handler: registration.handler,
        }),
      );
    }
  }

  get(toolId: string, action: string): RegisteredTool | undefined {
    return this.#tools.get(JSON.stringify([toolId, action]));
  }

  /** Returns immutable host-registered schemas without exposing handlers or policy. */
  providerTools(): readonly ProviderToolDefinition[] {
    return Object.freeze([...this.#tools.values()].map((tool) => Object.freeze({
      name: tool.providerToolName,
      toolId: tool.toolId,
      action: tool.action,
      description: tool.description,
      parameters: tool.inputSchema,
    })));
  }
}
