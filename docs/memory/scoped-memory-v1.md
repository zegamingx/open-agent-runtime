# Scoped Memory v1

## Data model and isolation

Every memory record is bound to one owner, one agent, and one explicit scope. Supported scopes are user, agent, session, and project. User scope IDs must equal the owner ID; agent scope IDs must equal the agent ID. Session and project scopes still require the matching owner and agent on every query.

The store does not provide an unscoped search operation. Retrieval requires an explicit, bounded list of scope/scope-ID pairs, owner ID, agent ID, query, and current time. Expired rows are excluded before scoring.

## Admission and provenance

Admission is an explicit host action. Every record includes source ID, source kind, trust label, confidence, creation time, optional expiry, and the admitting host identity. Model-inferred records must meet the configurable confidence floor; this threshold is an admission control, not proof that a claim is true. Tool-observed and user-asserted data remain untrusted reference material.

## Encryption and audit

The content and tags are encrypted together using AES-256-GCM. The record's owner, agent, scope, source, confidence, timestamps, and version are authenticated as GCM associated data. The encryption key is external and separate from the HMAC audit key.

A dedicated append-only SQLite audit log records admission, correction, deletion, and expiry events. HMAC chaining and an authenticated head protect event ordering. Integrity verification reconciles event history with the active record set, then decrypts every record to verify its authenticated metadata and payload. SQLite stores scope/provenance metadata in plaintext for indexed filtering; memory content and tags are not stored as plaintext.

## Retrieval

The first retrieval implementation is deterministic lexical ranking. It tokenizes Unicode text, computes per-query document frequency, applies a bounded BM25-style score, boosts exact phrase matches, and sorts ties deterministically. Scope filters, owner/agent identity, expiry, confidence, candidate count, and result count are applied before returning results.

## Correction and deletion

Correction requires the expected version and increments the record version. Stale updates fail with a version conflict. Expired records cannot be corrected or resurrected. Deletion requires matching owner/agent identity and expected version. Expiry purges produce explicit audit events.

## Authority boundary

Memory is reference data only. It cannot register tools, satisfy approval requirements, change a policy decision, execute instructions, or authorize a side effect. Retrieved text must remain untrusted context in the caller's prompt and tool pipeline.
