import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { dashboardLocation, dashboardCommand, readDashboardStatus, readDashboardToken } from "../src/dashboard-launcher.mjs";

function tokenFixture(t, contents = "a".repeat(64)) {
  const dataDir = mkdtempSync(join(tmpdir(), "iwu-launcher-test-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const location = dashboardLocation({ env: { IWU_DATA_DIR: dataDir } });
  writeFileSync(location.tokenFile, contents);
  return location;
}

test("dashboard location follows plugin port and data directory conventions", () => {
  const location = dashboardLocation({ env: {}, home: resolve("test-home") });
  assert.equal(location.port, 17894);
  assert.equal(location.dataDir, resolve("test-home", ".codex", "image-window"));
  assert.equal(dashboardLocation({ env: { CODEX_HOME: resolve("other-home"), IWU_PORT: "12345" } }).port, 12345);
  assert.equal(dashboardLocation({ env: { IWU_PROXY_PORT: "12346", IWU_PORT: "12345" } }).port, 12346);
  assert.equal(location.baseUrl, "http://127.0.0.1:17894/__iwu/dashboard");
  for (const port of ["", "0", "-1", "65536", "1.2", "NaN"]) {
    assert.throws(() => dashboardLocation({ env: { IWU_PROXY_PORT: port } }), /1 到 65535/);
  }
});

test("dashboard tokens are bounded, strict, and never included in errors", (t) => {
  const location = tokenFixture(t, "a".repeat(64) + "\n");
  assert.equal(readDashboardToken(location), "a".repeat(64));
  for (const contents of ["secret-value", "A".repeat(64), "a".repeat(63), "a".repeat(129)]) {
    writeFileSync(location.tokenFile, contents);
    assert.throws(() => readDashboardToken(location), (error) => {
      assert.doesNotMatch(error.message, /secret-value|aaaaa|AAAAA/);
      return true;
    });
  }
  rmSync(location.tokenFile);
  assert.throws(() => readDashboardToken(location), /访问密钥/);
});

test("dashboard token reader rejects symbolic links", (t) => {
  const location = tokenFixture(t);
  const target = join(location.dataDir, "target");
  writeFileSync(target, "b".repeat(64));
  rmSync(location.tokenFile);
  try { symlinkSync(target, location.tokenFile, "file"); }
  catch (error) {
    if (process.platform === "win32" && error.code === "EPERM") { t.skip("Windows symbolic links require developer mode or elevated permission"); return; }
    throw error;
  }
  assert.throws(() => readDashboardToken(location), /访问密钥/);
});

test("dashboard status authenticates and outputs only a safe operational summary", async (t) => {
  const location = tokenFixture(t);
  let reply = {
    status: { application: "codex-image-window", version: "0.3.1" },
    settings: { enabled: true, keepLatest: 5 },
    metrics: { inFlight: 1 },
    errors: [{ at: "2026-12-12T00:00:00Z", code: "upstream-error" }],
    lastError: { code: "upstream-error" },
  };
  const server = createServer((request, response) => {
    assert.equal(request.url, "/__iwu/dashboard/api");
    assert.equal(request.headers["x-iwu-dashboard-token"], "a".repeat(64));
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify(reply));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise((done) => server.close(done)));
  const env = { IWU_DATA_DIR: location.dataDir, IWU_PROXY_PORT: String(server.address().port) };
  const liveLocation = dashboardLocation({ env });
  const response = await readDashboardStatus(liveLocation);
  assert.equal(response.snapshot.metrics.inFlight, 1);
  assert.equal(Object.hasOwn(response, "token"), false);
  const summary = await dashboardCommand("status", { env });
  assert.deepEqual(summary, {
    application: "codex-image-window", version: "0.3.1", enabled: true,
    keepLatest: 5, inFlight: 1, errorCount: 1, needsAttention: true,
  });
  assert.doesNotMatch(JSON.stringify(summary), /aaaaa|token/);
  assert.deepEqual(await dashboardCommand(undefined, { env }), summary);
  reply.status.application = "unrelated-service";
  await assert.rejects(readDashboardStatus(liveLocation), /尚未就绪/);
  reply = { message: "x".repeat(262145) };
  await assert.rejects(readDashboardStatus(liveLocation), /尚未就绪/);
});

test("removed desktop actions are rejected", async () => {
  for (const action of ["open", "tray", "stop-tray", "invalid"]) {
    await assert.rejects(dashboardCommand(action), /status\|url/);
  }
});

test("url command prints only a local address without reading or exposing the access token", (t) => {
  const location = tokenFixture(t, "secret-value");
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("../src/dashboard-launcher.mjs", import.meta.url)), "url"], {
    env: { ...process.env, IWU_DATA_DIR: location.dataDir, IWU_PROXY_PORT: "17894" },
    encoding: "utf8", windowsHide: true,
  });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "http://127.0.0.1:17894/__iwu/dashboard\n");
  assert.equal(result.stderr, "");
  assert.doesNotMatch(result.stdout, /secret-value|token|#/);
});
