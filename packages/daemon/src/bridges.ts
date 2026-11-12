import { connect, createServer, type Server, type Socket } from "node:net";
import { existsSync, unlinkSync } from "node:fs";
import type {
  BridgeCommandResult,
  BridgeEvent,
  BridgeToDaemon,
  DaemonCommand,
  DaemonCommandInput,
  JsonRpcId,
} from "@zor/shared";
import { BridgeRegistry } from "./registry.js";
import { TranscriptCache } from "./transcript.js";

export interface OpenPermission {
  /** Raw agent request id (string or number — must be echoed back verbatim). */
  requestId: JsonRpcId;
  bridgeId: string;
  sessionId: string;
  options?: unknown;
  /** ACP v1 tool call details (title/name/kind/rawInput) for the phone banner. */
  toolCall?: unknown;
  createdAt: number;
}

/** Agent question (`elicitation/create`): a form or url the user must answer. */
export interface OpenElicitation {
  requestId: JsonRpcId;
  bridgeId: string;
  sessionId: string;
  mode?: string;
  message?: string;
  requestedSchema?: unknown;
  url?: string;
  toolCallId?: string;
  createdAt: number;
}

interface PendingCommand {
  resolve: (r: BridgeCommandResult) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Owns the unix-socket listener for bridge connections: feeds the registry
 * and transcript cache from the event stream, tracks open permission requests
 * and provides promise-based command RPC towards bridges.
 */
export class BridgeHub {
  readonly registry = new BridgeRegistry();
  readonly transcripts = new TranscriptCache();
  readonly openPermissions = new Map<string, OpenPermission>();
  readonly openElicitations = new Map<string, OpenElicitation>();

  #sockets = new Map<string, Socket>();
  #pending = new Map<string, PendingCommand>();
  #listeners: Array<(ev: BridgeToDaemon) => void> = [];
  #cmdCounter = 0;
  #server: Server | null = null;
  #serverPath = "";

  onEvent(cb: (ev: BridgeToDaemon) => void): () => void {
    this.#listeners.push(cb);
    return () => {
      const i = this.#listeners.indexOf(cb);
      if (i >= 0) this.#listeners.splice(i, 1);
    };
  }

  async listen(socketPath: string): Promise<void> {
    if (existsSync(socketPath)) {
      // A racing second daemon instance used to blindly unlink the winner's
      // socket file; the winner kept serving HTTP, but every bridge started
      // afterwards connected into a dead file (endless ECONNREFUSED retries,
      // sessions invisible). Probe first: live socket → refuse to start.
      if (await this.#socketAlive(socketPath)) {
        throw new Error(`another daemon is already listening at ${socketPath}`);
      }
      unlinkSync(socketPath);
    }
    const server = createServer((sock) => this.#onConnection(sock));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => resolve());
    });
    this.#server = server;
    this.#serverPath = socketPath;
  }

  async close(): Promise<void> {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("daemon shutting down"));
    }
    this.#pending.clear();
    for (const sock of this.#sockets.values()) sock.destroy();
    this.#sockets.clear();
    const server = this.#server;
    this.#server = null;
    if (server) {
      // Node's server.close() unlinks the socket file itself. Fine: a clean
      // exit leaves no stale file, and listen() above reclaims one left by a
      // crash. (If another instance binds the path in the tiny window while
      // this close is draining, its file may be unlinked — its bridges retry
      // and the next daemon start heals the path.)
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  /** True when something accepts connections at the socket path (short probe). */
  #socketAlive(socketPath: string): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false;
      const probe = connect(socketPath);
      const done = (alive: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        probe.destroy();
        resolve(alive);
      };
      const timer = setTimeout(() => done(false), 400);
      probe.once("connect", () => done(true));
      probe.once("error", () => done(false));
    });
  }

  #onConnection(sock: Socket): void {
    sock.setNoDelay(true);
    let buffer = "";
    sock.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let idx = buffer.indexOf("\n");
      while (idx !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line) this.#handleLine(sock, line);
        idx = buffer.indexOf("\n");
      }
    });
    sock.on("close", () => {
      for (const [id, s] of this.#sockets) {
        if (s === sock) {
          this.#sockets.delete(id);
          this.registry.disconnect(id);
          this.#emit({ type: "bridge/exit", bridgeId: id, code: null, signal: null });
        }
      }
    });
    sock.on("error", () => {});
  }

  #handleLine(sock: Socket, line: string): void {
    let ev: BridgeToDaemon;
    try {
      ev = JSON.parse(line) as BridgeToDaemon;
    } catch {
      return;
    }

    if (ev.type === "bridge/hello") {
      this.registry.hello(ev);
      this.#sockets.set(ev.bridgeId, sock);
      this.#emit(ev);
      return;
    }
    if (ev.type === "cmd/result") {
      const pending = this.#pending.get(ev.id);
      if (pending) {
        this.#pending.delete(ev.id);
        clearTimeout(pending.timer);
        pending.resolve(ev);
      }
      return;
    }
    if (ev.type === "session/update") {
      this.transcripts.apply(
        ev.bridgeId,
        ev.sessionId,
        ev.update,
        ev.childSessionId !== undefined ||
          ev.childTitle !== undefined ||
          ev.childDepth !== undefined
          ? {
              ...(ev.childSessionId !== undefined ? { sessionId: ev.childSessionId } : {}),
              ...(ev.childTitle !== undefined ? { title: ev.childTitle } : {}),
              ...(ev.childDepth !== undefined ? { depth: ev.childDepth } : {}),
            }
          : undefined,
      );
      this.#emit(ev);
      return;
    }
    if (ev.type === "permission/requested") {
      const perm: OpenPermission = {
        requestId: ev.requestId,
        bridgeId: ev.bridgeId,
        sessionId: ev.sessionId,
        options: ev.options,
        ...(ev.toolCall !== undefined ? { toolCall: ev.toolCall } : {}),
        createdAt: Date.now(),
      };
      this.openPermissions.set(String(ev.requestId), perm);
      this.#emit(ev);
      return;
    }
    if (ev.type === "permission/responded") {
      this.openPermissions.delete(String(ev.requestId));
      this.#emit(ev);
      return;
    }
    if (ev.type === "elicitation/requested") {
      const el: OpenElicitation = {
        requestId: ev.requestId,
        bridgeId: ev.bridgeId,
        sessionId: ev.sessionId,
        ...(ev.mode !== undefined ? { mode: ev.mode } : {}),
        ...(ev.message !== undefined ? { message: ev.message } : {}),
        ...(ev.requestedSchema !== undefined ? { requestedSchema: ev.requestedSchema } : {}),
        ...(ev.url !== undefined ? { url: ev.url } : {}),
        ...(ev.toolCallId !== undefined ? { toolCallId: ev.toolCallId } : {}),
        createdAt: Date.now(),
      };
      this.openElicitations.set(String(ev.requestId), el);
      this.#emit(ev);
      return;
    }
    if (ev.type === "elicitation/responded") {
      this.openElicitations.delete(String(ev.requestId));
      this.#emit(ev);
      return;
    }
    if (ev.type === "session/status") {
      this.registry.applyEvent(ev);
      if (ev.status === "idle") {
        for (const [key, perm] of this.openPermissions) {
          if (perm.sessionId === ev.sessionId) this.openPermissions.delete(key);
        }
        for (const [key, el] of this.openElicitations) {
          if (el.sessionId === ev.sessionId) this.openElicitations.delete(key);
        }
      }
      this.#emit(ev);
      return;
    }
    if (ev.type === "wire/message") {
      // session/load from Zed → the agent will replay the transcript: drop our
      // cached copy so replayed chunks don't duplicate (stage 0 finding).
      if (ev.dir === "z2a") {
        const msg = ev.msg as { method?: string; params?: { sessionId?: string } };
        if (msg?.method === "session/load" && typeof msg.params?.sessionId === "string") {
          this.transcripts.clear(msg.params.sessionId);
        }
      }
      return; // raw wire traffic is not broadcast to WS clients
    }
    if (ev.type === "bridge/exit") {
      this.registry.disconnect(ev.bridgeId);
      this.#sockets.delete(ev.bridgeId);
      this.#emit(ev);
      return;
    }
    // capabilities/*, bridge/log, session/added
    this.registry.applyEvent(ev as BridgeEvent);
    this.#emit(ev);
  }

  #emit(ev: BridgeToDaemon): void {
    for (const listener of this.#listeners) {
      try {
        listener(ev);
      } catch (err) {
        console.error("[hub] listener error:", String(err));
      }
    }
  }

  /** Fire-and-forget: write a command, don't track the result. */
  sendFire(bridgeId: string, cmd: DaemonCommandInput): boolean {
    const sock = this.#sockets.get(bridgeId);
    if (!sock || !sock.writable) return false;
    const full = { ...cmd, id: `d${++this.#cmdCounter}` } as DaemonCommand;
    sock.write(JSON.stringify(full) + "\n");
    return true;
  }

  /** Promise-based command RPC (resolves with the bridge's cmd/result). */
  sendCommand(bridgeId: string, cmd: DaemonCommandInput, timeoutMs = 30_000): Promise<unknown> {
    const sock = this.#sockets.get(bridgeId);
    if (!sock || !sock.writable) {
      return Promise.reject(new Error(`bridge ${bridgeId} is not connected`));
    }
    const id = `d${++this.#cmdCounter}`;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`timeout waiting for ${cmd.type}`));
      }, timeoutMs);
      this.#pending.set(id, {
        timer,
        resolve: (r) => (r.ok ? resolve(r.result) : reject(new Error(r.error))),
        reject,
      });
      sock.write(JSON.stringify({ ...cmd, id }) + "\n");
    });
  }

  /** Locate the bridge serving a session (live registry first). */
  findSessionBridge(sessionId: string): { bridgeId: string; status?: string } | undefined {
    for (const record of this.registry.list()) {
      const session = record.sessions.get(sessionId);
      if (session) return { bridgeId: record.bridgeId, status: session.status };
    }
    const transcript = this.transcripts.get(sessionId);
    if (transcript?.bridgeId) return { bridgeId: transcript.bridgeId };
    return undefined;
  }
}
