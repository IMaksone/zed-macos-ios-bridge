import test from "node:test";
import assert from "node:assert/strict";
import type { JsonRpcId } from "@zor/shared";
import { PermissionBroker, type PermissionBrokerHooks } from "../src/permbroker.js";
import { parseMessage } from "../src/rpc.js";

function harness() {
  const responses: Array<{ requestId: JsonRpcId; result: unknown }> = [];
  const responded: Array<{ requestId: JsonRpcId; source: "zed" | "remote" }> = [];
  const logs: string[] = [];
  const hooks: PermissionBrokerHooks = {
    sendResponseToAgent: (requestId, result) => responses.push({ requestId, result }),
    onResponded: (requestId, _sessionId, source) => responded.push({ requestId, source }),
    onLog: (_level, message) => logs.push(message),
  };
  return { responses, responded, logs, broker: new PermissionBroker(hooks) };
}

const zedApprove =
  '{"jsonrpc":"2.0","id":"p1","result":{"outcome":{"outcome":"selected","optionId":"once"}}}';

test("zed answers first → forwarded; late duplicate from zed is dropped", () => {
  const h = harness();
  h.broker.agentRequest("p1", "s1");

  assert.equal(h.broker.clientResponse(parseMessage(zedApprove)!), "forward");
  assert.deepEqual(h.responded, [{ requestId: "p1", source: "zed" }]);

  assert.equal(h.broker.clientResponse(parseMessage(zedApprove)!), "drop");
  assert.equal(h.responses.length, 0); // zed path never writes to the agent
  assert.ok(h.logs.some((l) => l.includes("duplicate")));
});

test("phone answers first → response sent to agent; zed's later answer is dropped", () => {
  const h = harness();
  h.broker.agentRequest("p1", "s1");

  const res = h.broker.remoteRespond("p1", {
    outcome: { outcome: "selected", optionId: "always" },
  });
  assert.deepEqual(res, { ok: true });
  // ACP v1: raw outcome payload, no {update} wrapper (regression: the wrapper
  // made v1 agents treat phone approvals as rejections).
  assert.deepEqual(h.responses, [
    {
      requestId: "p1",
      result: { outcome: { outcome: "selected", optionId: "always" } },
    },
  ]);
  assert.deepEqual(h.responded, [{ requestId: "p1", source: "remote" }]);

  assert.equal(h.broker.clientResponse(parseMessage(zedApprove)!), "drop");
  assert.equal(h.responses.length, 1); // agent got exactly one answer
});

test("phone answers second → rejected", () => {
  const h = harness();
  h.broker.agentRequest("p1", "s1");
  assert.equal(h.broker.clientResponse(parseMessage(zedApprove)!), "forward");
  const res = h.broker.remoteRespond("p1", { outcome: { outcome: "cancelled" } });
  assert.equal(res.ok, false);
  assert.ok(res.error.includes("already answered by zed"));
  assert.equal(h.responses.length, 0);
});

test("unknown responses pass through as unknown", () => {
  const h = harness();
  h.broker.agentRequest("p1", "s1");
  assert.equal(
    h.broker.clientResponse(parseMessage('{"jsonrpc":"2.0","id":999,"result":{}}')!),
    "unknown",
  );
});

test("remote answer for a stale request is rejected", () => {
  const h = harness();
  const res = h.broker.remoteRespond("nope", { outcome: { outcome: "cancelled" } });
  assert.equal(res.ok, false);
});

test("clearSession forgets requests after the turn ends", () => {
  const h = harness();
  h.broker.agentRequest("p1", "s1");
  h.broker.clearSession("s1");
  assert.equal(h.broker.clientResponse(parseMessage(zedApprove)!), "unknown");
});

test("elicitation: raw result envelope (no {update} wrapper)", () => {
  const h = harness();
  h.broker.agentRequest("el-1", "s1", "elicitation");

  const res = h.broker.remoteRespond("el-1", { action: "accept", content: { q0: "left" } });
  assert.deepEqual(res, { ok: true });
  // raw ACP elicitation result (same raw envelope as v1 permissions)
  assert.deepEqual(h.responses, [
    { requestId: "el-1", result: { action: "accept", content: { q0: "left" } } },
  ]);
  assert.deepEqual(h.responded, [{ requestId: "el-1", source: "remote" }]);

  // Zed's late answer is dropped
  assert.equal(
    h.broker.clientResponse(
      parseMessage('{"jsonrpc":"2.0","id":"el-1","result":{"action":"decline"}}')!,
    ),
    "drop",
  );
});

test("elicitation: zed answers first → forwarded as-is", () => {
  const h = harness();
  h.broker.agentRequest("el-1", "s1", "elicitation");
  assert.equal(
    h.broker.clientResponse(
      parseMessage('{"jsonrpc":"2.0","id":"el-1","result":{"action":"decline"}}')!,
    ),
    "forward",
  );
  assert.deepEqual(h.responded, [{ requestId: "el-1", source: "zed" }]);
  assert.equal(h.responses.length, 0); // zed's line is forwarded by the pipe, not rewritten
});
