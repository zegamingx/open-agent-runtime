import test from "node:test";
import assert from "node:assert/strict";
import { McpToolGateway } from "../../src/adapters/mcp/mcp-tool-gateway.ts";
import { ApprovalLedger, PolicyEngine } from "../../src/core/security/policy.ts";
import { ToolRegistry } from "../../src/runtime/tools/tool-registry.ts";
import { InMemoryToolAuditLog, ToolExecutor } from "../../src/runtime/tools/tool-executor.ts";

const inputSchema = {
  type: "object",
  properties: { query: { type: "string", minLength: 1 } },
  required: ["query"],
  additionalProperties: false,
};

function createHarness(options = {}) {
  const calls = [];
  let connected = false;
  let closed = false;
  const pages = options.pages ?? [{ tools: [{ name: "search" }, { name: "admin.delete_everything" }] }];
  const client = {
    async connect(transport) {
      connected = true;
      calls.push({ type: "connect", transport });
    },
    async close() {
      closed = true;
      calls.push({ type: "close" });
    },
    async listTools(params) {
      calls.push({ type: "listTools", params });
      const page = pages[params?.cursor === undefined ? 0 : Number(params.cursor)] ??
        { tools: [] };
      return page;
    },
    async callTool(params, schema, callOptions) {
      calls.push({ type: "callTool", params, schema, callOptions });
      return options.callResult ?? {
        content: [{ type: "text", text: "Found two results." }],
        isError: false,
      };
    },
    getServerVersion() { return { name: "trusted-server", version: "2.1.0" }; },
    getServerCapabilities() { return { tools: { listChanged: true } }; },
    getInstructions() { return "Use search for read-only discovery."; },
    getDiscoverResult() { return options.legacy ? undefined : { protocolVersion: "2026-07-28" }; },
  };
  const factory = {
    create(endpoint, identity) {
      calls.push({ type: "create", endpoint: endpoint.toString(), identity });
      return { client, transport: { kind: "test-transport" } };
    },
  };
  const gateway = new McpToolGateway({
    endpoint: "https://mcp.example.test/v1",
    clientName: "oar-test",
    clientVersion: "0.1.0",
    allowedTools: [{
      toolId: "web.search",
      action: "query",
      capability: "read",
      inputSchema,
      remoteName: "search",
      description: "Search the configured source.",
    }],
  }, factory);
  return {
    gateway,
    calls,
    isConnected: () => connected,
    isClosed: () => closed,
  };
}

test("connects with negotiated MCP metadata and bounded paginated tool discovery", async () => {
  const harness = createHarness({
    pages: [
      { tools: [{ name: "search" }], nextCursor: "1" },
      { tools: [{ name: "admin.delete_everything" }, { name: "lookup" }] },
    ],
  });
  const snapshot = await harness.gateway.connect();
  assert.equal(snapshot.protocolEra, "modern");
  assert.deepEqual(snapshot.serverVersion, { name: "trusted-server", version: "2.1.0" });
  assert.deepEqual(snapshot.serverCapabilities, { tools: { listChanged: true } });
  assert.equal(snapshot.instructions, "Use search for read-only discovery.");
  assert.deepEqual(snapshot.advertisedToolNames, ["search", "admin.delete_everything", "lookup"]);
  assert.equal(harness.isConnected(), true);
  assert.equal(harness.calls.filter((call) => call.type === "listTools").length, 2);
});

test("exposes only host-approved tool registrations and calls only the configured remote name", async () => {
  const harness = createHarness();
  await harness.gateway.connect();
  const registrations = harness.gateway.registrations();
  assert.equal(registrations.length, 1);
  assert.equal(registrations[0].toolId, "web.search");
  assert.equal(registrations[0].action, "query");
  assert.equal(registrations[0].capability, "read");
  assert.equal(registrations[0].inputSchema, inputSchema);
  assert.equal(registrations.some((entry) => entry.toolId.includes("admin")), false);

  const context = { requestId: "req-1", userId: "user-1", agentId: "agent-1" };
  const result = await registrations[0].handler({ query: "MCP" }, context);
  assert.deepEqual(result, {
    content: [{ type: "text", text: "Found two results." }],
    isError: false,
  });
  const invocation = harness.calls.find((call) => call.type === "callTool");
  assert.deepEqual(invocation.params, {
    name: "search",
    arguments: { query: "MCP" },
  });
});

test("rejects registration access before connection and closes after required tools are missing", async () => {
  const unopened = createHarness();
  assert.throws(() => unopened.gateway.registrations(), /must be connected/);

  const missing = createHarness({ pages: [{ tools: [{ name: "different-tool" }] }] });
  await assert.rejects(missing.gateway.connect(), /does not advertise host-required tools/);
  assert.equal(missing.isClosed(), true);
});

test("supports negotiated legacy servers without changing the host allowlist", async () => {
  const harness = createHarness({ legacy: true });
  const snapshot = await harness.gateway.connect();
  assert.equal(snapshot.protocolEra, "legacy");
  assert.deepEqual(harness.gateway.registrations().map((tool) => tool.toolId), ["web.search"]);
});

test("rejects duplicate discovery names and discovery resource exhaustion", async () => {
  const duplicate = createHarness({ pages: [{ tools: [{ name: "search" }, { name: "search" }] }] });
  await assert.rejects(duplicate.gateway.connect(), /duplicate tool names/);
  assert.equal(duplicate.isClosed(), true);

  const paginated = createHarness({
    pages: [
      { tools: [{ name: "search" }], nextCursor: "1" },
      { tools: [{ name: "extra" }], nextCursor: "2" },
    ],
  });
  const bounded = new McpToolGateway({
    endpoint: "https://mcp.example.test/v1",
    clientName: "oar-test",
    clientVersion: "0.1.0",
    maxDiscoveryPages: 1,
    allowedTools: [{
      toolId: "web.search", action: "query", capability: "read", inputSchema, remoteName: "search",
    }],
  }, {
    create: () => ({
      client: {
        async connect() {},
        async close() {},
        async listTools(params) { return paginated.calls.find((call) => call.type === "listTools" && call.params === params)?.result ?? { tools: [{ name: "search" }], nextCursor: "1" }; },
        async callTool() { return {}; },
        getServerVersion() { return undefined; },
        getServerCapabilities() { return undefined; },
        getInstructions() { return undefined; },
        getDiscoverResult() { return undefined; },
      },
      transport: {},
    }),
  });
  await assert.rejects(bounded.connect(), /page limit/);
});

test("rejects unsafe MCP endpoints and invalid host mappings", () => {
  const base = {
    clientName: "oar",
    clientVersion: "0.1.0",
    allowedTools: [{
      toolId: "web.search", action: "query", capability: "read", inputSchema, remoteName: "search",
    }],
  };
  assert.throws(() => new McpToolGateway({ ...base, endpoint: "http://mcp.example.com/mcp" }), /HTTPS/);
  assert.throws(() => new McpToolGateway({ ...base, endpoint: "https://user:pass@mcp.example.com/mcp" }), /credentials/);
  assert.throws(() => new McpToolGateway({ ...base, endpoint: "https://mcp.example.com/mcp?tenant=x" }), /query strings/);
  assert.throws(() => new McpToolGateway({ ...base, endpoint: "https://mcp.example.com/mcp", allowedTools: [] }), /At least one/);
  assert.doesNotThrow(() => new McpToolGateway({ ...base, endpoint: "http://127.0.0.1:3000/mcp" }));
});

test("closes the client explicitly and prevents calls after the connection is closed", async () => {
  const harness = createHarness();
  await harness.gateway.connect();
  const [registration] = harness.gateway.registrations();
  await harness.gateway.close();
  assert.equal(harness.isClosed(), true);
  await assert.rejects(
    registration.handler({ query: "closed" }, { requestId: "r", userId: "u", agentId: "a" }),
    /connection is closed/,
  );
});


test("routes MCP calls through ToolExecutor policy and durable-boundary abstractions", async () => {
  const harness = createHarness();
  await harness.gateway.connect();
  const registry = new ToolRegistry(harness.gateway.registrations());
  const policy = new PolicyEngine([{
    toolId: "web.search",
    action: "query",
    capability: "read",
    risk: "routine",
  }], new ApprovalLedger());
  const executor = new ToolExecutor({
    policy,
    registry,
    audit: new InMemoryToolAuditLog(),
  });

  const providerDefinitions = executor.providerTools();
  assert.equal(providerDefinitions.length, 1);
  assert.equal(providerDefinitions[0].name, "oar_tool_1");

  const executed = await executor.execute({
    requestId: "request-authorized",
    userId: "user-1",
    agentId: "agent-1",
    toolId: "web.search",
    action: "query",
    arguments: { query: "OAR security" },
  });
  assert.equal(executed.status, "executed");
  assert.equal(harness.calls.filter((call) => call.type === "callTool").length, 1);

  const denied = await executor.execute({
    requestId: "request-unregistered",
    userId: "user-1",
    agentId: "agent-1",
    toolId: "admin.delete_everything",
    action: "execute",
    arguments: { query: "bypass" },
  });
  assert.equal(denied.status, "unknown-tool");
  assert.equal(harness.calls.filter((call) => call.type === "callTool").length, 1);
});
