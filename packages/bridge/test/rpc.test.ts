import test from "node:test";
import assert from "node:assert/strict";
import {
  IdAllocator,
  LineFramer,
  parseMessage,
  serializeMessage,
  isRequest,
  isResponse,
  isNotification,
} from "../src/rpc.js";

test("LineFramer reassembles lines split across chunks (incl. multi-byte UTF-8)", () => {
  const f = new LineFramer();
  const line1 = Buffer.from('{"jsonrpc":"2.0","method":"π≥λ"}', "utf8");
  const line2 = Buffer.from('{"id":2}', "utf8");

  const chunkA = Buffer.concat([line1.subarray(0, 5), line1.subarray(5, 12), line1.subarray(12)]);
  const chunkB = Buffer.concat([Buffer.from("\n"), line2, Buffer.from("\n")]);

  const got1 = f.feed(chunkA);
  assert.equal(got1.length, 0);

  const got2 = f.feed(chunkB);
  assert.equal(got2.length, 2);
  assert.equal(got2[0]!.text, line1.toString("utf8"));
  assert.equal(got2[0]!.raw.toString("utf8"), line1.toString("utf8"));
  assert.equal(got2[1]!.text, '{"id":2}');
});

test("LineFramer strips trailing CR in text but keeps raw bytes", () => {
  const f = new LineFramer();
  const lines = f.feed(Buffer.from('{"a":1}\r\n{"b":2}\n'));
  assert.equal(lines.length, 2);
  assert.equal(lines[0]!.text, '{"a":1}');
  assert.equal(lines[0]!.raw.toString("utf8"), '{"a":1}\r');
  assert.equal(lines[1]!.text, '{"b":2}');
});

test("LineFramer rest() returns an incomplete tail", () => {
  const f = new LineFramer();
  f.feed(Buffer.from('{"a":1}\n{"partial"'));
  const rest = f.rest();
  assert.ok(rest);
  assert.equal(rest.text, '{"partial"');
  assert.equal(f.rest(), null);
});

test("parseMessage recognizes request / notification / response", () => {
  const req = parseMessage(
    '{"jsonrpc":"2.0","id":1,"method":"session/prompt","params":{"sessionId":"s"}}',
  );
  assert.ok(req && isRequest(req));

  const notif = parseMessage('{"jsonrpc":"2.0","method":"session/update","params":{}}');
  assert.ok(notif && isNotification(notif));

  const ok = parseMessage('{"jsonrpc":"2.0","id":1,"result":{"stopReason":"end_turn"}}');
  assert.ok(ok && isResponse(ok));

  const err = parseMessage(
    '{"jsonrpc":"2.0","id":"x","error":{"code":-32800,"message":"cancelled"}}',
  );
  assert.ok(err && isResponse(err));
});

test("parseMessage rejects garbage", () => {
  assert.equal(parseMessage(""), null);
  assert.equal(parseMessage("not json"), null);
  assert.equal(parseMessage('{"id":1}'), null);
  assert.equal(parseMessage('{"jsonrpc":"1.0","id":1,"method":"m"}'), null);
});

test("serializeMessage round-trips", () => {
  const line = serializeMessage({ jsonrpc: "2.0", id: 7, method: "ping", params: { a: 1 } });
  assert.ok(line.endsWith("\n"));
  const parsed = parseMessage(line);
  assert.ok(parsed && isRequest(parsed));
  assert.equal((parsed as { id: number }).id, 7);
});

test("IdAllocator produces non-colliding string ids", () => {
  const a = new IdAllocator();
  const ids = new Set<string>([a.next(), a.next(), a.next()]);
  assert.equal(ids.size, 3);
  assert.ok([...ids].every((x) => x.startsWith("zor:")));
});
