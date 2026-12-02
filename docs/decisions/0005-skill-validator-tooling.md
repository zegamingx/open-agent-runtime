# ADR-0005: Use Python for the Skill Package Validator

- **Status:** Accepted
- **Date:** 2026-12-03

## Context

M1 needs a deterministic validator for Agent Skills package metadata and local package structure. The project has not selected a language for the agent runtime. Using one language for repository maintenance tooling does not require the runtime to use the same language.

## Decision

Implement the M1 validator as a small Python command-line tool. Use PyYAML's safe loader to parse YAML frontmatter, with an additional duplicate-key rejection rule. Keep the tool isolated from the runtime package and dependencies.

The validator enforces the repository's local package contract: required `name` and `description`, name/directory consistency, metadata limits, allowed package directories, safe local Markdown references, case-insensitive path collision checks in `scripts/` and `references/`, and a repository-specific 500-line `SKILL.md` limit.

## Consequences

- Skill package checks can run in CI before runtime-language selection.
- The core runtime remains language-neutral and its language decision remains deferred under ADR-0004.
- The 500-line limit is an Open Agent Runtime repository rule, not a claim that the upstream Agent Skills specification requires that limit.
- PyYAML is a tooling dependency only; it is not a runtime dependency.
