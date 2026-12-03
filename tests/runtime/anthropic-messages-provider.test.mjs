import test from "node:test";
import assert from "node:assert/strict";
import {
  AnthropicMessagesProvider,
  AnthropicMessagesProviderError,
} from "../../src/providers/anthropic/messages-provider.ts";

function createResponse(payload, options = {}) {
  return new Response(
    payload === undefined ? null : JSON.stringify(payload),
    {
      status: options.status ?? 200,
      headers: new Headers({
        "content-type": "application/json",
        ...(options.headers ?? {}),
      }),
    },
  );
}

function validPayload(overrides = {}) {
  return {
    id: "msg_test_01",
    type: "message",
    role: "assistant",
    model: "claude-test",
    content: [{ type: "text", text: "Hello from Claude." }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 8, output_tokens: 5 },
    ...overrides,
  };
}

test("sends stateless Messages API requests with host credentials and the pinned API version", async () => {
  let capturedUrl;
  let capturedInit;
  const provider = new AnthropicMessagesProvider({
    apiKey: "anthropic-test-secret",
    model: "claude-test",
    fetcher: async (url, init) => {
      capturedUrl = String(url);
      capturedInit = init;
      return createResponse(validPayload(), { headers: { "request-id": "req_anthropic_01" } });
    },
  });
  const result = await provider.generate({
    messages: [
      { role: "system", content: "Be precise." },
      { role: "user", content: "Say hello." },
    ],
    maxOutputTokens: 80,
  });

  assert.equal(capturedUrl, "https://api.anthropic.com/v1/messages");
  assert.equal(capturedInit.method, "POST");
  assert.equal(capturedInit.redirect, "error");
  assert.equal(capturedInit.headers["x-api-key"], "anthropic-test-secret");
  assert.equal(capturedInit.headers["anthropic-version"], "2026-10-21");
  const body = JSON.parse(capturedInit.body);
  assert.equal(body.model, "claude-test");
  assert.equal(body.max_tokens, 80);
  assert.equal(body.system, "Be precise.");
  assert.deepEqual(body.messages, [{ role: "user", content: "Say hello." }]);
  assert.equal(result.text, "Hello from Claude.");
  assert.equal(result.finishReason, "stop");
  assert.equal(result.providerRequestId, "req_anthropic_01");
  assert.equal(result.model, "claude-test");
});

test("normalizes tool_use into host-bound tool proposals while preserving provider continuation", async () => {
  const provider = new AnthropicMessagesProvider({
    apiKey: "test-key",
    model: "claude-test",
    fetcher: async () => createResponse(validPayload({
      content: [
        { type: "thinking", thinking: "Use the registered capability." },
        { type: "tool_use", id: "toolu_01", name: "oar_tool_1", input: { query: "weather" } },
      ],
      stop_reason: "tool_use",
    })),
  });
  const definition = {
    name: "oar_tool_1",
    toolId: "search.web",
    action: "query",
    description: "Search the web.",
    parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
  };
  const result = await provider.generate({
    tools: [definition],
    messages: [{ role: "user", content: "Find the weather." }],
  });
  assert.equal(result.finishReason, "tool-calls");
  assert.deepEqual(result.toolCalls, [{
    id: "toolu_01",
    toolId: "search.web",
    action: "query",
    arguments: { query: "weather" },
  }]);
  assert.deepEqual(result.providerContinuation.items, [
    { type: "thinking", thinking: "Use the registered capability." },
    { type: "tool_use", id: "toolu_01", name: "oar_tool_1", input: { query: "weather" } },
  ]);
});

test("replays signed assistant continuation and correlates tool_result blocks on the next turn", async () => {
  let capturedBody;
  const provider = new AnthropicMessagesProvider({
    apiKey: "test-key",
    model: "claude-test",
    fetcher: async (_url, init) => {
      capturedBody = JSON.parse(init.body);
      return createResponse(validPayload({ content: [{ type: "text", text: "Done." }] }));
    },
  });
  const continuation = [
    { type: "thinking", thinking: "Call the approved tool.", signature: "opaque-signature" },
    { type: "tool_use", id: "toolu_02", name: "oar_tool_1", input: { query: "weather" } },
  ];
  await provider.generate({
    tools: [{
      name: "oar_tool_1", toolId: "search.web", action: "query", description: "Search.",
      parameters: { type: "object", properties: { query: { type: "string" } } },
    }],
    messages: [
      { role: "user", content: "Find the weather." },
      {
        role: "assistant", content: "",
        toolCalls: [{ id: "toolu_02", toolId: "search.web", action: "query", arguments: { query: "weather" } }],
        providerContinuation: { providerId: "anthropic-messages", items: continuation },
      },
      { role: "tool", toolCallId: "toolu_02", content: JSON.stringify({ temperatureC: 29 }) },
    ],
  });
  assert.deepEqual(capturedBody.messages, [
    { role: "user", content: "Find the weather." },
    { role: "assistant", content: continuation },
    {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "toolu_02", content: JSON.stringify({ temperatureC: 29 }) }],
    },
  ]);
});

test("maps max token stops, refusals and stop sequences to provider-neutral finish reasons", async () => {
  const make = (stop_reason) => new AnthropicMessagesProvider({
    apiKey: "test-key",
    model: "claude-test",
    fetcher: async () => createResponse(validPayload({ stop_reason })),
  });
  assert.equal((await make("max_tokens").generate({ messages: [{ role: "user", content: "Long" }] })).finishReason, "length");
  assert.equal((await make("refusal").generate({ messages: [{ role: "user", content: "Blocked" }] })).finishReason, "content-filter");
  assert.equal((await make("stop_sequence").generate({ messages: [{ role: "user", content: "Stop" }] })).finishReason, "stop");
});

test("does not reveal provider error bodies or API keys", async () => {
  const provider = new AnthropicMessagesProvider({
    apiKey: "top-secret-anthropic-key",
    model: "claude-test",
    fetcher: async () => new Response(
      JSON.stringify({ error: { message: "private workspace details" } }),
      { status: 429, headers: { "request-id": "req_limited" } },
    ),
  });
  await assert.rejects(
    provider.generate({ messages: [{ role: "user", content: "private prompt" }] }),
    (error) => {
      assert.ok(error instanceof AnthropicMessagesProviderError);
      assert.equal(error.statusCode, 429);
      assert.equal(error.requestId, "req_limited");
      assert.equal(error.message.includes("private workspace details"), false);
      assert.equal(error.message.includes("top-secret-anthropic-key"), false);
      return true;
    },
  );
});

test("validates HTTPS endpoints and provider configuration", () => {
  assert.throws(() => new AnthropicMessagesProvider({
    apiKey: "key", model: "claude-test", baseUrl: "http://api.example.com/v1",
  }), /HTTPS/);
  assert.throws(() => new AnthropicMessagesProvider({
    apiKey: "key", model: "claude-test", baseUrl: "https://user:pass@example.com/v1",
  }), /credentials/);
  assert.throws(() => new AnthropicMessagesProvider({
    apiKey: "key", model: "claude-test", baseUrl: "https://api.example.com/v1?tenant=1",
  }), /query string or fragment/);
  assert.throws(() => new AnthropicMessagesProvider({ apiKey: " ", model: "claude-test" }), /apiKey/);
  assert.throws(() => new AnthropicMessagesProvider({ apiKey: "key", model: " " }), /model/);
  assert.throws(() => new AnthropicMessagesProvider({ apiKey: "key", model: "claude-test", maxOutputTokens: 0 }), /maxOutputTokens/);
  assert.throws(() => new AnthropicMessagesProvider({ apiKey: "key", model: "claude-test", apiVersion: "latest" }), /YYYY-MM-DD/);
});

test("propagates caller cancellation without wrapping AbortError", async () => {
  const controller = new AbortController();
  const provider = new AnthropicMessagesProvider({
    apiKey: "test-key",
    model: "claude-test",
    fetcher: async (_url, init) => {
      controller.abort();
      init.signal.throwIfAborted();
      return createResponse(validPayload());
    },
  });
  await assert.rejects(
    provider.generate({ messages: [{ role: "user", content: "Cancel" }] }, controller.signal),
    (error) => error.name === "AbortError",
  );
});
