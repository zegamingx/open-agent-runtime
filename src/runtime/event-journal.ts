export type RuntimeEventType =
  | "run.started"
  | "provider.requested"
  | "provider.responded"
  | "run.completed"
  | "run.failed";

export interface RuntimeEvent {
  readonly sequence: number;
  readonly eventId: string;
  readonly occurredAtMs: number;
  readonly type: RuntimeEventType;
  readonly sessionId: string;
  readonly userId: string;
  readonly agentId: string;
  readonly providerId: string;
  readonly data: Readonly<Record<string, string | number | boolean>>;
}

export interface RuntimeEventJournal {
  append(event: Omit<RuntimeEvent, "sequence">): Promise<RuntimeEvent>;
}

/**
 * In-memory journal for the first runtime milestone. It stores metadata only;
 * it deliberately does not persist prompts, model text, tool arguments, or secrets.
 */
export class InMemoryEventJournal implements RuntimeEventJournal {
  readonly #events: RuntimeEvent[] = [];

  async append(event: Omit<RuntimeEvent, "sequence">): Promise<RuntimeEvent> {
    const safeData = Object.freeze({ ...event.data });
    const stored = Object.freeze({
      ...event,
      sequence: this.#events.length + 1,
      data: safeData,
    });
    this.#events.push(stored);
    return stored;
  }

  snapshot(): readonly RuntimeEvent[] {
    return Object.freeze([...this.#events]);
  }
}
