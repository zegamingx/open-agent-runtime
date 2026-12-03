# OpenAI Responses Provider Adapter

## Scope

This adapter implements the provider-neutral ModelProvider contract using the OpenAI Responses API. It is optional; the core runtime does not import OpenAI SDK types or require an OpenAI account.

## Configuration

Construct OpenAIResponsesProvider from trusted host code with an API key supplied by the host secret-management layer, a host-selected model identifier, and optional base URL, timeout, and fetch implementation. The adapter does not read environment variables, prompts, memory, or skill metadata to obtain credentials. It does not log keys, prompt text, raw provider error bodies, or function-call arguments.

## Privacy and transport defaults

- The store parameter is false unless trusted host code explicitly overrides storeResponses.
- HTTPS is required for non-loopback endpoints.
- Plain HTTP is accepted only for localhost, 127.0.0.1, or ::1 development endpoints.
- URL credentials, query strings, fragments, and redirects are rejected.
- An AbortSignal and bounded timeout are applied to each request.
- Provider errors expose status code and request ID, not raw response bodies.

The Responses API stores response state for 30 days by default when storage is enabled. Setting store: false disables that response-state storage behavior; it is not a blanket Zero Data Retention guarantee. Organization data controls and abuse-monitoring retention rules still apply.

References:
- https://developers.openai.com/api/reference/resources/responses/methods/create
- https://developers.openai.com/api/docs/guides/conversation-state
- https://developers.openai.com/api/docs/guides/your-data

## Output mapping

- Completed text output maps to stop.
- incomplete_details.reason=max_output_tokens maps to length.
- incomplete_details.reason=content_filter maps to content-filter.
- Other incomplete responses map to incomplete.
- function_call items are parsed as JSON and returned only as untrusted tool proposals.
- Host-registered function definitions are sent only when the runtime supplies ToolExecutor-backed tool metadata. The provider receives public function names, descriptions, and JSON Schemas, not handlers or policy capabilities.
- For stateless continuation, the adapter replays complete prior response output items (including reasoning items) and appends function_call_output items correlated by call_id. This preserves required context when store is false.

The adapter never executes a tool. AgentRuntime may pass proposals to a host-supplied ToolExecutor, which performs strict schema validation, policy authorization, approval consumption, and metadata audit before trusted host-handler dispatch. ToolExecutor is not an operating-system sandbox; process, script, hook, or MCP-server handlers must delegate to a supported sandbox backend. Without an executor, the runtime fails closed.

## Verification

The adapter is tested with deterministic mocked fetch responses, including stateless function_call/function_call_output continuation. No live API request or real API key is used in CI. A live integration test with a maintainer-supplied credential and selected model remains an opt-in validation step.
