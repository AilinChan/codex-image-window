import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ImageStore } from "../src/store.mjs";
import {
  MODERN_PROTOCOL_VERSION,
  createMcpDispatcher,
  runMcpServer,
} from "../src/mcp-server.mjs";

const imageId = "IWU-" + "a".repeat(64);
const image = { mimeType: "image/png", bytes: Buffer.from([137, 80, 78, 71, 0, 1, 2]) };

function store(value = image) {
  return { getById(id) { return id === imageId ? value : null; }, close() {} };
}

function request(id, method, params, metadata) {
  return JSON.stringify({
    jsonrpc: "2.0",
    id,
    method,
    ...(params === undefined ? {} : { params: { ...params, ...(metadata ? { _meta: metadata } : {}) } }),
  });
}

function modernMetadata() {
  return {
    "io.modelcontextprotocol/protocolVersion": MODERN_PROTOCOL_VERSION,
    "io.modelcontextprotocol/clientInfo": { name: "mcp-test", version: "1.0.0" },
    "io.modelcontextprotocol/clientCapabilities": {},
  };
}

test("modern discovery reports the dual-era protocol and tools capability", () => {
  const dispatch = createMcpDispatcher({ store: store() });
  const result = dispatch(JSON.parse(request("d", "server/discover", {}, modernMetadata())));
  assert.equal(result.result.supportedVersions.includes(MODERN_PROTOCOL_VERSION), true);
  assert.deepEqual(result.result.capabilities, { tools: {}, resources: {}, extensions: { "io.modelcontextprotocol/ui": {} } });
  assert.equal(result.result._meta["io.modelcontextprotocol/serverInfo"].name, "codex-image-window");
});

test("legacy initialize, tools/list, and tools/call return MCP-compatible results", () => {
  const dispatch = createMcpDispatcher({ store: store() });
  const initialized = dispatch(JSON.parse(request(1, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } })));
  assert.equal(initialized.result.protocolVersion, "2025-11-25");
  const listed = dispatch(JSON.parse(request(2, "tools/list", {})));
  assert.equal(listed.result.tools[0].name, "iwu_view_image");
  assert.equal("resultType" in listed.result, false);
  const called = dispatch(JSON.parse(request(3, "tools/call", { name: "iwu_view_image", arguments: { id: imageId } })));
  assert.equal(called.result.isError, false);
  assert.equal("resultType" in called.result, false);
  assert.equal(called.result.content[1].type, "image");
  assert.equal(called.result.content[1].data, image.bytes.toString("base64"));
});

test("invalid and expired ids are tool errors, never filesystem reads", () => {
  const dispatch = createMcpDispatcher({ store: store() });
  dispatch(JSON.parse(request(0, "initialize", { protocolVersion: "2025-11-25" })));
  const invalid = dispatch(JSON.parse(request(1, "tools/call", { name: "iwu_view_image", arguments: { id: "../../secret" } })));
  assert.equal(invalid.result.isError, true);
  const missing = dispatch(JSON.parse(request(2, "tools/call", { name: "iwu_view_image", arguments: { id: "IWU-" + "b".repeat(64) } })));
  assert.equal(missing.result.isError, true);
  const unknown = dispatch(JSON.parse(request(3, "tools/call", { name: "other", arguments: {} })));
  assert.equal(unknown.error.code, -32602);
});

test("unsupported protocol versions advertise supported versions", () => {
  const dispatch = createMcpDispatcher({ store: store() });
  const result = dispatch(JSON.parse(request(8, "tools/list", {}, { "io.modelcontextprotocol/protocolVersion": "1900-01-01" })));
  assert.equal(result.error.code, -32022);
  assert.equal(result.error.data.supported.includes(MODERN_PROTOCOL_VERSION), true);
});

test("modern requests use per-request metadata without initialize; initialize is legacy-only", () => {
  const dispatch = createMcpDispatcher({ store: store() });
  const call = dispatch(JSON.parse(request(1, "tools/call", { name: "iwu_view_image", arguments: { id: imageId } }, modernMetadata())));
  assert.equal(call.result.isError, false);
  assert.equal(call.result.resultType, "complete");
  const invalidModernInitialize = dispatch(JSON.parse(request(2, "initialize", { protocolVersion: MODERN_PROTOCOL_VERSION }, modernMetadata())));
  assert.equal(invalidModernInitialize.error.code, -32600);
  const missingMetadata = dispatch(JSON.parse(request(3, "tools/list", {}, { "io.modelcontextprotocol/protocolVersion": MODERN_PROTOCOL_VERSION })));
  assert.equal(missingMetadata.error.code, -32602);
});

test("the legacy dispatcher requires initialize before tools/list or tools/call", () => {
  const dispatch = createMcpDispatcher({ store: store() });
  assert.equal(dispatch(JSON.parse(request(1, "tools/list", {}))).error.code, -32002);
  const initialized = dispatch(JSON.parse(request(2, "initialize", { protocolVersion: "2024-11-05" })));
  assert.equal(initialized.result.protocolVersion, "2024-11-05");
  const tools = dispatch(JSON.parse(request(3, "tools/list", {}))).result.tools;
  assert.equal(tools.length, 6);
  assert.deepEqual(tools.filter((tool) => !tool._meta?.ui?.visibility || tool._meta.ui.visibility.includes("model")).map((tool) => tool.name), ["iwu_view_image"]);
});

test("stdio runner frames newline JSON, handles notifications and parse errors", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks = [];
  output.on("data", (chunk) => chunks.push(chunk));
  const running = runMcpServer({ input, output, store: store() });
  input.write(`${request(1, "initialize", { protocolVersion: "2025-11-25" })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  input.write("not-json\n");
  input.end();
  await running;
  const replies = Buffer.concat(chunks).toString("utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(replies.length, 2);
  assert.equal(replies[0].id, 1);
  assert.equal(replies[1].error.code, -32700);
});

test("MCP stdio remains available when optional proxy creation or listening fails", () => {
  const entrypoint = fileURLToPath(new URL("../src/mcp-server.mjs", import.meta.url));
  const cases = [
    { upstream: "file:///unsupported", port: "17893" },
    { upstream: "https://api.example.invalid/v1", port: "not-a-port" },
  ];
  for (const { upstream, port } of cases) {
    const root = mkdtempSync(join(tmpdir(), "iwu-mcp-startup-"));
    try {
      const result = spawnSync(process.execPath, [entrypoint], {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          CODEX_HOME: root,
          IWU_DATA_DIR: join(root, "cache"),
          IWU_CONFIG_FILE: join(root, "config.toml"),
          IWU_FOLLOW_CONFIG: "0",
          IWU_ROUTES_FILE: join(root, "no-routes.json"),
          IWU_UPSTREAM_BASE_URL: upstream,
          IWU_PROXY_PORT: port,
          IWU_PORT: port,
        },
        input: `${request(1, "initialize", { protocolVersion: "2025-11-25" })}\n`,
        timeout: 5000,
      });
      assert.equal(result.error, undefined);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stderr, /MCP image retrieval remains available/);
      const reply = JSON.parse(result.stdout.trim());
      assert.equal(reply.id, 1);
      assert.equal(reply.result.protocolVersion, "2025-11-25");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("MCP starts a routes-file proxy on IWU_PROXY_PORT and exits cleanly on stdio EOF", () => {
  const entrypoint = fileURLToPath(new URL("../src/mcp-server.mjs", import.meta.url));
  const root = mkdtempSync(join(tmpdir(), "iwu-mcp-routes-"));
  try {
    const routeFile = join(root, "routes.json");
    writeFileSync(routeFile, JSON.stringify({ version: 1, routes: [{
      id: "test",
      localBasePath: "/",
      upstreamBaseUrl: "https://api.example.invalid/v1",
    }] }));
    const result = spawnSync(process.execPath, [entrypoint], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        CODEX_HOME: root,
        IWU_DATA_DIR: join(root, "cache"),
        IWU_CONFIG_FILE: join(root, "config.toml"),
        IWU_FOLLOW_CONFIG: "0",
        IWU_ROUTES_FILE: routeFile,
        IWU_UPSTREAM_BASE_URL: "file:///ignored-by-routes-file",
        IWU_PROXY_PORT: "0",
        IWU_PORT: "not-a-port",
      },
      input: `${request(1, "initialize", { protocolVersion: "2025-11-25" })}\n`,
      timeout: 5000,
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /IWU proxy listening on http:\/\/127\.0\.0\.1:\d+\n/);
    const reply = JSON.parse(result.stdout.trim());
    assert.equal(reply.id, 1);
    assert.equal(reply.result.protocolVersion, "2025-11-25");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stdio retrieves a synthetic 10 MiB image from the real cache", async () => {
  const root = mkdtempSync(join(tmpdir(), "iwu-mcp-large-"));
  const store = new ImageStore(join(root, "store"), { maxBytes: 12 * 1024 * 1024, maxImageBytes: 11 * 1024 * 1024 });
  const bytes = Buffer.alloc(10 * 1024 * 1024, 0x5a);
  const sessionKey = "synthetic-large-image-session";
  const id = store.imageIdFor(sessionKey, "test-image-10mib");
  store.register(sessionKey, id, "image/png", bytes);
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks = [];
  output.on("data", (chunk) => chunks.push(chunk));
  try {
    const running = runMcpServer({ input, output, store });
    input.write(`${request(1, "initialize", { protocolVersion: "2025-11-25" })}\n`);
    input.end(`${request(2, "tools/call", { name: "iwu_view_image", arguments: { id } })}\n`);
    await running;
    const replies = Buffer.concat(chunks).toString("utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(replies.length, 2);
    const imageResult = replies[1].result.content.find((entry) => entry.type === "image");
    assert.equal(imageResult.mimeType, "image/png");
    assert.equal(Buffer.from(imageResult.data, "base64").equals(bytes), true);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("library MCP runner retrieves originals from the CODEX_HOME default store", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "iwu-mcp-home-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cache = new ImageStore(join(root, "image-window", "store"));
  const id = cache.imageIdFor("synthetic-home-session", "original");
  cache.register("synthetic-home-session", id, image.mimeType, image.bytes);
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks = [];
  output.on("data", (chunk) => chunks.push(chunk));
  const before = { CODEX_HOME: process.env.CODEX_HOME, IWU_DATA_DIR: process.env.IWU_DATA_DIR };
  let running;
  try {
    process.env.CODEX_HOME = root;
    delete process.env.IWU_DATA_DIR;
    running = runMcpServer({ input, output });
  } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  input.write(`${request(1, "initialize", { protocolVersion: "2025-11-25" })}\n`);
  input.end(`${request(2, "tools/call", { name: "iwu_view_image", arguments: { id } })}\n`);
  await running;
  const replies = Buffer.concat(chunks).toString("utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(replies[1].result.isError, false);
  assert.equal(replies[1].result.content[1].data, image.bytes.toString("base64"));
});
