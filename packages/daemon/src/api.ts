import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { readFileSync } from "node:fs";
import { WebSocket, WebSocketServer } from "ws";
import type { DaemonCommandInput } from "@zor/shared";
import type { BridgeHub, OpenPermission } from "./bridges.js";
import type { DaemonConfig } from "./config.js";
import type { OpenCodeHistory, ServiceSession } from "./history.js";
import { mapHistoryMessages } from "./history.js";
import { AuthFailureLimiter } from "./ratelimit.js";
import type { TranscriptItem } from "./transcript.js";
import { UploadStore } from "./uploads.js";
import { ZedSettings } from "./zedsettings.js";

interface ProjectDto {
  id: string;
  cwd: string;
  pid: number;
  connectedAt: number;
  agentCapabilities?: unknown;
  sessions: Array<{
    sessionId: string;
    title?: string;
    cwd?: string;
    status: string;
    origin: string;
  }>;
}

/**
 * HTTP/WSS API for clients (iPhone) — plan §5.
 *
 *   GET  /health                          liveness (no auth)
 *   GET  /projects                        connected bridges (= projects)
 *   GET  /projects/:id/threads            live threads + history (session/list)
 *   POST /projects/:id/threads            create thread (inject session/new, optional config)
 *   GET  /projects/:id/config             project-level config (options + Zed defaults/favorites)
 *   GET  /threads/:id/messages            cached transcript
 *   GET  /threads/:id/config              session configOptions + Zed favorites
 *   POST /threads/:id/message             send message (inject session/prompt)
 *   POST /threads/:id/cancel              stop the turn
 *   POST /threads/:id/config              set a config option (model/effort/mode)
 *   POST /files                           upload a file → Mac path (resource_link)
 *   GET  /permissions                     open permission requests
 *   POST /permissions/:reqId/respond      answer (race-safe via the bridge broker)
 *   GET  /elicitations                    open agent questions (elicitation/create)
 *   POST /elicitations/:reqId/respond     answer a question (`{"action":"accept","content":{…}}`)
 *   WS   /stream                          live event stream (daemon/hello first)
 */
export function buildServer(
  hub: BridgeHub,
  cfg: DaemonConfig,
  history?: OpenCodeHistory,
): FastifyInstance {
  const useTls = Boolean(cfg.tlsCert && cfg.tlsKey);
  const app = Fastify({
    logger: false,
    // base64 images in prompts + raw file uploads
    bodyLimit: 32 * 1024 * 1024,
    ...(useTls
      ? {
          https: {
            cert: readFileSync(cfg.tlsCert!, "utf8"),
            key: readFileSync(cfg.tlsKey!, "utf8"),
          },
        }
      : {}),
  });
  const uploads = new UploadStore();
  const zedSettings = new ZedSettings();
  uploads.cleanup();

  // raw binary bodies for POST /files
  app.addContentTypeParser(
    ["application/octet-stream", "application/binary", "*"],
    { parseAs: "buffer" },
    (_req, body, done) => done(null, body),
  );

  const authorized = (req: FastifyRequest): boolean => {
    if (!cfg.auth) return true;
    const header = req.headers["authorization"];
    if (header === `Bearer ${cfg.token}`) return true;
    const url = new URL(req.url, "http://localhost");
    return url.searchParams.get("token") === cfg.token;
  };

  // bruteforce protection: N failed authorizations per client IP → 429 for a while
  const limiter = new AuthFailureLimiter({
    maxFailures: cfg.authFailLimit ?? 10,
    blockMs: (cfg.authBlockSec ?? 300) * 1000,
  });
  const cleanupTimer = setInterval(() => limiter.cleanup(), 60_000);
  cleanupTimer.unref?.();
  const clientKey = (req: { socket: { remoteAddress?: string } }): string =>
    req.socket.remoteAddress ?? "unknown";

  app.addHook("onRequest", async (req: FastifyRequest, reply: FastifyReply) => {
    const key = clientKey(req);
    const { blocked, retryAfterSec } = limiter.check(key);
    if (blocked) {
      reply.header("retry-after", String(Math.max(retryAfterSec, 1)));
      await reply.code(429).send({ error: "too many failed auth attempts" });
      return;
    }
    if (req.url.startsWith("/health")) return;
    if (!authorized(req)) {
      limiter.onFailure(key);
      await reply.code(401).send({ error: "unauthorized" });
      return;
    }
    limiter.reset(key);
  });

  // ---- OpenCode background service: titles + message history ----
  // Live sessions never carry a title over ACP and the transcript cache only
  // covers what the daemon observed. session/list is the primary title source
  // (see /projects/:id/threads); the background service fills the remaining
  // gaps (titles for never-opened sessions + full message history).
  let serviceSessionsCache: { at: number; map: Map<string, ServiceSession> | null } = {
    at: 0,
    map: null,
  };
  /** Last probe outcome, exposed via /health (null = never probed). */
  let serviceAvailable: boolean | null = null;

  const serviceSessions = async (): Promise<Map<string, ServiceSession> | null> => {
    if (!history) return null;
    const now = Date.now();
    if (serviceSessionsCache.map && now - serviceSessionsCache.at < 5_000) {
      return serviceSessionsCache.map;
    }
    try {
      const sessions = await history.sessions();
      const map = new Map(sessions.map((s) => [s.sessionId, s]));
      serviceSessionsCache = { at: now, map };
      serviceAvailable = true;
      return map;
    } catch {
      serviceAvailable = serviceSessionsCache.map !== null; // stale data still counts
      return serviceSessionsCache.map; // stale data is better than nothing
    }
  };

  /** Backfill missing live-session titles from the service (stage 0: ACP never sends them). */
  const enrichTitles = async (): Promise<Map<string, ServiceSession> | null> => {
    const map = await serviceSessions();
    if (!map) return null;
    for (const record of hub.registry.list()) {
      for (const session of record.sessions.values()) {
        if (!session.title) session.title = map.get(session.sessionId)?.title;
      }
    }
    return map;
  };

  const projectsDto = async (): Promise<ProjectDto[]> => {
    await enrichTitles();
    return hub.registry.list().map((b) => ({
      id: b.bridgeId,
      cwd: b.cwd,
      pid: b.pid,
      connectedAt: b.connectedAt,
      ...(b.agentCapabilities !== undefined ? { agentCapabilities: b.agentCapabilities } : {}),
      sessions: [...b.sessions.values()].map((s) => ({
        sessionId: s.sessionId,
        ...(s.title !== undefined ? { title: s.title } : {}),
        ...(s.cwd !== undefined ? { cwd: s.cwd } : {}),
        status: s.status,
        origin: s.origin,
      })),
    }));
  };

  const permissionsDto = (): OpenPermission[] => [...hub.openPermissions.values()];

  app.get("/health", async () => {
    // Warm the diagnostics in the background without blocking liveness.
    void serviceSessions();
    return {
      ok: true,
      bridges: hub.registry.list().length,
      // Title/history source diagnostics: `available` reflects the last probe.
      ...(history
        ? { history: { enabled: true, available: serviceAvailable } }
        : { history: { enabled: false, available: false } }),
    };
  });

  app.get("/projects", async () => ({ projects: await projectsDto() }));

  app.get("/projects/:id/threads", async (req: FastifyRequest, reply: FastifyReply) => {
    const { id } = req.params as { id: string };
    const record = hub.registry.get(id);
    if (!record) return reply.code(404).send({ error: `unknown project ${id}` });

    // session/list is the primary title source: the agent itself lists every
    // session with a title, while live ACP sessions never receive one
    // (stage 0: no `sessionTitle` update ever arrives).
    let history: { sessions: unknown[]; nextCursor?: string } | null = null;
    let historyError: string | undefined;
    const listTitles = new Map<string, string>();
    try {
      const result = (await hub.sendCommand(id, { type: "cmd/session/list", cwd: record.cwd })) as {
        sessions?: Array<{ sessionId?: string; title?: string }>;
        nextCursor?: string;
      };
      for (const s of result.sessions ?? []) {
        if (typeof s.sessionId === "string" && typeof s.title === "string") {
          listTitles.set(s.sessionId, s.title);
        }
      }
      history = {
        sessions: result.sessions ?? [],
        ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
      };
    } catch (err) {
      historyError = String(err);
    }

    const serviceMap = await enrichTitles();
    // Backfill live-session titles into the registry (session/list first, the
    // background service as a fallback) so /projects, daemon/hello and later
    // session/added merges carry them too.
    for (const session of record.sessions.values()) {
      if (!session.title) {
        session.title =
          listTitles.get(session.sessionId) ?? serviceMap?.get(session.sessionId)?.title;
      }
    }

    const live = [...record.sessions.values()].map((s) => ({
      sessionId: s.sessionId,
      title: s.title,
      cwd: s.cwd,
      status: s.status,
      origin: s.origin,
      live: true,
    }));

    if (history) {
      history = {
        ...history,
        sessions: history.sessions.map((raw) => {
          const s = raw as { sessionId?: string; title?: string };
          return {
            ...s,
            title:
              s.title ??
              serviceMap?.get(String(s.sessionId))?.title ??
              record.sessions.get(String(s.sessionId))?.title,
          };
        }),
      };
    }

    return {
      project: { id, cwd: record.cwd },
      live,
      history,
      ...(historyError ? { historyError } : {}),
    };
  });

  app.post("/projects/:id/threads", async (req: FastifyRequest, reply: FastifyReply) => {
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { cwd?: string; mcpServers?: unknown; config?: unknown };
    const config =
      body.config !== null && typeof body.config === "object" && !Array.isArray(body.config)
        ? (body.config as Record<string, unknown>)
        : undefined;
    if (!hub.registry.get(id)) return reply.code(404).send({ error: `unknown project ${id}` });
    try {
      const result = await hub.sendCommand(id, {
        type: "cmd/session/new",
        ...(body.cwd ? { cwd: body.cwd } : {}),
        ...(body.mcpServers !== undefined ? { mcpServers: body.mcpServers } : {}),
        ...(config ? { config } : {}),
      });
      return reply.code(201).send({ thread: result });
    } catch (err) {
      return reply.code(502).send({ error: String(err) });
    }
  });

  // ---- session config (model / effort / mode pickers) ----
  app.get("/threads/:id/config", async (req: FastifyRequest, reply: FastifyReply) => {
    const { id } = req.params as { id: string };
    const located = hub.findSessionBridge(id);
    const record = located ? hub.registry.get(located.bridgeId) : undefined;
    const configOptions = record?.sessions.get(id)?.configOptions;
    return {
      sessionId: id,
      configOptions: Array.isArray(configOptions) ? configOptions : [],
      favorites: zedSettings.favorites(),
    };
  });

  // Project-level config for the "new thread" sheet: options from any live
  // session of this bridge + Zed's favorites/defaults as a fallback.
  app.get("/projects/:id/config", async (req: FastifyRequest, reply: FastifyReply) => {
    const { id } = req.params as { id: string };
    const record = hub.registry.get(id);
    if (!record) return reply.code(404).send({ error: `unknown project ${id}` });
    let configOptions: unknown = [];
    for (const session of record.sessions.values()) {
      if (Array.isArray(session.configOptions) && session.configOptions.length > 0) {
        configOptions = session.configOptions;
        break;
      }
    }
    return {
      projectId: id,
      configOptions,
      defaults: zedSettings.defaults(),
      favorites: zedSettings.favorites(),
    };
  });

  // ---- file uploads (resource_link attachments) ----
  app.post("/files", async (req: FastifyRequest, reply: FastifyReply) => {
    const url = new URL(req.url, "http://localhost");
    const queryName = url.searchParams.get("name") ?? "";
    const disposition = String(req.headers["content-disposition"] ?? "");
    const headerName = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
    const headerNamePlain = /filename="([^"]+)"/i.exec(disposition)?.[1];
    const rawName =
      queryName ||
      (headerName ? decodeURIComponent(headerName) : undefined) ||
      headerNamePlain ||
      "";
    if (!rawName) return reply.code(400).send({ error: "query param `name` is required" });
    const data = req.body;
    if (!Buffer.isBuffer(data)) return reply.code(400).send({ error: "binary body required" });
    try {
      const stored = uploads.save(rawName, data);
      return reply.code(201).send({ file: stored });
    } catch (err) {
      const message = String(err);
      return reply.code(message.includes("too large") ? 413 : 400).send({ error: message });
    }
  });

  app.get("/threads/:id/messages", async (req: FastifyRequest, reply: FastifyReply) => {
    const { id } = req.params as { id: string };
    const snapshot = hub.transcripts.snapshot(id);
    const located = hub.findSessionBridge(id);
    // Live sessions carry no title over ACP; the registry is backfilled from
    // session/list whenever /projects/:id/threads is loaded.
    const registryTitle = located
      ? hub.registry.get(located.bridgeId)?.sessions.get(id)?.title
      : undefined;

    // Full history from the OpenCode background service (read-only): parent
    // session + subagent child sessions, all cursor pages. Keys match the
    // live cache (`m:<msgId>`, `m:<msgId>:reasoning:<i>`, `t:<toolCallId>`),
    // so merging is a key-set union: history first, unseen live items appended.
    let historyItems: TranscriptItem[] = [];
    let historyError: string | undefined;
    let serviceSession: ServiceSession | undefined;
    if (history) {
      try {
        const [sessions, messages] = await Promise.all([
          history.sessions().catch(() => [] as ServiceSession[]),
          history.mergedMessages(id),
        ]);
        serviceSession = sessions.find((s) => s.sessionId === id);
        historyItems = mapHistoryMessages(messages);
      } catch (err) {
        historyError = String(err);
      }
    }

    if (!snapshot && !located && !serviceSession) {
      return reply.code(404).send({ error: `unknown thread ${id}` });
    }

    const historyKeys = new Set(historyItems.map((item) => item.key));
    const liveItems = (snapshot?.items ?? []).filter((item) => !historyKeys.has(item.key));
    const items = [...historyItems, ...liveItems];

    return {
      sessionId: id,
      title: snapshot?.title ?? serviceSession?.title ?? registryTitle,
      updatedAt: Math.max(snapshot?.updatedAt ?? 0, serviceSession?.updated ?? 0),
      status: located?.status ?? "unknown",
      items,
      ...(historyError ? { historyError } : {}),
      ...(snapshot?.usage !== undefined ? { usage: snapshot.usage } : {}),
      ...(snapshot?.commands !== undefined ? { commands: snapshot.commands } : {}),
    };
  });

  app.post("/threads/:id/message", async (req: FastifyRequest, reply: FastifyReply) => {
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as {
      text?: string;
      prompt?: Array<{ type: string; [k: string]: unknown }>;
      wait?: boolean;
    };
    const prompt =
      body.prompt ??
      (typeof body.text === "string" && body.text.length > 0
        ? [{ type: "text", text: body.text }]
        : undefined);
    if (!prompt || prompt.length === 0) {
      return reply.code(400).send({ error: "body must contain `text` or `prompt`" });
    }
    const located = hub.findSessionBridge(id);
    if (!located) return reply.code(404).send({ error: `unknown thread ${id}` });
    if (located.status === "busy" || located.status === "waiting_permission") {
      return reply
        .code(409)
        .send({ error: `turn already in progress (${located.status})`, status: located.status });
    }
    const cmd: DaemonCommandInput = { type: "cmd/prompt", sessionId: id, prompt };
    if (body.wait === true) {
      try {
        const result = await hub.sendCommand(located.bridgeId, cmd, 31 * 60_000);
        return { sent: true, result };
      } catch (err) {
        return reply.code(502).send({ error: String(err) });
      }
    }
    if (!hub.sendFire(located.bridgeId, cmd)) {
      return reply.code(502).send({ error: "bridge is not connected" });
    }
    return { sent: true, sessionId: id };
  });

  app.post("/threads/:id/cancel", async (req: FastifyRequest, reply: FastifyReply) => {
    const { id } = req.params as { id: string };
    const located = hub.findSessionBridge(id);
    if (!located) return reply.code(404).send({ error: `unknown thread ${id}` });
    if (!hub.sendFire(located.bridgeId, { type: "cmd/cancel", sessionId: id })) {
      return reply.code(502).send({ error: "bridge is not connected" });
    }
    return { sent: true, sessionId: id };
  });

  app.post("/threads/:id/config", async (req: FastifyRequest, reply: FastifyReply) => {
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { configId?: string; value?: unknown };
    if (typeof body.configId !== "string" || body.value === undefined) {
      return reply.code(400).send({ error: "body must contain `configId` and `value`" });
    }
    const located = hub.findSessionBridge(id);
    if (!located) return reply.code(404).send({ error: `unknown thread ${id}` });
    try {
      const result = await hub.sendCommand(located.bridgeId, {
        type: "cmd/set_config_option",
        sessionId: id,
        configId: body.configId,
        value: body.value,
      });
      return { applied: true, result };
    } catch (err) {
      return reply.code(502).send({ error: String(err) });
    }
  });

  app.get("/permissions", async () => ({ permissions: permissionsDto() }));

  app.post("/permissions/:reqId/respond", async (req: FastifyRequest, reply: FastifyReply) => {
    const { reqId } = req.params as { reqId: string };
    const body = (req.body ?? {}) as { optionId?: string; update?: unknown };
    const perm = hub.openPermissions.get(reqId);
    if (!perm) return reply.code(404).send({ error: `no open permission request ${reqId}` });
    let update = body.update;
    if (update === undefined && typeof body.optionId === "string") {
      update = { outcome: { outcome: "selected", optionId: body.optionId } };
    }
    if (update === undefined) {
      return reply.code(400).send({ error: "body must contain `optionId` or `update`" });
    }
    try {
      await hub.sendCommand(perm.bridgeId, {
        type: "cmd/permission/respond",
        requestId: perm.requestId,
        update,
      });
      return { answered: true };
    } catch (err) {
      return reply.code(502).send({ error: String(err) });
    }
  });

  // ---- agent questions (elicitation/create) ----
  const elicitationsDto = (): Array<Record<string, unknown>> =>
    [...hub.openElicitations.values()].map((el) => ({
      requestId: el.requestId,
      bridgeId: el.bridgeId,
      sessionId: el.sessionId,
      ...(el.mode !== undefined ? { mode: el.mode } : {}),
      ...(el.message !== undefined ? { message: el.message } : {}),
      ...(el.requestedSchema !== undefined ? { requestedSchema: el.requestedSchema } : {}),
      ...(el.url !== undefined ? { url: el.url } : {}),
      ...(el.toolCallId !== undefined ? { toolCallId: el.toolCallId } : {}),
      createdAt: el.createdAt,
    }));

  app.get("/elicitations", async () => ({ elicitations: elicitationsDto() }));

  app.post("/elicitations/:reqId/respond", async (req: FastifyRequest, reply: FastifyReply) => {
    const { reqId } = req.params as { reqId: string };
    const body = (req.body ?? {}) as { action?: string; content?: unknown };
    const el = hub.openElicitations.get(reqId);
    if (!el) return reply.code(404).send({ error: `no open elicitation ${reqId}` });
    if (body.action !== "accept" && body.action !== "decline" && body.action !== "cancel") {
      return reply.code(400).send({ error: "`action` must be accept|decline|cancel" });
    }
    if (body.action === "accept" && typeof body.content !== "object") {
      return reply.code(400).send({ error: "accept requires a `content` object" });
    }
    const result: Record<string, unknown> = { action: body.action };
    if (body.content !== undefined) result["content"] = body.content;
    try {
      await hub.sendCommand(el.bridgeId, {
        type: "cmd/elicitation/respond",
        requestId: el.requestId,
        result,
      });
      return { answered: true };
    } catch (err) {
      return reply.code(502).send({ error: String(err) });
    }
  });

  // ---- WS /stream ----
  const wss = new WebSocketServer({ noServer: true });

  app.server.on("upgrade", (req, client, head) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/stream") {
      client.destroy();
      return;
    }
    const key = clientKey(req);
    const { blocked, retryAfterSec } = limiter.check(key);
    if (blocked) {
      client.write(
        `HTTP/1.1 429 Too Many Requests\r\nRetry-After: ${Math.max(retryAfterSec, 1)}\r\nConnection: close\r\n\r\n`,
      );
      client.destroy();
      return;
    }
    const token = url.searchParams.get("token");
    const header = req.headers["authorization"];
    if (cfg.auth && token !== cfg.token && header !== `Bearer ${cfg.token}`) {
      limiter.onFailure(key);
      client.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      client.destroy();
      return;
    }
    limiter.reset(key);
    wss.handleUpgrade(req, client, head, (ws) => {
      const off = hub.onEvent((ev) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(ev));
      });
      ws.on("close", off);
      ws.on("error", off);
      void (async () => {
        const hello = {
          type: "daemon/hello",
          projects: await projectsDto(),
          permissions: permissionsDto(),
          elicitations: elicitationsDto(),
          transcripts: hub.transcripts.summaries(),
        };
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(hello));
      })();
    });
  });

  return app;
}
