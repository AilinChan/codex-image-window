import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createDashboardClient } from "../src/dashboard-client.mjs";

const TOKEN = "b".repeat(64);
const AT = "2026-12-12T12:34:56.000Z";
function snapshot() {
  return { status: { application: "codex-image-window", version: "0.3.1", pid: 123, routeCount: 1, followingConfig: true },
    settings: { enabled: true, keepLatest: 5, upstreamTimeoutMs: 300_000 },
    metrics: { totalRequests: 1, inFlight: 0, failedRequests: 0, completedRequests: 1, analyzedRequests: 1,
      beforeBytes: 100, afterBytes: 150, savedBytes: -50, candidates: 2, omittedImages: 1, firstExposure: 1 },
    recentRequests: [{ startedAt: AT, status: 200, completed: true, error: null, durationMs: 20, beforeBytes: 100,
      afterBytes: 150, savedBytes: -50, candidates: 2, omitted: 1, firstExposure: 1, reason: "window-applied" }],
    errors: [], lastError: null, startedAt: AT, metricsSince: AT };
}

async function service(t, handler) {
  const dataDir = mkdtempSync(join(tmpdir(), "iwu-dashboard-client-"));
  writeFileSync(join(dataDir, "dashboard-token"), TOKEN);
  const seen = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.once("end", () => {
      seen.push({ method: request.method, path: request.url, host: request.headers.host,
        token: request.headers["x-iwu-dashboard-token"], body: Buffer.concat(chunks).toString() });
      if (handler) handler(request, response);
      else { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify(snapshot())); }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); rmSync(dataDir, { recursive: true, force: true }); });
  return { dataDir, port, seen, client: createDashboardClient({ dataDir, port, env: {} }) };
}

test("dashboard client uses fixed loopback paths and keeps credentials out of returned state", async (t) => {
  const state = await service(t);
  assert.deepEqual(await state.client.read(), snapshot());
  await state.client.configure({ enabled: false, keepLatest: 7 });
  await state.client.reset();
  await state.client.ack();
  assert.deepEqual(state.seen.map((item) => [item.method, item.path]), [
    ["GET", "/__iwu/dashboard/api"], ["POST", "/__iwu/dashboard/config"],
    ["POST", "/__iwu/dashboard/reset"], ["POST", "/__iwu/dashboard/ack"],
  ]);
  for (const item of state.seen) { assert.equal(item.host, `127.0.0.1:${state.port}`); assert.equal(item.token, TOKEN); }
  assert.deepEqual(JSON.parse(state.seen[1].body), { enabled: false, keepLatest: 7 });
  assert.equal(state.seen[0].body, "");
  assert.equal(JSON.stringify(await state.client.read()).includes(TOKEN), false);
});

test("dashboard client rejects arbitrary configuration fields and values before sending requests", async (t) => {
  const state = await service(t);
  for (const update of [null, [], { enabled: "false" }, { keepLatest: 0 }, { keepLatest: 101 },
    { upstreamTimeoutMs: 999 }, { upstreamTimeoutMs: 1_800_001 }, { url: "https://example.invalid" }, { token: TOKEN }]) {
    await assert.rejects(state.client.configure(update), { code: "invalid-settings" });
  }
  assert.equal(state.seen.length, 0);
});

test("dashboard client bounds token reads and rejects invalid port configuration without network calls", async (t) => {
  const state = await service(t);
  for (const value of ["private-bad-token", "a".repeat(1024), "A".repeat(64)]) {
    writeFileSync(join(state.dataDir, "dashboard-token"), value);
    await assert.rejects(state.client.read(), (error) => error.code === "dashboard-unavailable"
      && !error.message.includes(value) && !error.message.includes(state.dataDir));
  }
  writeFileSync(join(state.dataDir, "dashboard-token"), TOKEN);
  for (const port of [0, 65536, "https://example.invalid"]) {
    await assert.rejects(createDashboardClient({ dataDir: state.dataDir, port, env: {} }).read(), { code: "dashboard-unavailable" });
  }
  assert.equal(state.seen.length, 0);
});

test("dashboard client strips paths, URLs, tokens and unrecognized error text from API responses", async (t) => {
  const privateText = "C:\\secret\\token https://private.invalid Bearer secret-token";
  const value = snapshot();
  value.status.upstreamBaseUrl = privateText; value.status.token = TOKEN; value.status.version = privateText;
  value.settings.token = TOKEN; value.metrics.path = privateText; value.path = privateText;
  value.recentRequests[0].error = privateText; value.recentRequests[0].reason = privateText;
  value.recentRequests[0].body = privateText; value.recentRequests[0].startedAt = privateText;
  value.errors = [{ at: AT, code: privateText }]; value.lastError = { at: privateText, code: privateText };
  const state = await service(t, (_request, response) => response.end(JSON.stringify(value)));
  const result = await state.client.read();
  assert.equal(JSON.stringify(result).includes(privateText), false);
  assert.equal(JSON.stringify(result).includes(TOKEN), false);
  assert.equal(result.metrics.savedBytes, -50);
  assert.equal(result.recentRequests[0].error, "internal-error");
  assert.equal(result.recentRequests[0].reason, "unavailable");
  assert.equal(result.lastError.code, "internal-error");
  assert.equal(result.lastError.at, null);
});

test("dashboard client bounds response size, validates snapshot shape and never follows redirects", async (t) => {
  let mode = "redirect";
  const state = await service(t, (_request, response) => {
    if (mode === "redirect") { response.writeHead(302, { location: "https://private.invalid/collect" }); response.end(); }
    else if (mode === "declared-large") { response.writeHead(200, { "content-length": 300_000 }); response.end("{}"); }
    else if (mode === "chunked-large") { response.write("x".repeat(150_000)); response.end("x".repeat(150_000)); }
    else if (mode === "broken-json") response.end("private invalid json");
    else response.end(JSON.stringify({ ...snapshot(), status: { application: "other-service" } }));
  });
  await assert.rejects(state.client.read(), { code: "dashboard-unavailable" });
  for (const next of ["declared-large", "chunked-large", "broken-json", "wrong-service"]) {
    mode = next; await assert.rejects(state.client.read(), { code: "dashboard-invalid-response" });
  }
  assert.equal(state.seen.length, 5);
});

test("dashboard client uses a total deadline and generic HTTP errors", async (t) => {
  let status = 0;
  const state = await service(t, (_request, response) => {
    if (!status) return;
    response.writeHead(status); response.end("secret filesystem path and upstream URL");
  });
  const bounded = createDashboardClient({ dataDir: state.dataDir, port: state.port, env: {}, timeoutMs: 30 });
  await assert.rejects(bounded.read(), { code: "dashboard-timeout" });
  status = 401; await assert.rejects(state.client.read(), { code: "dashboard-unavailable" });
  status = 400; await assert.rejects(state.client.configure({ enabled: false }), { code: "invalid-settings" });
  status = 500; await assert.rejects(state.client.configure({ enabled: false }), { code: "config-save-failed" });
});
