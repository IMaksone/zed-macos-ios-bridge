import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";

const ENV_KEYS = [
  "ZOR_STATE_DIR",
  "ZOR_SOCK",
  "ZOR_HTTP_HOST",
  "ZOR_HTTP_PORT",
  "ZOR_TOKEN",
  "ZOR_TLS_CERT",
  "ZOR_TLS_KEY",
  "ZOR_NO_AUTH",
];

function withTempState(fn: () => void): void {
  const dir = mkdtempSync(join(tmpdir(), "zor-cfg-"));
  process.env["ZOR_STATE_DIR"] = dir;
  try {
    fn();
  } finally {
    for (const key of ENV_KEYS) delete process.env[key];
  }
}

test("config: creates state dir with token and defaults", () => {
  withTempState(() => {
    const cfg = loadConfig();
    assert.ok(cfg.token.length >= 24);
    assert.equal(cfg.auth, true);
    assert.equal(cfg.httpHost, "127.0.0.1");
    assert.equal(cfg.httpPort, 8787);
    assert.equal(cfg.tlsCert, undefined);
  });
});

test("config: env overrides (port, tls, no-auth)", () => {
  withTempState(() => {
    process.env["ZOR_HTTP_PORT"] = "9999";
    process.env["ZOR_TLS_CERT"] = "/c/fullchain.pem";
    process.env["ZOR_TLS_KEY"] = "/c/privkey.pem";
    process.env["ZOR_NO_AUTH"] = "1";
    const cfg = loadConfig();
    assert.equal(cfg.httpPort, 9999);
    assert.equal(cfg.tlsCert, "/c/fullchain.pem");
    assert.equal(cfg.tlsKey, "/c/privkey.pem");
    assert.equal(cfg.auth, false);
  });
});

test("config: token persists across loads; overrides win over env", () => {
  withTempState(() => {
    const first = loadConfig();
    const second = loadConfig();
    assert.equal(first.token, second.token);
    const pinned = loadConfig({ token: "explicit-token" });
    assert.equal(pinned.token, "explicit-token");
  });
});

test("config: malformed config.json falls back to fresh defaults", () => {
  withTempState(() => {
    writeFileSync(join(process.env["ZOR_STATE_DIR"]!, "config.json"), "{ not json");
    const cfg = loadConfig();
    assert.ok(cfg.token.length >= 24);
  });
});
