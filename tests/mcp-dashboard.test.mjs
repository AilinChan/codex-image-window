import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { createMcpDispatcher, runMcpServer, MODERN_PROTOCOL_VERSION, DASHBOARD_URI } from "../src/mcp-server.mjs";
import { createProxyServer, closeProxyServer } from "../src/proxy.mjs";
import { ImageStore } from "../src/store.mjs";

function message(id, method, params = {}, modern = false) {
  return { jsonrpc: "2.0", id, method, params: { ...params, ...(modern ? { _meta: {
    "io.modelcontextprotocol/protocolVersion": MODERN_PROTOCOL_VERSION,
    "io.modelcontextprotocol/clientInfo": { name: "dashboard-mcp-test", version: "1" },
    "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } },
  } } : {}) } };
}

async function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), "iwu-mcp-dashboard-"));
  const proxy = createProxyServer({ port: 0, dataDir, dashboard: true, upstreamBaseUrl: "http://127.0.0.1:9/v1",
    status: { application: "codex-image-window", version: "0.3.2", followingConfig: true } });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const port = proxy.address().port;
  t.after(async () => { await closeProxyServer(proxy, { graceMs: 100 }); rmSync(dataDir, { recursive: true, force: true }); });
  return { dataDir, port, proxy, dispatch: createMcpDispatcher({ dataDir, port, store: { getById: () => null } }) };
}

test("modern discovery and tool listing advertise native dashboard entrypoints and app-only controls", () => {
  const dispatch = createMcpDispatcher({ store: {} });
  const discovery = dispatch(message(1, "server/discover", {}, true)).result;
  assert.deepEqual(discovery.capabilities.resources, {});
  assert.deepEqual(discovery.capabilities.extensions["io.modelcontextprotocol/ui"], {});
  const listed = dispatch(message(2, "tools/list", {}, true)).result;
  assert.equal(listed.resultType, "complete");
  assert.equal(listed.tools[0].name, "iwu_view_image");
  const entry = listed.tools.find((tool) => tool.name === "iwu_dashboard");
  assert.equal(entry._meta.ui.resourceUri, DASHBOARD_URI);
  assert.equal(entry.title, "图片窗口");
  assert.deepEqual(entry._meta.ui.visibility, ["app"]);
  assert.deepEqual(entry._meta["openai/ui"].entrypoints, [{ type: "global" }, { type: "thread" }]);
  assert.equal(entry.annotations.readOnlyHint, true);
  assert.deepEqual(entry.inputSchema.properties, {});
  assert.deepEqual(entry.outputSchema.oneOf.map((schema) => schema.type), ["object", "object"]);
  assert.equal(entry.outputSchema.oneOf[0].properties.metrics.required.includes("savedBytes"), true);
  for (const name of ["read", "configure", "reset", "ack"]) {
    const tool = listed.tools.find((item) => item.name === `iwu_dashboard_${name}`);
    assert.deepEqual(tool._meta.ui.visibility, ["app"]);
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.deepEqual(tool.outputSchema, entry.outputSchema);
    assert.equal(tool.annotations.readOnlyHint, name === "read");
  }
});

test("dashboard resource lists and reads synchronously in modern and legacy protocols", () => {
  for (const modern of [false, true]) {
    const dispatch = createMcpDispatcher({ store: {} });
    if (!modern) {
      assert.equal(dispatch(message(0, "resources/list")).error.code, -32002);
      const initialize = dispatch(message(1, "initialize", { protocolVersion: "2025-11-25" }));
      assert.deepEqual(initialize.result.capabilities.resources, {});
    }
    const listed = dispatch(message(2, "resources/list", {}, modern));
    const templates = dispatch(message(5, "resources/templates/list", {}, modern));
    assert.deepEqual(templates.result.resourceTemplates, []);
    assert.equal("resultType" in templates.result, modern);
    assert.equal(typeof listed.then, "undefined");
    assert.equal(listed.result.resources[0].uri, DASHBOARD_URI);
    assert.equal(listed.result.resources[0].mimeType, "text/html;profile=mcp-app");
    assert.equal("resultType" in listed.result, modern);
    const resource = dispatch(message(3, "resources/read", { uri: DASHBOARD_URI }, modern));
    assert.equal(typeof resource.then, "undefined");
    assert.equal("resultType" in resource.result, modern);
    const content = resource.result.contents[0];
    assert.equal(content.uri, DASHBOARD_URI);
    assert.equal(content.mimeType, "text/html;profile=mcp-app");
    assert.match(content.text, /<!doctype html>/i);
    assert.match(content.text, /ui\/initialize/);
    assert.equal(content.text.includes("x-iwu-dashboard-token"), false);
    assert.equal(content.text.includes("fetch("), false);
    assert.deepEqual(content._meta.ui.csp.connectDomains, []);
    assert.equal(dispatch(message(4, "resources/read", { uri: "file:///private" }, modern)).error.code, -32602);
  }
});

test("native dashboard tools read, configure, reset and acknowledge the real loopback API in both protocols", async (t) => {
  const state = await fixture(t);
  state.dispatch(message(1, "initialize", { protocolVersion: "2025-11-25" }));
  for (const modern of [false, true]) {
    const call = (name, args = {}) => state.dispatch(message(2, "tools/call", { name, arguments: args }, modern));
    const opened = await call("iwu_dashboard");
    assert.equal(opened.result.isError, false);
    assert.equal("resultType" in opened.result, modern);
    assert.equal(opened.result.structuredContent.status.application, "codex-image-window");
    assert.match(opened.result.content[0].text, /IWU dashboard:/);
    const changed = await call("iwu_dashboard_configure", { enabled: false, keepLatest: 9 });
    assert.equal(changed.result.isError, false);
    assert.equal(changed.result.structuredContent.settings.enabled, false);
    assert.equal(changed.result.structuredContent.settings.keepLatest, 9);
    assert.equal(state.proxy.iwu.keepLatest, 9);
    state.proxy.iwu.dashboard.reportError("upstream-timeout");
    const pending = state.proxy.iwu.dashboard.begin();
    const reset = await call("iwu_dashboard_reset");
    assert.equal(reset.result.structuredContent.metrics.totalRequests, 0);
    assert.equal(reset.result.structuredContent.metrics.inFlight, 1);
    pending.finish({ status: 200, completed: true });
    const ack = await call("iwu_dashboard_ack");
    assert.equal(ack.result.structuredContent.lastError, null);
    assert.equal(ack.result.structuredContent.errors.length > 0, true);
    const read = await call("iwu_dashboard_read");
    assert.equal(read.result.structuredContent.metrics.inFlight, 0);
    const token = readFileSync(join(state.dataDir, "dashboard-token"), "utf8");
    assert.equal(JSON.stringify(read).includes(token), false);
    assert.equal(JSON.stringify(read).includes(state.dataDir), false);
    assert.equal(JSON.stringify(read).includes("127.0.0.1:9"), false);
  }
});

test("Codex can open and refresh without explicit arguments, while writes still require an object", async (t) => {
  const state = await fixture(t);
  state.dispatch(message(1, "initialize", { protocolVersion: "2025-11-25" }));
  for (const modern of [false, true]) {
    for (const parameters of [{}, { arguments: null }]) {
      for (const name of ["iwu_dashboard", "iwu_dashboard_read"]) {
        const reply = await state.dispatch(message(2, "tools/call", { name, ...parameters }, modern));
        assert.equal(reply.result.isError, false);
        assert.equal(reply.result.structuredContent.status.application, "codex-image-window");
      }
      for (const name of ["iwu_dashboard_configure", "iwu_dashboard_reset", "iwu_dashboard_ack"]) {
        const reply = await state.dispatch(message(3, "tools/call", { name, ...parameters }, modern));
        assert.equal(reply.result.structuredContent.error, "invalid-settings");
      }
    }
  }
});

test("dashboard tools validate arguments before calling a client and sanitize errors", async () => {
  let called = 0;
  const privateText = "Bearer PRIVATE_TOKEN C:/private https://secret.invalid";
  const dashboardClient = Object.fromEntries(["read", "configure", "reset", "ack"].map((name) => [name, async () => {
    called++; throw Object.assign(new Error(privateText), { code: privateText });
  }]));
  const dispatch = createMcpDispatcher({ store: {}, dashboardClient });
  for (const [name, args] of [["iwu_dashboard", { url: "https://example.invalid" }], ["iwu_dashboard_read", []],
    ["iwu_dashboard_configure", { keepLatest: 101 }], ["iwu_dashboard_configure", { upstreamTimeoutMs: 999 }],
    ["iwu_dashboard_configure", { path: "C:/private" }], ["iwu_dashboard_reset", { enabled: false }]]) {
    const result = await dispatch(message(1, "tools/call", { name, arguments: args }, true));
    assert.equal(result.result.isError, true);
    assert.deepEqual(result.result.structuredContent, { error: "invalid-settings" });
  }
  assert.equal(called, 0);
  const failed = await dispatch(message(2, "tools/call", { name: "iwu_dashboard", arguments: {} }, true));
  assert.equal(failed.result.isError, true);
  assert.equal(failed.result.resultType, "complete");
  assert.deepEqual(failed.result.structuredContent, { error: "dashboard-unavailable" });
  assert.equal(JSON.stringify(failed).includes(privateText), false);
  assert.equal(called, 1);
});

test("async native dashboard calls retain stdio framing and leave synchronous image retrieval intact", async (t) => {
  const state = await fixture(t);
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks = [];
  output.on("data", (chunk) => chunks.push(chunk));
  const imageId = `IWU-${"a".repeat(64)}`;
  const store = { getById: () => ({ bytes: Buffer.from([1, 2, 3]), mimeType: "image/png" }) };
  const running = runMcpServer({ input, output, store, dataDir: state.dataDir, dashboardPort: state.port });
  const requests = [message(1, "initialize", { protocolVersion: "2025-11-25" }),
    message(2, "tools/call", { name: "iwu_dashboard", arguments: {} }),
    message(3, "tools/call", { name: "iwu_dashboard_configure", arguments: { keepLatest: 3 } }),
    message(4, "tools/call", { name: "iwu_view_image", arguments: { id: imageId } }),
    message(5, "resources/read", { uri: DASHBOARD_URI })];
  input.end(requests.map((item) => JSON.stringify(item)).join("\n") + "\n");
  await running;
  const replies = Buffer.concat(chunks).toString("utf8").trim().split("\n").map((line) => JSON.parse(line));
  const byId = new Map(replies.map((item) => [item.id, item]));
  assert.deepEqual([...byId.keys()].sort(), [1, 2, 3, 4, 5]);
  assert.equal(byId.get(2).result.structuredContent.status.application, "codex-image-window");
  assert.equal(byId.get(3).result.structuredContent.settings.keepLatest, 3);
  assert.deepEqual(byId.get(4).result.content[1], { type: "image", data: "AQID", mimeType: "image/png" });
  assert.equal(byId.get(5).result.contents[0].mimeType, "text/html;profile=mcp-app");
});

function controlledDashboard() {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let started = 0;
  const client = { async read() {
    started++;
    await gate;
    return { settings: { enabled: true }, metrics: { totalRequests: 0, omittedImages: 0, savedBytes: 0 } };
  } };
  return { client, release, get started() { return started; } };
}

function collectReplies(output, expectedId) {
  const replies = [];
  let pending = "";
  let seen;
  const arrived = new Promise((resolve) => { seen = resolve; });
  output.on("data", (chunk) => {
    pending += chunk.toString("utf8");
    let newline;
    while ((newline = pending.indexOf("\n")) >= 0) {
      const reply = JSON.parse(pending.slice(0, newline));
      pending = pending.slice(newline + 1);
      replies.push(reply);
      if (reply.id === expectedId) seen();
    }
  });
  return { replies, arrived };
}

test("a pending dashboard call does not delay images or resources, and EOF waits before closing the owned store", { timeout: 3000 }, async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "iwu-mcp-concurrent-"));
  const cache = new ImageStore(join(dataDir, "store"));
  const imageId = cache.imageIdFor("concurrent-session", "original");
  cache.register("concurrent-session", imageId, "image/png", Buffer.from([1, 2, 3]));
  let closed = 0;
  t.mock.method(ImageStore.prototype, "close", () => { closed++; });
  const gate = controlledDashboard();
  const input = new PassThrough();
  const output = new PassThrough();
  const collected = collectReplies(output, 4);
  let settled = false;
  const running = runMcpServer({ input, output, dataDir, dashboardClient: gate.client }).then(() => { settled = true; });
  t.after(async () => { gate.release(); await running; rmSync(dataDir, { recursive: true, force: true }); });
  input.end([
    message(1, "initialize", { protocolVersion: "2025-11-25" }),
    message(2, "tools/call", { name: "iwu_dashboard_read", arguments: {} }),
    message(3, "tools/call", { name: "iwu_view_image", arguments: { id: imageId } }),
    message(4, "resources/read", { uri: DASHBOARD_URI }),
  ].map((item) => JSON.stringify(item)).join("\n") + "\n");
  await collected.arrived;
  assert.equal(gate.started, 1);
  assert.deepEqual(collected.replies.map((reply) => reply.id), [1, 3, 4]);
  assert.deepEqual(collected.replies[1].result.content[1], { type: "image", data: "AQID", mimeType: "image/png" });
  assert.equal(settled, false);
  assert.equal(closed, 0);
  gate.release();
  await running;
  assert.deepEqual(collected.replies.map((reply) => reply.id), [1, 3, 4, 2]);
  assert.equal(closed, 1);
});

test("pending dashboard concurrency is bounded without blocking a later image request", { timeout: 3000 }, async (t) => {
  const gate = controlledDashboard();
  const input = new PassThrough();
  const output = new PassThrough();
  const imageId = `IWU-${"a".repeat(64)}`;
  const collected = collectReplies(output, 22);
  const running = runMcpServer({ input, output, dashboardClient: gate.client,
    store: { getById: () => ({ bytes: Buffer.from([1, 2, 3]), mimeType: "image/png" }) } });
  t.after(async () => { gate.release(); await running; });
  input.end([message(1, "initialize", { protocolVersion: "2025-11-25" }),
    ...Array.from({ length: 20 }, (_, index) => message(index + 2, "tools/call", { name: "iwu_dashboard_read", arguments: {} })),
    message(22, "tools/call", { name: "iwu_view_image", arguments: { id: imageId } }),
  ].map((item) => JSON.stringify(item)).join("\n") + "\n");
  await collected.arrived;
  assert.equal(gate.started, 8);
  assert.equal(collected.replies.filter((reply) => reply.error?.message === "Too many pending dashboard requests").length, 12);
  assert.equal(collected.replies.at(-1).result.content[1].type, "image");
  gate.release();
  await running;
  assert.equal(collected.replies.length, 22);
  assert.equal(new Set(collected.replies.map((reply) => reply.id)).size, 22);
});

test("concurrent asynchronous results remain complete JSON lines under output backpressure", async () => {
  const input = new PassThrough();
  const chunks = [];
  const output = new Writable({ highWaterMark: 1, write(chunk, _encoding, done) {
    chunks.push(Buffer.from(chunk)); setTimeout(done, 2);
  } });
  const dashboardClient = { async read() {
    await new Promise((resolve) => setTimeout(resolve, 2));
    return { settings: { enabled: true }, metrics: { totalRequests: 0, omittedImages: 0, savedBytes: 0 } };
  } };
  const running = runMcpServer({ input, output, store: {}, dashboardClient });
  input.end([message(1, "initialize", { protocolVersion: "2025-11-25" }),
    ...Array.from({ length: 6 }, (_, index) => message(index + 2, "tools/call", { name: "iwu_dashboard_read", arguments: {} })),
    message(8, "resources/list"),
  ].map((item) => JSON.stringify(item)).join("\n") + "\n");
  await running;
  const text = Buffer.concat(chunks).toString("utf8");
  assert.equal(text.endsWith("\n"), true);
  const replies = text.trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(replies.map((reply) => reply.id).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8]);
});
