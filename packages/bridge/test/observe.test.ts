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
  let childUpdate = h.events.find((e) => e.type === "session/update");
  assert.ok(childUpdate && childUpdate.type === "session/update");
  assert.equal(childUpdate.childSessionId, "child-9");

  // permission request (ACP v1: toolCall + optionId/kind) → waiting_permission
  h.agent(
    '{"jsonrpc":"2.0","id":"p1","method":"session/request_permission","params":{"sessionId":"s1","toolCall":{"toolCallId":"tc1","title":"Run bash echo hi","name":"bash","kind":"execute","rawInput":{"command":"echo hi"}},"options":[{"optionId":"allow_once","name":"Allow once","kind":"allow_once"},{"optionId":"reject","name":"Reject","kind":"reject_once"}]}}',
  );
  const permEv = h.events.find((e) => e.type === "permission/requested");
  assert.ok(permEv && permEv.type === "permission/requested");
  assert.deepEqual(permEv.toolCall, {
    toolCallId: "tc1",
    title: "Run bash echo hi",
    name: "bash",
    kind: "execute",
    rawInput: { command: "echo hi" },
  });
  assert.deepEqual(permEv.options, [
    { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
    { optionId: "reject", name: "Reject", kind: "reject_once" },
  ]);
  assert.equal(h.statuses().at(-1), "s1:waiting_permission");

  // Zed approves (ACP v1 raw outcome) → agent resumes → busy
  h.client(
    '{"jsonrpc":"2.0","id":"p1","result":{"outcome":{"outcome":"selected","optionId":"once"}}}',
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

test("observer: session/load emits session/added (regression: pre-created session must not swallow the event)", () => {
  const h = harness();
  h.client('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}');
  h.agent('{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}');
  h.client(
    '{"jsonrpc":"2.0","id":2,"method":"session/load","params":{"sessionId":"s-load","cwd":"/w"}}',
  );
  h.agent('{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s-load"}}');
  const added = h.events.filter((e) => e.type === "session/added");
  assert.equal(added.length, 1);
  assert.equal((added[0] as { session: { sessionId: string } }).session.sessionId, "s-load");
  // replay updates before the load response also register the session silently,
  // and the response must still emit exactly one added event
  h.client('{"jsonrpc":"2.0","id":3,"method":"session/load","params":{"sessionId":"s-replay"}}');
  h.agent(
    '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s-replay","update":{"sessionUpdate":"agent_message_chunk","messageId":"m1","content":{"type":"text","text":"x"}}}}',
  );
  h.agent('{"jsonrpc":"2.0","id":3,"result":{"sessionId":"s-replay"}}');
  assert.equal(
    h.events.filter(
      (e) =>
        e.type === "session/added" &&
        (e as { session: { sessionId: string } }).session.sessionId === "s-replay",
    ).length,
    1,
  );
});

test("observer tracks Zed config options for remote threads", () => {
  const h = harness();
  h.client('{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/w"}}');
  h.agent('{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s9"}}');
  h.client(
    '{"jsonrpc":"2.0","id":3,"method":"session/set_config_option","params":{"sessionId":"s9","configId":"model","value":"m1"}}',
  );
  h.client(
    '{"jsonrpc":"2.0","id":4,"method":"session/set_config_option","params":{"sessionId":"s9","configId":"effort","value":"max"}}',
  );
  h.client(
    '{"jsonrpc":"2.0","id":5,"method":"session/set_config_option","params":{"sessionId":"s9","configId":"model","value":"m2"}}',
  );
  assert.deepEqual(h.observer.latestConfigValues(), { model: "m2", effort: "max" });
});

test("observer harvests currentValue from session/load response (Zed does not re-send configs after load)", () => {
  const h = harness();
  h.client(
    '{"jsonrpc":"2.0","id":2,"method":"session/load","params":{"sessionId":"s8","cwd":"/w"}}',
  );
  h.agent(
    '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s8","configOptions":[{"id":"model","type":"select","currentValue":"zai/glm"},{"id":"effort","type":"select","currentValue":"max"}]}}',
  );
  assert.deepEqual(h.observer.latestConfigValues(), { model: "zai/glm", effort: "max" });
});

test("observer emits session/config with full options from session/new", () => {
  const h = harness();
  h.client('{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/w"}}');
  h.agent(
    '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s9","configOptions":[{"id":"model","type":"select","currentValue":"m1","options":[{"value":"m1","name":"M1"},{"value":"m2","name":"M2"}]}]}}',
  );
  const config = h.events.find((e) => e.type === "session/config");
  assert.ok(config && config.type === "session/config");
  assert.equal(config.sessionId, "s9");
  assert.ok(Array.isArray(config.configOptions));
  const first = (config.configOptions as Array<Record<string, unknown>>)[0]!;
  assert.equal(first["id"], "model");
  assert.deepEqual(first["options"], [
    { value: "m1", name: "M1" },
    { value: "m2", name: "M2" },
  ]);
  // snapshot carries it too (bridge reconnect)
  assert.ok(Array.isArray(h.observer.sessions.get("s9")?.configOptions));
});

test("observer: set_config_option response refreshes session config", () => {
  const h = harness();
  h.client('{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/w"}}');
  h.agent('{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s9"}}');
  h.client(
    '{"jsonrpc":"2.0","id":3,"method":"session/set_config_option","params":{"sessionId":"s9","configId":"model","value":"m2"}}',
  );
  h.agent(
    '{"jsonrpc":"2.0","id":3,"result":{"configOptions":[{"id":"model","currentValue":"m2"}]}}',
  );
  const config = h.events.find((e) => e.type === "session/config");
  assert.ok(config && config.type === "session/config");
  assert.equal(config.sessionId, "s9");
  assert.equal((config.configOptions as Array<Record<string, unknown>>)[0]!["currentValue"], "m2");
  assert.equal(h.observer.latestConfigValues()["model"], "m2");
});

test("observer: config_option_update notification → session/config (no transcript update)", () => {
  const h = harness();
  h.agent(
    '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s9","update":{"sessionUpdate":"config_option_update","configOptions":[{"id":"effort","currentValue":"low"}]}}}',
  );
  const config = h.events.filter((e) => e.type === "session/config");
  const update = h.events.filter((e) => e.type === "session/update");
  assert.equal(config.length, 1);
  assert.equal(update.length, 0);
  assert.equal(h.observer.latestConfigValues()["effort"], "low");
});

test("observer: elicitation lifecycle (requested → waiting, answered → busy)", () => {
  const h = harness();
  h.client('{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/w"}}');
  h.agent('{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s1"}}');

  h.client(
    '{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"s1","prompt":[]}}',
  );
  h.agent(
    '{"jsonrpc":"2.0","id":"el-1","method":"elicitation/create","params":{"sessionId":"s1","mode":"form","message":"Questions","requestedSchema":{"type":"object","properties":{"q0":{"type":"string"}}}}}',
  );
  const requested = h.events.find((e) => e.type === "elicitation/requested");
  assert.ok(requested && requested.type === "elicitation/requested");
  assert.equal(requested.sessionId, "s1");
  assert.equal(requested.mode, "form");
  assert.ok(requested.requestedSchema);
  assert.equal(h.statuses().at(-1), "s1:waiting_permission");

  // Zed answers → agent resumes
  h.client('{"jsonrpc":"2.0","id":"el-1","result":{"action":"accept","content":{"q0":"x"}}}');
  assert.equal(h.statuses().at(-1), "s1:busy");

  // phone-wins path
  h.agent(
    '{"jsonrpc":"2.0","id":"el-2","method":"elicitation/create","params":{"sessionId":"s1","mode":"url","url":"https://x"}}',
  );
  assert.equal(h.statuses().at(-1), "s1:waiting_permission");
  h.observer.markElicitationAnswered("el-2");
  assert.equal(h.statuses().at(-1), "s1:busy");
});

test("observer: child-session meta in update._meta (real opencode ≥2.1 shape)", () => {
  const h = harness();
  // Verified against live proxy logs: _meta lives INSIDE the update and its
  // value is an object {id, parentID, depth, title}; params.sessionId is the
  // PARENT session.
  h.agent(
    '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ses_parent","update":{"sessionUpdate":"agent_thought_chunk","messageId":"msg_x:reasoning:0","content":{"type":"text","text":"думаю"},"_meta":{"opencode/child-session":{"id":"ses_child","parentID":"ses_parent","depth":1,"title":"Коммит T2: документация"}}}}}',
  );
  const ev = h.events.find((e) => e.type === "session/update");
  assert.ok(ev && ev.type === "session/update");
  assert.equal(ev.sessionId, "ses_parent");
  assert.equal(ev.childSessionId, "ses_child");
  assert.equal(ev.childTitle, "Коммит T2: документация");
  assert.equal(ev.childDepth, 1);
  assert.deepEqual(h.observer.sessions.get("ses_parent")?.childSessions, ["ses_child"]);
});

test("observer relays wire messages only for known ACP methods", () => {
  const h = harness();
  h.client('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}');
  h.client('{"jsonrpc":"2.0","id":2,"method":"custom/unknown","params":{}}');
  const wire = h.events.filter((e) => e.type === "wire/message");
  assert.equal(wire.length, 1);
  assert.equal((wire[0] as { dir: string }).dir, "z2a");
});
