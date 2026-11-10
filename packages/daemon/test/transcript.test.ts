import test from "node:test";
import assert from "node:assert/strict";
import { TranscriptCache } from "../src/transcript.js";

function update(sessionUpdate: string, extra: Record<string, unknown>): unknown {
  return { sessionUpdate, ...extra };
}

test("transcript: chunked messages concatenate by messageId; roles split", () => {
  const cache = new TranscriptCache();
  cache.apply(
    "b1",
    "s1",
    update("user_message_chunk", { messageId: "m1", content: { type: "text", text: "привет " } }),
  );
  cache.apply(
    "b1",
    "s1",
    update("user_message_chunk", { messageId: "m1", content: { type: "text", text: "мир" } }),
  );
  cache.apply(
    "b1",
    "s1",
    update("agent_message_chunk", { messageId: "m2", content: { type: "text", text: "ответ" } }),
  );
  cache.apply(
    "b1",
    "s1",
    update("agent_thought_chunk", {
      messageId: "m3:reasoning:0",
      content: { type: "text", text: "думаю" },
    }),
  );

  const snap = cache.snapshot("s1")!;
  assert.equal(snap.items.length, 3);
  const [user, agent, thought] = snap.items as Array<{ kind: string; role?: string; text: string }>;
  assert.equal(user!.text, "привет мир");
  assert.equal(user!.role, "user");
  assert.equal(agent!.role, "agent");
  assert.equal(thought!.role, "thought");
});

test("transcript: tool_call + tool_call_update merge by toolCallId", () => {
  const cache = new TranscriptCache();
  cache.apply(
    "b1",
    "s1",
    update("tool_call", {
      toolCallId: "t1",
      name: "read",
      title: "read",
      kind: "read",
      status: "pending",
      locations: [{ path: "/a" }],
      rawInput: { path: "/a" },
    }),
  );
  cache.apply(
    "b1",
    "s1",
    update("tool_call_update", { toolCallId: "t1", status: "completed", rawOutput: "done" }),
  );

  const snap = cache.snapshot("s1")!;
  assert.equal(snap.items.length, 1);
  const tool = snap.items[0] as unknown as Record<string, unknown>;
  assert.equal(tool["name"], "read");
  assert.equal(tool["status"], "completed");
  assert.equal(tool["rawOutput"], "done");
  assert.deepEqual(tool["locations"], [{ path: "/a" }]);
});

test("transcript: usage/commands are session state, unknown kinds kept raw in order", () => {
  const cache = new TranscriptCache();
  cache.apply("b1", "s1", update("usage_update", { used: 100, size: 1000, cost: { amount: 0 } }));
  cache.apply(
    "b1",
    "s1",
    update("available_commands_update", { availableCommands: [{ name: "compact" }] }),
  );
  cache.apply("b1", "s1", update("plan", { plan: "do things" }));

  const snap = cache.snapshot("s1")!;
  assert.deepEqual(snap.usage, {
    sessionUpdate: "usage_update",
    used: 100,
    size: 1000,
    cost: { amount: 0 },
  });
  assert.deepEqual(snap.commands, [{ name: "compact" }]);
  assert.equal(snap.items.length, 1);
  assert.equal((snap.items[0] as { sessionUpdate: string }).sessionUpdate, "plan");
});

test("transcript: replay after session/load — clear() prevents duplication", () => {
  const cache = new TranscriptCache();
  cache.apply(
    "b1",
    "s1",
    update("agent_message_chunk", { messageId: "m1", content: { type: "text", text: "часть 1" } }),
  );
  // Zed reopens the thread → agent replays everything
  cache.clear("s1");
  cache.apply(
    "b1",
    "s1",
    update("agent_message_chunk", { messageId: "m1", content: { type: "text", text: "часть 1" } }),
  );
  const snap = cache.snapshot("s1")!;
  assert.equal(snap.items.length, 1);
  assert.equal((snap.items[0] as { text: string }).text, "часть 1");
});

test("transcript: snapshots of unknown sessions are undefined", () => {
  const cache = new TranscriptCache();
  assert.equal(cache.snapshot("nope"), undefined);
  assert.deepEqual(cache.summaries(), []);
});

test("transcript: subagent child meta tags new items (messages and tool calls)", () => {
  const cache = new TranscriptCache();
  const child = { sessionId: "ses_child", title: "Коммит T2", agent: "git-manager", depth: 1 };
  cache.apply(
    "b1",
    "s1",
    update("agent_message_chunk", { messageId: "c1", content: { type: "text", text: "готово" } }),
    child,
  );
  cache.apply(
    "b1",
    "s1",
    update("tool_call", { toolCallId: "ct1", name: "shell", status: "pending" }),
    child,
  );
  // a later chunk of the SAME child message must not re-tag or duplicate
  cache.apply(
    "b1",
    "s1",
    update("agent_message_chunk", { messageId: "c1", content: { type: "text", text: "!" } }),
    child,
  );
  // parent items stay untagged
  cache.apply(
    "b1",
    "s1",
    update("agent_message_chunk", { messageId: "p1", content: { type: "text", text: "root" } }),
  );

  const snap = cache.snapshot("s1")!;
  assert.equal(snap.items.length, 3);
  const [msg, tool, parent] = snap.items as unknown as Array<Record<string, unknown>>;
  assert.equal(msg!["text"], "готово!");
  assert.deepEqual(msg!["subagent"], child);
  assert.deepEqual(tool!["subagent"], child);
  assert.equal(parent!["subagent"], undefined);
});
