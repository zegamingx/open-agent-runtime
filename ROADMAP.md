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

Current state: Python validator and nineteen unit tests pass in remote CI. Two example skill packages pass. Optional license, compatibility, metadata, and allowed-tools fields receive type checks. Additional resource directories are allowed. M1 CI now passes on Python 3.11, 3.12, 3.13, 3.14, and stable Python 3.15; the latest full matrix passed in push CI run #46.

Exit criteria: conformance tests pass in CI; invalid packages fail closed; examples validate; behavior is reviewed against the upstream specification.

## M2 — Security policy and execution boundary

- Define tool identity, permission scopes, policy decisions, and approval objects.
- Implement deny-by-default tool/action authorization.
- Require exact parameter-bound approvals for sensitive writes.
- Prevent approval replay and expiry bypass.
- Add a constrained process execution backend for the first supported OS.
- Enforce working-directory, filesystem, network, time, and resource limits where supported.
- Add durable audit records and secret redaction.

Current state: the default-deny policy engine returns immutable authorizedAction snapshots. Host-owned ToolRegistry/ToolExecutor validate strict JSON Schemas and dispatch trusted handlers. SqliteRuntimeStore supplies durable parameter-bound approvals and HMAC-chained metadata audit using separate external keys and atomic SQLite consumption. Optional ExternalAuditCheckpointStore binds the audit sequence/head hash to a host-owned monotonic store outside the SQLite backup domain; append verifies before and after the local commit, and rollback or checkpoint loss fails closed. The Linux Bubblewrap backend plus delegated cgroup-v2 limits runs a host-allowlisted executable under user/PID/IPC/network/UTS/cgroup namespaces, with read-only input and /usr mounts, bounded tmpfs, memory/CPU/process quotas, RLIMITs, timeout/abort, and bounded output. A host-only adapter maps one registered executable to the sandbox; model output controls argv only. The backend refuses to run unless Bubblewrap 0.12.0+, required kernel namespace support, and a delegated cpu/memory/pids cgroup subtree are available. Each invocation now passes an architecture-checked cBPF seccomp deny filter to Bubblewrap through an inherited descriptor; x86_64 and AArch64 are supported and unknown ABIs fail closed. The filter denies namespace/mount changes, process inspection/injection, kernel module and kexec operations, BPF, perf events, keyring operations, userfaultfd, io_uring setup, and mount API entry points. It is an attack-surface reduction denylist, not a complete per-tool syscall allowlist. Remaining M2 gaps: end-to-end sandbox tests on a dedicated delegated Linux runner, Windows/macOS isolation backends, and file-artifact promotion. External audit rollback anchoring is implemented as an opt-in host-owned interface; a production deployment must supply and operate the monotonic checkpoint backend. M2 remains open.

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

Current state: AgentRuntime supports a bounded provider/tool loop. Host-registered schemas are exposed through provider-neutral definitions; proposals are normalized as immutable JSON snapshots and dispatched sequentially only through ToolExecutor. The executor retains schema validation, default-deny policy, exact-parameter approval, and write-ahead/completion audit. A host-only approval resolver may return an existing token after authenticated approval; model output cannot supply one. Provider turns, total calls, calls per turn, argument bytes, accumulated context, and cumulative assistant output are bounded. Tool results are untrusted context; handler/audit failures with uncertain outcomes terminate the run to prevent blind retry. The OpenAI Responses adapter replays complete prior output items, including reasoning items, for stateless store=false continuation and sends function_call_output items correlated by call_id. SqliteRuntimeEventJournal permits repeated provider request/response cycles while keeping tool details in the separate authenticated audit store. SqliteConversationStore provides separately encrypted conversation/task checkpoints, AES-256-GCM row authentication, owner-bound records, atomic dual-row revision checkpoints, and recovery task inspection. AgentRuntime now optionally writes encrypted checkpoints before provider requests, before each tool dispatch, after each tool result, and at terminal outcomes. Interrupted and needs-attention tasks are discoverable by owner scope. An uncertain in-flight tool dispatch is never replayed when authorization may have crossed the side-effect boundary. AgentRuntime now exposes `resumeTask`: provider-pending and tool-pending checkpoints resume from encrypted messages and the persisted next-tool index; tool-dispatching resumes only after a verified audit read shows no authorization event, reusing the original request ID. A revision-checked encrypted recovery lease prevents competing recovery claims, and SqliteRuntimeStore accepts only one write-ahead authorization per request ID so a race with an older process cannot execute the same request twice. awaiting-provider requires explicit `retryProvider: true` because a retry can duplicate provider cost. Authorization without a durable result, unverified audit, inconsistent checkpoint, or uncertain execution remains manual reconciliation. Provider live integration verification remains open.

Exit criteria: a maintainer-credentialed integration run verifies at least one provider; a bounded multi-turn lifecycle and durable conversation/task state are implemented with safe cancellation and recovery; every side effect is connected to ToolExecutor, policy-gated, sandboxed where required, and auditable.

## M4 — MCP and provider interoperability

- Add MCP client/server integration behind adapter interfaces.
- Track protocol version and declared capabilities.
- Add a second provider or local model adapter.
- Test authorization and failure handling across adapters.

Current implementation: OpenAI Responses and Anthropic Messages adapters implement the same ModelProvider contract, including normalized tool proposals, cancellation, bounded requests, provider-specific continuation replay, and credential-safe error surfaces. Adapter-level mock tests cover tool proposals and stateless continuation; a shared AgentRuntime contract test runs the same request through both adapters. The MCP gateway uses the exact-pinned v2 `@modelcontextprotocol/client` SDK, negotiates modern 2026-07-28 or legacy protocol behavior, reads server version/capabilities/instructions, and bounds paginated tool discovery. Only explicit host-configured bindings become local ToolRegistry registrations; remote schemas are not trusted as policy, unknown tools remain unavailable, and every call still passes through ToolExecutor. Mock gateway tests cover pagination, missing/duplicate tools, protocol-era metadata, shutdown, and policy-gated dispatch. Live provider credentials and a live MCP server are not used by CI; operational verification remains outstanding. M4 is implemented at adapter and contract-test level, with remote CI pending.

Exit criteria: the same skill and task contract works with two distinct providers; MCP tools cannot bypass policy.

## M5 — Orchestration

- Add task graph and dependency scheduler.
- Introduce isolated workspaces for write-capable agents.
- Add bounded parallel execution, cancellation, resource budgets, and safe result integration.
- Add independent review of generated changes.

Current implementation: validateTaskGraph rejects duplicate/unknown dependencies, self-dependencies, malformed IDs, oversized inputs, and cycles before any task starts. TaskGraphScheduler executes ready DAG nodes with bounded parallelism and total runtime/output budgets, immutable JSON input/output snapshots, per-node attempt ceilings, cancellation, and fail-fast behavior. Each attempt receives a scheduler-issued opaque workspace ID; the authenticated `node.started` event is durably written before the host creates the private 0700 directory, closing the crash window between directory creation and journaling. Only the opaque workspace ID reaches task code. Candidate outputs are withheld from dependants until an independent reviewer approves them and any requested host-owned promotion completes. Retries remain disabled unless the trusted host explicitly opts in; uncertain promotion, cleanup, lease loss, and journal outcomes become needs-attention. `SqliteTaskGraphJournal` retains the metadata-only HMAC chain and, when configured with a separate external 256-bit `recoveryEncryptionKey`, also stores immutable AES-256-GCM encrypted graph snapshots and node output checkpoints. The graph/output digests are bound to authenticated lifecycle events; output bytes and event rows commit atomically. An HMAC-authenticated lease row uses monotonically increasing fencing tokens and is renewed while the scheduler is active. `TaskGraphScheduler.resume(graphId)` claims an expired lease, restores completed outputs, cleans the previous attempt's opaque workspace through the trusted workspace manager, and resumes only pending nodes whose dependencies completed. A node that was running at process loss is marked needs-attention and its dependants remain blocked; uncertain side effects are never automatically replayed. Tests cover process-restart recovery, output confidentiality, wrong-key and tamper detection, active-lease conflicts, stale-writer fencing, workspace orphan cleanup, and safe continuation of independent work. This is single-host, shared-local-SQLite, cross-process recovery—not a distributed multi-host scheduler. M5's durable implementation is in place; operational closure still requires deployment evidence and host-specific reconciliation for uncertain external side effects.

Exit criteria: parallel tasks cannot overwrite shared state silently; partial failures and retries are recoverable.

## M6 — Memory

- Add scoped memory records and provenance.
- Implement admission, retrieval, expiry, correction, and deletion.
- Start with deterministic lexical retrieval; add semantic and entity fusion only after measurement.
- Add memory poisoning and cross-scope leakage tests.

Current implementation: SqliteScopedMemoryStore persists user-, agent-, session-, and project-scoped records with exact owner/agent/scope filters. Memory content and tags are encrypted with AES-256-GCM and metadata is authenticated as associated data; encryption and audit keys are distinct external host keys and are never stored in the database. A separate append-only HMAC audit chain records admission, correction, deletion, and expiry, and authenticates the live record set to detect row insertion/removal or audit/index tampering. Admission requires an explicit host actor and provenance; low-confidence model-inferred candidates fail a configurable threshold. Retrieval excludes expired records and applies deterministic lexical ranking, returning provenance/trust/confidence/version metadata. Correction is optimistic-versioned and cannot resurrect expired records; deletion is owner/agent-bound; expiry purge is audited. Tests cover encryption at rest, restart, cross-owner/agent/scope isolation, ranking, expiry, correction/deletion, weak inferred candidates, and database tampering. Semantic/entity retrieval and explicit anti-poisoning evaluation datasets remain future work until a measured retrieval benchmark exists.

Exit criteria: retrieval is measurable, provenance is preserved, and memory cannot grant authority.

## M7 — Selective reasoning

- Add task complexity routing and bounded planning.
- Add optional candidate generation/voting or Tree of Thoughts for suitable tasks.
- Track quality, latency, token use, and cost against a direct baseline.

Current implementation: `ReasoningRouter` selects direct execution, bounded sequential planning, or candidate voting from host-derived complexity signals. Every route has input/output, aggregate token, cost, and wall-clock budgets; provider/model implementations are injected behind a vendor-neutral engine contract, and caller cancellation propagates to every stage. Candidate scores are bounded and ties preserve candidate order. `compareReasoningMetrics` requires paired task IDs and reports quality gain alongside latency, token, and cost ratios without claiming a win when the measured task sets differ. Unit tests cover routing boundaries, plan/candidate limits, aggregate budgets, cancellation, and paired metric comparison. M7 remains open until a reproducible held-out task suite demonstrates a quality gain that justifies the measured latency and cost; mock-engine tests are contract tests, not model-quality evidence.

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

Current implementation: Muse workflow profiles are versioned, validated, and delegated through the existing AgentRuntime without introducing a Muse SDK dependency. The CLI adapter has a strict argument grammar and cannot execute shell commands. The desktop bridge uses a versioned request/response envelope, strict field allowlisting, sanitized errors, and omits internal provider transcripts. Linux edge support includes a real Unix-domain socket transport with private path/permission checks, length framing, timeout, and cancellation. ESP32 edge support includes a bounded serial transport contract that reassembles partial frames, serializes requests, and leaves serial-port lifecycle to the host. Both edge profiles negotiate a restricted text-generation capability set; arbitrary shell/tool execution is not part of the protocol. The MCP SDK has been moved to an optional dependency and is dynamically loaded only when the default MCP factory is used, so importing and using the core does not load vendor SDKs. CI exercises CLI/Muse/desktop contracts, a local Unix socket exchange, an ESP32 serial-port fake, protocol limits, and optional provider boundaries. Physical ESP32 testing and host-specific Muse/desktop packaging remain deployment responsibilities; no hardware or desktop application is bundled into the portable runtime.

Exit criteria: integrations remain optional; the core runtime works when all vendor adapters are absent.

## Release policy

A milestone is not complete because code exists. It is complete only when acceptance criteria, automated tests, documented limitations, and a reproducible build/test record are available.
