# Contributing

Contributions should improve portable skill execution, runtime reliability, interoperability, or enforceable security.

## Before opening a change

1. Read `AGENTS.md`, `ARCHITECTURE.md`, and the relevant decision records.
2. Open an issue for behavior changes that affect public contracts or module boundaries.
3. Keep changes focused and document any new assumptions.

## Required quality bar

- Add tests for behavior and failure cases.
- Preserve deny-by-default behavior.
- Do not add provider-specific logic to core interfaces.
- Do not log secrets or sensitive payloads.
- Do not weaken tests, permissions, or CI checks to make a change pass.
- Update docs and ADRs when architecture or supported behavior changes.

## Skill contributions

- Follow the public Agent Skills format.
- Use clear, specific activation descriptions.
- Keep instructions concise and move detailed references into `references/`.
- Treat scripts and resources as untrusted executable/content inputs.
- Include positive and negative activation examples where applicable.

## Pull requests

A pull request should state the problem, design, security impact, tests run, limitations, and any migration or compatibility impact. Do not mark checks as passed unless they were executed and passed.
