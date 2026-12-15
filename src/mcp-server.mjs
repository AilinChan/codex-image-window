import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { ImageStore } from "./store.mjs";
import { createDashboardClient } from "./dashboard-client.mjs";
import { renderDashboardPage } from "./dashboard-page.mjs";

export const MODERN_PROTOCOL_VERSION = "2026-07-28";
export const LEGACY_PROTOCOL_VERSIONS = Object.freeze(["2025-11-25", "2024-11-05"]);
export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([
  MODERN_PROTOCOL_VERSION,
  ...LEGACY_PROTOCOL_VERSIONS,
]);
export const SERVER_INFO = Object.freeze({ name: "codex-image-window", version: "0.3.1" });

const MAX_INPUT_LINE_BYTES = 8 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 96 * 1024 * 1024;
const MAX_PENDING_DASHBOARD_CALLS = 8;
const IMAGE_ID = /^IWU-[a-f0-9]{64}$/;
const TOOL_NAME = "iwu_view_image";
export const DASHBOARD_URI = "ui://codex-image-window/dashboard";
const DASHBOARD_MIME_TYPE = "text/html;profile=mcp-app";
const EMPTY_SCHEMA = { type: "object", additionalProperties: false, properties: {} };
const CAPABILITIES = { tools: {}, resources: {}, extensions: { "io.modelcontextprotocol/ui": {} } };
const DASHBOARD_ACTIONS = Object.freeze({ iwu_dashboard: "read", iwu_dashboard_read: "read",
  iwu_dashboard_configure: "configure", iwu_dashboard_reset: "reset", iwu_dashboard_ack: "ack" });
const DASHBOARD_ERRORS = new Set(["dashboard-unavailable", "dashboard-timeout", "dashboard-invalid-response",
  "invalid-settings", "config-save-failed"]);
const NONNEGATIVE_INTEGER = { type: "integer", minimum: 0 };
const NULLABLE_TIMESTAMP = { type: ["string", "null"], format: "date-time" };
const DASHBOARD_ERROR_RECORD = { type: "object", additionalProperties: false,
  properties: { at: NULLABLE_TIMESTAMP, code: { type: "string" } }, required: ["at", "code"] };
const DASHBOARD_ERROR_SCHEMA = { type: "object", additionalProperties: false,
  properties: { error: { type: "string", enum: [...DASHBOARD_ERRORS] } }, required: ["error"] };
const DASHBOARD_METRICS_SCHEMA = {
  type: "object", additionalProperties: false,
  properties: {
    totalRequests: NONNEGATIVE_INTEGER, inFlight: NONNEGATIVE_INTEGER, failedRequests: NONNEGATIVE_INTEGER,
    completedRequests: NONNEGATIVE_INTEGER, analyzedRequests: NONNEGATIVE_INTEGER, beforeBytes: NONNEGATIVE_INTEGER,
    afterBytes: NONNEGATIVE_INTEGER, savedBytes: { type: "integer" }, candidates: NONNEGATIVE_INTEGER,
    omittedImages: NONNEGATIVE_INTEGER, firstExposure: NONNEGATIVE_INTEGER,
  },
  required: ["totalRequests", "inFlight", "failedRequests", "completedRequests", "analyzedRequests", "beforeBytes",
    "afterBytes", "savedBytes", "candidates", "omittedImages", "firstExposure"],
};
const DASHBOARD_REQUEST_SCHEMA = {
  type: "object", additionalProperties: false,
  properties: {
    startedAt: NULLABLE_TIMESTAMP, status: { type: ["integer", "null"], minimum: 0, maximum: 599 }, completed: { type: "boolean" },
    error: { type: ["string", "null"] }, durationMs: { type: ["integer", "null"], minimum: 0 },
    beforeBytes: NONNEGATIVE_INTEGER, afterBytes: NONNEGATIVE_INTEGER, savedBytes: { type: "integer" },
    candidates: NONNEGATIVE_INTEGER, omitted: NONNEGATIVE_INTEGER, firstExposure: NONNEGATIVE_INTEGER,
    reason: { type: ["string", "null"] },
  },
  required: ["startedAt", "status", "completed", "error", "durationMs", "beforeBytes", "afterBytes", "savedBytes",
    "candidates", "omitted", "firstExposure", "reason"],
};
const DASHBOARD_SNAPSHOT_SCHEMA = {
  type: "object", additionalProperties: false,
  properties: {
    status: { type: "object", additionalProperties: false,
      properties: { application: { type: "string", const: "codex-image-window" }, version: { type: "string" },
        pid: NONNEGATIVE_INTEGER, routeCount: NONNEGATIVE_INTEGER, followingConfig: { type: "boolean" } },
      required: ["application", "pid", "routeCount"] },
    settings: { type: "object", additionalProperties: false,
      properties: { enabled: { type: "boolean" }, keepLatest: { type: "integer", minimum: 1, maximum: 100 },
        upstreamTimeoutMs: { type: "integer", minimum: 1 } },
      required: ["enabled", "keepLatest", "upstreamTimeoutMs"] },
    metrics: DASHBOARD_METRICS_SCHEMA,
    recentRequests: { type: "array", items: DASHBOARD_REQUEST_SCHEMA },
    errors: { type: "array", items: DASHBOARD_ERROR_RECORD },
    lastError: { anyOf: [{ type: "null" }, DASHBOARD_ERROR_RECORD] },
    startedAt: NULLABLE_TIMESTAMP, metricsSince: NULLABLE_TIMESTAMP,
  },
  required: ["status", "settings", "metrics", "recentRequests", "errors", "lastError", "startedAt", "metricsSince"],
};
const DASHBOARD_OUTPUT_SCHEMA = { oneOf: [DASHBOARD_SNAPSHOT_SCHEMA, DASHBOARD_ERROR_SCHEMA] };
const DASHBOARD_RESOURCE = Object.freeze({ uri: DASHBOARD_URI, name: "IWU dashboard",
  description: "Live local image-window metrics, errors and settings.", mimeType: DASHBOARD_MIME_TYPE });

export const DASHBOARD_TOOLS = Object.freeze([
  { name: "iwu_dashboard", title: "图片窗口",
    description: "Open the IWU dashboard and read real local request-payload metrics, image omissions, errors and settings.",
    inputSchema: EMPTY_SCHEMA, outputSchema: DASHBOARD_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: { ui: { resourceUri: DASHBOARD_URI, visibility: ["app"] },
      "openai/ui": { entrypoints: [{ type: "global" }, { type: "thread" }] } } },
  { name: "iwu_dashboard_read", title: "Refresh IWU dashboard",
    description: "Read the local dashboard snapshot.", inputSchema: EMPTY_SCHEMA, outputSchema: DASHBOARD_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true, openWorldHint: false }, _meta: { ui: { visibility: ["app"] } } },
  { name: "iwu_dashboard_configure", title: "Save IWU settings",
    description: "Update the local image-window settings for subsequent requests.",
    inputSchema: { type: "object", additionalProperties: false, properties: {
      enabled: { type: "boolean" }, keepLatest: { type: "integer", minimum: 1, maximum: 100 },
      upstreamTimeoutMs: { type: "integer", minimum: 1000, maximum: 1_800_000 },
    } }, outputSchema: DASHBOARD_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: { ui: { visibility: ["app"] } } },
  { name: "iwu_dashboard_reset", title: "Reset IWU counters",
    description: "Reset dashboard counters while retaining settings, image cache and active request count.",
    inputSchema: EMPTY_SCHEMA, outputSchema: DASHBOARD_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: { ui: { visibility: ["app"] } } },
  { name: "iwu_dashboard_ack", title: "Acknowledge IWU error",
    description: "Clear the active error indicator while retaining error history.", inputSchema: EMPTY_SCHEMA,
    outputSchema: DASHBOARD_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: { ui: { visibility: ["app"] } } },
]);

export const IMAGE_TOOL = Object.freeze({
  name: TOOL_NAME,
  title: "View an omitted IWU image",
  description: "Retrieve one original image that the IWU rolling window replaced with a placeholder. Use only an IWU image id from the placeholder; ids expire with the local image cache.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      id: {
        type: "string",
        pattern: "^IWU-[a-f0-9]{64}$",
        description: "Opaque IWU image id copied from an omission placeholder.",
      },
    },
    required: ["id"],
  },
});

function response(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function errorResponse(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: "2.0", id: id ?? null, error };
}

function hasId(message) {
  return Object.hasOwn(message, "id") && ((typeof message.id === "string" && message.id.length > 0)
    || (typeof message.id === "number" && Number.isFinite(message.id)));
}

function requestedVersion(message) {
  const metadata = message?.params?._meta ?? message?._meta;
  const modern = metadata?.["io.modelcontextprotocol/protocolVersion"];
  if (typeof modern === "string") return modern;
  if (message?.method === "initialize" && typeof message?.params?.protocolVersion === "string") return message.params.protocolVersion;
  return null;
}

function checkVersion(message) {
  const requested = requestedVersion(message);
  if (!requested || SUPPORTED_PROTOCOL_VERSIONS.includes(requested)) return null;
  return errorResponse(message.id, -32022, "Unsupported protocol version", {
    supported: [...SUPPORTED_PROTOCOL_VERSIONS],
    requested,
  });
}

function toolListResult(modern) {
  const result = {
    tools: [IMAGE_TOOL, ...DASHBOARD_TOOLS],
  };
  if (modern) {
    result.resultType = "complete";
    result.ttlMs = 300_000;
    result.cacheScope = "private";
  }
  return result;
}

function discoverResult() {
  return {
    resultType: "complete",
    supportedVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
    capabilities: CAPABILITIES,
    _meta: { "io.modelcontextprotocol/serverInfo": SERVER_INFO },
    instructions: "Use iwu_view_image with the exact IWU image id shown in a placeholder; file paths are not accepted.",
    ttlMs: 300_000,
    cacheScope: "private",
  };
}

function toolError(message, modern) {
  return {
    ...(modern ? { resultType: "complete" } : {}),
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

function toolSuccess(image, modern) {
  return {
    ...(modern ? { resultType: "complete" } : {}),
    isError: false,
    content: [
      { type: "text", text: "Retrieved the original IWU image." },
      { type: "image", data: image.bytes.toString("base64"), mimeType: image.mimeType },
    ],
  };
}

function dashboardToolError(code, modern) {
  return { ...toolError(`IWU dashboard: ${code}.`, modern), structuredContent: { error: code } };
}

function callDashboard(params, dashboard, modern) {
  const action = DASHBOARD_ACTIONS[params.name];
  const args = action === "read" ? params.arguments ?? {} : params.arguments;
  if (!args || typeof args !== "object" || Array.isArray(args)
    || (action !== "configure" && Object.keys(args).length > 0)
    || (action === "configure" && Object.keys(args).some((key) => key === "enabled" ? typeof args.enabled !== "boolean"
      : key === "keepLatest" ? !Number.isSafeInteger(args.keepLatest) || args.keepLatest < 1 || args.keepLatest > 100
        : key !== "upstreamTimeoutMs" || !Number.isSafeInteger(args.upstreamTimeoutMs) || args.upstreamTimeoutMs < 1000 || args.upstreamTimeoutMs > 1_800_000))) {
    return { result: dashboardToolError("invalid-settings", modern) };
  }
  return Promise.resolve().then(() => dashboard[action](args)).then((snapshot) => ({ result: {
    ...(modern ? { resultType: "complete" } : {}), isError: false, structuredContent: snapshot,
    content: [{ type: "text", text: `IWU dashboard: ${snapshot.settings.enabled ? "enabled" : "disabled"}; ${snapshot.metrics.totalRequests} requests; ${snapshot.metrics.omittedImages} images omitted; request payload reduction ${snapshot.metrics.savedBytes} bytes.` }],
  } })).catch((error) => ({ result: dashboardToolError(DASHBOARD_ERRORS.has(error?.code) ? error.code : "dashboard-unavailable", modern) }));
}

function callTool(params, store, modern) {
  if (!params || typeof params !== "object" || Array.isArray(params) || params.name !== TOOL_NAME) {
    return { protocolError: errorResponse(null, -32602, "Unknown tool") };
  }
  const args = params.arguments;
  if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).some((key) => key !== "id")
    || typeof args.id !== "string" || !IMAGE_ID.test(args.id)) {
    return { result: toolError("Invalid image id. Use the IWU id from an omission placeholder.", modern) };
  }
  try {
    const image = typeof store?.getById === "function" ? store.getById(args.id) : null;
    if (!image) return { result: toolError("The IWU image was not found or has expired.", modern) };
    if (!Buffer.isBuffer(image.bytes) || typeof image.mimeType !== "string") return { result: toolError("The IWU image cache entry is invalid.", modern) };
    return { result: toolSuccess(image, modern) };
  } catch {
    return { result: toolError("The IWU image could not be read safely.", modern) };
  }
}

function validModernMetadata(message) {
  const metadata = message?.params?._meta ?? message?._meta;
  return metadata?.["io.modelcontextprotocol/protocolVersion"] === MODERN_PROTOCOL_VERSION
    && typeof metadata?.["io.modelcontextprotocol/clientInfo"]?.name === "string"
    && typeof metadata?.["io.modelcontextprotocol/clientInfo"]?.version === "string"
    && metadata?.["io.modelcontextprotocol/clientCapabilities"] !== null
    && typeof metadata?.["io.modelcontextprotocol/clientCapabilities"] === "object"
    && !Array.isArray(metadata["io.modelcontextprotocol/clientCapabilities"]);
}

export function createMcpDispatcher({ store, dashboardClient, dataDir, port } = {}) {
  const dashboard = dashboardClient ?? createDashboardClient({ dataDir, port });
  let legacyInitialized = false;
  return (message) => {
    if (!message || typeof message !== "object" || Array.isArray(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      return errorResponse(hasId(message ?? {}) ? message.id : null, -32600, "Invalid JSON-RPC request");
    }
    const versionError = checkVersion(message);
    if (versionError) return versionError;
    const modern = requestedVersion(message) === MODERN_PROTOCOL_VERSION;
    if (modern && !validModernMetadata(message)) {
      return errorResponse(hasId(message) ? message.id : null, -32602, "Modern MCP requests require protocolVersion, clientInfo, and clientCapabilities metadata");
    }
    const id = hasId(message) ? message.id : null;
    switch (message.method) {
      case "server/discover":
        return hasId(message) ? response(id, discoverResult()) : errorResponse(null, -32600, "server/discover requires a request id");
      case "initialize":
        if (!hasId(message)) return errorResponse(null, -32600, "initialize requires a request id");
        if (modern) return errorResponse(id, -32600, "Modern MCP clients must use server/discover; initialize is legacy-only");
        legacyInitialized = true;
        return response(id, {
          protocolVersion: typeof message.params?.protocolVersion === "string" && LEGACY_PROTOCOL_VERSIONS.includes(message.params.protocolVersion)
            ? message.params.protocolVersion
            : LEGACY_PROTOCOL_VERSIONS[0],
          capabilities: CAPABILITIES,
          serverInfo: SERVER_INFO,
          instructions: "Use iwu_view_image with the exact IWU image id shown in a placeholder.",
        });
      case "notifications/initialized":
      case "notifications/cancelled":
        return null;
      case "tools/list":
        if (!modern && !legacyInitialized) return hasId(message) ? errorResponse(id, -32002, "MCP server is not initialized") : null;
        return hasId(message) ? response(id, toolListResult(modern)) : errorResponse(null, -32600, "tools/list requires a request id");
      case "resources/list":
      case "resources/templates/list":
      case "resources/read": {
        if (!hasId(message)) return errorResponse(null, -32600, "Resource requests require a request id");
        if (!modern && !legacyInitialized) return errorResponse(id, -32002, "MCP server is not initialized");
        if (message.method !== "resources/read") {
          const inventory = message.method === "resources/list" ? { resources: [DASHBOARD_RESOURCE] } : { resourceTemplates: [] };
          return response(id, { ...(modern ? { resultType: "complete", ttlMs: 300_000, cacheScope: "private" } : {}), ...inventory });
        }
        if (message.params?.uri !== DASHBOARD_URI) return errorResponse(id, -32602, "Unknown resource");
        return response(id, { ...(modern ? { resultType: "complete" } : {}), contents: [{
          uri: DASHBOARD_URI, mimeType: DASHBOARD_MIME_TYPE, text: renderDashboardPage({ embedded: true }),
          _meta: { ui: { prefersBorder: false, csp: { connectDomains: [], resourceDomains: [], frameDomains: [] } } },
        }] });
      }
      case "tools/call": {
        if (!hasId(message)) return errorResponse(null, -32600, "tools/call requires a request id");
        if (!modern && !legacyInitialized) return errorResponse(id, -32002, "MCP server is not initialized");
        const result = Object.hasOwn(DASHBOARD_ACTIONS, message.params?.name ?? "")
          ? callDashboard(message.params, dashboard, modern) : callTool(message.params, store, modern);
        const reply = (value) => value.protocolError ? { ...value.protocolError, id } : response(id, value.result);
        return typeof result?.then === "function" ? result.then(reply) : reply(result);
      }
      default:
        return hasId(message) ? errorResponse(id, -32601, `Method not found: ${message.method}`) : null;
    }
  };
}

async function writeMessage(output, message) {
  if (!message) return;
  const line = JSON.stringify(message);
  if (Buffer.byteLength(line, "utf8") > MAX_OUTPUT_BYTES) {
    await writeMessage(output, errorResponse(hasId(message) ? message.id : null, -32000, "MCP response exceeds the stdio message limit"));
    return;
  }
  if (output.write(`${line}\n`)) return;
  await new Promise((resolve, reject) => {
    const cleanup = () => {
      output.removeListener("drain", onDrain);
      output.removeListener("error", onError);
    };
    const onDrain = () => { cleanup(); resolve(); };
    const onError = (error) => { cleanup(); reject(error); };
    output.once("drain", onDrain);
    output.once("error", onError);
  });
}

export async function runMcpServer({ input = process.stdin, output = process.stdout, dataDir, store, dashboardClient, dashboardPort } = {}) {
  const root = dataDir ?? process.env.IWU_DATA_DIR ?? join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "image-window");
  const ownedStore = store ?? new ImageStore(join(root, "store"));
  const dispatch = createMcpDispatcher({ store: ownedStore, dashboardClient, dataDir: root, port: dashboardPort });
  let pending = "";
  const pendingReplies = new Set();
  let outputQueue = Promise.resolve();
  let outputError;
  const send = (reply) => {
    outputQueue = outputQueue.then(() => outputError ? undefined : writeMessage(output, reply)).catch((error) => {
      outputError ??= error;
      input.destroy?.();
    });
    return outputQueue;
  };
  const decoder = new StringDecoder("utf8");
  try {
    for await (const chunk of input) {
      pending += Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk);
      if (Buffer.byteLength(pending, "utf8") > MAX_INPUT_LINE_BYTES * 2) throw new Error("MCP input buffer exceeds the stdio message limit");
      let newline;
      while ((newline = pending.indexOf("\n")) >= 0) {
        let line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (!line) continue;
        if (Buffer.byteLength(line, "utf8") > MAX_INPUT_LINE_BYTES) {
          await send(errorResponse(null, -32600, "MCP message exceeds the stdio message limit"));
          continue;
        }
        let message;
        try { message = JSON.parse(line); }
        catch { await send(errorResponse(null, -32700, "Parse error")); continue; }
        if (pendingReplies.size >= MAX_PENDING_DASHBOARD_CALLS && message?.method === "tools/call"
          && Object.hasOwn(DASHBOARD_ACTIONS, message.params?.name ?? "")) {
          await send(errorResponse(hasId(message) ? message.id : null, -32000, "Too many pending dashboard requests"));
          continue;
        }
        try {
          const result = dispatch(message);
          if (typeof result?.then === "function") {
            const pendingReply = Promise.resolve(result).then(send, () =>
              send(errorResponse(hasId(message) ? message.id : null, -32000, "MCP request failed safely")))
              .finally(() => pendingReplies.delete(pendingReply));
            pendingReplies.add(pendingReply);
          } else await send(result);
        } catch { await send(errorResponse(hasId(message) ? message.id : null, -32000, "MCP request failed safely")); }
      }
    }
    pending += decoder.end();
    if (pending.trim()) await send(errorResponse(null, -32700, "Truncated MCP message"));
  } finally {
    await Promise.allSettled([...pendingReplies]);
    await outputQueue;
    if (!store && typeof ownedStore.close === "function") ownedStore.close();
  }
  if (outputError) throw outputError;
}

async function main() {
  const root = process.env.IWU_DATA_DIR ?? join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "image-window");
  let runtime = null;
  const routePath = process.env.IWU_ROUTES_FILE
    ?? join(root, "routes.json");
  const hasProviderRoutes = existsSync(routePath);
  if (hasProviderRoutes || process.env.IWU_UPSTREAM_BASE_URL || process.env.IWU_FOLLOW_CONFIG === "1") {
    try {
      if (process.env.IWU_DETACH_PROXY === "1") {
        const { ensureProxyService } = await import("./proxy-service.mjs");
        runtime = await ensureProxyService({ dataDir: root });
      } else {
        const { startConfiguredProxy } = await import("./configured-proxy.mjs");
        runtime = await startConfiguredProxy({ dataDir: root });
      }
      process.stderr.write(`IWU proxy ${runtime.reused ? "reusing" : "listening on"} http://127.0.0.1:${runtime.port}\n`);
    } catch {
      runtime = null;
      process.stderr.write("IWU proxy failed to start; MCP image retrieval remains available. Check URL and port configuration.\n");
    }
  }
  let closePromise = null;
  const close = () => {
    if (closePromise) return closePromise;
    process.stdin.destroy();
    if (!runtime) return Promise.resolve();
    closePromise = runtime.close();
    return closePromise;
  };
  process.once("SIGINT", () => { void close(); });
  process.once("SIGTERM", () => { void close(); });
  try {
    await runMcpServer({ dataDir: root, dashboardPort: runtime?.port });
  } finally {
    await close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    process.stderr.write(`IWU MCP server failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
