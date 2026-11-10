/**
 * Transcript cache built from `session/update` events (stage 0 findings):
 *
 * - chunked messages keyed by `messageId` (thoughts carry a `:reasoning:N` suffix)
 * - tool calls keyed by `toolCallId`, merged across `tool_call`/`tool_call_update`
 * - `usage_update` / `available_commands_update` replace per-session state
 * - a `session/load` triggers a full transcript replay → the session is
 *   cleared when Zed requests the load (see BridgeHub) so history never doubles
 */
export type TranscriptRole = "user" | "agent" | "thought";

/** Subagent marker for items produced by a child (task tool) session. */
export interface SubagentTag {
  sessionId?: string;
  title?: string;
  agent?: string;
  depth?: number;
}

export interface TranscriptMessage {
  kind: "message";
  key: string;
  role: TranscriptRole;
  messageId: string;
  text: string;
  /** Inline images attached to the message (ACP `ImageContent` chunks). */
  images?: Array<{ data: string; mimeType: string }>;
  /** Present when the chunk came from a child (subagent) session. */
  subagent?: SubagentTag;
}

export interface TranscriptToolCall {
  kind: "tool_call";
  key: string;
  toolCallId: string;
  name?: string;
  title?: string;
  toolKind?: string;
  status?: string;
  locations?: unknown;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: unknown;
  /** Present when the call came from a child (subagent) session. */
  subagent?: SubagentTag;
}

export interface TranscriptRaw {
  kind: "raw";
  key: string;
  sessionUpdate: string;
  update: unknown;
}

export type TranscriptItem = TranscriptMessage | TranscriptToolCall | TranscriptRaw;

export interface TranscriptSession {
  sessionId: string;
  bridgeId?: string;
  title?: string;
  updatedAt: number;
  items: Map<string, TranscriptItem>;
  order: string[];
  usage?: unknown;
  commands?: unknown;
}

export interface TranscriptSnapshot {
  sessionId: string;
  bridgeId?: string;
  title?: string;
  updatedAt: number;
  usage?: unknown;
  commands?: unknown;
  items: TranscriptItem[];
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function textOf(content: unknown): string {
  const rec = asRecord(content);
  const text = rec?.["text"];
  return typeof text === "string" ? text : "";
}

/** ACP `ImageContent` chunk → inline image descriptor (null for other content). */
function imageOf(content: unknown): { data: string; mimeType: string } | undefined {
  const rec = asRecord(content);
  if (rec?.["type"] !== "image") return undefined;
  const data = rec["data"];
  const mimeType = rec["mimeType"];
  if (typeof data !== "string" || typeof mimeType !== "string") return undefined;
  return { data, mimeType };
}

export class TranscriptCache {
  #sessions = new Map<string, TranscriptSession>();

  get(sessionId: string): TranscriptSession | undefined {
    return this.#sessions.get(sessionId);
  }

  clear(sessionId: string): void {
    this.#sessions.delete(sessionId);
  }

  summaries(): Array<{ sessionId: string; title?: string; items: number }> {
    return [...this.#sessions.values()].map((s) => ({
      sessionId: s.sessionId,
      title: s.title,
      items: s.order.length,
    }));
  }

  snapshot(sessionId: string): TranscriptSnapshot | undefined {
    const s = this.#sessions.get(sessionId);
    if (!s) return undefined;
    return {
      sessionId: s.sessionId,
      bridgeId: s.bridgeId,
      title: s.title,
      updatedAt: s.updatedAt,
      ...(s.usage !== undefined ? { usage: s.usage } : {}),
      ...(s.commands !== undefined ? { commands: s.commands } : {}),
      items: s.order.map((key) => s.items.get(key)!).filter(Boolean),
    };
  }

  apply(
    bridgeId: string,
    sessionId: string,
    update: unknown,
    child?: { sessionId?: string; title?: string; agent?: string; depth?: number },
  ): void {
    const u = asRecord(update);
    if (!u) return;
    const session = this.#ensure(sessionId);
    session.bridgeId = bridgeId;
    session.updatedAt = Date.now();
    const kind = str(u["sessionUpdate"]);
    const subagent =
      child !== undefined
        ? {
            ...(child.sessionId !== undefined ? { sessionId: child.sessionId } : {}),
            ...(child.title !== undefined ? { title: child.title } : {}),
            ...(child.agent !== undefined ? { agent: child.agent } : {}),
            ...(child.depth !== undefined ? { depth: child.depth } : {}),
          }
        : undefined;

    const title = str(u["sessionTitle"]);
    if (title) session.title = title;

    switch (kind) {
      case "user_message_chunk":
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        const messageId = str(u["messageId"]) ?? `anon:${session.order.length}`;
        const key = `m:${messageId}`;
        let item = session.items.get(key) as TranscriptMessage | undefined;
        if (!item) {
          item = {
            kind: "message",
            key,
            role:
              kind === "user_message_chunk"
                ? "user"
                : kind === "agent_message_chunk"
                  ? "agent"
                  : "thought",
            messageId,
            text: "",
            ...(subagent ? { subagent } : {}),
          };
          session.items.set(key, item);
          session.order.push(key);
        }
        item.text += textOf(u["content"]);
        const image = imageOf(u["content"]);
        if (image) (item.images ??= []).push(image);
        return;
      }
      case "tool_call":
      case "tool_call_update": {
        const toolCallId = str(u["toolCallId"]) ?? `anon:${session.order.length}`;
        const key = `t:${toolCallId}`;
        let item = session.items.get(key) as TranscriptToolCall | undefined;
        if (!item) {
          item = {
            kind: "tool_call",
            key,
            toolCallId,
            ...(subagent ? { subagent } : {}),
          };
          session.items.set(key, item);
          session.order.push(key);
        }
        const name = str(u["name"]);
        if (name !== undefined) item.name = name;
        const itemTitle = str(u["title"]);
        if (itemTitle !== undefined) item.title = itemTitle;
        const toolKind = str(u["kind"]);
        if (toolKind !== undefined) item.toolKind = toolKind;
        const status = str(u["status"]);
        if (status !== undefined) item.status = status;
        if (u["locations"] !== undefined) item.locations = u["locations"];
        if (u["rawInput"] !== undefined) item.rawInput = u["rawInput"];
        if (u["rawOutput"] !== undefined) item.rawOutput = u["rawOutput"];
        if (u["content"] !== undefined) item.content = u["content"];
        return;
      }
      case "usage_update":
        session.usage = update;
        return;
      case "config_option_update":
        // config is tracked per-session in the registry (session/config), not
        // in the transcript
        return;
      case "available_commands_update":
        session.commands = u["availableCommands"];
        return;
      default: {
        if (kind === undefined) return;
        // plan / retry / compaction / future kinds: keep raw, in order
        const key = `r:${session.order.length}`;
        const item: TranscriptRaw = { kind: "raw", key, sessionUpdate: kind, update };
        session.items.set(key, item);
        session.order.push(key);
        return;
      }
    }
  }

  #ensure(sessionId: string): TranscriptSession {
    let s = this.#sessions.get(sessionId);
    if (!s) {
      s = { sessionId, updatedAt: Date.now(), items: new Map(), order: [] };
      this.#sessions.set(sessionId, s);
    }
    return s;
  }
}
