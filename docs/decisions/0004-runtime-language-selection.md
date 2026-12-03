# ADR-0004: Defer Runtime Language Selection Until a Technical Evaluation

- Status: Superseded by ADR-0007
- Date: 2026-12-03

## Context

The initial blueprint uses Python for portable skill scripts but does not establish a language for the runtime, security control plane, or orchestration engine.

## Historical decision

The initial bootstrap deferred language selection and recorded evaluation criteria:
- Current stable provider and MCP SDK support.
- Structured concurrency, cancellation, and task supervision.
- Strong schema validation and type-safe tool contracts.
- Process and sandbox integration on the first target OS.
- Packaging, installation, and CI support.
- Cross-platform maintenance and contributor availability.
- Testability and security review surface.

## Status change

The maintainer has accepted TypeScript 7.0.2 on Node.js 26.14.0 LTS as the runtime baseline. The current decision and rationale are recorded in ADR-0007.

Python remains available for bundled skill scripts and repository tooling. This ADR is retained as the history of the initial deferral.
