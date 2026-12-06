// Synthetic loopback HTTP/2 uploads. The TLS shim is confined to this test process.
// No credentials, conversation records, remote endpoints or generated images are used.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http2 from "node:http2";
import net from "node:net";
import tls from "node:tls";
import test, { type TestContext } from "node:test";

process.env.CAM_UPSTREAM_H2 = "1";
const { sendUpstream, closeConnections } = await import("../../plugin/src/core/engine/upstream.ts");
const { NGHTTP2_CANCEL, NGHTTP2_INTERNAL_ERROR, NGHTTP2_NO_ERROR, NGHTTP2_REFUSED_STREAM } = http2.constants;
const LARGE_BYTES = 117_245_014;

async function bounded<T>(promise: Promise<T>, description: string, ms = 6000): Promise<T> {
  let timer: NodeJS.Timeout;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(description)), ms);
    })]);
  } finally { clearTimeout(timer!); }
}

async function until(predicate: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + 1500;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(description);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

function synthetic(size: number, fill = 0x5a): Buffer {
  const bytes = Buffer.alloc(size, fill);
  // Distinct chunk markers detect reordering as well as truncation or duplication.
  for (let offset = 0; offset + 4 <= size; offset += 64 * 1024) bytes.writeUInt32LE((offset ^ fill) >>> 0, offset);
  return bytes;
}
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

type Upload = { path: string; bytes: number; completed: boolean; sha256: string | null; stream: http2.ServerHttp2Stream };
type Handler = (stream: http2.ServerHttp2Stream, upload: Upload, uploads: Upload[], later: (fn: () => void, ms: number) => void) => void;

async function fixture(t: TestContext, handler: Handler) {
  closeConnections();
  const server = http2.createServer();
  const sessions = new Set<http2.ServerHttp2Session>();
  const clientStreams: http2.ClientHttp2Stream[] = [];
  const uploads: Upload[] = [];
  const timers = new Set<NodeJS.Timeout>();
  let sessionsOpened = 0;
  const later = (fn: () => void, ms: number) => {
    const timer = setTimeout(() => { timers.delete(timer); fn(); }, ms);
    timers.add(timer);
  };
  server.on("session", session => {
    sessionsOpened++;
    sessions.add(session);
    session.on("error", () => {});
    session.once("close", () => sessions.delete(session));
  });
  server.on("stream", (stream, headers) => {
    stream.on("error", () => {});
    const upload: Upload = { path: String(headers[":path"]), bytes: 0, completed: false, sha256: null, stream };
    uploads.push(upload);
    const hash = createHash("sha256");
    stream.on("data", (chunk: Buffer) => { upload.bytes += chunk.length; hash.update(chunk); });
    stream.once("end", () => { upload.completed = true; upload.sha256 = hash.digest("hex"); });
    handler(stream, upload, uploads, later);
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const port = (server.address() as net.AddressInfo).port;
  const savedTls = tls.connect;
  const savedConnect = http2.connect;
  // CAM still creates and manages its actual ClientHttp2Session and streams. Only TLS is replaced.
  tls.connect = ((options: tls.ConnectionOptions, callback?: () => void) => {
    assert.equal(options.host, "127.0.0.1");
    assert.equal(options.port, port);
    return Object.assign(net.connect(port, "127.0.0.1", callback), { alpnProtocol: "h2" }) as unknown as tls.TLSSocket;
  }) as typeof tls.connect;
  http2.connect = ((...args: Parameters<typeof http2.connect>) => {
    const session = savedConnect(...args);
    const request = session.request.bind(session);
    session.request = ((...requestArgs: Parameters<typeof request>) => {
      const stream = request(...requestArgs);
      clientStreams.push(stream);
      return stream;
    }) as typeof session.request;
    return session;
  }) as typeof http2.connect;
  t.after(async () => {
    for (const timer of timers) clearTimeout(timer);
    closeConnections();
    for (const session of sessions) session.destroy();
    try { await bounded(new Promise<void>(resolve => server.close(() => resolve())), "loopback server did not close", 2000); }
    finally { tls.connect = savedTls; http2.connect = savedConnect; }
  });
  const request = (body: Buffer | null, path = "/synthetic", signal = new AbortController().signal) => sendUpstream(
    { host: "127.0.0.1", port, secure: true, via: null },
    { method: "POST", path, headers: { host: "127.0.0.1", "content-type": "application/octet-stream", "content-length": String(body?.length ?? 0) }, body },
    signal,
  );
  const assertStopped = async () => {
    await until(() => clientStreams.every(stream => stream.destroyed || stream.closed), "client streams did not stop");
    for (const stream of clientStreams) assert.equal(stream.listenerCount("drain"), 0, "terminated stream retained an upload drain listener");
  };
  return { request, uploads, clientStreams, sessionsOpened: () => sessionsOpened, assertStopped };
}

async function consume(answer: Awaited<ReturnType<typeof sendUpstream>>): Promise<string> {
  let value = "";
  for await (const chunk of answer.body) value += chunk.toString();
  return value;
}

function earlyResponse(stream: http2.ServerHttp2Stream, _upload: Upload, _uploads: Upload[], later: (fn: () => void, ms: number) => void): void {
  stream.pause();
  stream.respond({ ":status": 200, "content-type": "text/plain" });
  stream.write("synthetic-");
  stream.once("end", () => { if (!stream.destroyed) stream.end("ok"); });
  later(() => { if (!stream.destroyed) stream.resume(); }, 200);
}

test("a 117 MB upload survives early HTTP/2 headers with exact bytes and bounded sending", { timeout: 10_000 }, async t => {
  const f = await fixture(t, earlyResponse);
  const body = synthetic(LARGE_BYTES);
  const expected = sha256(body);
  const answer = await bounded(f.request(body), "large upload did not receive headers");
  assert.equal(answer.proto, "h2");
  assert.equal(answer.status, 200);
  assert.equal(answer.retries, 0);
  assert.equal(await bounded(consume(answer), "large upload did not finish"), "synthetic-ok");
  assert.equal(f.uploads.length, 1);
  assert.deepEqual([f.uploads[0].bytes, f.uploads[0].completed, f.uploads[0].sha256], [body.length, true, expected]);
  await f.assertStopped();
});

test("empty and small HTTP/2 uploads retain end-of-stream and byte semantics", { timeout: 10_000 }, async t => {
  const f = await fixture(t, stream => {
    stream.once("end", () => { stream.respond({ ":status": 201 }); stream.end("accepted"); });
  });
  for (const body of [null, Buffer.alloc(0), synthetic(5), synthetic(65_539)]) {
    const answer = await bounded(f.request(body), "small upload headers missing");
    assert.equal(answer.status, 201);
    assert.equal(await bounded(consume(answer), "small upload did not end"), "accepted");
    const seen = f.uploads.at(-1)!;
    assert.equal(seen.bytes, body?.length ?? 0);
    assert.equal(seen.sha256, sha256(body ?? Buffer.alloc(0)));
    assert.equal(seen.completed, true);
  }
  assert.equal(f.sessionsOpened(), 1);
  await f.assertStopped();
});

test("cancelling a backpressured upload stops its body and removes pending drain work", { timeout: 10_000 }, async t => {
  const f = await fixture(t, stream => stream.pause());
  const body = synthetic(8 * 1024 * 1024);
  const controller = new AbortController();
  const outcome = f.request(body, "/cancel", controller.signal).then(() => null, error => error);
  await until(() => f.uploads.length === 1 && f.clientStreams[0]?.writableNeedDrain === true, "upload did not reach backpressure");
  controller.abort();
  assert.ok(await bounded(outcome, "cancelled upload remained pending") instanceof Error);
  await f.assertStopped();
  await until(() => f.uploads[0].stream.closed, "server did not observe cancellation");
  assert.equal(f.uploads[0].stream.rstCode, NGHTTP2_CANCEL);
  assert.ok(f.uploads[0].bytes < body.length);
  assert.equal(f.uploads.length, 1, "cancelled requests are not retried");
});

test("an already aborted upload rejects on a warm HTTP/2 connection before sending its body", { timeout: 10_000 }, async t => {
  const f = await fixture(t, stream => stream.once("end", () => { stream.respond({ ":status": 200 }); stream.end("ok"); }));
  assert.equal(await bounded(consume(await f.request(Buffer.from("warm"))), "warmup did not finish"), "ok");
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(bounded(f.request(synthetic(131_075), "/already-aborted", controller.signal), "aborted request remained pending"));
  await f.assertStopped();
  assert.ok(f.uploads.slice(1).every(upload => upload.bytes === 0 && !upload.completed), "an already cancelled request sent a body");
});

test("a reset before response headers terminates a queued upload without retry", { timeout: 10_000 }, async t => {
  const f = await fixture(t, stream => { stream.pause(); stream.close(NGHTTP2_INTERNAL_ERROR); });
  await assert.rejects(bounded(f.request(synthetic(8 * 1024 * 1024)), "reset upload remained pending"));
  await f.assertStopped();
  assert.equal(f.uploads.length, 1);
});

for (const how of ["stream reset", "connection loss"] as const) {
  test(`a queued upload handles ${how} after response headers without a successful partial response`, { timeout: 10_000 }, async t => {
    const f = await fixture(t, (stream, _upload, _uploads, later) => {
      stream.pause();
      stream.respond({ ":status": 200, "content-length": 100 });
      stream.write("partial");
      later(() => {
        if (stream.destroyed) return;
        if (how === "stream reset") stream.close(NGHTTP2_INTERNAL_ERROR);
        else stream.session?.destroy();
      }, 50);
    });
    const answer = await bounded(f.request(synthetic(8 * 1024 * 1024)), "response headers missing");
    assert.equal(answer.status, 200);
    await assert.rejects(bounded(consume(answer), "broken response remained pending"));
    await f.assertStopped();
    assert.equal(f.uploads.length, 1, "partly answered requests are not replayed");
  });
}

test("two large uploads share a connection without mixing bytes or exhausting its send queue", { timeout: 10_000 }, async t => {
  const f = await fixture(t, earlyResponse);
  assert.equal(await bounded(consume(await f.request(null, "/warm")), "warmup did not finish"), "synthetic-ok");
  const bodies = [synthetic(70 * 1024 * 1024, 0x39), synthetic(70 * 1024 * 1024 + 17, 0xa5)];
  const hashes = bodies.map(sha256);
  const results = await bounded(Promise.all(bodies.map(async (body, index) => {
    const answer = await f.request(body, `/concurrent-${index}`);
    assert.equal(answer.reused, true);
    assert.equal(answer.retries, 0);
    return consume(answer);
  })), "concurrent uploads did not finish");
  assert.deepEqual(results, ["synthetic-ok", "synthetic-ok"]);
  assert.equal(f.sessionsOpened(), 1);
  for (let index = 0; index < bodies.length; index++) {
    const upload = f.uploads.find(item => item.path === `/concurrent-${index}`)!;
    assert.deepEqual([upload.bytes, upload.sha256, upload.completed], [bodies[index].length, hashes[index], true]);
  }
  await f.assertStopped();
});

test("REFUSED_STREAM retries one complete chunked body and leaves no old writer running", { timeout: 10_000 }, async t => {
  const f = await fixture(t, (stream, upload, uploads, later) => {
    if (uploads.length === 1) { stream.pause(); stream.close(NGHTTP2_REFUSED_STREAM); return; }
    earlyResponse(stream, upload, uploads, later);
  });
  const body = synthetic(2 * 1024 * 1024 + 37);
  const answer = await bounded(f.request(body), "safe retry did not return headers");
  assert.equal(answer.retries, 1);
  assert.equal(await bounded(consume(answer), "safe retry did not complete"), "synthetic-ok");
  assert.equal(f.uploads.length, 2);
  assert.equal(f.uploads[0].completed, false);
  assert.equal(f.uploads[0].bytes, 0);
  assert.deepEqual([f.uploads[1].bytes, f.uploads[1].sha256, f.uploads[1].completed], [body.length, sha256(body), true]);
  await f.assertStopped();
});

test("an early complete rejection preserves its response and stops the unfinished upload", { timeout: 10_000 }, async t => {
  const response = "synthetic rejection";
  const f = await fixture(t, (stream, _upload, _uploads, later) => {
    stream.pause();
    stream.respond({ ":status": 413, "content-length": Buffer.byteLength(response) });
    stream.end(response);
    later(() => { if (!stream.destroyed) stream.close(NGHTTP2_NO_ERROR); }, 50);
  });
  const body = synthetic(8 * 1024 * 1024);
  const answer = await bounded(f.request(body), "early rejection headers missing");
  assert.equal(answer.status, 413);
  assert.equal(await bounded(consume(answer), "early rejection body remained pending"), response);
  await f.assertStopped();
  assert.equal(f.uploads.length, 1);
  assert.ok(f.uploads[0].bytes < body.length);
});
