/**
 * Read-only access to Zed's settings.json for `favorite_config_option_values`
 * (the ⭐ favorites of the agent-panel model picker).
 *
 * Zed stores them per agent server:
 *
 *   "agent_servers": {
 *     "OpenCode": {
 *       "favorite_config_option_values": { "model": ["zai-coding-plan/glm-5.3", …] }
 *     }
 *   }
 *
 * Favorites are merged across all agent servers — non-matching value ids are
 * harmless (the phone filters the opencode `model` config option by them).
 * The file is JSON5 (comments, trailing commas) — parsed leniently.
 */
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type ConfigFavorites = Record<string, string[]>;

export function zedSettingsPath(): string {
  const override = process.env["ZOR_ZED_SETTINGS"];
  if (override && override.trim()) return override;
  return join(homedir(), ".config", "zed", "settings.json");
}

/** Strip JSON5 noise (// and /* comments, trailing commas) outside string literals. */
export function stripJson5(input: string): string {
  let out = "";
  let i = 0;
  let inString = false;
  while (i < input.length) {
    const c = input[i]!;
    const next = input[i + 1];
    if (inString) {
      out += c;
      if (c === "\\") {
        if (next !== undefined) {
          out += next;
          i += 2;
          continue;
        }
      } else if (c === '"') {
        inString = false;
      }
      i++;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      i++;
      continue;
    }
    if (c === "/" && next === "/") {
      while (i < input.length && input[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && next === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    out += c;
    i++;
  }
  // trailing commas before } or ]
  return out.replace(/,(\s*[}\]])/g, "$1");
}

/** Extract `agent_servers.*.favorite_config_option_values` from parsed settings. */
export function mapFavorites(settings: unknown): ConfigFavorites {
  const favorites: ConfigFavorites = {};
  for (const [configId, values] of Object.entries(
    mapAgentServerFields(settings, "favorite_config_option_values"),
  )) {
    favorites[configId] = [...new Set(values.filter((v): v is string => typeof v === "string"))];
  }
  return favorites;
}

/** Extract `agent_servers.*.default_config_options` (scalar values only). */
export function mapDefaults(settings: unknown): Record<string, string> {
  const defaults: Record<string, string> = {};
  for (const [configId, values] of Object.entries(
    mapAgentServerFields(settings, "default_config_options"),
  )) {
    const first = values.find(
      (v) => typeof v === "string" || typeof v === "number" || typeof v === "boolean",
    );
    if (first !== undefined) defaults[configId] = String(first);
  }
  return defaults;
}

/** Collect one object-field across all agent servers: configId → raw values seen.
 *  Servers whose id mentions "opencode" win (this bridge controls opencode;
 *  other agent servers may use different value namespaces). */
function mapAgentServerFields(
  settings: unknown,
  field: "favorite_config_option_values" | "default_config_options",
): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  const root = settings as Record<string, unknown> | null;
  const servers = root?.["agent_servers"];
  if (servers === null || typeof servers !== "object" || Array.isArray(servers)) return out;
  const entries = Object.entries(servers as Record<string, unknown>).sort(([a], [b]) => {
    const rank = (id: string) => (/opencode/i.test(id) ? 0 : 1);
    return rank(a) - rank(b);
  });
  for (const [serverId, server] of entries) {
    void serverId;
    if (server === null || typeof server !== "object" || Array.isArray(server)) continue;
    const section = (server as Record<string, unknown>)[field];
    if (section === null || typeof section !== "object" || Array.isArray(section)) continue;
    for (const [configId, value] of Object.entries(section as Record<string, unknown>)) {
      if (Array.isArray(value)) {
        out[configId] = [...(out[configId] ?? []), ...value];
      } else {
        out[configId] = [...(out[configId] ?? []), value];
      }
    }
  }
  return out;
}

/** Cached reader: re-reads on mtime change (Zed edits the file live). */
export class ZedSettings {
  #cache: {
    at: number;
    mtimeMs: number;
    favorites: ConfigFavorites;
    defaults: Record<string, string>;
  } | null = null;
  readonly ttlMs = 5_000;

  #read(): { favorites: ConfigFavorites; defaults: Record<string, string> } {
    try {
      const parsed = JSON.parse(stripJson5(readFileSync(zedSettingsPath(), "utf8")));
      return { favorites: mapFavorites(parsed), defaults: mapDefaults(parsed) };
    } catch {
      return { favorites: {}, defaults: {} }; // missing/corrupt settings → nothing
    }
  }

  favorites(): ConfigFavorites {
    return this.#snapshot().favorites;
  }

  defaults(): Record<string, string> {
    return this.#snapshot().defaults;
  }

  #snapshot(): { favorites: ConfigFavorites; defaults: Record<string, string> } {
    const now = Date.now();
    if (this.#cache && now - this.#cache.at < this.ttlMs) return this.#cache;
    try {
      const mtimeMs = statSync(zedSettingsPath()).mtimeMs;
      if (this.#cache && this.#cache.mtimeMs === mtimeMs) {
        this.#cache = { ...this.#cache, at: now };
        return this.#cache;
      }
      const fresh = this.#read();
      this.#cache = { at: now, mtimeMs, ...fresh };
    } catch {
      this.#cache = { at: now, mtimeMs: 0, favorites: {}, defaults: {} };
    }
    return this.#cache;
  }
}
