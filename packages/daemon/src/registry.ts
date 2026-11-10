import type { BridgeEvent, SessionInfo } from "@zor/shared";

/** Everything the daemon knows about one connected bridge instance (= one Zed workspace). */
export interface BridgeRecord {
  bridgeId: string;
  pid: number;
  cwd: string;
  childCommand: string[];
  childPid?: number;
  logFile?: string;
  startedAt: number;
  connectedAt: number;
  lastSeenAt: number;
  protocolVersion?: number;
  agentCapabilities?: unknown;
  clientCapabilities?: unknown;
  sessions: Map<string, SessionInfo>;
}

/**
 * In-memory registry of bridge instances, kept up to date from the event
 * stream (plan §4 `registry.ts`). Stage 2 builds REST/WS on top of this.
 */
export class BridgeRegistry {
  #bridges = new Map<string, BridgeRecord>();

  hello(ev: Extract<BridgeEvent, { type: "bridge/hello" }>): BridgeRecord {
    const existing = this.#bridges.get(ev.bridgeId);
    const record: BridgeRecord = {
      bridgeId: ev.bridgeId,
      pid: ev.pid,
      cwd: ev.cwd,
      childCommand: ev.childCommand,
      ...(ev.childPid !== undefined ? { childPid: ev.childPid } : {}),
      ...(ev.logFile !== undefined ? { logFile: ev.logFile } : {}),
      startedAt: ev.startedAt,
      connectedAt: existing?.connectedAt ?? Date.now(),
      lastSeenAt: Date.now(),
      sessions: existing?.sessions ?? new Map(),
    };
    for (const session of ev.sessions) {
      record.sessions.set(session.sessionId, session);
    }
    this.#bridges.set(ev.bridgeId, record);
    return record;
  }

  /** Apply any bridge event; updates the matching record when relevant. */
  applyEvent(ev: BridgeEvent): void {
    const record = this.#bridges.get(ev.bridgeId);
    if (!record) return;
    record.lastSeenAt = Date.now();
    switch (ev.type) {
      case "capabilities/agent":
        record.agentCapabilities = ev.agentCapabilities;
        record.protocolVersion = ev.protocolVersion ?? record.protocolVersion;
        return;
      case "capabilities/client":
        record.clientCapabilities = ev.clientCapabilities;
        return;
      case "session/added": {
        // Merge with any earlier stub (e.g. created by session/config before
        // the added event): the added event carries the authoritative fields,
        // the stub may know config/title/cwd the event lacks.
        const existing = record.sessions.get(ev.session.sessionId);
        const merged: SessionInfo = { ...ev.session };
        if (existing) {
          for (const key of ["configOptions", "title", "cwd", "mcpServers"] as const) {
            if (merged[key] === undefined && existing[key] !== undefined) {
              merged[key] = existing[key] as never;
            }
          }
        }
        record.sessions.set(ev.session.sessionId, merged);
        return;
      }
      case "session/config": {
        const session = record.sessions.get(ev.sessionId);
        if (session) session.configOptions = ev.configOptions;
        else
          record.sessions.set(ev.sessionId, {
            sessionId: ev.sessionId,
            status: "idle",
            childSessions: [],
            origin: "zed",
            configOptions: ev.configOptions,
          });
        return;
      }
      case "session/status": {
        const session = record.sessions.get(ev.sessionId);
        if (session) session.status = ev.status;
        return;
      }
      case "bridge/exit":
        this.disconnect(ev.bridgeId);
        return;
      default:
        return;
    }
  }

  disconnect(bridgeId: string): void {
    this.#bridges.delete(bridgeId);
  }

  get(bridgeId: string): BridgeRecord | undefined {
    return this.#bridges.get(bridgeId);
  }

  list(): BridgeRecord[] {
    return [...this.#bridges.values()];
  }

  /** Find a bridge serving the given project directory (exact match for now). */
  byCwd(cwd: string): BridgeRecord | undefined {
    return this.list().find((b) => b.cwd === cwd);
  }
}
