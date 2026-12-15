import { createServer } from "node:http";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { zstdCompress, zstdDecompress, constants as zlibConstants } from "node:zlib";
import { ImageStore } from "./store.mjs";
import { rewriteImageWindow, sessionKeyFromRequest, threadKeyFromRequest, turnIdFromRequest } from "./policy.mjs";
import { observeResponseEvidence } from "./response-evidence.mjs";
import { createDashboard } from "./dashboard.mjs";

const DEFAULT_REQUEST_BYTES = 256 * 1024 * 1024;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 300_000;
const RESPONSE_COMPLETE_DRAIN_MS = 10_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 5_000;
const RESPONSE_CONTENT_TYPE = /^application\/json(?:\s*;|$)/i;
const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer",
  "transfer-encoding", "upgrade", "host", "x-iwu-proxy-token", "x-iwu-dashboard-token",
]);
const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);
const proxyShutdowns = new WeakMap();
const compress = promisify(zstdCompress);
const decompress = promisify(zstdDecompress);

function safeHeaders(source) {
  const connectionTokens = new Set(String(source.connection ?? "").split(",").map((value) => value.trim().toLowerCase()).filter(Boolean));
  const headers = {};
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined || HOP_BY_HOP.has(name.toLowerCase()) || connectionTokens.has(name.toLowerCase())) continue;
    headers[name] = value;
  }
  return headers;
}

function parseBaseUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new TypeError("An upstream base URL must be an absolute HTTP(S) URL"); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new TypeError("Upstream URL must use HTTP(S) and must not contain credentials, query, or fragment");
  }
  url.pathname = url.pathname.replace(/\/+$/, "");
  if (!url.pathname) url.pathname = "/";
  return url;
}

function parseLocalBasePath(value) {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//")
    || value.length > 512 || value.includes("%") || /[?#\\\r\n\0]/.test(value)) {
    throw new TypeError("Provider localBasePath must be a safe absolute path");
  }
  if (value === "/") return value;
  const segments = value.split("/").slice(1);
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new TypeError("Provider localBasePath must not contain empty or dot segments");
  }
  return value;
}

function parseRoutes(options, listenPort) {
  const configured = options.routes ?? [{
    id: "default",
    localBasePath: "/",
    upstreamBaseUrl: options.upstreamBaseUrl ?? process.env.IWU_UPSTREAM_BASE_URL ?? "",
  }];
  if (!Array.isArray(configured) || configured.length < 1 || configured.length > 64) {
    throw new TypeError("At least one and at most 64 provider routes are required");
  }
  const routes = configured.map((route) => {
    if (!route || typeof route !== "object" || Array.isArray(route)
      || typeof route.id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(route.id)) {
      throw new TypeError("Provider routes require a simple id");
    }
    const localBasePath = parseLocalBasePath(route.localBasePath);
    const base = parseBaseUrl(route.upstreamBaseUrl);
    const upstreamPort = Number(base.port || (base.protocol === "https:" ? 443 : 80));
    if (isLoopbackHostname(base.hostname) && upstreamPort === listenPort) {
      throw new TypeError("A provider route cannot point back to the IWU proxy");
    }
    return Object.freeze({ id: route.id, localBasePath, base });
  });
  const ids = new Set();
  const paths = new Set();
  for (const route of routes) {
    if (ids.has(route.id) || paths.has(route.localBasePath)) throw new TypeError("Provider route ids and paths must be unique");
    ids.add(route.id);
    paths.add(route.localBasePath);
  }
  if (routes.some((route) => route.localBasePath === "/") && routes.length !== 1) {
    throw new TypeError("The catch-all provider route must be used alone");
  }
  for (const first of routes) {
    for (const second of routes) {
      if (first === second) continue;
      if (second.localBasePath.startsWith(`${first.localBasePath}/`)) {
        throw new TypeError("Provider route paths cannot overlap");
      }
    }
  }
  return routes;
}

function routeRequest(routes, requestUrl) {
  if (typeof requestUrl !== "string") throw new TypeError("Invalid request path");
  const queryIndex = requestUrl.indexOf("?");
  const rawPath = queryIndex < 0 ? requestUrl : requestUrl.slice(0, queryIndex);
  if (!rawPath.startsWith("/") || rawPath.startsWith("//") || rawPath.includes("\\")
    || /%(?:2e|2f|5c)/i.test(rawPath) || /[\r\n\0#]/.test(requestUrl)
    || rawPath.split("/").some((part) => part === "." || part === "..")) {
    throw new TypeError("Invalid request path");
  }
  const route = routes.find((candidate) => candidate.localBasePath === "/"
    || rawPath === candidate.localBasePath || rawPath.startsWith(`${candidate.localBasePath}/`));
  if (!route) return null;
  const suffix = route.localBasePath === "/" ? rawPath : rawPath.slice(route.localBasePath.length) || "/";
  return { route, requestUrl: `${suffix}${queryIndex < 0 ? "" : requestUrl.slice(queryIndex)}` };
}

function isSelfTarget(target, server) {
  const address = server.address();
  if (!address || typeof address === "string") return false;
  const port = Number(target.port || (target.protocol === "https:" ? 443 : 80));
  return isLoopbackHostname(target.hostname) && port === address.port;
}

function isLoopbackHostname(hostname) {
  return LOOPBACK.has(hostname.toLowerCase().replace(/^\[|\]$/g, ""));
}

export function defaultRoutesFilePath() {
  return process.env.IWU_ROUTES_FILE
    ?? join(process.env.IWU_DATA_DIR ?? join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "image-window"), "routes.json");
}

export function loadProviderRoutes(path = defaultRoutesFilePath()) {
  const config = JSON.parse(readFileSync(path, "utf8"));
  if (!config || config.version !== 1 || !Array.isArray(config.routes)) {
    throw new TypeError("Provider routes file must contain version 1 and a routes array");
  }
  return config.routes;
}

function targetFor(base, requestUrl) {
  const rawPath = typeof requestUrl === "string" ? requestUrl.split("?", 1)[0] : "";
  if (typeof requestUrl !== "string" || !requestUrl.startsWith("/") || requestUrl.startsWith("//")
    || rawPath.includes("\\") || /%(?:2e|2f|5c)/i.test(rawPath) || /[\r\n\0#]/.test(requestUrl)) {
    throw new TypeError("Invalid request path");
  }
  const incoming = new URL(requestUrl, "http://iwu.local");
  if (rawPath.split("/").some((part) => part === "." || part === "..")) throw new TypeError("Invalid request path");
  const basePath = base.pathname.replace(/\/+$/, "");
  const pathname = incoming.pathname;
  const suffix = basePath.endsWith("/v1") && (pathname === "/v1" || pathname.startsWith("/v1/"))
    ? pathname.slice(3) || "/"
    : pathname;
  const target = new URL(base.href);
  target.pathname = `${basePath === "/" ? "" : basePath}${suffix || "/"}`;
  target.search = incoming.search;
  if (!target.pathname.startsWith(`${basePath === "/" ? "" : basePath}/`) && target.pathname !== basePath) {
    throw new TypeError("Request path escaped the upstream API base path");
  }
  return target;
}

function responsesEncoding(req) {
  if (req.method !== "POST") return null;
  const pathname = String(req.url ?? "").split(/[?#]/, 1)[0];
  if (!/(?:^|\/)responses$/.test(pathname)) return null;
  const type = String(req.headers["content-type"] ?? "");
  const encoding = String(req.headers["content-encoding"] ?? "").trim().toLowerCase() || "identity";
  return RESPONSE_CONTENT_TYPE.test(type) && (encoding === "identity" || encoding === "zstd") ? encoding : null;
}

async function readBoundedBody(request, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error("Request body exceeds configured limit"), { statusCode: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function writeError(response, status, message) {
  if (response.headersSent || response.destroyed) {
    response.destroy();
    return;
  }
  const body = Buffer.from(JSON.stringify({ error: { message, type: "iwu_proxy_error" } }));
  response.writeHead(status, { "content-type": "application/json", "content-length": body.length, "cache-control": "no-store" });
  response.end(body);
}

function markResponseHeaders(response, upstreamResponse) {
  const headers = safeHeaders(upstreamResponse.headers);
  response.writeHead(upstreamResponse.statusCode ?? 502, headers);
}

function sendBufferedBody(outgoing, body) {
  let offset = 0;
  const write = () => {
    if (outgoing.destroyed || outgoing.writableEnded) return;
    while (offset < body.length) {
      const end = Math.min(offset + 64 * 1024, body.length);
      const chunk = body.subarray(offset, end);
      offset = end;
      if (!outgoing.write(chunk)) {
        outgoing.once("drain", write);
        return;
      }
    }
    outgoing.end();
  };
  outgoing.once("close", () => outgoing.removeListener("drain", write));
  write();
}

function limitListenAddress(server, defaultHost, defaultPort) {
  const original = server.listen.bind(server);
  server.listen = (...arguments_) => {
    const args = [...arguments_];
    if (args[0] && typeof args[0] === "object") {
      if (args[0].path || args[0].fd || args[0].handle) throw new TypeError("The IWU proxy only supports a loopback TCP listener");
      const host = args[0].host ?? defaultHost;
      if (!LOOPBACK.has(host)) throw new TypeError("The IWU proxy may bind only to loopback");
      args[0] = { ...args[0], host };
    } else {
      const port = args[0] ?? defaultPort;
      if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new TypeError("Invalid proxy port");
      args[0] = port;
      if (typeof args[1] === "string") {
        if (!LOOPBACK.has(args[1])) throw new TypeError("The IWU proxy may bind only to loopback");
      } else {
        args.splice(1, 0, defaultHost);
      }
    }
    return original(...args);
  };
}

function equalToken(supplied, expected) {
  if (typeof supplied !== "string" || typeof expected !== "string") return false;
  const suppliedBytes = Buffer.from(supplied);
  const expectedBytes = Buffer.from(expected);
  return suppliedBytes.length === expectedBytes.length && timingSafeEqual(suppliedBytes, expectedBytes);
}

function forward(request, response, target, body, delivery, { maxRequestBytes, upstreamTimeoutMs, telemetry, finishRequest, observeCompletion = false }) {
  const client = target.protocol === "https:" ? httpsRequest : httpRequest;
  const headers = safeHeaders(request.headers);
  headers.host = target.host;
  if (body !== null) {
    delete headers["transfer-encoding"];
    headers["content-length"] = String(body.length);
  }
  if (delivery?.observe) headers["accept-encoding"] = "identity";

  let downstreamClosed = false;
  let deliveryCommitted = false;
  let terminalEventSeen = false;
  let terminalDrainPending = false;
  let terminalDrainSucceeded = false;
  let terminalDrainTimer;
  let incomingResponse;
  let sizeRejected = false;
  const outgoing = client(target, { method: request.method, headers });
  outgoing.setTimeout(upstreamTimeoutMs, () => {
    telemetry?.error("upstream-timeout");
    outgoing.destroy(new Error("Upstream request timed out"));
  });
  const failDrain = (reason) => {
    clearTimeout(terminalDrainTimer);
    terminalDrainPending = false;
    telemetry?.error(reason);
    finishRequest?.();
    if (!incomingResponse.complete && !incomingResponse.destroyed) incomingResponse.destroy();
  };
  const cancel = () => {
    if (downstreamClosed) return;
    downstreamClosed = true;
    if (terminalEventSeen && !incomingResponse.complete && !outgoing.destroyed && !request.aborted) {
      // Codex can close at response.completed while a gateway is still flushing
      // the last HTTP chunk. Require clean EOF and bound even a stream of heartbeats.
      terminalDrainPending = true;
      // Detach first so pipe's close handler cannot pause the remaining SSE reads.
      incomingResponse.unpipe(response);
      incomingResponse.resume();
      terminalDrainTimer = setTimeout(() => failDrain("upstream-timeout"),
        Math.min(upstreamTimeoutMs, RESPONSE_COMPLETE_DRAIN_MS));
      terminalDrainTimer.unref?.();
      return;
    }
    telemetry?.error("downstream-disconnected");
    if (!outgoing.destroyed) outgoing.destroy(new Error("Downstream disconnected"));
    finishRequest?.();
  };
  response.once("close", () => {
    if (!response.writableFinished) cancel();
  });
  request.once("aborted", cancel);

  outgoing.once("response", (incoming) => {
    incomingResponse = incoming;
    const status = incoming.statusCode ?? 502;
    if (status >= 400) telemetry?.error(`upstream-http-${status}`);
    incoming.setTimeout(upstreamTimeoutMs, () => {
      telemetry?.error("upstream-timeout");
      incoming.destroy(new Error("Upstream response timed out"));
    });
    markResponseHeaders(response, incoming);
    const inspectStream = observeCompletion
      && /^text\/event-stream(?:\s*;|$)/i.test(String(incoming.headers["content-type"] ?? ""))
      && /^(?:identity)?$/i.test(String(incoming.headers["content-encoding"] ?? "").trim());
    if ((delivery?.observe || inspectStream) && status >= 200 && status < 300) {
      observeResponseEvidence(incoming, incoming.headers, true, (evidence) => {
        if (!evidence?.completed) {
          if (!["awaiting-response-completed", "unsupported-content-type", "unsupported-content-encoding"].includes(evidence?.reason)) {
            terminalEventSeen = false;
            const reason = evidence?.reason ?? "response-not-confirmed";
            if (terminalDrainPending) failDrain(reason);
            else telemetry?.error(reason);
          }
          return;
        }
        terminalDrainSucceeded = terminalDrainPending;
        if (terminalDrainPending) {
          clearTimeout(terminalDrainTimer);
          terminalDrainPending = false;
        }
        telemetry?.completed();
        const commit = () => {
          if (!delivery?.observe) return;
          const fullyDelivered = response.writableFinished && !response.destroyed;
          const terminalDelivered = terminalDrainSucceeded && incoming.complete === true && !request.aborted;
          if (deliveryCommitted || (!fullyDelivered && !terminalDelivered) || request.aborted) return;
          deliveryCommitted = true;
          try { delivery.store.markDelivered(delivery.sessionKey, delivery.imageIds); }
          catch { telemetry?.error("store-or-policy-error"); }
        };
        if (terminalDrainSucceeded) {
          commit();
          finishRequest?.({ terminalDrainCompleted: true });
        } else if (delivery?.observe) {
          if (response.writableFinished) commit();
          else response.once("finish", commit);
        }
      }, () => { terminalEventSeen = true; });
    }
    incoming.once("error", () => {
      telemetry?.error("response-stream-error");
      if (!response.destroyed) response.destroy();
    });
    incoming.pipe(response);
  });

  outgoing.once("error", () => {
    telemetry?.error("upstream-request-failed");
    if (!response.headersSent && !sizeRejected) writeError(response, 502, "Upstream request failed");
    else if (!response.destroyed) response.destroy();
  });
  if (body === null) {
    let size = 0;
    const countBytes = (chunk) => {
      size += chunk.length;
      if (size <= maxRequestBytes || sizeRejected) return;
      sizeRejected = true;
      telemetry?.error("request-too-large");
      request.unpipe(outgoing);
      outgoing.destroy(new Error("Request body exceeds configured limit"));
      request.resume();
      writeError(response, 413, "Request body exceeds configured limit");
    };
    request.on("data", countBytes);
    request.once("end", () => request.removeListener("data", countBytes));
    request.pipe(outgoing);
  }
  else sendBufferedBody(outgoing, body);
}

export function createProxyServer(options = {}) {
  const port = options.port ?? Number(process.env.IWU_PROXY_PORT ?? process.env.IWU_PORT ?? 17893);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new TypeError("Invalid proxy port");
  let routes = parseRoutes(options, port);
  const host = options.host ?? "127.0.0.1";
  if (!LOOPBACK.has(host)) throw new TypeError("The IWU proxy may bind only to loopback");
  const keepLatest = options.keepLatest ?? Number(process.env.IWU_KEEP_LATEST ?? 5);
  if (!Number.isSafeInteger(keepLatest) || keepLatest < 1 || keepLatest > 100) throw new TypeError("keepLatest must be an integer from 1 to 100");
  const maxRequestBytes = options.maxRequestBytes ?? DEFAULT_REQUEST_BYTES;
  if (!Number.isSafeInteger(maxRequestBytes) || maxRequestBytes < 1) throw new TypeError("maxRequestBytes must be a positive safe integer");
  const dataDir = options.dataDir ?? process.env.IWU_DATA_DIR ?? join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "image-window");
  const upstreamTimeoutMs = options.upstreamTimeoutMs ?? Number(process.env.IWU_UPSTREAM_TIMEOUT_MS ?? DEFAULT_UPSTREAM_TIMEOUT_MS);
  if (!Number.isSafeInteger(upstreamTimeoutMs) || upstreamTimeoutMs < 1) throw new TypeError("upstreamTimeoutMs must be a positive safe integer");
  const proxyToken = options.proxyToken ?? process.env.IWU_PROXY_TOKEN ?? null;
  if (proxyToken !== null && (typeof proxyToken !== "string" || proxyToken.length < 16 || proxyToken.length > 4096)) {
    throw new TypeError("proxyToken must contain 16 to 4096 characters");
  }
  const store = options.store ?? new ImageStore(join(dataDir, "store"));
  let dashboard = null;
  let dashboardError = null;
  if (options.dashboard === true) {
    try {
      dashboard = createDashboard({
        dataDir, defaults: { enabled: true, keepLatest, upstreamTimeoutMs },
        getStatus: () => ({ ...options.status, application: "codex-image-window", pid: process.pid, routeCount: routes.length }),
      });
    } catch (error) {
      dashboardError = ["dashboard-token-unavailable", "dashboard-storage-unavailable"].includes(error?.code)
        ? error.code : "dashboard-unavailable";
      process.stderr.write(`IWU ${dashboardError}; proxy remains available.\n`);
    }
  }
  const settings = () => dashboard?.settings ?? { enabled: true, keepLatest, upstreamTimeoutMs };
  const server = createServer((request, response) => {
    if (dashboard?.handle(request, response)) return;
    if (dashboardError && /^\/__iwu\/dashboard(?:[/?]|$)/.test(String(request.url ?? ""))) {
      writeError(response, 503, dashboardError);
      request.resume();
      return;
    }
    if (options.status && request.method === "GET" && request.url === "/__iwu/status") {
      if (proxyToken && !equalToken(request.headers["x-iwu-proxy-token"], proxyToken)) {
        writeError(response, 401, "Local proxy authentication is required");
        return;
      }
      const body = Buffer.from(JSON.stringify({ ...options.status, pid: process.pid, routeCount: routes.length,
        keepLatest: settings().keepLatest, enabled: settings().enabled, upstreamTimeoutMs: settings().upstreamTimeoutMs, dashboard: Boolean(dashboard), dashboardError }));
      response.writeHead(200, { "content-type": "application/json", "content-length": body.length, "cache-control": "no-store" });
      response.end(body);
      return;
    }
    // Snapshot settings per request; later UI changes never alter an in-flight request.
    const activeSettings = settings();
    const record = dashboard?.begin();
    let requestError = null;
    let completionConfirmed = false;
    let finalized = false;
    let forwarded = false;
    const telemetry = record ? {
      error(code) {
        if (requestError) return;
        requestError = code;
        if (finalized) dashboard.reportError(code);
      },
      completed() { completionConfirmed = true; },
    } : null;
    const finish = ({ terminalDrainCompleted = false } = {}) => {
      if (finalized) return;
      finalized = true;
      const disconnected = !response.writableFinished && !terminalDrainCompleted;
      record?.finish({ status: disconnected ? 0 : response.statusCode,
        completed: completionConfirmed && !disconnected && !requestError,
        error: requestError ?? (disconnected ? "downstream-disconnected" : null) });
    };
    response.once("finish", () => setImmediate(finish));
    response.once("close", () => {
      if (!forwarded) setImmediate(finish);
    });
    let selection;
    try { selection = routeRequest(routes, request.url); }
    catch { writeError(response, 400, "Invalid API request path"); return; }
    if (!selection) {
      writeError(response, 404, "No provider route matches this API request");
      request.resume();
      return;
    }
    let target;
    try { target = targetFor(selection.route.base, selection.requestUrl); }
    catch { writeError(response, 400, "Invalid API request path"); return; }
    if (isSelfTarget(target, server)) {
      writeError(response, 502, "Provider route points back to the IWU proxy");
      request.resume();
      return;
    }

    if (proxyToken && !equalToken(request.headers["x-iwu-proxy-token"], proxyToken)) {
      writeError(response, 401, "Local proxy authentication is required");
      request.resume();
      return;
    }

    const contentLength = Number(request.headers["content-length"]);
    if (Number.isFinite(contentLength) && contentLength > maxRequestBytes) {
      writeError(response, 413, "Request body exceeds configured limit");
      request.resume();
      return;
    }

    const encoding = responsesEncoding(request);
    if (!encoding) {
      forwarded = true;
      forward(request, response, target, null, null, { maxRequestBytes, upstreamTimeoutMs: activeSettings.upstreamTimeoutMs, telemetry, finishRequest: finish });
      return;
    }

    void (async () => {
      let raw;
      try { raw = await readBoundedBody(request, maxRequestBytes); }
      catch (error) {
        if (error?.statusCode === 413) writeError(response, 413, "Request body exceeds configured limit");
        else if (!response.destroyed) writeError(response, 400, "Could not read request body");
        return;
      }
      if (request.aborted || response.destroyed) return;

      let body;
      let sessionKey = null;
      let turnId = null;
      let delivery = null;
      const beforeBytes = raw.length;
      let report = { reason: activeSettings.enabled ? "missing-session-or-store" : "window-disabled" };
      try {
        // Native Codex compresses Responses requests. Bound both the frame window
        // and decoded bytes, and keep the original wire bytes unless images change.
        const decoded = encoding === "zstd" ? await decompress(raw, {
          maxOutputLength: maxRequestBytes,
          params: { [zlibConstants.ZSTD_d_windowLogMax]: Math.max(10, Math.min(31, Math.ceil(Math.log2(maxRequestBytes)))) },
        }) : raw;
        if (request.aborted || response.destroyed) return;
        body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(decoded));
        sessionKey = sessionKeyFromRequest(request, body);
        turnId = turnIdFromRequest(request, body);
        if (activeSettings.enabled && typeof sessionKey === "string" && sessionKey) {
          const providerKey = (key) => key && createHash("sha256")
            .update(`codex-image-window-provider-v1\0${selection.route.id}\0${selection.route.base.href}\0${key}`)
            .digest("hex");
          sessionKey = providerKey(sessionKey);
          const threadKey = providerKey(threadKeyFromRequest(request, body));
          const rewritten = rewriteImageWindow(body, { sessionKey, threadKey, turnId, store, keepLatest: activeSettings.keepLatest });
          report = rewritten.report;
          if (report?.reason === "store-or-policy-error") telemetry?.error("store-or-policy-error");
          if (rewritten?.report?.enabled === true && Array.isArray(rewritten.sentImageIds)) {
            if (rewritten.report.omitted > 0) {
              const updated = Buffer.from(JSON.stringify(rewritten.body));
              if (updated.length > maxRequestBytes) {
                writeError(response, 413, "Rewritten request body exceeds configured limit");
                return;
              }
              raw = encoding === "zstd" ? await compress(updated, { maxOutputLength: maxRequestBytes }) : updated;
            }
            delivery = { observe: true, store, sessionKey, imageIds: rewritten.sentImageIds };
          }
        }
      } catch (error) {
        if (error?.code === "ERR_BUFFER_TOO_LARGE" || error?.code === "ZSTD_error_frameParameter_windowTooLarge") {
          writeError(response, 413, "Request body exceeds configured limit");
          return;
        }
        body = null;
        delivery = null;
        report = { reason: "invalid-json" };
      }
      if (request.aborted || response.destroyed) return;
      if (raw.length > maxRequestBytes) {
        writeError(response, 413, "Rewritten request body exceeds configured limit");
        return;
      }
      record?.rewrite({ beforeBytes, afterBytes: raw.length, candidates: report?.candidates ?? 0,
        omitted: report?.omitted ?? 0, firstExposure: report?.firstExposure ?? 0, reason: report?.reason ?? "window-applied" });
      forwarded = true;
      forward(request, response, target, raw, delivery, { maxRequestBytes, upstreamTimeoutMs: activeSettings.upstreamTimeoutMs,
        telemetry, finishRequest: finish, observeCompletion: Boolean(dashboard) });
    })();
  });
  server.once("close", () => dashboard?.close());

  server.on("connect", (_request, socket) => {
    socket.end("HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n");
  });
  // Codex falls back to POST /responses on 426. Dropping the handshake instead
  // makes the client retry the unsupported WebSocket transport several times.
  server.on("upgrade", (_request, socket) => {
    socket.end("HTTP/1.1 426 Upgrade Required\r\nUpgrade: HTTP/1.1\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  });
  server.on("checkContinue", (_request, response) => writeError(response, 417, "Expect: 100-continue is not supported"));
  server.on("clientError", (_error, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  });
  server.iwu = Object.freeze({
    host,
    get keepLatest() { return settings().keepLatest; },
    maxRequestBytes,
    get upstreamTimeoutMs() { return settings().upstreamTimeoutMs; },
    dashboard,
    dashboardError,
    authenticated: Boolean(proxyToken),
    get routes() {
      return Object.freeze(routes.map((route) => Object.freeze({
        id: route.id,
        localBasePath: route.localBasePath,
        upstreamBaseUrl: route.base.origin + route.base.pathname,
      })));
    },
    updateRoutes(nextRoutes) {
      const address = server.address();
      const listenPort = address && typeof address === "object" ? address.port : port;
      const validated = parseRoutes({ routes: nextRoutes }, listenPort);
      routes = validated;
      return server.iwu.routes;
    },
  });
  limitListenAddress(server, host, port);
  return server;
}

export function closeProxyServer(server, { graceMs = DEFAULT_SHUTDOWN_GRACE_MS } = {}) {
  if (!server || typeof server.close !== "function") throw new TypeError("server must be an HTTP server");
  if (!Number.isSafeInteger(graceMs) || graceMs < 0) throw new TypeError("graceMs must be a non-negative safe integer");
  const existing = proxyShutdowns.get(server);
  if (existing) return existing;

  const shutdown = new Promise((resolve, reject) => {
    if (!server.listening) {
      resolve();
      return;
    }

    let timer;
    const finish = (error) => {
      if (timer) clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
    timer = setTimeout(() => server.closeAllConnections?.(), graceMs);
    timer.unref?.();
    try {
      server.close(finish);
      server.closeIdleConnections?.();
    } catch (error) {
      finish(error);
    }
  });
  proxyShutdowns.set(server, shutdown);
  return shutdown;
}

async function main() {
  const { startConfiguredProxy } = await import("./configured-proxy.mjs");
  const runtime = await startConfiguredProxy();
  process.stdout.write(`IWU proxy ${runtime.reused ? "reusing" : "listening on"} http://127.0.0.1:${runtime.port}\n`);
  if (runtime.reused) return;
  let shutdown;
  const close = () => {
    shutdown ??= runtime.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
    return shutdown;
  };
  process.on("SIGINT", close);
  process.on("SIGTERM", close);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch(() => {
    process.stderr.write("IWU proxy failed to start; check its URL and port configuration.\n");
    process.exitCode = 1;
  });
}
