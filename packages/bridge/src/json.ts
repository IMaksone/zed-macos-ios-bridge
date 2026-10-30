import type { JsonRpcResponse } from "@zor/shared";

export function asRecord(v: unknown): Record<string, unknown> | null {
  if (v !== null && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  return null;
}

export function resultOf(msg: JsonRpcResponse): unknown {
  return "result" in msg ? msg.result : undefined;
}

export function errorOf(
  msg: JsonRpcResponse,
): { code: number; message: string; data?: unknown } | undefined {
  return "error" in msg ? msg.error : undefined;
}

export function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

export function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}
