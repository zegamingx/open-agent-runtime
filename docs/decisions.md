# ADR-0001: Project Scope and Product Boundary

- **Status:** Accepted
- **Date:** 2026-12-03

## Context

The source blueprint proposes a combined skill compiler, multi-agent orchestrator, reasoning router, adaptive memory, self-evolution system, security layer, and Muse/edge integrations. Implementing all components simultaneously would create excessive coupling and make security claims difficult to verify.

## Decision

Build a provider-neutral agent runtime and portable skill framework in incremental milestones. Keep model providers, MCP, Muse, CLI, and edge platforms behind optional adapters. Establish security and skill contracts before adding autonomous execution or multi-agent features.

## Consequences

- The project remains useful without Muse services or any single hosted model.
- Initial releases prioritize a working single-agent path over complex multi-agent features.
- Advanced memory, Tree of Thoughts, and self-evolution are gated by measured evidence.
- Claims of superiority require reproducible benchmarks and are not part of the initial project promise.
