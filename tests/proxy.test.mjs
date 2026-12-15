import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { closeProxyServer, createProxyServer } from "../src/proxy.mjs";

const completed = 'data: {"type":"response.completed","response":{"status":"completed"}}\n\n';
const failed = 'data: {"type":"response.failed","response":{"status":"failed"}}\n\n';

test("library proxy uses CODEX_HOME for its default image store", (t) => {
  const root = mkdtempSync(join(tmpdir(), "iwu-proxy-home-"));
  const before = { CODEX_HOME: process.env.CODEX_HOME, IWU_DATA_DIR: process.env.IWU_DATA_DIR };
  t.after(() => rmSync(root, { recursive: true, force: true }));
  try {
    process.env.CODEX_HOME = root;
    delete process.env.IWU_DATA_DIR;
    createProxyServer({ port: 0, upstreamBaseUrl: "https://api.example.invalid/v1" });
    assert.equal(existsSync(join(root, "image-window", "store", "sessions")), true);
  } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

async function close(server) {
  server.closeAllConnections?.();
  if (!server.listening) return;
  await new Promise((resolve) => server.close(resolve));
}

function post(port, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const bytes = Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    const request = httpRequest({
      host: "127.0.0.1", port, path, method: "POST", agent: false,
      headers: { "content-type": "application/json", "content-length": bytes.length, ...headers },
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.once("error", reject);
      response.once("end", () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
    });
    request.once("error", reject);
    request.end(bytes);
  });
}

function fakeStore() {
  const records = new Map();
  const delivered = new Set();
  const marks = [];
  return {
    records,
    delivered,
    marks,
    imageIdFor(sessionKey, occurrence) {
      return `IWU-${createHmac("sha256", "proxy-test-key").update(`${sessionKey}\0${occurrence}`).digest("hex")}`;
    },
    register(sessionKey, imageId, mimeType, bytes) {
      const key = `${sessionKey}:${imageId}`;
      if (!records.has(key)) records.set(key, { mimeType, bytes: Buffer.from(bytes) });
    },
    isDelivered(sessionKey, imageId) { return delivered.has(`${sessionKey}:${imageId}`); },
    get(sessionKey, imageId) {
      return records.get(`${sessionKey}:${imageId}`) ?? null;
    },
    markDelivered(sessionKey, imageIds) {
      marks.push([...imageIds]);
      for (const imageId of imageIds) delivered.add(`${sessionKey}:${imageId}`);
    },
    getById(imageId) {
      for (const [key, value] of records) if (key.endsWith(`:${imageId}`)) return value;
      return null;
    },
  };
}

function image(encoded) {
  return { type: "input_image", image_url: `data:image/png;base64,${encoded}` };
}

function requestBody(content) {
  const callId = "view-batch-1";
  const imageCount = content.filter((item) => item?.type === "input_image").length;
  const call = {
    type: "custom_tool_call",
    name: "exec",
    call_id: callId,
    input: Array.from({ length: imageCount }, (_, index) => `await tools.view_image("synthetic-${index}.png");`).join("\n"),
  };
  return {
    model: "synthetic",
    stream: true,
    input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "Synthetic request" }] },
      call,
      { type: "custom_tool_call_output", call_id: callId, output: content },
    ],
  };
}

function conversationHeaders() {
  return { "x-codex-turn-metadata": JSON.stringify({ thread_id: "01a00000-2222-4222-8333-444444444444", turn_id: "turn-1" }) };
}

test("proxy forwards API requests to the fixed upstream and streams responses", async (t) => {
  let requestInfo;
  const upstream = createHttpServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      requestInfo = { method: request.method, url: request.url, authorization: request.headers.authorization, proxyToken: request.headers["x-iwu-proxy-token"], body: Buffer.concat(chunks).toString() };
      response.writeHead(200, { "content-type": "application/json", "x-upstream": "ok" });
      response.end('{"data":[{"id":"synthetic-model"}]}');
    });
  });
  const upstreamPort = await listen(upstream);
  const proxy = createProxyServer({ upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}/v1`, store: fakeStore(), proxyToken: "local-proxy-test-token-1234" });
  const proxyPort = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });

  const unauthorized = await post(proxyPort, "/v1/models?limit=1", { probe: true }, { authorization: "Bearer synthetic-test-token" });
  assert.equal(unauthorized.status, 401, "optional local proxy authentication blocks unrelated loopback callers");
  const result = await post(proxyPort, "/v1/models?limit=1", { probe: true }, {
    authorization: "Bearer synthetic-test-token", "x-iwu-proxy-token": "local-proxy-test-token-1234",
  });
  assert.equal(result.status, 200);
  assert.equal(result.headers["x-upstream"], "ok");
  assert.equal(result.body.toString(), '{"data":[{"id":"synthetic-model"}]}');
  assert.deepEqual(requestInfo, {
    method: "POST", url: "/v1/models?limit=1", authorization: "Bearer synthetic-test-token", proxyToken: undefined, body: '{"probe":true}',
  });
});

test("WebSocket negotiation tells Codex to switch to HTTP without forwarding a partial upgrade", async (t) => {
  let hits = 0;
  const upstream = createHttpServer((request, response) => { hits++; response.end("ok"); });
  const upstreamPort = await listen(upstream);
  const proxy = createProxyServer({ upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}/backend-api/codex`, store: fakeStore() });
  const port = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });
  const response = await new Promise((resolve, reject) => {
    const request = httpRequest({ host: "127.0.0.1", port, path: "/responses", method: "GET", agent: false,
      headers: { connection: "Upgrade", upgrade: "websocket" } }, response => {
      response.resume();
      response.on("end", () => resolve(response.statusCode));
    });
    request.once("error", reject);
    request.end();
  });
  assert.equal(response, 426);
  assert.equal(hits, 0);
  assert.equal((await post(port, "/responses", {})).status, 200);
  assert.equal(hits, 1);
});

test("provider routes reach distinct API roots and preserve query strings and authentication", async (t) => {
  const seen = [];
  const upstreams = [];
  let proxy;
  t.after(async () => {
    if (proxy) await close(proxy);
    for (const upstream of upstreams) await close(upstream);
  });
  const definitions = [
    { id: "api", localBasePath: "/providers/api/v1", upstreamPath: "/v1", suffix: "/models", expectedPath: "/v1/models" },
    { id: "codex", localBasePath: "/providers/codex", upstreamPath: "/backend-api/codex", suffix: "/models", expectedPath: "/backend-api/codex/models" },
    { id: "root", localBasePath: "/providers/root", upstreamPath: "/", suffix: "/models", expectedPath: "/models" },
  ];
  const routes = [];
  for (const definition of definitions) {
    const upstream = createHttpServer((request, response) => {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        seen.push({
          id: definition.id,
          url: request.url,
          authorization: request.headers.authorization,
          actor: request.headers["x-openai-actor-authorization"],
          body: Buffer.concat(chunks).toString(),
        });
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ provider: definition.id }));
      });
    });
    upstreams.push(upstream);
    const port = await listen(upstream);
    routes.push({ id: definition.id, localBasePath: definition.localBasePath, upstreamBaseUrl: `http://127.0.0.1:${port}${definition.upstreamPath}` });
  }
  proxy = createProxyServer({ routes, store: fakeStore() });
  const port = await listen(proxy);
  for (const definition of definitions) {
    const result = await post(port, `${definition.localBasePath}${definition.suffix}?cursor=a%2Fb&limit=3`, { provider: definition.id }, {
      authorization: `Bearer synthetic-${definition.id}`,
      "x-openai-actor-authorization": `actor-${definition.id}`,
    });
    assert.equal(result.status, 200);
    assert.deepEqual(JSON.parse(result.body), { provider: definition.id });
    assert.deepEqual(seen.at(-1), {
      id: definition.id,
      url: `${definition.expectedPath}?cursor=a%2Fb&limit=3`,
      authorization: `Bearer synthetic-${definition.id}`,
      actor: `actor-${definition.id}`,
      body: JSON.stringify({ provider: definition.id }),
    });
  }
  assert.equal((await post(port, "/providers/api/v1/v1/models", {})).status, 200);
  assert.equal(seen.at(-1).url, "/v1/models", "the existing /v1 compatibility suffix must not duplicate the API root");
  const forwarded = seen.length;
  assert.equal((await post(port, "/unknown/models", {})).status, 404);
  assert.equal((await post(port, "/providers/apix/v1/models", {})).status, 404);
  assert.equal(seen.length, forwarded, "unknown routes must not reach any upstream");
});

test("provider route validation rejects ambiguous routes and every loopback self-target form", () => {
  const route = { id: "one", localBasePath: "/providers/one", upstreamBaseUrl: "https://api.example.invalid/v1" };
  for (const routes of [
    [route, { ...route, localBasePath: "/providers/two" }],
    [route, { ...route, id: "two" }],
    [route, { ...route, id: "two", localBasePath: "/providers/one/nested" }],
    [route, { ...route, id: "two", localBasePath: "/" }],
  ]) {
    assert.throws(() => createProxyServer({ routes, store: fakeStore() }), /unique|overlap|catch-all/);
  }
  for (const hostname of ["127.0.0.1", "localhost", "[::1]", "[0:0:0:0:0:0:0:1]"]) {
    assert.throws(() => createProxyServer({
      port: 17893,
      routes: [{ ...route, upstreamBaseUrl: `http://${hostname}:17893/v1` }],
      store: fakeStore(),
    }), /cannot point back/, hostname);
  }
});

test("provider routes update atomically while existing responses finish on their original upstream", async (t) => {
  let releaseFirst;
  let firstArrived;
  const arrived = new Promise((resolve) => { firstArrived = resolve; });
  const first = createHttpServer((request, response) => {
    request.resume();
    request.on("end", () => {
      releaseFirst = () => { if (!response.writableEnded) response.end("first-upstream"); };
      firstArrived();
    });
  });
  const second = createHttpServer((request, response) => {
    request.resume();
    request.on("end", () => response.end("second-upstream"));
  });
  const firstPort = await listen(first);
  const secondPort = await listen(second);
  const route = { id: "dynamic", localBasePath: "/providers/dynamic", upstreamBaseUrl: `http://127.0.0.1:${firstPort}/v1` };
  const proxy = createProxyServer({ port: 0, routes: [route], store: fakeStore() });
  const port = await listen(proxy);
  t.after(async () => { releaseFirst?.(); await close(proxy); await close(first); await close(second); });
  const pending = post(port, "/providers/dynamic/models", {});
  await arrived;
  const previous = proxy.iwu.routes;
  const next = proxy.iwu.updateRoutes([{ ...route, upstreamBaseUrl: `http://127.0.0.1:${secondPort}/v1` }]);
  assert.equal(next[0].upstreamBaseUrl, `http://127.0.0.1:${secondPort}/v1`);
  assert.equal(previous[0].upstreamBaseUrl, route.upstreamBaseUrl, "published route snapshots are immutable");
  assert.equal((await post(port, "/providers/dynamic/models", {})).body.toString(), "second-upstream");
  releaseFirst();
  assert.equal((await pending).body.toString(), "first-upstream", "the update must not interrupt an active response");

  assert.throws(() => proxy.iwu.updateRoutes([
    { ...route, upstreamBaseUrl: `http://127.0.0.1:${firstPort}/v1` },
    { ...route, id: "duplicate-path" },
  ]), /unique/);
  assert.deepEqual(proxy.iwu.routes, next);
  assert.equal((await post(port, "/providers/dynamic/models", {})).body.toString(), "second-upstream", "failed validation must preserve every existing route");
  assert.throws(() => proxy.iwu.updateRoutes([{ ...route, upstreamBaseUrl: `http://[::1]:${port}/v1` }]), /cannot point back/);
  assert.deepEqual(proxy.iwu.routes, next, "self-target validation must use the actual ephemeral listener port");
});

test("switching providers preserves first image exposure independently even with a shared upstream", async (t) => {
  const seen = [];
  const store = fakeStore();
  const upstream = createHttpServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      seen.push(JSON.parse(Buffer.concat(chunks).toString()));
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(completed);
    });
  });
  const upstreamPort = await listen(upstream);
  const proxy = createProxyServer({
    routes: ["one", "two"].map((id) => ({ id, localBasePath: `/providers/${id}`, upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}/v1` })),
    store,
    keepLatest: 1,
  });
  const proxyPort = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });
  const body = requestBody([image("AQIDBA=="), image("BQYHCA==")]);
  for (const [provider, expectedImages] of [["one", 2], ["one", 1], ["two", 2], ["one", 1], ["two", 1]]) {
    assert.equal((await post(proxyPort, `/providers/${provider}/responses`, body, conversationHeaders())).status, 200);
    await new Promise((resolve) => setImmediate(resolve));
    const output = seen.at(-1).input[2].output;
    assert.equal(output.filter((item) => item.type === "input_image").length, expectedImages, provider);
  }
});

test("windowed Responses requests preserve first exposure and mark delivery only after completed SSE", async (t) => {
  const received = [];
  const store = fakeStore();
  const upstream = createHttpServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString());
      received.push({ body, acceptEncoding: request.headers["accept-encoding"] });
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(completed);
    });
  });
  const upstreamPort = await listen(upstream);
  const root = mkdtempSync(join(tmpdir(), "iwu-proxy-test-"));
  const proxy = createProxyServer({ upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}/v1`, store, dataDir: root, keepLatest: 1 });
  const proxyPort = await listen(proxy);
  t.after(async () => {
    await close(proxy);
    await close(upstream);
    rmSync(root, { recursive: true, force: true });
  });

  const first = requestBody([{ type: "input_text", text: "first" }, image("AQIDBA==")]);
  const firstResult = await post(proxyPort, "/v1/responses", first, conversationHeaders());
  assert.equal(firstResult.status, 200);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(store.records.size, 1);
  assert.equal(store.marks.length, 1, "a clean completed SSE confirms delivery");
  assert.equal(received[0].body.input[2].output.filter((item) => item.type === "input_image").length, 1);
  assert.equal(received[0].acceptEncoding, "identity");

  const second = {
    model: "synthetic", stream: true,
    input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "Synthetic request" }] },
      {
        type: "custom_tool_call", name: "exec", call_id: "view-batch-1",
        input: 'await tools.view_image("synthetic-0.png");\nawait tools.view_image("synthetic-1.png");',
      },
      { type: "custom_tool_call_output", call_id: "view-batch-1", output: [{ type: "input_text", text: "next page" }, image("AQIDBA=="), image("BQYHCA==")] },
    ],
  };
  const secondResult = await post(proxyPort, "/v1/responses", second, conversationHeaders());
  assert.equal(secondResult.status, 200);
  assert.equal(received[1].body.input.flatMap((item) => item.output ?? []).filter((item) => item.type === "input_image").length, 1);
  assert.equal(received[1].body.input.flatMap((item) => item.output ?? []).filter((item) => item.type === "input_text").length, 2);
  assert.equal(received[1].acceptEncoding, "identity");
  assert.equal(store.marks.length, 2);
});

test("HTTP errors and failed or truncated Responses events never confirm image delivery", async (t) => {
  let mode = "http-error";
  const store = fakeStore();
  const upstream = createHttpServer((request, response) => {
    request.resume();
    request.on("end", () => {
      if (mode === "http-error") {
        response.writeHead(500, { "content-type": "text/event-stream" });
        response.end(completed);
      } else if (mode === "failed-event") {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(failed);
      } else {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end('data: {"type":"response.completed","response":{"status":"completed"}}');
      }
    });
  });
  const upstreamPort = await listen(upstream);
  const root = mkdtempSync(join(tmpdir(), "iwu-proxy-fail-test-"));
  const proxy = createProxyServer({ upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}/v1`, store, dataDir: root, keepLatest: 1 });
  const proxyPort = await listen(proxy);
  t.after(async () => {
    await close(proxy);
    await close(upstream);
    rmSync(root, { recursive: true, force: true });
  });

  const body = requestBody([image("AQIDBA==")]);
  assert.equal((await post(proxyPort, "/v1/responses", body, conversationHeaders())).status, 500);
  mode = "failed-event";
  assert.equal((await post(proxyPort, "/v1/responses", body, conversationHeaders())).status, 200);
  mode = "truncated-event";
  assert.equal((await post(proxyPort, "/v1/responses", body, conversationHeaders())).status, 200);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(store.marks.length, 0);
});

test("proxy rejects non-loopback binding and oversized inspected requests", async (t) => {
  assert.throws(() => createProxyServer({ upstreamBaseUrl: "https://api.example/v1", host: "0.0.0.0" }), /loopback/);
  const guarded = createProxyServer({ upstreamBaseUrl: "https://api.example/v1", store: fakeStore() });
  assert.throws(() => guarded.listen(0, "0.0.0.0"), /loopback/);
  assert.throws(() => guarded.listen({ port: 0, host: "::" }), /loopback/);

  const upstream = createHttpServer((_request, response) => response.end("unexpected"));
  const upstreamPort = await listen(upstream);
  const proxy = createProxyServer({ upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}/v1`, store: fakeStore(), maxRequestBytes: 8 });
  const proxyPort = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });
  const result = await post(proxyPort, "/v1/responses", requestBody([image("AQIDBA==")]), conversationHeaders());
  assert.equal(result.status, 413);
});

test("streamed upstream responses preserve status, end-to-end headers, cookies, and body bytes", async (t) => {
  const expected = Buffer.from([0, 1, 2, 3, 255, 128, 64]);
  const upstream = createHttpServer((_request, response) => {
    response.writeHead(206, {
      "content-type": "application/octet-stream",
      "content-length": expected.length,
      "cache-control": "private, max-age=7",
      "set-cookie": ["one=1; HttpOnly", "two=2; Secure"],
      "x-provider-trace": "trace-123",
      connection: "close",
    });
    response.write(expected.subarray(0, 3));
    setImmediate(() => response.end(expected.subarray(3)));
  });
  const upstreamPort = await listen(upstream);
  const proxy = createProxyServer({ upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}/v1`, store: fakeStore() });
  const proxyPort = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });

  const result = await post(proxyPort, "/v1/files/file-1/content", {}, { authorization: "Bearer passthrough" });
  assert.equal(result.status, 206);
  assert.equal(result.headers["content-type"], "application/octet-stream");
  assert.equal(result.headers["content-length"], String(expected.length));
  assert.equal(result.headers["cache-control"], "private, max-age=7");
  assert.deepEqual(result.headers["set-cookie"], ["one=1; HttpOnly", "two=2; Secure"]);
  assert.equal(result.headers["x-provider-trace"], "trace-123");
  assert.deepEqual(result.body, expected);
});

test("chunked requests are size-limited and aborted Responses uploads never reach upstream", async (t) => {
  let upstreamRequests = 0;
  const upstream = createHttpServer((request, response) => {
    upstreamRequests++;
    request.resume();
    request.on("end", () => response.end("ok"));
  });
  const upstreamPort = await listen(upstream);
  const proxy = createProxyServer({ upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}/v1`, store: fakeStore(), maxRequestBytes: 16 });
  const proxyPort = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });

  const oversized = await new Promise((resolve, reject) => {
    const request = httpRequest({ host: "127.0.0.1", port: proxyPort, path: "/v1/chat/completions", method: "POST", headers: { "transfer-encoding": "chunked" } }, (response) => {
      response.resume();
      response.once("end", () => resolve(response.statusCode));
    });
    request.once("error", reject);
    request.write("123456789");
    request.end("123456789");
  });
  assert.equal(oversized, 413);
  assert.equal(upstreamRequests, 0, "the overflow chunk is not forwarded");

  await new Promise((resolve) => {
    const request = httpRequest({
      host: "127.0.0.1", port: proxyPort, path: "/v1/responses", method: "POST",
      headers: { "content-type": "application/json", "content-length": 100 },
    });
    request.once("error", resolve);
    request.once("close", resolve);
    request.write('{"input":');
    setTimeout(() => request.destroy(), 10);
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(upstreamRequests, 0, "an incomplete request body is never sent upstream");
});

test("an idle upstream is timed out and surfaced as a gateway error", async (t) => {
  const upstream = createHttpServer((request) => request.resume());
  const upstreamPort = await listen(upstream);
  const proxy = createProxyServer({ upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}/v1`, store: fakeStore(), upstreamTimeoutMs: 30 });
  const proxyPort = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });

  const result = await post(proxyPort, "/v1/models", {});
  assert.equal(result.status, 502);
});

test("proxy shutdown closes active responses after a bounded grace period and is idempotent", async (t) => {
  const upstream = createHttpServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("data: still-open\n\n");
    });
  });
  const upstreamPort = await listen(upstream);
  const proxy = createProxyServer({ upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}/v1`, store: fakeStore() });
  const proxyPort = await listen(proxy);
  let clientRequest;
  t.after(async () => {
    clientRequest?.destroy();
    await close(proxy);
    await close(upstream);
  });

  const firstChunk = new Promise((resolve, reject) => {
    clientRequest = httpRequest({ host: "127.0.0.1", port: proxyPort, path: "/v1/models", method: "POST" }, (response) => {
      response.once("data", resolve);
      response.once("error", reject);
    });
    clientRequest.once("error", reject);
    clientRequest.end("{}");
  });
  await firstChunk;

  const shutdown = closeProxyServer(proxy, { graceMs: 25 });
  assert.strictEqual(closeProxyServer(proxy, { graceMs: 0 }), shutdown, "repeated shutdown requests share one close operation");
  let timeout;
  await Promise.race([
    shutdown,
    new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("proxy shutdown exceeded its deadline")), 1_000); }),
  ]);
  clearTimeout(timeout);
  assert.equal(proxy.listening, false);
});
