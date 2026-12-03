# ADR-0022: Encrypted Scoped Memory with Provenance and Deterministic Retrieval

- Status: Accepted
- Date: 2026-12-04

## Context

Agent memory can leak across users, agents, sessions, or projects, and retrieved text can contain malicious instructions. Persisted memory also needs correction, expiry, and deletion semantics without turning memory content into an authority source.

## Decision

- Require an explicit memory scope, scope ID, owner ID, and agent ID on admission and retrieval.
- Bind user scope IDs to owner IDs and agent scope IDs to agent IDs. Session/project scopes remain additionally owner- and agent-bound.
- Encrypt memory content and tags with AES-256-GCM. Bind all searchable metadata to the ciphertext as associated authenticated data.
- Keep a separate external HMAC audit key and append-only event chain for admissions, corrections, deletions, and expiry. Reconcile the audit history with the active record set to detect out-of-band row insertion/removal.
- Require explicit host admission actor and source provenance; reject model-inferred candidates below a configurable confidence threshold.
- Use deterministic lexical retrieval first. Do not introduce vector dependencies or semantic ranking without a measured benchmark.
- Apply exact scope filters, owner/agent filters, expiry, confidence thresholds, bounded candidates, and bounded result count before returning context.
- Require optimistic version checks for correction and deletion. Never automatically resurrect expired records.
- Treat every memory record as untrusted reference data. Memory has no tool capability, approval, or policy authority.

## Consequences

- Memory remains portable across providers while user/agent boundaries are enforced by the host store.
- Searchable scope and provenance metadata remain visible in SQLite; content and tags remain encrypted.
- The HMAC chain detects database tampering and live-row deletion/insertion, but restoring an older complete valid database backup still requires an external monotonic checkpoint.
- The initial retrieval method is lexical and deterministic. Semantic/entity retrieval and a dedicated poisoning benchmark remain future work.
