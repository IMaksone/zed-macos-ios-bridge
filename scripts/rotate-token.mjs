#!/usr/bin/env node
/**
 * Token rotation (plan §7.3): regenerate the daemon bearer token in
 * ~/.zed-opencode-remote/config.json, then restart the daemon and re-pair.
 *
 *   node scripts/rotate-token.mjs
 */
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const cfgPath = join(homedir(), ".zed-opencode-remote", "config.json");
const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));

cfg.token = randomBytes(24).toString("hex");
writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n");

console.log(`Токен обновлён: ${cfgPath}\n`);
console.log("Перезапустите демон:");
console.log("  launchctl kickstart -k gui/$(id -u)/com.imaksone.zed-opencode-remote\n");
console.log("Перепайте iPhone (старый токен больше не работает):");
console.log("  ./scripts/setup.sh qr --host=https://<mac>.<tailnet>.ts.net:8787");
