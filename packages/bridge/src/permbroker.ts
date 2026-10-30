import type { JsonRpcId, JsonRpcMessage, JsonRpcResponse } from "@zor/shared";
import { resultOf } from "./json.js";
import { isResponse } from "./rpc.js";

/**
 * Permission race broker (plan §6.2).
 *
 * `session/request_permission` is forwarded to Zed (native dialog) and pushed
 * to the phone. The JSON-RPC contract allows exactly one response to the
 * agent; whoever answers first wins, the second answer is dropped and logged.
 */
export type ClientResponseDecision = "forward" | "drop" | "unknown";

export interface PermissionBrokerHooks {
  /** Send a JSON-RPC response (result) to the agent for its permission request. */
  sendResponseToAgent(requestId: JsonRpcId, result: unknown): void;
  onResponded(
    requestId: JsonRpcId,
    sessionId: string,
    source: "zed" | "remote",
    update: unknown,
  ): void;
  onLog(level: "info" | "warn" | "error", message: string, data?: unknown): void;
}

export class PermissionBroker {
  #open = new Map<JsonRpcId, { sessionId: string; answeredBy: "zed" | "remote" | null }>();

  constructor(private readonly hooks: PermissionBrokerHooks) {}

  /** Agent asked for permission (message will be forwarded to Zed). */
  agentRequest(requestId: JsonRpcId, sessionId: string): void {
    this.#open.set(requestId, { sessionId, answeredBy: null });
  }

  /** A response arrived from Zed. Decide whether to forward it to the agent. */
  clientResponse(msg: JsonRpcMessage): ClientResponseDecision {
    if (!isResponse(msg)) return "unknown";
    const entry = this.#open.get(msg.id);
    if (!entry) return "unknown";
    if (entry.answeredBy === null) {
      entry.answeredBy = "zed";
      this.hooks.onResponded(msg.id, entry.sessionId, "zed", extractUpdate(resultOf(msg)));
      return "forward";
    }
    this.hooks.onLog(
      "warn",
      `dropped duplicate permission response (request ${String(msg.id)} already answered by ${entry.answeredBy})`,
    );
    return "drop";
  }

  /** Phone answered first. Sends the response to the agent. */
  remoteRespond(
    requestId: JsonRpcId,
    update: unknown,
  ): { ok: true } | { ok: false; error: string } {
    const entry = this.#open.get(requestId);
    if (!entry) return { ok: false, error: `unknown permission request ${String(requestId)}` };
    if (entry.answeredBy !== null) {
      return {
        ok: false,
        error: `permission request ${String(requestId)} already answered by ${entry.answeredBy}`,
      };
    }
    entry.answeredBy = "remote";
    // ACP: the client answers `session/request_permission` with result = { update }.
    this.hooks.sendResponseToAgent(requestId, { update });
    this.hooks.onResponded(requestId, entry.sessionId, "remote", update);
    return { ok: true };
  }

  /** Turn ended / cancelled: OpenCode rejects pending requests itself. */
  clearSession(sessionId: string): void {
    for (const [id, entry] of this.#open) {
      if (entry.sessionId === sessionId) this.#open.delete(id);
    }
  }
}

function extractUpdate(result: unknown): unknown {
  if (
    result !== null &&
    typeof result === "object" &&
    "update" in (result as Record<string, unknown>)
  ) {
    return (result as Record<string, unknown>)["update"];
  }
  return result;
}
