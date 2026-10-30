/**
 * API integration test: daemon HTTP/WS + a fake bridge connected over the
 * unix socket. Covers auth, project listing, message send (async + busy 409),
 * permission respond flow and the /stream WebSocket.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { connect, type Socket } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { buildServer } from "../src/api.js";
import { BridgeHub } from "../src/bridges.js";
import type { DaemonConfig } from "../src/config.js";

interface Harness {
  hub: BridgeHub;
  baseUrl: string;
  wsUrl: string;
  token: string;
  bridge: {
    send: (ev: unknown) => void;
    commands: Array<Record<string, unknown>>;
  };
  stop: () => Promise<void>;
}

async function start(): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "zor-api-"));
  const hub = new BridgeHub();
  await hub.listen(join(dir, "daemon.sock"));

  const cfg: DaemonConfig = {
    socketPath: join(dir, "daemon.sock"),
    httpHost: "127.0.0.1",
    httpPort: 0,
    token: "test-token",
    auth: true,
    ntfyTopic: "test",
  };
  const app = buildServer(hub, cfg);
  await app.listen({ host: cfg.httpHost, port: 0 });
  const address = app.server.address();
  assert.ok(typeof address === "object" && address !== null);
  const baseUrl = `http://127.0.0.1:${address!.port}`;

  // fake bridge
  const socket: Socket = connect(join(dir, "daemon.sock"));
  await once(socket, "connect");
  const commands: Array<Record<string, unknown>> = [];
  socket.on("data", (chunk) => {
    for (const line of chunk.toString("utf8").split("\n")) {
      const text = line.trim();
      if (!text) continue;
      const cmd = JSON.parse(text) as Record<string, unknown>;
      commands.push(cmd);
      if (cmd["type"] === "cmd/ping") {
        socket.write(
          JSON.stringify({ type: "cmd/result", id: cmd["id"], ok: true, result: { pong: true } }) +
            "\n",
        );
      }
      if (cmd["type"] === "cmd/session/list") {
        socket.write(
          JSON.stringify({
            type: "cmd/result",
            id: cmd["id"],
            ok: true,
            result: { sessions: [{ sessionId: "old-1", cwd: "/work", title: "Old thread" }] },
          }) + "\n",
        );
      }
      if (cmd["type"] === "cmd/permission/respond") {
        socket.write(
          JSON.stringify({
            type: "cmd/result",
            id: cmd["id"],
            ok: true,
            result: { answered: true },
          }) + "\n",
        );
      }
    }
  });
  const send = (ev: unknown) => socket.write(JSON.stringify(ev) + "\n");
  send({
    type: "bridge/hello",
    bridgeId: "b1",
    pid: 1,
    cwd: "/work",
    childCommand: [],
    startedAt: Date.now(),
    sessions: [],
  });
  send({
    type: "session/added",
    bridgeId: "b1",
    session: { sessionId: "s1", status: "idle", childSessions: [], origin: "zed" },
  });
  await new Promise((r) => setTimeout(r, 80));

  return {
    hub,
    baseUrl,
    wsUrl: baseUrl.replace("http", "ws"),
    token: cfg.token,
    bridge: { send, commands },
    stop: async () => {
      socket.destroy();
      await app.close();
      await hub.close();
    },
  };
}

const auth = (h: Harness): { authorization: string } => ({ authorization: `Bearer ${h.token}` });

async function getJson<T>(url: string, headers: Record<string, string>): Promise<T> {
  const res = await fetch(url, { headers });
  return (await res.json()) as T;
}

test("api: auth, projects, threads (live+history), messages, cancel, permissions, ws", async () => {
  const h = await start();
  try {
    // health is open, everything else requires the token
    const health = await fetch(`${h.baseUrl}/health`);
    assert.equal(health.status, 200);

    const noAuth = await fetch(`${h.baseUrl}/projects`);
    assert.equal(noAuth.status, 401);

    const projects = await getJson<{
      projects: Array<{ id: string; cwd: string; sessions: Array<{ sessionId: string }> }>;
    }>(`${h.baseUrl}/projects`, auth(h));
    assert.equal(projects.projects.length, 1);
    assert.equal(projects.projects[0]!.cwd, "/work");
    assert.equal(projects.projects[0]!.sessions[0]!.sessionId, "s1");

    // live + history merged
    const threads = await getJson<{
      live: unknown[];
      history: { sessions: Array<{ sessionId: string }> };
    }>(`${h.baseUrl}/projects/${projects.projects[0]!.id}/threads`, auth(h));
    assert.equal(threads.live.length, 1);
    assert.equal(threads.history.sessions[0]!.sessionId, "old-1");

    // transcript cache via GET messages
    h.bridge.send({
      type: "session/update",
      bridgeId: "b1",
      sessionId: "s1",
      update: {
        sessionUpdate: "user_message_chunk",
        messageId: "m1",
        content: { type: "text", text: "привет" },
      },
    });
    await new Promise((r) => setTimeout(r, 80));
    const messages = await getJson<{ status: string; items: Array<{ text: string }> }>(
      `${h.baseUrl}/threads/s1/messages`,
      auth(h),
    );
    assert.equal(messages.status, "idle");
    assert.equal(messages.items.length, 1);
    assert.equal(messages.items[0]!.text, "привет");

    // async message send → cmd/prompt fired to the bridge
    const sent = await fetch(`${h.baseUrl}/threads/s1/message`, {
      method: "POST",
      headers: { "content-type": "application/json", ...auth(h) },
      body: JSON.stringify({ text: "ход с телефона" }),
    });
    assert.equal(sent.status, 200);
    const sentBody = (await sent.json()) as { sent: boolean };
    assert.equal(sentBody.sent, true);
    const promptCmd = h.bridge.commands.find((c) => c["type"] === "cmd/prompt");
    assert.deepEqual((promptCmd as { prompt: unknown }).prompt, [
      { type: "text", text: "ход с телефона" },
    ]);

    // busy → 409
    h.bridge.send({ type: "session/status", bridgeId: "b1", sessionId: "s1", status: "busy" });
    await new Promise((r) => setTimeout(r, 80));
    const busy = await fetch(`${h.baseUrl}/threads/s1/message`, {
      method: "POST",
      headers: { "content-type": "application/json", ...auth(h) },
      body: JSON.stringify({ text: "ещё ход" }),
    });
    assert.equal(busy.status, 409);

    // cancel
    h.bridge.send({
      type: "session/status",
      bridgeId: "b1",
      sessionId: "s1",
      status: "idle",
      turn: { ok: true },
    });
    await new Promise((r) => setTimeout(r, 80));
    const cancel = await fetch(`${h.baseUrl}/threads/s1/cancel`, {
      method: "POST",
      headers: auth(h),
    });
    assert.equal(((await cancel.json()) as { sent: boolean }).sent, true);
    assert.ok(h.bridge.commands.some((c) => c["type"] === "cmd/cancel"));

    // permission flow
    h.bridge.send({
      type: "permission/requested",
      bridgeId: "b1",
      sessionId: "s1",
      requestId: "perm-1",
      options: [{ id: "once" }],
    });
    await new Promise((r) => setTimeout(r, 80));
    const perms = await getJson<{ permissions: Array<{ sessionId: string }> }>(
      `${h.baseUrl}/permissions`,
      auth(h),
    );
    assert.equal(perms.permissions.length, 1);
    assert.equal(perms.permissions[0]!.sessionId, "s1");

    const respond = await fetch(`${h.baseUrl}/permissions/perm-1/respond`, {
      method: "POST",
      headers: { "content-type": "application/json", ...auth(h) },
      body: JSON.stringify({ optionId: "once" }),
    });
    assert.equal(respond.status, 200);
    const respondCmd = h.bridge.commands.find((c) => c["type"] === "cmd/permission/respond") as {
      requestId: unknown;
      update: unknown;
    };
    assert.equal(respondCmd.requestId, "perm-1");
    assert.deepEqual(respondCmd.update, { outcome: { outcome: "selected", optionId: "once" } });

    // unknown permission → 404
    const stale = await fetch(`${h.baseUrl}/permissions/nope/respond`, {
      method: "POST",
      headers: { "content-type": "application/json", ...auth(h) },
      body: JSON.stringify({ optionId: "once" }),
    });
    assert.equal(stale.status, 404);

    // WS /stream: hello + live events; bad token rejected
    const ws = new WebSocket(`${h.wsUrl}/stream?token=${h.token}`);
    const received: unknown[] = [];
    const opened = new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = (e) => reject(new Error("ws failed"));
      setTimeout(() => reject(new Error("ws open timeout")), 5000);
    });
    await opened;
    ws.onmessage = (m) => received.push(JSON.parse(String(m.data)));
    await new Promise((r) => setTimeout(r, 150));
    const hello = received[0] as { type: string };
    assert.equal(hello.type, "daemon/hello");

    h.bridge.send({ type: "session/status", bridgeId: "b1", sessionId: "s1", status: "busy" });
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(received.some((e) => (e as { type: string }).type === "session/status"));
    ws.close();

    const badWs = new WebSocket(`${h.wsUrl}/stream?token=wrong`);
    const badResult = await new Promise<string>((resolve) => {
      badWs.onerror = () => resolve("error");
      badWs.onclose = () => resolve("closed");
      setTimeout(() => resolve("timeout"), 5000);
    });
    assert.ok(badResult === "error" || badResult === "closed");
  } finally {
    await h.stop();
  }
});
