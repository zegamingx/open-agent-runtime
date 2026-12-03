# Skill Package Contract

Use the public Agent Skills format:

    skill-name/
    ├── SKILL.md
    ├── scripts/
    ├── references/
    └── assets/

The minimum required frontmatter fields are name and description. Name must be a valid skill identifier and match the containing directory. Description must explain the skill's function and activation context.

## Supported metadata

- license: optional non-empty string.
- compatibility: optional non-empty string with a maximum length of 500 characters.
- metadata: optional string-to-string mapping.
- allowed-tools: optional space-delimited string. It is experimental and is not an authorization mechanism.

Unknown metadata keys remain available for forward compatibility. The runtime must never interpret unknown metadata as permission.

## Package rules

- scripts/, references/, and assets/ are standard optional directories.
- Additional resource directories are allowed; the format is not a closed directory allowlist.
- Package paths must not escape the package root.
- Symbolic links are rejected by the repository validator.
- Case-insensitive path collisions are rejected throughout the package.
- Skills do not grant permissions. Runtime policy remains authoritative.
- Scripts are untrusted code and require an isolation backend before execution.
- References and assets should be loaded only when needed.
- Record provenance and integrity when a registry or installer is introduced.
- This repository enforces a 500-line SKILL.md limit as a local maintainability rule.

Canonical compatibility source: https://agentskills.io/specification
