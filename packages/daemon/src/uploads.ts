/**
 * Phone → Mac file uploads for ACP `resource_link` attachments.
 *
 * The phone cannot reference its own files in a prompt (the agent runs on the
 * Mac), so non-image attachments are uploaded here first and then referenced
 * as `{type:"resource_link", uri:"file://…"}` — the opencode agent reads them
 * itself (promptCapabilities.embeddedContext).
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stateDir } from "@zor/shared";

export interface StoredUpload {
  name: string;
  path: string;
  uri: string;
  size: number;
}

export function uploadsDir(): string {
  return join(stateDir(), "uploads");
}

/** Keep filenames filesystem-safe; collapse everything exotic to a dash. */
function safeName(name: string): string {
  const cleaned = name
    .replace(/[/\\]/g, "-")
    .replace(/[^\p{L}\p{N}._@ +-]/gu, "")
    .replace(/^\.+/, "")
    .trim();
  return cleaned.length > 0 ? cleaned.slice(0, 180) : "file";
}

export class UploadStore {
  readonly maxBytes: number;
  readonly maxAgeMs = 7 * 24 * 60 * 60_000;

  constructor(maxBytes = 25 * 1024 * 1024) {
    this.maxBytes = maxBytes;
  }

  save(name: string, data: Buffer): StoredUpload {
    if (data.length === 0) throw new Error("empty upload");
    if (data.length > this.maxBytes) {
      throw new Error(`upload too large (${data.length} > ${this.maxBytes} bytes)`);
    }
    const dir = uploadsDir();
    mkdirSync(dir, { recursive: true });
    const stored = `${randomUUID()}-${safeName(name)}`;
    const path = join(dir, stored);
    writeFileSync(path, data);
    return { name: safeName(name), path, uri: `file://${path}`, size: data.length };
  }

  /** Drop uploads older than `maxAgeMs` (cheap, called on daemon start). */
  cleanup(): void {
    const dir = uploadsDir();
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    const now = Date.now();
    for (const entry of entries) {
      const path = join(dir, entry);
      try {
        if (now - statSync(path).mtimeMs > this.maxAgeMs) rmSync(path, { force: true });
      } catch {
        // raced with a delete — ignore
      }
    }
  }
}
