import type {
  JsonRpcId,
  JsonRpcMessage,
  JsonRpcNotification,
  JsonRpcRequest,
  JsonRpcResponse,
} from "@zor/shared";

/** A complete nd-JSON line: raw bytes (without `\n`) and its decoded text. */
export interface FramedLine {
  raw: Buffer;
  /** Decoded UTF-8 text; a single trailing `\r` (CRLF) is stripped from *text* only. */
  text: string;
}

/**
 * Byte-safe line splitter. Buffers chunks (which may split multi-byte UTF-8
 * sequences or lines) and yields complete lines. `raw` preserves original bytes.
 */
export class LineFramer {
  #buf: Buffer = Buffer.alloc(0);

  feed(chunk: Buffer): FramedLine[] {
    this.#buf = this.#buf.length === 0 ? chunk : Buffer.concat([this.#buf, chunk]);
    const lines: FramedLine[] = [];
    let idx = this.#buf.indexOf(0x0a);
    while (idx !== -1) {
      const raw = this.#buf.subarray(0, idx);
      lines.push({ raw, text: decodeLine(raw) });
      this.#buf = this.#buf.subarray(idx + 1);
      idx = this.#buf.indexOf(0x0a);
    }
    return lines;
  }

  /** Incomplete trailing bytes (no newline yet). */
  rest(): FramedLine | null {
    if (this.#buf.length === 0) return null;
    const raw = this.#buf;
    this.#buf = Buffer.alloc(0);
    return { raw, text: decodeLine(raw) };
  }
}

function decodeLine(raw: Buffer): string {
  let text = raw.toString("utf8");
  if (text.endsWith("\r")) text = text.slice(0, -1);
  return text;
}

export function parseMessage(text: string): JsonRpcMessage | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (value === null || typeof value !== "object") return null;
  const obj = value as Record<string, unknown>;
  if (obj["jsonrpc"] !== "2.0") return null;
  if (typeof obj["method"] === "string") {
    if (hasId(obj)) {
      return {
        jsonrpc: "2.0",
        id: obj["id"] as JsonRpcId,
        method: obj["method"],
        ...withParams(obj),
      } as JsonRpcRequest;
    }
    return { jsonrpc: "2.0", method: obj["method"], ...withParams(obj) } as JsonRpcNotification;
  }
  if (("result" in obj || "error" in obj) && hasId(obj)) {
    const msg = { jsonrpc: "2.0", id: obj["id"] as JsonRpcId } as Record<string, unknown>;
    if ("result" in obj) msg["result"] = obj["result"] === undefined ? null : obj["result"];
    if ("error" in obj && obj["error"] !== undefined) msg["error"] = obj["error"];
    return msg as unknown as JsonRpcResponse;
  }
  return null;
}

function hasId(obj: Record<string, unknown>): boolean {
  const id = obj["id"];
  return typeof id === "number" || typeof id === "string";
}

function withParams(obj: Record<string, unknown>): { params?: unknown } {
  return obj["params"] === undefined ? {} : { params: obj["params"] };
}

export function isRequest(m: JsonRpcMessage): m is JsonRpcRequest {
  const o = m as unknown as Record<string, unknown>;
  return o["method"] !== undefined && o["id"] !== undefined;
}

export function isNotification(m: JsonRpcMessage): m is JsonRpcNotification {
  const o = m as unknown as Record<string, unknown>;
  return o["method"] !== undefined && o["id"] === undefined;
}

export function isResponse(m: JsonRpcMessage): m is JsonRpcResponse {
  const o = m as unknown as Record<string, unknown>;
  return o["method"] === undefined && o["id"] !== undefined;
}

export function serializeMessage(msg: JsonRpcMessage): string {
  return JSON.stringify(msg) + "\n";
}

/**
 * Allocates ids for injected requests. String prefix guarantees no collision
 * with Zed's (typically numeric) ids.
 */
export class IdAllocator {
  #counter = 0;
  constructor(private readonly prefix = "zor") {}

  next(): string {
    this.#counter += 1;
    return `${this.prefix}:${this.#counter}`;
  }
}
