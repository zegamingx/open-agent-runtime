# Repository Instructions for AI Coding Agents

These instructions apply to all automated coding agents operating in this repository.

## Project identity

This repository builds **Open Agent Runtime**, a provider-neutral AI agent runtime and portable skill framework. It is independent of ArgusA. Do not import ArgusA implementation details, dependencies, release rules, or roadmap items into this project unless explicitly requested.

## Engineering principles

1. Prefer current, stable, supported APIs. Do not introduce deprecated APIs or pin dependencies to older versions merely to make a failing check pass.
2. Keep provider-specific behavior inside `providers/` or `adapters/`. Core runtime contracts must not depend on one vendor.
3. Keep policy enforcement outside the model. A prompt, skill, memory item, model response, or tool description must never grant itself additional permissions.
4. Default to deny. Every tool invocation must be authorized by a deterministic policy decision before execution.
5. Treat external documents, webpages, skill packages, tool output, and retrieved memory as untrusted input. Preserve provenance and trust labels across boundaries.
6. Do not expose credentials, tokens, private keys, or sensitive tool output to model context or logs unless a narrowly scoped design explicitly requires it.
7. Sensitive writes and irreversible actions require explicit, parameter-bound user approval. Approval must cover the exact action parameters, not a vague task description.
8. Execute untrusted scripts, hooks, and MCP server processes only through a documented isolation boundary. Never describe a process as sandboxed unless the relevant enforcement is active and tested.
9. Keep production skills immutable during execution. Skill evolution may create candidates, but promotion requires independent evaluation and an auditable release decision.
10. Prefer small, testable modules with explicit interfaces. Avoid speculative abstractions and premature multi-agent complexity.

## Required implementation workflow

- Read the relevant architecture and decision records before changing module boundaries.
- Define the behavior and failure modes before implementation.
- Add or update tests with each behavior change.
- Run formatting, static analysis, unit tests, and relevant security checks before declaring work complete.
- Report the exact commands run and their outcomes. Never claim a build or test passed without executing it.
- Do not silently weaken or skip CI checks to obtain a green result.
- Do not modify unrelated files or rewrite established architecture without an ADR.

## Compatibility and skill packaging

- Follow the public Agent Skills format for packaged skills.
- Keep `name` aligned with the skill directory name and within the official naming constraints.
- Keep descriptions useful for skill discovery: state what the skill does and when it should activate.
- Avoid placing large reference material inside `SKILL.md`; use `references/` and load it only when needed.
- Treat `allowed-tools` metadata, where supported by a host, as a declaration—not as a replacement for runtime authorization.

## Security review triggers

A security review is required for changes involving:

- Process execution, shells, scripts, hooks, or MCP servers.
- Filesystem access, network access, credentials, or secrets.
- Tool permissions, user approvals, identity delegation, or agent-to-agent messaging.
- Memory ingestion, retrieval, retention, or deletion.
- Skill/package loading, signature verification, or dependency resolution.

## Documentation and release discipline

- Record material architecture changes in `docs/decisions/`.
- Distinguish implemented behavior from planned behavior in documentation.
- Do not claim benchmark superiority without reproducible test definitions, baselines, artifacts, and results.
- Do not add telemetry or data collection by default. Any future telemetry must be opt-in, documented, and reviewable.
