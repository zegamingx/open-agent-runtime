# ADR-0023: Add Budgeted Selective Reasoning Behind Host-Owned Engines

- Status: Accepted
- Date: 2026-12-04

## Context

The runtime needs task-complexity routing and optional advanced reasoning without binding the core to one model provider or allowing model output to grant itself extra compute, authority, or tool permissions. The repository does not yet have a reproducible live-provider benchmark proving that advanced reasoning improves end-task quality.

## Decision

- Add a provider-neutral `ReasoningEngine` contract. Providers and hosts implement its direct, plan, candidate-generation, and scoring operations outside the core.
- Select direct, sequential-plan, or candidate-voting mode only from validated host-derived task signals. Model output cannot select a more expensive route.
- Bound plan steps, candidate count, input/output characters, aggregate tokens, aggregate cost, and wall-clock duration. Propagate caller cancellation to every engine operation.
- Treat candidate scores as bounded measurements; deterministic candidate order breaks ties.
- Add paired benchmark comparison for quality, latency, token use, and cost. A benchmark must use the same task IDs for baseline and advanced results.
- Keep advanced reasoning optional. Do not change the default provider execution path or imply that a mock-engine test proves model-quality improvement.

## Consequences

The runtime gains a bounded and testable extension point for selective reasoning. M7 stays open until a reproducible held-out suite using a real configured provider demonstrates a quality improvement that justifies the measured latency and cost. The host remains responsible for signal quality, provider configuration, and benchmark scoring.
