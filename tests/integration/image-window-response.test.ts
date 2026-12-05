// Verify that transport-level 200 does not authorize dropping images after an unsuccessful Responses stream.
import assert from "node:assert/strict";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { MAX_WINDOW_EVENT_BYTES, observeViewWindowResponse, type ViewWindowResponse } from "../../plugin/src/adapters/codex/image-window-response.ts";

const event = (type: string, response?: Record<string, unknown>, ending = "\n\n") => `event: ${type}\ndata: ${JSON.stringify({ type, ...(response ? { response } : {}) })}${ending}`;
const completed = event("response.completed", { status: "completed", output: [], note: "完成" });
function observer(headers: Record<string, string> = { "content-type": "text/event-stream" }, enabled = true) {
  const stream = new PassThrough();
  let evidence: ViewWindowResponse | undefined;
  observeViewWindowResponse(stream, headers, { viewWindow: { enabled } }, (value) => { evidence = value; });
  // Like proxy.ts: its finish() listener must observe the result synchronously on end.
  let atFinish: ViewWindowResponse | undefined;
  stream.on("end", () => { atFinish = evidence; });
  stream.resume();
  return { stream, evidence: () => evidence, atFinish: () => atFinish };
}
async function finish(observed: ReturnType<typeof observer>, chunks: (string | Buffer)[]) {
  const ended = once(observed.stream, "end");
  for (const chunk of chunks) observed.stream.write(chunk);
  observed.stream.end();
  await ended;
  return observed.evidence();
}

test("a completed response split across bytes including UTF-8 is published before proxy finish", async () => {
  const out = observer();
  const bytes = Buffer.from(event("response.created", { status: "in_progress" }) + completed);
  const chunks = Array.from(bytes, (value) => Buffer.from([value]));
  const result = await finish(out, chunks);
  assert.deepEqual(result, { completed: true, reason: "response-completed" });
  assert.deepEqual(out.atFinish(), result);
});

test("completion remains pending until a clean stream end", async () => {
  const out = observer();
  out.stream.write(completed);
  assert.equal(out.evidence()?.completed, false);
  assert.equal((await finish(out, []))?.completed, true);
});

for (const ending of ["\r\n", "\r"]) {
  test(`SSE ${JSON.stringify(ending)} delimiters work even when split`, async () => {
    const out = observer();
    const text = completed.replaceAll("\n", ending);
    assert.equal((await finish(out, [...text]))?.completed, true);
  });
}

for (const type of ["response.failed", "response.incomplete", "error"]) {
  test(`HTTP 200 carrying ${type} never counts as image delivery`, async () => {
    const out = observer();
    const response = type === "error" ? undefined : { status: type.slice("response.".length) };
    const result = await finish(out, [event(type, response)]);
    assert.equal(result?.completed, false);
    assert.equal(out.atFinish()?.completed, false);
    assert.match(result?.reason ?? "", /failed/);
  });
}

test("a later failure invalidates a completed event", async () => {
  assert.equal((await finish(observer(), [completed, event("error")]))?.completed, false);
});

test("a completed label with missing or inconsistent completion status is rejected", async () => {
  for (const response of [undefined, { status: "in_progress" }, { status: "completed", error: { message: "failed" } }]) {
    assert.equal((await finish(observer(), [event("response.completed", response)]))?.completed, false);
  }
  assert.equal((await finish(observer(), ['event: response.completed\ndata: {"type":"response.created","response":{"status":"completed"}}\n\n']))?.completed, false);
});

test("truncated or unparseable events cannot establish completion", async () => {
  for (const text of [completed.slice(0, -1), completed.slice(0, -20), 'data: {bad json}\n\n', completed + 'data: {"type":']) {
    assert.equal((await finish(observer(), [text]))?.completed, false);
  }
});

test("normal output events and DONE without response.completed are not sufficient", async () => {
  const out = observer();
  const result = await finish(out, [': keepalive\n\n', event("response.output_text.delta"), 'data: [DONE]\n\n']);
  assert.deepEqual(result, { completed: false, reason: "no-response-completed" });
});

test("bounded parsing rejects oversized events without requiring the complete response in memory", async () => {
  const out = observer();
  const data = 'data: {"type":"response.output_text.delta","delta":"' + "x".repeat(MAX_WINDOW_EVENT_BYTES + 1) + '"}\n\n';
  const result = await finish(out, [data, completed]);
  assert.deepEqual(result, { completed: false, reason: "sse-event-too-large" });
});

test("unsupported compressed responses retain images instead of parsing compressed bytes as SSE", async () => {
  for (const encoding of ["gzip", "br", "zstd"]) {
    const out = observer({ "content-type": "text/event-stream", "content-encoding": encoding });
    const result = await finish(out, [encoding === "gzip" ? gzipSync(completed) : Buffer.from(completed)]);
    assert.deepEqual(result, { completed: false, reason: "unsupported-content-encoding" });
  }
  const identity = observer({ "Content-Type": "text/event-stream; charset=utf-8", "Content-Encoding": "identity" });
  assert.equal((await finish(identity, [completed]))?.completed, true);
});

test("JSON responses and disabled policy do not yield false SSE success", async () => {
  assert.equal((await finish(observer({ "content-type": "application/json" }), [JSON.stringify({ status: "completed" })]))?.completed, false);
  assert.equal(await finish(observer({ "content-type": "text/event-stream" }, false), [completed]), undefined);
});

test("a stream error or premature close cannot complete delivery", async () => {
  const failed = observer();
  failed.stream.write(completed);
  const closed = once(failed.stream, "close").catch(() => {});
  failed.stream.destroy(new Error("upstream stopped"));
  await closed;
  assert.equal(failed.evidence()?.completed, false);
  const early = observer();
  const earlyClosed = once(early.stream, "close");
  early.stream.destroy();
  await earlyClosed;
  assert.equal(early.evidence()?.completed, false);
});
