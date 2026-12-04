# Skill evaluation and evolution v1

## Trust boundaries

Skill evolution is an optional maintenance workflow. The ordinary AgentRuntime does not receive candidate-generation, evaluation, approval, or promotion capabilities. Candidate generation is a host-owned callback that returns package files; the core validates and snapshots those files before they are stored or evaluated.

A candidate is content-addressed by SHA-256 over its normalized metadata and sorted file set. Any package change invalidates the digest. Candidate and evaluation payloads are encrypted in SQLite with AES-256-GCM. The encryption key must be 32 bytes from an OS keystore or external secret manager. A distinct external HMAC key authenticates the metadata-only append-only audit chain. Neither key is stored in the database.

## Evaluation

An evaluation includes at least one held-out, adversarial, and regression suite and runs against at least two explicit provider IDs. The host supplies the runner and judge. Both runner and judge report token and micro-cost usage, which are aggregated under the same total budget. The evaluator bounds the total provider/case matrix, output characters, token usage, cost, wall-clock duration, and cancellation. Each evaluation receives a unique run ID; stable candidate and suite digests are retained separately so repeated stochastic evaluations do not collide in persistence. Every provider must pass every suite threshold for the report to be eligible for promotion.

Reports are content-digested and stored encrypted. The audit event binds the report digest, candidate digest, and run ID. Reopening a report for promotion recomputes its digest and checks the authenticated audit event. The checked-in test runner is deterministic and does not claim real model quality.

## Human approval and promotion

Promotion requires a matching, passing, audited report. A trusted host approval gate must return an explicit receipt. A separate verifier is responsible for signer identity, signature, freshness, and binding to the candidate and report. The repository atomically claims promotion once per candidate/report, and the promotion store must atomically create a new immutable stable version with an idempotency key.

Stable versions must never be edited in place. Any uncertain promotion result is surfaced as needs-reconciliation; the coordinator must not retry automatically. Production deployments should use a trusted approval service and a promotion store that can inspect its own idempotency key before manual recovery.

## Persistence and limitations

`SqliteSkillEvolutionStore` stores candidate packages and reports encrypted, authenticates metadata audit events, and records single-use promotion claims. The host still supplies the candidate generator, provider runner, evaluator judge, approval gate/verifier, and immutable promotion destination. These callbacks are optional dependencies and are not initialized by importing the provider-neutral runtime.

Before release use, run the official skill-package validator against the extracted candidate package in a restricted maintenance environment. The compact TypeScript frontmatter checks are an early rejection layer, not a replacement for the full YAML/Markdown package validator. Keep held-out and adversarial test data access-controlled; never include secrets in candidate prompts, reports, or audit metadata.
