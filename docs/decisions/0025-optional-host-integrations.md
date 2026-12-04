# ADR-0025: Keep Platform Integrations Optional and Host-Owned

- Status: Accepted
- Date: 2026-12-04

## Context

OAR must run as a portable local runtime while supporting Muse workflows, command-line tools, desktop applications, and constrained Linux/ESP32 edge devices. Platform SDKs and transports must not become mandatory runtime dependencies or expand tool authority.

## Decision

- Add provider-neutral adapter contracts that delegate through the existing AgentRuntime and policy boundary.
- Validate versioned Muse workflow profiles and bound their input/output.
- Expose a strict CLI grammar rather than shell command dispatch.
- Use a versioned desktop IPC envelope, strict allowlisting, compact success results, and sanitized errors.
- Use a bounded JSON edge protocol with explicit peer/platform handshake and no arbitrary shell/tool capability.
- Implement Linux Unix-domain socket transport with private path permissions, bounded framing, timeout, and cancellation.
- Implement ESP32 serial framing over a host-owned port abstraction; the host is responsible for device selection and lifecycle.
- Move the MCP SDK to optionalDependencies and dynamically import it only when the default SDK-backed factory is used.

## Consequences

The core can be imported and used without loading optional platform SDKs. Integration modules remain opt-in and host-owned. A Linux socket exchange is CI-testable; ESP32 hardware interoperability and desktop/Muse application packaging require deployment-specific validation. These adapters never grant or widen tool permissions.
