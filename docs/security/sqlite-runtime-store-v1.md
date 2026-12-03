# SQLite Runtime Store v1

## Scope

SqliteRuntimeStore is a durable implementation of the ApprovalStore and ToolAuditSink interfaces. It is designed for local single-host runtime deployment. It is not a distributed database or remote audit service.

The implementation uses exact-pinned better-sqlite3 13.2.0. The built-in node:sqlite API is not used because it remains Release Candidate in the supported Node.js 26 line.

## Database configuration

- SQLite journal mode: WAL.
- Synchronous mode: FULL.
- Foreign keys enabled.
- Trusted schema disabled.
- Secure delete enabled.
- Busy timeout configurable (default 5 seconds).
- Schema version stored in PRAGMA user_version.
- POSIX parent directory must be private (no group/other permissions) and owned by the effective runtime user.
- POSIX database file is created with mode 0600. Existing files with broader permissions, symlinks, and non-regular files are rejected.
- On Windows, the host service must provide and verify a restrictive ACL; Node's portable filesystem API does not enforce the same POSIX mode checks.

## Approval records

Approval IDs contain 256 bits of random entropy. The database stores only SHA-256(token), never the bearer token itself.

The approval parameter binding is HMAC-SHA-256 over a canonical JSON snapshot using a host-supplied approval key. This prevents an attacker who only obtains the database from checking guesses against a plain digest. The key must be at least 32 bytes, stable across restarts, and supplied by an OS keystore or external secret manager. It is never stored in the database or adjacent key file.

Approval consumption executes under BEGIN IMMEDIATE. It verifies the token, expiry, user, agent, tool, action, capability, and parameter HMAC, then atomically sets consumed_at_ms with a conditional update. Only one database connection/process can consume the same token. A changed identity or parameter does not consume the valid approval.

Changing the approval key invalidates all outstanding approval tokens. Key rotation must be an explicit host operation.

## Audit records

The sink persists only a whitelisted metadata record: event ID, sequence, timestamp, request/user/agent/tool/action identifiers, status, and decision code. It never stores parameters, prompts, tool output, provider payloads, or handler exception messages.

Each event hash is HMAC-SHA-256 over the sequence, previous hash, event ID, and canonical event JSON. An authenticated head row stores the last sequence/hash. The store verifies the full chain during initialization and on explicit read/verify operations. SQLite triggers prevent ordinary UPDATE/DELETE access to event rows.

This is tamper-evident local storage, not a tamper-proof remote ledger. A local administrator can replace the database with an older valid copy. Detecting rollback requires the host to periodically persist a signed audit-head checkpoint outside this database (for example, a protected OS keystore or remote append-only service).

## Failure semantics

- Failure to open the database, initialize schema, or verify the HMAC chain aborts store construction.
- Approval consumption returns a fail-closed result for missing, expired, replayed, identity-mismatched, or parameter-mismatched tokens.
- Failure to append the pre-dispatch audit event causes ToolExecutor to refuse handler dispatch.
- Failure to append the post-handler event is reported as an uncertain action outcome, never success.
- SQLite busy/locked errors propagate to ToolExecutor, which fails closed before side effects if the failure occurs on the pre-dispatch event.

## Limitations

- This component is local to one host and assumes the filesystem is not writable by untrusted OS users.
- The host must safely provision/rotate the two separate HMAC keys.
- The current event journal for agent sessions/prompts is still in-memory; only tool execution audit metadata is durable.
- No OS sandbox or process isolation is provided here.
- Audit rollback detection needs an external checkpoint.
