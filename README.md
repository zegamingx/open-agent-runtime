# Open Agent Runtime

**A provider-neutral foundation for portable AI skills, controlled tool execution, and auditable agent orchestration.**

> **Project status:** M0 architecture bootstrap with the first M1 skill-package validator implemented. The agent runtime is not implemented and this project is not production-ready.

Open Agent Runtime (OAR) is an independent open-source project direction for building AI agents without binding skills, execution policy, memory, or orchestration to one model vendor.

> **Project boundary:** OAR is separate from ArgusA. ArgusA development is paused. Do not copy ArgusA code, dependencies, build configuration, release workflow, roadmap, or project tasks into OAR unless the maintainer explicitly changes this boundary.

The project takes the uploaded *Arsitektur Skill Agen Muse AI* blueprint as its initial product direction. It deliberately separates durable architectural ideas from vendor-specific claims and experimental research components.

## Project goals

- **Portable skills:** use the open Agent Skills directory format as the compatibility baseline.
- **Provider-neutral runtime:** isolate model-specific APIs behind explicit provider adapters.
- **Secure execution:** enforce permissions and isolation outside model-generated instructions.
- **Auditable orchestration:** make task state, tool calls, approvals, and agent hand-offs inspectable.
- **Reliable memory:** retain scoped, attributable information with admission and retrieval controls.
- **Measured evolution:** evaluate proposed skill changes before they can replace a known-good version.
- **Optional integrations:** support MCP, Muse, local models, CLI environments, and edge targets as adapters—not as architectural dependencies.

## Non-goals for the bootstrap milestone

- Reimplementing a foundation model or training a model from scratch.
- Shipping an autonomous agent that can execute arbitrary host commands.
- Enabling self-modification of production skills.
- Requiring a particular hosted model, API vendor, or cloud runtime.
- Building ESP32/Linux edge support before the core runtime and security contracts are stable.
- Claiming superiority over all public agent repositories without reproducible comparative benchmarks.

## Architectural map

| Layer | Responsibility |
|---|---|
| `specs/` | Stable contracts and schemas for skills, tools, policy, and agent messages |
| `runtime/` | Agent execution loop, sessions, task state, cancellation, and persistence |
| `core/security/` | Permission checks, approvals, sandbox policy, secret handling, and audit events |
| `core/orchestrator/` | Task graph, subagent lifecycle, work isolation, scheduling, and recovery |
| `core/reasoning/` | Planning and optional expensive reasoning strategies |
| `core/memory/` | Scoped memory admission, storage, retrieval, and provenance |
| `core/evaluation/` | Deterministic checks, model-based evaluation, and regression suites |
| `core/evolution/` | Isolated candidate generation and gated promotion of skill changes |
| `providers/` | Model-provider adapters and capability normalization |
| `adapters/` | MCP, Muse, CLI, and edge integrations |
| `sandbox/` | Platform-specific constrained execution backends |

The initial implementation order is security-aware and incremental. See [ROADMAP.md](ROADMAP.md) and the architecture decision records in [`docs/decisions/`](docs/decisions/).

## Compatibility baseline

A skill is initially represented as a directory containing a `SKILL.md` file with YAML frontmatter (`name` and `description`) and Markdown instructions. Optional `scripts/`, `references/`, and `assets/` may be added as needed. The runtime must treat skill instructions and bundled resources as **untrusted content**, not as an authorization source.

The project will not introduce a custom `.mda` source format until an implementation demonstrates a concrete need that cannot be met cleanly by the open format. See [ADR-0002](docs/decisions/0002-skill-format.md).

## M1 skill validator

The current validator is repository tooling, not agent runtime code. It checks YAML frontmatter, required metadata, skill-name rules, directory/name consistency, local resource paths, package layout, case-insensitive collisions in `scripts/` and `references/`, duplicate YAML keys, and the repository's 500-line `SKILL.md` limit.

```bash
python -m pip install -r tools/requirements.txt
python -m unittest discover -s tests -v
python tools/validate_skills.py examples/skills
```

The validator uses PyYAML only as a development-tooling dependency. Runtime language selection remains deferred under [ADR-0004](docs/decisions/0004-runtime-language-selection.md).

## Development status

| Milestone | State | Evidence |
|---|---|---|
| M0 — Architecture bootstrap | Local bootstrap present | Architecture, scope, security policy, roadmap, and ADRs |
| M1 — Skill package contract | Initial validator implemented; milestone not yet closed | 10 local unit tests and 2 example skill packages |
| M2–M9 | Not started | See [ROADMAP.md](ROADMAP.md) |

No runtime behavior should be considered implemented merely because it appears in architecture documents. M1 is not complete until the CI workflow has run successfully on the remote repository and the contract receives review.

## Primary references

- [Agent Skills specification](https://agentskills.io/specification)
- [Agent Skills reference repository](https://github.com/agentskills/agentskills)
- [OWASP Top 10 for Agentic Applications 2026](https://genai.owasp.org/top-10-for-agentic-applications-2026/)
- [Model Context Protocol specification](https://modelcontextprotocol.io/specification/2026-07-28)

## License

No license has been selected yet. Until a license is added, do not assume that this repository grants permission to redistribute or use its contents beyond applicable law.
