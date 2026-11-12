/**
 * End-to-end test of the transparent proxy (stage 1 core, plan §9):
 *
 *   fake client (stdin/stdout) ⇄ acp-proxy ⇄ mock ACP agent
 *                              ⇅ unix socket
 *                          fake daemon
 *
 * Verifies: verbatim passthrough, live transcripts to the daemon, injected
 * prompts with response suppression (Zed never sees `zor:` ids), the
 * permission race (remote answers win, Zed's late answer is dropped) and
 * clean shutdown.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import test from "node:test";
import assert from "node:assert/strict";
import type { BridgeToDaemon, DaemonCommand } from "@zor/shared";
import { LineFramer } from "../src/rpc.js";

const PROXY_BIN = new URL("../bin/acp-proxy.js", import.meta.url).pathname;
const MOCK_AGENT = new URL("./fixtures/mock-agent.js", import.meta.url).pathname;

/** Tiny async queue: wait for a message matching a predicate. */
class Queue<T> {
  #items: T[] = [];
  #waiters: Array<{ match: (t: T) => boolean; resolve: (t: T) => void; timer: NodeJS.Timeout }> =
    [];

  push(item: T): void {
    const idx = this.#waiters.findIndex((w) => w.match(item));
    if (idx >= 0) {
      const [w] = this.#waiters.splice(idx, 1);
      if (!w) return;
      clearTimeout(w.timer);
      w.resolve(item);
    } else {
      this.#items.push(item);
    }
  }

  async wait(match: (t: T) => boolean, timeoutMs = 8000, label = "message"): Promise<T> {
    const idx = this.#items.findIndex(match);
    if (idx >= 0) {
      const item = this.#items.splice(idx, 1)[0];
      if (item !== undefined) return item;
    }
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this.#waiters.findIndex((w) => w.resolve === resolve);
        if (i >= 0) this.#waiters.splice(i, 1);
        reject(new Error(`timeout waiting for ${label}`));
      }, timeoutMs);
      this.#waiters.push({ match, resolve, timer });
    });
  }
}

interface JsonRpc {
  jsonrpc: "2.0";
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
}

test(
  "e2e: passthrough, injected prompt suppression, permission race",
  { timeout: 30_000 },
  async () => {
    const tmp = mkdtempSync(join(tmpdir(), "zor-e2e-"));
    const sockPath = join(tmp, "daemon.sock");
    const markDir = join(tmp, "marks");

    // ---- fake daemon ----
    const daemonEvents = new Queue<BridgeToDaemon>();
    const daemonSockets: Socket[] = [];
    const server = createServer((sock) => {
      const framer = new LineFramer();
      sock.on("data", (chunk: Buffer) => {
        for (const line of framer.feed(chunk)) {
          daemonEvents.push(JSON.parse(line.text) as BridgeToDaemon);
        }
      });
      daemonSockets.push(sock);
    });
    server.listen(sockPath);
    await once(server, "listening");
    const sendCmd = (cmd: DaemonCommand) => {
      const sock = daemonSockets[0];
      assert.ok(sock?.writable, "daemon: bridge socket not connected");
      sock.write(JSON.stringify(cmd) + "\n");
    };

    // ---- spawn the proxy ----
    const proxy = spawn(
      process.execPath,
      [
        PROXY_BIN,
        "--sock",
        sockPath,
        "--log-dir",
        join(tmp, "logs"),
        "--",
        process.execPath,
        MOCK_AGENT,
      ],
      { env: { ...process.env, MOCK_MARK_DIR: markDir }, stdio: ["pipe", "pipe", "pipe"] },
    );

    const clientMsgs = new Queue<JsonRpc>();
    const clientLines: string[] = [];
    const outFramer = new LineFramer();
    proxy.stdout.on("data", (chunk: Buffer) => {
      for (const line of outFramer.feed(chunk)) {
        clientLines.push(line.text);
        const parsed = JSON.parse(line.text) as JsonRpc;
        clientMsgs.push(parsed);
      }
    });
    const proxyStderr: string[] = [];
    proxy.stderr.on("data", (chunk: Buffer) => proxyStderr.push(chunk.toString("utf8")));
    proxy.stdin.on("error", () => {});

    const send = (msg: unknown) => proxy.stdin.write(JSON.stringify(msg) + "\n");

    try {
      // bridge connects to the daemon
      await daemonEvents.wait((e) => e.type === "bridge/hello", 8000, "bridge/hello");

      // ---- 1. transparent handshake + session/new ----
      send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
        },
      });
      const initResp = await clientMsgs.wait((m) => m.id === 1, 8000, "initialize response");
      assert.deepEqual((initResp.result as { agentCapabilities: unknown }).agentCapabilities, {
        loadSession: true,
        promptCompletion: false,
      });

      send({ jsonrpc: "2.0", method: "initialized" });
      send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: tmp } });
      const newResp = await clientMsgs.wait((m) => m.id === 2, 8000, "session/new response");
      assert.equal((newResp.result as { sessionId: string }).sessionId, "sess-1");

      // Zed applies config options after session/new — the bridge must remember them
      send({
        jsonrpc: "2.0",
        id: 5,
        method: "session/set_config_option",
        params: { sessionId: "sess-1", configId: "model", value: "test-model" },
      });
      await clientMsgs.wait((m) => m.id === 5, 8000, "set_config_option response");

      const added = await daemonEvents.wait(
        (e) =>
          e.type === "session/added" &&
          (e as { session: { sessionId: string } }).session.sessionId === "sess-1",
        8000,
        "session/added",
      );
      assert.equal((added as { session: { origin: string } }).session.origin, "zed");

      // full configOptions flow to the daemon (model/effort/mode pickers):
      // first from session/new (defaults), then refreshed by set_config_option
      const zedConfig = await daemonEvents.wait(
        (e) =>
          e.type === "session/config" &&
          (e as { sessionId: string }).sessionId === "sess-1" &&
          ((e as { configOptions: Array<Record<string, unknown>> }).configOptions.find(
            (o) => o["id"] === "model",
          )?.["currentValue"] ?? "") === "test-model",
        8000,
        "session/config with the applied model",
      );
      const zedOptions = (zedConfig as { configOptions: Array<Record<string, unknown>> })
        .configOptions;
      assert.equal(zedOptions.find((o) => o["id"] === "effort")!["currentValue"], "high");

      // ---- 2. injected prompt from the daemon ----
      sendCmd({
        type: "cmd/prompt",
        id: "c1",
        sessionId: "sess-1",
        prompt: [{ type: "text", text: "hi from the phone" }],
      });
      const result1 = await daemonEvents.wait(
        (e) => e.type === "cmd/result" && (e as { id: string }).id === "c1",
        8000,
        "cmd/result c1",
      );
      assert.equal((result1 as { ok: boolean }).ok, true);
      assert.deepEqual((result1 as { result: unknown }).result, { stopReason: "end_turn" });

      // the agent's turn was streamed to the daemon as session/update
      await daemonEvents.wait(
        (e) => e.type === "session/update" && (e as { sessionId: string }).sessionId === "sess-1",
        8000,
        "session/update",
      );
      // ...and the turn lifecycle reached idle
      await daemonEvents.wait(
        (e) =>
          e.type === "session/status" &&
          (e as { sessionId: string; status: string }).sessionId === "sess-1" &&
          (e as { status: string }).status === "idle",
        8000,
        "idle status",
      );

      // Zed's stdout stream must not contain ANY injected-id responses
      await new Promise((r) => setTimeout(r, 300));
      assert.ok(
        !clientLines.some((l) => l.includes('"zor:')),
        `client stream must not contain injected ids, got: ${clientLines.join(" | ")}`,
      );

      // ---- 3. permission race: phone answers first, Zed's answer dropped ----
      send({
        jsonrpc: "2.0",
        id: 3,
        method: "session/prompt",
        params: { sessionId: "sess-1", prompt: [{ type: "text", text: "run PERM thing" }] },
      });
      const permReq = await clientMsgs.wait(
        (m) => m.method === "session/request_permission",
        8000,
        "permission request",
      );
      assert.equal(permReq.id, "perm-1");
      const permParams = permReq.params as { toolCall?: { name?: string }; options?: unknown[] };
      assert.equal(permParams.toolCall?.name, "bash");
      assert.ok(permParams.options?.some((o) => (o as { optionId?: string })?.optionId === "allow_once"));

      // daemon (phone) answers while Zed's dialog is still open
      sendCmd({
        type: "cmd/permission/respond",
        id: "c2",
        requestId: "perm-1",
        update: { outcome: { outcome: "selected", optionId: "allow_once" } },
      });
      const result2 = await daemonEvents.wait(
        (e) => e.type === "cmd/result" && (e as { id: string }).id === "c2",
        8000,
        "cmd/result c2",
      );
      assert.equal((result2 as { ok: boolean }).ok, true);
      await daemonEvents.wait(
        (e) => e.type === "permission/responded" && (e as { source: string }).source === "remote",
        8000,
        "permission/responded remote",
      );

      // turn completes normally for Zed's prompt
      await clientMsgs.wait((m) => m.id === 3, 8000, "prompt response after permission");

      // ACP v1: the agent must receive the RAW outcome — the pre-v1 {update}
      // wrapper made OpenCode treat phone approvals as rejections.
      const permAnswer = JSON.parse(readFileSync(join(markDir, "perm-answer"), "utf8")) as {
        outcome?: { outcome?: string; optionId?: string };
        update?: unknown;
      };
      assert.equal(permAnswer.update, undefined);
      assert.deepEqual(permAnswer.outcome, { outcome: "selected", optionId: "allow_once" });

      // ...now Zed's user finally clicks "allow": the late response must be dropped
      send({
        jsonrpc: "2.0",
        id: "perm-1",
        result: { update: { outcome: { outcome: "cancelled" } } },
      });
      await new Promise((r) => setTimeout(r, 400));
      assert.equal(
        existsSync(join(markDir, "duplicate-perm-response")),
        false,
        "agent must not receive a duplicate permission response",
      );

      // ---- 3b. elicitation: the agent asks a question, the phone answers ----
      send({
        jsonrpc: "2.0",
        id: 4,
        method: "session/prompt",
        params: { sessionId: "sess-1", prompt: [{ type: "text", text: "run ELICIT thing" }] },
      });
      const elicitReq = await clientMsgs.wait(
        (m) => m.method === "elicitation/create",
        8000,
        "elicitation/create",
      );
      assert.equal(elicitReq.id, "elicit-1");

      // the daemon gets the question for the phone UI
      const elicitEvent = await daemonEvents.wait(
        (e) => e.type === "elicitation/requested",
        8000,
        "elicitation/requested",
      );
      const elicitSchema = (elicitEvent as { requestedSchema?: unknown }).requestedSchema as {
        properties?: Record<string, unknown>;
      };
      assert.ok(elicitSchema?.properties?.["q0"], "requestedSchema must reach the phone");

      // phone answers first (raw ACP elicitation result, no {update} wrapper)
      sendCmd({
        type: "cmd/elicitation/respond",
        id: "c5",
        requestId: "elicit-1",
        result: { action: "accept", content: { q0: "left" } },
      });
      const elicitResult = await daemonEvents.wait(
        (e) => e.type === "cmd/result" && (e as { id: string }).id === "c5",
        8000,
        "cmd/result c5",
      );
      assert.equal((elicitResult as { ok: boolean }).ok, true);
      await daemonEvents.wait(
        (e) => e.type === "elicitation/responded" && (e as { source: string }).source === "remote",
        8000,
        "elicitation/responded remote",
      );
      // the agent got the answer and finished the turn for Zed
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(
        readFileSync(join(markDir, "elicit-answer"), "utf8"),
        '{"action":"accept","content":{"q0":"left"}}',
      );
      await clientMsgs.wait((m) => m.id === 4, 8000, "prompt response after elicitation");

      // ---- 4. injected session/new (thread created from the phone, with phone config) ----
      sendCmd({
        type: "cmd/session/new",
        id: "c3",
        cwd: tmp,
        config: { model: "phone-model", effort: "low" },
      });
      const result3 = await daemonEvents.wait(
        (e) => e.type === "cmd/result" && (e as { id: string }).id === "c3",
        8000,
        "cmd/result c3",
      );
      assert.equal((result3 as { ok: boolean }).ok, true);
      const remoteSessionId = (result3 as { result: { sessionId: string } }).result.sessionId;
      // the bridge replicated config onto the remote thread — phone values win
      // over Zed's latest ("test-model")
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(readFileSync(join(markDir, "config-model"), "utf8"), '"phone-model"');
      assert.equal(readFileSync(join(markDir, "config-effort"), "utf8"), '"low"');
      assert.ok(remoteSessionId.startsWith("sess-"));
      const addedRemote = await daemonEvents.wait(
        (e) =>
          e.type === "session/added" &&
          (e as { session: { sessionId: string } }).session.sessionId === remoteSessionId,
        8000,
        "remote session/added",
      );
      assert.equal((addedRemote as { session: { origin: string } }).session.origin, "remote");
      // ...with the applied config flowing back for the phone pickers
      // (initial defaults from session/new, then refreshed per set_config_option)
      const remoteConfig = await daemonEvents.wait(
        (e) => {
          if (e.type !== "session/config" || e.sessionId !== remoteSessionId) return false;
          const options = (e as { configOptions: Array<Record<string, unknown>> }).configOptions;
          const model = options.find((o) => o["id"] === "model")?.["currentValue"];
          const effort = options.find((o) => o["id"] === "effort")?.["currentValue"];
          return model === "phone-model" && effort === "low";
        },
        8000,
        "remote session/config with phone values",
      );
      const remoteOptions = (remoteConfig as { configOptions: Array<Record<string, unknown>> })
        .configOptions;
      assert.equal(remoteOptions.find((o) => o["id"] === "mode")!["currentValue"], "build");
      // ...and Zed never saw the injected session/new response
      assert.ok(!clientLines.some((l) => l.includes(remoteSessionId) && !l.includes('"method"')));

      // ---- 5. session/list injection ----
      sendCmd({ type: "cmd/session/list", id: "c4", cwd: tmp });
      const result4 = await daemonEvents.wait(
        (e) => e.type === "cmd/result" && (e as { id: string }).id === "c4",
        8000,
        "cmd/result c4",
      );
      const listed = (result4 as { result: { sessions: Array<{ sessionId: string }> } }).result
        .sessions;
      assert.ok(listed.some((s) => s.sessionId === remoteSessionId));

      // ---- 6. shutdown: stdin EOF → agent exits → proxy exits cleanly ----
      proxy.stdin.end();
      const [exitCode] = await once(proxy, "exit");
      assert.equal(exitCode, 0);
      await daemonEvents.wait((e) => e.type === "bridge/exit", 8000, "bridge/exit");
    } finally {
      proxy.kill("SIGKILL");
      for (const sock of daemonSockets) sock.destroy();
      server.close();
    }
  },
);
