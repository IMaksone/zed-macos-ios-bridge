/**
 * JSON-RPC 2.0 wire types as used by ACP (nd-JSON over stdio).
 * Subset needed to route messages without depending on `@agentclientprotocol/sdk`
 * (types-only dependency can be introduced later; keeping the bridge dependency-free).
 */

export type JsonRpcId = number | string;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

export interface JsonRpcErrorObj {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcSuccess {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: unknown;
}

export interface JsonRpcFailure {
  jsonrpc: "2.0";
  id: JsonRpcId;
  error: JsonRpcErrorObj;
}

export type JsonRpcResponse = JsonRpcSuccess | JsonRpcFailure;

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

/** Minimal structural descriptors of ACP method params the bridge cares about. */
export interface AcpPromptParams {
  sessionId: string;
  prompt: Array<{ type: string; [k: string]: unknown }>;
}

export interface AcpSessionNewParams {
  cwd?: string;
  mcpServers?: unknown;
}

/** ACP v1 `session/request_permission` result — the RAW outcome, no wrapper:
 *  `{outcome: {outcome: "selected", optionId}}` or `{outcome: {outcome: "cancelled"}}`.
 *  (The `{update: …}` envelope was pre-v1; v1 agents parse `result.outcome` directly.) */
export type AcpPermissionUpdate =
  | { outcome: { outcome: "selected"; optionId: string; updatedInput?: unknown } }
  | { outcome: { outcome: "cancelled" } };
