# Optional host integrations v1

## Dependency policy

The runtime core does not load Muse, desktop, CLI, Linux-edge, ESP32, or MCP SDK implementations merely because their adapter modules are imported. The MCP SDK is an optional package and is dynamically imported only when the default MCP client factory connects. A host can inject an MCP factory and run without the SDK installed. Provider-specific HTTP adapters continue to use the common ModelProvider contract.

All platform integrations are explicit host boundaries. They are not auto-discovered, and they do not grant capabilities or bypass ToolRegistry, PolicyEngine, approval, audit, or sandbox controls.

## Muse workflow adapter

Muse configuration uses schema version 1 with a finite list of workflow profiles. IDs are unique slugs, each profile has an explicit system instruction, input limit, and output-token ceiling. MuseWorkflowAdapter delegates each invocation to the host's existing AgentRuntime. The workflow profile cannot add a tool binding or change the policy engine.

## CLI adapter

OarCliAdapter accepts only a single `run` command with a fixed set of options. The parser rejects unknown/repeated options and malformed token limits. Argument acquisition and stdout/stderr belong to the process host. The adapter does not execute a shell, spawn a process, evaluate source code, or load plugins.

## Desktop bridge

DesktopRuntimeBridge uses protocol version 1 and a strict run-operation allowlist. It returns a compact result envelope and does not forward internal provider message transcripts or private system instructions. Error responses expose a stable runtime error code and a generic message, not provider internals. IPC transport, authentication, OS credential storage, and window lifecycle remain owned by the desktop application.

## Edge adapters

The common edge protocol uses a four-byte big-endian length prefix around a bounded UTF-8 JSON envelope. A peer must complete a version/platform handshake before generation. Only the text-generation capability is currently implemented and accepted; no arbitrary tool, token-streaming, cancellation command, or shell capability is negotiated. Abort closes the local transport, but the host must account for the remote device potentially continuing an already-accepted computation.

LinuxUnixSocketTransport implements a real Unix-domain socket exchange, applies a frame limit and timeout, and requires an owned private socket in a private parent directory. The Linux edge daemon must still implement the same versioned protocol and be launched by a host service manager with an appropriate sandbox.

Esp32SerialTransport is a framed serial adapter over a host-provided port implementation. It supports partial reads, bounded frames, cancellation, timeout, and one in-flight request. The host selects the COM/TTY device, configures baud rate, opens/closes it, and applies physical-device trust policy. Esp32EdgeAdapter applies the smaller embedded frame/output profile. An interrupted or malformed serial exchange poisons the transport until the host physically resets/flushes the port and explicitly calls its recovery method, preventing stale response frames from being misattributed to the next request. A real ESP32 board and firmware are needed to validate interoperability and throughput; CI uses a deterministic serial-port test double.

## Operational limits

These adapters provide portable integration surfaces and a Linux local-socket implementation. They do not bundle a Muse application, desktop shell, serial-port library, ESP32 firmware, or edge model. Hosts must perform authentication, rate limiting, lifecycle supervision, secrets management, telemetry redaction, and device provisioning before production deployment.
