# ADR-0003: Security Is an Independent Control Plane

- Status: Accepted
- Date: 2026-12-03

Skills, model responses, retrieved documents, memories, and tool descriptions can contain malicious or misleading instructions. Prompt-only controls cannot reliably enforce host permissions or prevent unauthorized side effects.

All tool execution must pass through a deterministic authorization and policy layer outside model context. The policy layer evaluates identity, scope, action, parameters, approval, and resource budgets before execution. Untrusted code runs only through an explicitly supported isolation backend.

A model cannot grant itself permissions by changing its output. Tool adapters must expose structured capability and parameter contracts. Sensitive writes require action-specific approvals. Security controls must be tested at the operating-system and integration boundary, not inferred from prompts or configuration labels.

The initial policy prototype is recorded in docs/security/tool-policy-v1.md. It does not satisfy the operating-system isolation requirement.
