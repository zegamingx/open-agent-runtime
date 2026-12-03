# ADR-0010: Return Immutable Parameter Snapshots from Policy Decisions

- Status: Accepted
- Date: 2026-12-03

## Context

A policy engine can correctly authorize a request and still be bypassed if a caller mutates the original parameter object between authorization and side-effect execution. This is a time-of-check/time-of-use (TOCTOU) failure. Sensitive approvals also need to be verified against the same immutable parameter values that the executor eventually consumes.

## Decision

- Canonicalize parameters as finite, acyclic JSON containing only plain objects and arrays.
- Create a detached JSON snapshot and deeply freeze every nested object and array before the first asynchronous approval-verification boundary.
- Use that stable snapshot for approval digest verification.
- Return an authorizedAction only when the policy decision is allow.
- Include the host request identity, tool, action, capability, and frozen parameter snapshot in authorizedAction.
- Require future executors to consume authorizedAction from the allow decision; they must never re-read the original caller-owned or model-proposed parameter object.
- Keep raw parameters and reusable digests out of audit events.

## Consequences

- Mutating the original input object after authorization cannot change the parameters bound to the decision.
- A denied or approval-required decision never exposes an authorizedAction.
- The snapshot is immutable only within the current process. It is not a durable or tamper-proof record.
- This control does not replace tool-specific JSON Schema validation, an execution-time policy boundary, durable approval storage, or an OS sandbox.
- Tool execution remains disabled until those remaining controls are implemented and tested.

## Validation

Tests verify nested objects and arrays are frozen, mutation of the original object after authorization does not affect the approved snapshot, mutation during asynchronous approval verification cannot change the snapshot, and denied decisions do not include authorizedAction.
