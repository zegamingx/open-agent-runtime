# ADR-0007: Use TypeScript 7.0 on Node.js 26 LTS for the Runtime

- Status: Accepted
- Date: 2026-12-03

## Context

Open Agent Runtime needs one implementation language for the provider-neutral execution loop, tool contracts, policy engine, orchestration, and adapters. Python remains useful for repository tooling and skill scripts, but the runtime benefits from strict typed contracts and a mature cross-platform asynchronous I/O ecosystem.

Platform evidence:
- Node.js 26.14.0 is an Active LTS release with end-of-life in April 2029.
- TypeScript 7.0.2 is available as a stable npm release.
- Node.js type stripping is stable and executes TypeScript containing erasable syntax without a separate transpilation step.
- The official MCP SDK program classifies TypeScript, Python, Go, Rust, and C# SDKs as Tier 1. The TypeScript SDK v2 is the stable line for the 2026-07-28 protocol revision and supports Node.js, Bun, and Deno.
- The runtime needs a shared type system for tool schemas, provider capabilities, policy decisions, agent identity, audit events, and task state.

## Decision

- Use TypeScript 7.0.2 for the runtime and Node.js 26.14.0 LTS as the supported runtime baseline.
- Use native Node.js TypeScript type stripping. Keep source syntax erasable; do not use enums, parameter properties, namespaces, decorators, or compiler-only code generation.
- Keep ESM modules and explicit .ts import extensions.
- Run strict static checking with TypeScript. Runtime type stripping is not type checking.
- Keep Python for repository tooling and portable skill scripts unless a future ADR changes this boundary.
- Keep provider SDKs and MCP behind adapters. Core contracts must not depend on vendor-specific request/response types.
- Do not claim that Node.js or TypeScript provides an OS sandbox. Filesystem, process, and network isolation must be enforced separately.

## Rationale

TypeScript provides one checked contract layer across runtime, tool registry, adapters, and future SDK surfaces. Node.js 26 is Active LTS, the MCP TypeScript SDK is Tier 1, and stable type stripping keeps the development loop direct without a runtime transpiler. Rust remains a viable future sandbox/helper implementation, not the first runtime.

## Consequences

- CI must test on Node.js 26.14.0 and type-check with TypeScript 7.0.2.
- Runtime dependencies must be exact-pinned and reviewed. Add a committed npm lockfile when the dependency graph is established.
- Source code must remain compatible with Node's erasable TypeScript syntax.
- The current security policy is a control-plane prototype, not a tool executor or OS sandbox.
- Python CI remains for skill validation.

## References

- https://nodejs.org/en/download/current/
- https://nodejs.org/api/typescript.html
- https://www.npmjs.com/package/typescript
- https://modelcontextprotocol.io/docs/sdk
- https://github.com/modelcontextprotocol/typescript-sdk
