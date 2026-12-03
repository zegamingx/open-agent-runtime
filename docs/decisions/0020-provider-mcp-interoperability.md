# ADR-0020: Keep Provider and MCP Interoperability Behind Host-Owned Adapters

- Status: Accepted
- Date: 2026-12-04

## Context

OAR needs more than one inference provider and a standard tool interoperability protocol without allowing vendor payloads or remote MCP metadata to influence core execution authority.

## Decision

- Keep the ModelProvider contract provider-neutral and implement the Anthropic Messages adapter with the standard Fetch API alongside the OpenAI Responses adapter.
- Preserve opaque provider continuation items in ProviderContinuation so stateless multi-turn requests can replay provider-required blocks without leaking SDK-specific types into AgentRuntime.
- Keep API credentials and provider endpoints in trusted host configuration; remote endpoints require HTTPS, with HTTP permitted only for loopback development.
- Use the v2 `@modelcontextprotocol/client` SDK behind an MCP adapter, with automatic modern/legacy protocol negotiation and Streamable HTTP transport.
- Discover server metadata and tool names with strict page/item bounds.
- Never auto-register server-advertised tools or trust server schemas as OAR policy. Host-owned mappings define OAR tool identity, capability, input schema, and description.
- Return MCP bindings as ordinary ToolRegistration entries so every invocation passes through the same ToolExecutor schema validation, default-deny policy, approval, and audit boundary.
- Treat all provider and MCP responses as untrusted data. A remote tool result does not establish successful postconditions or grant new permissions.

## Consequences

- A single AgentRuntime request contract can use OpenAI or Anthropic without changing orchestration or policy code.
- MCP servers can provide interoperable tool implementations without controlling which capabilities OAR exposes.
- The first gateway supports Streamable HTTP only. Host-side OAuth credential lifecycle and local stdio process launch remain separate work; arbitrary MCP child processes are not started.
- Mock tests verify protocol-adapter contracts and policy boundaries. Live provider and MCP-server verification remains environment-dependent and is not represented as CI evidence.
