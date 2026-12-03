# Roadmap

Roadmap items are goals, not claims of implemented functionality. Each milestone must have explicit acceptance criteria and CI evidence before it is marked complete.

## M0 — Repository and architecture bootstrap

- Establish repository identity, architecture boundaries, engineering rules, and threat model.
- Record initial architecture decisions.
- Publish the standalone GitHub repository.
- Select repository license through an explicit decision.
- Preserve the selected SHA-256 Git object format in local clones and CI.
- Select a supported runtime language and toolchain.

Current state: the public repository exists at https://github.com/zegamingx/open-agent-runtime. Remote commit and tree identifiers confirm SHA-256. ADR-0007 selects TypeScript 7.0.2 and Node.js 26.14.0 LTS. License selection remains open.

Exit criteria: remote repository and documents are reviewed; license decision is recorded; SHA-256 clone workflow is documented; runtime toolchain CI passes.

## M1 — Skill package contract

- Discover standard Agent Skills directories.
- Validate SKILL.md frontmatter and required and optional metadata.
- Enforce name and parent-directory consistency.
- Reject duplicate YAML keys, unsafe links, package path traversal, and symlinks.
- Detect case-insensitive collisions throughout the package.
- Add positive and negative package fixtures and deterministic CI output.

Current state: Python validator and nineteen unit tests pass in remote CI. Two example skill packages pass. Optional license, compatibility, metadata, and allowed-tools fields receive type checks. Additional resource directories are allowed. Historical M1 CI passed on Python 3.11, 3.12, 3.13, and 3.14; the CI matrix is extended to stable Python 3.15 in this change and its new job is pending CI.

Exit criteria: conformance tests pass in CI; invalid packages fail closed; examples validate; behavior is reviewed against the upstream specification.

## M2 — Security policy and execution boundary

- Define tool identity, permission scopes, policy decisions, and approval objects.
- Implement deny-by-default tool/action authorization.
- Require exact parameter-bound approvals for sensitive writes.
- Prevent approval replay and expiry bypass.
- Add a constrained process execution backend for the first supported OS.
- Enforce working-directory, filesystem, network, time, and resource limits where supported.
- Add durable audit records and secret redaction.

Current state: the default-deny policy engine returns immutable authorizedAction snapshots. Host-owned ToolRegistry/ToolExecutor validate strict JSON Schemas and dispatch trusted handlers. SqliteRuntimeStore supplies durable parameter-bound approvals and HMAC-chained metadata audit using separate external keys and atomic SQLite consumption. The Linux Bubblewrap backend plus delegated cgroup-v2 limits runs a host-allowlisted executable under user/PID/IPC/network/UTS/cgroup namespaces, with read-only input and /usr mounts, bounded tmpfs, memory/CPU/process quotas, RLIMITs, timeout/abort, and bounded output. A host-only adapter maps one registered executable to the sandbox; model output controls argv only. The backend refuses to run unless Bubblewrap 0.12.0+, required kernel namespace support, and a delegated cpu/memory/pids cgroup subtree are available. Remaining M2 gaps: seccomp syscall filtering, end-to-end sandbox tests on a dedicated delegated Linux runner, Windows/macOS isolation backends, external audit rollback checkpoints, and file-artifact promotion. M2 remains open.

Exit criteria: unauthorized actions are blocked; sensitive actions require parameter-bound approval; isolation and resource limits are tested at the OS boundary; audit events are durable and redact secrets.

## Delivery policy

Until M9 is complete, validated work is committed directly to `main` after CI and review. Do not create interim pull requests; reserve the integration pull request for the completed M9 milestone.

## M3 — Minimal single-agent runtime

- Implement session and task lifecycle.
- Add a provider-neutral interface and one reference provider adapter.
- Add tool registry and schema validation.
- Connect model-proposed tool calls to the security engine.
- Execute only through supported constrained adapters.
- Support cancellation, bounded retries, and append-only event history.

Current state: a provider-neutral single-turn runtime and optional OpenAI Responses adapter are implemented. The adapter uses Node's standard Fetch API, injects credentials from trusted host code, defaults storeResponses to false, requires HTTPS for remote endpoints, rejects redirects and credential-bearing URLs, applies request timeouts, and parses refusal, text, function-call, truncation, and content-filter results. Function calls remain untrusted proposals and are rejected by AgentRuntime. RuntimeEventJournal now has both an in-memory implementation and SqliteRuntimeEventJournal: a dedicated SQLite store with strict metadata allowlists, global sequencing, HMAC integrity, lifecycle validation, bounded pagination, and post-restart session inspection. It does not store conversation content or resume a provider response. The expanded event-journal and runtime error tests cover persistence, lifecycle, pagination, Unicode user IDs, hidden/accessor/Proxy metadata, tampering, unexpected triggers, missing heads, path and timeout validation, provider-error preservation, and journal failure classification. A live provider test, bounded multi-turn lifecycle, durable conversation state, and runtime-to-ToolExecutor/sandbox integration remain open. The review-fix suite passed PR CI run #44 and the direct-to-main push CI run #45 on commit `6165c3b3` (Node.js 26.14.0 and Python 3.11–3.15).

Exit criteria: a maintainer-credentialed integration run verifies at least one provider; a bounded multi-turn lifecycle and durable conversation/task state are implemented with safe cancellation and recovery; every side effect is connected to ToolExecutor, policy-gated, sandboxed where required, and auditable.

## M4 — MCP and provider interoperability

- Add MCP client/server integration behind adapter interfaces.
- Track protocol version and declared capabilities.
- Add a second provider or local model adapter.
- Test authorization and failure handling across adapters.

Exit criteria: the same skill and task contract works with two distinct providers; MCP tools cannot bypass policy.

## M5 — Orchestration

- Add task graph and dependency scheduler.
- Introduce isolated workspaces for write-capable agents.
- Add bounded parallel execution, cancellation, resource budgets, and safe result integration.
- Add independent review of generated changes.

Exit criteria: parallel tasks cannot overwrite shared state silently; partial failures and retries are recoverable.

## M6 — Memory

- Add scoped memory records and provenance.
- Implement admission, retrieval, expiry, correction, and deletion.
- Start with deterministic lexical retrieval; add semantic and entity fusion only after measurement.
- Add memory poisoning and cross-scope leakage tests.

Exit criteria: retrieval is measurable, provenance is preserved, and memory cannot grant authority.

## M7 — Selective reasoning

- Add task complexity routing and bounded planning.
- Add optional candidate generation/voting or Tree of Thoughts for suitable tasks.
- Track quality, latency, token use, and cost against a direct baseline.

Exit criteria: advanced reasoning improves a defined task suite enough to justify its added cost and latency.

## M8 — Skill evaluation and evolution

- Add isolated candidate skill generation.
- Add held-out and adversarial evaluation suites.
- Add regression and cross-provider gates.
- Require human release approval for promotion.

Exit criteria: candidate promotion is reproducible, auditable, and cannot alter stable skills during ordinary execution.

## M9 — Optional integrations

- Add Muse-specific configuration and workflow adapters.
- Add CLI and desktop integrations.
- Evaluate Linux/ESP32 edge adapters separately.

Exit criteria: integrations remain optional; the core runtime works when all vendor adapters are absent.

## Release policy

A milestone is not complete because code exists. It is complete only when acceptance criteria, automated tests, documented limitations, and a reproducible build/test record are available.
