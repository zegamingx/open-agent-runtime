# Security Policy

## Status

Open Agent Runtime is at architecture-bootstrap stage. It is not currently a production security boundary and must not be used to run untrusted code or grant agents access to sensitive systems.

## Reporting a vulnerability

Until a private security contact is configured, do not publish exploit details, credentials, personal data, or sensitive proof-of-concept material in public issues. The maintainers should configure a private vulnerability reporting channel before publishing an executable release.

## Security design requirements

- Deny-by-default authorization for tools and capabilities.
- Least-privilege identities and scoped, short-lived credentials.
- Explicit, parameter-bound approval for sensitive or irreversible writes.
- OS-enforced process and filesystem isolation for untrusted code.
- Network access disabled unless a narrowly defined policy permits it.
- Resource limits for CPU, memory, process count, output size, and runtime duration.
- Provenance and trust labels for skills, documents, tool output, and memory.
- Secret redaction before logs, traces, or model context.
- Append-only audit events for policy decisions, approvals, and side effects.
- Tests for prompt injection, tool misuse, memory poisoning, cross-agent privilege escalation, and sandbox escape.

## Threat-model coverage

The security model is informed by the OWASP Top 10 for Agentic Applications 2026. The project will map each applicable ASI category to a concrete control, test, and residual-risk statement before production use.

Relevant reference: <https://genai.owasp.org/top-10-for-agentic-applications-2026/>
