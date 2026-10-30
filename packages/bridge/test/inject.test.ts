import test from "node:test";
import assert from "node:assert/strict";
import { Injector, RpcFailure } from "../src/inject.js";
import { parseMessage } from "../src/rpc.js";

function harness() {
  const sent: string[] = [];
  const settled: Array<{ method: string; ok: boolean }> = [];
  const injector = new Injector(
    (line) => sent.push(line),
    (meta, msg) => settled.push({ method: meta.method, ok: msg !== null }),
  );
  return { sent, settled, injector };
}

test("injected request gets a zor id and its response is consumed", async () => {
  const h = harness();
  const promise = h.injector.request(
    "session/list",
    { cwd: "/w" },
    { meta: { method: "session/list", kind: "list" } },
  );

  const sentMsg = parseMessage(h.sent[0]!)!;
  const id = (sentMsg as { id: string }).id;
  assert.ok(id.startsWith("zor:"));

  const consumed = h.injector.routeAgentResponse(
    parseMessage(`{"jsonrpc":"2.0","id":"${id}","result":{"sessions":[]}}`)!,
  );
  assert.equal(consumed, true);
  const resp = await promise;
  assert.deepEqual((resp as { result: unknown }).result, { sessions: [] });
  assert.equal(h.settled.at(-1)?.ok, true);
});

test("responses to foreign ids are not consumed", async () => {
  const h = harness();
  const promise = h.injector.request("session/list", {}, { timeoutMs: 50 });
  assert.equal(
    h.injector.routeAgentResponse(parseMessage('{"jsonrpc":"2.0","id":42,"result":{}}')!),
    false,
  );
  assert.equal(
    h.injector.routeAgentResponse(parseMessage('{"jsonrpc":"2.0","id":"other","result":{}}')!),
    false,
  );
  await assert.rejects(promise, /timeout/);
});

test("error responses reject with RpcFailure and are consumed", async () => {
  const h = harness();
  const promise = h.injector.request("session/new", {});
  const sentMsg = parseMessage(h.sent[0]!) as { id: string };
  const consumed = h.injector.routeAgentResponse(
    parseMessage(
      `{"jsonrpc":"2.0","id":"${sentMsg.id}","error":{"code":-32602,"message":"bad cwd"}}`,
    )!,
  );
  assert.equal(consumed, true);
  await assert.rejects(
    promise,
    (err: unknown) => err instanceof RpcFailure && err.error.code === -32602,
  );
});

test("timeout rejects and reports settlement", async () => {
  const h = harness();
  await assert.rejects(
    h.injector.request(
      "session/list",
      {},
      { timeoutMs: 20, meta: { method: "session/list", kind: "list" } },
    ),
    /timeout/,
  );
  assert.equal(h.settled.at(-1)?.ok, false);
});

test("notification and respondToAgent shapes", () => {
  const h = harness();
  h.injector.notification("session/cancel", { sessionId: "s1" });
  assert.equal((parseMessage(h.sent[0]!) as { method?: string }).method, "session/cancel");

  h.injector.respondToAgent("perm-7", { update: { outcome: { outcome: "cancelled" } } });
  const resp = parseMessage(h.sent[1]!)!;
  assert.equal((resp as { id: string }).id, "perm-7");
  assert.deepEqual((resp as { result: unknown }).result, {
    update: { outcome: { outcome: "cancelled" } },
  });
});
