import { request as httpRequest } from "node:http";
import { dashboardLocation, readDashboardToken } from "./dashboard-launcher.mjs";

const MAX_RESPONSE_BYTES = 262_144;
const PATHS = Object.freeze({ read: "api", configure: "config", reset: "reset", ack: "ack" });
const CODES = new Set([
  "internal-error", "provider-sync-failed", "config-invalid", "config-save-failed", "upstream-timeout",
  "upstream-connection-failed", "upstream-request-failed", "upstream-response-failed", "request-failed",
  "request-too-large", "downstream-disconnected", "store-or-policy-error", "response-failed-or-incomplete",
  "response-not-confirmed", "sse-event-too-large", "unsupported-content-encoding", "unsupported-content-type",
  "invalid-sse-event", "invalid-response-completed", "event-after-response-completed", "response-id-mismatch",
  "invalid-sse-stream", "response-stream-error", "response-stream-aborted", "incomplete-http-message",
  "truncated-sse-event", "no-response-completed", "response-stream-closed",
]);
const REASONS = new Set([
  "missing-session-or-store", "missing-turn-identity", "invalid-window-size", "unsupported-request-shape",
  "missing-current-turn-boundary", "no-eligible-images", "store-or-policy-error", "disabled",
  "disabled-by-user", "window-disabled", "window-applied", "invalid-json", "unavailable",
]);
const COUNTERS = ["totalRequests", "inFlight", "failedRequests", "completedRequests", "analyzedRequests",
  "beforeBytes", "afterBytes", "savedBytes", "candidates", "omittedImages", "firstExposure"];

function failure(code = "dashboard-unavailable") { return Object.assign(new Error(code), { code }); }
function object(value) { return value !== null && typeof value === "object" && !Array.isArray(value); }
function count(value, signed = false) { return Number.isSafeInteger(value) && (signed || value >= 0) ? value : 0; }
function timestamp(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
    && Number.isFinite(Date.parse(value)) ? value : null;
}
function errorCode(value) {
  return typeof value === "string" && (CODES.has(value) || /^upstream-http-[45][0-9]{2}$/.test(value)) ? value : "internal-error";
}
function errorRecord(value) { return object(value) ? { at: timestamp(value.at), code: errorCode(value.code) } : null; }

function safeSnapshot(value) {
  if (!object(value) || !object(value.status) || value.status.application !== "codex-image-window"
    || !object(value.settings) || typeof value.settings.enabled !== "boolean"
    || !Number.isSafeInteger(value.settings.keepLatest) || value.settings.keepLatest < 1 || value.settings.keepLatest > 100
    || !Number.isSafeInteger(value.settings.upstreamTimeoutMs) || value.settings.upstreamTimeoutMs < 1
    || !object(value.metrics) || !Array.isArray(value.recentRequests) || !Array.isArray(value.errors)) {
    throw failure("dashboard-invalid-response");
  }
  const status = { application: "codex-image-window" };
  if (typeof value.status.version === "string" && /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?$/.test(value.status.version)
    && value.status.version.length <= 80) status.version = value.status.version;
  for (const name of ["pid", "routeCount"]) status[name] = count(value.status[name]);
  if (typeof value.status.followingConfig === "boolean") status.followingConfig = value.status.followingConfig;
  return { status, settings: { enabled: value.settings.enabled, keepLatest: value.settings.keepLatest,
    upstreamTimeoutMs: value.settings.upstreamTimeoutMs },
  metrics: Object.fromEntries(COUNTERS.map((name) => [name, count(value.metrics[name], name === "savedBytes")])),
  recentRequests: value.recentRequests.slice(0, 50).filter(object).map((item) => ({
    startedAt: timestamp(item.startedAt), status: item.status === null ? null : Number.isInteger(item.status)
      && item.status >= 100 && item.status <= 599 ? item.status : 0,
    completed: item.completed === true, error: item.error == null ? null : errorCode(item.error),
    durationMs: item.durationMs === null ? null : count(item.durationMs),
    beforeBytes: count(item.beforeBytes), afterBytes: count(item.afterBytes), savedBytes: count(item.savedBytes, true),
    candidates: count(item.candidates), omitted: count(item.omitted), firstExposure: count(item.firstExposure),
    reason: item.reason == null ? null : REASONS.has(item.reason) ? item.reason : "unavailable",
  })),
  errors: value.errors.slice(0, 20).map(errorRecord).filter(Boolean), lastError: errorRecord(value.lastError),
  startedAt: timestamp(value.startedAt), metricsSince: timestamp(value.metricsSince) };
}

function validateUpdate(value) {
  if (!object(value)) return false;
  return Object.keys(value).every((key) => key === "enabled" ? typeof value.enabled === "boolean"
    : key === "keepLatest" ? Number.isSafeInteger(value.keepLatest) && value.keepLatest >= 1 && value.keepLatest <= 100
      : key === "upstreamTimeoutMs" && Number.isSafeInteger(value.upstreamTimeoutMs)
        && value.upstreamTimeoutMs >= 1000 && value.upstreamTimeoutMs <= 1_800_000);
}

export function createDashboardClient({ dataDir, port, env = process.env, timeoutMs = 2000 } = {}) {
  const configuration = { ...env, ...(dataDir === undefined ? {} : { IWU_DATA_DIR: dataDir }),
    ...(port === undefined ? {} : { IWU_PROXY_PORT: String(port) }) };
  const timeout = Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 10_000 ? timeoutMs : 2000;
  const call = async (action, update = {}) => {
    if (!Object.hasOwn(PATHS, action) || (action === "configure" ? !validateUpdate(update)
      : !object(update) || Object.keys(update).length > 0)) throw failure("invalid-settings");
    let location;
    let token;
    try { location = dashboardLocation({ env: configuration }); token = readDashboardToken(location); }
    catch { throw failure(); }
    const body = action === "read" ? undefined : Buffer.from(JSON.stringify(update));
    return new Promise((resolve, reject) => {
      let finished = false;
      const finish = (error, result) => {
        if (finished) return;
        finished = true; clearTimeout(timer);
        if (error) reject(error); else resolve(result);
      };
      const outgoing = httpRequest({ hostname: "127.0.0.1", port: location.port,
        path: `/__iwu/dashboard/${PATHS[action]}`, method: body ? "POST" : "GET", agent: false,
        headers: { "x-iwu-dashboard-token": token, ...(body ? { "content-type": "application/json", "content-length": body.length } : {}) },
      }, (incoming) => {
        const chunks = [];
        let length = 0;
        if (Number(incoming.headers["content-length"]) > MAX_RESPONSE_BYTES) {
          finish(failure("dashboard-invalid-response")); incoming.destroy(); return;
        }
        incoming.on("data", (chunk) => {
          length += chunk.length;
          if (length > MAX_RESPONSE_BYTES) { finish(failure("dashboard-invalid-response")); incoming.destroy(); }
          else chunks.push(chunk);
        });
        incoming.once("error", () => finish(failure()));
        incoming.once("aborted", () => finish(failure()));
        incoming.once("end", () => {
          if (finished) return;
          if (incoming.statusCode !== 200) {
            const code = incoming.statusCode === 400 ? "invalid-settings" : incoming.statusCode === 500 && action === "configure"
              ? "config-save-failed" : "dashboard-unavailable";
            finish(failure(code)); return;
          }
          try {
            const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, length)));
            finish(null, safeSnapshot(value));
          } catch { finish(failure("dashboard-invalid-response")); }
        });
      });
      const timer = setTimeout(() => { finish(failure("dashboard-timeout")); outgoing.destroy(); }, timeout);
      timer.unref();
      outgoing.once("error", () => finish(failure()));
      outgoing.end(body);
    });
  };
  return Object.freeze({ read: () => call("read"), configure: (update) => call("configure", update),
    reset: () => call("reset"), ack: () => call("ack") });
}
