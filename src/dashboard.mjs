import { randomBytes, timingSafeEqual } from "node:crypto";
import { constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderDashboardPage } from "./dashboard-page.mjs";

const ROOT = "/__iwu/dashboard";
const BODY_LIMIT = 8192;
const BASE_SETTINGS = Object.freeze({ enabled: true, keepLatest: 5, upstreamTimeoutMs: 300_000 });
const ERROR_CODES = new Set([
  "internal-error", "provider-sync-failed", "config-invalid", "config-save-failed",
  "upstream-timeout", "upstream-connection-failed", "upstream-request-failed", "upstream-response-failed",
  "request-failed", "request-too-large", "downstream-disconnected", "store-or-policy-error",
  "response-failed-or-incomplete", "response-not-confirmed", "sse-event-too-large",
  "unsupported-content-encoding", "unsupported-content-type", "invalid-sse-event",
  "invalid-response-completed", "event-after-response-completed", "response-id-mismatch",
  "invalid-sse-stream", "response-stream-error", "response-stream-aborted",
  "incomplete-http-message", "truncated-sse-event", "no-response-completed", "response-stream-closed",
]);
const REASONS = new Set([
  "missing-session-or-store", "missing-turn-identity", "invalid-window-size",
  "unsupported-request-shape", "missing-current-turn-boundary", "no-eligible-images",
  "store-or-policy-error", "disabled", "disabled-by-user", "window-disabled", "window-applied", "invalid-json",
]);

function codeFor(value) {
  return typeof value === "string" && (ERROR_CODES.has(value) || /^upstream-http-[45][0-9]{2}$/.test(value))
    ? value : "internal-error";
}

function validSettings(value, partial = false, interactive = false) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if ((!partial && keys.length !== 3) || keys.some((key) => !Object.hasOwn(BASE_SETTINGS, key))) return false;
  return keys.every((key) => key === "enabled" ? typeof value[key] === "boolean"
    : Number.isSafeInteger(value[key]) && (key === "keepLatest"
      ? value[key] >= 1 && value[key] <= 100
      : value[key] > 0 && (!interactive || (value[key] >= 1000 && value[key] <= 1_800_000))));
}

function regularFile(path, limit) {
  const info = lstatSync(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size > limit) throw new Error("invalid-local-file");
  return info;
}

function readLocalFile(path, limit) {
  const before = regularFile(path, limit);
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const current = fstatSync(fd);
    if (!current.isFile() || current.size > limit || current.dev !== before.dev || current.ino !== before.ino) {
      throw new Error("invalid-local-file");
    }
    return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}

function loadToken(path) {
  try {
    let value;
    try { value = readLocalFile(path, 128).trim(); }
    catch (error) {
      if (error.code !== "ENOENT") throw error;
      value = randomBytes(32).toString("hex");
      try { writeFileSync(path, value, { flag: "wx", mode: 0o600 }); }
      catch (writeError) {
        if (writeError.code !== "EEXIST") throw writeError;
        value = readLocalFile(path, 128).trim();
      }
    }
    if (!/^[a-f0-9]{64}$/.test(value)) throw new Error("invalid-local-file");
    return Buffer.from(value, "ascii");
  } catch { throw Object.assign(new Error("Dashboard authentication is unavailable"), { code: "dashboard-token-unavailable" }); }
}

function saveSettings(path, value) {
  try { regularFile(path, Infinity); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const temporary = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  let fd;
  try {
    fd = openSync(temporary, "wx", 0o600);
    writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temporary, path);
  } finally {
    if (fd !== undefined) closeSync(fd);
    rmSync(temporary, { force: true });
  }
}

function freshMetrics() {
  return { totalRequests: 0, inFlight: 0, failedRequests: 0, completedRequests: 0,
    analyzedRequests: 0, beforeBytes: 0, afterBytes: 0, savedBytes: 0,
    candidates: 0, omittedImages: 0, firstExposure: 0 };
}

function numeric(value) { return Number.isSafeInteger(value) && value >= 0 ? value : 0; }

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const finish = (error, value) => {
      clearTimeout(timer);
      request.off("data", onData);
      request.off("end", onEnd);
      request.off("error", onError);
      request.off("aborted", onError);
      if (error) { request.resume(); reject(error); } else resolve(value);
    };
    const onError = () => finish({ status: 400, code: "invalid-request" });
    const onData = (chunk) => {
      size += chunk.length;
      if (size > BODY_LIMIT) finish({ status: 413, code: "request-too-large" });
      else chunks.push(chunk);
    };
    const onEnd = () => {
      try { finish(null, JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size)))); }
      catch { finish({ status: 400, code: "invalid-json" }); }
    };
    const timer = setTimeout(() => finish({ status: 408, code: "request-timeout" }), 5000);
    timer.unref();
    request.on("data", onData);
    request.once("end", onEnd);
    request.once("error", onError);
    request.once("aborted", onError);
  });
}

export function createDashboard({ dataDir, defaults = BASE_SETTINGS, getStatus = () => ({}), page = renderDashboardPage }) {
  const startedAt = new Date().toISOString();
  const settingsPath = join(dataDir, "settings.json");
  let settings = Object.freeze(validSettings(defaults) ? { ...defaults } : { ...BASE_SETTINGS });
  let metrics = freshMetrics();
  let recentRequests = [];
  const errors = [];
  let lastError = null;
  let generation = 0;
  let closed = false;
  let metricsSince = startedAt;
  const reportError = (code) => {
    if (closed) return;
    lastError = { at: new Date().toISOString(), code: codeFor(code) };
    errors.unshift(lastError);
    errors.length = Math.min(errors.length, 20);
  };
  try { mkdirSync(dataDir, { recursive: true, mode: 0o700 }); }
  catch { throw Object.assign(new Error("Dashboard storage is unavailable"), { code: "dashboard-storage-unavailable" }); }
  const token = loadToken(join(dataDir, "dashboard-token"));
  try {
    const saved = JSON.parse(readLocalFile(settingsPath, BODY_LIMIT));
    if (!validSettings(saved)) throw new Error("invalid-settings");
    settings = Object.freeze({ ...saved });
  } catch (error) { if (error.code !== "ENOENT") reportError("config-invalid"); }

  const snapshot = () => {
    let source;
    try { source = getStatus() ?? {}; } catch { source = {}; }
    const status = {};
    for (const key of ["application", "app", "version"]) {
      if (typeof source[key] === "string" && /^[A-Za-z0-9._+-]{1,80}$/.test(source[key])) status[key] = source[key];
    }
    for (const key of ["pid", "routeCount"]) {
      if (Number.isSafeInteger(source[key]) && source[key] >= 0) status[key] = source[key];
    }
    if (typeof source.followingConfig === "boolean") status.followingConfig = source.followingConfig;
    return { status, settings: { ...settings }, metrics: { ...metrics },
      recentRequests: recentRequests.map((entry) => ({ ...entry })), errors: errors.map((entry) => ({ ...entry })),
      lastError: lastError && { ...lastError }, startedAt, metricsSince };
  };

  const respond = (response, status, value, nonce) => {
    if (response.destroyed || response.writableEnded) return;
    const html = typeof value === "string";
    const body = Buffer.from(html ? value : JSON.stringify(value));
    response.writeHead(status, {
      "content-type": html ? "text/html; charset=utf-8" : "application/json; charset=utf-8",
      "content-length": body.length, "cache-control": "no-store", "x-content-type-options": "nosniff",
      "x-frame-options": "DENY", "referrer-policy": "no-referrer",
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce ?? "unused"}'; style-src 'nonce-${nonce ?? "unused"}'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      ...(status >= 400 ? { connection: "close" } : {}),
    });
    response.end(body);
  };

  const serve = async (request, response, path) => {
    const host = request.headers.host;
    const port = request.socket.localPort;
    const fetchSite = request.headers["sec-fetch-site"];
    if (typeof host !== "string" || ![`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(host)
      || (request.headers.origin !== undefined && request.headers.origin !== `http://${host}`)
      || (fetchSite !== undefined && !["same-origin", "none"].includes(fetchSite))) {
      respond(response, 403, { error: "local-access-required" }); return;
    }
    if (closed) { respond(response, 503, { error: "dashboard-closed" }); return; }
    const methods = new Map([[ROOT, "GET"], [`${ROOT}/api`, "GET"], [`${ROOT}/config`, "POST"],
      [`${ROOT}/reset`, "POST"], [`${ROOT}/ack`, "POST"]]);
    if (!methods.has(path)) { respond(response, 404, { error: "not-found" }); return; }
    if (request.method !== methods.get(path)) { respond(response, 405, { error: "method-not-allowed" }); return; }
    if (path === ROOT) {
      const nonce = randomBytes(18).toString("base64");
      respond(response, 200, page({ nonce }), nonce); return;
    }
    const supplied = request.headers["x-iwu-dashboard-token"];
    const suppliedToken = typeof supplied === "string" && /^[a-f0-9]{64}$/.test(supplied) ? Buffer.from(supplied, "ascii") : Buffer.alloc(64);
    if (!timingSafeEqual(token, suppliedToken)) { respond(response, 401, { error: "authentication-required" }); return; }
    if (request.method === "GET") { respond(response, 200, snapshot()); return; }
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] ?? "")
      || (request.headers["content-encoding"] && request.headers["content-encoding"] !== "identity")) {
      respond(response, 400, { error: "json-required" }); return;
    }
    if (Number(request.headers["content-length"] ?? 0) > BODY_LIMIT) {
      respond(response, 413, { error: "request-too-large" }); return;
    }
    let update;
    try { update = await readBody(request); }
    catch (error) { respond(response, error.status ?? 400, { error: error.code ?? "invalid-request" }); return; }
    if (closed) { respond(response, 503, { error: "dashboard-closed" }); return; }
    if (!validSettings(update, true, true) || (path !== `${ROOT}/config` && Object.keys(update).length)) {
      respond(response, 400, { error: "invalid-settings" }); return;
    }
    if (path === `${ROOT}/config`) {
      const next = { ...settings, ...update };
      try { saveSettings(settingsPath, next); settings = Object.freeze(next); }
      catch { reportError("config-save-failed"); respond(response, 500, { error: "config-save-failed" }); return; }
    } else if (path === `${ROOT}/reset`) {
      generation++; metrics = { ...freshMetrics(), inFlight: metrics.inFlight };
      recentRequests = []; metricsSince = new Date().toISOString();
    } else if (path === `${ROOT}/ack`) lastError = null;
    respond(response, 200, snapshot());
  };

  return {
    get settings() { return settings; },
    snapshot, reportError,
    handle(request, response) {
      const path = String(request.url ?? "").split("?", 1)[0];
      if (path !== ROOT && !path.startsWith(`${ROOT}/`)) return false;
      void serve(request, response, path).catch(() => {
        reportError("internal-error");
        respond(response, 500, { error: "internal-error" });
      });
      return true;
    },
    begin() {
      const activeGeneration = generation;
      const start = performance.now();
      const entry = { startedAt: new Date().toISOString(), status: null, completed: false, error: null, durationMs: null,
        beforeBytes: 0, afterBytes: 0, savedBytes: 0, candidates: 0, omitted: 0, firstExposure: 0, reason: null };
      let analyzed = false;
      let finished = false;
      if (!closed) {
        metrics.totalRequests++; metrics.inFlight++; recentRequests.unshift(entry);
        recentRequests.length = Math.min(recentRequests.length, 50);
      }
      return {
        rewrite(value = {}) {
          if (closed || finished || analyzed || activeGeneration !== generation) return;
          analyzed = true; metrics.analyzedRequests++;
          for (const key of ["beforeBytes", "afterBytes", "candidates", "firstExposure"]) {
            entry[key] = numeric(value[key]); metrics[key] += entry[key];
          }
          entry.omitted = numeric(value.omitted); metrics.omittedImages += entry.omitted;
          entry.savedBytes = entry.beforeBytes - entry.afterBytes; metrics.savedBytes += entry.savedBytes;
          entry.reason = value.reason == null ? null : REASONS.has(value.reason) ? value.reason : "unavailable";
        },
        finish(value = {}) {
          if (closed || finished) return;
          finished = true; metrics.inFlight--;
          if (activeGeneration !== generation) return;
          entry.status = Number.isInteger(value.status) && value.status >= 100 && value.status <= 599 ? value.status : 0;
          entry.error = value.error ? codeFor(value.error) : entry.status === 0 || entry.status >= 400 ? "request-failed" : null;
          entry.completed = value.completed === true && entry.status >= 200 && entry.status < 300 && !entry.error;
          entry.durationMs = Math.max(0, Math.round(performance.now() - start));
          if (entry.completed) metrics.completedRequests++;
          if (entry.error) { metrics.failedRequests++; reportError(entry.error); }
        },
      };
    },
    close() { closed = true; generation++; },
  };
}
