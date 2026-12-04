# ADR-0024: Isolated Skill Evaluation and Human-Gated Evolution

- Status: Accepted
- Date: 2026-12-04

## Context

Portable skills need a controlled improvement lifecycle without allowing ordinary model execution to rewrite trusted packages. Candidate quality must be measured across held-out, adversarial, and regression cases and must not depend on one provider. Stable skill content must remain unchanged until a human release decision.

## Decision

- Candidate generation returns an isolated package draft through a host-owned callback. The core validates relative paths, package limits, skill identity/frontmatter, and computes a content digest.
- Candidate and evaluation artifacts are encrypted at rest using AES-256-GCM and a host-managed external encryption key.
- A separate external HMAC key authenticates metadata-only append-only audit records.
- Evaluation requires held-out, adversarial, and regression suites across at least two configured provider IDs. Test runner and judge callbacks remain host-owned.
- Evaluation reports are content-digested; the digest is included in the authenticated audit event and revalidated before promotion.
- Promotion requires an audited passing report, an explicit human approval receipt, a host-supplied signature verifier, and a promotion store that creates a new immutable stable version atomically.
- The repository uses a transactionally claimed single-use promotion key. Uncertain promotion outcomes require reconciliation and are never automatically retried.

## Consequences

The maintenance workflow is independent of ordinary agent execution and provider SDKs. The core can enforce package/digest/persistence/promotion contracts, while the host remains responsible for real provider access, trusted evaluation datasets, identity and signature verification, and immutable artifact distribution. M8 remains open until a reproducible real-provider run demonstrates the complete release path.
