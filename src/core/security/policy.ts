import { types as nodeTypes } from "node:util";
/**
 * Deterministic tool authorization and parameter-bound, single-use approvals.
 * This is a policy control plane only: it never executes tools or provides an OS sandbox.
 */

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | readonly JsonValue[] | { readonly [key: string]: JsonValue };
export type Capability = "read" | "write-nonsensitive" | "write-sensitive" | "execute" | "network";
export type RiskLevel = "routine" | "sensitive";

const CAPABILITIES = new Set<Capability>(["read", "write-nonsensitive", "write-sensitive", "execute", "network"]);
const RISKS = new Set<RiskLevel>(["routine", "sensitive"]);

export interface ToolActionPolicy {
  readonly toolId: string;
  readonly action: string;
  readonly capability: Capability;
  readonly risk: RiskLevel;
  readonly allowedAgentIds?: readonly string[];
}

export interface AuthorizationRequest {
  readonly requestId: string;
  readonly userId: string;
  readonly agentId: string;
  readonly toolId: string;
  readonly action: string;
  readonly capability: Capability;
  readonly parameters: JsonValue;
  /** Host-issued reference. Never expose this as a model-controlled credential. */
  readonly approvalId?: string;
}

interface ApprovalRecord {
  readonly userId: string;
  readonly agentId: string;
  readonly toolId: string;
  readonly action: string;
  readonly capability: Capability;
  readonly parameterDigest: string;
  readonly expiresAtMs: number;
}

export interface AuditEvent {
  readonly eventType: "tool.authorization";
  readonly requestId: string;
  readonly timestampMs: number;
  readonly userId: string;
  readonly agentId: string;
  readonly toolId: string;
  readonly action: string;
  readonly decision: "allow" | "deny" | "approval-required";
  readonly code: string;
  readonly approvalId?: string;
}

export interface AuthorizedAction {
  readonly requestId: string;
  readonly userId: string;
  readonly agentId: string;
  readonly toolId: string;
  readonly action: string;
  readonly capability: Capability;
  readonly parameters: JsonValue;
  readonly approvalId?: string;
}

export interface PolicyDecision {
  readonly effect: "allow" | "deny" | "approval-required";
  readonly code: string;
  readonly message: string;
  readonly auditEvent: AuditEvent;
  /** Immutable parameter snapshot. Executors must use this, never the caller's original object. */
  readonly authorizedAction?: AuthorizedAction;
}

function requireNonEmpty(value: string, label: string): void {
  if (typeof value !== "string" || value.trim().length === 0 || value.includes("\u0000")) {
    throw new TypeError(label + " must be a non-empty string without NUL");
  }
}

function canonicalize(value: JsonValue, ancestors: WeakSet<object>): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("JSON numbers must be finite");
    return JSON.stringify(value);
  }
  if (typeof value !== "object") throw new TypeError("Parameters must contain only JSON values");
  if (nodeTypes.isProxy(value)) throw new TypeError("Proxy objects are not valid JSON parameters");
  if (ancestors.has(value)) throw new TypeError("Circular parameter structures are not allowed");

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      if (
        Object.getPrototypeOf(value) !== Array.prototype ||
        Object.keys(value).length !== value.length ||
        Reflect.ownKeys(value).length !== value.length + 1
      ) {
        throw new TypeError("Arrays must be dense standard arrays without extra properties");
      }
      const items: string[] = [];
      for (let index = 0; index < value.length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (
          descriptor === undefined ||
          !Object.hasOwn(descriptor, "value") ||
          descriptor.enumerable !== true
        ) {
          throw new TypeError("Array entries must be enumerable data properties");
        }
        items.push(canonicalize(descriptor.value as JsonValue, ancestors));
      }
      return "[" + items.join(",") + "]";
    }

    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError("Parameter objects must be plain objects");
    }
    const keys = Object.keys(value);
    if (Reflect.ownKeys(value).length !== keys.length) {
      throw new TypeError("Parameter objects must not contain hidden or symbol properties");
    }
    const properties: string[] = [];
    for (const key of keys.sort()) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (
        descriptor === undefined ||
        !Object.hasOwn(descriptor, "value") ||
        descriptor.enumerable !== true
      ) {
        throw new TypeError("Parameter properties must be enumerable data properties");
      }
      properties.push(JSON.stringify(key) + ":" + canonicalize(descriptor.value as JsonValue, ancestors));
    }
    return "{" + properties.join(",") + "}";
  } finally {
    ancestors.delete(value);
  }
}

function freezeJson(value: JsonValue): JsonValue {
  if (Array.isArray(value)) {
    for (const item of value) freezeJson(item);
    return Object.freeze(value);
  }
  if (typeof value === "object" && value !== null) {
    for (const child of Object.values(value)) freezeJson(child);
    return Object.freeze(value);
  }
  return value;
}

function snapshotJson(value: JsonValue): { readonly canonical: string; readonly value: JsonValue } {
  const canonical = canonicalize(value, new WeakSet<object>());
  const parsed = JSON.parse(canonical) as JsonValue;
  return { canonical, value: freezeJson(parsed) };
}


export interface JsonSnapshot {
  readonly canonical: string;
  readonly value: JsonValue;
  readonly byteLength: number;
}

export function createJsonSnapshot(value: unknown, maxBytes: number = Number.MAX_SAFE_INTEGER): JsonSnapshot {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new RangeError("maxBytes must be a positive safe integer");
  }
  const snapshot = snapshotJson(value as JsonValue);
  const byteLength = new TextEncoder().encode(snapshot.canonical).byteLength;
  if (byteLength > maxBytes) {
    throw new RangeError("JSON snapshot exceeds the configured byte limit");
  }
  return Object.freeze({ ...snapshot, byteLength });
}

async function digestCanonicalParameters(canonical: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(canonical),
  );
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function bindingMatches(record: ApprovalRecord, request: AuthorizationRequest): boolean {
  return (
    record.userId === request.userId &&
    record.agentId === request.agentId &&
    record.toolId === request.toolId &&
    record.action === request.action &&
    record.capability === request.capability
  );
}

export interface ApprovalStore {
  issue(request: AuthorizationRequest, expiresAtMs: number, nowMs?: number): Promise<string>;
  consume(
    approvalId: string,
    request: AuthorizationRequest,
    nowMs: number,
  ): Promise<{ readonly ok: boolean; readonly code: string }>;
}

/**
 * In-memory, single-process approval ledger for the initial policy prototype.
 * Only trusted host code may issue approvals. Production needs durable,
 * authenticated, atomic storage shared by all runtime instances.
 */
export class ApprovalLedger implements ApprovalStore {
  readonly #records = new Map<string, ApprovalRecord>();
  readonly #consumed = new Set<string>();

  async issue(
    request: AuthorizationRequest,
    expiresAtMs: number,
    nowMs: number = Date.now(),
  ): Promise<string> {
    requireNonEmpty(request.requestId, "requestId");
    requireNonEmpty(request.userId, "userId");
    requireNonEmpty(request.agentId, "agentId");
    requireNonEmpty(request.toolId, "toolId");
    requireNonEmpty(request.action, "action");
    if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= nowMs) {
      throw new RangeError("Approval expiry must be a future safe-integer timestamp");
    }

    const binding = Object.freeze({
      userId: request.userId,
      agentId: request.agentId,
      toolId: request.toolId,
      action: request.action,
      capability: request.capability,
    });
    const { canonical } = snapshotJson(request.parameters);
    const parameterDigest = await digestCanonicalParameters(canonical);
    const approvalId = "apr_" + globalThis.crypto.randomUUID();
    this.#records.set(approvalId, Object.freeze({
      ...binding,
      parameterDigest,
      expiresAtMs,
    }));
    return approvalId;
  }

  async consume(
    approvalId: string,
    request: AuthorizationRequest,
    nowMs: number,
  ): Promise<{ readonly ok: boolean; readonly code: string }> {
    const record = this.#records.get(approvalId);
    if (record === undefined) return { ok: false, code: "APPROVAL_NOT_FOUND" };
    if (this.#consumed.has(approvalId)) return { ok: false, code: "APPROVAL_ALREADY_USED" };
    if (record.expiresAtMs <= nowMs) {
      this.#records.delete(approvalId);
      return { ok: false, code: "APPROVAL_EXPIRED" };
    }
    if (!bindingMatches(record, request)) {
      return { ok: false, code: "APPROVAL_BINDING_MISMATCH" };
    }

    let digest: string;
    try {
      const { canonical } = snapshotJson(request.parameters);
      digest = await digestCanonicalParameters(canonical);
    } catch {
      return { ok: false, code: "INVALID_PARAMETERS" };
    }
    if (digest !== record.parameterDigest) {
      return { ok: false, code: "APPROVAL_PARAMETERS_MISMATCH" };
    }

    // Re-check after Web Crypto resolves so concurrent calls cannot both consume it.
    if (this.#consumed.has(approvalId)) return { ok: false, code: "APPROVAL_ALREADY_USED" };
    this.#consumed.add(approvalId);
    return { ok: true, code: "APPROVAL_CONSUMED" };
  }
}

/** Default-deny policy evaluator. It never invokes tools itself. */
export class PolicyEngine {
  readonly #actions = new Map<string, ToolActionPolicy>();
  readonly #approvals: ApprovalStore;

  constructor(policies: readonly ToolActionPolicy[], approvals: ApprovalStore) {
    this.#approvals = approvals;
    for (const input of policies) {
      requireNonEmpty(input.toolId, "policy.toolId");
      requireNonEmpty(input.action, "policy.action");
      if (!CAPABILITIES.has(input.capability) || !RISKS.has(input.risk)) {
        throw new TypeError("Policy contains an unsupported capability or risk value");
      }
      if (input.capability === "write-sensitive" && input.risk !== "sensitive") {
        throw new TypeError("write-sensitive actions must use sensitive risk");
      }
      if (input.allowedAgentIds?.some((id) => id.trim().length === 0) === true) {
        throw new TypeError("allowedAgentIds must not contain empty identifiers");
      }
      const key = JSON.stringify([input.toolId, input.action]);
      if (this.#actions.has(key)) {
        throw new TypeError("Duplicate tool policy for " + input.toolId + "." + input.action);
      }
      this.#actions.set(key, Object.freeze({
        toolId: input.toolId,
        action: input.action,
        capability: input.capability,
        risk: input.risk,
        ...(input.allowedAgentIds === undefined
          ? {}
          : { allowedAgentIds: Object.freeze([...input.allowedAgentIds]) }),
      }));
    }
  }

  async authorize(
    request: AuthorizationRequest,
    nowMs: number = Date.now(),
  ): Promise<PolicyDecision> {
    requireNonEmpty(request.requestId, "requestId");
    requireNonEmpty(request.userId, "userId");
    requireNonEmpty(request.agentId, "agentId");
    requireNonEmpty(request.toolId, "toolId");
    requireNonEmpty(request.action, "action");

    const base = Object.freeze({
      eventType: "tool.authorization" as const,
      requestId: request.requestId,
      timestampMs: nowMs,
      userId: request.userId,
      agentId: request.agentId,
      toolId: request.toolId,
      action: request.action,
    });
    const policy = this.#actions.get(JSON.stringify([base.toolId, base.action]));

    if (policy === undefined) {
      return this.#decision("deny", "TOOL_ACTION_NOT_REGISTERED",
        "The requested tool action is not registered in the allowlist.",
        { ...base, decision: "deny", code: "TOOL_ACTION_NOT_REGISTERED" });
    }
    if (policy.capability !== request.capability) {
      return this.#decision("deny", "CAPABILITY_MISMATCH",
        "The requested capability does not match the registered tool policy.",
        { ...base, decision: "deny", code: "CAPABILITY_MISMATCH" });
    }
    if (
      policy.allowedAgentIds !== undefined &&
      !policy.allowedAgentIds.includes(base.agentId)
    ) {
      return this.#decision("deny", "AGENT_NOT_ALLOWED",
        "This agent identity is not permitted to invoke the requested action.",
        { ...base, decision: "deny", code: "AGENT_NOT_ALLOWED" });
    }

    let parameterSnapshot: JsonValue;
    try {
      parameterSnapshot = snapshotJson(request.parameters).value;
    } catch {
      return this.#decision("deny", "INVALID_PARAMETERS",
        "Tool parameters must be finite, acyclic JSON values using plain objects and arrays.",
        { ...base, decision: "deny", code: "INVALID_PARAMETERS" });
    }

    // Copy every caller-owned field before the first asynchronous boundary.
    const stableRequest: AuthorizationRequest = Object.freeze({
      requestId: base.requestId,
      userId: base.userId,
      agentId: base.agentId,
      toolId: base.toolId,
      action: base.action,
      capability: request.capability,
      parameters: parameterSnapshot,
      ...(request.approvalId === undefined ? {} : { approvalId: request.approvalId }),
    });

    if (policy.risk === "sensitive") {
      if (stableRequest.approvalId === undefined) {
        return this.#decision("approval-required", "APPROVAL_REQUIRED",
          "This action requires explicit user approval bound to its exact parameters.",
          { ...base, decision: "approval-required", code: "APPROVAL_REQUIRED" });
      }
      const result = await this.#approvals.consume(
        stableRequest.approvalId,
        stableRequest,
        nowMs,
      );
      if (!result.ok) {
        return this.#decision("deny", result.code,
          "The approval is missing, expired, already used, or does not match this exact action.",
          { ...base, decision: "deny", code: result.code, approvalId: stableRequest.approvalId });
      }
    } else if (stableRequest.approvalId !== undefined) {
      return this.#decision("deny", "UNEXPECTED_APPROVAL_REFERENCE",
        "Routine actions must not carry a sensitive-write approval reference.",
        { ...base, decision: "deny", code: "UNEXPECTED_APPROVAL_REFERENCE", approvalId: stableRequest.approvalId });
    }

    const authorizedAction: AuthorizedAction = Object.freeze({
      requestId: stableRequest.requestId,
      userId: stableRequest.userId,
      agentId: stableRequest.agentId,
      toolId: stableRequest.toolId,
      action: stableRequest.action,
      capability: stableRequest.capability,
      parameters: parameterSnapshot,
      ...(stableRequest.approvalId === undefined ? {} : { approvalId: stableRequest.approvalId }),
    });

    return this.#decision("allow", "AUTHORIZED",
      "The tool action is registered and its immutable parameter snapshot satisfies the configured policy.",
      {
        ...base,
        decision: "allow",
        code: "AUTHORIZED",
        ...(stableRequest.approvalId === undefined ? {} : { approvalId: stableRequest.approvalId }),
      },
      authorizedAction,
    );
  }

  #decision(
    effect: PolicyDecision["effect"],
    code: string,
    message: string,
    auditEvent: AuditEvent,
    authorizedAction?: AuthorizedAction,
  ): PolicyDecision {
    return Object.freeze({
      effect,
      code,
      message,
      auditEvent: Object.freeze(auditEvent),
      ...(authorizedAction === undefined ? {} : { authorizedAction }),
    });
  }
}
