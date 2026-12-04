# Open Agent Runtime

**A provider-neutral foundation for portable AI skills, controlled tool execution, and auditable agent orchestration.**

> Project status: the provider-neutral bounded runtime now has OpenAI Responses and Anthropic Messages adapters; an MCP Streamable HTTP gateway is implemented with host-owned tool bindings. Security, orchestration, memory, reasoning, skill evolution, and optional platform integrations remain prototype milestones. OAR is not production-ready.

Open Agent Runtime (OAR) is an independent project direction for building AI agents without binding skills, execution policy, memory, or orchestration to one model vendor.

The project takes the uploaded Arsitektur Skill Agen Muse AI blueprint as its initial product direction. It deliberately separates durable architectural ideas from vendor-specific claims and experimental research components.

## Project goals

- Portable skills based on the open Agent Skills directory format.
- Provider-neutral runtime behind explicit model adapters.
- Security enforced outside model-generated instructions.
- Auditable orchestration, task state, tool calls, and approvals.
- Scoped, attributable memory with admission and retrieval controls.
- Measured skill evolution with isolated candidates and independent evaluation.
- Optional MCP, Muse, local model, CLI, and edge integrations.

## Architecture

| Layer | Responsibility |
|---|---|
| specs/ | Contracts and schemas for skills, tools, policy, and agent messages |
| src/runtime/ | Agent execution loop, sessions, task state, cancellation, and persistence |
| src/core/security/ | Permission checks, approvals, sandbox policy, secrets, and audit |
| src/core/orchestrator/ | Task graph, bounded dependency scheduler, isolated workspaces, review gates, lifecycle journal, and recovery |
| src/core/reasoning/ | Planning and optional advanced reasoning |
| src/core/memory/ | Scoped memory admission, storage, retrieval, and provenance |
| src/core/evaluation/ | Deterministic checks, model-based evaluation, and regression suites |
| src/core/evolution/ | Isolated candidate generation and gated skill promotion |
| src/providers/ | Model-provider adapters and capability normalization |
| src/adapters/ | MCP, Muse, CLI, and edge integrations |
| src/sandbox/ | Platform-specific constrained execution backends |
| tools/ | Python repository tooling and skill package validation |

## Skill compatibility

A skill is a directory containing SKILL.md with YAML frontmatter (name and description) and Markdown instructions. Standard optional directories include scripts/, references/, and assets/. Other resources are allowed; the package format is not a closed directory allowlist.

The validator checks required and optional metadata types, duplicate YAML keys, name/directory consistency, path traversal, unsafe link schemes, symlinks, case-insensitive path collisions throughout the package, and the repository's 500-line SKILL.md limit.

Run the skill tooling:

    python -m pip install -r tools/requirements.txt
    python -m unittest discover -s tests -v
    python tools/validate_skills.py examples/skills

## Runtime stack

- Node.js 26.14.0 LTS is the supported runtime baseline.
- TypeScript 7.0.2 is the strict type-checking toolchain.
- Runtime source uses ESM and Node's stable TypeScript type stripping. Keep source syntax erasable and run static type checking separately.
- Python 3.11–3.15 is used for repository tooling and portable skill scripts; CI tests every actively maintained stable minor line in that range. Python 3.16 remains prerelease and is not part of the stable matrix.
- Provider and MCP SDKs belong behind adapters, not in core contracts.
- The MCP client integration uses the exact-pinned `@modelcontextprotocol/client` 2.4.0 v2 SDK; core provider contracts remain vendor-neutral.

See docs/decisions/0007-typescript-runtime.md for the language decision and trade-offs.

## Delivery workflow

Until M9 is complete, validated milestone work lands directly on `main` after CI and review. Interim pull requests are not used; the integration pull request is reserved for the completed M9 milestone.

## Runtime development

Install the exact-pinned TypeScript compiler dependency with npm, then run:

    npm install
    npm run typecheck
    npm test

The runtime requires Node.js 26.14.0 or newer within the 26.x LTS line. Type stripping does not perform static type checking. Python tooling targets stable CPython 3.11–3.15; Python 3.10 reached end of life in October 2026, and Python 3.16 is not used as a stable CI target.

## Runtime and security prototypes

The TypeScript runtime provides a provider-neutral bounded tool loop, cancellation propagation, cumulative input/output/context budgets, host-derived tool definitions, a metadata-only lifecycle journal, and optional integration with the AES-256-GCM conversation/task checkpoint store. When enabled, it persists encrypted messages and task state before provider requests, before each tool dispatch, after tool results, and at terminal outcomes. Uncertain in-flight tool dispatches are exposed as needs-attention and are never automatically replayed; host-directed resume remains in progress. The exported `assessTaskRecovery` function classifies persisted phases against a verified HMAC audit chain: it permits pre-dispatch recovery, distinguishes provider retries, and requires manual reconciliation once authorization may have crossed the side-effect boundary. InMemoryEventJournal is the zero-dependency option; SqliteRuntimeEventJournal provides durable, globally sequenced, HMAC-chained metadata with lifecycle validation and restart inspection. It deliberately does not persist prompts, model output, tool arguments, or conversation transcripts, and it cannot resume a provider response. Journal failures use a distinct JOURNAL_FAILURE code so storage faults are not mislabeled as provider failures. The OpenAI Responses and Anthropic Messages adapters use the standard Fetch API, keep credentials in host configuration, enforce HTTPS for remote endpoints, apply bounded timeouts and cancellation, normalize tool proposals to the common provider contract, and preserve opaque provider continuation blocks for stateless multi-turn requests. The MCP Streamable HTTP gateway uses the v2 SDK with automatic protocol-era negotiation, bounded paginated discovery, and server capability metadata. Only explicit host allowlist bindings become ToolRegistry registrations; remote server schemas never grant authority, and MCP tool invocations still pass through ToolExecutor policy, approval, and audit. Provider function calls remain untrusted proposals. When a host explicitly supplies ToolExecutor, the runtime dispatches them sequentially through strict schema validation, default-deny policy, parameter-bound approval, and write-ahead/completion audit; without an executor, calls fail closed. Host-issued approval references can only be resolved through a host callback. Tool results are treated as untrusted context, and uncertain execution outcomes stop the run instead of inviting an automatic retry.

The orchestration runtime validates task DAGs before execution, runs ready nodes with bounded concurrency and resource budgets, creates private per-attempt workspaces, and exposes only scheduler-issued opaque workspace IDs outside the host manager. Every candidate output must pass an independent reviewer before dependants can consume it; promotion is a separate host-owned callback. Retries are disabled unless a host policy explicitly opts in. SQLiteTaskGraphJournal supports both a metadata-only HMAC audit mode and an optional durable recovery mode: provide a distinct external 256-bit `recoveryEncryptionKey` to persist immutable graph snapshots and node outputs with AES-256-GCM. Recovery mode uses authenticated, renewable leases with fencing tokens and `TaskGraphScheduler.resume(graphId)` to restore completed dependencies and continue safe pending nodes after a process restart. Nodes interrupted while running are marked needs-attention, their orphaned workspaces are handed to the trusted workspace manager for cleanup, and their dependants are blocked; uncertain execution side effects are never automatically replayed. Recovery requires the journal and encryption keys to survive process restarts and is designed for processes sharing one local SQLite database on a host, not a multi-host cluster.
The scoped memory prototype persists user-, agent-, session-, and project-bound records in SQLite. Memory content and tags are encrypted with AES-256-GCM using an external encryption key; a separate external HMAC key authenticates append-only admission/correction/deletion history and the live record set. Retrieval requires explicit owner, agent, and scope filters, excludes expired records, applies deterministic lexical ranking, and returns source provenance, trust labels, confidence, and version metadata. Corrections use optimistic version checks; deletion is owner/agent-bound; expired records can be purged with an audit event. Low-confidence model-inferred candidates are rejected by the host admission threshold. Memory is data only: it does not carry tool capabilities, permissions, policy decisions, or executable instructions.

The policy engine provides default-deny tool/action registration, capability matching, parameter-bound approvals, and immutable authorizedAction snapshots. ToolRegistry compiles strict host-owned JSON Schemas; ToolExecutor dispatches only host-registered handlers. SqliteRuntimeStore persists parameter-bound approvals and HMAC-chained metadata audit with separate external keys and atomic single-use consumption. An optional ExternalAuditCheckpointStore anchors the event sequence and head hash outside SQLite; append verifies the anchor before and after the transaction, so a stale restored database fails before write-ahead dispatch. LinuxBubblewrapSandbox runs host-allowlisted executables using isolated user/PID/IPC/network/UTS/cgroup namespaces, read-only input and /usr mounts, bounded tmpfs, per-run cgroup-v2 CPU/memory/process limits, RLIMITs, wall-clock timeout, and bounded output. It requires a host-delegated cgroup-v2 subtree and Bubblewrap 0.12.0+; it fails closed when any prerequisite is unavailable. The Linux backend now attaches an architecture-checked cBPF seccomp deny filter to x86_64 and AArch64 executions; this reduces kernel attack surface but is not a complete syscall allowlist. File-artifact export and Windows/macOS sandbox backends remain future work. An external monotonic audit checkpoint is still needed to detect restoration of an older valid database backup. See SECURITY.md, docs/security/tool-policy-v1.md, docs/security/tool-executor-v1.md, docs/security/sqlite-runtime-store-v1.md, docs/security/linux-bubblewrap-sandbox-v1.md, ADR-0008 through ADR-0014, docs/security/sqlite-runtime-event-journal-v1.md, and docs/providers/openai-responses.md.

## Git object format

The GitHub repository uses SHA-256 as its native Git object format. Its commit and tree identifiers are 64 hexadecimal characters. This format is fixed for the lifetime of the repository; do not recreate the local repository with SHA-1 or force-push a differently formatted history.

Use git clone https://github.com/zegamingx/open-agent-runtime.git to create a local working copy. A clone inherits the remote object format. Use Git 2.30 or newer and Git tooling that supports SHA-256 repositories. GitHub documents its SHA-256 repository option as preview, so compatibility of external clients and integrations must be verified.

See docs/decisions/0006-git-object-format.md.

## Development status

| Milestone | State | Evidence |
|---|---|---|
| M0 — Repository and architecture | Published; license remains undecided | Public SHA-256 repository; ADR-0007 selects TypeScript 7.0.2 and Node.js 26.14.0 |
| M1 — Skill package contract | Implemented; CI matrix targets Python 3.11–3.15 | 19 unit tests and two example skill packages; all five Python versions passed PR CI run #29 |
| M2 — Security control plane | Durable approval/audit with optional external anti-rollback anchor; milestone open | SQLite atomic approvals, HMAC audit plus host-owned ExternalAuditCheckpointStore, Bubblewrap namespaces, cgroup-v2 limits, seccomp and bounded output; delegated Linux-runner verification and file-artifact promotion remain open |
| M3 — Single-agent runtime | Bounded provider/tool loop and encrypted task recovery prototype implemented; milestone open | Provider-neutral tool definitions, sequential policy-gated dispatch, bounded budgets, encrypted conversation/task checkpoints, revision-claimed recovery, audit-fenced tool redispatch, explicit provider retry, live provider verification, and production sandbox proof remain open |
| M4 — Provider and MCP interoperability | Implemented prototype; remote CI pending | OpenAI/Anthropic adapters share AgentRuntime contract; MCP v2 gateway discovers capabilities and emits only host-allowlisted ToolRegistry registrations; mock integration tests cover both providers and policy-gated MCP dispatch |
| M5 — Orchestration | Durable single-host cross-process recovery implemented; deployment acceptance remains open | Encrypted graph/output checkpoints, authenticated leases/fencing, `resume(graphId)`, conservative interrupted-node reconciliation, private workspace cleanup, restart/tamper tests |
| M6 — Scoped memory | Encrypted local storage and deterministic retrieval prototype implemented; CI pending | AES-256-GCM payload encryption, external HMAC audit chain, owner/agent/scope isolation, provenance, expiry, versioned correction/deletion, lexical retrieval and tamper tests |
| M7 — Selective reasoning | Implemented prototype; quality gate open | Host-derived routing, bounded direct/plan/vote, cancellation, aggregate budgets, paired metrics; real-provider held-out benchmark required |
| M8 — Skill evaluation and evolution | Implemented prototype; operational release gate open | Immutable candidates, cross-provider held-out/adversarial/regression suites, report digests, encrypted SQLite persistence, HMAC audit, single-use human-approved promotion |
| M9 — Optional integrations | Adapter contracts implemented; deployment-specific wiring remains | Muse workflow adapter, strict CLI, desktop bridge, Linux Unix socket, ESP32 serial port, and lazy optional MCP SDK |

Milestones close only when acceptance criteria and remote CI evidence pass. No runtime behavior is implemented merely because it appears in an architecture document.

## Primary references

- Agent Skills specification: https://agentskills.io/specification
- Agent Skills reference repository: https://github.com/agentskills/agentskills
- OWASP Top 10 for Agentic Applications 2026: https://genai.owasp.org/top-10-for-agentic-applications-2026/
- Model Context Protocol specification: https://modelcontextprotocol.io/specification/2026-07-28
- MCP TypeScript SDK: https://github.com/modelcontextprotocol/typescript-sdk
- Node.js releases: https://nodejs.org/en/download/current/
- TypeScript: https://www.npmjs.com/package/typescript
- OpenAI Responses API: https://developers.openai.com/api/reference/resources/responses/methods/create
- Anthropic Messages API: https://platform.claude.com/docs/en/api/messages/create
- MCP TypeScript SDK v2: https://github.com/modelcontextprotocol/typescript-sdk

## License

No license has been selected yet. Until a license is added, do not assume that this repository grants permission to redistribute or use its contents beyond applicable law.
