import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { readFileSync } from "node:fs";
import { WebSocket, WebSocketServer } from "ws";
import type { DaemonCommandInput } from "@zor/shared";
import type { BridgeHub, OpenPermission } from "./bridges.js";
import type { DaemonConfig } from "./config.js";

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
 *   POST /projects/:id/threads            create thread (inject session/new)
 *   GET  /threads/:id/messages            cached transcript
 *   POST /threads/:id/message             send message (inject session/prompt)
 *   POST /threads/:id/cancel              stop the turn
 *   GET  /permissions                     open permission requests
 *   POST /permissions/:reqId/respond      answer (race-safe via the bridge broker)
 *   WS   /stream                          live event stream (daemon/hello first)
 */
export function buildServer(hub: BridgeHub, cfg: DaemonConfig): FastifyInstance {
  const useTls = Boolean(cfg.tlsCert && cfg.tlsKey);
  const app = Fastify({
    logger: false,
    ...(useTls
      ? {
          https: {
            cert: readFileSync(cfg.tlsCert!, "utf8"),
            key: readFileSync(cfg.tlsKey!, "utf8"),
          },
        }
      : {}),
  });

  const authorized = (req: FastifyRequest): boolean => {
    if (!cfg.auth) return true;
    const header = req.headers["authorization"];
    if (header === `Bearer ${cfg.token}`) return true;
    const url = new URL(req.url, "http://localhost");
    return url.searchParams.get("token") === cfg.token;
  };

  app.addHook("onRequest", async (req: FastifyRequest, reply: FastifyReply) => {
    if (req.url.startsWith("/health")) return;
    if (!authorized(req)) {
      await reply.code(401).send({ error: "unauthorized" });
    }
  });

  const projectsDto = (): ProjectDto[] =>
    hub.registry.list().map((b) => ({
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

  const permissionsDto = (): OpenPermission[] => [...hub.openPermissions.values()];

  app.get("/health", async () => ({ ok: true, bridges: hub.registry.list().length }));

  app.get("/projects", async () => ({ projects: projectsDto() }));

  app.get("/projects/:id/threads", async (req: FastifyRequest, reply: FastifyReply) => {
    const { id } = req.params as { id: string };
    const record = hub.registry.get(id);
    if (!record) return reply.code(404).send({ error: `unknown project ${id}` });
    const live = [...record.sessions.values()].map((s) => ({
      sessionId: s.sessionId,
      title: s.title,
      cwd: s.cwd,
      status: s.status,
      origin: s.origin,
      live: true,
    }));
    let history: { sessions: unknown[]; nextCursor?: string } | null = null;
    let historyError: string | undefined;
    try {
      const result = (await hub.sendCommand(id, { type: "cmd/session/list", cwd: record.cwd })) as {
        sessions?: unknown[];
        nextCursor?: string;
      };
      history = {
        sessions: result.sessions ?? [],
        ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
      };
    } catch (err) {
      historyError = String(err);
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
    const body = (req.body ?? {}) as { cwd?: string; mcpServers?: unknown };
    if (!hub.registry.get(id)) return reply.code(404).send({ error: `unknown project ${id}` });
    try {
      const result = await hub.sendCommand(id, {
        type: "cmd/session/new",
        ...(body.cwd ? { cwd: body.cwd } : {}),
        ...(body.mcpServers !== undefined ? { mcpServers: body.mcpServers } : {}),
      });
      return reply.code(201).send({ thread: result });
    } catch (err) {
      return reply.code(502).send({ error: String(err) });
    }
  });

  app.get("/threads/:id/messages", async (req: FastifyRequest, reply: FastifyReply) => {
    const { id } = req.params as { id: string };
    const snapshot = hub.transcripts.snapshot(id);
    const located = hub.findSessionBridge(id);
    if (!snapshot && !located) return reply.code(404).send({ error: `unknown thread ${id}` });
    return {
      sessionId: id,
      title: snapshot?.title,
      updatedAt: snapshot?.updatedAt ?? 0,
      status: located?.status ?? "unknown",
      items: snapshot?.items ?? [],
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

  // ---- WS /stream ----
  const wss = new WebSocketServer({ noServer: true });

  app.server.on("upgrade", (req, client, head) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/stream") {
      client.destroy();
      return;
    }
    const token = url.searchParams.get("token");
    const header = req.headers["authorization"];
    if (cfg.auth && token !== cfg.token && header !== `Bearer ${cfg.token}`) {
      client.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      client.destroy();
      return;
    }
    wss.handleUpgrade(req, client, head, (ws) => {
      const hello = {
        type: "daemon/hello",
        projects: projectsDto(),
        permissions: permissionsDto(),
        transcripts: hub.transcripts.summaries(),
      };
      ws.send(JSON.stringify(hello));
      const off = hub.onEvent((ev) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(ev));
      });
      ws.on("close", off);
      ws.on("error", off);
    });
  });

  return app;
}
