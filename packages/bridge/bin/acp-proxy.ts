#!/usr/bin/env node
/**
 * acp-proxy — transparent ACP proxy between Zed and `opencode acp`.
 *
 *   acp-proxy [--sock PATH] [--log-dir DIR] [--no-link] -- <command> [args...]
 *
 * Zed config (settings.json → agent_servers):
 *   "command": "/Users/<you>/.local/bin/acp-proxy",
 *   "args":    ["--", "/path/to/opencode", "acp"]
 *
 * Env overrides: ZOR_SOCK, ZOR_LOG_DIR, ZOR_STATE_DIR.
 */
import { AcpProxy } from "../src/proxy.js";
import { TrafficLog } from "../src/log.js";
import { defaultLogDir, defaultSocketPath } from "../src/paths.js";

interface CliOptions {
  socketPath: string | undefined;
  logDir: string;
  link: boolean;
  command: string[];
}

function usage(message?: string): never {
  if (message) process.stderr.write(`acp-proxy: ${message}\n\n`);
  process.stderr.write(
    [
      "usage: acp-proxy [--sock PATH] [--log-dir DIR] [--no-link] -- <command> [args...]",
      "",
      "  --sock PATH     daemon unix socket (default: $ZOR_SOCK or ~/.zed-opencode-remote/daemon.sock)",
      "  --log-dir DIR   traffic logs       (default: $ZOR_LOG_DIR or ~/.zed-opencode-remote/logs)",
      "  --no-link       never connect to the daemon (pure tee)",
      "",
      "example: acp-proxy -- opencode acp",
      "",
    ].join("\n"),
  );
  process.exit(2);
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    socketPath: undefined,
    logDir: defaultLogDir(),
    link: true,
    command: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") {
      opts.command = argv.slice(i + 1);
      return opts;
    }
    if (a === "--sock") opts.socketPath = argv[++i] ?? usage("--sock requires a path");
    else if (a === "--log-dir") opts.logDir = argv[++i] ?? usage("--log-dir requires a path");
    else if (a === "--no-link") opts.link = false;
    else if (a === "-h" || a === "--help") usage();
    else if (!a.startsWith("-")) {
      opts.command = argv.slice(i);
      return opts;
    } else {
      usage(`unknown option: ${a}`);
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
if (opts.command.length === 0)
  usage("missing command — pass the agent command after `--`, e.g. `-- opencode acp`");

const log = new TrafficLog(opts.logDir, "proxy", process.pid);
const note = (message: string) => process.stderr.write(`[acp-proxy] ${message}\n`);

const socketPath = opts.link ? (opts.socketPath ?? defaultSocketPath()) : undefined;
note(`bridge starting: command=${opts.command.join(" ")} cwd=${process.cwd()}`);
note(`traffic log: ${log.file}`);
if (socketPath) note(`daemon socket: ${socketPath}`);
else note("standalone mode (no daemon link)");

const proxy = new AcpProxy({ command: opts.command, log, socketPath });
proxy.start();
