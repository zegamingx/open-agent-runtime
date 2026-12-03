# ADR-0012: Persist Approval and Tool Audit State in SQLite

- Status: Accepted
- Date: 2026-12-03

## Context

The in-memory approval ledger cannot survive a restart and cannot guarantee single-use consumption across multiple runtime processes. The in-memory audit sink loses records when the process exits. Node.js 26's built-in node:sqlite remains Release Candidate, so the project does not use it as a stable runtime dependency.

## Decision

- Use exact-pinned better-sqlite3 13.2.0 with @types/better-sqlite3 9.6.0.
- Implement SqliteRuntimeStore as both ApprovalStore and ToolAuditSink.
- Use SQLite WAL mode and FULL synchronous writes.
- Store 256-bit random approval bearer tokens only as SHA-256 token hashes.
- Bind approvals to user, agent, tool, action, capability, expiry, and an HMAC-SHA-256 of canonical JSON parameters.
- Require separate external 256-bit approval and audit keys. Never persist either key in the SQLite database or beside it.
- Consume approvals in BEGIN IMMEDIATE transactions using a conditional UPDATE so only one connection/process can succeed.
- Persist only whitelisted metadata audit events. Build a canonical JSON representation and HMAC-chain every event to the authenticated head.
- Verify the complete audit chain when the store opens and when records are read.
- Set POSIX storage directories to owner-only requirements and create database files with owner-only mode. Windows hosts must supply restrictive ACLs.
- Keep InMemoryToolAuditLog and ApprovalLedger for isolated tests/development only.

## Consequences

- Approval and tool audit state survive runtime restarts.
- Concurrent processes sharing the same SQLite file cannot consume one approval more than once.
- Database-only disclosure does not reveal approval bearer tokens or allow parameter-guessing against an unkeyed digest.
- A compromised host that can read the externally managed keys can create valid approval/audit values.
- A local attacker able to replace the database with an older valid copy can roll back history. Detecting that requires an external monotonic checkpoint.
- Durable session conversation history is still out of scope.
- SQLite synchronous operations are brief and local; long-running work must never be performed inside a transaction.

## Validation

Tests cover restart persistence, concurrent connection consumption, binding mismatch without consuming valid approvals, audit recovery, HMAC tamper detection, wrong audit key, private file permissions, and database non-disclosure of bearer tokens/raw parameters.
