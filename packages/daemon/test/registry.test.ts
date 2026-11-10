import test from "node:test";
import assert from "node:assert/strict";
import type { BridgeEvent } from "@zor/shared";
import { BridgeRegistry } from "../src/registry.js";

function makeHello(bridgeId: string, cwd: string): Extract<BridgeEvent, { type: "bridge/hello" }> {
  return {
    type: "bridge/hello",
    bridgeId,
    pid: 1,
    cwd,
    childCommand: ["opencode", "acp"],
    startedAt: Date.now(),
    sessions: [],
  };
}

test("registry tracks bridges, sessions and statuses from the event stream", () => {
  const registry = new BridgeRegistry();
  registry.hello(makeHello("b1", "/work/a"));
  registry.hello(makeHello("b2", "/work/b"));

  registry.applyEvent({
    type: "session/added",
    bridgeId: "b1",
    session: { sessionId: "s1", status: "idle", childSessions: [], origin: "zed" },
  });
  registry.applyEvent({ type: "session/status", bridgeId: "b1", sessionId: "s1", status: "busy" });
  registry.applyEvent({
    type: "capabilities/agent",
    bridgeId: "b1",
    agentCapabilities: { loadSession: true },
  });

  assert.equal(registry.list().length, 2);
  const b1 = registry.get("b1")!;
  assert.equal(b1.sessions.get("s1")?.status, "busy");
  assert.deepEqual(b1.agentCapabilities, { loadSession: true });
  assert.equal(registry.byCwd("/work/b")?.bridgeId, "b2");
});

test("reconnect with the same bridgeId keeps sessions and refreshes the snapshot", () => {
  const registry = new BridgeRegistry();
  registry.hello(makeHello("b1", "/work/a"));
  registry.applyEvent({
    type: "session/added",
    bridgeId: "b1",
    session: { sessionId: "s1", status: "busy", childSessions: [], origin: "zed" },
  });

  const hello = makeHello("b1", "/work/a");
  hello.sessions = [{ sessionId: "s1", status: "idle", childSessions: [], origin: "zed" }];
  registry.hello(hello);
  assert.equal(registry.list().length, 1);
  assert.equal(registry.get("b1")?.sessions.get("s1")?.status, "idle");
});

test("registry: session/config sets config options, survives re-added sessions", () => {
  const registry = new BridgeRegistry();
  registry.hello(makeHello("b1", "/work/a"));

  // config event before session/added (e.g. set_config_option right after remote session/new)
  registry.applyEvent({
    type: "session/config",
    bridgeId: "b1",
    sessionId: "s1",
    configOptions: [{ id: "model", currentValue: "m1" }],
  });
  assert.deepEqual(registry.get("b1")?.sessions.get("s1")?.configOptions, [
    { id: "model", currentValue: "m1" },
  ]);

  // added without config keeps the earlier value; later config overwrites
  registry.applyEvent({
    type: "session/added",
    bridgeId: "b1",
    session: { sessionId: "s1", status: "idle", childSessions: [], origin: "remote" },
  });
  assert.ok(Array.isArray(registry.get("b1")?.sessions.get("s1")?.configOptions));

  registry.applyEvent({
    type: "session/config",
    bridgeId: "b1",
    sessionId: "s1",
    configOptions: [{ id: "model", currentValue: "m2" }],
  });
  const options = registry.get("b1")?.sessions.get("s1")?.configOptions as Array<
    Record<string, unknown>
  >;
  assert.equal(options[0]!["currentValue"], "m2");
  assert.equal(registry.get("b1")?.sessions.get("s1")?.origin, "remote");
});

test("bridge/exit removes the bridge", () => {
  const registry = new BridgeRegistry();
  registry.hello(makeHello("b1", "/work/a"));
  registry.applyEvent({ type: "bridge/exit", bridgeId: "b1", code: 0, signal: null });
  assert.equal(registry.list().length, 0);
});
