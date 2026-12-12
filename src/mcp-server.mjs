import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { ImageStore } from "./store.mjs";

export const MODERN_PROTOCOL_VERSION = "2026-07-28";
export const LEGACY_PROTOCOL_VERSIONS = Object.freeze(["2025-11-25", "2024-11-05"]);
export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([
  MODERN_PROTOCOL_VERSION,
  ...LEGACY_PROTOCOL_VERSIONS,
]);
export const SERVER_INFO = Object.freeze({ name: "codex-image-window", version: "0.2.0" });

const MAX_INPUT_LINE_BYTES = 8 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 96 * 1024 * 1024;
const IMAGE_ID = /^IWU-[a-f0-9]{64}$/;
const TOOL_NAME = "iwu_view_image";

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
    tools: [IMAGE_TOOL],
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
    capabilities: { tools: {} },
    _meta: { "io.modelcontextprotocol/serverInfo": SERVER_INFO },
    instructions: "Use iwu_view_image with the exact IWU image id shown in a placeholder. The server reads only the local IWU image cache and never accepts file paths.",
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

export function createMcpDispatcher({ store } = {}) {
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
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
          instructions: "Use iwu_view_image with the exact IWU image id shown in a placeholder.",
        });
      case "notifications/initialized":
      case "notifications/cancelled":
        return null;
      case "tools/list":
        if (!modern && !legacyInitialized) return hasId(message) ? errorResponse(id, -32002, "MCP server is not initialized") : null;
        return hasId(message) ? response(id, toolListResult(modern)) : errorResponse(null, -32600, "tools/list requires a request id");
      case "tools/call": {
        if (!hasId(message)) return errorResponse(null, -32600, "tools/call requires a request id");
        if (!modern && !legacyInitialized) return errorResponse(id, -32002, "MCP server is not initialized");
        const result = callTool(message.params, store, modern);
        return result.protocolError ? { ...result.protocolError, id } : response(id, result.result);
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

export async function runMcpServer({ input = process.stdin, output = process.stdout, dataDir, store } = {}) {
  const root = dataDir ?? process.env.IWU_DATA_DIR ?? join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "image-window");
  const ownedStore = store ?? new ImageStore(join(root, "store"));
  const dispatch = createMcpDispatcher({ store: ownedStore });
  let pending = "";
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
          await writeMessage(output, errorResponse(null, -32600, "MCP message exceeds the stdio message limit"));
          continue;
        }
        let message;
        try { message = JSON.parse(line); }
        catch { await writeMessage(output, errorResponse(null, -32700, "Parse error")); continue; }
        try { await writeMessage(output, dispatch(message)); }
        catch { await writeMessage(output, errorResponse(hasId(message) ? message.id : null, -32000, "MCP request failed safely")); }
      }
    }
    pending += decoder.end();
    if (pending.trim()) await writeMessage(output, errorResponse(null, -32700, "Truncated MCP message"));
  } finally {
    if (!store && typeof ownedStore.close === "function") ownedStore.close();
  }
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
    await runMcpServer({ dataDir: root });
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
