import type { JsonRpcErrorObj, JsonRpcId, JsonRpcMessage, JsonRpcResponse } from "@zor/shared";
import { IdAllocator, isResponse, serializeMessage } from "./rpc.js";

export interface PendingMeta {
  method: string;
  kind: "prompt" | "new-session" | "list" | "other";
  sessionId?: string;
}

export class RpcFailure extends Error {
  constructor(readonly error: JsonRpcErrorObj) {
    super(error.message);
    this.name = "RpcFailure";
  }
}

/**
 * Injects ACP requests into the agent on behalf of the daemon.
 *
 * Ids live in a separate namespace (`zor:N`), and the agent's responses are
 * intercepted and *suppressed* so Zed never sees a reply for an id it never
 * issued (plan §6.3.3).
 */
export class Injector {
  #ids = new IdAllocator("zor");
  #pending = new Map<
    string,
    { settle: (msg: JsonRpcResponse) => void; timer: NodeJS.Timeout; meta: PendingMeta }
  >();

  constructor(
    private readonly sendToAgent: (line: string) => void,
    private readonly onSettled?: (meta: PendingMeta, msg: JsonRpcResponse | null) => void,
  ) {}

  /**
   * Call for every agent→Zed line before forwarding.
   * Returns `true` when the response belongs to an injected request
   * (it must NOT be forwarded to Zed).
   */
  routeAgentResponse(msg: JsonRpcMessage): boolean {
    if (!isResponse(msg)) return false;
    const response = msg;
    const key = String(response.id);
    const pending = this.#pending.get(key);
    if (!pending) return false;
    this.#pending.delete(key);
    clearTimeout(pending.timer);
    pending.settle(response);
    this.onSettled?.(pending.meta, response);
    return true;
  }

  request(
    method: string,
    params: unknown,
    opts: { timeoutMs?: number; meta?: PendingMeta } = {},
  ): Promise<JsonRpcResponse> {
    const id = this.#ids.next();
    const meta = opts.meta ?? { method, kind: "other" as const };
    const timeoutMs = opts.timeoutMs ?? 30_000;
    return new Promise((resolve, reject) => {
      const settle = (msg: JsonRpcResponse | null) => {
        if (msg) {
          if ("error" in msg && msg.error !== undefined) reject(new RpcFailure(msg.error));
          else resolve(msg);
        } else {
          reject(new Error(`acp-proxy: timeout waiting for ${method}`));
        }
      };
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        this.onSettled?.(meta, null);
        reject(new Error(`acp-proxy: timeout waiting for ${method}`));
      }, timeoutMs);
      this.#pending.set(id, { settle, timer, meta });
      this.sendToAgent(serializeMessage({ jsonrpc: "2.0", id, method, params }));
    });
  }

  /** Fire-and-forget notification (e.g. `session/cancel`). */
  notification(method: string, params: unknown): void {
    this.sendToAgent(serializeMessage({ jsonrpc: "2.0", method, params }));
  }

  /** Respond to an agent-issued request (permission answers). */
  respondToAgent(requestId: JsonRpcId, result: unknown): void {
    this.sendToAgent(
      serializeMessage({ jsonrpc: "2.0", id: requestId, result } as JsonRpcResponse),
    );
  }
}
