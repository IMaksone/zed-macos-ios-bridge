/**
 * Minimal ACP agent used by the bridge test-suite.
 * Speaks just enough nd-JSON JSON-RPC to exercise the proxy:
 * initialize / initialized / session/new / session/prompt (+ permission) /
 * session/cancel / session/list / session/load.
 *
 * If MOCK_MARK_DIR is set, writes a marker file there when a duplicate
 * permission response arrives (must never happen through the proxy).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const MARK_DIR = process.env["MOCK_MARK_DIR"];
const PROMPT_NEEDS_PERMISSION = "PERM";

let sessionCounter = 0;
const sessions = new Map<string, { title?: string }>();
let permCounter = 0;
const answeredPerms = new Set<string>();

interface PromptState {
  id: number | string;
  sessionId: string;
  needsPerm: boolean;
  permId?: string;
}
let promptPending: PromptState | null = null;

const send = (msg: unknown): void => {
  process.stdout.write(JSON.stringify(msg) + "\n");
};
const respond = (id: number | string, result: unknown): void =>
  send({ jsonrpc: "2.0", id, result });
const respondError = (id: number | string, message: string): void =>
  send({ jsonrpc: "2.0", id, error: { code: -32800, message } });

function promptText(params: unknown): string {
  const p = params as { prompt?: Array<{ type: string; text?: string }> } | null;
  return p?.prompt?.find((b) => b.type === "text")?.text ?? "";
}

function finishTurn(): void {
  if (!promptPending) return;
  const pending = promptPending;
  promptPending = null;
  respond(pending.id, { stopReason: "end_turn" });
}

function markDuplicate(permId: string): void {
  if (!MARK_DIR) return;
  mkdirSync(MARK_DIR, { recursive: true });
  writeFileSync(`${MARK_DIR}/duplicate-perm-response`, permId);
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const text = line.trim();
  if (!text) return;
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return;
  }
  const id = msg["id"] as number | string | undefined;
  const method = msg["method"];
  const params = msg["params"] as Record<string, unknown> | undefined;

  if (typeof method === "string") {
    if (id === undefined) {
      // notification
      if (method === "session/cancel" && promptPending) {
        const pending = promptPending;
        promptPending = null;
        if (pending.permId)
          send({
            jsonrpc: "2.0",
            id: pending.permId,
            error: { code: -32800, message: "cancelled" },
          });
        respondError(pending.id, "cancelled");
      }
      return;
    }
    switch (method) {
      case "initialize":
        respond(id, {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true, promptCompletion: false },
          authMethods: [],
        });
        return;
      case "session/new": {
        sessionCounter += 1;
        const sessionId = `sess-${sessionCounter}`;
        sessions.set(sessionId, {});
        respond(id, { sessionId, cwd: params?.["cwd"] ?? process.cwd() });
        return;
      }
      case "session/load": {
        const sessionId = String(params?.["sessionId"] ?? "sess-unknown");
        if (!sessions.has(sessionId)) sessions.set(sessionId, {});
        respond(id, { sessionId });
        return;
      }
      case "session/list": {
        respond(id, {
          sessions: [...sessions.entries()].map(([sessionId, s]) => ({
            sessionId,
            title: s.title,
          })),
        });
        return;
      }
      case "session/set_config_option": {
        const configId = String(params?.["configId"] ?? "");
        if (MARK_DIR && configId) {
          mkdirSync(MARK_DIR, { recursive: true });
          writeFileSync(
            `${MARK_DIR}/config-${configId}`,
            JSON.stringify(params?.["value"] ?? null),
          );
        }
        respond(id, { applied: true });
        return;
      }
      case "session/prompt": {
        const sessionId = String(params?.["sessionId"] ?? "");
        if (!sessions.has(sessionId)) {
          respondError(id, `unknown session ${sessionId}`);
          return;
        }
        const text = promptText(params);
        promptPending = { id, sessionId, needsPerm: text.includes(PROMPT_NEEDS_PERMISSION) };
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId, update: { sessionTitle: `Mock ${sessionId}` } },
        });
        if (promptPending.needsPerm) {
          permCounter += 1;
          const permId = `perm-${permCounter}`;
          promptPending.permId = permId;
          send({
            jsonrpc: "2.0",
            id: permId,
            method: "session/request_permission",
            params: {
              sessionId,
              options: [
                { id: "once", name: "Allow once" },
                { id: "always", name: "Always" },
                { id: "reject", name: "Reject" },
              ],
            },
          });
        } else {
          finishTurn();
        }
        return;
      }
      default:
        respondError(id, `method not found: ${method}`);
        return;
    }
  }

  // response to one of our requests (permission answer)
  if (id !== undefined) {
    const permId = String(id);
    if (answeredPerms.has(permId)) {
      markDuplicate(permId);
      return;
    }
    answeredPerms.add(permId);
    if (promptPending && promptPending.permId === permId) finishTurn();
  }
});

process.stdin.on("end", () => process.exit(0));
