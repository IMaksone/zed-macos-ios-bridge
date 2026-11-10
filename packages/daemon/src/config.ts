import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { defaultSocketPath, stateDir } from "@zor/shared";

export interface DaemonConfig {
  socketPath: string;
  httpHost: string;
  httpPort: number;
  token: string;
  auth: boolean;
  /** PEM files for HTTPS/WSS (e.g. Tailscale certs); both must be set. */
  tlsCert?: string;
  tlsKey?: string;
  ntfyUrl?: string;
  ntfyTopic: string;
  /** Auth-failure lockout: failures per 60s window before blocking (default 10). */
  authFailLimit?: number;
  /** Auth-failure lockout: block duration in seconds (default 300). */
  authBlockSec?: number;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/**
 * Config: `~/.zed-opencode-remote/config.json` (auto-created with a fresh
 * token) + env overrides (ZOR_SOCK, ZOR_HTTP_HOST, ZOR_HTTP_PORT, ZOR_TOKEN,
 * ZOR_NTFY_URL, ZOR_NTFY_TOPIC, ZOR_AUTH_FAIL_LIMIT, ZOR_AUTH_BLOCK_SEC,
 * ZOR_NO_AUTH=1 disables auth for dev).
 */
export function loadConfig(overrides: Partial<DaemonConfig> = {}): DaemonConfig {
  const dir = stateDir();
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "config.json");

  let stored: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      stored = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    } catch {
      // corrupt config: rewrite defaults below
    }
  }
  let dirty = false;
  if (typeof stored["token"] !== "string" || stored["token"] === "") {
    stored["token"] = randomBytes(24).toString("hex");
    dirty = true;
  }
  if (stored["httpHost"] === undefined) {
    stored["httpHost"] = "127.0.0.1";
    dirty = true;
  }
  if (stored["httpPort"] === undefined) {
    stored["httpPort"] = 8787;
    dirty = true;
  }
  if (stored["ntfyTopic"] === undefined) {
    stored["ntfyTopic"] = "zed-opencode-remote";
    dirty = true;
  }
  if (dirty) writeFileSync(file, JSON.stringify(stored, null, 2) + "\n");

  const env = process.env;
  return {
    socketPath: overrides.socketPath ?? str(env["ZOR_SOCK"]) ?? defaultSocketPath(),
    httpHost:
      overrides.httpHost ?? str(env["ZOR_HTTP_HOST"]) ?? str(stored["httpHost"]) ?? "127.0.0.1",
    httpPort:
      overrides.httpPort ?? num(Number(env["ZOR_HTTP_PORT"])) ?? num(stored["httpPort"]) ?? 8787,
    token: overrides.token ?? str(env["ZOR_TOKEN"]) ?? str(stored["token"]) ?? "",
    auth: env["ZOR_NO_AUTH"] !== "1" && overrides.auth !== false,
    tlsCert: overrides.tlsCert ?? str(env["ZOR_TLS_CERT"]) ?? str(stored["tlsCert"]),
    tlsKey: overrides.tlsKey ?? str(env["ZOR_TLS_KEY"]) ?? str(stored["tlsKey"]),
    ntfyUrl: overrides.ntfyUrl ?? str(env["ZOR_NTFY_URL"]) ?? str(stored["ntfyUrl"]),
    ntfyTopic:
      overrides.ntfyTopic ??
      str(env["ZOR_NTFY_TOPIC"]) ??
      str(stored["ntfyTopic"]) ??
      "zed-opencode-remote",
    authFailLimit: num(env["ZOR_AUTH_FAIL_LIMIT"]) ?? 10,
    authBlockSec: num(env["ZOR_AUTH_BLOCK_SEC"]) ?? 300,
  };
}
