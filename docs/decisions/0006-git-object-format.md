# ADR-0006: Preserve the GitHub Repository's SHA-256 Object Format

- **Status:** Accepted
- **Date:** 2026-12-03

## Context

The maintainer explicitly selected SHA-256 when creating the GitHub repository. Inspection of the remote branch, commit, and tree APIs returns 64-character hexadecimal object identifiers, confirming that the remote stores Git objects in SHA-256 format.

An earlier local bootstrap archive was initialized as SHA-1. Pushing it to this SHA-256 remote fails during Git protocol negotiation because Git does not transparently convert object identifiers between formats during push.

GitHub documents the `hash_algorithm` repository creation option with `sha1` and `sha256`; SHA-256 requires Git 2.30 or newer and is marked as preview. The repository hash algorithm cannot be changed after creation.

## Decision

- Keep `zegamingx/open-agent-runtime` on its existing SHA-256 object format.
- Treat the GitHub remote as the canonical history.
- Create local working copies by cloning the remote; do not run `git init` in a manually extracted source archive and assume it matches the remote format.
- Do not force-push, recreate the repository, or silently convert its history to SHA-1.
- Use SHA-256-compatible Git tooling and CI actions. Pin action dependencies to reviewed immutable commit SHAs.
- Validate compatibility of all future Git libraries, archive tooling, release automation, and integrations before adopting them.

## Consequences

- Local clones inherit the remote's SHA-256 object format and can exchange history without a hash-format mismatch.
- Commit and tree IDs are 64 hexadecimal characters.
- A source-only ZIP does not preserve the Git history or object format; the canonical clone must come from GitHub.
- SHA-256 preview status and ecosystem compatibility remain operational constraints to monitor.

## References

- https://docs.github.com/en/rest/repos/repos#get-the-hash-algorithm-for-a-repository
- https://github.com/actions/checkout/releases
- https://git-scm.com/docs/hash-function-transition
