import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createDashboardClient } from "../src/dashboard-client.mjs";

const rootDir = fileURLToPath(new URL("..", import.meta.url));
const mcpEntrypoint = fileURLToPath(new URL("../src/mcp-server.mjs", import.meta.url));
const serviceModule = new URL("../src/proxy-service.mjs", import.meta.url).href;
const originalConfig = '[model_providers.custom]\nname = "Synthetic"\nbase_url = "https://api.example.invalid/v1"\nwire_api = "responses"\nexperimental_bearer_token = "synthetic-only"\n';
const routeConfig = {
  version: 1,
  routes: [{ id: "synthetic", localBasePath: "/", upstreamBaseUrl: "https://api.example.invalid/v1" }],
};
const initialize = `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } })}\n`;
const ensureScript = `
  import { ensureProxyService } from ${JSON.stringify(serviceModule)};
  try {
    const runtime = await ensureProxyService({ dataDir: process.env.IWU_DATA_DIR });
    process.stdout.write(JSON.stringify({ reused: runtime.reused, detached: runtime.detached, port: runtime.port }) + "\\n");
    await runtime.close();
  } catch (error) {
    process.stdout.write(JSON.stringify({ failed: true, errorCode: error.code ?? error.name, message: error.message }) + "\\n");
    process.exitCode = 1;
  }
`;

function makeWorkspace(t) {
  const root = mkdtempSync(join(tmpdir(), "iwu-proxy-service-"));
  const configFile = join(root, "config.toml");
  const routesFile = join(root, "routes.json");
  const dataDir = join(root, "data");
  writeFileSync(configFile, originalConfig);
  writeFileSync(routesFile, JSON.stringify(routeConfig));
  const state = { root, configFile, routesFile, dataDir, services: [] };
  t.after(async () => {
    for (const service of state.services) {
      try {
        const statusInfo = await readStatus(service.port);
        if (statusInfo?.application === "codex-image-window" && Number.isSafeInteger(statusInfo.pid)) {
          try { process.kill(statusInfo.pid, "SIGTERM"); } catch {}
          await waitUntil(async () => (await readStatus(service.port)) === null, 5000);
        }
      } catch {}
      if (service.server?.listening) {
        service.server.closeAllConnections?.();
        await new Promise((resolve) => service.server.close(resolve));
      }
    }
    rmSync(root, { recursive: true, force: true });
  });
  return state;
}

function testEnvironment(state, port) {
  const env = {
    ...process.env,
    CODEX_HOME: state.root,
    IWU_CONFIG_FILE: state.configFile,
    IWU_DATA_DIR: state.dataDir,
    IWU_ROUTES_FILE: state.routesFile,
    IWU_FOLLOW_CONFIG: "0",
    IWU_DETACH_PROXY: "1",
    IWU_PROXY_PORT: String(port),
    IWU_UPSTREAM_BASE_URL: "",
  };
  delete env.IWU_PROXY_TOKEN;
  return env;
}

function initializeMcp(env) {
  const result = spawnSync(process.execPath, [mcpEntrypoint], {
    cwd: rootDir, env, encoding: "utf8", input: initialize, timeout: 8000,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout.trim()).result.serverInfo.name, "codex-image-window");
  return result;
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function readStatus(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/__iwu/status`, {
      headers: { connection: "close" },
      signal: AbortSignal.timeout(750),
    });
    if (!response.ok) return null;
    return await response.json();
  } catch (error) {
    // SIGTERM can close an accepted probe before it receives a response.
    if ([error?.cause?.code, error?.code].some(code => ["ECONNREFUSED", "ECONNRESET", "UND_ERR_SOCKET"].includes(code))) return null;
    throw error;
  }
}

async function waitUntil(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

test("detached proxy outlives the MCP process, reuses one runtime, and shuts down by owner signal", async (t) => {
  const state = makeWorkspace(t);
  const port = await freePort();
  state.services.push({ port });
  const first = initializeMcp(testEnvironment(state, port));
  assert.match(first.stderr, new RegExp(`IWU proxy (?:listening on|reusing) http://127\\.0\\.0\\.1:${port}`));

  const initialStatus = await (async () => {
    let current = null;
    assert.equal(await waitUntil(async () => {
      current = await readStatus(port);
      return current?.application === "codex-image-window";
    }), true, "detached proxy should remain reachable after MCP stdin EOF");
    return current;
  })();
  assert.equal(initialStatus.followingConfig, false);
  assert.equal(initialStatus.routeCount, 1);
  assert.equal(Number.isSafeInteger(initialStatus.pid), true);
  assert.match(initialStatus.runtimeId, /^[a-f0-9]{64}$/);

  const second = spawnSync(process.execPath, ["--input-type=module", "-e", ensureScript], {
    cwd: rootDir,
    env: testEnvironment(state, port),
    encoding: "utf8",
    timeout: 8000,
  });
  assert.equal(second.error, undefined);
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(JSON.parse(second.stdout.trim()), { reused: true, detached: true, port });
  const afterReuse = await readStatus(port);
  assert.equal(afterReuse.runtimeId, initialStatus.runtimeId);
  assert.equal(afterReuse.pid, initialStatus.pid, "releasing the second MCP runtime must leave the service owner running");

  process.kill(initialStatus.pid, "SIGTERM");
  assert.equal(await waitUntil(async () => (await readStatus(port)) === null), true, "SIGTERM to the owning process should release the proxy port");
  assert.equal(await readStatus(port), null);
});

test("detached proxy follows a restored root Codex gateway after MCP EOF and counts images", async (t) => {
  const state = makeWorkspace(t);
  const received = [];
  const upstream = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => { body += chunk; });
    request.once("end", () => {
      received.push({ url: request.url, body });
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end('data: {"type":"response.completed","response":{"id":"synthetic","status":"completed"}}\n\n');
    });
  });
  await new Promise((resolve, reject) => {
    upstream.once("error", reject);
    upstream.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    upstream.closeAllConnections();
    await new Promise((resolve) => upstream.close(resolve));
  });
  const gateway = `http://127.0.0.1:${upstream.address().port}/backend-api/codex`;
  const directConfig = `openai_base_url = "${gateway}"\n`;
  writeFileSync(state.configFile, directConfig);
  const previous = { ...routeConfig.routes[0], localBasePath: "/__iwu/providers/synthetic" };
  writeFileSync(state.routesFile, JSON.stringify({ version: 1, routes: [previous] }));

  const port = await freePort();
  state.services.push({ port });
  const env = { ...testEnvironment(state, port), IWU_FOLLOW_CONFIG: "1" };
  initializeMcp(env);
  const status = await readStatus(port);
  assert.equal(status.followingConfig, true);
  const { routes } = JSON.parse(readFileSync(state.routesFile, "utf8"));
  const route = routes.find((entry) => entry.upstreamBaseUrl === gateway);
  assert.ok(route, "the root gateway must be added alongside the existing provider");
  assert.deepEqual(routes.find((entry) => entry.id === previous.id), previous);
  const localBase = `http://127.0.0.1:${port}${route.localBasePath}`;
  const routedConfig = `openai_base_url = "${localBase}"\n`;
  assert.equal(readFileSync(state.configFile, "utf8"), routedConfig);

  // The gateway writes its direct URL back after the MCP client has disconnected.
  writeFileSync(state.configFile, directConfig);
  assert.ok(await waitUntil(() => readFileSync(state.configFile, "utf8") === routedConfig),
    "the detached process must restore the route on the next configuration poll");
  const pixel = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGP4DwABAQEAsTj2FAAAAABJRU5ErkJggg==";
  const body = JSON.stringify({ thread_id: "gateway-test", turn_id: "turn-1", stream: true, input: [
    { type: "message", role: "user", content: [{ type: "input_text", text: "Read the image" }] },
    { type: "function_call", name: "view_image", call_id: "read-image", arguments: "{}" },
    { type: "function_call_output", call_id: "read-image", output: [{ type: "input_image", image_url: pixel }] },
  ] });
  const response = await fetch(`${localBase}/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    signal: AbortSignal.timeout(5000),
    body,
  });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /response\.completed/);
  assert.deepEqual(received, [{ url: "/backend-api/codex/responses", body }]);
  const dashboard = createDashboardClient({ env });
  let snapshot;
  assert.ok(await waitUntil(async () => {
    snapshot = await dashboard.read();
    return snapshot.metrics.inFlight === 0;
  }), "the dashboard must settle after receiving the upstream completion event");
  assert.equal(snapshot.status.pid, status.pid);
  assert.equal(snapshot.status.routeCount, 2);
  assert.equal(snapshot.metrics.completedRequests, 1);
  assert.equal(snapshot.metrics.firstExposure, 1);
});

test("detached startup rejects a foreign port owner without changing temporary configuration", async (t) => {
  const state = makeWorkspace(t);
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ application: "another-local-service", runtimeId: "unrelated" }));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  state.services.push({ port, server });
  const beforeConfig = readFileSync(state.configFile, "utf8");
  const beforeRoutes = readFileSync(state.routesFile, "utf8");

  const result = initializeMcp(testEnvironment(state, port));
  assert.match(result.stderr, /proxy failed to start; MCP image retrieval remains available/);
  assert.equal(readFileSync(state.configFile, "utf8"), beforeConfig);
  assert.equal(readFileSync(state.routesFile, "utf8"), beforeRoutes);
  assert.equal((await readStatus(port)).application, "another-local-service", "the foreign service must remain unclaimed as an IWU runtime");
  const stillForeign = await fetch(`http://127.0.0.1:${port}/__iwu/status`, { signal: AbortSignal.timeout(1000) });
  assert.equal((await stillForeign.json()).runtimeId, "unrelated");
  assert.equal(existsSync(state.dataDir), true, "the MCP image cache may initialize without taking ownership of the port");
});

test("explicit relative dataDir reaches the detached process independently of IWU_DATA_DIR", async (t) => {
  for (const inheritedDataDir of [undefined, "unused-data"]) {
    const state = makeWorkspace(t);
    const port = await freePort();
    state.services.push({ port });
    const env = testEnvironment(state, port);
    if (inheritedDataDir === undefined) delete env.IWU_DATA_DIR;
    else env.IWU_DATA_DIR = join(state.root, inheritedDataDir);
    const result = spawnSync(process.execPath, ["--input-type=module", "-e",
      ensureScript.replace("dataDir: process.env.IWU_DATA_DIR", 'dataDir: "data"'),
    ], { cwd: state.root, env, encoding: "utf8", timeout: 8000 });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(JSON.parse(result.stdout.trim()).detached, true);
    assert.equal(existsSync(join(state.dataDir, "store")), true);
    assert.equal(existsSync(join(state.root, "unused-data")), false);
    assert.equal((await readStatus(port)).application, "codex-image-window");
  }
});
