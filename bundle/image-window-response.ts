// Transport success alone does not establish that Responses accepted an image-bearing request.
// Observe bounded SSE metadata without retaining the response body. Unsupported or malformed
// streams retain images on the next request. Register before the proxy's stream-end handler.
import { StringDecoder } from "node:string_decoder";
import type { Readable } from "node:stream";

export const MAX_WINDOW_EVENT_BYTES = 256 * 1024;
export type ViewWindowResponse = { completed: boolean; reason: string };
type Headers = Record<string, string | string[] | undefined>;
type Report = { viewWindow?: { enabled?: boolean } } | null | undefined;

export function observeViewWindowResponse(
  stream: Readable,
  headers: Headers,
  report: Report,
  callback: (evidence: ViewWindowResponse) => void,
): void {
  if (report?.viewWindow?.enabled !== true) return;
  const publish = (completed: boolean, reason: string) => {
    try { callback({ completed, reason }); } catch { /* Evidence must never interrupt response delivery. */ }
  };
  const header = (name: string) => {
    const value = headers[name] ?? Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
    return Array.isArray(value) ? value.join(",") : value ?? "";
  };
  const encoding = header("content-encoding").trim().toLowerCase();
  if (encoding && encoding !== "identity") { publish(false, "unsupported-content-encoding"); return; }
  if (!/^text\/event-stream(?:\s*;|$)/i.test(header("content-type"))) { publish(false, "unsupported-content-type"); return; }

  publish(false, "awaiting-response-completed");
  const decoder = new StringDecoder("utf8");
  let line = "";
  let data: string[] = [];
  let eventName = "";
  let eventBytes = 0;
  let afterCR = false;
  let completionSeen = false;
  let ended = false;
  let failure: string | null = null;
  const fail = (reason: string) => {
    failure ??= reason;
    line = "";
    data = [];
    publish(false, failure);
  };
  const dispatch = () => {
    if (!data.length) { eventName = ""; eventBytes = 0; return; }
    const text = data.join("\n");
    const named = eventName;
    data = [];
    eventName = "";
    eventBytes = 0;
    if (text === "[DONE]") return; // The generic SSE sentinel does not prove a successful Response.
    let event: any;
    try { event = JSON.parse(text); } catch { fail("invalid-sse-event"); return; }
    if (!event || typeof event !== "object" || Array.isArray(event)) { fail("invalid-sse-event"); return; }
    const type = typeof event.type === "string" ? event.type : named;
    const status = event.response?.status;
    if ([type, named].some((value) => value === "error" || value === "response.failed" || value === "response.incomplete")
      || status === "failed" || status === "incomplete" || status === "cancelled") {
      fail("response-failed-or-incomplete");
      return;
    }
    if (type === "response.completed" || named === "response.completed") {
      if (event.type !== "response.completed" || (named && named !== "response.completed") || status !== "completed" || event.response?.error) {
        fail("invalid-response-completed");
        return;
      }
      completionSeen = true;
    }
  };
  const acceptLine = () => {
    const current = line;
    line = "";
    if (!current) { dispatch(); return; }
    eventBytes += Buffer.byteLength(current, "utf8") + 1;
    if (eventBytes > MAX_WINDOW_EVENT_BYTES) { fail("sse-event-too-large"); return; }
    if (current.startsWith(":")) return;
    const colon = current.indexOf(":");
    const field = colon < 0 ? current : current.slice(0, colon);
    const raw = colon < 0 ? "" : current.slice(colon + 1);
    const value = raw.startsWith(" ") ? raw.slice(1) : raw;
    if (field === "data") data.push(value);
    else if (field === "event") eventName = value;
  };
  const consume = (text: string) => {
    // Split LF, CRLF and CR while keeping a split CRLF as a single newline.
    let start = 0;
    for (let at = 0; at < text.length && !failure; at++) {
      const char = text[at];
      if (afterCR) {
        afterCR = false;
        if (char === "\n") { start = at + 1; continue; }
      }
      if (char !== "\r" && char !== "\n") continue;
      line += text.slice(start, at);
      if (line.length > MAX_WINDOW_EVENT_BYTES) { fail("sse-event-too-large"); return; }
      acceptLine();
      afterCR = char === "\r";
      start = at + 1;
    }
    if (!failure) {
      line += text.slice(start);
      if (line.length > MAX_WINDOW_EVENT_BYTES) fail("sse-event-too-large");
    }
  };
  stream.on("data", (chunk: Buffer | string) => {
    if (failure || ended) return;
    try {
      // Bound temporary strings even if a custom upstream emits a very large single chunk.
      if (typeof chunk === "string") {
        for (let at = 0; at < chunk.length && !failure; at += 8192) consume(chunk.slice(at, at + 8192));
      } else {
        for (let at = 0; at < chunk.length && !failure; at += 8192) consume(decoder.write(chunk.subarray(at, at + 8192)));
      }
    } catch { fail("invalid-sse-stream"); }
  });
  stream.on("error", () => { fail("response-stream-error"); });
  stream.on("end", () => {
    ended = true;
    if (!failure) consume(decoder.end());
    if (failure) { publish(false, failure); return; }
    // A terminal JSON line without its blank-line event delimiter is truncated evidence.
    if (line || data.length || eventName) { publish(false, "truncated-sse-event"); return; }
    publish(completionSeen, completionSeen ? "response-completed" : "no-response-completed");
  });
  stream.on("close", () => { if (!ended) fail("response-stream-closed"); });
}
