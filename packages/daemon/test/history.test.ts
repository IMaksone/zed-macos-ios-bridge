/**
 * Unit tests for the background-service mapping (titles + message history).
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  mapHistoryMessages,
  mapServiceSessions,
  normalizeHistoryMessages,
  OpenCodeHistory,
  type HistoryMessage,
} from "../src/history.js";
import type { TranscriptItem, TranscriptMessage, TranscriptToolCall } from "../src/transcript.js";

type MessageItem = TranscriptItem & TranscriptMessage;
type ToolItem = TranscriptItem & TranscriptToolCall;

function asMessage(item: TranscriptItem | undefined): MessageItem {
  assert.ok(item && item.kind === "message");
  return item as MessageItem;
}

function asTool(item: TranscriptItem | undefined): ToolItem {
  assert.ok(item && item.kind === "tool_call");
  return item as ToolItem;
}

test("normalizeHistoryMessages: service sends newest-first → oldest-first output", () => {
  const rows: HistoryMessage[] = [
    { id: "m3", type: "assistant", time: { created: 30 } },
    { id: "m2", type: "assistant", time: { created: 20 } },
    { id: "m1", type: "user", time: { created: 10 } },
  ];
  assert.deepEqual(
    normalizeHistoryMessages(rows).map((m) => m.id),
    ["m1", "m2", "m3"],
  );
});

test("normalizeHistoryMessages: rows without timestamps keep flipped order", () => {
  const rows: HistoryMessage[] = [{ id: "m2" }, { id: "m1" }];
  assert.deepEqual(
    normalizeHistoryMessages(rows).map((m) => m.id),
    ["m1", "m2"],
  );
});

test("mapServiceSessions normalizes rows, drops empty titles and maps parentID", () => {
  const rows = [
    {
      id: "ses_a",
      title: "Управление чатами",
      agent: "build",
      model: { id: "glm-5.3", providerID: "zai-coding-plan" },
      time: { created: 1793369703771, updated: 1793378560699 },
      location: { directory: "/Users/x/projects" },
    },
    {
      id: "ses_child",
      parentID: "ses_a",
      title: "Коммит T2",
      agent: "git-manager",
      time: { created: 1, updated: 2 },
    },
    { id: "ses_b", title: "", time: { created: 1, updated: 2 } },
    { nonsense: true },
  ];
  const sessions = mapServiceSessions(rows);
  assert.equal(sessions.length, 3);
  assert.ok(sessions[0] && sessions[1] && sessions[2]);
  assert.equal(sessions[0].parentId, undefined);
  assert.equal(sessions[1].parentId, "ses_a");
  assert.equal(sessions[2].title, undefined);
  assert.deepEqual(sessions[0], {
    sessionId: "ses_a",
    title: "Управление чатами",
    directory: "/Users/x/projects",
    agent: "build",
    modelId: "glm-5.3",
    providerId: "zai-coding-plan",
    created: 1793369703771,
    updated: 1793378560699,
  });
});

test("mapHistoryMessages produces keys that match the live ACP cache", () => {
  const messages = [
    { id: "msg_u1", type: "user", content: [{ type: "text", text: "привет" }] },
    {
      id: "msg_a1",
      type: "assistant",
      content: [
        { type: "step-start" },
        { type: "reasoning", text: "думаю…" },
        { type: "reasoning", text: "ещё думаю…" },
        {
          type: "tool",
          id: "call_abc",
          name: "shell",
          state: { status: "completed", input: { command: "ls" }, output: "file.txt" },
        },
        { type: "text", text: "Готово: " },
        { type: "text", text: "file.txt" },
      ],
    },
    { id: "msg_s", type: "system", content: [{ type: "text", text: "ignored" }] },
  ];

  const items = mapHistoryMessages(messages);

  assert.deepEqual(
    items.map((i) => ({ kind: i.kind, key: i.key })),
    [
      { kind: "message", key: "m:msg_u1" },
      { kind: "message", key: "m:msg_a1:reasoning:0" },
      { kind: "message", key: "m:msg_a1:reasoning:1" },
      { kind: "tool_call", key: "t:call_abc" },
      { kind: "message", key: "m:msg_a1" },
    ],
  );

  const user = asMessage(items[0]);
  assert.equal(user.role, "user");
  assert.equal(user.text, "привет");

  const thought = asMessage(items[1]);
  assert.equal(thought.role, "thought");
  assert.equal(thought.text, "думаю…");

  // multiple text parts of one message concatenate into a single item
  const agentText = asMessage(items[4]);
  assert.equal(agentText.role, "agent");
  assert.equal(agentText.text, "Готово: file.txt");

  const tool = asTool(items[3]);
  assert.equal(tool.name, "shell");
  assert.equal(tool.status, "completed"); // storage status maps 1:1 here
  assert.deepEqual(tool.rawInput, { command: "ls" });
  assert.equal(tool.rawOutput, "file.txt");
});

test("mapHistoryMessages: user messages with text/files (opencode ≥2.1 storage shape)", () => {
  // Regression: user rows carry `text` (+ `files`), not `content[]` — they
  // used to vanish from every history-rendered transcript.
  const items = mapHistoryMessages([
    {
      id: "msg_u2",
      type: "user",
      text: "поправь README",
      files: [{ path: "/tmp/report.pdf" }, {}],
    },
  ]);
  assert.equal(items.length, 1);
  const user = asMessage(items[0]);
  assert.equal(user.role, "user");
  assert.equal(user.text, "поправь README\n📎 report.pdf\n📎 файл");
});

test("mapHistoryMessages: subagent-tagged rows propagate the tag onto items", () => {
  const tag = { sessionId: "ses_child", title: "Коммит T2", agent: "git-manager", depth: 1 };
  const items = mapHistoryMessages([
    {
      id: "msg_c1",
      type: "assistant",
      subagent: tag,
      content: [
        { type: "reasoning", text: "планирую коммит" },
        {
          type: "tool",
          id: "call_c1",
          name: "shell",
          state: { status: "completed", input: { command: "git status" }, output: "clean" },
        },
        { type: "text", text: "готово" },
      ],
    },
  ]);
  assert.equal(items.length, 3);
  assert.deepEqual(asMessage(items[0]).subagent, tag);
  assert.deepEqual(asTool(items[1]).subagent, tag);
  assert.deepEqual(asMessage(items[2]).subagent, tag);
  // untagged rows stay untagged
  const plain = mapHistoryMessages([
    { id: "msg_p", type: "assistant", content: [{ type: "text", text: "x" }] },
  ]);
  assert.equal(asMessage(plain[0]).subagent, undefined);
});

test("mapHistoryMessages maps running/pending/failed tool states", () => {
  const messages: HistoryMessage[] = [
    {
      id: "msg_m",
      type: "assistant",
      content: [
        { type: "tool", id: "call_r", name: "read", state: { status: "running" } },
        { type: "tool", id: "call_f", name: "edit", state: { status: "failed", error: "boom" } },
      ],
    },
  ];
  const items = mapHistoryMessages(messages);
  assert.equal(asTool(items[0]).status, "in_progress");
  assert.equal(asTool(items[1]).status, "failed");
  assert.equal(asTool(items[1]).rawOutput, "boom");
});

// ---- OpenCodeHistory: cursor paging + parent/child assembly (fetch stubbed) ----

/** Minimal Response-like object for the fetch stub. */
function jsonResponse(payload: unknown): Response {
  return { ok: true, status: 200, json: async () => payload } as unknown as Response;
}

/** Stub global fetch with URL-matched routes; returns a restore function. */
function stubFetch(
  routes: Array<{ match: (url: string) => boolean; respond: (url: string) => unknown }>,
): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    for (const route of routes) {
      if (route.match(url)) return jsonResponse(route.respond(url));
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

test("OpenCodeHistory.messages pages through cursor.next until exhausted", async () => {
  const pages = new Map<string, { data: HistoryMessage[]; cursor?: { next?: string } }>([
    [
      "?p=0",
      {
        data: [
          { id: "m5", type: "assistant", time: { created: 50 } },
          { id: "m4", type: "assistant", time: { created: 40 } },
        ],
        cursor: { next: "page2" },
      },
    ],
    [
      "?p=1",
      {
        data: [
          { id: "m3", type: "assistant", time: { created: 30 } },
          { id: "m2", type: "user", time: { created: 20 } },
        ],
        cursor: { next: "page3" },
      },
    ],
    ["?p=2", { data: [{ id: "m1", type: "user", time: { created: 10 } }] }],
  ]);
  let call = 0;
  const restore = stubFetch([
    {
      match: (url) => url.includes("/api/session/ses_x/message"),
      respond: () => {
        const page = [...pages.values()][call++]!;
        return page;
      },
    },
  ]);
  try {
    const history = new OpenCodeHistory({ url: "http://stub.local", password: "pw" });
    const rows = await history.messages("ses_x");
    assert.equal(rows.map((r) => r.id).join(","), "m1,m2,m3,m4,m5");
    assert.equal(call, 3);
  } finally {
    restore();
  }
});

test("OpenCodeHistory.mergedMessages interleaves child sessions by creation time", async () => {
  const sessionRows = [
    { id: "ses_p", title: "Родитель", time: { created: 1, updated: 9 } },
    {
      id: "ses_c1",
      parentID: "ses_p",
      title: "Коммит T2",
      agent: "git-manager",
      time: { created: 2, updated: 8 },
    },
    { id: "ses_other", parentID: "ses_zzz", time: { created: 3, updated: 4 } },
  ];
  const restore = stubFetch([
    {
      match: (url) => url.endsWith("/api/session") || url.includes("/api/session?"),
      respond: () => ({ data: sessionRows }),
    },
    {
      match: (url) => url.includes("/api/session/ses_p/message"),
      respond: () => ({
        data: [
          {
            id: "m3",
            type: "assistant",
            time: { created: 30 },
            content: [{ type: "text", text: "ok" }],
          },
          { id: "m1", type: "user", time: { created: 10 }, text: "сделай коммит" },
        ],
      }),
    },
    {
      match: (url) => url.includes("/api/session/ses_c1/message"),
      respond: () => ({
        data: [
          {
            id: "c9",
            type: "assistant",
            time: { created: 90 },
            content: [{ type: "text", text: "child late" }],
          },
          {
            id: "c2",
            type: "assistant",
            time: { created: 20 },
            content: [{ type: "reasoning", text: "child think" }],
          },
        ],
      }),
    },
  ]);
  try {
    const history = new OpenCodeHistory({ url: "http://stub.local", password: "pw" });
    const merged = await history.mergedMessages("ses_p");
    assert.deepEqual(
      merged.map((m) => m.id),
      ["m1", "c2", "m3", "c9"],
    );
    assert.equal(merged[0]!.subagent, undefined); // parent rows untagged
    assert.deepEqual(merged[1]!.subagent, {
      sessionId: "ses_c1",
      title: "Коммит T2",
      agent: "git-manager",
      depth: 1,
    });
    assert.deepEqual(merged[3]!.subagent, merged[1]!.subagent);
  } finally {
    restore();
  }
});
