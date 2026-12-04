import type { Schema } from "ajv";
import type { Capability, JsonValue } from "../../core/security/policy.ts";
import type { ToolHandlerContext, ToolRegistration } from "../../runtime/tools/tool-registry.ts";

export interface McpToolBinding {
  readonly toolId: string;
  readonly action: string;
  readonly capability: Capability;
  /** Host-owned schema; the server's schema never grants OAR execution authority. */
  readonly inputSchema: Schema;
  readonly remoteName: string;
  readonly description?: string;
}

export interface McpGatewayOptions {
  readonly endpoint: string;
  readonly clientName: string;
  readonly clientVersion: string;
  readonly allowedTools: readonly McpToolBinding[];
  readonly maxDiscoveredTools?: number;
  readonly maxDiscoveryPages?: number;
}

export interface McpServerSnapshot {
  readonly serverVersion: Readonly<Record<string, unknown>> | undefined;
  readonly serverCapabilities: Readonly<Record<string, unknown>> | undefined;
  readonly instructions: string | undefined;
  readonly protocolEra: "legacy" | "modern";
  readonly advertisedToolNames: readonly string[];
}

interface McpToolDescription {
  readonly name: string;
}

interface McpListToolsResult {
  readonly tools: readonly McpToolDescription[];
  readonly nextCursor?: string;
}

interface McpClientPort {
  connect(transport: unknown): Promise<void>;
  close(): Promise<void>;
  listTools(params?: { readonly cursor?: string }): Promise<unknown>;
  callTool(
    params: { readonly name: string; readonly arguments: Record<string, unknown> },
    resultSchema?: unknown,
    options?: { readonly signal?: AbortSignal },
  ): Promise<unknown>;
  getServerVersion(): unknown;
  getServerCapabilities(): unknown;
  getInstructions(): string | undefined;
  getDiscoverResult(): unknown;
}

export interface McpClientFactory {
  create(
    endpoint: URL,
    identity: { readonly name: string; readonly version: string },
  ): {
    readonly client: McpClientPort;
    readonly transport: unknown;
  } | Promise<{
    readonly client: McpClientPort;
    readonly transport: unknown;
  }>;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function snapshotRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  const record = asRecord(value);
  if (record === undefined) return undefined;
  try {
    return Object.freeze(JSON.parse(JSON.stringify(record)) as Record<string, unknown>);
  } catch {
    return undefined;
  }
}

function normalizeEndpoint(value: string): URL {
  let endpoint: URL;
  try {
    endpoint = new URL(value);
  } catch (error) {
    throw new TypeError("MCP endpoint must be an absolute URL", { cause: error });
  }
  const loopback = endpoint.hostname === "localhost" ||
    endpoint.hostname === "127.0.0.1" ||
    endpoint.hostname === "[::1]";
  if (endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && loopback)) {
    throw new TypeError("MCP endpoint must use HTTPS; HTTP is allowed only for loopback development endpoints");
  }
  if (endpoint.username.length > 0 || endpoint.password.length > 0) {
    throw new TypeError("MCP endpoint must not contain embedded credentials");
  }
  if (endpoint.search.length > 0 || endpoint.hash.length > 0) {
    throw new TypeError("MCP endpoint must not contain query strings or fragments");
  }
  return endpoint;
}

function createSdkClientFactory(): McpClientFactory {
  return {
    async create(endpoint, identity) {
      // MCP remains an optional integration: importing the OAR core does not load this SDK.
      const { Client, StreamableHTTPClientTransport } = await import("@modelcontextprotocol/client");
      const client = new Client(
        { name: identity.name, version: identity.version },
        { versionNegotiation: { mode: "auto" } },
      );
      const transport = new StreamableHTTPClientTransport(endpoint);
      return { client: client as unknown as McpClientPort, transport };
    },
  };
}

function parseToolList(value: unknown): McpListToolsResult {
  const result = asRecord(value);
  if (result === undefined || !Array.isArray(result["tools"])) {
    throw new Error("MCP server returned an invalid tools/list response");
  }
  const tools: McpToolDescription[] = [];
  for (const entry of result["tools"]) {
    const tool = asRecord(entry);
    if (tool === undefined || typeof tool["name"] !== "string" || tool["name"].trim().length === 0) {
      throw new Error("MCP server advertised a tool without a valid name");
    }
    tools.push(Object.freeze({ name: tool["name"] }));
  }
  const nextCursor = typeof result["nextCursor"] === "string" && result["nextCursor"].length > 0
    ? result["nextCursor"]
    : undefined;
  return Object.freeze({
    tools: Object.freeze(tools),
    ...(nextCursor === undefined ? {} : { nextCursor }),
  });
}

function normalizeToolResult(value: unknown): JsonValue {
  const result = asRecord(value);
  if (result === undefined) throw new Error("MCP tools/call returned a non-object result");
  const encoded = JSON.stringify(result);
  if (encoded === undefined) throw new Error("MCP tools/call returned a non-serializable result");
  return JSON.parse(encoded) as JsonValue;
}

/**
 * Connects to one host-configured MCP endpoint. Only host-listed tools become
 * local ToolRegistration entries; every call still passes through ToolExecutor.
 */
export class McpToolGateway {
  readonly #endpoint: URL;
  readonly #clientName: string;
  readonly #clientVersion: string;
  readonly #allowedTools: readonly McpToolBinding[];
  readonly #maxDiscoveredTools: number;
  readonly #maxDiscoveryPages: number;
  readonly #factory: McpClientFactory;
  #client: McpClientPort | undefined;
  #snapshot: McpServerSnapshot | undefined;

  constructor(options: McpGatewayOptions, factory: McpClientFactory = createSdkClientFactory()) {
    this.#endpoint = normalizeEndpoint(options.endpoint);
    if (options.clientName.trim().length === 0 || options.clientVersion.trim().length === 0) {
      throw new TypeError("MCP client name and version must be non-empty");
    }
    if (options.allowedTools.length === 0) {
      throw new TypeError("At least one host-approved MCP tool binding is required");
    }

    const seenNames = new Set<string>();
    const seenIdentities = new Set<string>();
    this.#allowedTools = Object.freeze(options.allowedTools.map((binding) => {
      if (binding.remoteName.trim().length === 0 || binding.remoteName.length > 128) {
        throw new TypeError("MCP remote tool names must contain 1 to 128 characters");
      }
      const identity = JSON.stringify([binding.toolId, binding.action]);
      if (seenNames.has(binding.remoteName) || seenIdentities.has(identity)) {
        throw new TypeError("MCP host tool bindings must have unique remote names and OAR identities");
      }
      seenNames.add(binding.remoteName);
      seenIdentities.add(identity);
      return Object.freeze({ ...binding });
    }));
    this.#clientName = options.clientName;
    this.#clientVersion = options.clientVersion;
    this.#maxDiscoveredTools = options.maxDiscoveredTools ?? 128;
    this.#maxDiscoveryPages = options.maxDiscoveryPages ?? 16;
    if (!Number.isSafeInteger(this.#maxDiscoveredTools) || this.#maxDiscoveredTools < 1) {
      throw new RangeError("maxDiscoveredTools must be a positive safe integer");
    }
    if (!Number.isSafeInteger(this.#maxDiscoveryPages) || this.#maxDiscoveryPages < 1) {
      throw new RangeError("maxDiscoveryPages must be a positive safe integer");
    }
    this.#factory = factory;
  }

  get server(): McpServerSnapshot {
    if (this.#snapshot === undefined) throw new Error("MCP gateway is not connected");
    return this.#snapshot;
  }

  async connect(): Promise<McpServerSnapshot> {
    if (this.#client !== undefined) throw new Error("MCP gateway is already connected");
    const created = await this.#factory.create(this.#endpoint, {
      name: this.#clientName,
      version: this.#clientVersion,
    });
    this.#client = created.client;
    try {
      await this.#client.connect(created.transport);
      const advertisedToolNames = await this.#discoverToolNames(this.#client);
      const advertised = new Set(advertisedToolNames);
      const missing = this.#allowedTools
        .map((binding) => binding.remoteName)
        .filter((name) => !advertised.has(name));
      if (missing.length > 0) {
        throw new Error("MCP server does not advertise host-required tools: " + missing.join(", "));
      }
      const discover = this.#client.getDiscoverResult();
      const snapshot: McpServerSnapshot = Object.freeze({
        serverVersion: snapshotRecord(this.#client.getServerVersion()),
        serverCapabilities: snapshotRecord(this.#client.getServerCapabilities()),
        instructions: this.#client.getInstructions(),
        protocolEra: discover === undefined ? "legacy" : "modern",
        advertisedToolNames: Object.freeze(advertisedToolNames),
      });
      this.#snapshot = snapshot;
      return snapshot;
    } catch (error) {
      await this.close().catch(() => undefined);
      throw error;
    }
  }

  async #discoverToolNames(client: McpClientPort): Promise<string[]> {
    const names: string[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < this.#maxDiscoveryPages; page += 1) {
      const raw = await client.listTools(cursor === undefined ? undefined : { cursor });
      const parsed = parseToolList(raw);
      for (const tool of parsed.tools) {
        if (seen.has(tool.name)) throw new Error("MCP server returned duplicate tool names");
        seen.add(tool.name);
        names.push(tool.name);
        if (names.length > this.#maxDiscoveredTools) {
          throw new Error("MCP server exceeded the configured tool discovery limit");
        }
      }
      if (parsed.nextCursor === undefined) return names;
      cursor = parsed.nextCursor;
    }
    throw new Error("MCP tool discovery exceeded the configured page limit");
  }

  registrations(): readonly ToolRegistration[] {
    if (this.#client === undefined || this.#snapshot === undefined) {
      throw new Error("MCP gateway must be connected before registrations are requested");
    }
    return Object.freeze(this.#allowedTools.map((binding): ToolRegistration => ({
      toolId: binding.toolId,
      action: binding.action,
      capability: binding.capability,
      inputSchema: binding.inputSchema,
      ...(binding.description === undefined ? {} : { description: binding.description }),
      handler: async (parameters, context: ToolHandlerContext): Promise<JsonValue> => {
        const client = this.#client;
        if (client === undefined) throw new Error("MCP connection is closed");
        if (parameters === null || Array.isArray(parameters) || typeof parameters !== "object") {
          throw new TypeError("MCP tool arguments must be a JSON object");
        }
        const response = await client.callTool(
          { name: binding.remoteName, arguments: parameters as Record<string, unknown> },
          undefined,
          context.signal === undefined ? undefined : { signal: context.signal },
        );
        return normalizeToolResult(response);
      },
    })));
  }

  async close(): Promise<void> {
    const client = this.#client;
    this.#client = undefined;
    this.#snapshot = undefined;
    if (client !== undefined) await client.close();
  }
}
