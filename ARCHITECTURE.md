# Architecture

## 1. Design objective

Open Agent Runtime provides a controlled execution environment for AI agents. It separates model inference from authority, skill packaging from execution, and task planning from side effects.

The system must remain useful with a single agent and a single provider. Multi-agent execution, Tree of Thoughts, persistent memory, skill evolution, and device adapters are capabilities layered on top—not prerequisites for the first working runtime.

## 2. Architectural boundaries

### 2.1 Skill specification and registry

Responsibilities:

- Discover and validate portable skill packages.
- Apply progressive disclosure: metadata first, full instructions only when selected, references and assets on demand.
- Track package identity, version, source, integrity metadata, and trust status.
- Compile or export compatibility views only when a target client requires them.

Initial compatibility format: the public Agent Skills directory convention. A custom `.mda` format is deferred until justified by executable requirements and a stable schema.

### 2.2 Agent runtime

Responsibilities:

- Own the execution loop and session lifecycle.
- Track task state, budgets, cancellation, deadlines, and checkpoints.
- Normalize model requests and responses through provider interfaces.
- Convert model-proposed tool calls into policy-gated execution requests.
- Persist an append-only event history sufficient for inspection and recovery.

The runtime must not treat a model response as proof that an action succeeded. Tool results and state transitions are authoritative.

### 2.3 Security engine

Responsibilities:

- Evaluate tool permissions before every invocation.
- Enforce filesystem, process, and network restrictions through OS-level isolation backends.
- Resolve secrets outside model context and inject only narrowly scoped credentials into the process that needs them.
- Require explicit approval for sensitive writes and irreversible actions.
- Record policy decisions, approvals, denials, and execution outcomes.
- Preserve provenance and trust labels for retrieved content and memory.

Security is a control plane. Providers, skills, and subagents cannot bypass it by changing prompts or tool descriptions.

### 2.4 Orchestration engine

Responsibilities:

- Represent a request as a task graph with explicit dependencies.
- Allocate isolated workspaces to agents that can modify files.
- Support bounded parallel execution, cancellation, retries, and recovery.
- Validate proposed changes before integration.
- Enforce per-agent limits for steps, tokens, time, tools, and resource consumption.

Read-only agents may share an immutable snapshot. Write-capable agents must use isolated workspaces or an equivalent transactional boundary.

### 2.5 Reasoning engine

Responsibilities:

- Route simple tasks through a low-latency single-pass path.
- Use planning, decomposition, candidate generation, or search only when task complexity and budget justify it.
- Keep reasoning strategies provider-neutral and independently testable.

Tree of Thoughts is optional and selective. It must not be the default execution strategy for simple or deterministic work.

### 2.6 Memory engine

Responsibilities:

- Store scoped, attributable memory records.
- Separate user, agent, session, and project scopes.
- Attach source provenance, timestamps, confidence, trust level, and retention policy.
- Apply admission controls before persistence.
- Combine lexical, semantic, and entity-based retrieval only when justified by measured quality.
- Support correction, expiry, deletion, and poisoning investigation.

A memory record is context, not authority. It cannot grant a permission or override current policy.

### 2.7 Evaluation and evolution engines

Evaluation provides deterministic contract tests, task-level regression suites, adversarial tests, and cross-provider comparisons.

Evolution may generate candidate skill deltas, but candidates run in isolation. A separate evaluator must compare them against a held-out suite and the current stable version. Production promotion requires an explicit release decision. Failed candidates are discarded or retained as quarantined evidence; they are never silently applied.

### 2.8 Providers and adapters

Providers normalize model APIs and expose declared capabilities. Adapters integrate external protocols and environments such as MCP, Muse, CLI tools, local inference servers, and edge devices.

An adapter must not create a privileged side channel. All tool execution still passes through the security engine and audit pipeline.

## 3. Request lifecycle

1. **Ingest:** accept a user request and create a session/task record.
2. **Classify:** determine task type, sensitivity, and required capabilities.
3. **Plan:** choose a direct path or produce a bounded task graph.
4. **Retrieve:** load only relevant skill metadata, instructions, references, and approved memory.
5. **Reason:** request model output using the selected provider adapter.
6. **Authorize:** validate each proposed tool call against identity, policy, approval, and resource budgets.
7. **Execute:** run the action through the appropriate constrained adapter/sandbox.
8. **Verify:** inspect tool results and validate expected postconditions.
9. **Persist:** append events and store only memory candidates that pass admission policy.
10. **Respond:** report verified outcomes, partial failures, and unresolved actions accurately.

## 4. Trust boundaries

| Source | Default trust | Required treatment |
|---|---|---|
| User request | Untrusted input | Parse intent; do not infer broad authority |
| Skill package | Untrusted until validated | Validate metadata, provenance, contents, and execution requirements |
| Retrieved document/webpage | Untrusted | Preserve source boundaries; defend against indirect prompt injection |
| Model output | Untrusted proposal | Schema validation and policy authorization before side effects |
| Tool output | Untrusted data | Sanitize before reuse; never treat as policy |
| Memory | Context with provenance | Admission, scope checks, expiry, and poisoning controls |
| Provider/adapter | External dependency | Capability declaration, authentication, version pinning, and audit |
| Sandbox | Enforcement boundary | Verify actual OS controls; test escape and resource limits |

## 5. Core invariants

- No tool invocation without an authorization decision.
- No sensitive write without action-specific approval.
- No secret in general model context or ordinary logs.
- No untrusted code on the host outside an enforced isolation boundary.
- No agent may expand its own permissions.
- No memory record may alter authorization policy.
- No candidate skill may replace a stable skill without passing the release gate.
- No provider-specific type may leak into provider-neutral core contracts.
- No unverified operation may be reported as successful.

## 6. Initial scope

The first working release should demonstrate one provider, a single-agent execution loop, portable skill discovery, a small tool registry, deny-by-default authorization, a constrained execution backend, event logging, and deterministic tests.

Multi-agent orchestration, advanced memory retrieval, Tree of Thoughts, automatic skill evolution, Muse-specific integration, and edge support follow only after those foundations are verifiably working.
