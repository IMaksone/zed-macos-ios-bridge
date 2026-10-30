#!/usr/bin/env node
/**
 * Manages the single change Zed needs (plan §1): the `agent_servers.OpenCode`
 * command. Creates wrapper shims with absolute paths (Zed's environment may
 * have a minimal PATH) and backs up settings.json before the first edit.
 *
 *   node scripts/zed-config.mjs status     show the current OpenCode entry
 *   node scripts/zed-config.mjs wrappers   (re)create ~/.local/bin/acp-{log,proxy}
 *   node scripts/zed-config.mjs set-log    route Zed through acp-log   (stage 0)
 *   node scripts/zed-config.mjs set-proxy  route Zed through acp-proxy (stage 1+)
 *   node scripts/zed-config.mjs revert     restore "opencode acp"
 */
import { execSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SETTINGS = join(homedir(), ".config/zed/settings.json");
const BACKUP = `${SETTINGS}.zor-backup`;
const BIN_DIR = join(homedir(), ".local/bin");
const WRAPPERS = {
  "acp-log": join(REPO, "packages/bridge/dist/bin/acp-log.js"),
  "acp-proxy": join(REPO, "packages/bridge/dist/bin/acp-proxy.js"),
};

function die(message) {
  process.stderr.write(`zed-config: ${message}\n`);
  process.exit(1);
}

function opencodeBin() {
  const override = process.env.ZOR_OPENCODE_BIN;
  if (override) return override;
  try {
    return execSync("command -v opencode", { encoding: "utf8" }).trim();
  } catch {
    return "opencode";
  }
}

function writeWrappers() {
  for (const [name, target] of Object.entries(WRAPPERS)) {
    if (!existsSync(target)) {
      die(`${target} not found — run \`pnpm build\` first`);
    }
  }
  mkdirSync(BIN_DIR, { recursive: true });
  for (const [name, target] of Object.entries(WRAPPERS)) {
    const shim = join(BIN_DIR, name);
    const content = `#!/bin/sh\nexec "${process.execPath}" "${target}" "$@"\n`;
    writeFileSync(shim, content);
    chmodSync(shim, 0o755);
    process.stdout.write(`wrote ${shim}\n`);
  }
}

function readSettings() {
  if (!existsSync(SETTINGS)) die(`Zed settings not found at ${SETTINGS}`);
  return readFileSync(SETTINGS, "utf8");
}

function findOpenCodeSlice(text) {
  const key = text.indexOf('"OpenCode"');
  if (key === -1) die('no "OpenCode" entry in agent_servers — add it per README first');
  const cmdRe = /("command"\s*:\s*)"[^"]*"/;
  const tail = text.slice(key);
  const m = cmdRe.exec(tail);
  if (!m) die('no "command" field inside the OpenCode entry');
  return { head: text.slice(0, key), tail };
}

function patchSettings(command, args) {
  const text = readSettings();
  const { head, tail } = findOpenCodeSlice(text);
  const cmdRe = /("command"\s*:\s*)"[^"]*"/;
  let next = tail.replace(cmdRe, (_m, p) => `${p}${JSON.stringify(command)}`);
  const argsRe = /("args"\s*:\s*)\[[^\]]*\]/;
  if (argsRe.test(next)) {
    next = next.replace(argsRe, (_m, p) => `${p}${JSON.stringify(args)}`);
  } else {
    next = next.replace(cmdRe, (m) => `${m},\n      "args": ${JSON.stringify(args)}`);
  }
  if (!existsSync(BACKUP)) {
    copyFileSync(SETTINGS, BACKUP);
    process.stdout.write(`backup: ${BACKUP}\n`);
  }
  writeFileSync(SETTINGS, head + next);
  process.stdout.write(
    `zed agent_servers.OpenCode → command=${JSON.stringify(command)} args=${JSON.stringify(args)}\n`,
  );
}

function status() {
  const text = readSettings();
  const { tail } = findOpenCodeSlice(text);
  const cmd = /"command"\s*:\s*"([^"]*)"/.exec(tail)?.[1];
  const argsRaw = /"args"\s*:\s*(\[[^\]]*\])/.exec(tail)?.[1];
  const acpProxyBuilt = existsSync(WRAPPERS["acp-proxy"]);
  process.stdout.write(
    `command: ${cmd ?? "(none)"}\nargs:    ${argsRaw ?? "(none)"}\nwrappers: ${existsSync(join(BIN_DIR, "acp-proxy")) ? "installed" : "missing"} (acp-proxy dist ${acpProxyBuilt ? "built" : "NOT built"})\n`,
  );
}

const action = process.argv[2] ?? "status";
switch (action) {
  case "wrappers":
    writeWrappers();
    break;
  case "set-log":
    patchSettings(join(BIN_DIR, "acp-log"), ["--", opencodeBin(), "acp"]);
    break;
  case "set-proxy":
    patchSettings(join(BIN_DIR, "acp-proxy"), ["--", opencodeBin(), "acp"]);
    break;
  case "revert":
    patchSettings(opencodeBin(), ["acp"]);
    break;
  case "status":
    status();
    break;
  default:
    die(`unknown action: ${action} (use status | wrappers | set-log | set-proxy | revert)`);
}
