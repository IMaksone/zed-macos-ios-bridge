/**
 * zed-opencode-remote daemon.
 *
 *   unix socket  ← bridges (acp-proxy instances spawned by Zed)
 *   HTTP + WS    ← clients (iPhone over Tailscale; localhost for dev)
 *
 *   node dist/src/main.js [--sock PATH] [--http-host HOST] [--http-port PORT]
 *
 * Auth: bearer token from ~/.zed-opencode-remote/config.json (auto-created).
 * Env: ZOR_SOCK, ZOR_HTTP_HOST, ZOR_HTTP_PORT, ZOR_TOKEN, ZOR_NTFY_URL,
 *      ZOR_NTFY_TOPIC, ZOR_NO_AUTH=1 (dev).
 */
import { createInterface } from "node:readline";
import { buildServer } from "./api.js";
import { BridgeHub } from "./bridges.js";
import { loadConfig, type DaemonConfig } from "./config.js";
import { OpenCodeHistory } from "./history.js";
import { attachNotifications, Notifier } from "./notify.js";

function parseArgs(argv: string[]): Partial<DaemonConfig> {
  const overrides: Partial<DaemonConfig> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--sock") overrides.socketPath = argv[++i];
    else if (a === "--http-host") overrides.httpHost = argv[++i];
    else if (a === "--http-port") overrides.httpPort = Number(argv[++i]);
  }
  return overrides;
}

async function main(): Promise<void> {
  const cfg = loadConfig(parseArgs(process.argv.slice(2)));

  const hub = new BridgeHub();
  await hub.listen(cfg.socketPath);

  const notifier = new Notifier(cfg.ntfyUrl, cfg.ntfyTopic);
  attachNotifications(hub, notifier);

  const historyClient = new OpenCodeHistory();

  const app = buildServer(hub, cfg, historyClient);
  await app.listen({ host: cfg.httpHost, port: cfg.httpPort });
  const address = app.server.address();
  const scheme = cfg.tlsCert && cfg.tlsKey ? "https" : "http";
  const host =
    typeof address === "object" && address !== null && address.address !== "::"
      ? address.address
      : cfg.httpHost;
  const port = typeof address === "object" && address !== null ? address.port : cfg.httpPort;
  const httpUrl = `${scheme}://${host}:${port}`;

  console.log(`[daemon] bridges socket: ${cfg.socketPath}`);
  console.log(`[daemon] listening:      ${httpUrl}`);
  if (cfg.tlsCert && cfg.tlsKey) console.log(`[daemon] tls cert:        ${cfg.tlsCert}`);
  console.log(`[daemon] auth:           ${cfg.auth ? "bearer token" : "DISABLED (dev)"}`);
  if (cfg.auth) console.log(`[daemon] token:         ${cfg.token}`);
  console.log(
    `[daemon] ntfy:           ${notifier.enabled ? `${cfg.ntfyUrl}/${cfg.ntfyTopic}` : "disabled"}`,
  );
  void historyClient
    .available()
    .then((ok) =>
      console.log(
        ok
          ? "[daemon] opencode history: enabled (titles + message history via background service)"
          : "[daemon] opencode history: unavailable (opencode background service not running?)",
      ),
    );
  console.log(
    `[daemon] try:            curl -H "Authorization: Bearer <token>" ${httpUrl}/projects`,
  );

  hub.onEvent((ev) => {
    if (ev.type === "bridge/hello")
      console.log(`[daemon] bridge connected: cwd=${ev.cwd} pid=${ev.pid}`);
    if (ev.type === "bridge/exit")
      console.log(`[daemon] bridge exited: ${ev.bridgeId.slice(0, 8)}…`);
  });

  // debug REPL (interactive TTY only): `ping` → first bridge; {"cmd":{...}}; quit
  if (process.stdin.isTTY) {
    const rl = createInterface({ input: process.stdin });
    rl.on("line", (line) => {
      const text = line.trim();
      if (!text) return;
      if (text === "quit" || text === "exit") {
        void shutdown();
        return;
      }
      const first = hub.registry.list()[0];
      if (!first) {
        console.log("[daemon] no bridge connected (open a Zed agent panel)");
        return;
      }
      if (text === "ping") {
        void hub
          .sendCommand(first.bridgeId, { type: "cmd/ping" }, 5000)
          .then((r) => console.log("[daemon] pong:", JSON.stringify(r).slice(0, 200)))
          .catch((err) => console.log(`[daemon] ping failed: ${String(err)}`));
        return;
      }
      try {
        const parsed = JSON.parse(text) as { cmd?: Record<string, unknown> };
        if (parsed.cmd && typeof parsed.cmd["type"] === "string") {
          void hub
            .sendCommand(first.bridgeId, parsed.cmd as never, 60_000)
            .then((r) => console.log("[daemon] result:", JSON.stringify(r).slice(0, 300)))
            .catch((err) => console.log(`[daemon] command failed: ${String(err)}`));
          return;
        }
      } catch {
        // fallthrough
      }
      console.log('[daemon] commands: ping | {"cmd":{"type":"cmd/session/list"}} | quit');
    });
    rl.on("close", () => void shutdown());
  }

  let closing = false;
  async function shutdown(): Promise<void> {
    if (closing) return;
    closing = true;
    console.log("[daemon] shutting down…");
    try {
      await app.close();
    } catch {
      // ignore
    }
    await hub.close();
    process.exit(0);
  }
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  console.error("[daemon] fatal:", err);
  process.exit(1);
});
