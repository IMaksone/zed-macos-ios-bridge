import test from "node:test";
import assert from "node:assert/strict";
import { connect, type Socket } from "node:net";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import type { BridgeToDaemon } from "@zor/shared";
import { BridgeHub } from "../src/bridges.js";

interface FakeBridge {
  socket: Socket;
  send: (ev: unknown) => void;
  commands: Array<Record<string, unknown>>;
}

async function startHub() {
  const hub = new BridgeHub();
  const dir = mkdtempSync(join(tmpdir(), "zor-hub-"));
  await hub.listen(join(dir, "daemon.sock"));
  return { hub, dir };
}

test("hub: hello → registry; events feed transcripts and permissions; cmd/result resolves sendCommand", async () => {
  const { hub, dir } = await startHub();
  const events: BridgeToDaemon[] = [];
  const off = hub.onEvent((ev) => events.push(ev));

  const socket = connect(join(dir, "daemon.sock"));
  await once(socket, "connect");
  const commands: Array<Record<string, unknown>> = [];
  socket.on("data", (chunk) => {
    for (const line of chunk.toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      const cmd = JSON.parse(line) as Record<string, unknown>;
      commands.push(cmd);
      if (cmd["type"] === "cmd/ping") {
        socket.write(
          JSON.stringify({ type: "cmd/result", id: cmd["id"], ok: true, result: { pong: true } }) +
            "\n",
        );
      }
    }
  });
  const send = (ev: unknown) => socket.write(JSON.stringify(ev) + "\n");

  // bridge connects
  send({
    type: "bridge/hello",
    bridgeId: "b1",
    pid: 123,
    cwd: "/work",
    childCommand: ["opencode", "acp"],
    startedAt: Date.now(),
    sessions: [],
  });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(hub.registry.list().length, 1);

  // session + transcript + permission
  send({
    type: "session/added",
    bridgeId: "b1",
    session: { sessionId: "s1", status: "idle", childSessions: [], origin: "zed" },
  });
  send({
    type: "session/update",
    bridgeId: "b1",
    sessionId: "s1",
    update: {
      sessionUpdate: "agent_message_chunk",
      messageId: "m1",
      content: { type: "text", text: "привет" },
    },
  });
  send({
    type: "permission/requested",
    bridgeId: "b1",
    sessionId: "s1",
    requestId: "perm-9",
    options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
    toolCall: { toolCallId: "tc-9", title: "Run bash echo hi", name: "bash" },
  });
  await new Promise((r) => setTimeout(r, 50));

  assert.equal(hub.transcripts.snapshot("s1")?.items.length, 1);
  assert.equal(hub.openPermissions.size, 1);
  assert.equal(hub.openPermissions.get("perm-9")?.sessionId, "s1");
  assert.deepEqual(hub.openPermissions.get("perm-9")?.toolCall, {
    toolCallId: "tc-9",
    title: "Run bash echo hi",
    name: "bash",
  });

  // status busy (registry) + idle clears permissions
  send({ type: "session/status", bridgeId: "b1", sessionId: "s1", status: "busy" });
  send({
    type: "session/status",
    bridgeId: "b1",
    sessionId: "s1",
    status: "idle",
    turn: { ok: true },
  });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(hub.openPermissions.size, 0);
  assert.equal(hub.registry.get("b1")?.sessions.get("s1")?.status, "idle");

  // wire/message with z2a session/load clears transcript (replay incoming)
  send({
    type: "session/update",
    bridgeId: "b1",
    sessionId: "s1",
    update: {
      sessionUpdate: "agent_message_chunk",
      messageId: "m1",
      content: { type: "text", text: "привет" },
    },
  });
  send({
    type: "wire/message",
    bridgeId: "b1",
    dir: "z2a",
    msg: { jsonrpc: "2.0", id: 5, method: "session/load", params: { sessionId: "s1" } },
  });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(hub.transcripts.snapshot("s1"), undefined);

  // sendCommand resolves through cmd/result
  const result = await hub.sendCommand("b1", { type: "cmd/ping" }, 3000);
  assert.deepEqual(result, { pong: true });
  assert.ok(commands.some((c) => c["type"] === "cmd/ping"));

  // findSessionBridge
  assert.deepEqual(hub.findSessionBridge("s1"), { bridgeId: "b1", status: "idle" });

  off();
  socket.destroy();
  await hub.close();
});

test("hub: sendCommand rejects for unknown/timeout bridges", async () => {
  const { hub, dir } = await startHub();
  await assert.rejects(hub.sendCommand("nobody", { type: "cmd/ping" }), /not connected/);
  await assert.rejects(hub.sendCommand("b-x", { type: "cmd/ping" }, 30), /not connected/);

  const socket = connect(join(dir, "daemon.sock"));
  await once(socket, "connect");
  socket.write(
    JSON.stringify({
      type: "bridge/hello",
      bridgeId: "b2",
      pid: 1,
      cwd: "/w",
      childCommand: [],
      startedAt: Date.now(),
      sessions: [],
    }) + "\n",
  );
  await new Promise((r) => setTimeout(r, 50));
  await assert.rejects(hub.sendCommand("b2", { type: "cmd/ping" }, 80), /timeout/);

  socket.destroy();
  await hub.close();
});

test("hub: listen refuses when another daemon owns the socket (no unlink race)", async () => {
  const { hub, dir } = await startHub();
  const sockPath = join(dir, "daemon.sock");

  // racing second instance must fail loudly and leave the winner untouched
  const loser = new BridgeHub();
  await assert.rejects(loser.listen(sockPath), /already listening/);
  await loser.close(); // never bound — must be a safe no-op

  // the winner's socket still accepts bridges
  const socket = connect(sockPath);
  await once(socket, "connect");
  socket.write(
    JSON.stringify({
      type: "bridge/hello",
      bridgeId: "b1",
      pid: 1,
      cwd: "/w",
      childCommand: [],
      startedAt: Date.now(),
      sessions: [],
    }) + "\n",
  );
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(hub.registry.get("b1"));

  socket.destroy();
  await hub.close();

  // clean exit leaves the (now dead) file behind — a fresh instance reclaims it
  const successor = new BridgeHub();
  await successor.listen(sockPath);
  await successor.close();
});

test("hub: listen reclaims a dead socket file; clean close leaves no stale file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zor-hub-"));
  const sockPath = join(dir, "daemon.sock");

  // leftover file from a crashed daemon (nothing listening) → reclaim
  writeFileSync(sockPath, "stale");
  const hub = new BridgeHub();
  await hub.listen(sockPath);
  assert.ok(hub.registry);

  // clean exit → no stale file for the next instance to trip over
  await hub.close();
  assert.equal(existsSync(sockPath), false);
});
