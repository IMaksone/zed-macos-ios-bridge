import { randomUUID } from "node:crypto";
import type { BridgeEvent, DaemonCommand } from "@zor/shared";
import { asRecord, resultOf, str } from "./json.js";
import { Injector, RpcFailure } from "./inject.js";
import { Link } from "./link.js";
import type { TrafficLog } from "./log.js";
import { Observer } from "./observe.js";
import { PermissionBroker } from "./permbroker.js";
import { ProxyPipe, type LineDisposition } from "./pipe.js";
import { isRequest, isResponse, parseMessage, type FramedLine } from "./rpc.js";

/** Turns can run for many minutes (agent work), short calls should be quick. */
const PROMPT_TIMEOUT_MS = 30 * 60_000;
const SHORT_TIMEOUT_MS = 30_000;

const SIGNAL_NUMBERS: Record<string, number> = { SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 };

export interface AcpProxyOptions {
  command: string[];
  log: TrafficLog;
  /** Unix socket of the daemon; `undefined` → standalone mode (log only). */
  socketPath?: string;
  bridgeId?: string;
}

/**
 * The transparent ACP proxy (plan §1): pipes Zed ⇄ opencode acp verbatim,
 * observes traffic, relays events to the daemon and executes daemon commands
 * by injecting requests with a private id namespace.
 */
export class AcpProxy {
  readonly bridgeId: string;
  readonly log: TrafficLog;
  readonly observer: Observer;
  readonly injector: Injector;
  readonly broker: PermissionBroker;
  readonly pipe: ProxyPipe;
  readonly link: Link | null;

  readonly #startedAt = Date.now();
  #exited = false;

  constructor(private readonly opts: AcpProxyOptions) {
    this.bridgeId = opts.bridgeId ?? randomUUID();
    this.log = opts.log;

    this.observer = new Observer(this.bridgeId, (ev) => this.#dispatch(ev));
    this.injector = new Injector(
      (line) => this.pipe.writeToAgent(line),
      (meta, msg) => {
        if (meta.kind === "prompt" && meta.sessionId)
          this.observer.endTurnRemote(meta.sessionId, msg);
      },
    );
    this.broker = new PermissionBroker({
      sendResponseToAgent: (requestId, result) => this.injector.respondToAgent(requestId, result),
      onResponded: (requestId, sessionId, source, update, kind) => {
        if (kind === "elicitation") {
          this.#dispatch({
            type: "elicitation/responded",
            bridgeId: this.bridgeId,
            sessionId,
            requestId,
            source,
          });
          return;
        }
        this.#dispatch({
          type: "permission/responded",
          bridgeId: this.bridgeId,
          sessionId,
          requestId,
          source,
          update,
        });
      },
      onLog: (level, message, data) =>
        this.#dispatch({
          type: "bridge/log",
          bridgeId: this.bridgeId,
          level,
          message,
          ...(data !== undefined ? { data } : {}),
        }),
    });

    this.pipe = new ProxyPipe({
      command: opts.command,
      log: opts.log,
      router: {
        onClientLine: (line) => this.#onClientLine(line),
        onAgentLine: (line) => this.#onAgentLine(line),
      },
      onExit: (code, signal) => this.#onChildExit(code, signal),
    });

    if (opts.socketPath) {
      this.link = new Link(
        opts.socketPath,
        (cmd) => void this.#handleCommand(cmd),
        (connected) => {
          this.log.meta({ event: "link", connected });
          if (connected) this.#sendHello();
        },
        (level, message) => this.log.meta({ event: "link-log", level, message }),
      );
    } else {
      this.link = null;
    }
  }

  start(): void {
    this.link?.start();
  }

  // ---- routing ----

  #onClientLine(line: FramedLine): LineDisposition {
    const msg = parseMessage(line.text);
    if (!msg) return line;
    if (isResponse(msg)) {
      const decision = this.broker.clientResponse(msg);
      if (decision === "drop") return null; // Zed was second in the permission race
    }
    this.observer.onClientMessage(msg);
    return line;
  }

  #onAgentLine(line: FramedLine): LineDisposition {
    const msg = parseMessage(line.text);
    if (!msg) return line;
    if (this.injector.routeAgentResponse(msg)) return null; // response to an injected id: never reach Zed
    if (isRequest(msg)) {
      const sessionId = str(asRecord(msg.params)?.["sessionId"]);
      if (msg.method === "session/request_permission" && sessionId) {
        this.broker.agentRequest(msg.id, sessionId, "permission");
      }
      if (msg.method === "elicitation/create" && sessionId) {
        this.broker.agentRequest(msg.id, sessionId, "elicitation");
      }
    }
    this.observer.onAgentMessage(msg);
    return line;
  }

  // ---- daemon link ----

  #sendHello(): void {
    this.link?.send({
      type: "bridge/hello",
      bridgeId: this.bridgeId,
      pid: process.pid,
      cwd: process.cwd(),
      childCommand: this.opts.command,
      ...(this.pipe.child.pid !== undefined ? { childPid: this.pipe.child.pid } : {}),
      logFile: this.log.file,
      startedAt: this.#startedAt,
      sessions: this.observer.snapshot(),
    });
  }

  #dispatch(ev: BridgeEvent): void {
    this.log.meta({ event: "derived", ...ev });
    this.link?.send(ev);
  }

  #result(id: string, ok: boolean, payload: unknown): void {
    this.link?.send(
      ok
        ? { type: "cmd/result", id, ok: true, result: payload }
        : { type: "cmd/result", id, ok: false, error: String(payload) },
    );
  }

  async #handleCommand(cmd: DaemonCommand): Promise<void> {
    try {
      switch (cmd.type) {
        case "cmd/ping": {
          this.#result(cmd.id, true, {
            pong: true,
            bridgeId: this.bridgeId,
            sessions: this.observer.snapshot(),
          });
          return;
        }
        case "cmd/prompt": {
          this.observer.beginRemoteTurn(cmd.sessionId);
          const r = await this.injector.request(
            "session/prompt",
            { sessionId: cmd.sessionId, prompt: cmd.prompt },
            {
              timeoutMs: PROMPT_TIMEOUT_MS,
              meta: { method: "session/prompt", kind: "prompt", sessionId: cmd.sessionId },
            },
          );
          this.#result(cmd.id, true, resultOf(r));
          return;
        }
        case "cmd/cancel": {
          // `session/cancel` is a notification in ACP: fire-and-forget.
          this.injector.notification("session/cancel", { sessionId: cmd.sessionId });
          this.#result(cmd.id, true, { cancelled: true });
          return;
        }
        case "cmd/session/new": {
          // Plan §6.3: cwd = bridge instance dir; mcpServers = last seen from Zed.
          // NOTE (stage 0, real agent): `mcpServers` is a REQUIRED param — default to {}.
          const mcpServers = cmd.mcpServers ?? this.#lastMcpServers() ?? {};
          const params: Record<string, unknown> = { cwd: cmd.cwd ?? process.cwd(), mcpServers };
          const r = await this.injector.request("session/new", params, {
            timeoutMs: SHORT_TIMEOUT_MS,
            meta: { method: "session/new", kind: "new-session" },
          });
          const newResult = asRecord(resultOf(r));
          const sessionId = str(newResult?.["sessionId"]);
          // capture Zed's latest config BEFORE registering the session — the
          // session/new response carries the agent's defaults and must not
          // clobber them (phone values win, Zed's latest fill the rest).
          const configs = { ...this.observer.latestConfigValues(), ...(cmd.config ?? {}) };
          // register the remote session first (session/added + initial config
          // from the session/new response), then apply config options below —
          // each set_config_option response refreshes the config state.
          this.observer.addRemoteSession(newResult, cmd.cwd ?? process.cwd(), mcpServers);
          if (sessionId && Object.keys(configs).length > 0) {
            for (const [configId, value] of Object.entries(configs)) {
              try {
                const set = await this.injector.request(
                  "session/set_config_option",
                  { sessionId, configId, value },
                  { timeoutMs: SHORT_TIMEOUT_MS },
                );
                this.observer.noteRemoteConfig(sessionId, resultOf(set));
              } catch (err) {
                this.#dispatch({
                  type: "bridge/log",
                  bridgeId: this.bridgeId,
                  level: "warn",
                  message: `set_config_option ${configId} failed on remote session: ${String(err)}`,
                });
              }
            }
          }
          this.#result(cmd.id, true, newResult);
          return;
        }
        case "cmd/set_config_option": {
          const r = await this.injector.request(
            "session/set_config_option",
            { sessionId: cmd.sessionId, configId: cmd.configId, value: cmd.value },
            { timeoutMs: SHORT_TIMEOUT_MS },
          );
          // v2 agents return the full configOptions in the response — keep the
          // daemon cache fresh for the phone pickers.
          this.observer.noteRemoteConfig(cmd.sessionId, resultOf(r));
          this.#result(cmd.id, true, resultOf(r));
          return;
        }
        case "cmd/session/list": {
          const params: Record<string, unknown> = {};
          if (cmd.cwd) params["cwd"] = cmd.cwd;
          const r = await this.injector.request("session/list", params, {
            timeoutMs: SHORT_TIMEOUT_MS,
            meta: { method: "session/list", kind: "list" },
          });
          this.#result(cmd.id, true, resultOf(r));
          return;
        }
        case "cmd/permission/respond": {
          const res = this.broker.remoteRespond(cmd.requestId, cmd.update);
          if (res.ok) this.observer.markPermissionAnswered(cmd.requestId);
          this.#result(cmd.id, res.ok, res.ok ? { answered: true } : res.error);
          return;
        }
        case "cmd/elicitation/respond": {
          const res = this.broker.remoteRespond(cmd.requestId, cmd.result);
          if (res.ok) this.observer.markElicitationAnswered(cmd.requestId);
          this.#result(cmd.id, res.ok, res.ok ? { answered: true } : res.error);
          return;
        }
      }
    } catch (err) {
      const message = err instanceof RpcFailure ? err.error.message : String(err);
      this.#dispatch({
        type: "bridge/log",
        bridgeId: this.bridgeId,
        level: "error",
        message: `command ${cmd.type} failed: ${message}`,
      });
      this.#result(cmd.id, false, message);
    }
  }

  #lastMcpServers(): unknown {
    for (const session of this.observer.sessions.values()) {
      if (session.mcpServers !== undefined) return session.mcpServers;
    }
    return undefined;
  }

  // ---- lifecycle ----

  #onChildExit(code: number, signal: string | null): void {
    if (this.#exited) return;
    this.#exited = true;
    this.link?.send({ type: "bridge/exit", bridgeId: this.bridgeId, code, signal });
    this.link?.stop();
    this.log.meta({ event: "proxy-exit", code, signal });
    const exitCode = signal ? 128 + (SIGNAL_NUMBERS[signal] ?? 0) : code;
    setTimeout(() => process.exit(exitCode), 150);
  }
}
