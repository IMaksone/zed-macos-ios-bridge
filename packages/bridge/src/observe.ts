import type {
  BridgeEvent,
  JsonRpcId,
  JsonRpcMessage,
  JsonRpcResponse,
  SessionInfo,
  SessionStatus,
} from "@zor/shared";
import { RELAYED_METHODS } from "@zor/shared";
import { asRecord, errorOf, num, resultOf, str } from "./json.js";
import { isNotification, isRequest, isResponse } from "./rpc.js";

/**
 * Watches both directions of the ACP channel and derives the session state
 * machine (plan §6.4): idle / busy / waiting_permission, plus session
 * registry, permission bookkeeping and v2 transcript signals.
 */
export class Observer {
  readonly sessions = new Map<string, SessionInfo>();

  #clientInitId: JsonRpcId | null = null;
  #pendingNew = new Map<JsonRpcId, { cwd?: string; mcpServers?: unknown }>();
  #pendingLoad = new Map<JsonRpcId, string>();
  #pendingPrompt = new Map<JsonRpcId, string>();
  /** Zed-initiated `session/set_config_option` requests: id → sessionId (response carries configOptions). */
  #pendingSetConfig = new Map<JsonRpcId, string>();
  #openPerms = new Map<JsonRpcId, string>();
  /** Open `elicitation/create` requests: id → sessionId (agent questions). */
  #openElicitations = new Map<JsonRpcId, string>();
  /** Latest config values Zed applied (configId → value), e.g. model/effort/mode. */
  readonly #configValues = new Map<string, unknown>();

  constructor(
    private readonly bridgeId: string,
    private readonly emit: (ev: BridgeEvent) => void,
  ) {}

  snapshot(): SessionInfo[] {
    return [...this.sessions.values()].map((s) => ({ ...s, childSessions: [...s.childSessions] }));
  }

  /** Latest config option values Zed applied (for remote-created threads). */
  latestConfigValues(): Record<string, unknown> {
    return Object.fromEntries(this.#configValues);
  }

  /** Harvest `configOptions[]`.currentValue from session/new|load responses. */
  #harvestConfigOptions(result: Record<string, unknown> | null): void {
    const options = result?.["configOptions"];
    if (!Array.isArray(options)) return;
    for (const opt of options) {
      const rec = asRecord(opt);
      const configId = str(rec?.["id"]);
      if (configId && rec && "currentValue" in rec) {
        this.#configValues.set(configId, rec["currentValue"]);
      }
    }
  }

  /**
   * Store the full `configOptions` for a session and emit `session/config`
   * (daemon keeps them for the phone's model/effort/mode pickers).
   */
  #noteSessionConfig(sessionId: string, options: unknown): void {
    if (!Array.isArray(options)) return;
    const session = this.#ensure(sessionId);
    session.configOptions = options;
    for (const opt of options) {
      const rec = asRecord(opt);
      const configId = str(rec?.["id"]);
      if (configId && rec && "currentValue" in rec) {
        this.#configValues.set(configId, rec["currentValue"]);
      }
    }
    this.emit({
      type: "session/config",
      bridgeId: this.bridgeId,
      sessionId,
      configOptions: options,
    });
  }

  /** Zed → agent message (already decided to be forwarded). */
  onClientMessage(msg: JsonRpcMessage): void {
    this.#relay("z2a", msg);
    if (isRequest(msg)) {
      const params = asRecord(msg.params);
      switch (msg.method) {
        case "initialize":
          this.#clientInitId = msg.id;
          this.emit({
            type: "capabilities/client",
            bridgeId: this.bridgeId,
            protocolVersion: num(params?.["protocolVersion"]),
            clientCapabilities: params?.["clientCapabilities"],
          });
          break;
        case "session/new":
          this.#pendingNew.set(msg.id, {
            cwd: str(params?.["cwd"]),
            mcpServers: params?.["mcpServers"],
          });
          break;
        case "session/load": {
          const sessionId = str(params?.["sessionId"]);
          if (sessionId) {
            this.#pendingLoad.set(msg.id, sessionId);
            this.#ensure(sessionId);
          }
          break;
        }
        case "session/prompt": {
          const sessionId = str(params?.["sessionId"]);
          if (sessionId) {
            this.#pendingPrompt.set(msg.id, sessionId);
            this.#ensure(sessionId);
            this.#setStatus(sessionId, "busy");
          }
          break;
        }
        case "session/set_config_option": {
          // Zed applies model/effort/mode after session/new|load — remember the
          // latest values to replicate them on remote-created threads.
          const configId = str(params?.["configId"]);
          if (configId && "value" in (params ?? {})) {
            this.#configValues.set(configId, params?.["value"]);
          }
          const sessionId = str(params?.["sessionId"]);
          if (sessionId) this.#pendingSetConfig.set(msg.id, sessionId);
          break;
        }
      }
      return;
    }
    if (isResponse(msg)) {
      // Zed answered a permission request → the agent resumes the turn.
      const sessionId = this.#openPerms.get(msg.id);
      if (sessionId !== undefined) {
        this.#openPerms.delete(msg.id);
        if (this.#noOpenPerms(sessionId)) this.#setStatus(sessionId, "busy");
      }
      // …or an elicitation (agent question) — same resume semantics.
      const elicitationSession = this.#openElicitations.get(msg.id);
      if (elicitationSession !== undefined) {
        this.#openElicitations.delete(msg.id);
        if (this.#noOpenElicitations(elicitationSession))
          this.#setStatus(elicitationSession, "busy");
      }
    }
  }

  /** Agent → Zed message (already decided to be forwarded). */
  onAgentMessage(msg: JsonRpcMessage): void {
    this.#relay("a2z", msg);
    if (isResponse(msg)) {
      if (this.#clientInitId !== null && msg.id === this.#clientInitId) {
        const result = asRecord(resultOf(msg));
        this.emit({
          type: "capabilities/agent",
          bridgeId: this.bridgeId,
          protocolVersion: num(result?.["protocolVersion"]),
          agentCapabilities: result?.["agentCapabilities"],
          authMethods: result?.["authMethods"],
        });
        this.#clientInitId = null;
        return;
      }
      const newParams = this.#pendingNew.get(msg.id);
      if (newParams !== undefined) {
        this.#pendingNew.delete(msg.id);
        const result = asRecord(resultOf(msg));
        const sessionId = str(result?.["sessionId"]);
        if (sessionId) {
          this.#addSession(sessionId, {
            cwd: newParams.cwd ?? str(result?.["cwd"]),
            mcpServers: newParams.mcpServers,
            origin: "zed",
          });
        }
        this.#harvestConfigOptions(result);
        if (sessionId) this.#noteSessionConfig(sessionId, result?.["configOptions"]);
        return;
      }
      const loadId = this.#pendingLoad.get(msg.id);
      if (loadId !== undefined) {
        this.#pendingLoad.delete(msg.id);
        const result = asRecord(resultOf(msg));
        const sessionId = str(result?.["sessionId"]) ?? loadId;
        // always emit: the session may exist silently (pre-created on the
        // request) — the daemon registry still needs the added event
        this.#addSession(sessionId, { origin: "zed" });
        // Zed does not re-send set_config_option after load — the response's
        // configOptions.currentValue is the persistent session config
        this.#harvestConfigOptions(result);
        this.#noteSessionConfig(sessionId, result?.["configOptions"]);
        return;
      }
      const setConfigSession = this.#pendingSetConfig.get(msg.id);
      if (setConfigSession !== undefined) {
        this.#pendingSetConfig.delete(msg.id);
        const result = asRecord(resultOf(msg));
        this.#noteSessionConfig(setConfigSession, result?.["configOptions"]);
        return;
      }
      const promptSession = this.#pendingPrompt.get(msg.id);
      if (promptSession !== undefined) {
        this.#pendingPrompt.delete(msg.id);
        this.#endTurn(promptSession, msg);
        return;
      }
      // Agent cancelled its own permission request (e.g. after session/cancel).
      const permSession = this.#openPerms.get(msg.id);
      if (permSession !== undefined) {
        this.#openPerms.delete(msg.id);
        if (this.#noOpenPerms(permSession)) this.#setStatus(permSession, "busy");
      }
      return;
    }
    if (isRequest(msg) && msg.method === "session/request_permission") {
      const params = asRecord(msg.params);
      const sessionId = str(params?.["sessionId"]);
      if (sessionId) {
        this.#ensure(sessionId);
        this.#openPerms.set(msg.id, sessionId);
        this.emit({
          type: "permission/requested",
          bridgeId: this.bridgeId,
          sessionId,
          requestId: msg.id,
          options: params?.["options"],
          ...(params?.["toolCall"] !== undefined ? { toolCall: params?.["toolCall"] } : {}),
        });
        this.#setStatus(sessionId, "waiting_permission");
      }
      return;
    }
    if (isRequest(msg) && msg.method === "elicitation/create") {
      // OpenCode asks the user a question (form/url) instead of a plain
      // permission — same waiting semantics, phone renders the form.
      const params = asRecord(msg.params);
      const sessionId = str(params?.["sessionId"]);
      if (sessionId) {
        this.#ensure(sessionId);
        this.#openElicitations.set(msg.id, sessionId);
        this.emit({
          type: "elicitation/requested",
          bridgeId: this.bridgeId,
          sessionId,
          requestId: msg.id,
          mode: str(params?.["mode"]),
          message: str(params?.["message"]),
          ...(params?.["requestedSchema"] !== undefined
            ? { requestedSchema: params?.["requestedSchema"] }
            : {}),
          ...(str(params?.["url"]) !== undefined ? { url: str(params?.["url"]) } : {}),
          ...(str(params?.["toolCallId"]) !== undefined
            ? { toolCallId: str(params?.["toolCallId"]) }
            : {}),
        });
        this.#setStatus(sessionId, "waiting_permission");
      }
      return;
    }
    if (isNotification(msg) && msg.method === "session/update") {
      const params = asRecord(msg.params);
      const sessionId = str(params?.["sessionId"]);
      if (!sessionId) return;
      const session = this.#ensure(sessionId);
      const update = params?.["update"];
      const updateRec = asRecord(update);
      // ACP v2: agent pushed new config (e.g. changed elsewhere) — feed the
      // pickers instead of the transcript renderer.
      if (str(updateRec?.["sessionUpdate"]) === "config_option_update") {
        this.#noteSessionConfig(sessionId, updateRec?.["configOptions"]);
        return;
      }
      const title = str(updateRec?.["sessionTitle"]);
      if (title) session.title = title.slice(0, 200);
      const child = childSessionOf(updateRec?._meta, params?._meta);
      if (child && !session.childSessions.includes(child.id)) session.childSessions.push(child.id);
      this.emit({
        type: "session/update",
        bridgeId: this.bridgeId,
        sessionId,
        update,
        ...(child ? { childSessionId: child.id } : {}),
        ...(child?.title !== undefined ? { childTitle: child.title } : {}),
        ...(child?.depth !== undefined ? { childDepth: child.depth } : {}),
      });
    }
  }

  // ---- flows initiated by the daemon (injected requests) ----

  /** Injected `session/prompt` started (the request itself is invisible to the router). */
  beginRemoteTurn(sessionId: string): void {
    this.#ensure(sessionId);
    this.#setStatus(sessionId, "busy");
  }

  /** `session/new` injected by us completed: register the remote session. */
  addRemoteSession(result: unknown, fallbackCwd: string | undefined, mcpServers: unknown): void {
    const rec = asRecord(result);
    const sessionId = str(rec?.["sessionId"]);
    if (sessionId) {
      this.#addSession(sessionId, {
        cwd: str(rec?.["cwd"]) ?? fallbackCwd,
        mcpServers,
        origin: "remote",
      });
      this.#noteSessionConfig(sessionId, rec?.["configOptions"]);
    }
  }

  /** Injected `session/set_config_option` completed: response carries the full configOptions. */
  noteRemoteConfig(sessionId: string, result: unknown): void {
    this.#noteSessionConfig(sessionId, asRecord(result)?.["configOptions"]);
  }

  /** `session/prompt` injected by us completed (response suppressed from Zed). */
  endTurnRemote(sessionId: string, msg: JsonRpcResponse | null): void {
    this.#endTurn(sessionId, msg ?? synthTimeout());
  }

  /** Phone won the permission race → agent resumes. */
  markPermissionAnswered(requestId: JsonRpcId): void {
    const sessionId = this.#openPerms.get(requestId);
    if (sessionId === undefined) return;
    this.#openPerms.delete(requestId);
    if (this.#noOpenPerms(sessionId)) this.#setStatus(sessionId, "busy");
  }

  /** Phone won the elicitation race → agent resumes. */
  markElicitationAnswered(requestId: JsonRpcId): void {
    const sessionId = this.#openElicitations.get(requestId);
    if (sessionId === undefined) return;
    this.#openElicitations.delete(requestId);
    if (this.#noOpenElicitations(sessionId)) this.#setStatus(sessionId, "busy");
  }

  #endTurn(sessionId: string, msg: JsonRpcResponse): void {
    this.clearSessionPermissions(sessionId);
    this.clearSessionElicitations(sessionId);
    const err = errorOf(msg);
    const failed = err !== undefined;
    const message = failed ? String(err.message) : undefined;
    const cancelled = message !== undefined ? /cancel/i.test(message) : false;
    this.#setStatus(sessionId, "idle", { ok: !failed, error: message, cancelled });
  }

  clearSessionPermissions(sessionId: string): void {
    for (const [id, sid] of this.#openPerms) {
      if (sid === sessionId) this.#openPerms.delete(id);
    }
  }

  clearSessionElicitations(sessionId: string): void {
    for (const [id, sid] of this.#openElicitations) {
      if (sid === sessionId) this.#openElicitations.delete(id);
    }
  }

  #noOpenPerms(sessionId: string): boolean {
    for (const sid of this.#openPerms.values()) {
      if (sid === sessionId) return false;
    }
    return true;
  }

  #noOpenElicitations(sessionId: string): boolean {
    for (const sid of this.#openElicitations.values()) {
      if (sid === sessionId) return false;
    }
    return true;
  }

  #ensure(sessionId: string): SessionInfo {
    let s = this.sessions.get(sessionId);
    if (!s) {
      s = { sessionId, status: "idle", childSessions: [], origin: "zed" };
      this.sessions.set(sessionId, s);
    }
    return s;
  }

  #addSession(
    sessionId: string,
    init: { cwd?: string; mcpServers?: unknown; origin: "zed" | "remote" },
  ): void {
    const s = this.#ensure(sessionId);
    if (init.cwd) s.cwd = init.cwd;
    if (init.mcpServers !== undefined) s.mcpServers = init.mcpServers;
    s.origin = init.origin;
    this.emit({
      type: "session/added",
      bridgeId: this.bridgeId,
      session: { ...s, childSessions: [...s.childSessions] },
    });
  }

  #setStatus(
    sessionId: string,
    status: SessionStatus,
    turn?: { ok: boolean; error?: string; cancelled?: boolean },
  ): void {
    const s = this.#ensure(sessionId);
    if (s.status === status && turn === undefined) return;
    s.status = status;
    this.emit({
      type: "session/status",
      bridgeId: this.bridgeId,
      sessionId,
      status,
      ...(turn !== undefined ? { turn } : {}),
    });
  }

  #relay(dir: "z2a" | "a2z", msg: JsonRpcMessage): void {
    if ((isRequest(msg) || isNotification(msg)) && RELAYED_METHODS.has(msg.method)) {
      this.emit({ type: "wire/message", bridgeId: this.bridgeId, dir, msg });
    }
  }
}

function synthTimeout(): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id: 0,
    error: { code: -1, message: "acp-proxy: injected prompt timed out" },
  };
}

interface ChildSessionMeta {
  id: string;
  title?: string;
  depth?: number;
}

/**
 * Extract the subagent marker from `session/update`.
 *
 * opencode ≥2.1 puts `_meta` INSIDE the update with an object value (verified
 * against live proxy logs):
 *
 *   update._meta["opencode/child-session"] = {id, parentID, depth, title}
 *
 * Older builds used a bare string id in `params._meta` — both shapes are
 * accepted. `params.sessionId` is the parent either way.
 */
function childSessionOf(updateMeta: unknown, paramsMeta: unknown): ChildSessionMeta | undefined {
  for (const source of [updateMeta, paramsMeta]) {
    const rec = asRecord(source);
    const raw = rec?.["opencode/child-session"];
    if (typeof raw === "string" && raw.length > 0) return { id: raw };
    const obj = asRecord(raw);
    const id = str(obj?.["id"]);
    if (id) {
      const depth = obj?.["depth"];
      return {
        id,
        ...(str(obj?.["title"]) !== undefined ? { title: str(obj?.["title"]) } : {}),
        ...(typeof depth === "number" && Number.isFinite(depth) ? { depth } : {}),
      };
    }
  }
  return undefined;
}
