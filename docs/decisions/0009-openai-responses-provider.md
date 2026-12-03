# ADR-0009: Add an Optional OpenAI Responses Provider Adapter

- Status: Accepted
- Date: 2026-12-03

## Context

The initial runtime needs one reference provider adapter to validate that its provider-neutral contract is practical. Provider-specific request and response types must not leak into the core runtime. The adapter must also avoid silently storing response state or logging sensitive request/response payloads.

The official Responses API supports model text generation and function-call output items. Response objects are stored for 30 days by default unless the request sets store: false. The API reports incomplete responses with reasons such as max_output_tokens or content_filter.

## Decision

- Implement an optional OpenAI Responses API adapter using Node's standard Fetch API.
- Keep provider-specific HTTP payload parsing inside src/providers/openai/.
- Inject the API key and model from trusted host configuration. The adapter never reads a prompt, skill, or memory item as a credential source.
- Default storeResponses to false. A host may explicitly choose otherwise.
- Require HTTPS for remote endpoints; allow HTTP only for loopback development endpoints.
- Reject embedded URL credentials, query strings, fragments, and redirects.
- Apply a bounded timeout and propagate caller cancellation.
- Do not include raw provider error bodies, prompts, output text, function arguments, or credentials in adapter errors or runtime audit events.
- Map provider finish reasons without conflating content filtering with token-budget truncation.
- Return function calls as untrusted proposals only. The runtime continues to reject tool proposals until a verified execution boundary exists.
- Use mocked-fetch tests in CI; do not require a paid API key in automated builds.

## Consequences

- OAR has one usable provider adapter without adding a provider SDK dependency to core runtime.
- The provider boundary remains replaceable and testable.
- store: false disables default response-state storage, but is not a blanket Zero Data Retention guarantee.
- Live integration behavior is not claimed until tested with a maintainer-supplied key and selected model.
- Tool execution remains disabled.

## References

- https://developers.openai.com/api/reference/resources/responses/methods/create
- https://developers.openai.com/api/docs/guides/conversation-state
- https://developers.openai.com/api/docs/guides/your-data
