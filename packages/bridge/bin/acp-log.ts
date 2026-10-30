#!/usr/bin/env node
/**
 * acp-log — minimal traffic logger (stage 0 exploration tool, plan §12.2).
 *
 *   acp-log [--log-dir DIR] -- <command> [args...]
 *
 * Spawns the agent, pipes stdio through byte-for-byte and tees every nd-JSON
 * line to a log file with timestamp and direction (z2a / a2z / stderr).
 * No daemon, no logic — the safest possible probe.
 */
import { spawn } from "node:child_process";
import { Transform } from "node:stream";
import { TrafficLog } from "../src/log.js";
import { defaultLogDir } from "../src/paths.js";
import { LineFramer } from "../src/rpc.js";

function usage(message?: string): never {
  if (message) process.stderr.write(`acp-log: ${message}\n\n`);
  process.stderr.write(
    "usage: acp-log [--log-dir DIR] -- <command> [args...]\n\nexample: acp-log -- opencode acp\n",
  );
  process.exit(2);
}

const argv = process.argv.slice(2);
let logDir = defaultLogDir();
let command: string[] = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]!;
  if (a === "--") {
    command = argv.slice(i + 1);
    break;
  }
  if (a === "--log-dir") logDir = argv[++i] ?? usage("--log-dir requires a path");
  else if (a === "-h" || a === "--help") usage();
  else if (!a.startsWith("-")) {
    command = argv.slice(i);
    break;
  } else usage(`unknown option: ${a}`);
}
if (command.length === 0)
  usage("missing command — pass the agent command after `--`, e.g. `-- opencode acp`");

const log = new TrafficLog(logDir, "log", process.pid);
process.stderr.write(`[acp-log] command=${command.join(" ")} cwd=${process.cwd()}\n`);
process.stderr.write(`[acp-log] log file: ${log.file}\n`);

const [cmd, ...args] = command;
const child = spawn(cmd!, args, { stdio: ["pipe", "pipe", "pipe"], env: process.env });
log.meta({ event: "spawn", command, pid: child.pid });

const NL = Buffer.from("\n");

function tap(dir: "z2a" | "a2z" | "stderr"): Transform {
  const framer = new LineFramer();
  return new Transform({
    transform(chunk: Buffer, _enc: BufferEncoding, cb: (err: Error | null, data?: Buffer) => void) {
      for (const line of framer.feed(chunk)) log.wire(dir, line.text);
      cb(null, chunk); // untouched passthrough
    },
    flush(cb: (err?: Error | null, data?: Buffer) => void) {
      const rest = framer.rest();
      if (rest) {
        log.wire(dir, rest.text);
        cb(null, Buffer.concat([rest.raw, NL]));
      } else cb();
    },
  });
}

function safe(fn: () => void): void {
  try {
    fn();
  } catch (err) {
    log.meta({ event: "pipe-error", message: String(err) });
  }
}

safe(() => process.stdin.pipe(tap("z2a")).pipe(child.stdin));
safe(() => child.stdout!.pipe(tap("a2z")).pipe(process.stdout));
safe(() => child.stderr!.pipe(tap("stderr")).pipe(process.stderr));

for (const s of [process.stdin, child.stdin, child.stdout, child.stderr]) {
  s?.on("error", (err: Error) => log.meta({ event: "stream-error", message: err.message }));
}

for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
  process.on(sig, () => {
    log.meta({ event: "signal", signal: sig });
    if (!child.killed) child.kill(sig);
  });
}

child.on("error", (err) => {
  process.stderr.write(`[acp-log] spawn error: ${err.message}\n`);
  log.meta({ event: "child-error", message: err.message });
  process.exit(127);
});

child.on("exit", (code, signal) => {
  log.meta({ event: "exit", code, signal });
  const SIGNAL_NUMBERS: Record<string, number> = { SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 };
  const exitCode = signal ? 128 + (SIGNAL_NUMBERS[signal] ?? 0) : (code ?? 0);
  setTimeout(() => process.exit(exitCode), 150);
});
