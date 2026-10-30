import { spawn, type ChildProcess } from "node:child_process";
import { Transform } from "node:stream";
import type { TrafficLog } from "./log.js";
import { LineFramer, type FramedLine } from "./rpc.js";

/**
 * What a router decides for one complete line:
 *  - `undefined` or the same FramedLine → forward original bytes untouched
 *  - a string → forward this text instead (modified line)
 *  - `null` → drop the line (e.g. suppressed response to an injected request)
 */
export type LineDisposition = FramedLine | string | null | undefined;

export interface PipeRouter {
  /** Zed → agent direction. */
  onClientLine(line: FramedLine): LineDisposition;
  /** Agent → Zed direction. */
  onAgentLine(line: FramedLine): LineDisposition;
}

const NL = Buffer.from("\n");

function lineTransform(route: (line: FramedLine) => LineDisposition): Transform {
  const framer = new LineFramer();
  return new Transform({
    transform(chunk: Buffer, _enc: BufferEncoding, cb: (err: Error | null, data?: Buffer) => void) {
      const out: Buffer[] = [];
      for (const line of framer.feed(chunk)) {
        const d = route(line);
        if (d === null) continue;
        if (d === undefined) {
          out.push(line.raw, NL);
        } else if (typeof d === "string") {
          out.push(Buffer.from(d, "utf8"), NL);
        } else {
          out.push(d.raw, NL);
        }
      }
      cb(null, out.length > 0 ? Buffer.concat(out) : undefined);
    },
    flush(cb: (err: Error | null, data?: Buffer) => void) {
      // Never parsed a trailing partial line: forward it verbatim.
      const rest = framer.rest();
      cb(null, rest ? Buffer.concat([rest.raw, NL]) : undefined);
    },
  });
}

export interface ProxyPipeOptions {
  command: string[];
  router: PipeRouter;
  log: TrafficLog;
  onExit: (code: number, signal: string | null) => void;
}

/**
 * Transparent stdio proxy between the parent process (Zed) and the spawned
 * ACP agent. All traffic is line-logged; the router may rewrite or drop lines.
 */
export class ProxyPipe {
  readonly child: ChildProcess;

  constructor(private readonly opts: ProxyPipeOptions) {
    const [cmd, ...args] = opts.command;
    if (!cmd) throw new Error("ProxyPipe: empty command");
    this.child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"], env: process.env });

    opts.log.meta({ event: "spawn", command: opts.command, pid: this.child.pid });

    const z2a = lineTransform((line) => {
      opts.log.wire("z2a", line.text);
      return opts.router.onClientLine(line);
    });
    const a2z = lineTransform((line) => {
      opts.log.wire("a2z", line.text);
      return opts.router.onAgentLine(line);
    });
    const errTap = lineTransform((line) => {
      opts.log.wire("stderr", line.text);
      return undefined;
    });

    this.#safe(() => process.stdin.pipe(z2a).pipe(this.child.stdin!));
    this.#safe(() => this.child.stdout!.pipe(a2z).pipe(process.stdout));
    this.#safe(() => this.child.stderr!.pipe(errTap).pipe(process.stderr));

    for (const s of [
      process.stdin,
      z2a,
      a2z,
      errTap,
      this.child.stdin,
      this.child.stdout,
      this.child.stderr,
    ]) {
      s?.on("error", (err: Error) =>
        opts.log.meta({ event: "stream-error", message: err.message }),
      );
    }
    this.child.on("error", (err) => {
      opts.log.meta({ event: "child-error", message: err.message });
      process.stderr.write(`[acp-proxy] child error: ${err.message}\n`);
      opts.onExit(127, null);
    });

    for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
      process.on(sig, () => {
        opts.log.meta({ event: "signal", signal: sig });
        if (!this.child.killed) this.child.kill(sig);
      });
    }

    this.child.on("exit", (code, signal) => {
      opts.log.meta({ event: "child-exit", code, signal });
      opts.onExit(code ?? 0, signal ?? null);
    });
  }

  /** Write a raw nd-JSON line to the agent (used for injections). */
  writeToAgent(text: string): void {
    const stdin = this.child.stdin;
    if (stdin && stdin.writable) {
      this.#safe(() => stdin.write(text.endsWith("\n") ? text : text + "\n"));
    }
  }

  #safe(fn: () => void): void {
    try {
      fn();
    } catch (err) {
      this.opts.log.meta({ event: "pipe-error", message: String(err) });
    }
  }
}
