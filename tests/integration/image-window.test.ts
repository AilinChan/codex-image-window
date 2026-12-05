// Synthetic tests only: no real conversations, model calls, or user configuration changes.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { rewriteBody, imageSizesOf } from "../../plugin/src/adapters/codex/engine.ts";
import { addViewWindowNote, viewWindowStateFile, WINDOW_CONFIG } from "../../plugin/src/adapters/codex/image-window.ts";
import { findImages } from "../../plugin/src/adapters/protocols/openai-responses/images.ts";
import { imageData, loadThreadIndex } from "../../plugin/src/adapters/codex/thread-index.ts";
import { recordRequest } from "../../plugin/src/core/request-stats.ts";
import { writeSelection } from "../../plugin/src/core/selection.ts";
import { png } from "./testkit.ts";

type Json = Record<string, any>;
process.env.CAM_LANG = "zh";
const THREAD = "01a00000-1111-4222-8333-444444444444";
const OTHER = "01a00000-1111-4222-8333-555555555555";
const bitmap = (n: number) => png(48, 48, (x, y) => [(x * 37 + n * 11) % 256, (y * 53 + n * 7) % 256, (x * y * 13 + n * 3) % 256]).toString("base64");
const image = (n: number) => ({ type: "input_image", image_url: `data:image/png;base64,${bitmap(n)}` });

function fixture(count = 40, threadId = THREAD) {
  const root = mkdtempSync(join(tmpdir(), "cam-view-window-"));
  const sessions = join(root, "sessions");
  const selections = join(root, "selection");
  mkdirSync(sessions, { recursive: true });
  const file = join(sessions, `rollout-2026-12-05T10-00-00-${threadId}.jsonl`);
  let input: Json[] = [{ type: "message", id: "user-1", role: "user", content: [{ type: "input_text", text: "Check these pages" }] }];
  const addBatch = (start: number, size: number, occurrence = `batch-${start}`) => {
    const call = occurrence;
    const names = Array.from({ length: size }, (_, offset) => `await tools.view_image({path:"page-${start + offset}.png"})`).join("; ");
    const items = [
      { type: "custom_tool_call", name: "exec", call_id: call, input: names },
      { type: "custom_tool_call_output", id: `output-${call}`, call_id: call, output: Array.from({ length: size }, (_, offset) => image(start + offset)) },
    ];
    input.push(...items);
    appendFileSync(file, items.map(payload => JSON.stringify({ type: "response_item", payload })).join("\n") + "\n");
  };
  writeFileSync(file, [
    { type: "session_meta", payload: { id: threadId, timestamp: "2026-12-05T10:00:00Z" } },
    { type: "event_msg", payload: { type: "task_started", turn_id: "t1" } },
    ...input.map(payload => ({ type: "response_item", payload })),
  ].map(record => JSON.stringify(record)).join("\n") + "\n");
  if (count) addBatch(1, count);
  writeSelection({ threadId, unchecked: {}, auto: true, autoSince: "2026-12-05T10:00:00Z" }, selections);
  writeFileSync(join(root, WINDOW_CONFIG), JSON.stringify({ enabled: true, keepLatest: 5 }));
  let serial = 0;
  let turnId = "t1";
  const startTurn = (next: string) => {
    turnId = next;
    const user = { type: "message", id: `user-${next}`, role: "user", content: [{ type: "input_text", text: "Continue with the next pages" }] };
    input.push(user);
    appendFileSync(file, [
      { type: "event_msg", payload: { type: "task_started", turn_id: next } },
      { type: "response_item", payload: user },
    ].map(record => JSON.stringify(record)).join("\n") + "\n");
  };
  const run = (encoding?: string) => {
    const plain = Buffer.from(JSON.stringify({ model: "synthetic", input, stream: true }));
    const body = encoding === "zstd" ? zlib.zstdCompressSync(plain) : plain;
    const rewritten = rewriteBody(body, encoding, threadId, sessions, selections, turnId);
    const decoded = encoding === "zstd" ? zlib.zstdDecompressSync(rewritten.body) : rewritten.body;
    return { ...rewritten, input: JSON.parse(decoded.toString()).input as Json[] };
  };
  const complete = (report: Json, status = 200, error: string | null = null, recordedThread = threadId) => recordRequest(threadId, {
    at: new Date(1796464800000 + ++serial).toISOString(), id: serial, transport: "http", threadId: recordedThread,
    turnId, status, error, viewWindowResponse: { completed: true }, rewrite: report, imageSizes: imageSizesOf(input),
  }, join(root, "state", "requests"));
  return { root, sessions, selections, file, input, addBatch, startTurn, run, complete, threadId };
}

test("40 first-exposure pages all reach the first request, then only five remain", () => {
  const f = fixture();
  const original = readFileSync(f.file);
  const first = f.run();
  assert.equal(findImages(first.input).length, 40);
  assert.equal(first.report.viewWindow.firstExposure, 40);
  f.complete(first.report);
  const second = f.run();
  assert.equal(findImages(second.input).length, 5);
  assert.equal(second.report.replaced.length, 35);
  assert.equal(second.report.viewWindow.omitted, 35);
  assert.ok(second.body.length < first.body.length * .3, "actual outgoing body shrinks");
  assert.match(JSON.stringify(second.input), /IMG-001.*已省略/);
  assert.match(JSON.stringify(second.input.at(-1)), /cam_view_image/);
  assert.deepEqual(readFileSync(f.file), original, "original rollout is read-only");
  const index = loadThreadIndex(f.sessions, f.threadId);
  assert.equal(imageData(index.items, index.images[0]), bitmap(1), "omitted original remains retrievable by its unchanged ID");
  const repeat = f.run();
  assert.deepEqual(repeat.body, second.body, "retries preserve the same request bytes");
});

test("multiple-image task guidance arrives before the first image read", () => {
  const f = fixture(0);
  const out = f.run();
  assert.match(JSON.stringify(out.input.at(-1)), /每批最多读取 5 张图片/);
  assert.match(JSON.stringify(out.input.at(-1)), /先记录图片编号/);
  assert.match(JSON.stringify(out.input.at(-1)), /自动继续下一批/);
  assert.equal(findImages(out.input).length, 0);
});

test("a new batch larger than the limit remains visible once, even after previous pages were omitted", () => {
  const f = fixture(8);
  f.complete(f.run().report);
  const trimmed = f.run();
  f.complete(trimmed.report);
  f.addBatch(9, 8);
  const next = f.run();
  assert.equal(findImages(next.input).length, 8);
  assert.equal(next.report.viewWindow.firstExposure, 8);
  assert.equal(next.report.viewWindow.omitted, 8);
  f.complete(next.report);
  const following = f.run();
  assert.equal(findImages(following.input).length, 5);
  assert.equal(following.report.viewWindow.omitted, 11, "previously omitted pages stay omitted across requests");
});

test("failed, cancelled and foreign-chat requests do not establish delivery", () => {
  for (const [status, error, thread] of [[502, null, THREAD], [200, "client closed", THREAD], [200, null, OTHER]] as const) {
    const f = fixture(8);
    f.complete(f.run().report, status, error, thread);
    assert.equal(findImages(f.run().input).length, 8);
  }
});

test("HTTP 200 without a confirmed completed response does not establish delivery", () => {
  for (const evidence of [undefined, { completed: false }, { completed: false, reason: "response.failed" }]) {
    const f = fixture(8);
    const first = f.run();
    recordRequest(THREAD, {
      at: "2026-12-05T10:00:01Z", id: 1, transport: "http", threadId: THREAD, turnId: "t1",
      status: 200, error: null, rewrite: first.report, imageSizes: imageSizesOf(f.input), viewWindowResponse: evidence,
    }, join(f.root, "state", "requests"));
    assert.equal(findImages(f.run().input).length, 8);
  }
});

test("pinned references and uploads remain while ordinary page images are limited", () => {
  const f = fixture(10);
  const upload = { type: "message", id: "upload-ref", role: "user", content: [image(99)] };
  f.input.splice(1, 0, upload);
  // Keep the upload unknown to the index as well: unknown data must pass through.
  const firstKey = findImages(f.input).find(ref => ref.kind === "view")!.key;
  writeSelection({ threadId: THREAD, unchecked: {}, auto: true, autoSince: "2026-12-05T10:00:00Z", pinned: { [firstKey]: { id: "IMG-001", at: "now" } } }, f.selections);
  f.complete(f.run().report);
  const out = f.run();
  assert.equal(findImages(out.input).length, 7, "five ordinary views, one pinned reference, one unknown upload");
  assert.equal(out.report.viewWindow.protectedPinned, 1);
});

test("retrieving an omitted original returns it now and older fetched copies also age out", () => {
  const f = fixture(10);
  f.complete(f.run().report);
  assert.equal(f.run().report.viewWindow.omitted, 5);
  const fetched = [
    { type: "custom_tool_call", name: "exec", call_id: "fetch-1", input: 'await tools.mcp__codex_attachment_manager__cam_view_image({ids:["IMG-001"]})' },
    { type: "custom_tool_call_output", id: "fetch-output", call_id: "fetch-1", output: [
      { type: "input_text", text: "[图片 IMG-001 取回的原图｜page-1.png｜工具查看的图片｜第 1 轮｜48×48]" }, image(1),
    ] },
  ];
  f.input.push(...fetched);
  appendFileSync(f.file, fetched.map(payload => JSON.stringify({ type: "response_item", payload })).join("\n") + "\n");
  const fetchedRequest = f.run();
  assert.ok(findImages(fetchedRequest.input).some(ref => ref.fetchedId === "IMG-001"));
  assert.equal(fetchedRequest.report.viewWindow.firstExposure, 1);
  f.complete(fetchedRequest.report);
  f.addBatch(11, 6);
  const next = f.run();
  assert.equal(findImages(next.input).length, 6);
  assert.ok(next.report.copies.includes("IMG-001"), "old retrieval is folded without losing its source");
});

test("same bytes at a new occurrence are shown again, and two chats cannot borrow delivery state", () => {
  const f = fixture(8);
  f.complete(f.run().report);
  f.run();
  // Same pixels, but a genuinely new, indexed view with a different call/output identity.
  f.addBatch(1, 1, "same-pixels-again");
  // Place it outside the retained tail so this specifically tests first-exposure protection.
  f.addBatch(9, 6);
  const ref = findImages(f.input).find(ref => ref.key.startsWith("output-same-pixels-again"))!;
  assert.ok(loadThreadIndex(f.sessions, THREAD).byKey.has(ref.key), "new occurrence is indexed");
  const next = f.run();
  assert.ok(findImages(next.input).some(image => image.key === ref.key));
  assert.equal(next.report.viewWindow.firstExposure, 7);
  f.complete(next.report);
  assert.ok(!findImages(f.run().input).some(image => image.key === ref.key), "ages out only after its own successful delivery");
  const other = fixture(8, OTHER);
  assert.equal(findImages(other.run().input).length, 8);
});

test("a later turn starts its own delivery ledger, with no evidence borrowed from the previous turn", () => {
  const f = fixture(8);
  f.complete(f.run().report);
  f.run();
  f.startTurn("t2");
  f.addBatch(20, 8);
  const first = f.run();
  assert.equal(first.report.viewWindow.candidates, 8);
  assert.equal(first.report.viewWindow.firstExposure, 8);
  assert.equal(first.report.viewWindow.omitted, 0);
  f.complete(first.report);
  const second = f.run();
  assert.equal(second.report.viewWindow.firstExposure, 0);
  assert.equal(second.report.viewWindow.omitted, 3);
  const state = JSON.parse(readFileSync(viewWindowStateFile(f.root, THREAD), "utf8"));
  assert.equal(state.turn, 2);
  assert.equal(Object.keys(state.seen).length, 8);
});

test("manual mode, disabled config and damaged config/state keep the original policy", () => {
  const f = fixture(10);
  f.complete(f.run().report);
  writeSelection({ threadId: THREAD, unchecked: {}, auto: false }, f.selections);
  assert.equal(findImages(f.run().input).length, 10);
  writeSelection({ threadId: THREAD, unchecked: {}, auto: true, autoSince: "now" }, f.selections);
  writeFileSync(join(f.root, WINDOW_CONFIG), JSON.stringify({ enabled: false, keepLatest: 5 }));
  assert.equal(findImages(f.run().input).length, 10);
  for (const invalid of ['{"enabled":true,"keepLatest":0}', '{broken']) {
    writeFileSync(join(f.root, WINDOW_CONFIG), invalid);
    const out = f.run();
    assert.equal(findImages(out.input).length, 10);
    assert.match(out.report.viewWindow.reason, /invalid-config/);
  }
  writeFileSync(join(f.root, WINDOW_CONFIG), JSON.stringify({ enabled: true, keepLatest: 5 }));
  const stateFile = viewWindowStateFile(f.root, THREAD);
  mkdirSync(join(f.root, "state", "image-window"), { recursive: true });
  writeFileSync(stateFile, "not json");
  assert.equal(findImages(f.run().input).length, 10);
  assert.match(f.run().report.viewWindow.reason, /state-unavailable/);
});

test("zstd survives rewriting and both languages explain the current-turn exception", () => {
  const f = fixture(10);
  f.complete(f.run("zstd").report);
  const out = f.run("zstd");
  assert.equal(findImages(out.input).length, 5);
  const english = addViewWindowNote([], out.report.viewWindow, "en");
  assert.match(JSON.stringify(english), /within this turn/);
  assert.match(JSON.stringify(english), /tasks involving multiple images/);
  assert.match(JSON.stringify(english), /read at most 5 images per batch/);
  assert.match(JSON.stringify(english), /cam_view_image/);
  assert.deepEqual(addViewWindowNote([], null, "en"), []);
});
