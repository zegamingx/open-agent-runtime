# ADR-0004: Defer Runtime Language Selection Until a Technical Evaluation

- **Status:** Proposed
- **Date:** 2026-12-03

## Context

The blueprint uses Python for portable skill scripts but does not establish a language for the runtime, security control plane, or orchestration engine. Selecting one language without evaluating provider SDKs, MCP support, process isolation, concurrency, packaging, and Windows/Linux/macOS requirements would be premature.

## Decision

Do not lock the runtime language in the architecture bootstrap. Before M1 implementation, run a small, time-boxed evaluation of viable stacks using the same acceptance checklist:

- Current stable provider and MCP SDK support.
- Structured concurrency, cancellation, and task supervision.
- Strong schema validation and type-safe tool contracts.
- Process and sandbox integration on the first target OS.
- Packaging, installation, and CI support.
- Cross-platform maintenance and contributor availability.
- Testability and security review surface.

Python may remain the default language for bundled skill scripts even if the core runtime uses another language.

## Consequences

- No language-specific framework or dependency is introduced prematurely.
- The first executable milestone follows an explicit ADR recording the chosen language and tested toolchain.
