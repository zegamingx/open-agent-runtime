# ADR-0002: Use Agent Skills as the Initial Package Format

- **Status:** Accepted
- **Date:** 2026-12-03

## Context

The blueprint proposes a custom `.mda` source format that compiles into several client-specific instructions. This could eventually improve validation and multi-target generation, but it introduces a new format, compiler, schema lifecycle, and signature process before the core runtime exists.

## Decision

Use the public Agent Skills directory format as the canonical package format for the initial milestones. Require a `SKILL.md` with `name` and `description` frontmatter and support standard optional directories such as `scripts/`, `references/`, and `assets/`.

Do not introduce `.mda` in the initial release. Revisit it only if a concrete requirement cannot be represented through standard skill metadata plus a separately versioned runtime manifest.

## Consequences

- Existing compatible skills can be reused with minimal transformation.
- The project avoids maintaining a competing skill format prematurely.
- A custom multi-target compiler remains a possible future tool, not a prerequisite.
- Package integrity and execution permissions remain runtime responsibilities; the file format itself does not grant trust.

## References

- https://agentskills.io/specification
- https://github.com/agentskills/agentskills
