# Architecture

## 1. Design objective

Open Agent Runtime provides a controlled execution environment for AI agents. It separates model inference from authority, skill packaging from execution, and task planning from side effects.

The system must remain useful with a single agent and a single provider. Multi-agent execution, Tree of Thoughts, persistent memory, skill evolution, and device adapters are capabilities layered on top—not prerequisites for the first working runtime.

## 2. Architectural boundaries

### 2.1 Skill specification and registry

Discover and validate portable skill packages. Apply progressive disclosure: metadata first, full instructions only when selected, references and assets on demand. Track package identity, version, source, integrity metadata, and trust status.

The initial compatibility format is the public Agent Skills directory convention. A custom source format is deferred until justified by executable requirements and a stable schema.

### 2.2 Agent runtime

Own the execution loop and session lifecycle. Track task state, budgets, cancellation, deadlines, and checkpoints. Normalize model requests and responses through provider interfaces. Convert model-proposed tool calls into policy-gated execution requests. Persist an append-only event history sufficient for inspection and recovery.

Current implementation: AgentRuntime provides a bounded multi-turn provider/tool loop, cancellation and request budgets, policy-gated sequential ToolExecutor dispatch, metadata-only lifecycle journaling, and optional encrypted conversation/task checkpoints with recovery leases. OpenAI Responses and Anthropic Messages implement the same ModelProvider interface; their adapters keep API payloads, auth headers, response parsing, and opaque continuation blocks outside core contracts. The MCP Streamable HTTP gateway negotiates protocol era, reads server capabilities, bounds tool discovery, and creates local registrations only from a host-owned mapping and schema allowlist. Remote MCP metadata never grants tool authority.

A model response is not proof that an action succeeded. Tool results and state transitions are authoritative.

### 2.3 Security engine

Evaluate permissions before every invocation. Enforce filesystem, process, and network restrictions through OS-level isolation backends. Resolve secrets outside model context. Require explicit approval for sensitive writes. Record decisions and outcomes. Preserve provenance and trust labels.

Current implementation: src/core/security/policy.ts provides default-deny authorization and immutable authorizedAction snapshots. ToolRegistry compiles host-owned JSON Schema contracts. ToolExecutor validates detached arguments, authorizes immediately before dispatch, writes metadata-only audit events, and invokes only registered host handlers. SqliteRuntimeStore provides durable parameter-bound approvals and HMAC-chained audit with external keys and atomic single-use consumption. LinuxBubblewrapSandbox provides process isolation through Bubblewrap namespaces and delegated cgroup-v2 CPU, memory, and process limits. It exposes read-only input and /usr and only bounded writable tmpfs. It attaches an architecture-checked cBPF seccomp deny filter on x86_64 and AArch64, but this is not a per-executable syscall allowlist and still requires dedicated end-to-end runner validation. It does not export generated artifacts. All other OS backends are unsupported.

### 2.4 Orchestration engine

Represent requests as validated task DAGs. The current TaskGraphScheduler bounds concurrency, runtime, input/output bytes, attempts, and cancellation. It allocates a private workspace per attempt through a host-only resolver; downstream nodes receive outputs only after independent review and optional host-controlled promotion. Retry decisions are host-owned and disabled by default. SqliteTaskGraphJournal authenticates append-only lifecycle metadata using an external HMAC key. The scheduler currently runs in one process and does not yet reconstruct encrypted node outputs after process restart or coordinate distributed workers.

### 2.5 Reasoning engine

Route simple tasks through a low-latency single-pass path. Use planning, decomposition, candidate generation, or search only when task complexity and budget justify it. Tree of Thoughts is optional and selective.

### 2.6 Memory engine

SqliteScopedMemoryStore provides owner-, agent-, session-, and project-scoped encrypted memory. Content and tags use AES-256-GCM with metadata-bound authentication; a separate external HMAC key authenticates append-only admission, correction, expiry, and deletion history. Retrieval requires explicit scope filters and uses deterministic lexical ranking with provenance, trust, confidence, and version data. Memory is untrusted reference data and cannot grant permissions or change policy. Semantic/entity fusion and benchmark-led poisoning evaluation remain open.

### 2.7 Evaluation and evolution engines

Evaluation provides deterministic contract tests, task-level regression suites, adversarial tests, and cross-provider comparisons.

Evolution may generate candidate skill deltas, but candidates run in isolation. A separate evaluator compares them against held-out suites and the current stable version. Production promotion requires an explicit release decision.

### 2.8 Providers and adapters

Providers normalize model APIs and expose declared capabilities. OpenAI Responses and Anthropic Messages are the first two provider adapters and both implement the same ModelProvider contract. The MCP Streamable HTTP adapter discovers remote tools but only host-configured bindings are exposed through ToolRegistry. Muse, CLI, local inference, and edge adapters remain optional integrations. An adapter must not create a privileged side channel. All tool execution passes through the security engine and audit pipeline.

## 3. Request lifecycle

1. Ingest request and create session/task record.
2. Classify task type, sensitivity, and required capabilities.
3. Plan a direct path or bounded task graph.
4. Retrieve relevant skill metadata, instructions, references, and approved memory.
5. Request model output through the selected provider.
6. Authorize every proposed tool call.
7. Execute through an approved constrained adapter or sandbox.
8. Verify tool results and expected postconditions.
9. Persist audit events and admitted memory candidates.
10. Report verified outcomes and unresolved actions.

## 4. Core invariants

- No tool invocation without an authorization decision.
- No sensitive write without action-specific approval.
- No secret in general model context or ordinary logs.
- No untrusted code on the host outside an enforced isolation boundary.
- No agent may expand its own permissions.
- No memory record may alter authorization policy.
- No skill candidate may replace stable production instructions without release gates.
- No provider-specific type may leak into provider-neutral core contracts.
- No unverified operation may be reported as successful.

## 5. Runtime baseline

- Node.js 26.14.0 LTS.
- TypeScript 7.0.2 with strict type checking.
- ESM source and Node's stable TypeScript type stripping using erasable syntax only.
- Python for repository tooling and portable skill scripts.
- Provider, MCP, operating-system sandbox, and edge SDKs behind explicit adapters.

## 6. Initial scope

The first working release demonstrates one provider, a single-agent execution loop, portable skill discovery, a small tool registry, deny-by-default authorization, a constrained execution backend, event logging, and deterministic tests.

Multi-agent orchestration, advanced memory retrieval, Tree of Thoughts, automatic skill evolution, Muse integration, and edge support follow only after those foundations work.
