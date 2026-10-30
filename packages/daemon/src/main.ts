/**
 * Dev daemon (stage 1 verification tool; full REST/WS API arrives in stage 2).
 *
 * Listens on the unix socket, registers bridges, prints the live event stream
 * and forwards manual commands typed on stdin to a bridge:
 *
 *   pnpm --filter @zor/daemon start
 *   > {"bridge":"<bridgeId>","cmd":{"type":"cmd/ping","id":"p1"}}
 *   > ping 2            # shortcut: cmd/ping to bridge #2 (omitted → first)
 */
import { createServer, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { existsSync, unlinkSync } from "node:fs";
import { defaultSocketPath } from "@zor/shared";
import { BridgeRegistry } from "./registry.js";

const sockPath = process.argv[2] ?? defaultSocketPath();
const registry = new BridgeRegistry();
const sockets = new Map<string, Socket>();

if (existsSync(sockPath)) unlinkSync(sockPath);

const server = createServer((sock) => {
  let buffer = "";
  sock.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    let idx = buffer.indexOf("\n");
    while (idx !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (line) handleLine(sock, line);
      idx = buffer.indexOf("\n");
    }
  });
  sock.on("close", () => {
    for (const [id, s] of sockets) {
      if (s === sock) {
        sockets.delete(id);
        registry.disconnect(id);
        log(`bridge disconnected: ${id}`);
      }
    }
  });
  sock.on("error", () => {});
});

function handleLine(sock: Socket, line: string): void {
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return;
  }
  const type = value["type"];
  if (typeof type !== "string") return;
  if (type === "bridge/hello") {
    registry.hello(value as unknown as Parameters<typeof registry.hello>[0]);
    const bridgeId = value["bridgeId"] as string;
    sockets.set(bridgeId, sock);
    log(
      `bridge connected: ${bridgeId} cwd=${String(value["cwd"])} sessions=${(value["sessions"] as unknown[] | undefined)?.length ?? 0}`,
    );
    return;
  }
  registry.applyEvent(value as unknown as Parameters<typeof registry.applyEvent>[0]);
  log(`event: ${line.slice(0, 240)}`);
}

function sendCmd(target: string | undefined, cmd: unknown): void {
  const bridgeId = target ?? sockets.keys().next().value;
  if (!bridgeId) {
    log("no bridge connected");
    return;
  }
  const sock = sockets.get(bridgeId);
  if (!sock?.writable) {
    log(`bridge not writable: ${bridgeId}`);
    return;
  }
  sock.write(JSON.stringify(cmd) + "\n");
  log(`→ ${bridgeId}: ${JSON.stringify(cmd).slice(0, 160)}`);
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const text = line.trim();
  if (!text) return;
  if (text === "quit" || text === "exit") {
    server.close(() => process.exit(0));
    return;
  }
  if (text.startsWith("ping")) {
    const n = text.split(/\s+/)[1];
    const bridgeId = n ? [...sockets.keys()][Number(n) - 1] : undefined;
    sendCmd(bridgeId, { type: "cmd/ping", id: `p${Date.now()}` });
    return;
  }
  try {
    const parsed = JSON.parse(text) as { bridge?: string; cmd?: unknown };
    if (parsed.cmd) sendCmd(parsed.bridge, parsed.cmd);
    else log(`unrecognized input: ${text.slice(0, 80)}`);
  } catch {
    log(`unparseable input: ${text.slice(0, 80)}`);
  }
});

function log(message: string): void {
  process.stdout.write(`[daemon] ${message}\n`);
}

server.listen(sockPath, () => {
  log(`listening on ${sockPath}`);
  log(
    'type `ping` to ping the first bridge, or a JSON like {"bridge":"<id>","cmd":{...}}; quit to exit',
  );
});
server.on("close", () => {
  if (existsSync(sockPath)) unlinkSync(sockPath);
});
