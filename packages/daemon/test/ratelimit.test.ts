/**
 * Unit tests for the auth-failure limiter (sliding window → temporary block).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { AuthFailureLimiter } from "../src/ratelimit.js";

function rig(opts = {}) {
  let t = 0;
  const l = new AuthFailureLimiter({
    windowMs: 60_000,
    maxFailures: 3,
    blockMs: 300_000,
    now: () => t,
    ...opts,
  });
  return { l, advance: (ms: number) => (t += ms) };
}

test("ratelimit: blocks after the threshold within the window", () => {
  const { l } = rig();
  assert.deepEqual(l.check("ip"), { blocked: false, retryAfterSec: 0 });
  l.onFailure("ip");
  l.onFailure("ip");
  assert.equal(l.check("ip").blocked, false); // 2/3 — ещё не блок
  l.onFailure("ip"); // 3-я неудача → блок
  const state = l.check("ip");
  assert.equal(state.blocked, true);
  assert.ok(state.retryAfterSec > 0 && state.retryAfterSec <= 300);
});

test("ratelimit: block expires and the key can start over", () => {
  const { l, advance } = rig({ maxFailures: 1, blockMs: 1000 });
  l.onFailure("ip");
  assert.equal(l.check("ip").blocked, true);
  advance(1500);
  assert.equal(l.check("ip").blocked, false);
  l.onFailure("ip"); // fresh window → blocked again
  assert.equal(l.check("ip").blocked, true);
});

test("ratelimit: failures outside the window don't accumulate", () => {
  const { l, advance } = rig({ windowMs: 1000 });
  l.onFailure("ip");
  advance(2000); // previous failure is outside the window
  l.onFailure("ip");
  advance(2000);
  l.onFailure("ip");
  assert.equal(l.check("ip").blocked, false); // всегда 1-в-окне, блок не наступает
});

test("ratelimit: success resets the key", () => {
  const { l } = rig();
  l.onFailure("ip");
  l.onFailure("ip");
  l.reset("ip");
  l.onFailure("ip"); // 1-я неудача после сброса, не 3-я
  assert.equal(l.check("ip").blocked, false);
});

test("ratelimit: keys are independent", () => {
  const { l } = rig({ maxFailures: 1 });
  l.onFailure("a");
  assert.equal(l.check("a").blocked, true);
  assert.equal(l.check("b").blocked, false);
});

test("ratelimit: cleanup keeps active blocks, drops expired state", () => {
  const { l, advance } = rig({ maxFailures: 1, windowMs: 1000, blockMs: 5000 });
  l.onFailure("a"); // blocked until t=5000
  l.cleanup();
  assert.equal(l.check("a").blocked, true); // активный блок переживает cleanup
  advance(6000); // блок истёк
  l.cleanup();
  assert.equal(l.check("a").blocked, false);
  l.onFailure("a"); // новое окно — снова блокируется
  assert.equal(l.check("a").blocked, true);
});
