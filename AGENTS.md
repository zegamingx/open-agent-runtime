# Repository Instructions for AI Coding Agents

These instructions apply to all automated coding agents operating in this repository.

## Project identity

This repository builds Open Agent Runtime, a provider-neutral AI agent runtime and portable skill framework. It is independent of ArgusA. Do not import ArgusA implementation details, dependencies, release rules, or roadmap items into this project unless explicitly requested.

## Runtime baseline

- Supported runtime: Node.js 26.14.0 LTS (26.x line).
- Runtime language: TypeScript 7.0.2, ESM.
- Runtime source must use erasable TypeScript syntax compatible with Node's built-in type stripping. Do not use enums, parameter properties, namespaces, decorators, or compiler-only transforms.
- Keep explicit .ts import extensions and strict type checking in tsconfig.json.
- Python is for repository maintenance tooling and portable skill scripts, not the core runtime.
- Keep provider and MCP SDK dependencies behind adapters.

## Engineering principles

1. Prefer current, stable, supported APIs. Do not introduce deprecated APIs or pin dependencies to older versions merely to make a failing check pass.
2. Keep provider-specific behavior inside providers/ or adapters/. Core runtime contracts must not depend on one vendor.
3. Keep policy enforcement outside the model. Prompts, skills, memory, model responses, and tool descriptions never grant permissions.
4. Default to deny. Every tool invocation must be authorized by a deterministic policy decision before execution.
5. A downstream executor must use the immutable authorizedAction snapshot returned by a successful policy decision. Never dispatch from the original mutable model argument object.
6. Register tool schemas and handlers only from trusted host code. Linux child-process execution must use LinuxBubblewrapSandbox through a host-bound executable and host-resolved immutable input workspace ID. Never fall back to an unsandboxed shell, skill script, hook, or MCP child process.
7. Treat external documents, webpages, skill packages, tool output, and retrieved memory as untrusted input. Preserve provenance and trust labels.
8. Keep secrets outside model context and ordinary logs. Approval/audit HMAC keys must be provided by a host keystore or external secret manager and must not be stored beside the SQLite database.
9. Sensitive writes and irreversible actions require explicit, parameter-bound approval.
10. Keep production skills immutable during execution. Skill evolution creates candidates; promotion requires independent evaluation and an auditable release decision.
11. Use durable, transactional storage for approval consumption and audit events. Never weaken atomicity or audit failure semantics to make a test pass.
12. Prefer small, testable modules with explicit interfaces. Avoid speculative abstractions and premature multi-agent complexity.

## Required implementation workflow

- Read the relevant architecture and decision records before changing module boundaries.
- Define behavior and failure modes before implementation.
- Add or update tests with each behavior change.
- Run TypeScript type checking, runtime tests, Python unit tests, skill validation, and relevant security checks before declaring work complete.
- Report exact commands and outcomes. Never claim a build or test passed without executing it.
- Do not silently weaken or skip CI checks to obtain a green result.
- Do not modify unrelated files or rewrite established architecture without an ADR.
- Keep dependencies exact-pinned; commit the package-manager lockfile when the dependency graph is established or changed.

## Compatibility and skill packaging

- Follow the public Agent Skills format for packaged skills.
- Keep name aligned with the skill directory name and within the official naming constraints.
- Keep descriptions useful for skill discovery: state what the skill does and when it should activate.
- Move long reference material into references/ and load it only when needed.
- Treat allowed-tools metadata, where supported by a host, as a declaration—not as runtime authorization.

## Security review triggers

A security review is required for changes involving process execution, shells, scripts, hooks, MCP servers, filesystem/network access, credentials, tool permissions, approvals, identity delegation, agent messaging, memory, or package loading.

## Documentation and release discipline

- Record material architecture changes in docs/decisions/.
- Distinguish implemented behavior from planned behavior in documentation.
- Do not claim benchmark superiority without reproducible test definitions, baselines, artifacts, and results.
- Do not add telemetry or data collection by default. Any future telemetry must be opt-in, documented, and reviewable.
