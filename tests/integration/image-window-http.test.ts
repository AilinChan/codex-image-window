// Actual proxy process and loopback HTTP, using synthetic pages only. No remote model is contacted.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { findImages } from "../../plugin/src/adapters/protocols/openai-responses/images.ts";
import { writeSelection } from "../../plugin/src/core/selection.ts";
import { png } from "./testkit.ts";
import { engineTestPort } from "./proxy-test-ports.ts";

async function bounded<T>(promise: Promise<T>, description: string, ms = 10_000): Promise<T> {
  let timer: NodeJS.Timeout;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(description)), ms);
    })]);
  } finally { clearTimeout(timer!); }
}

test("the running proxy delivers pages once, then actually sends only the five newest images", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "cam-image-window-http-"));
  const data = join(root, "data");
  const codex = join(root, "codex");
  const sessions = join(codex, "sessions");
  mkdirSync(sessions, { recursive: true });
  const threadId = "01a00000-2222-4222-8333-444444444444";
  const file = join(sessions, `rollout-2026-12-05T10-00-00-${threadId}.jsonl`);
  const input: any[] = [{ type: "message", id: "user-1", role: "user", content: [{ type: "input_text", text: "Check synthetic pages" }] }];
  writeFileSync(file, [
    { type: "session_meta", payload: { id: threadId, timestamp: "2026-12-05T10:00:00Z" } },
    { type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } },
    ...input.map(payload => ({ type: "response_item", payload })),
  ].map(item => JSON.stringify(item)).join("\n") + "\n");
  const add = (start: number, count: number) => {
    const call = `batch-${start}`;
    const items = [
      { type: "custom_tool_call", name: "exec", call_id: call, input: Array.from({ length: count }, (_, i) => `await tools.view_image({path:"page-${start + i}.png"})`).join("; ") },
      { type: "custom_tool_call_output", id: `out-${call}`, call_id: call, output: Array.from({ length: count }, (_, i) => ({
        type: "input_image", image_url: `data:image/png;base64,${png(64, 64, (x, y) => [(x * 37 + start + i) % 256, (y * 53 + i) % 256, (x * y + i) % 256]).toString("base64")}`,
      })) },
    ];
    input.push(...items);
    appendFileSync(file, items.map(payload => JSON.stringify({ type: "response_item", payload })).join("\n") + "\n");
  };
  add(1, 40);
  const originalRollout = readFileSync(file);
  writeSelection({ threadId, unchecked: {}, auto: true, autoSince: "2026-12-05T10:00:00Z" }, join(data, "selection"));
  writeFileSync(join(data, "image-window.json"), JSON.stringify({ enabled: true, keepLatest: 5 }));
  const received: { images: number; bytes: number; encoding: unknown }[] = [];
  let failResponse = false;
  const upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      received.push({ images: findImages(JSON.parse(body.toString()).input).length, bytes: body.length, encoding: req.headers["accept-encoding"] });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(failResponse
        ? 'data: {"type":"response.failed","response":{"status":"failed"}}\n\n'
        : 'data: {"type":"response.completed","response":{"status":"completed"}}\n\n');
    });
  });
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = (upstream.address() as { port: number }).port;
  const port = await engineTestPort("http");
  const child = spawn(process.execPath, [fileURLToPath(new URL("./proxy-http-fixture.ts", import.meta.url))], {
    env: { ...process.env, CAM_DATA_DIR: data, CODEX_HOME: codex, CAM_TEST_PROXY_PORT: String(port), CAM_TEST_UPSTREAM_PORT: String(upstreamPort), NO_PROXY: "*", no_proxy: "*" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
  t.after(async () => {
    child.kill();
    await bounded(exited, "test proxy did not exit");
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  });
  let output = "";
  child.stderr.on("data", chunk => { output += chunk; });
  await bounded(new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", code => reject(new Error(`test proxy exited (${code}): ${output}`)));
    child.stdout.on("data", chunk => { output += chunk; if (output.includes(`http://127.0.0.1:${port}/`)) resolve(); });
  }), "test proxy did not start");
  const requestStatsFile = join(data, "state", "requests", `${threadId}.json`);
  const statsId = () => { try { const last = JSON.parse(readFileSync(requestStatsFile, "utf8")).lastHttp; return `${last.at}:${last.id}`; } catch { return null; } };
  const post = async () => {
    const previous = statsId();
    await bounded(new Promise<void>((resolve, reject) => {
    const body = Buffer.from(JSON.stringify({ model: "synthetic", input, stream: true }));
    const client = http.request({ hostname: "127.0.0.1", port, path: "/backend-api/codex/responses", method: "POST", agent: false, headers: {
      "content-type": "application/json", "content-length": body.length,
      "x-codex-turn-metadata": JSON.stringify({ thread_id: threadId, turn_id: "turn-1" }),
    } }, response => {
      response.resume();
      response.on("error", reject);
      response.on("end", () => response.statusCode === 200 ? resolve() : reject(new Error(`HTTP ${response.statusCode}`)));
    });
    client.on("error", reject);
    client.end(body);
    }), "test request did not finish");
    // Client 'end' and the proxy's disk statistics are independent event loops.
    await bounded((async () => { while (statsId() === previous) await new Promise(resolve => setTimeout(resolve, 20)); })(), "request statistics were not published");
  };
  await post();
  await post();
  assert.deepEqual(received.map(request => request.images), [40, 5]);
  assert.ok(received.every(request => request.encoding === "identity"), "window requests ask for observable SSE without compression");
  assert.ok(received[1].bytes < received[0].bytes * .3);
  const stats = JSON.parse(readFileSync(join(data, "state", "requests", `${threadId}.json`), "utf8"));
  assert.equal(stats.lastHttp.rewrite.viewWindow.omitted, 35);
  assert.equal(stats.lastHttp.rewrite.encodedAfter, received[1].bytes);
  assert.deepEqual(readFileSync(file), originalRollout, "the live proxy never edits the rollout");
  add(41, 3);
  await post();
  assert.equal(received[2].images, 5, "three new images and the newest two previous images");
  add(44, 8);
  failResponse = true;
  await post();
  assert.equal(received[3].images, 8);
  failResponse = false;
  await post();
  assert.equal(received[4].images, 8, "HTTP 200 response.failed must not discard new pages");
  await post();
  assert.equal(received[5].images, 5, "only a successful response allows those pages to age out");
  t.diagnostic(`Synthetic upstream: ${received[0].bytes} -> ${received[1].bytes} bytes; 40 -> 5 images; next batch also 5.`);
});
