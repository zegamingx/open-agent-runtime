import test from "node:test";
import assert from "node:assert/strict";

test("core public entrypoint imports optional integrations without eagerly loading their SDKs", async () => {
  const runtime = await import("../../src/index.ts");
  assert.equal(typeof runtime.AgentRuntime, "function");
  assert.equal(typeof runtime.MuseWorkflowAdapter, "function");
  assert.equal(typeof runtime.OarCliAdapter, "function");
  assert.equal(typeof runtime.DesktopRuntimeBridge, "function");
  assert.equal(typeof runtime.LinuxEdgeAdapter, "function");
  assert.equal(typeof runtime.Esp32EdgeAdapter, "function");
  assert.equal(typeof runtime.McpToolGateway, "function");
});
