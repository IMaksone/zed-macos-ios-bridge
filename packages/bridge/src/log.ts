import { appendFileSync, mkdirSync, openSync, type PathLike } from "node:fs";
import { join } from "node:path";

export type LogDir = "z2a" | "a2z" | "stderr" | "meta";

export interface WireLogEntry {
  t: string;
  dir: LogDir;
  msg: unknown;
}

/**
 * Crash-safe nd-JSON traffic log: one file per bridge process instance.
 * Written synchronously (chat traffic is low-volume; sync writes survive crashes).
 */
export class TrafficLog {
  readonly file: string;
  #fd: number | null = null;

  constructor(logDir: string, label: string, pid: number) {
    mkdirSync(logDir, { recursive: true });
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    this.file = join(logDir, `${label}-${ts}-${pid}.ndjson`);
    this.#fd = openSync(this.file, "a");
    this.meta({ event: "log-start", file: this.file, pid });
  }

  wire(dir: "z2a" | "a2z" | "stderr", text: string): void {
    let msg: unknown = text;
    try {
      msg = JSON.parse(text);
    } catch {
      // keep raw text
    }
    this.write({ t: nowIso(), dir, msg });
  }

  meta(msg: unknown): void {
    this.write({ t: nowIso(), dir: "meta", msg });
  }

  private write(entry: WireLogEntry): void {
    if (this.#fd === null) return;
    try {
      appendFileSync(this.#fd, JSON.stringify(entry) + "\n");
    } catch {
      // logging must never break the pipe
    }
  }

  close(): void {
    this.#fd = null;
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

export type { PathLike };
