import type { JsonRpcId, JsonRpcMessage, JsonRpcResponse } from "@zor/shared";
import { resultOf } from "./json.js";
import { isResponse } from "./rpc.js";

/**
 * First-answer-wins broker for agent-initiated JSON-RPC requests (plan §6.2).
 *
 * `session/request_permission` and `elicitation/create` share the same
 * contract: exactly one response to the agent. The request is forwarded to Zed
 * (native dialog) and pushed to the phone; whoever answers first wins, the
 * second answer is dropped and logged.
 *
 * The two kinds differ only in the response envelope: permissions answer with
 * `{update}`-wrapped results, elicitations with a raw `{action, content}`.
 */
export type ClientResponseDecision = "forward" | "drop" | "unknown";

export type BrokerKind = "permission" | "elicitation";

export interface PermissionBrokerHooks {
  /** Send a JSON-RPC response (result) to the agent for its request. */
  sendResponseToAgent(requestId: JsonRpcId, result: unknown): void;
  onResponded(
    requestId: JsonRpcId,
    sessionId: string,
    source: "zed" | "remote",
    update: unknown,
    kind: BrokerKind,
  ): void;
  onLog(level: "info" | "warn" | "error", message: string, data?: unknown): void;
}

export class PermissionBroker {
  #open = new Map<
    JsonRpcId,
    { sessionId: string; kind: BrokerKind; answeredBy: "zed" | "remote" | null }
  >();

  constructor(private readonly hooks: PermissionBrokerHooks) {}

  /** Agent issued a request (the message itself is forwarded to Zed). */
  agentRequest(requestId: JsonRpcId, sessionId: string, kind: BrokerKind = "permission"): void {
    this.#open.set(requestId, { sessionId, kind, answeredBy: null });
  }

  /** A response arrived from Zed. Decide whether to forward it to the agent. */
  clientResponse(msg: JsonRpcMessage): ClientResponseDecision {
    if (!isResponse(msg)) return "unknown";
    const entry = this.#open.get(msg.id);
    if (!entry) return "unknown";
    if (entry.answeredBy === null) {
      entry.answeredBy = "zed";
      this.hooks.onResponded(
        msg.id,
        entry.sessionId,
        "zed",
        extractUpdate(resultOf(msg)),
        entry.kind,
      );
      return "forward";
    }
    this.hooks.onLog(
      "warn",
      `dropped duplicate ${entry.kind} response (request ${String(msg.id)} already answered by ${entry.answeredBy})`,
    );
    return "drop";
  }

  /** Phone answered first. Sends the response to the agent. */
  remoteRespond(
    requestId: JsonRpcId,
    update: unknown,
  ): { ok: true } | { ok: false; error: string } {
    const entry = this.#open.get(requestId);
    if (!entry) return { ok: false, error: `unknown request ${String(requestId)}` };
    if (entry.answeredBy !== null) {
      return {
        ok: false,
        error: `${entry.kind} request ${String(requestId)} already answered by ${entry.answeredBy}`,
      };
    }
    entry.answeredBy = "remote";
    // ACP v1: both permissions ({outcome: …}) and elicitations ({action, …})
    // respond with the raw payload — the {update} wrapper is pre-v1 only
    // (v1 agents treat it as a cancelled/rejected permission).
    const result = update;
    this.hooks.sendResponseToAgent(requestId, result);
    this.hooks.onResponded(requestId, entry.sessionId, "remote", update, entry.kind);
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
