import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createDashboard } from "../src/dashboard.mjs";

const DEFAULTS = { enabled: true, keepLatest: 5, upstreamTimeoutMs: 300_000 };
const ROOT = "/__iwu/dashboard";

async function fixture(t, options = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "iwu-dashboard-test-"));
  if (options.contents !== undefined) writeFileSync(join(dataDir, "settings.json"), options.contents);
  const dashboard = createDashboard({ dataDir, defaults: options.defaults ?? DEFAULTS,
    getStatus: () => options.status ?? { application: "codex-image-window", version: "0.3.1", pid: process.pid, routeCount: 1 },
    page: options.page });
  const server = createServer((request, response) => {
    if (!dashboard.handle(request, response)) { response.writeHead(418); response.end("upstream"); }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const token = readFileSync(join(dataDir, "dashboard-token"), "utf8").trim();
  t.after(async () => {
    dashboard.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(dataDir, { recursive: true, force: true });
  });
  const request = (path = `${ROOT}/api`, { method = "GET", body, auth = true, headers = {}, chunks } = {}) => new Promise((resolve, reject) => {
    const raw = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
    const outgoing = httpRequest({ hostname: "127.0.0.1", port, path, method, headers: {
      host: `127.0.0.1:${port}`,
      ...(auth ? { "x-iwu-dashboard-token": token } : {}),
      ...(body !== undefined || chunks ? { "content-type": "application/json" } : {}),
      ...headers,
    } }, (incoming) => {
      const buffers = [];
      incoming.on("data", (chunk) => buffers.push(chunk));
      incoming.once("error", reject);
      incoming.once("end", () => {
        const text = Buffer.concat(buffers).toString("utf8");
        let value;
        try { value = JSON.parse(text); } catch {}
        resolve({ status: incoming.statusCode, headers: incoming.headers, text, value });
      });
    });
    outgoing.once("error", reject);
    outgoing.setTimeout(5000, () => outgoing.destroy(new Error("Test HTTP timeout")));
    if (chunks) for (const chunk of chunks) outgoing.write(chunk);
    outgoing.end(raw);
  });
  return { dataDir, dashboard, server, port, token, request };
}

test("dashboard creates and reuses a private token without putting it or arbitrary status data in snapshots", async (t) => {
  const state = await fixture(t, { status: { application: "codex-image-window", version: "0.3.1", pid: 1,
    routeCount: 2, followingConfig: true, upstreamBaseUrl: "https://secret.invalid", token: "secret-token" } });
  assert.match(state.token, /^[a-f0-9]{64}$/);
  if (process.platform !== "win32") assert.equal(statSync(join(state.dataDir, "dashboard-token")).mode & 0o777, 0o600);
  const snapshot = state.dashboard.snapshot();
  assert.deepEqual(snapshot.settings, DEFAULTS);
  assert.equal(snapshot.lastError, null);
  assert.equal(snapshot.status.followingConfig, true);
  assert.equal(JSON.stringify(snapshot).includes(state.token), false);
  assert.equal(JSON.stringify(snapshot).includes("secret"), false);
  const second = createDashboard({ dataDir: state.dataDir });
  t.after(() => second.close());
  assert.equal(readFileSync(join(state.dataDir, "dashboard-token"), "utf8"), state.token);
  assert.equal(existsSync(join(state.dataDir, "settings.json")), false);
});

test("invalid and nonregular token files fail with a generic code", (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "iwu-dashboard-token-test-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const tokenFile = join(dataDir, "dashboard-token");
  writeFileSync(tokenFile, "secret-private-file-contents");
  assert.throws(() => createDashboard({ dataDir }), (error) => {
    assert.equal(error.code, "dashboard-token-unavailable");
    assert.equal(error.message.includes(dataDir), false);
    assert.equal(error.message.includes("secret-private-file-contents"), false);
    return true;
  });
  rmSync(tokenFile); mkdirSync(tokenFile);
  assert.throws(() => createDashboard({ dataDir }), { code: "dashboard-token-unavailable" });
});

test("configuration updates are persisted atomically and merge only the allowed fields", async (t) => {
  const state = await fixture(t, { defaults: { ...DEFAULTS, keepLatest: 8 } });
  const result = await state.request(`${ROOT}/config`, { method: "POST", body: { enabled: false, keepLatest: 1 } });
  assert.equal(result.status, 200);
  const expected = { enabled: false, keepLatest: 1, upstreamTimeoutMs: 300_000 };
  assert.deepEqual(result.value.settings, expected);
  assert.deepEqual(state.dashboard.settings, expected);
  assert.deepEqual(JSON.parse(readFileSync(join(state.dataDir, "settings.json"), "utf8")), expected);
  assert.equal(readdirSync(state.dataDir).some((name) => name.endsWith(".tmp")), false);
  const restarted = createDashboard({ dataDir: state.dataDir, defaults: DEFAULTS });
  t.after(() => restarted.close());
  assert.deepEqual(restarted.settings, expected);
  assert.throws(() => { state.dashboard.settings.enabled = true; }, TypeError);
  const copy = state.dashboard.snapshot(); copy.settings.keepLatest = 99;
  assert.equal(state.dashboard.settings.keepLatest, 1);
});

test("corrupt and oversized configuration falls back safely and can be repaired", async (t) => {
  for (const contents of ["secret invalid JSON", "x".repeat(9000), JSON.stringify({ ...DEFAULTS, token: "secret" })]) {
    const state = await fixture(t, { contents });
    assert.deepEqual(state.dashboard.settings, DEFAULTS);
    assert.equal(state.dashboard.snapshot().lastError.code, "config-invalid");
    assert.equal(JSON.stringify(state.dashboard.snapshot()).includes("secret"), false);
    const result = await state.request(`${ROOT}/config`, { method: "POST", body: { keepLatest: 9 } });
    assert.equal(result.status, 200);
    assert.equal(JSON.parse(readFileSync(join(state.dataDir, "settings.json"))).keepLatest, 9);
  }
});

test("existing positive timeout settings survive startup, partial updates and reload outside the UI range", async (t) => {
  for (const upstreamTimeoutMs of [1, 999, 1_800_001, Number.MAX_SAFE_INTEGER]) {
    const defaults = { enabled: false, keepLatest: 17, upstreamTimeoutMs };
    const state = await fixture(t, { defaults });
    assert.deepEqual(state.dashboard.settings, defaults);
    assert.equal(state.dashboard.snapshot().lastError, null);
    const updated = await state.request(`${ROOT}/config`, { method: "POST", body: { keepLatest: 9 } });
    assert.equal(updated.status, 200);
    assert.deepEqual(updated.value.settings, { ...defaults, keepLatest: 9 });
    const restarted = createDashboard({ dataDir: state.dataDir, defaults: DEFAULTS });
    t.after(() => restarted.close());
    assert.deepEqual(restarted.settings, { ...defaults, keepLatest: 9 });
    assert.equal(restarted.snapshot().lastError, null);
    const rejected = await state.request(`${ROOT}/config`, { method: "POST", body: { upstreamTimeoutMs } });
    assert.equal(rejected.status, 400);
    assert.equal(state.dashboard.settings.upstreamTimeoutMs, upstreamTimeoutMs);
    assert.equal((await state.request(`${ROOT}/config`, { method: "POST", body: { enabled: true } })).status, 200);
    assert.equal(state.dashboard.settings.upstreamTimeoutMs, upstreamTimeoutMs);
  }
});

test("saved timeouts must still be positive safe integers", async (t) => {
  for (const upstreamTimeoutMs of [0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1, "500"]) {
    const state = await fixture(t, { contents: JSON.stringify({ ...DEFAULTS, upstreamTimeoutMs }) });
    assert.deepEqual(state.dashboard.settings, DEFAULTS);
    assert.equal(state.dashboard.snapshot().lastError.code, "config-invalid");
  }
});

test("configuration schema rejects unknown keys and invalid types or ranges", async (t) => {
  const state = await fixture(t);
  const invalid = [null, [], false, 1, "text", { enabled: "false" }, { keepLatest: 0 },
    { keepLatest: 101 }, { keepLatest: 1.1 }, { upstreamTimeoutMs: 999 }, { upstreamTimeoutMs: 1_800_001 },
    { upstreamTimeoutMs: "1000" }, { constructor: "secret" }, { unknown: true }];
  for (const body of invalid) {
    const result = await state.request(`${ROOT}/config`, { method: "POST", body: JSON.stringify(body) });
    assert.equal(result.status, 400, JSON.stringify(body));
    assert.deepEqual(state.dashboard.settings, DEFAULTS);
  }
  const polluted = await state.request(`${ROOT}/config`, { method: "POST", body: '{"__proto__":{"enabled":false}}' });
  assert.equal(polluted.status, 400);
  for (const keepLatest of [1, 100]) {
    assert.equal((await state.request(`${ROOT}/config`, { method: "POST", body: { keepLatest } })).status, 200);
  }
  for (const upstreamTimeoutMs of [1000, 1_800_000]) {
    assert.equal((await state.request(`${ROOT}/config`, { method: "POST", body: { upstreamTimeoutMs } })).status, 200);
  }
});

test("failed persistence preserves in-memory settings and exposes only a generic error", async (t) => {
  const state = await fixture(t);
  mkdirSync(join(state.dataDir, "settings.json"));
  const result = await state.request(`${ROOT}/config`, { method: "POST", body: { enabled: false } });
  assert.equal(result.status, 500);
  assert.deepEqual(result.value, { error: "config-save-failed" });
  assert.deepEqual(state.dashboard.settings, DEFAULTS);
  assert.equal(state.dashboard.snapshot().lastError.code, "config-save-failed");
  assert.equal(result.text.includes(state.dataDir), false);
  assert.equal(readdirSync(state.dataDir).some((name) => name.endsWith(".tmp")), false);
});

test("dashboard API authenticates a local host with the exact listener port and rejects hostile origins", async (t) => {
  const state = await fixture(t);
  assert.equal((await state.request()).status, 200);
  assert.equal((await state.request(undefined, { auth: false })).status, 401);
  assert.equal((await state.request(undefined, { headers: { "x-iwu-dashboard-token": "a".repeat(64) } })).status, 401);
  assert.equal((await state.request(undefined, { headers: { "x-iwu-dashboard-token": "short" } })).status, 401);
  for (const host of ["evil.invalid", `127.0.0.1:${state.port + 1}`, "127.0.0.1", `127.0.0.1.evil:${state.port}`, `2130706433:${state.port}`]) {
    assert.equal((await state.request(undefined, { headers: { host } })).status, 403, host);
  }
  for (const origin of ["null", "https://evil.invalid", `http://127.0.0.1:${state.port + 1}`, `http://localhost:${state.port}`]) {
    assert.equal((await state.request(undefined, { headers: { origin } })).status, 403, origin);
  }
  for (const site of ["cross-site", "same-site", "unknown"]) {
    assert.equal((await state.request(undefined, { headers: { "sec-fetch-site": site } })).status, 403);
  }
  assert.equal((await state.request(undefined, { headers: { origin: `http://127.0.0.1:${state.port}`, "sec-fetch-site": "same-origin" } })).status, 200);
  assert.equal((await state.request(undefined, { headers: { host: `localhost:${state.port}`, "sec-fetch-site": "none" } })).status, 200);
});

test("local HTML uses a fresh nonce, privacy headers and does not require an API token", async (t) => {
  const state = await fixture(t, { page: ({ nonce }) => `<html><style nonce="${nonce}">body{}</style><script nonce="${nonce}">true</script></html>` });
  const response = await state.request(ROOT, { auth: false });
  assert.equal(response.status, 200);
  const nonce = /nonce="([^"]+)"/.exec(response.text)[1];
  assert.equal(response.headers["content-security-policy"].includes(`'nonce-${nonce}'`), true);
  assert.equal(response.headers["content-security-policy"].includes("'unsafe-inline'"), false);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(response.headers["x-frame-options"], "DENY");
  assert.equal(response.headers["x-content-type-options"], "nosniff");
  assert.equal(response.headers["referrer-policy"], "no-referrer");
  assert.equal(response.text.includes(state.token), false);
  assert.notEqual((await state.request(ROOT)).text, response.text);
});

test("reserved paths stay local and unsupported routes or methods return bounded errors", async (t) => {
  const state = await fixture(t);
  assert.equal((await state.request(`${ROOT}/unknown`)).status, 404);
  assert.equal((await state.request(`${ROOT}/unknown/nested`)).status, 404);
  assert.equal((await state.request(`${ROOT}/api`, { method: "POST", body: {} })).status, 405);
  assert.equal((await state.request(`${ROOT}/config`)).status, 405);
  assert.equal((await state.request("/v1/responses")).status, 418);
  assert.equal((await state.request(`${ROOT}/api?ignored=1`)).status, 200);
  assert.equal(state.dashboard.snapshot().metrics.totalRequests, 0);
});

test("mutations require JSON, reject unknown reset fields, and bound fixed and chunked bodies", async (t) => {
  const state = await fixture(t);
  for (const headers of [{ "content-type": "text/plain" }, { "content-encoding": "gzip" }]) {
    assert.equal((await state.request(`${ROOT}/config`, { method: "POST", body: {}, headers })).status, 400);
  }
  assert.equal((await state.request(`${ROOT}/config`, { method: "POST", body: "{malformed" })).status, 400);
  assert.equal((await state.request(`${ROOT}/config`, { method: "POST", body: Buffer.from([0xff]).toString("latin1") })).status, 400);
  for (const path of ["reset", "ack"]) {
    assert.equal((await state.request(`${ROOT}/${path}`, { method: "POST", body: { keepLatest: 5 } })).status, 400);
  }
  assert.equal((await state.request(`${ROOT}/config`, { method: "POST", body: "{}", headers: { "content-length": "9000" } })).status, 413);
  assert.equal((await state.request(`${ROOT}/config`, { method: "POST", chunks: ["x".repeat(4096), "x".repeat(4097)] })).status, 413);
  assert.deepEqual(state.dashboard.settings, DEFAULTS);
});

test("request metrics count analyzed payloads, retain signed savings and finish only once", async (t) => {
  const state = await fixture(t);
  const first = state.dashboard.begin();
  first.rewrite({ beforeBytes: 100, afterBytes: 140, candidates: 3, omitted: 1, firstExposure: 2, reason: "window-applied" });
  first.rewrite({ beforeBytes: 9999, afterBytes: 0, omitted: 99 });
  assert.equal(state.dashboard.snapshot().recentRequests[0].status, null);
  first.finish({ status: 200, completed: true });
  first.finish({ status: 500, error: "upstream-http-500" });
  const second = state.dashboard.begin();
  second.rewrite({ beforeBytes: 1000, afterBytes: 200, candidates: 4, omitted: 3, firstExposure: 1, reason: "no-eligible-images" });
  second.finish({ status: 503, error: "upstream-http-503", completed: true });
  const snapshot = state.dashboard.snapshot();
  assert.deepEqual(snapshot.metrics, { totalRequests: 2, inFlight: 0, failedRequests: 1, completedRequests: 1,
    analyzedRequests: 2, beforeBytes: 1100, afterBytes: 340, savedBytes: 760, candidates: 7, omittedImages: 4, firstExposure: 3 });
  assert.equal(snapshot.recentRequests[1].savedBytes, -40);
  assert.equal(snapshot.recentRequests[1].reason, "window-applied");
  assert.equal(snapshot.recentRequests[0].status, 503);
  assert.equal(snapshot.recentRequests[0].completed, false);
  assert.equal(snapshot.errors.length, 1);
  assert.equal(snapshot.lastError.code, "upstream-http-503");
  assert.equal(Number.isFinite(snapshot.recentRequests[0].durationMs), true);
  assert.equal(snapshot.startedAt, new Date(snapshot.startedAt).toISOString());
});

test("reset preserves real in-flight counts while isolating old request results", async (t) => {
  const state = await fixture(t);
  const stale = state.dashboard.begin();
  stale.rewrite({ beforeBytes: 99, afterBytes: 1 });
  state.dashboard.reportError("provider-sync-failed");
  const reset = await state.request(`${ROOT}/reset`, { method: "POST", body: {} });
  assert.equal(reset.status, 200);
  assert.equal(reset.value.metrics.inFlight, 1);
  assert.equal(reset.value.metrics.totalRequests, 0);
  assert.equal(reset.value.recentRequests.length, 0);
  assert.equal(reset.value.errors.length, 1);
  assert.deepEqual(reset.value.settings, DEFAULTS);
  const current = state.dashboard.begin();
  assert.equal(state.dashboard.snapshot().metrics.inFlight, 2);
  stale.rewrite({ beforeBytes: 10000, afterBytes: 0 });
  stale.finish({ status: 500, error: "upstream-http-500" });
  stale.finish({ status: 500, error: "upstream-http-500" });
  assert.equal(state.dashboard.snapshot().metrics.inFlight, 1);
  current.finish({ status: 200, completed: true });
  const snapshot = state.dashboard.snapshot();
  assert.equal(snapshot.metrics.inFlight, 0);
  assert.equal(snapshot.metrics.totalRequests, 1);
  assert.equal(snapshot.metrics.completedRequests, 1);
  assert.equal(snapshot.metrics.failedRequests, 0);
  assert.equal(snapshot.metrics.analyzedRequests, 0);
  assert.equal(snapshot.errors.length, 1);
});

test("repeated resets retain active requests and old successful completions do not enter new totals", async (t) => {
  const state = await fixture(t);
  const first = state.dashboard.begin();
  await state.request(`${ROOT}/reset`, { method: "POST", body: {} });
  const second = state.dashboard.begin();
  const reset = await state.request(`${ROOT}/reset`, { method: "POST", body: {} });
  assert.equal(reset.value.metrics.inFlight, 2);
  first.finish({ status: 200, completed: true });
  assert.equal(state.dashboard.snapshot().metrics.inFlight, 1);
  second.finish({ status: 200, completed: true });
  second.finish({ status: 200, completed: true });
  const snapshot = state.dashboard.snapshot();
  assert.equal(snapshot.metrics.inFlight, 0);
  assert.equal(snapshot.metrics.totalRequests, 0);
  assert.equal(snapshot.metrics.completedRequests, 0);
  assert.equal(snapshot.metrics.failedRequests, 0);
  assert.equal(snapshot.recentRequests.length, 0);
});

test("histories remain bounded and acknowledgement clears only the active error", async (t) => {
  const state = await fixture(t);
  for (let index = 0; index < 80; index++) {
    state.dashboard.begin().finish({ status: 500, error: "upstream-http-500" });
  }
  let snapshot = state.dashboard.snapshot();
  assert.equal(snapshot.metrics.totalRequests, 80);
  assert.equal(snapshot.metrics.failedRequests, 80);
  assert.equal(snapshot.recentRequests.length, 50);
  assert.equal(snapshot.errors.length, 20);
  snapshot.errors[0].code = "altered";
  snapshot.recentRequests[0].status = 1;
  assert.equal(state.dashboard.snapshot().errors[0].code, "upstream-http-500");
  assert.equal(state.dashboard.snapshot().recentRequests[0].status, 500);
  const ack = await state.request(`${ROOT}/ack`, { method: "POST", body: {} });
  assert.equal(ack.status, 200);
  assert.equal(ack.value.lastError, null);
  assert.equal(ack.value.errors.length, 20);
  state.dashboard.reportError("upstream-timeout");
  assert.equal(state.dashboard.snapshot().lastError.code, "upstream-timeout");
});

test("arbitrary error strings and reasons never enter the public state", async (t) => {
  const state = await fixture(t);
  const secret = "Bearer PRIVATE_TOKEN https://secret.invalid/private image-id-IWU-123";
  state.dashboard.reportError(secret);
  const entry = state.dashboard.begin();
  entry.rewrite({ beforeBytes: -5, afterBytes: Infinity, candidates: "9", omitted: -1, firstExposure: NaN, reason: secret });
  entry.finish({ status: 200, completed: true, error: secret });
  const snapshot = state.dashboard.snapshot();
  assert.equal(snapshot.lastError.code, "internal-error");
  assert.equal(snapshot.recentRequests[0].reason, "unavailable");
  assert.equal(snapshot.recentRequests[0].completed, false);
  assert.equal(snapshot.metrics.beforeBytes, 0);
  assert.equal(snapshot.metrics.afterBytes, 0);
  assert.equal(JSON.stringify(snapshot).includes(secret), false);
  assert.equal((await state.request()).text.includes(secret), false);
});

test("closing a dashboard ignores later telemetry and returns a local unavailable status", async (t) => {
  const state = await fixture(t);
  const pending = state.dashboard.begin();
  state.dashboard.close();
  const snapshot = state.dashboard.snapshot();
  pending.finish({ status: 500, error: "upstream-http-500" });
  state.dashboard.reportError("upstream-timeout");
  state.dashboard.begin().finish({ status: 200, completed: true });
  assert.deepEqual(state.dashboard.snapshot(), snapshot);
  assert.equal((await state.request()).status, 503);
});
