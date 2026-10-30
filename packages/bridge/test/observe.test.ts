import test from "node:test";
import assert from "node:assert/strict";
import type { BridgeEvent, SessionStatusEvent } from "@zor/shared";
import { Observer } from "../src/observe.js";
import { parseMessage } from "../src/rpc.js";

function harness() {
  const events: BridgeEvent[] = [];
  const observer = new Observer("b1", (ev) => events.push(ev));
  const client = (line: string) => observer.onClientMessage(parseMessage(line)!);
  const agent = (line: string) => observer.onAgentMessage(parseMessage(line)!);
  const statuses = () =>
    events
      .filter((e): e is SessionStatusEvent => e.type === "session/status")
      .map((e) => `${e.sessionId}:${e.status}`);
  return { events, observer, client, agent, statuses };
}

test("observer tracks initialize handshake and session lifecycle", () => {
  const h = harness();

  h.client(
    '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{"fs":{"readTextFile":true}}}}',
  );
  h.agent(
    '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true},"authMethods":[]}}',
  );
  assert.ok(h.events.some((e) => e.type === "capabilities/client"));
  assert.ok(h.events.some((e) => e.type === "capabilities/agent"));

  h.client('{"jsonrpc":"2.0","method":"initialized"}');
  h.client(
    '{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/work","mcpServers":{"x":{}}}}',
  );
  h.agent('{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s1"}}');

  const added = h.events.find((e) => e.type === "session/added");
  assert.ok(added && added.type === "session/added");
  assert.equal(added.session.sessionId, "s1");
  assert.equal(added.session.cwd, "/work");
  assert.equal(added.session.origin, "zed");
  assert.deepEqual(added.session.mcpServers, { x: {} });

  // prompt → busy
  h.client(
    '{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"s1","prompt":[{"type":"text","text":"hi"}]}}',
  );
  assert.equal(h.statuses().at(-1), "s1:busy");

  // streaming update with title + child session meta
  h.agent(
    '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionTitle":"My thread"},"_meta":{"opencode/child-session":"child-9"}}}',
  );
  assert.equal(h.observer.sessions.get("s1")?.title, "My thread");
  assert.deepEqual(h.observer.sessions.get("s1")?.childSessions, ["child-9"]);

  // permission request → waiting_permission
  h.agent(
    '{"jsonrpc":"2.0","id":"p1","method":"session/request_permission","params":{"sessionId":"s1","options":[{"id":"once"}]}}',
  );
  assert.ok(h.events.some((e) => e.type === "permission/requested"));
  assert.equal(h.statuses().at(-1), "s1:waiting_permission");

  // Zed approves → agent resumes → busy
  h.client(
    '{"jsonrpc":"2.0","id":"p1","result":{"update":{"outcome":{"outcome":"selected","optionId":"once"}}}}',
  );
  assert.equal(h.statuses().at(-1), "s1:busy");

  // turn ends → idle with turn info
  h.agent('{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}');
  assert.equal(h.statuses().at(-1), "s1:idle");
  const last = h.events.at(-1);
  assert.ok(last && last.type === "session/status" && last.turn?.ok === true);
});

test("observer reports failed and cancelled turns", () => {
  const h = harness();
  h.client('{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/w"}}');
  h.agent('{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s2"}}');
  h.client(
    '{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"s2","prompt":[]}}',
  );
  h.agent('{"jsonrpc":"2.0","id":3,"error":{"code":-32800,"message":"Request cancelled"}}');

  const last = h.events.at(-1);
  assert.ok(last && last.type === "session/status");
  assert.equal(last.status, "idle");
  assert.equal(last.turn?.ok, false);
  assert.equal(last.turn?.cancelled, true);
});

test("observer tracks remote sessions and remote turn lifecycle", () => {
  const h = harness();
  h.observer.addRemoteSession({ sessionId: "r1", cwd: "/work" }, "/fallback", { mcp: 1 });
  const added = h.events.find((e) => e.type === "session/added");
  assert.ok(added && added.type === "session/added" && added.session.origin === "remote");

  h.observer.beginRemoteTurn("r1");
  assert.equal(h.statuses().at(-1), "r1:busy");

  h.observer.endTurnRemote(
    "r1",
    parseMessage('{"jsonrpc":"2.0","id":"zor:1","result":{"stopReason":"end_turn"}}') as never,
  );
  assert.equal(h.statuses().at(-1), "r1:idle");
});

test("observer relays wire messages only for known ACP methods", () => {
  const h = harness();
  h.client('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}');
  h.client('{"jsonrpc":"2.0","id":2,"method":"custom/unknown","params":{}}');
  const wire = h.events.filter((e) => e.type === "wire/message");
  assert.equal(wire.length, 1);
  assert.equal((wire[0] as { dir: string }).dir, "z2a");
});
