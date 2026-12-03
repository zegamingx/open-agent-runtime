import test from "node:test";
import assert from "node:assert/strict";
import {
  OpenAIResponsesProvider,
  OpenAIResponsesProviderError,
} from "../../src/providers/openai/responses-provider.ts";

function createResponse(payload, options = {}) {
  const headers = new Headers(options.headers ?? {});
  return new Response(
    payload === undefined ? null : JSON.stringify(payload),
    {
      status: options.status ?? 200,
      headers: options.status === 204
        ? headers
        : new Headers({ "content-type": "application/json", ...Object.fromEntries(headers) }),
    },
  );
}

function validPayload(overrides = {}) {
  return {
    id: "resp_test_01",
    model: "gpt-test",
    status: "completed",
    output: [{
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "Hello from the test provider." }],
    }],
    ...overrides,
  };
}

test("sends a Responses API request with storage disabled by default", async () => {
  let capturedUrl;
  let capturedInit;
  const provider = new OpenAIResponsesProvider({
    apiKey: "test-secret-key",
    model: "gpt-test",
    fetcher: async (url, init) => {
      capturedUrl = String(url);
      capturedInit = init;
      return createResponse(validPayload(), { headers: { "x-request-id": "req_test_01" } });
    },
  });

  const result = await provider.generate({
    messages: [
      { role: "system", content: "Be concise." },
      { role: "user", content: "Say hello." },
    ],
    maxOutputTokens: 64,
  });

  assert.equal(capturedUrl, "https://api.openai.com/v1/responses");
  assert.equal(capturedInit.method, "POST");
  assert.equal(capturedInit.redirect, "error");
  assert.equal(capturedInit.headers.Authorization, "Bearer test-secret-key");
  const body = JSON.parse(capturedInit.body);
  assert.equal(body.model, "gpt-test");
  assert.equal(body.store, false);
  assert.equal(body.max_output_tokens, 64);
  assert.deepEqual(body.input.map((item) => item.role), ["system", "user"]);
  assert.equal(result.text, "Hello from the test provider.");
  assert.equal(result.finishReason, "stop");
  assert.equal(result.providerRequestId, "req_test_01");
  assert.equal(result.model, "gpt-test");
});

test("extracts refusal text without treating it as a tool call", async () => {
  const provider = new OpenAIResponsesProvider({
    apiKey: "test-secret-key",
    model: "gpt-test",
    fetcher: async () => createResponse(validPayload({
      output: [{
        type: "message",
        content: [{ type: "refusal", refusal: "I cannot help with that request." }],
      }],
    })),
  });

  const result = await provider.generate({ messages: [{ role: "user", content: "Unsafe request" }] });
  assert.equal(result.text, "I cannot help with that request.");
  assert.equal(result.finishReason, "stop");
});

test("returns function calls as proposals for the runtime to reject until execution is safe", async () => {
  const provider = new OpenAIResponsesProvider({
    apiKey: "test-secret-key",
    model: "gpt-test",
    fetcher: async () => createResponse(validPayload({
      output: [{
        type: "function_call",
        call_id: "call_01",
        name: "calendar.create",
        arguments: "{\"title\":\"Review\"}",
      }],
    })),
  });

  const result = await provider.generate({ messages: [{ role: "user", content: "Create an event" }] });
  assert.equal(result.finishReason, "tool-calls");
  assert.deepEqual(result.toolCalls, [{
    id: "call_01",
    toolId: "calendar.create",
    action: "call",
    arguments: { title: "Review" },
  }]);
});

test("rejects malformed function-call JSON", async () => {
  const provider = new OpenAIResponsesProvider({
    apiKey: "test-secret-key",
    model: "gpt-test",
    fetcher: async () => createResponse(validPayload({
      output: [{
        type: "function_call",
        call_id: "call_01",
        name: "calendar.create",
        arguments: "{not-json",
      }],
    })),
  });

  await assert.rejects(
    provider.generate({ messages: [{ role: "user", content: "Create an event" }] }),
    /invalid function-call JSON/,
  );
});

test("maps max-output-token truncation to the runtime length finish reason", async () => {
  const provider = new OpenAIResponsesProvider({
    apiKey: "test-secret-key",
    model: "gpt-test",
    fetcher: async () => createResponse(validPayload({
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
      output: [{ type: "message", content: [{ type: "output_text", text: "partial" }] }],
    })),
  });
  const result = await provider.generate({ messages: [{ role: "user", content: "Long task" }] });
  assert.equal(result.text, "partial");
  assert.equal(result.finishReason, "length");
});

test("preserves content-filter and other incomplete reasons distinctly", async () => {
  const provider = new OpenAIResponsesProvider({
    apiKey: "test-secret-key",
    model: "gpt-test",
    fetcher: async () => createResponse(validPayload({
      status: "incomplete",
      incomplete_details: { reason: "content_filter" },
      output: [{ type: "message", content: [{ type: "output_text", text: "filtered prefix" }] }],
    })),
  });
  const contentFiltered = await provider.generate({ messages: [{ role: "user", content: "Filter test" }] });
  assert.equal(contentFiltered.finishReason, "content-filter");

  const noReasonProvider = new OpenAIResponsesProvider({
    apiKey: "test-secret-key",
    model: "gpt-test",
    fetcher: async () => createResponse(validPayload({
      status: "incomplete",
      output: [{ type: "message", content: [{ type: "output_text", text: "incomplete" }] }],
    })),
  });
  const incomplete = await noReasonProvider.generate({ messages: [{ role: "user", content: "Incomplete test" }] });
  assert.equal(incomplete.finishReason, "incomplete");
});

test("does not expose provider error bodies or secrets", async () => {
  const provider = new OpenAIResponsesProvider({
    apiKey: "top-secret-api-key",
    model: "gpt-test",
    fetcher: async () => new Response(
      JSON.stringify({ error: { message: "private upstream details" } }),
      { status: 429, headers: { "x-request-id": "req_rate_limited" } },
    ),
  });

  await assert.rejects(
    provider.generate({ messages: [{ role: "user", content: "private prompt" }] }),
    (error) => {
      assert.ok(error instanceof OpenAIResponsesProviderError);
      assert.equal(error.statusCode, 429);
      assert.equal(error.requestId, "req_rate_limited");
      assert.equal(error.message.includes("private upstream details"), false);
      assert.equal(error.message.includes("top-secret-api-key"), false);
      return true;
    },
  );
});

test("rejects query strings and fragments in configured API base URLs", () => {
  assert.throws(() => new OpenAIResponsesProvider({
    apiKey: "test-secret-key",
    model: "gpt-test",
    baseUrl: "https://api.example.com/v1?tenant=other",
  }), /query string or fragment/);

  assert.throws(() => new OpenAIResponsesProvider({
    apiKey: "test-secret-key",
    model: "gpt-test",
    baseUrl: "https://api.example.com/v1#responses",
  }), /query string or fragment/);
});

test("rejects non-loopback HTTP endpoints and URLs with embedded credentials", () => {
  assert.throws(() => new OpenAIResponsesProvider({
    apiKey: "test-secret-key",
    model: "gpt-test",
    baseUrl: "http://api.example.com/v1",
  }), /HTTPS/);

  assert.throws(() => new OpenAIResponsesProvider({
    apiKey: "test-secret-key",
    model: "gpt-test",
    baseUrl: "https://user:password@example.com/v1",
  }), /credentials/);

  assert.doesNotThrow(() => new OpenAIResponsesProvider({
    apiKey: "test-secret-key",
    model: "gpt-test",
    baseUrl: "http://127.0.0.1:1234/v1",
    fetcher: async () => createResponse(validPayload()),
  }));
});

test("validates API keys, model identifiers, and timeout values", () => {
  assert.throws(() => new OpenAIResponsesProvider({ apiKey: "  ", model: "gpt-test" }), /apiKey/);
  assert.throws(() => new OpenAIResponsesProvider({ apiKey: "key", model: " " }), /model/);
  assert.throws(() => new OpenAIResponsesProvider({ apiKey: "key", model: "gpt-test", timeoutMs: 0 }), /timeoutMs/);
});

test("propagates caller cancellation instead of wrapping it as a provider failure", async () => {
  const controller = new AbortController();
  const provider = new OpenAIResponsesProvider({
    apiKey: "test-secret-key",
    model: "gpt-test",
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


test("replays complete Responses output items and correlates function_call_output", async () => {
  let capturedBody;
  const provider = new OpenAIResponsesProvider({
    apiKey: "test-secret-key", model: "gpt-test",
    fetcher: async (_url, init) => {
      capturedBody = JSON.parse(init.body);
      return createResponse(validPayload({
        output: [{
          type: "function_call", call_id: "call_02", name: "oar_tool_1",
          arguments: JSON.stringify({ title: "Follow-up" }),
        }],
      }));
    },
  });
  const toolDefinition = {
    name: "oar_tool_1", toolId: "calendar.event", action: "create", description: "Create an event.",
    parameters: {
      type: "object", properties: { title: { type: "string" } },
      required: ["title"], additionalProperties: false,
    },
  };
  const priorItems = [
    { type: "reasoning", id: "rs_01", summary: [{ type: "summary_text", text: "Call the host tool." }] },
    { type: "function_call", call_id: "call_01", name: "oar_tool_1", arguments: JSON.stringify({ title: "Initial review" }) },
  ];
  const result = await provider.generate({
    tools: [toolDefinition],
    messages: [
      { role: "system", content: "Use the registered tool." },
      { role: "user", content: "Create an event." },
      {
        role: "assistant", content: "",
        toolCalls: [{ id: "call_01", toolId: "calendar.event", action: "create", arguments: { title: "Initial review" } }],
        providerContinuation: { providerId: "openai-responses", items: priorItems },
      },
      { role: "tool", toolCallId: "call_01", content: JSON.stringify({ status: "executed", code: "TOOL_EXECUTED" }) },
    ],
  });
  assert.deepEqual(capturedBody.tools, [{
    type: "function", name: "oar_tool_1", description: "Create an event.",
    parameters: toolDefinition.parameters, strict: false,
  }]);
  assert.deepEqual(capturedBody.input, [
    { role: "system", content: "Use the registered tool." },
    { role: "user", content: "Create an event." },
    ...priorItems,
    { type: "function_call_output", call_id: "call_01", output: JSON.stringify({ status: "executed", code: "TOOL_EXECUTED" }) },
  ]);
  assert.equal(result.providerContinuation.providerId, "openai-responses");
  assert.deepEqual(result.toolCalls, [{
    id: "call_02", toolId: "calendar.event", action: "create", arguments: { title: "Follow-up" },
  }]);
});
