import type { JsonRpcId, JsonRpcMessage } from "./wire.js";

/**
 * Event schema v1: bridge -> daemon over the Unix socket (nd-JSON, one event per line).
 *
 * Design notes (stage 1 decision, plan §12.5):
 *  - Derived events (`session/*`, `permission/*`) carry the state machine the
 *    daemon needs for statuses and the permission race.
 *  - `wire/message` relays raw ACP messages for a curated set of methods
 *    (`initialize*`, `session/*`) so the daemon can build transcript caches
 *    without a second opinion on parsing.
 */

export type Direction = "z2a" | "a2z";

export type SessionStatus = "idle" | "busy" | "waiting_permission";

export interface SessionInfo {
  sessionId: string;
  cwd?: string;
  title?: string;
  status: SessionStatus;
  /** Last `mcpServers` value Zed sent in `session/new` (reused for remote-created threads). */
  mcpServers?: unknown;
  /** v2: child session ids seen in `session/update` `_meta["opencode/child-session"]`. */
  childSessions: string[];
  origin: "zed" | "remote";
  /**
   * Full `configOptions` (model/effort/mode/…) last seen for this session —
   * harvested from `session/new|load|set_config_option` responses and
   * `config_option_update` notifications (ACP v2).
   */
  configOptions?: unknown;
}

export interface BridgeHello {
  type: "bridge/hello";
  bridgeId: string;
  pid: number;
  cwd: string;
  childCommand: string[];
  childPid?: number;
  logFile?: string;
  startedAt: number;
  /** Full snapshot of known sessions at (re)connect time. */
  sessions: SessionInfo[];
}

export interface BridgeExit {
  type: "bridge/exit";
  bridgeId: string;
  code: number | null;
  signal: string | null;
}

export interface CapabilitiesAgent {
  type: "capabilities/agent";
  bridgeId: string;
  protocolVersion?: number;
  agentCapabilities?: unknown;
  authMethods?: unknown;
}

export interface CapabilitiesClient {
  type: "capabilities/client";
  bridgeId: string;
  protocolVersion?: number;
  clientCapabilities?: unknown;
}

export interface SessionAdded {
  type: "session/added";
  bridgeId: string;
  session: SessionInfo;
}

/** Full session config (select options + current values) — ACP v2 configOptions. */
export interface SessionConfigEvent {
  type: "session/config";
  bridgeId: string;
  sessionId: string;
  configOptions: unknown;
}

export interface SessionStatusEvent {
  type: "session/status";
  bridgeId: string;
  sessionId: string;
  status: SessionStatus;
  /** Present when status changed because a prompt request completed/failed. */
  turn?: { ok: boolean; error?: string; cancelled?: boolean };
}

export interface SessionUpdateEvent {
  type: "session/update";
  bridgeId: string;
  sessionId: string;
  update: unknown;
  /**
   * Subagent (task tool) marker: the update was produced by a child session.
   * Lives in `update._meta["opencode/child-session"]` (object
   * `{id, parentID, depth, title}` in opencode ≥2.1; a bare string id in
   * older builds). `params.sessionId` is still the PARENT session.
   */
  childSessionId?: string;
  childTitle?: string;
  childDepth?: number;
}

export interface PermissionRequested {
  type: "permission/requested";
  bridgeId: string;
  sessionId: string;
  requestId: JsonRpcId;
  options?: unknown;
  /**
   * ACP v1 `session/request_permission` params.toolCall (ToolCallUpdate):
   * what the agent wants to do — title, tool name/kind, rawInput. Dropped by
   * pre-v1 agents; the phone renders the banner details from it.
   */
  toolCall?: unknown;
}

export interface PermissionResponded {
  type: "permission/responded";
  bridgeId: string;
  sessionId: string;
  requestId: JsonRpcId;
  /** Who answered first (the race winner). */
  source: "zed" | "remote";
  update?: unknown;
}

/**
 * OpenCode asks the user questions via `elicitation/create` (form/url) rather
 * than `session/request_permission` (stage 0 finding). Same JSON-RPC contract:
 * exactly one response — the permission race broker is reused.
 */
export interface ElicitationRequested {
  type: "elicitation/requested";
  bridgeId: string;
  sessionId: string;
  requestId: JsonRpcId;
  /** "form" (requestedSchema) or "url". */
  mode?: string;
  message?: string;
  /** JSON Schema of the form payload (mode "form"). */
  requestedSchema?: unknown;
  /** Target link (mode "url"). */
  url?: string;
  toolCallId?: string;
}

export interface ElicitationResponded {
  type: "elicitation/responded";
  bridgeId: string;
  sessionId: string;
  requestId: JsonRpcId;
  /** Who answered first (the race winner). */
  source: "zed" | "remote";
}

export interface WireMessageEvent {
  type: "wire/message";
  bridgeId: string;
  dir: Direction;
  msg: JsonRpcMessage;
}

export interface BridgeLog {
  type: "bridge/log";
  bridgeId: string;
  level: "info" | "warn" | "error";
  message: string;
  data?: unknown;
}

export type BridgeEvent =
  | BridgeHello
  | BridgeExit
  | CapabilitiesAgent
  | CapabilitiesClient
  | SessionAdded
  | SessionConfigEvent
  | SessionStatusEvent
  | SessionUpdateEvent
  | PermissionRequested
  | PermissionResponded
  | ElicitationRequested
  | ElicitationResponded
  | WireMessageEvent
  | BridgeLog;

/**
 * Commands: daemon -> bridge (nd-JSON). Every command carries a correlation `id`
 * that the bridge echoes back in a `cmd/result` event.
 */
export type DaemonCommand =
  | {
      type: "cmd/prompt";
      id: string;
      sessionId: string;
      prompt: Array<{ type: string; [k: string]: unknown }>;
    }
  | { type: "cmd/cancel"; id: string; sessionId: string }
  | {
      type: "cmd/session/new";
      id: string;
      cwd?: string;
      mcpServers?: unknown;
      /** Initial config values (configId → value) chosen on the phone; win over Zed's latest. */
      config?: Record<string, unknown>;
    }
  | { type: "cmd/session/list"; id: string; cwd?: string }
  | { type: "cmd/permission/respond"; id: string; requestId: JsonRpcId; update: unknown }
  | { type: "cmd/elicitation/respond"; id: string; requestId: JsonRpcId; result: unknown }
  | {
      type: "cmd/set_config_option";
      id: string;
      sessionId: string;
      configId: string;
      value: unknown;
    }
  | { type: "cmd/ping"; id: string };

export type BridgeCommandResult =
  | { type: "cmd/result"; id: string; ok: true; result: unknown }
  | { type: "cmd/result"; id: string; ok: false; error: string };

/** Omit that distributes over unions (plain Omit collapses union members). */
export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** A DaemonCommand without the correlation id (daemon assigns it). */
export type DaemonCommandInput = DistributiveOmit<DaemonCommand, "id">;

export type BridgeToDaemon = BridgeEvent | BridgeCommandResult;

/** Methods relayed via `wire/message` (everything else is bridge-internal noise). */
export const RELAYED_METHODS = new Set<string>([
  "initialize",
  "initialized",
  "session/new",
  "session/load",
  "session/prompt",
  "session/cancel",
  "session/update",
  "session/request_permission",
  "session/set_config_option",
  "session/list",
  "session/resume",
  "session/fork",
  "session/delete",
  "session/close",
  "session/retry",
  "session/compact",
  "elicitation/create",
]);
