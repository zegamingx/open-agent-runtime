# Skill Package Contract

This directory records the repository's compatibility requirements for portable skill packages.

## Initial format

Use the public Agent Skills format:

```text
skill-name/
├── SKILL.md          # Required YAML frontmatter + Markdown instructions
├── scripts/          # Optional executable helpers
├── references/       # Optional supporting documentation
└── assets/           # Optional templates and static resources
```

The minimum required frontmatter fields are `name` and `description`. The `name` must be a valid skill identifier and match the containing directory. The description must explain the skill's function and activation context.

## Repository-specific requirements

- Skills must not claim permissions. Runtime policy remains authoritative.
- Scripts are untrusted code and require a supported isolation backend before execution.
- Skill metadata and package contents must be validated before activation.
- References and assets are loaded only when needed.
- Package provenance and integrity should be recorded when a registry or installer is introduced.
- Skills must include positive and negative activation tests as soon as the test harness is implemented.

## Compatibility source

The canonical external specification is <https://agentskills.io/specification>. This repository may add stricter local checks but must not silently change the public format.
