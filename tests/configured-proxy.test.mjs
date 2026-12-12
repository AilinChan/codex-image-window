import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const configuredModule = new URL("../src/configured-proxy.mjs", import.meta.url).href;
const mcpEntrypoint = fileURLToPath(new URL("../src/mcp-server.mjs", import.meta.url));
const originalConfig = '[model_providers.custom]\nname = "Synthetic"\nbase_url = "https://api.example.invalid/v1"\nwire_api = "responses"\nexperimental_bearer_token = "synthetic-only"\n';
const runtimeScript = `
  import { startConfiguredProxy } from ${JSON.stringify(configuredModule)};
  try {
    const runtime = await startConfiguredProxy();
    process.stdout.write(JSON.stringify({ port: runtime.port, reused: runtime.reused, pid: process.pid }) + "\\n");
    for await (const chunk of process.stdin) {}
    await runtime.close();
  } catch (error) {
    process.stdout.write(JSON.stringify({ failed: true, errorCode: error.code ?? error.name }) + "\\n");
    process.exitCode = 1;
  }
`;

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), "iwu-configured-proxy-"));
  const children = [];
  const servers = [];
  const configPath = join(root, "config.toml");
  const routesPath = join(root, "routes.json");
  writeFileSync(configPath, originalConfig);
  t.after(async () => {
    for (const entry of children) {
      entry.child.stdin.end();
      const timer = setTimeout(() => entry.child.kill(), 2000);
      try { await entry.done; } finally { clearTimeout(timer); }
    }
    for (const server of servers) {
      server.closeAllConnections?.();
      if (server.listening) await new Promise((resolve) => server.close(resolve));
    }
    rmSync(root, { recursive: true, force: true });
  });
  return { root, children, servers, configPath, routesPath };
}

function environment(state, port = "0") {
  const env = {
    ...process.env,
    CODEX_HOME: state.root,
    IWU_CONFIG_FILE: state.configPath,
    IWU_DATA_DIR: join(state.root, "cache"),
    IWU_ROUTES_FILE: state.routesPath,
    IWU_FOLLOW_CONFIG: "1",
    IWU_PROXY_PORT: String(port),
    IWU_PORT: "not-a-port",
    IWU_UPSTREAM_BASE_URL: "",
    IWU_KEEP_LATEST: "5",
  };
  delete env.IWU_PROXY_TOKEN;
  return env;
}

function launchRuntime(state, port = "0") {
  const child = spawn(process.execPath, ["--input-type=module", "-e", runtimeScript], {
    cwd: state.root,
    env: environment(state, port),
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  const done = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve(code));
  });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`runtime did not report readiness: ${stderr}`)), 5000);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      const newline = stdout.indexOf("\n");
      if (newline < 0) return;
      clearTimeout(timer);
      try { resolve(JSON.parse(stdout.slice(0, newline))); } catch (error) { reject(error); }
    });
    child.once("close", () => {
      clearTimeout(timer);
      if (!stdout.includes("\n")) reject(new Error(`runtime exited before readiness: ${stderr}`));
    });
  });
  const entry = { child, done, ready };
  state.children.push(entry);
  return entry;
}

async function status(port) {
  const response = await fetch(`http://127.0.0.1:${port}/__iwu/status`, { signal: AbortSignal.timeout(2000) });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  return response.json();
}

test("configuration following bootstraps without a routes file and advertises the bound listener", async (t) => {
  const state = workspace(t);
  assert.equal(existsSync(state.routesPath), false);
  const owner = launchRuntime(state);
  const ready = await owner.ready;
  assert.equal(ready.reused, false);
  assert.equal(ready.port > 0, true);
  const current = await status(ready.port);
  assert.equal(current.application, "codex-image-window");
  assert.equal(current.followingConfig, true);
  assert.equal(current.pid, ready.pid);
  assert.equal(current.routeCount, 1);
  assert.match(current.runtimeId, /^[a-f0-9]{64}$/);
  const configured = readFileSync(state.configPath, "utf8");
  assert.equal(configured.includes(`http://127.0.0.1:${ready.port}/`), true, "the provider must use the actual successfully bound ephemeral port");
  assert.match(configured, /experimental_bearer_token = "synthetic-only"/);
  const routes = JSON.parse(readFileSync(state.routesPath, "utf8"));
  assert.equal(routes.routes[0].upstreamBaseUrl, "https://api.example.invalid/v1");
});

test("a duplicate MCP instance reuses the same runtime and its EOF leaves the owner alive", async (t) => {
  const state = workspace(t);
  const owner = launchRuntime(state);
  const ready = await owner.ready;
  const before = await status(ready.port);
  const duplicate = spawnSync(process.execPath, [mcpEntrypoint], {
    cwd: state.root,
    env: environment(state, ready.port),
    encoding: "utf8",
    input: `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } })}\n`,
    timeout: 5000,
  });
  assert.equal(duplicate.error, undefined);
  assert.equal(duplicate.status, 0, duplicate.stderr);
  assert.match(duplicate.stderr, new RegExp(`IWU proxy reusing http://127\\.0\\.0\\.1:${ready.port}`));
  assert.equal(JSON.parse(duplicate.stdout.trim()).result.serverInfo.name, "codex-image-window");
  const after = await status(ready.port);
  assert.equal(after.runtimeId, before.runtimeId);
  assert.equal(after.pid, ready.pid, "closing the duplicate MCP connection must not stop the original owner");
});

test("an occupied port owned by a different service is rejected before provider configuration changes", async (t) => {
  const state = workspace(t);
  const foreign = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ application: "codex-image-window", runtimeId: "different-runtime" }));
  });
  state.servers.push(foreign);
  await new Promise((resolve) => foreign.listen(0, "127.0.0.1", resolve));
  const port = foreign.address().port;
  const attempted = launchRuntime(state, port);
  const result = await attempted.ready;
  assert.equal(result.failed, true);
  assert.equal(result.errorCode, "EADDRINUSE");
  assert.equal(await attempted.done, 1);
  assert.equal(readFileSync(state.configPath, "utf8"), originalConfig, "unsuccessful startup must never redirect the provider");
  assert.equal(existsSync(state.routesPath), false);
  const response = await fetch(`http://127.0.0.1:${port}/__iwu/status`, { signal: AbortSignal.timeout(2000) });
  assert.equal((await response.json()).runtimeId, "different-runtime");
});
