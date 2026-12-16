#!/usr/bin/env node
// Mock of the daemon REST/WS API for ZedAgent UI tests. Plain Node (no deps).
//
//   node ios/UITests/mock-daemon.mjs            # 127.0.0.1:8799
//   UITEST_PORT=8888 node ios/UITests/mock-daemon.mjs
//
// Serves the same routes as packages/daemon/src/api.ts with fixed data and
// adds a control API the tests use to reset state, push WS events and read
// back what the app sent:
//
//   POST /__control/reset    {"permissions": [PermissionRequest, ...]}
//   POST /__control/emit     {"event": {type: "...", ...}, "delayMs": 0}
//   GET  /__control/requests  → {"requests": [{method, path, body, auth}]}
//   GET  /__control/status    → {"wsClients": n}
//
// One instance = one simulator. Tests that share it must not run in parallel.

import { createHash } from "node:crypto";
import { createServer } from "node:http";

const TOKEN = process.env.UITEST_TOKEN ?? "uitest-token";
const PORT = Number(process.env.UITEST_PORT ?? 8799);
const HOST = "127.0.0.1";

const PROJECT = {
  id: "bridge-1",
  cwd: "/Users/dev/zed-macos-ios-bridge",
  pid: 4242,
  connectedAt: 1_700_000_000_000,
};

const LIVE_SESSION = {
  sessionId: "ses_live_alpha",
  title: "Рефакторинг API",
  cwd: PROJECT.cwd,
  status: "idle",
  origin: "local",
};

const HISTORY_SESSION = {
  sessionId: "ses_old_beta",
  cwd: PROJECT.cwd,
  title: "Старый тред",
  updatedAt: new Date().toISOString(),
};

const MODEL_OPTION = {
  configId: "model",
  name: "Модель",
  type: "select",
  currentValue: "mock/model-a",
  options: [
    { value: "mock/model-a", name: "Model A", description: null },
    { value: "mock/model-b", name: "Model B", description: null },
  ],
};

const baseTranscript = (sessionId) => [
  { kind: "message", key: "m:hello", role: "agent", messageId: "hello", text: "Привет из мока" },
  { kind: "message", key: "m:note", role: "thought", messageId: "note", text: "Мысль из мока" },
];

function initialState(permissions = []) {
  return {
    projects: [{ ...PROJECT, sessions: [LIVE_SESSION] }],
    permissions,
    // sessionId → items appended by POST /message (after the base transcript)
    sent: {},
    requests: [],
  };
}

let state = initialState();

// ---------------------------------------------------------------- control API

function reset(permissions = []) {
  state = initialState(permissions);
}

function record(req, body) {
  state.requests.push({
    method: req.method,
    path: req.url.split("?")[0],
    body,
    auth: req.headers.authorization ?? null,
  });
  console.log(`${req.method} ${req.url}`);
}

function sendEvent(event, delayMs = 0) {
  const text = JSON.stringify(event);
  const deliver = () => {
    for (const socket of wsClients) sendFrame(socket, 0x1, text);
  };
  if (delayMs > 0) setTimeout(deliver, delayMs);
  else deliver();
}

function statusOf(sessionId, status) {
  return { type: "session/status", bridgeId: PROJECT.id, sessionId, status };
}

// ------------------------------------------------------------------- HTTP API

const routes = [
  ["GET", /^\/health$/, () => ({ ok: true, bridges: state.projects.length })],
  ["GET", /^\/projects$/, () => ({ projects: state.projects })],

  ["GET", /^\/projects\/[^/]+\/threads$/, () => ({
    project: { id: PROJECT.id, cwd: PROJECT.cwd },
    live: state.projects[0].sessions,
    history: { sessions: [HISTORY_SESSION], nextCursor: null },
  })],

  ["POST", /^\/projects\/[^/]+\/threads$/, (req, body) => {
    const sessionId = `ses_new_${state.projects[0].sessions.length}`;
    state.projects[0].sessions.push({
      sessionId,
      title: `Новый тред ${state.projects[0].sessions.length - 1}`,
      cwd: PROJECT.cwd,
      status: "idle",
      origin: "remote",
    });
    sendEvent({
      type: "session/added",
      bridgeId: PROJECT.id,
      session: state.projects[0].sessions.at(-1),
    });
    return { thread: { sessionId, cwd: PROJECT.cwd } };
  }],

  ["GET", /^\/projects\/[^/]+\/config$/, () => ({
    projectId: PROJECT.id,
    configOptions: [MODEL_OPTION],
    defaults: { model: "mock/model-a" },
    favorites: { model: ["mock/model-a", "mock/model-b"] },
  })],

  ["GET", /^\/threads\/[^/]+\/config$/, (req) => ({
    sessionId: sessionIdOf(req),
    configOptions: [MODEL_OPTION],
    favorites: { model: ["mock/model-a"] },
  })],

  ["POST", /^\/threads\/[^/]+\/config$/, (req, body) => ({
    applied: true,
    result: {
      configOptions: [
        { ...MODEL_OPTION, currentValue: body.value ?? MODEL_OPTION.currentValue },
      ],
    },
  })],

  [
    "GET",
    /^\/threads\/[^/]+\/messages$/,
    (req) => ({
      sessionId: sessionIdOf(req),
      title: state.projects[0].sessions.find((s) => s.sessionId === sessionIdOf(req))?.title
        ?? HISTORY_SESSION.title,
      updatedAt: 1_700_000_000_000,
      status: "idle",
      items: [...baseTranscript(), ...(state.sent[sessionIdOf(req)] ?? [])],
    }),
  ],

  // Echo agent: the reply streams over WS and is part of the transcript afterwards
  // (the app refetches the transcript when the turn ends).
  ["POST", /^\/threads\/[^/]+\/message$/, (req, body) => {
    const sessionId = sessionIdOf(req);
    const text = (body.prompt ?? []).map((part) => part.text ?? "").join(" ");
    state.sent[sessionId] = [
      ...(state.sent[sessionId] ?? []),
      { kind: "message", key: `m:u:${state.sent[sessionId]?.length ?? 0}`, role: "user", text },
      { kind: "message", key: `m:a:${state.sent[sessionId]?.length ?? 0}`, role: "agent", text: `Эхо: ${text}` },
    ];
    sendEvent(statusOf(sessionId, "busy"));
    sendEvent(
      {
        type: "session/update",
        bridgeId: PROJECT.id,
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: `a:${state.sent[sessionId].length}`,
          content: { type: "text", text: `Эхо: ${text}` },
        },
      },
      150,
    );
    sendEvent(statusOf(sessionId, "idle"), 400);
    return { sent: true, sessionId };
  }],

  ["POST", /^\/threads\/[^/]+\/cancel$/, (req) => ({ sent: true, sessionId: sessionIdOf(req) })],

  ["GET", /^\/permissions$/, () => ({ permissions: state.permissions })],

  ["POST", /^\/permissions\/[^/]+\/respond$/, (req, body) => {
    const requestId = decodeURIComponent(req.url.split("/")[2]);
    state.permissions = state.permissions.filter((p) => String(p.requestId) !== requestId);
    sendEvent({ type: "permission/responded", requestId });
    return { answered: true, optionId: body.optionId ?? null };
  }],

  ["GET", /^\/elicitations$/, () => ({ elicitations: [] })],
  ["POST", /^\/elicitations\/[^/]+\/respond$/, () => ({ answered: true })],

  [
    "POST",
    /^\/files$/,
    (req, body, raw) => ({
      file: {
        name: req.url.split("name=")[1] ? decodeURIComponent(req.url.split("name=")[1]) : "file",
        path: `/tmp/${Date.now()}`,
        uri: `file:///tmp/${Date.now()}`,
        size: raw.length,
      },
    }),
  ],
];

function sessionIdOf(req) {
  return decodeURIComponent(req.url.split("/")[2] ?? "");
}

function json(res, code, payload) {
  const text = JSON.stringify(payload);
  res.writeHead(code, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks);
  const type = req.headers["content-type"] ?? "";
  if (type.includes("application/json") && raw.length > 0) {
    try {
      return { body: JSON.parse(raw.toString("utf8")), raw };
    } catch {
      return { body: {}, raw };
    }
  }
  return { body: raw.toString("utf8"), raw };
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}`);
  const path = url.pathname;

  if (path === "/__control/status") return json(res, 200, { wsClients: wsClients.size });
  if (path === "/__control/requests") return json(res, 200, { requests: state.requests });
  if (path === "/__control/emit" && req.method === "POST") {
    const { body } = await readBody(req);
    sendEvent(body.event ?? {}, body.delayMs ?? 0);
    return json(res, 200, { ok: true });
  }
  if (path === "/__control/reset" && req.method === "POST") {
    const { body } = await readBody(req);
    reset(body.permissions ?? []);
    return json(res, 200, { ok: true });
  }

  if (path === "/health") return json(res, 200, { ok: true, bridges: state.projects.length });

  if (req.headers.authorization !== `Bearer ${TOKEN}`) {
    console.log(`401 ${req.method} ${req.url} auth=${req.headers.authorization ?? "none"}`);
    return json(res, 401, { error: "unauthorized" });
  }

  for (const [method, pattern, handler] of routes) {
    if (req.method !== method || !pattern.test(path)) continue;
    const { body, raw } = await readBody(req);
    record(req, body);
    return json(res, 200, handler(req, body, raw));
  }
  json(res, 404, { error: "not found" });
});

// ------------------------------------------------------- minimal WS /stream

const wsClients = new Set();

/** Unmasked server frame with a text payload. */
function sendFrame(socket, opcode, text) {
  const payload = Buffer.from(text);
  let header;
  if (payload.length < 126) {
    header = Buffer.from([0x80 | opcode, payload.length]);
  } else if (payload.length < 65_536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  socket.write(Buffer.concat([header, payload]));
}

/** Split a buffer into complete client frames; returns the remaining bytes. */
function parseFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (buffer.length - offset >= 2) {
    const opcode = buffer[offset] & 0x0f;
    const masked = (buffer[offset + 1] & 0x80) !== 0;
    let length = buffer[offset + 1] & 0x7f;
    let cursor = offset + 2;
    if (length === 126) {
      if (buffer.length < cursor + 2) break;
      length = buffer.readUInt16BE(cursor);
      cursor += 2;
    } else if (length === 127) {
      if (buffer.length < cursor + 8) break;
      length = Number(buffer.readBigUInt64BE(cursor));
      cursor += 8;
    }
    const maskLength = masked ? 4 : 0;
    if (buffer.length < cursor + maskLength + length) break;
    const mask = masked ? buffer.subarray(cursor, cursor + 4) : null;
    const payload = Buffer.from(buffer.subarray(cursor + maskLength, cursor + maskLength + length));
    if (mask) {
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    }
    frames.push({ opcode, payload });
    offset = cursor + maskLength + length;
  }
  return { frames, rest: buffer.subarray(offset) };
}

server.on("upgrade", (req, socket) => {
  const url = new URL(req.url, `http://${HOST}`);
  const key = req.headers["sec-websocket-key"];
  if (url.pathname !== "/stream" || url.searchParams.get("token") !== TOKEN || !key) {
    socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  const accept = createHash("sha1")
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n"
      + "Upgrade: websocket\r\n"
      + "Connection: Upgrade\r\n"
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  socket.setNoDelay(true);
  wsClients.add(socket);

  let pending = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    const { frames, rest } = parseFrames(Buffer.concat([pending, chunk]));
    pending = rest;
    for (const frame of frames) {
      if (frame.opcode === 0x8) return socket.end(); // close
      if (frame.opcode === 0x9) sendFrame(socket, 0xa, frame.payload.toString()); // ping → pong
    }
  });
  const drop = () => wsClients.delete(socket);
  socket.on("close", drop);
  socket.on("error", drop);

  sendFrame(
    socket,
    0x1,
    JSON.stringify({
      type: "daemon/hello",
      projects: state.projects,
      permissions: state.permissions,
      elicitations: [],
    }),
  );
});

server.listen(PORT, HOST, () => {
  console.log(`mock daemon: http://${HOST}:${PORT}  token=${TOKEN}  ws=/${"stream"}`);
});
