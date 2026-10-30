#!/usr/bin/env node
/**
 * Stage 0 probe (plan §12): drive a real ACP agent through the built acp-log
 * proxy and print the conversation with directions. No Zed required.
 *
 *   node scripts/probe-agent.mjs [--cwd DIR] [--prompt "text"] [--wait MS] [--log-dir DIR] [-- command...]
 *
 * Default command: opencode acp. Sends: initialize → initialized →
 * session/new → session/list (→ session/prompt if --prompt given).
 * Exits after --wait ms of silence (default 5000).
 */
import { spawn } from "node:child_process";

const argv = process.argv.slice(2);
function flag(name, fallback) {
  const i = argv.indexOf(name);
  if (i === -1) return fallback;
  const value = argv[i + 1];
  argv.splice(i, 2);
  return value ?? fallback;
}

const cwd = flag("--cwd", process.cwd());
const prompt = flag("--prompt", null);
const waitMs = Number(flag("--wait", "5000"));
const logDir = flag("--log-dir", null);

let command = ["opencode", "acp"];
const dashdash = argv.indexOf("--");
if (dashdash !== -1) {
  command = argv.slice(dashdash + 1);
} else if (argv.length > 0) {
  command = argv;
}

const acpLogBin = new URL("../packages/bridge/dist/bin/acp-log.js", import.meta.url).pathname;

// acp-log passes everything after `--` to the agent; cwd is inherited.
const binArgs = logDir ? ["--log-dir", logDir, "--", ...command] : ["--", ...command];

const child = spawn(process.execPath, [acpLogBin, ...binArgs], {
  cwd,
  stdio: ["pipe", "pipe", "inherit"],
});

const idFor = { initialize: 1, newSession: 2, list: 3, prompt: 4 };
let sessionId = null;
let idleTimer = null;

function armIdleTimer() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    console.log(`\n[probe] ${waitMs}ms of silence — done (kill agent)`);
    child.stdin.end();
    setTimeout(() => child.kill("SIGTERM"), 300);
  }, waitMs);
}

function send(msg) {
  const line = JSON.stringify(msg);
  console.log(`[zed→agent] ${line}`);
  child.stdin.write(line + "\n");
}

function onAgentLine(text) {
  const line = text.trim();
  if (!line) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    console.log(`[agent→zed] (non-JSON) ${line.slice(0, 200)}`);
    armIdleTimer();
    return;
  }
  console.log(`[agent→zed] ${JSON.stringify(msg).slice(0, 400)}`);
  armIdleTimer();
  if (msg.id === idFor.newSession && msg.result?.sessionId) {
    sessionId = msg.result.sessionId;
    if (prompt) {
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          id: idFor.prompt,
          method: "session/prompt",
          params: { sessionId, prompt: [{ type: "text", text: prompt }] },
        });
      }, 200);
    }
  }
}

let buffer = "";
child.stdout.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  let idx = buffer.indexOf("\n");
  while (idx !== -1) {
    onAgentLine(buffer.slice(0, idx));
    buffer = buffer.slice(idx + 1);
    idx = buffer.indexOf("\n");
  }
});
child.on("exit", (code, signal) => {
  if (idleTimer) clearTimeout(idleTimer);
  console.log(`[probe] proxy exited: code=${code} signal=${signal}`);
  process.exit(0);
});

armIdleTimer();
send({
  jsonrpc: "2.0",
  id: idFor.initialize,
  method: "initialize",
  params: {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
  },
});
setTimeout(() => send({ jsonrpc: "2.0", method: "initialized" }), 150);
setTimeout(
  () =>
    send({
      jsonrpc: "2.0",
      id: idFor.newSession,
      method: "session/new",
      params: { cwd, mcpServers: {} },
    }),
  350,
);
setTimeout(
  () => send({ jsonrpc: "2.0", id: idFor.list, method: "session/list", params: { cwd } }),
  600,
);
