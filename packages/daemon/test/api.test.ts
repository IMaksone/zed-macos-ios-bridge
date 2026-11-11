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

// isolate runtime state + zed settings from the developer machine
process.env["ZOR_STATE_DIR"] = join(tmpdir(), "zor-api-test-state");
process.env["ZOR_ZED_SETTINGS"] = join(tmpdir(), "zor-api-test-no-settings.json");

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
            result: {
              sessions: [
                { sessionId: "old-1", cwd: "/work", title: "Old thread" },
                // live session s1 has no title over ACP; session/list knows it
                { sessionId: "s1", cwd: "/work", title: "Тред из Zed" },
              ],
            },
          }) + "\n",
        );
      }
      if (cmd["type"] === "cmd/session/new") {
        socket.write(
          JSON.stringify({
            type: "cmd/result",
            id: cmd["id"],
            ok: true,
            result: {
              sessionId: "new-1",
              configOptions: [{ id: "model", type: "select", currentValue: "m1" }],
            },
          }) + "\n",
        );
      }
      if (cmd["type"] === "cmd/set_config_option") {
        socket.write(
          JSON.stringify({
            type: "cmd/result",
            id: cmd["id"],
            ok: true,
            result: {
              configOptions: [{ id: cmd["configId"], type: "select", currentValue: cmd["value"] }],
            },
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
      if (cmd["type"] === "cmd/elicitation/respond") {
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

test("api: thread config, favorites, set_config, create with config, file upload", async () => {
  const h = await start();
  try {
    // bridge pushes session config → served by GET /threads/:id/config
    h.bridge.send({
      type: "session/config",
      bridgeId: "b1",
      sessionId: "s1",
      configOptions: [
        {
          id: "model",
          name: "Model",
          type: "select",
          currentValue: "zai/glm",
          options: [
            { value: "zai/glm", name: "GLM" },
            { value: "x/y", name: "Other" },
          ],
        },
      ],
    });
    await new Promise((r) => setTimeout(r, 80));

    const config = await getJson<{
      sessionId: string;
      configOptions: Array<{ id: string; currentValue: string }>;
      favorites: Record<string, string[]>;
    }>(`${h.baseUrl}/threads/s1/config`, auth(h));
    assert.equal(config.sessionId, "s1");
    assert.equal(config.configOptions[0]!.id, "model");
    assert.equal(config.configOptions[0]!.currentValue, "zai/glm");
    assert.deepEqual(config.favorites, {}); // no zed settings on the test machine

    // set config → bridge command + fresh options echoed back
    const set = await fetch(`${h.baseUrl}/threads/s1/config`, {
      method: "POST",
      headers: { "content-type": "application/json", ...auth(h) },
      body: JSON.stringify({ configId: "model", value: "x/y" }),
    });
    assert.equal(set.status, 200);
    const setBody = (await set.json()) as {
      result: { configOptions: Array<{ currentValue: string }> };
    };
    assert.equal(setBody.result.configOptions[0]!.currentValue, "x/y");

    // create thread with initial config → cmd/session/new carries it
    const created = await fetch(`${h.baseUrl}/projects/b1/threads`, {
      method: "POST",
      headers: { "content-type": "application/json", ...auth(h) },
      body: JSON.stringify({ config: { model: "zai/glm", effort: "max" } }),
    });
    assert.equal(created.status, 201);
    const createdBody = (await created.json()) as { thread: { sessionId: string } };
    assert.equal(createdBody.thread.sessionId, "new-1");
    const newCmd = h.bridge.commands.find((c) => c["type"] === "cmd/session/new") as {
      config?: Record<string, string>;
    };
    assert.deepEqual(newCmd?.config, { model: "zai/glm", effort: "max" });

    // unknown thread → empty config (not 404): the app just hides pickers
    const unknown = await getJson<{ configOptions: unknown[] }>(
      `${h.baseUrl}/threads/nope/config`,
      auth(h),
    );
    assert.deepEqual(unknown.configOptions, []);

    // project-level config: options from a live session + zed defaults/favorites
    h.bridge.send({
      type: "session/config",
      bridgeId: "b1",
      sessionId: "s1",
      configOptions: [{ id: "model", type: "select", currentValue: "m1" }],
    });
    await new Promise((r) => setTimeout(r, 80));
    const projectConfig = await getJson<{
      configOptions: Array<{ id: string }>;
      defaults: Record<string, string>;
      favorites: Record<string, string[]>;
    }>(`${h.baseUrl}/projects/b1/config`, auth(h));
    assert.equal(projectConfig.configOptions.length, 1);
    assert.equal(projectConfig.configOptions[0]!.id, "model");
    assert.deepEqual(projectConfig.defaults, {});
    assert.deepEqual(projectConfig.favorites, {});

    // file upload → stored under the state dir, returns a file:// uri
    const upload = await fetch(`${h.baseUrl}/files?name=notes.txt`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream", ...auth(h) },
      body: Buffer.from("hello attachment"),
    });
    assert.equal(upload.status, 201);
    const uploaded = (await upload.json()) as {
      file: { name: string; uri: string; size: number };
    };
    assert.equal(uploaded.file.name, "notes.txt");
    assert.ok(uploaded.file.uri.startsWith("file://"));
    assert.equal(uploaded.file.size, "hello attachment".length);

    // missing name → 400
    const badUpload = await fetch(`${h.baseUrl}/files`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream", ...auth(h) },
      body: Buffer.from("x"),
    });
    assert.equal(badUpload.status, 400);
  } finally {
    await h.stop();
  }
});

test("api: auth, projects, threads (live+history), messages, cancel, permissions, ws", async () => {
  const h = await start();
  try {
    // health is open, everything else requires the token
    const health = await fetch(`${h.baseUrl}/health`);
    assert.equal(health.status, 200);
    const healthBody = (await health.json()) as {
      history: { enabled: boolean; available: boolean };
    };
    assert.deepEqual(healthBody.history, { enabled: false, available: false });

    const noAuth = await fetch(`${h.baseUrl}/projects`);
    assert.equal(noAuth.status, 401);

    const projects = await getJson<{
      projects: Array<{ id: string; cwd: string; sessions: Array<{ sessionId: string }> }>;
    }>(`${h.baseUrl}/projects`, auth(h));
    assert.equal(projects.projects.length, 1);
    assert.equal(projects.projects[0]!.cwd, "/work");
    assert.equal(projects.projects[0]!.sessions[0]!.sessionId, "s1");

    // live + history merged; live titles are backfilled from session/list
    // (ACP never sends one) and persisted into the registry
    const threads = await getJson<{
      live: Array<{ sessionId: string; title?: string }>;
      history: { sessions: Array<{ sessionId: string }> };
    }>(`${h.baseUrl}/projects/${projects.projects[0]!.id}/threads`, auth(h));
    assert.equal(threads.live.length, 1);
    assert.equal(threads.live[0]!.title, "Тред из Zed");
    assert.equal(threads.history.sessions[0]!.sessionId, "old-1");

    // registry got the title → /projects and daemon/hello carry it too
    const projectsAfter = await getJson<{
      projects: Array<{ sessions: Array<{ sessionId: string; title?: string }> }>;
    }>(`${h.baseUrl}/projects`, auth(h));
    assert.equal(projectsAfter.projects[0]!.sessions[0]!.title, "Тред из Zed");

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
    const messages = await getJson<{
      title?: string;
      status: string;
      items: Array<{ text: string }>;
    }>(`${h.baseUrl}/threads/s1/messages`, auth(h));
    assert.equal(messages.title, "Тред из Zed");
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
      options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
      toolCall: {
        toolCallId: "tc-1",
        title: "Run bash echo hi",
        name: "bash",
        kind: "execute",
        rawInput: { command: "echo hi" },
      },
    });
    await new Promise((r) => setTimeout(r, 80));
    const perms = await getJson<{
      permissions: Array<{ sessionId: string; toolCall?: unknown }>;
    }>(`${h.baseUrl}/permissions`, auth(h));
    assert.equal(perms.permissions.length, 1);
    assert.equal(perms.permissions[0]!.sessionId, "s1");
    assert.deepEqual(perms.permissions[0]!.toolCall, {
      toolCallId: "tc-1",
      title: "Run bash echo hi",
      name: "bash",
      kind: "execute",
      rawInput: { command: "echo hi" },
    });
    const respond = await fetch(`${h.baseUrl}/permissions/perm-1/respond`, {
      method: "POST",
      headers: { "content-type": "application/json", ...auth(h) },
      body: JSON.stringify({ optionId: "allow_once" }),
    });
    assert.equal(respond.status, 200);
    const respondCmd = h.bridge.commands.find((c) => c["type"] === "cmd/permission/respond") as {
      requestId: unknown;
      update: unknown;
    };
    assert.equal(respondCmd.requestId, "perm-1");
    assert.deepEqual(respondCmd.update, {
      outcome: { outcome: "selected", optionId: "allow_once" },
    });

    // unknown permission → 404
    const stale = await fetch(`${h.baseUrl}/permissions/nope/respond`, {
      method: "POST",
      headers: { "content-type": "application/json", ...auth(h) },
      body: JSON.stringify({ optionId: "allow_once" }),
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

test("api: auth failure lockout → 429 (http + ws)", async () => {
  const h = await start();
  try {
    // default: 10 failures / 60s per client IP (все запросы теста — с 127.0.0.1)
    for (let i = 0; i < 10; i++) {
      const res = await fetch(`${h.baseUrl}/projects`, {
        headers: { authorization: "Bearer wrong" },
      });
      assert.equal(res.status, 401);
    }
    // 11-й запрос блокируется даже с верным токеном
    const blocked = await fetch(`${h.baseUrl}/projects`, { headers: auth(h) });
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get("retry-after")) > 0);
    // /health для заблокированного клиента тоже закрыт
    const health = await fetch(`${h.baseUrl}/health`);
    assert.equal(health.status, 429);
    // WS-апгрейд блокируется тем же лимитером
    const ws = new WebSocket(`${h.wsUrl}/stream?token=${h.token}`);
    const wsResult = await new Promise<string>((resolve) => {
      ws.onerror = () => resolve("error");
      ws.onclose = () => resolve("closed");
      setTimeout(() => resolve("timeout"), 5000);
    });
    assert.ok(wsResult === "error" || wsResult === "closed");
  } finally {
    await h.stop();
  }
});

test("api: elicitation lifecycle (agent question → phone answer)", async () => {
  const h = await start();
  try {
    h.bridge.send({
      type: "elicitation/requested",
      bridgeId: "b1",
      sessionId: "s1",
      requestId: "el-1",
      mode: "form",
      message: "Доступ к файлам?",
      requestedSchema: {
        type: "object",
        properties: { q0: { type: "string", oneOf: [{ const: "yes" }, { const: "no" }] } },
      },
    });
    await new Promise((r) => setTimeout(r, 80));

    const open = await getJson<{
      elicitations: Array<{ requestId: string; mode: string; requestedSchema: unknown }>;
    }>(`${h.baseUrl}/elicitations`, auth(h));
    assert.equal(open.elicitations.length, 1);
    assert.equal(open.elicitations[0]!.mode, "form");
    assert.ok(open.elicitations[0]!.requestedSchema);

    // invalid action → 400
    const bad = await fetch(`${h.baseUrl}/elicitations/el-1/respond`, {
      method: "POST",
      headers: { "content-type": "application/json", ...auth(h) },
      body: JSON.stringify({ action: "maybe" }),
    });
    assert.equal(bad.status, 400);

    // accept → cmd/elicitation/respond with the raw ACP result
    const respond = await fetch(`${h.baseUrl}/elicitations/el-1/respond`, {
      method: "POST",
      headers: { "content-type": "application/json", ...auth(h) },
      body: JSON.stringify({ action: "accept", content: { q0: "yes" } }),
    });
    assert.equal(respond.status, 200);
    const cmd = h.bridge.commands.find((c) => c["type"] === "cmd/elicitation/respond") as {
      requestId?: string;
      result?: unknown;
    };
    assert.equal(cmd.requestId, "el-1");
    assert.deepEqual(cmd.result, { action: "accept", content: { q0: "yes" } });

    // unknown elicitation → 404
    const stale = await fetch(`${h.baseUrl}/elicitations/nope/respond`, {
      method: "POST",
      headers: { "content-type": "application/json", ...auth(h) },
      body: JSON.stringify({ action: "decline" }),
    });
    assert.equal(stale.status, 404);
  } finally {
    await h.stop();
  }
});
