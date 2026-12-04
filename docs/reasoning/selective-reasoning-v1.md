# Selective reasoning v1

## Contract

`ReasoningRouter` is an optional host-invoked layer. It does not replace `AgentRuntime`, authorize tools, or change the security policy. The host supplies task metadata, a `ReasoningEngine`, and explicit budgets.

## Routing

- Direct: low estimated step count, low ambiguity, no dependencies, and no conflicting constraints.
- Plan: more than two estimated steps, moderate ambiguity, or at least one dependency.
- Vote: conflicting constraints, high ambiguity, or at least three dependencies.

The router only consumes host-derived signals. Do not derive authority or budget increases from prompts, retrieved memory, or model responses.

## Resource controls

The router enforces maximum input characters, per-output and aggregate output characters, aggregate token usage, aggregate micro-cost, maximum plan steps, maximum candidate count, and wall-clock timeout. Caller cancellation is combined with the timeout signal. Engine adapters must honor the signal; a host must not run unbounded or unsandboxed work from a reasoning callback.

## Measurement

Use `compareReasoningMetrics` with paired baseline and advanced entries for the same task IDs. Record the scorer version, provider/model identifier, prompt/skill revision, task-set digest, and budget configuration alongside the report in the host's evaluation system. Compare mean quality with latency, token, and cost changes. A quality increase alone is not sufficient when the added latency or cost is unacceptable.

The checked-in tests use deterministic mock engines and verify contracts only. They are not evidence that a reasoning strategy improves a real model. Keep M7 open until a reproducible held-out evaluation demonstrates the required gain.
