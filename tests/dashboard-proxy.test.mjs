import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import test from "node:test";
import { closeProxyServer, createProxyServer } from "../src/proxy.mjs";
import { ImageStore } from "../src/store.mjs";

const ROOT = "/__iwu/dashboard";
const COMPLETE = 'data: {"type":"response.completed","response":{"id":"synthetic-response","status":"completed"}}\n\n';
const CONVERSATION = { "x-codex-turn-metadata": JSON.stringify({ thread_id: "dashboard-integration-chat", turn_id: "dashboard-integration-turn" }) };

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function http(port, path, { method = "GET", body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const bytes = body === undefined || Buffer.isBuffer(body) ? body : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    const request = httpRequest({ hostname: "127.0.0.1", port, path, method, agent: false, headers: {
      ...(bytes ? { "content-type": "application/json", "content-length": bytes.length } : {}), ...headers,
    } }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.once("error", reject);
      response.once("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: response.statusCode, text, json, headers: response.headers });
      });
    });
    request.once("error", reject);
    request.setTimeout(5000, () => request.destroy(new Error("Integration request timed out")));
    request.end(bytes);
  });
}

async function disconnectAfterCompletion(state, payload) {
  let upstream;
  state.replies.push({
    stream(response) {
      upstream = response;
      response.write(COMPLETE);
    },
  });
  const bytes = Buffer.from(JSON.stringify(payload));
  const signal = AbortSignal.timeout(5000);
  const request = httpRequest({
    hostname: "127.0.0.1", port: state.port, path: "/v1/responses", method: "POST", agent: false, signal,
    headers: { "content-type": "application/json", "content-length": bytes.length, ...CONVERSATION },
  });
  const proxied = once(state.proxy, "request", { signal });
  const incoming = once(request, "response");
  request.end(bytes);
  const [[, downstream], [response]] = await Promise.all([proxied, incoming]);
  const closed = once(downstream, "close", { signal });
  let event = "";
  for await (const chunk of response) {
    event += chunk;
    if (event.includes("\n\n")) break; // Exiting the iterator destroys the client stream.
  }
  assert.equal(event, COMPLETE);
  await closed;
  assert.equal(downstream.writableFinished, false, "proxy must see the client leave before EOF");
  assert.equal(upstream.destroyed, false);
  return upstream;
}

async function fixture(t, { proxyToken = null, badDashboardToken, upstreamPath = "/v1", maxRequestBytes } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "iwu-dashboard-proxy-"));
  const received = [];
  const replies = [];
  let proxy;
  let port;
  const upstream = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.once("end", () => {
      const raw = Buffer.concat(chunks);
      const body = request.headers["content-encoding"] ? undefined : JSON.parse(raw.toString("utf8"));
      received.push({ url: request.url, headers: request.headers, raw, body });
      const reply = replies.shift() ?? {};
      response.writeHead(reply.status ?? 200, { "content-type": reply.type ?? "text/event-stream" });
      if (reply.stream) reply.stream(response);
      else response.end(reply.body ?? COMPLETE);
    });
  });
  t.after(async () => {
    if (proxy) await closeProxyServer(proxy, { graceMs: 100 });
    upstream.closeAllConnections();
    if (upstream.listening) await new Promise((resolve) => upstream.close(resolve));
    rmSync(dataDir, { recursive: true, force: true });
  });
  const upstreamPort = await listen(upstream);
  if (badDashboardToken !== undefined) writeFileSync(join(dataDir, "dashboard-token"), badDashboardToken);
  const start = async () => {
    proxy = createProxyServer({ port: 0, dashboard: true, dataDir, keepLatest: 1, upstreamTimeoutMs: 10_000, proxyToken,
      upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}${upstreamPath}`, maxRequestBytes,
      status: { application: "codex-image-window", version: "0.3.2", followingConfig: true } });
    port = await listen(proxy);
  };
  await start();
  const token = () => readFileSync(join(dataDir, "dashboard-token"), "utf8").trim();
  const api = (path = "api", body) => http(port, `${ROOT}/${path}`, { method: body === undefined ? "GET" : "POST", body,
    headers: { "x-iwu-dashboard-token": token() } });
  return {
    dataDir, received, replies, token, api,
    get port() { return port; },
    get proxy() { return proxy; },
    request: (body, headers = {}) => http(port, upstreamPath === "/v1" ? "/v1/responses" : "/responses", { method: "POST", body, headers: {
      ...CONVERSATION, ...(proxyToken ? { "x-iwu-proxy-token": proxyToken } : {}), ...headers,
    } }),
    async settled(totalRequests) {
      const deadline = Date.now() + 2000;
      let snapshot;
      do {
        const response = await api();
        assert.equal(response.status, 200);
        snapshot = response.json;
        if (snapshot.metrics.totalRequests === totalRequests && snapshot.metrics.inFlight === 0) return snapshot;
        await delay(5);
      } while (Date.now() < deadline);
      assert.fail(`Request metrics did not settle: ${JSON.stringify(snapshot.metrics)}`);
    },
    async restart() { await closeProxyServer(proxy, { graceMs: 100 }); await start(); },
  };
}

function image(index) {
  // Valid uncompressed 32 x 32 BMPs give a measurable payload without fixtures or dependencies.
  const bytes = Buffer.alloc(54 + 32 * 32 * 3, (index + 1) * 40);
  bytes.fill(0, 0, 54);
  bytes.write("BM");
  bytes.writeUInt32LE(bytes.length, 2);
  bytes.writeUInt32LE(54, 10);
  bytes.writeUInt32LE(40, 14);
  bytes.writeInt32LE(32, 18);
  bytes.writeInt32LE(32, 22);
  bytes.writeUInt16LE(1, 26);
  bytes.writeUInt16LE(24, 28);
  bytes.writeUInt32LE(bytes.length - 54, 34);
  return { type: "input_image", image_url: `data:image/bmp;base64,${bytes.toString("base64")}` };
}

function body(count = 3, stream = true) {
  return { model: "synthetic-dashboard-model", stream, input: [
    { type: "message", role: "user", content: [{ type: "input_text", text: "Private prompt for a local integration test" }] },
    { type: "custom_tool_call", name: "exec", call_id: "dashboard-image-batch",
      input: Array.from({ length: count }, (_, index) => `await tools.view_image("synthetic-${index}.bmp");`).join("\n") },
    { type: "custom_tool_call_output", call_id: "dashboard-image-batch", output: Array.from({ length: count }, (_, index) => image(index)) },
  ] };
}

function sentImages(request) { return request.body.input[2].output.filter((item) => item.type === "input_image"); }

function nextTurn(turnId, threadId = "dashboard-integration-chat") {
  return { "x-codex-turn-metadata": JSON.stringify({ thread_id: threadId, turn_id: turnId }) };
}

test("follow-ups reuse confirmed images across restarts and roll the same window into the next turn", async (t) => {
  const state = await fixture(t);
  const original = body();
  await state.request(original);
  await state.settled(1);
  await state.restart();
  const followUp = { ...original, input: [...original.input, { type: "message", role: "user", content: [image(4)] }] };
  await state.request(followUp, nextTurn("second"));
  const snapshot = await state.settled(1);
  assert.equal(snapshot.recentRequests[0].omitted, 2);
  assert.equal(snapshot.recentRequests[0].firstExposure, 0);
  assert.deepEqual(sentImages(state.received[1]), [image(2)]);
  assert.deepEqual(state.received[1].body.input.at(-1), followUp.input.at(-1));
  const store = new ImageStore(join(state.dataDir, "store"));
  const firstId = state.received[1].body.input[2].output[0].text.match(/IWU-[a-f0-9]{64}/)[0];
  assert.deepEqual(store.getById(firstId).bytes, Buffer.from(image(0).image_url.split(",")[1], "base64"));
  followUp.input.push(...body(2).input.slice(1).map((item) => ({ ...item, call_id: "second-batch" })));
  await state.request(followUp, nextTurn("second"));
  const mixed = await state.settled(2);
  assert.equal(mixed.recentRequests[0].firstExposure, 2);
  assert.equal(mixed.recentRequests[0].omitted, 3);
  assert.equal(sentImages(state.received[2]).length, 0);
  assert.deepEqual(state.received[2].body.input.at(-1).output, [image(0), image(1)]);
  followUp.input.push({ type: "message", role: "user", content: "another question" });
  await state.request(followUp, nextTurn("third"));
  const third = await state.settled(3);
  assert.equal(third.recentRequests[0].omitted, 4);
  assert.deepEqual(state.received[3].body.input.at(-2).output.at(-1), image(1));
});

test("failed delivery, changed threads and reused current call IDs cannot borrow historical receipts", async (t) => {
  const state = await fixture(t);
  const original = body();
  state.replies.push({ status: 502 });
  await state.request(original);
  await state.settled(1);
  const followUp = { ...original, input: [...original.input, { type: "message", role: "user", content: "retry" }] };
  await state.request(followUp, nextTurn("second"));
  assert.equal((await state.settled(2)).recentRequests[0].firstExposure, 3);
  assert.deepEqual(state.received[1].body, followUp);
  await state.request(followUp, nextTurn("third"));
  assert.equal((await state.settled(3)).recentRequests[0].omitted, 2);
  await state.request(followUp, nextTurn("fourth", "another-thread"));
  await state.request(original, nextTurn("fifth"));
  await state.settled(5);
  assert.deepEqual(state.received[3].body, followUp);
  assert.deepEqual(state.received[4].body, original);
});

test("zstd follow-ups keep receipts isolated by route and upstream URL", async (t) => {
  const state = await fixture(t);
  const payload = body();
  await state.request(payload);
  await state.settled(1);
  payload.input.push({ type: "message", role: "user", content: "continue" });
  const raw = zstdCompressSync(JSON.stringify(payload));
  const [route] = state.proxy.iwu.routes;
  for (const [index, destination] of [
    { ...route, id: "different-route" }, { ...route, upstreamBaseUrl: route.upstreamBaseUrl + "/another" }, route,
  ].entries()) {
    state.proxy.iwu.updateRoutes([destination]);
    await state.request(raw, { ...nextTurn("retry-" + index), "content-encoding": "zstd" });
    const snapshot = await state.settled(index + 2);
    assert.equal(snapshot.recentRequests[0].omitted, index === 2 ? 2 : 0);
    if (index < 2) assert.deepEqual(state.received.at(-1).raw, raw);
  }
  const forwarded = JSON.parse(zstdDecompressSync(state.received.at(-1).raw));
  assert.deepEqual(sentImages({ body: forwarded }), [image(2)]);
});

test("turn boundaries reject split pairs, duplicate IDs, stale readers and reversed outputs", async (t) => {
  const state = await fixture(t);
  const [user, call, output] = body().input;
  const define = { ...call, call_id: "define", input: 'store("show", "async()=>image(await tools.view_image({path}))")' };
  const run = { ...call, input: 'await eval(load("show"))()' };
  for (const [index, input] of [
    [user, call, user, output], [user, output, call, user], [user, call, output, user, call, output],
    [user, define, user, run, { ...output, output: [image(0)] }, user],
  ].entries()) {
    await state.request({ input });
    const snapshot = await state.settled(index + 1);
    assert.equal(snapshot.recentRequests[0].candidates, 0);
    assert.deepEqual(state.received.at(-1).body.input, input);
  }
});

test("dashboard and real image storage measure first exposure and repeated-image omission over HTTP", async (t) => {
  const state = await fixture(t);
  const payload = body();
  assert.equal((await state.request(payload)).status, 200);
  const first = await state.settled(1);
  assert.equal(sentImages(state.received[0]).length, 3);
  assert.equal(first.metrics.firstExposure, 3);
  assert.equal(first.metrics.omittedImages, 0);
  assert.equal(first.metrics.completedRequests, 1);
  assert.equal(first.metrics.beforeBytes, state.received[0].raw.length);
  assert.equal(first.metrics.afterBytes, state.received[0].raw.length);
  assert.equal((await state.request(payload)).status, 200);
  const second = await state.settled(2);
  assert.equal(sentImages(state.received[1]).length, 1);
  assert.deepEqual(sentImages(state.received[1])[0], payload.input[2].output[2]);
  assert.equal(second.metrics.firstExposure, 3);
  assert.equal(second.metrics.omittedImages, 2);
  assert.equal(second.metrics.analyzedRequests, 2);
  assert.equal(second.metrics.completedRequests, 2);
  assert.equal(second.metrics.failedRequests, 0);
  assert.equal(second.metrics.beforeBytes, Buffer.byteLength(JSON.stringify(payload)) * 2);
  assert.equal(second.metrics.afterBytes, state.received.reduce((sum, item) => sum + item.raw.length, 0));
  assert.equal(second.metrics.savedBytes, second.metrics.beforeBytes - second.metrics.afterBytes);
  assert.equal(second.metrics.savedBytes > 0, true);
  assert.equal(second.recentRequests[0].omitted, 2);
  assert.equal(second.recentRequests[0].reason, "window-applied");
  assert.equal(second.lastError, null);
  const store = new ImageStore(join(state.dataDir, "store"));
  const omitted = state.received[1].body.input[2].output.filter((item) => item.type === "input_text");
  assert.equal(omitted.length, 2);
  for (let index = 0; index < omitted.length; index++) {
    const id = omitted[index].text.match(/IWU-[a-f0-9]{64}/)[0];
    const original = store.getById(id);
    assert.equal(original.mimeType, "image/bmp");
    assert.deepEqual(original.bytes, Buffer.from(payload.input[2].output[index].image_url.split(",")[1], "base64"));
    assert.equal(JSON.stringify(second).includes(id), false);
  }
  assert.equal(JSON.stringify(second).includes("Private prompt"), false);
});

test("the dashboard counts pages from a saved exec loop across successive requests", async (t) => {
  const state = await fixture(t);
  assert.equal((await state.api("config", { keepLatest: 5 })).status, 200);
  const payload = body();
  payload.input.length = 1;
  const define = 'store("pages", `async files=>{for(const path of files) image(await tools.view_image({path}))}`)\n';
  let total = 0;
  let rawBytes = 0;
  let snapshot;
  for (const [index, count] of [4, 4, 4, 5].entries()) {
    const call_id = "read-" + index;
    const input = (index === 0 ? define : "") + 'await eval(load("pages"))(files)';
    const output = Array.from({ length: count }, () => image(total++));
    payload.input.push({ type: "custom_tool_call", name: "exec", call_id, input },
      { type: "custom_tool_call_output", call_id, output });
    rawBytes += Buffer.byteLength(JSON.stringify(payload));
    assert.equal((await state.request(payload)).status, 200);
    snapshot = await state.settled(index + 1);
    const latest = snapshot.recentRequests[0];
    assert.equal(latest.candidates, total);
    assert.equal(latest.firstExposure, count);
    assert.equal(latest.omitted, Math.max(0, total - 5));
    const sent = state.received[index].body.input.flatMap((item) => item.output ?? []);
    assert.deepEqual(sent.filter((item) => item.type === "input_image"),
      payload.input.flatMap((item) => item.output ?? []).slice(-5));
  }
  assert.equal(snapshot.metrics.completedRequests, 4);
  assert.equal(snapshot.metrics.omittedImages, 22);
  assert.equal(snapshot.metrics.firstExposure, 17);
  assert.equal(snapshot.metrics.savedBytes, rawBytes - state.received.reduce((n, item) => n + item.raw.length, 0));
  assert.ok(snapshot.metrics.savedBytes > 0);
});

test("a client close after response.completed drains upstream EOF before confirming image delivery", async (t) => {
  const state = await fixture(t);
  const markDelivered = t.mock.method(ImageStore.prototype, "markDelivered");
  const payload = body(3);
  const upstream = await disconnectAfterCompletion(state, payload);
  await delay(1200);
  const pending = (await state.api()).json;
  assert.equal(pending.metrics.inFlight, 1, "the request must still be draining until upstream EOF");
  assert.equal(pending.metrics.completedRequests, 0);
  assert.equal(markDelivered.mock.callCount(), 0);
  assert.equal(upstream.destroyed, false);
  upstream.end();
  const first = await state.settled(1);
  assert.equal(first.metrics.completedRequests, 1);
  assert.equal(first.metrics.failedRequests, 0);
  assert.equal(first.metrics.inFlight, 0);
  assert.equal(first.lastError, null);

  assert.equal((await state.request(payload)).status, 200);
  const second = await state.settled(2);
  assert.equal(sentImages(state.received[1]).length, 1);
  assert.equal(second.recentRequests[0].firstExposure, 0);
  assert.equal(second.metrics.completedRequests, 2);
  assert.equal(second.metrics.failedRequests, 0);
});

test("a late response.failed after a client close releases the open upstream without confirming delivery", async (t) => {
  const state = await fixture(t);
  const markDelivered = t.mock.method(ImageStore.prototype, "markDelivered");
  const payload = body(3);
  const upstream = await disconnectAfterCompletion(state, payload);
  await delay(50);
  assert.equal((await state.api()).json.metrics.inFlight, 1);
  const closed = once(upstream.socket, "close", { signal: AbortSignal.timeout(1000) });
  upstream.write('data: {"type":"response.failed","response":{"id":"synthetic-response","status":"failed"}}\n\n');
  await closed;
  assert.equal(upstream.writableEnded, false, "the proxy must close the socket without waiting for upstream EOF");
  const first = await state.settled(1);
  assert.equal(first.lastError.code, "response-failed-or-incomplete");
  assert.equal(first.metrics.failedRequests, 1);
  assert.equal(first.metrics.completedRequests, 0);
  assert.equal(markDelivered.mock.callCount(), 0);

  assert.equal((await state.request(payload)).status, 200);
  const second = await state.settled(2);
  assert.equal(sentImages(state.received[1]).length, 3);
  assert.equal(second.recentRequests[0].firstExposure, 3);
});

test("zstd Codex requests preserve the first frame, omit only delivered images and count compressed bytes", async (t) => {
  const state = await fixture(t, { upstreamPath: "/backend-api/codex" });
  const headers = { "content-encoding": "zstd" };
  const payload = body(2);
  // Give the BMPs nonuniform pixels so replacing them also saves bytes after compression.
  for (const item of payload.input[2].output) {
    const bytes = Buffer.from(item.image_url.split(",")[1], "base64");
    for (let i = 54; i < bytes.length; i++) bytes[i] ^= (i * i) >>> 5;
    item.image_url = `data:image/bmp;base64,${bytes.toString("base64")}`;
  }
  const first = zstdCompressSync(JSON.stringify(payload, null, 2));
  assert.equal((await state.request(first, headers)).status, 200);
  const initial = await state.settled(1);
  assert.deepEqual(state.received[0].raw, first, "unmodified input must keep the original compressed frame");
  assert.equal(initial.metrics.completedRequests, 1);
  assert.equal(initial.metrics.firstExposure, 2);
  assert.equal(initial.metrics.omittedImages, 0);
  const latest = image(2);
  payload.input.push(
    { type: "function_call", name: "view_image", call_id: "later-image" },
    { type: "function_call_output", call_id: "later-image", output: [latest] },
  );
  const second = zstdCompressSync(JSON.stringify(payload));
  assert.equal((await state.request(second, headers)).status, 200);
  const { metrics, recentRequests } = await state.settled(2);
  for (const request of state.received) {
    assert.equal(request.url, "/backend-api/codex/responses");
    assert.equal(request.headers["content-encoding"], "zstd");
    assert.equal(Number(request.headers["content-length"]), request.raw.length);
  }
  const forwarded = state.received[1].raw;
  const decoded = JSON.parse(zstdDecompressSync(forwarded).toString("utf8"));
  assert.equal(decoded.input[2].output.length, 2);
  for (const item of decoded.input[2].output) {
    assert.equal(item.type, "input_text");
    assert.match(item.text, /IWU-[a-f0-9]{64}/);
  }
  assert.deepEqual(decoded.input[4].output, [latest]);
  assert.equal(metrics.analyzedRequests, 2);
  assert.equal(metrics.completedRequests, 2);
  assert.equal(metrics.omittedImages, 2);
  assert.equal(recentRequests[0].firstExposure, 1);
  assert.equal(metrics.beforeBytes, first.length + second.length);
  assert.equal(metrics.afterBytes, first.length + forwarded.length);
  assert.equal(metrics.savedBytes, second.length - forwarded.length);
  assert.ok(metrics.savedBytes > 0);
});

test("zstd requests exceeding the decoded size limit stop before reaching the upstream", async (t) => {
  const maxRequestBytes = 1024;
  const state = await fixture(t, { upstreamPath: "/backend-api/codex", maxRequestBytes });
  const json = JSON.stringify(body());
  const frame = zstdCompressSync(json);
  assert.ok(frame.length < maxRequestBytes && Buffer.byteLength(json) > maxRequestBytes);
  assert.equal((await state.request(frame, { "content-encoding": "zstd" })).status, 413);
  const { metrics } = await state.settled(1);
  assert.equal(state.received.length, 0);
  assert.equal(metrics.completedRequests, 0);
  assert.equal(metrics.failedRequests, 1);
});

test("invalid zstd is forwarded intact without treating the underlying bytes as delivered images", async (t) => {
  const state = await fixture(t, { upstreamPath: "/backend-api/codex" });
  const headers = { "content-encoding": "zstd" };
  const invalid = Buffer.from(JSON.stringify(body(2)));
  assert.equal((await state.request(invalid, headers)).status, 200);
  const first = await state.settled(1);
  assert.deepEqual(state.received[0].raw, invalid);
  assert.equal(state.received[0].headers["content-encoding"], "zstd");
  assert.equal(first.metrics.firstExposure, 0);
  assert.equal((await state.request(zstdCompressSync(invalid), headers)).status, 200);
  const second = await state.settled(2);
  assert.equal(second.recentRequests[0].firstExposure, 2);
  assert.equal(second.metrics.omittedImages, 0);
  assert.deepEqual(zstdDecompressSync(state.received[1].raw), invalid);
});

test("dashboard configuration affects subsequent requests and survives a proxy restart with cached images", async (t) => {
  const state = await fixture(t);
  const payload = body();
  await state.request(payload); await state.settled(1);
  await state.request(payload); await state.settled(2);
  assert.equal(sentImages(state.received.at(-1)).length, 1);
  const changed = await state.api("config", { keepLatest: 2 });
  assert.equal(changed.status, 200);
  assert.equal(changed.json.settings.keepLatest, 2);
  assert.equal(changed.json.metrics.totalRequests, 2);
  await state.request(payload);
  const windowed = await state.settled(3);
  assert.equal(sentImages(state.received.at(-1)).length, 2);
  assert.equal(windowed.recentRequests[0].omitted, 1);
  assert.equal((await state.api("config", { enabled: false, upstreamTimeoutMs: 2500 })).status, 200);
  await state.request(payload);
  const disabled = await state.settled(4);
  assert.equal(sentImages(state.received.at(-1)).length, 3);
  assert.equal(state.received.at(-1).raw.toString(), JSON.stringify(payload));
  assert.equal(disabled.recentRequests[0].savedBytes, 0);
  assert.equal(disabled.recentRequests[0].reason, "window-disabled");
  const token = state.token();
  await state.restart();
  assert.equal(state.token(), token);
  const restarted = (await state.api()).json;
  assert.deepEqual(restarted.settings, { enabled: false, keepLatest: 2, upstreamTimeoutMs: 2500 });
  assert.equal(restarted.metrics.totalRequests, 0);
  assert.equal(state.proxy.iwu.upstreamTimeoutMs, 2500);
  await state.request(payload); await state.settled(1);
  assert.equal(sentImages(state.received.at(-1)).length, 3);
  assert.equal((await state.api("config", { enabled: true })).status, 200);
  await state.request(payload);
  const enabled = await state.settled(2);
  assert.equal(sentImages(state.received.at(-1)).length, 2);
  assert.equal(enabled.recentRequests[0].firstExposure, 0, "confirmed image delivery survives restart");
  assert.equal(enabled.settings.keepLatest, 2);
  assert.equal(enabled.settings.upstreamTimeoutMs, 2500);
});

test("failed SSE and HTTP 500 responses produce sanitized dashboard errors without confirming image delivery", async (t) => {
  const state = await fixture(t);
  const secret = "private-upstream-message Bearer synthetic-secret https://private.invalid";
  const payload = body();
  state.replies.push({ body: `data: ${JSON.stringify({ type: "response.failed", response: { status: "failed", error: { message: secret } } })}\n\n` });
  const failed = await state.request(payload, { authorization: "Bearer synthetic-secret" });
  assert.equal(failed.status, 200);
  assert.equal(failed.text.includes(secret), true, "the upstream response itself remains intact");
  const sse = await state.settled(1);
  assert.equal(sse.lastError.code, "response-failed-or-incomplete");
  assert.equal(sse.metrics.failedRequests, 1);
  assert.equal(sse.metrics.completedRequests, 0);
  state.replies.push({ status: 500, type: "application/json", body: JSON.stringify({ error: { message: secret } }) });
  assert.equal((await state.request(payload)).status, 500);
  const failure = await state.settled(2);
  assert.equal(failure.lastError.code, "upstream-http-500");
  assert.equal(failure.metrics.failedRequests, 2);
  assert.equal(failure.errors.length, 2);
  assert.equal(failure.recentRequests[0].status, 500);
  assert.equal(sentImages(state.received[1]).length, 3);
  assert.equal(failure.metrics.firstExposure, 6);
  assert.equal(JSON.stringify(failure).includes(secret), false);
  assert.equal(JSON.stringify(failure).includes("synthetic-secret"), false);
  assert.equal(JSON.stringify(failure).includes("private.invalid"), false);
  assert.equal((await state.api("ack", {})).json.lastError, null);
  await state.request(payload);
  const recovered = await state.settled(3);
  assert.equal(sentImages(state.received[2]).length, 3);
  assert.equal(recovered.metrics.completedRequests, 1);
  assert.equal(recovered.lastError, null);
  await state.request(payload); await state.settled(4);
  assert.equal(sentImages(state.received[3]).length, 1);
});

test("successful non-streaming JSON responses do not produce false dashboard errors or SSE completion claims", async (t) => {
  const state = await fixture(t);
  const payload = body(2, false);
  const answer = { id: "synthetic-json-response", status: "completed", output: [] };
  for (let index = 1; index <= 2; index++) {
    state.replies.push({ type: "application/json", body: JSON.stringify(answer) });
    const result = await state.request(payload);
    assert.equal(result.status, 200);
    assert.deepEqual(result.json, answer);
    const snapshot = await state.settled(index);
    assert.equal(snapshot.metrics.failedRequests, 0);
    assert.equal(snapshot.metrics.completedRequests, 0);
    assert.deepEqual(snapshot.errors, []);
    assert.equal(snapshot.lastError, null);
    assert.equal(snapshot.recentRequests[0].status, 200);
    assert.equal(snapshot.recentRequests[0].error, null);
    assert.equal(sentImages(state.received.at(-1)).length, 2);
  }
});

test("dashboard credentials stay local while API authorization reaches the upstream", async (t) => {
  const state = await fixture(t, { proxyToken: "local-proxy-integration-secret" });
  assert.equal((await state.api()).status, 200);
  assert.equal((await state.api("config", { keepLatest: 2 })).status, 200);
  assert.equal(state.received.length, 0, "dashboard endpoints must not reach the upstream");
  const result = await state.request(body(), { "x-iwu-dashboard-token": state.token(), authorization: "Bearer synthetic-api-credential" });
  assert.equal(result.status, 200);
  const snapshot = await state.settled(1);
  assert.equal(state.received[0].headers.authorization, "Bearer synthetic-api-credential");
  assert.equal(state.received[0].headers["x-iwu-dashboard-token"], undefined);
  assert.equal(state.received[0].headers["x-iwu-proxy-token"], undefined);
  assert.equal(JSON.stringify(snapshot).includes(state.token()), false);
  assert.equal(JSON.stringify(snapshot).includes("synthetic-api-credential"), false);
});

test("a corrupt dashboard token leaves image proxy requests working and dashboard routes return local 503", async (t) => {
  const privateTokenContents = "invalid-token-private-contents";
  const state = await fixture(t, { badDashboardToken: privateTokenContents });
  assert.equal(state.proxy.iwu.dashboard, null);
  assert.equal(state.proxy.iwu.dashboardError, "dashboard-token-unavailable");
  for (const path of [ROOT, `${ROOT}/api`, `${ROOT}/unknown`]) {
    const result = await http(state.port, path);
    assert.equal(result.status, 503);
    assert.equal(result.text.includes("dashboard-token-unavailable"), true);
    assert.equal(result.text.includes(privateTokenContents), false);
    assert.equal(result.text.includes(state.dataDir), false);
  }
  assert.equal((await state.api("config", { enabled: false })).status, 503);
  const status = await http(state.port, "/__iwu/status");
  assert.equal(status.status, 200);
  assert.equal(status.json.dashboard, false);
  assert.equal(status.json.dashboardError, "dashboard-token-unavailable");
  assert.equal(state.received.length, 0);
  const payload = body();
  assert.equal((await state.request(payload)).status, 200);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await state.request(payload)).status, 200);
  assert.equal(sentImages(state.received[0]).length, 3);
  assert.equal(sentImages(state.received[1]).length, 1);
  assert.equal(readFileSync(join(state.dataDir, "dashboard-token"), "utf8"), privateTokenContents);
});
