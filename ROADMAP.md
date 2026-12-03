# Roadmap

Roadmap items are goals, not claims of implemented functionality. Each milestone must have explicit acceptance criteria and CI evidence before it is marked complete.

## M0 — Repository and architecture bootstrap

- Establish repository identity, architecture boundaries, engineering rules, and threat model.
- Record initial architecture decisions.
- Create and publish the standalone GitHub repository.
- Select repository license and runtime language through explicit decisions.
- Preserve the repository's selected SHA-256 Git object format in all local development clones and CI.

**Current state:** the public GitHub repository exists at https://github.com/zegamingx/open-agent-runtime and its remote commit/tree identifiers confirm the SHA-256 object format. Architecture records are published. License selection and runtime-language evaluation remain open.

**Exit criteria:** remote repository exists with the reviewed bootstrap; documents are reviewed; license and language decisions are recorded; developer clone instructions are verified; no production-readiness claims remain.

## M1 — Skill package contract

- Implement discovery for standard Agent Skills directories.
- Validate `SKILL.md` frontmatter and naming constraints.
- Validate package layout and reject path traversal or unsafe resource references.
- Add positive and negative activation/package test fixtures.
- Produce deterministic validation output suitable for CI.

**Current state:** initial Python validator and fourteen unit tests are implemented; the two example packages pass locally. A GitHub Actions CI workflow now runs the tests and package validator on Python 3.11–3.14. M1 remains open until the remote workflow passes and the contract receives review.

**Exit criteria:** conformance tests pass in CI; invalid packages fail closed; sample skills load progressively; validator behavior is reviewed against the upstream specification.

## M2 — Security and execution boundary

- Define tool identity, permission scopes, policy decisions, and approval objects.
- Implement deny-by-default tool authorization.
- Add a constrained process execution backend for the first supported OS.
- Enforce working-directory, filesystem, network, time, and resource limits where supported.
- Add event audit records and secret redaction.

**Exit criteria:** unauthorized actions are blocked; isolation behavior is tested; sensitive operations require parameter-bound approval.

## M3 — Minimal single-agent runtime

- Implement session and task state.
- Add provider interface and one reference provider adapter.
- Add tool registry and schema validation.
- Connect model-proposed tool-call lifecycle to the security engine.
- Support cancellation, bounded retries, and append-only event history.

**Exit criteria:** end-to-end sample task runs; all side effects are policy-gated and auditable.

## M4 — MCP and provider interoperability

- Add MCP client/server integration behind adapter interfaces.
- Track protocol version and supported capabilities explicitly.
- Add a second provider or local model adapter to prove the abstraction is real.
- Test authorization and failure handling across adapters.

**Exit criteria:** the same skill and task contract works with two distinct providers; MCP tools cannot bypass policy.

## M5 — Orchestration

- Add task graph and dependency scheduler.
- Introduce isolated workspaces for write-capable agents.
- Add bounded parallel execution, cancellation, resource budgets, and safe result integration.
- Add independent review of generated changes.

**Exit criteria:** parallel tasks cannot overwrite shared state silently; partial failures and retries are recoverable.

## M6 — Memory

- Add scoped memory records and provenance.
- Implement admission, retrieval, expiry, correction, and deletion.
- Start with deterministic lexical retrieval; add semantic and entity fusion only after measurement.
- Add memory poisoning and cross-scope leakage tests.

**Exit criteria:** retrieval is measurable, provenance is preserved, and memory cannot grant authority.

## M7 — Selective reasoning

- Add task complexity routing and bounded planning.
- Add optional candidate generation/voting or Tree of Thoughts for suitable tasks.
- Track quality, latency, token use, and cost against a direct baseline.

**Exit criteria:** advanced reasoning improves a defined task suite enough to justify its added cost and latency.

## M8 — Skill evaluation and evolution

- Add isolated candidate skill generation.
- Add held-out and adversarial evaluation suites.
- Add regression and cross-provider gates.
- Require human release approval for promotion.

**Exit criteria:** candidate promotion is reproducible, auditable, and cannot alter stable skills during ordinary execution.

## M9 — Optional integrations

- Add Muse-specific configuration and workflow adapters.
- Add CLI and desktop integrations.
- Evaluate Linux/ESP32 edge adapters separately.

**Exit criteria:** integrations remain optional; the core runtime works when all vendor adapters are absent.

## Release policy

A milestone is not complete because code exists. It is complete only when acceptance criteria, automated tests, documented limitations, and a reproducible build/test record are available.
