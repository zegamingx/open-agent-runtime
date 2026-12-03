import test from "node:test";
import assert from "node:assert/strict";
import { AgentRuntime, InMemoryEventJournal } from "../../src/index.ts";
import { OpenAIResponsesProvider } from "../../src/providers/openai/responses-provider.ts";
import { AnthropicMessagesProvider } from "../../src/providers/anthropic/messages-provider.ts";

test("one AgentRuntime request contract works with OpenAI Responses and Anthropic Messages adapters", async () => {
  const prompt = "Explain why tool authorization must remain outside the model.";
  const openAi = new OpenAIResponsesProvider({
    apiKey: "openai-test-key",
    model: "gpt-test",
    fetcher: async (_url, init) => {
      const body = JSON.parse(init.body);
      assert.equal(body.input.at(-1).content, prompt);
      return new Response(JSON.stringify({
        id: "resp_interop",
        model: "gpt-test",
        status: "completed",
        output: [{
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "OpenAI: policy belongs to the host." }],
        }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  const anthropic = new AnthropicMessagesProvider({
    apiKey: "anthropic-test-key",
    model: "claude-test",
    fetcher: async (_url, init) => {
      const body = JSON.parse(init.body);
      assert.equal(body.messages.at(-1).content, prompt);
      return new Response(JSON.stringify({
        id: "msg_interop",
        type: "message",
        role: "assistant",
        model: "claude-test",
        content: [{ type: "text", text: "Claude: the host enforces authorization." }],
        stop_reason: "end_turn",
        stop_sequence: null,
      }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });

  const openAiRuntime = new AgentRuntime({
    provider: openAi,
    journal: new InMemoryEventJournal(),
    agentId: "agent.shared",
  });
  const anthropicRuntime = new AgentRuntime({
    provider: anthropic,
    journal: new InMemoryEventJournal(),
    agentId: "agent.shared",
  });
  const request = { userId: "interop-user", input: prompt, systemInstruction: "Answer in one sentence." };
  const [openAiResult, anthropicResult] = await Promise.all([
    openAiRuntime.run(request),
    anthropicRuntime.run(request),
  ]);

  assert.equal(openAiResult.providerId, "openai-responses");
  assert.equal(anthropicResult.providerId, "anthropic-messages");
  assert.equal(openAiResult.text, "OpenAI: policy belongs to the host.");
  assert.equal(anthropicResult.text, "Claude: the host enforces authorization.");
  assert.equal(openAiResult.finishReason, "stop");
  assert.equal(anthropicResult.finishReason, "stop");
  assert.equal(openAiResult.userId, anthropicResult.userId);
  assert.equal(openAiResult.agentId, anthropicResult.agentId);
});
