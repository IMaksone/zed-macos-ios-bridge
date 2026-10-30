import { connect, type Socket } from "node:net";
import type { BridgeToDaemon, DaemonCommand } from "@zor/shared";
import { LineFramer } from "./rpc.js";

export type CommandHandler = (cmd: DaemonCommand) => void;

/**
 * Connection to the local daemon over a Unix socket (nd-JSON both ways).
 * If the daemon is down, the bridge keeps working standalone (transparent
 * proxy + logs) and retries in the background.
 */
export class Link {
  #sock: Socket | null = null;
  #framer = new LineFramer();
  #retryTimer: NodeJS.Timeout | null = null;
  #backoffMs = 500;
  #stopped = false;

  constructor(
    private readonly path: string,
    private readonly handler: CommandHandler,
    private readonly onStatus: (connected: boolean) => void = () => {},
    private readonly onLog: (level: "info" | "warn" | "error", message: string) => void = () => {},
  ) {}

  get connected(): boolean {
    return this.#sock !== null && !this.#sock.destroyed && this.#sock.writable;
  }

  start(): void {
    this.#stopped = false;
    this.#dial();
  }

  stop(): void {
    this.#stopped = true;
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
    this.#sock?.destroy();
    this.#sock = null;
  }

  send(ev: BridgeToDaemon): void {
    if (!this.connected || !this.#sock) return;
    try {
      this.#sock.write(JSON.stringify(ev) + "\n");
    } catch (err) {
      this.onLog("warn", `link send failed: ${String(err)}`);
    }
  }

  #dial(): void {
    if (this.#stopped) return;
    const sock = connect(this.path);
    this.#sock = sock;
    this.#framer = new LineFramer();
    sock.on("connect", () => {
      this.#backoffMs = 500;
      this.onStatus(true);
    });
    sock.on("data", (chunk: Buffer) => {
      for (const line of this.#framer.feed(chunk)) {
        this.#handleLine(line.text);
      }
    });
    sock.on("error", () => {
      // 'close' follows; ECONNREFUSED just means the daemon isn't up yet
    });
    sock.on("close", () => {
      const wasConnected = this.#sock === sock;
      if (this.#sock === sock) this.#sock = null;
      if (wasConnected) this.onStatus(false);
      if (!this.#stopped) this.#scheduleRetry();
    });
  }

  #handleLine(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      this.onLog("warn", `link: unparseable line from daemon: ${trimmed.slice(0, 120)}`);
      return;
    }
    if (
      value !== null &&
      typeof value === "object" &&
      typeof (value as DaemonCommand).type === "string"
    ) {
      this.handler(value as DaemonCommand);
    } else {
      this.onLog("warn", "link: malformed command from daemon");
    }
  }

  #scheduleRetry(): void {
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = null;
      this.#dial();
    }, this.#backoffMs);
    this.#backoffMs = Math.min(this.#backoffMs * 1.5, 10_000);
  }
}
