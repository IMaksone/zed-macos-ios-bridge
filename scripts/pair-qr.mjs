#!/usr/bin/env node
/**
 * QR pairing (plan §7): prints a zedagent:// pairing URL as a QR code
 * (scanned by the iPhone camera — the system routes it to the ZedAgent app).
 *
 *   node scripts/pair-qr.mjs [--host https://mac.tail1234.ts.net:8787]
 *
 * Host defaults: --host arg → config.json httpHost + LAN IP; scheme https if
 * tlsCert is configured. Requires `qrencode` (brew install qrencode) for the
 * QR picture; otherwise prints the raw URL.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { homedir } from "node:os";
import { join } from "node:path";

const cfgPath = join(homedir(), ".zed-opencode-remote/config.json");
const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));

function lanIp() {
  for (const ifaces of Object.values(networkInterfaces())) {
    for (const net of ifaces ?? []) {
      if (net.family === "IPv4" && !net.internal) return net.address;
    }
  }
  return "127.0.0.1";
}

const hostArgIdx = process.argv.indexOf("--host");
const hostArg =
  hostArgIdx !== -1
    ? process.argv[hostArgIdx + 1]
    : process.argv.find((a) => a.startsWith("--host="))?.slice("--host=".length);

const scheme = cfg.tlsCert && cfg.tlsKey ? "https" : "http";
const bindHost = cfg.httpHost === "0.0.0.0" || cfg.httpHost === "::" ? lanIp() : cfg.httpHost;
const host = hostArg ?? `${scheme}://${bindHost}:${cfg.httpPort}`;

const pairing = `zedagent://pair?host=${encodeURIComponent(host)}&token=${encodeURIComponent(cfg.token)}`;

console.log(`\nPairing URL (host: ${host}):\n\n  ${pairing}\n`);

if (cfg.httpHost === "127.0.0.1" && !hostArg) {
  console.log("⚠️  Демон слушает 127.0.0.1 — телефон не подключится.");
  console.log(
    "   Для доступа извне: config.json httpHost = 0.0.0.0 (или tailnet-IP) и перезапуск демона.\n",
  );
}

try {
  const qr = execFileSync("qrencode", ["-t", "UTF8", "-m", "2", pairing], { encoding: "utf8" });
  console.log(qr);
  console.log("Отсканируйте камерой iPhone — откроется ZedAgent с этими настройками.\n");
} catch {
  console.log(
    "Для QR-кода: brew install qrencode  (или введите адрес и токен в приложении вручную).\n",
  );
}
