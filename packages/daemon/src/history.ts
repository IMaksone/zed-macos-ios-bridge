/**
 * Read-only access to the OpenCode background service (`opencode serve --service`)
 * for session titles and full message history (plan §8.5).
 *
 * Why: the live transcript cache only fills from ACP `session/update` events the
 * daemon happens to observe, and live sessions never receive a title over ACP
 * (no `sessionTitle` update in practice — stage 0 findings). OpenCode persists
 * every session (including ACP ones created by Zed) in its shared storage, and
 * the background service exposes it over a local HTTP API:
 *
 *   GET /api/session                    → sessions with titles/tokens/time
 *   GET /api/session/{id}/message       → full message history with parts
 *
 * Auth: HTTP Basic (`opencode` + password). The service writes its URL and
 * password to ~/.local/state/opencode/service.json and rotates both on restart,
 * so the file is re-read lazily and on auth/connection failures.
 *
 * Everything here is read-only: nothing is ever sent to the agent process.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { TranscriptItem, TranscriptMessage, TranscriptToolCall } from "./transcript.js";

export interface ServiceSession {
  sessionId: string;
  /** Parent session id for subagent (task tool) sessions, else undefined. */
  parentId?: string;
  title?: string;
  directory?: string;
  agent?: string;
  modelId?: string;
  providerId?: string;
  created: number;
  updated: number;
}

/**
 * Storage shape of one message (subset we map): `{id, type, time, content: parts[]}`.
 * User messages carry `text` + `files` instead of `content[]` (verified against
 * the live service, opencode 2.1.4).
 */
export interface HistoryMessage {
  id: string;
  type?: string;
  time?: { created?: number } & Record<string, unknown>;
  content?: Array<Record<string, unknown>>;
  text?: string;
  files?: unknown[];
}

/** HistoryMessage plus the child session it came from (subagent transcripts). */
export type TaggedHistoryMessage = HistoryMessage & {
  subagent?: { sessionId: string; title?: string; agent?: string; depth?: number };
};

interface ServiceFile {
  url?: string;
  password?: string;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

export function serviceFilePath(): string {
  return join(homedir(), ".local", "state", "opencode", "service.json");
}

export class OpenCodeHistory {
  #service: ServiceFile | null = null;
  #sessions: { at: number; data: ServiceSession[] } | null = null;
  /** Session list TTL — full pages are not free; titles/parents are slow-moving. */
  readonly sessionsTtlMs = 30_000;
  /** Page size / page caps for the paginated service API (limit > 200 → HTTP 400). */
  readonly pageSize = 200;
  readonly maxMessagePages = 10;
  readonly maxSessionPages = 5;

  /** Fixed service endpoint (tests); production reads service.json lazily. */
  constructor(private readonly serviceOverride?: ServiceFile) {}

  #readService(): ServiceFile | null {
    if (this.serviceOverride) return this.serviceOverride;
    try {
      return JSON.parse(readFileSync(serviceFilePath(), "utf8")) as ServiceFile;
    } catch {
      return null;
    }
  }

  async #get<T>(path: string): Promise<T> {
    let svc = this.#service ?? this.#readService();
    if (!svc?.url || !svc.password) {
      svc = this.#readService();
      this.#service = svc;
    }
    if (!svc?.url || !svc.password) {
      throw new Error("opencode background service is not running (service.json not found)");
    }

    const attempt = async (s: ServiceFile): Promise<Response> =>
      fetch(`${s.url}${path}`, {
        headers: {
          authorization: `Basic ${Buffer.from(`opencode:${s.password}`).toString("base64")}`,
        },
        signal: AbortSignal.timeout(5_000),
      });

    let res: Response;
    try {
      res = await attempt(svc);
    } catch (err) {
      // The service may have restarted on a new port: re-read once and retry.
      const fresh = this.#readService();
      if (!fresh?.url || !fresh.password) throw err;
      if (fresh.url === svc.url && fresh.password === svc.password) throw err;
      this.#service = fresh;
      res = await attempt(fresh);
    }
    if (res.status === 401) {
      const fresh = this.#readService();
      if (fresh?.url && fresh.password && fresh.password !== svc.password) {
        this.#service = fresh;
        res = await attempt(fresh);
      }
    }
    if (!res.ok) throw new Error(`history service ${path}: HTTP ${res.status}`);
    return (await res.json()) as T;
  }

  /** One endpoint paged through `?cursor=` until exhausted (or the page cap). */
  async #getPaged<T>(path: string, maxPages: number): Promise<T[]> {
    const out: T[] = [];
    const sep = path.includes("?") ? "&" : "?";
    let url = `${path}${sep}limit=${this.pageSize}`;
    for (let page = 0; page < maxPages; page++) {
      const payload = await this.#get<{ data?: T[]; cursor?: { next?: string } }>(url);
      const rows = payload.data ?? [];
      out.push(...rows);
      const next = payload.cursor?.next;
      if (rows.length === 0 || !next) break;
      url = `${path}${sep}limit=${this.pageSize}&cursor=${encodeURIComponent(next)}`;
    }
    return out;
  }

  /** All sessions known to the background service (across every project). */
  async sessions(): Promise<ServiceSession[]> {
    const now = Date.now();
    if (this.#sessions && now - this.#sessions.at < this.sessionsTtlMs) {
      return this.#sessions.data;
    }
    const data = mapServiceSessions(
      await this.#getPaged<Record<string, unknown>>("/api/session", this.maxSessionPages),
    );
    this.#sessions = { at: now, data };
    return data;
  }

  /** Direct child sessions of `parentId` (subagent task sessions). */
  async #childrenOf(parentId: string): Promise<ServiceSession[]> {
    const all = await this.sessions().catch(() => [] as ServiceSession[]);
    return all.filter((s) => s.parentId === parentId);
  }

  /**
   * Full message history of one session, oldest first.
   *
   * The service returns newest-first and caps at 50 rows by default; `limit`
   * maxes out at 200 — larger chats need cursor paging (all verified live).
   */
  async messages(sessionId: string): Promise<HistoryMessage[]> {
    const rows = await this.#getPaged<HistoryMessage>(
      `/api/session/${encodeURIComponent(sessionId)}/message`,
      this.maxMessagePages,
    );
    return normalizeHistoryMessages(rows);
  }

  /**
   * Full transcript of one session INCLUDING subagent (child) sessions:
   * every child's messages are interleaved by creation time and tagged with
   * the child session id/title/agent for rendering ("🤖 subagent" badge).
   */
  async mergedMessages(sessionId: string): Promise<TaggedHistoryMessage[]> {
    const children = await this.#childrenOf(sessionId);
    const fetches: Array<Promise<TaggedHistoryMessage[]>> = [
      this.messages(sessionId),
      ...children.map((child) =>
        this.messages(child.sessionId).then((rows) =>
          rows.map((row) => ({
            ...row,
            subagent: {
              sessionId: child.sessionId,
              ...(child.title !== undefined ? { title: child.title } : {}),
              ...(child.agent !== undefined ? { agent: child.agent } : {}),
              depth: 1,
            },
          })),
        ),
      ),
    ];
    const groups = await Promise.all(fetches);
    // stable merge by creation time (rows within a group are already oldest-first)
    return groups
      .flat()
      .map((row, idx) => ({ row, idx }))
      .sort((a, b) => {
        const left = createdOf(a.row);
        const right = createdOf(b.row);
        if (left !== right) return left - right;
        return a.idx - b.idx;
      })
      .map(({ row }) => row);
  }

  async available(): Promise<boolean> {
    try {
      await this.sessions();
      return true;
    } catch {
      return false;
    }
  }
}

// ---- pure mapping (unit-tested) ----

/**
 * The background service lists messages newest-first. The transcript merge
 * needs oldest-first — flip the page, then a stable sort by creation time as a
 * guard (rows without a timestamp keep their flipped position).
 * Regression: history used to be mapped in service order, putting the latest
 * agent message at the TOP of the chat.
 */
export function normalizeHistoryMessages(messages: HistoryMessage[]): HistoryMessage[] {
  return [...messages].reverse().sort((a, b) => createdOf(a) - createdOf(b));
}

function createdOf(m: HistoryMessage): number {
  const created = m.time?.created;
  return typeof created === "number" && Number.isFinite(created) ? created : 0;
}

/** Normalize `GET /api/session` rows to ServiceSession. */
export function mapServiceSessions(raw: unknown[]): ServiceSession[] {
  const out: ServiceSession[] = [];
  for (const entry of raw) {
    const rec = asRecord(entry);
    const id = str(rec?.["id"]);
    if (!rec || !id) continue;
    const time = asRecord(rec["time"]);
    const model = asRecord(rec["model"]);
    const location = asRecord(rec["location"]);
    out.push({
      sessionId: id,
      ...(str(rec["parentID"]) !== undefined ? { parentId: str(rec["parentID"]) } : {}),
      title: str(rec["title"]),
      directory: str(location?.["directory"]),
      agent: str(rec["agent"]),
      modelId: str(model?.["id"]),
      providerId: str(model?.["providerID"]),
      created: Number(time?.["created"] ?? 0),
      updated: Number(time?.["updated"] ?? 0),
    });
  }
  return out;
}

/** Storage `files` row → display name for the 📎 placeholder. */
function fileNameOf(file: unknown): string | undefined {
  const rec = asRecord(file);
  const path = str(rec?.["path"]) ?? str(rec?.["name"]) ?? str(rec?.["url"]);
  if (path) return path.split("/").pop() || path;
  const id = str(rec?.["id"]);
  return id;
}

/**
 * Storage message content parts for mapping. User messages in opencode ≥2.1
 * carry `text` (+ `files`) instead of a `content[]` array — synthesize parts
 * so both shapes flow through one path (verified live, regression: user
 * messages used to vanish from history-rendered transcripts).
 */
function partsOf(msg: TaggedHistoryMessage): Array<Record<string, unknown>> {
  if (Array.isArray(msg.content)) return msg.content;
  const parts: Array<Record<string, unknown>> = [];
  if (typeof msg.text === "string" && msg.text.length > 0) {
    parts.push({ type: "text", text: msg.text });
  }
  for (const file of msg.files ?? []) {
    const label = `📎 ${fileNameOf(file) ?? "файл"}`;
    // separate attachments from the text (and from each other) with a newline
    parts.push({ type: "text", text: parts.length > 0 ? `\n${label}` : label });
  }
  return parts;
}

const TOOL_STATUS_MAP: Record<string, string> = {
  pending: "pending",
  running: "in_progress",
  completed: "completed",
  failed: "failed",
};

/**
 * Convert stored messages into TranscriptItems whose keys match the live ACP
 * cache exactly (stage 0 + storage verification):
 *
 *   reasoning part i  → `m:<messageId>:reasoning:<i>`   (live: `:reasoning:0`…)
 *   text part         → `m:<messageId>`                 (role user/agent)
 *   tool part         → `t:<part.id>`                   (part.id == ACP toolCallId)
 *
 * This makes history/live merging a plain key-set union. Rows tagged with a
 * `subagent` child session propagate the tag onto their items.
 */
export function mapHistoryMessages(messages: TaggedHistoryMessage[]): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  const textByKey = new Map<string, TranscriptMessage>();

  for (const msg of messages) {
    const role = msg.type === "user" ? "user" : msg.type === "assistant" ? "agent" : undefined;
    if (!role) continue; // system/other kinds are not transcript messages

    const subagent = msg.subagent;
    let reasoning = 0;
    for (const part of partsOf(msg)) {
      const type = part["type"];

      if (type === "reasoning") {
        const messageId = `${msg.id}:reasoning:${reasoning++}`;
        items.push({
          kind: "message",
          key: `m:${messageId}`,
          role: "thought",
          messageId,
          text: typeof part["text"] === "string" ? part["text"] : "",
          ...(subagent ? { subagent } : {}),
        });
        continue;
      }

      if (type === "text") {
        const chunk = typeof part["text"] === "string" ? part["text"] : "";
        const key = `m:${msg.id}`;
        const existing = textByKey.get(key);
        if (existing) {
          existing.text += chunk;
        } else {
          const item: TranscriptMessage = {
            kind: "message",
            key,
            role,
            messageId: msg.id,
            text: chunk,
            ...(subagent ? { subagent } : {}),
          };
          textByKey.set(key, item);
          items.push(item);
        }
        continue;
      }

      if (type === "tool") {
        const toolCallId =
          typeof part["id"] === "string" ? part["id"] : `anon:${msg.id}:${items.length}`;
        const state = asRecord(part["state"]);
        const mapped = TOOL_STATUS_MAP[String(state?.["status"])];
        const output =
          state?.["output"] !== undefined
            ? state?.["output"]
            : state?.["error"] !== undefined
              ? state?.["error"]
              : undefined;
        const item: TranscriptToolCall = {
          kind: "tool_call",
          key: `t:${toolCallId}`,
          toolCallId,
          ...(str(part["name"]) !== undefined ? { name: str(part["name"]) } : {}),
          ...(mapped !== undefined ? { status: mapped } : {}),
          ...(state?.["input"] !== undefined ? { rawInput: state?.["input"] } : {}),
          ...(output !== undefined ? { rawOutput: output } : {}),
          ...(subagent ? { subagent } : {}),
        };
        items.push(item);
        continue;
      }

      // step-start and future part kinds: skipped
    }
  }
  return items;
}
