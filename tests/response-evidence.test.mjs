import assert from "node:assert/strict";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { MAX_RESPONSE_EVENT_BYTES, observeResponseEvidence } from "../src/response-evidence.mjs";

const event = (type, response, ending = "\n\n") => `event: ${type}\ndata: ${JSON.stringify({ type, ...(response ? { response } : {}) })}${ending}`;
const completed = event("response.completed", { id: "response-1", status: "completed", output: [], note: "完成" });

function observer(headers = { "content-type": "text/event-stream" }, enabled = true) {
  const stream = new PassThrough();
  let evidence;
  let atEnd;
  observeResponseEvidence(stream, headers, enabled, (value) => { evidence = value; });
  stream.on("end", () => { atEnd = evidence; });
  stream.resume();
  return { stream, evidence: () => evidence, atEnd: () => atEnd };
}

async function finish(observed, chunks) {
  const ended = once(observed.stream, "end");
  for (const chunk of chunks) observed.stream.write(chunk);
  observed.stream.end();
  await ended;
  return observed.evidence();
}

test("byte-split UTF-8 completion is published before the proxy end handler", async () => {
  const observed = observer();
  const bytes = Buffer.from(event("response.created", { id: "response-1", status: "in_progress" }) + completed);
  const result = await finish(observed, Array.from(bytes, (value) => Buffer.from([value])));
  assert.deepEqual(result, { completed: true, reason: "response-completed" });
  assert.deepEqual(observed.atEnd(), result);
});

test("delivery remains pending until clean stream EOF", async () => {
  const observed = observer();
  observed.stream.write(completed);
  assert.deepEqual(observed.evidence(), { completed: false, reason: "awaiting-response-completed" });
  assert.equal((await finish(observed, []))?.completed, true);
});

for (const ending of ["\r\n", "\r"]) {
  test(`split ${JSON.stringify(ending)} delimiters establish complete SSE events`, async () => {
    assert.equal((await finish(observer(), [...completed.replaceAll("\n", ending)]))?.completed, true);
  });
}

test("multiline SSE data and comments are accepted without altering bytes", async () => {
  const text = ': keepalive\n\nevent: response.completed\ndata: {"type":"response.completed",\ndata: "response":{"status":"completed"}}\n\n';
  const observed = observer();
  const forwarded = [];
  observed.stream.on("data", (chunk) => forwarded.push(chunk));
  assert.equal((await finish(observed, [text]))?.completed, true);
  assert.equal(Buffer.concat(forwarded).toString(), text);
});

for (const type of ["response.failed", "response.incomplete", "error"]) {
  test(`${type} invalidates delivery, even after completion`, async () => {
    const failed = event(type, type === "error" ? undefined : { status: type.slice("response.".length) });
    assert.equal((await finish(observer(), [failed]))?.completed, false);
    assert.equal((await finish(observer(), [completed, failed]))?.completed, false);
  });
}

test("inconsistent completion events and response identities are rejected", async () => {
  for (const response of [undefined, { status: "in_progress" }, { status: "cancelled" }, { status: "completed", error: { message: "failed" } }]) {
    assert.equal((await finish(observer(), [event("response.completed", response)]))?.completed, false);
  }
  for (const text of [
    'event: response.completed\ndata: {"type":"response.created","response":{"status":"completed"}}\n\n',
    'event: response.created\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n',
    event("response.created", { id: "foreign-response", status: "in_progress" }) + completed,
    completed + completed,
  ]) {
    assert.equal((await finish(observer(), [text]))?.completed, false);
  }
});

test("a second response.completed event invalidates the stream", async () => {
  const observed = observer();
  const result = await finish(observed, [completed, completed]);
  assert.deepEqual(result, { completed: false, reason: "invalid-response-completed" });
  assert.deepEqual(observed.atEnd(), result);
});

test("structured events after response.completed invalidate the stream", async () => {
  for (const later of [
    event("response.output_text.delta", { id: "response-1", delta: "late" }),
    event("response.created", { id: "response-1", status: "in_progress" }),
  ]) {
    assert.deepEqual(await finish(observer(), [completed, later]), {
      completed: false, reason: "event-after-response-completed",
    });
  }
});

test("comments, empty events and the DONE sentinel remain allowed after completion", async () => {
  const tail = ": keepalive\n\n\nevent: heartbeat\n\ndata: [DONE]\n\n";
  assert.deepEqual(await finish(observer(), [completed, tail]), {
    completed: true, reason: "response-completed",
  });
});

test("truncated, malformed and invalid UTF-8 data never proves delivery", async () => {
  for (const text of [completed.slice(0, -1), completed.slice(0, -20), 'data: {bad json}\n\n', completed + 'data: {"type":', 'data: []\n\n']) {
    assert.equal((await finish(observer(), [text]))?.completed, false);
  }
  for (const bytes of [Buffer.from([0xc3, 0x28]), Buffer.from([0xc3])]) {
    assert.equal((await finish(observer(), [completed, bytes]))?.completed, false);
  }
});

test("ordinary events and DONE alone do not prove completion", async () => {
  assert.deepEqual(await finish(observer(), [': keepalive\n\n', event("response.output_text.delta"), 'data: [DONE]\n\n']), {
    completed: false, reason: "no-response-completed",
  });
});

test("the byte bound applies to single lines and accumulated multiline events", async () => {
  const tooLarge = 'data: {"type":"response.output_text.delta","delta":"' + "x".repeat(MAX_RESPONSE_EVENT_BYTES + 1) + '"}\n\n';
  for (const text of [tooLarge, ": 中文".repeat(MAX_RESPONSE_EVENT_BYTES / 4), ": ".repeat(1000).concat("\n").repeat(140)]) {
    assert.deepEqual(await finish(observer(), [text, completed]), { completed: false, reason: "sse-event-too-large" });
  }
});

test("compressed or non-SSE responses cannot be mistaken for successful SSE", async () => {
  for (const encoding of ["gzip", "br", "zstd"]) {
    assert.deepEqual(await finish(observer({ "content-type": "text/event-stream", "content-encoding": encoding }), [gzipSync(completed)]), {
      completed: false, reason: "unsupported-content-encoding",
    });
  }
  assert.deepEqual(await finish(observer({ "content-type": "application/json" }), ['{"status":"completed"}']), {
    completed: false, reason: "unsupported-content-type",
  });
  assert.equal((await finish(observer({ "Content-Type": ["text/event-stream; charset=utf-8"], "Content-Encoding": "identity" }), [completed]))?.completed, true);
});

test("disabled observation installs no listeners and emits no evidence", () => {
  const stream = new PassThrough();
  let called = false;
  observeResponseEvidence(stream, {}, false, () => { called = true; });
  assert.equal(called, false);
  assert.equal(stream.listenerCount("data"), 0);
  assert.equal(stream.listenerCount("end"), 0);
});

test("errors, aborted and premature close invalidate a pending completed event", async () => {
  const failed = observer();
  failed.stream.write(completed);
  const failureClosed = once(failed.stream, "close").catch(() => {});
  failed.stream.destroy(new Error("upstream stopped"));
  await failureClosed;
  assert.equal(failed.evidence()?.completed, false);
  const early = observer();
  early.stream.write(completed);
  const earlyClosed = once(early.stream, "close");
  early.stream.destroy();
  await earlyClosed;
  assert.equal(early.evidence()?.completed, false);
  const aborted = observer();
  aborted.stream.emit("aborted");
  assert.equal((await finish(aborted, [completed]))?.completed, false);
});

test("a transport error after response.completed never publishes successful evidence", async () => {
  const stream = new PassThrough();
  const evidence = [];
  observeResponseEvidence(stream, { "content-type": "text/event-stream" }, true, (value) => evidence.push(value));
  stream.resume();
  stream.write(completed);
  assert.equal(evidence.some((value) => value.completed), false, "completion is provisional before EOF");
  const closed = once(stream, "close").catch(() => {});
  stream.destroy(new Error("socket reset after terminal event"));
  await closed;
  assert.equal(evidence.some((value) => value.completed), false);
  assert.equal(evidence.at(-1)?.reason, "response-stream-error");
});

test("an HTTP response ending without a complete message cannot confirm delivery", async () => {
  const observed = observer();
  observed.stream.complete = false;
  assert.deepEqual(await finish(observed, [completed]), { completed: false, reason: "incomplete-http-message" });
});

test("a diagnostic callback exception cannot interrupt response delivery", async () => {
  const stream = new PassThrough();
  observeResponseEvidence(stream, { "content-type": "text/event-stream" }, true, () => { throw new Error("diagnostic storage failed"); });
  const ended = once(stream, "end");
  stream.resume();
  stream.end(completed);
  await ended;
});
