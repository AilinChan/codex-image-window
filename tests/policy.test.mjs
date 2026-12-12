import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { rewriteImageWindow, sessionKeyFromRequest, turnIdFromRequest } from "../src/policy.mjs";

class MemoryStore {
  blobs = new Map();
  delivered = new Set();

  key(sessionKey, imageId) {
    return `${sessionKey}:${imageId}`;
  }

  imageIdFor(sessionKey, occurrenceKey) {
    return `IWU-${createHmac("sha256", "test-secret").update(`${sessionKey}\0${occurrenceKey}`).digest("hex")}`;
  }

  register(sessionKey, imageId, mimeType, bytes) {
    const key = this.key(sessionKey, imageId);
    const current = this.blobs.get(key);
    if (current && (!current.bytes.equals(bytes) || current.mimeType !== mimeType)) throw new Error("identity collision");
    if (!current) this.blobs.set(key, { mimeType, bytes: Buffer.from(bytes) });
  }

  isDelivered(sessionKey, imageId) {
    return this.delivered.has(this.key(sessionKey, imageId));
  }

  markDelivered(sessionKey, imageIds) {
    for (const imageId of imageIds) this.delivered.add(this.key(sessionKey, imageId));
  }

  get(sessionKey, imageId) {
    return this.blobs.get(this.key(sessionKey, imageId)) ?? null;
  }

  getById(imageId) {
    for (const [key, value] of this.blobs) if (key.endsWith(`:${imageId}`)) return value;
    return null;
  }
}

const dataUrl = (text, mimeType = "image/png") => `data:${mimeType};base64,${Buffer.from(text).toString("base64")}`;
const userMessage = (text = "user turn") => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
const viewCall = (imageCount, id = "view-call") => ({
  type: "custom_tool_call",
  name: "exec",
  call_id: id,
  input: Array.from({ length: imageCount }, (_, index) => `await tools.view_image({path:"page-${index}.png"})`).join("; "),
});
const toolOutput = (images, id = "tool-output") => ({
  type: "custom_tool_call_output",
  call_id: id,
  output: images.map((url) => ({ type: "input_image", image_url: url })),
});
const viewBatch = (images, id = "view-call") => [userMessage(), viewCall(images.length, id), toolOutput(images, id)];
const metadataRequest = (threadId = "thread-one", turnId = "turn-one") => ({
  headers: { "x-codex-turn-metadata": JSON.stringify({ thread_id: threadId, turn_id: turnId }) },
});

test("session identity is opaque and scoped by conversation across turns", () => {
  const first = sessionKeyFromRequest(metadataRequest(), {});
  assert.match(first, /^[a-f0-9]{64}$/);
  assert.equal(sessionKeyFromRequest(metadataRequest(), {}), first);
  assert.notEqual(sessionKeyFromRequest(metadataRequest("thread-two"), {}), first);
  assert.notEqual(sessionKeyFromRequest(metadataRequest("thread-one", "turn-two"), {}), first);
  assert.equal(turnIdFromRequest(metadataRequest("thread-one", "turn-two"), {}), "turn-two");
  assert.notEqual(sessionKeyFromRequest({ headers: { "x-codex-conversation-id": "thread-one" } }, {}), first);
  assert.equal(sessionKeyFromRequest({ headers: {} }, {}), null);
  assert.equal(sessionKeyFromRequest({ headers: { "x-codex-turn-metadata": "not-json" } }, {}), null);
});

test("first delivery retains all pages, then a later request keeps the latest five", () => {
  const sessionKey = sessionKeyFromRequest(metadataRequest(), {});
  const store = new MemoryStore();
  const original = {
    model: "synthetic",
    input: viewBatch(Array.from({ length: 12 }, (_, index) => dataUrl(`page-${index}`))),
  };

  const first = rewriteImageWindow(original, { sessionKey, turnId: "turn-one", store, keepLatest: 5 });
  assert.strictEqual(first.body, original);
  assert.equal(first.report.enabled, true);
  assert.equal(first.report.candidates, 12);
  assert.equal(first.report.firstExposure, 12);
  assert.equal(first.report.omitted, 0);
  assert.equal(first.sentImageIds.length, 12);
  store.markDelivered(sessionKey, first.sentImageIds);

  const second = rewriteImageWindow(original, { sessionKey, turnId: "turn-one", store, keepLatest: 5 });
  const output = second.body.input[2].output;
  const visible = output.filter((item) => item.type === "input_image");
  const placeholders = output.filter((item) => item.type === "input_text");
  assert.equal(visible.length, 5);
  assert.equal(placeholders.length, 7);
  assert.equal(second.report.omitted, 7);
  assert.match(placeholders[0].text, /iwu_view_image/);
  assert.match(placeholders[0].text, /IWU-[a-f0-9]{64}/);
  assert.deepEqual(second.sentImageIds, first.sentImageIds.slice(-5));
  const originalImage = store.getById(second.report.omittedIds[0]);
  assert.equal(originalImage.mimeType, "image/png");
  assert.equal(originalImage.bytes.toString(), "page-0");
  assert.equal(original.input[2].output[0].type, "input_image", "input body is not mutated");
});

test("historical images stay outside the current turn and delivery state remains turn-scoped", () => {
  const store = new MemoryStore();
  const firstTurnKey = sessionKeyFromRequest(metadataRequest("thread-one", "turn-one"), {});
  const firstTurnBatch = viewBatch(Array.from({ length: 8 }, (_, index) => dataUrl(`old-page-${index}`)), "old-view-call");
  const first = rewriteImageWindow({ input: firstTurnBatch }, { sessionKey: firstTurnKey, turnId: "turn-one", store, keepLatest: 2 });
  store.markDelivered(firstTurnKey, first.sentImageIds);

  const secondTurnKey = sessionKeyFromRequest(metadataRequest("thread-one", "turn-two"), {});
  const secondTurnInput = [
    ...firstTurnBatch,
    userMessage("new turn"),
    ...viewBatch([dataUrl("new-page-0"), dataUrl("new-page-1")], "new-view-call").slice(1),
  ];
  const next = rewriteImageWindow({ input: secondTurnInput }, { sessionKey: secondTurnKey, turnId: "turn-two", store, keepLatest: 2 });

  assert.notEqual(secondTurnKey, firstTurnKey);
  assert.equal(next.report.omitted, 0);
  assert.equal(next.report.candidates, 2);
  assert.equal(next.report.firstExposure, 2);
  assert.equal(next.body.input[2].output.filter((item) => item.type === "input_image").length, 8);
  assert.equal(next.body.input[5].output.filter((item) => item.type === "input_image").length, 2);
  assert.equal(next.sentImageIds.length, 2);
});

test("unexposed tool output and ordinary user references are protected", () => {
  const sessionKey = sessionKeyFromRequest(metadataRequest(), {});
  const store = new MemoryStore();
  const images = Array.from({ length: 8 }, (_, index) => dataUrl(`page-${index}`));
  const original = {
    input: [
      { type: "message", role: "user", content: [{ type: "input_image", image_url: dataUrl("reference") }] },
      ...viewBatch(images).slice(1),
    ],
  };
  const first = rewriteImageWindow(original, { sessionKey, turnId: "turn-one", store, keepLatest: 2 });
  store.markDelivered(sessionKey, first.sentImageIds.slice(0, 3));

  const next = rewriteImageWindow(original, { sessionKey, turnId: "turn-one", store, keepLatest: 2 });
  const userReference = next.body.input[0].content[0];
  const toolItems = next.body.input[2].output;
  assert.equal(userReference.type, "input_image");
  assert.equal(toolItems.filter((item) => item.type === "input_image").length, 5);
  assert.equal(next.report.firstExposure, 5);
  assert.equal(next.report.omitted, 3);
});

test("images without a successful-delivery receipt are never replaced", () => {
  const sessionKey = sessionKeyFromRequest(metadataRequest(), {});
  const store = new MemoryStore();
  const original = { input: viewBatch(Array.from({ length: 9 }, (_, index) => dataUrl(`page-${index}`))) };
  const first = rewriteImageWindow(original, { sessionKey, turnId: "turn-one", store, keepLatest: 2 });

  assert.equal(first.report.omitted, 0);
  assert.equal(first.sentImageIds.length, 9);
  const retry = rewriteImageWindow(original, { sessionKey, turnId: "turn-one", store, keepLatest: 2 });
  assert.equal(retry.report.omitted, 0);
  assert.equal(retry.body.input[2].output.filter((item) => item.type === "input_image").length, 9);
});

test("a delivered image is retained when its cached original is missing or corrupt", () => {
  const sessionKey = sessionKeyFromRequest(metadataRequest(), {});
  const store = new MemoryStore();
  const original = { input: viewBatch(Array.from({ length: 4 }, (_, index) => dataUrl(`page-${index}`))) };
  const first = rewriteImageWindow(original, { sessionKey, turnId: "turn-one", store, keepLatest: 1 });
  store.markDelivered(sessionKey, first.sentImageIds);
  const getOriginal = store.get.bind(store);
  store.get = (key, id) => id === first.sentImageIds[0]
    ? { mimeType: "image/png", bytes: Buffer.from("corrupt-cache") }
    : getOriginal(key, id);

  const result = rewriteImageWindow(original, { sessionKey, turnId: "turn-one", store, keepLatest: 1 });
  assert.equal(result.report.omitted, 2);
  assert.equal(result.body.input[2].output[0].type, "input_image");
  assert.equal(result.body.input[2].output[1].type, "input_text");
});

test("same pixels at distinct image ordinals get distinct occurrence IDs", () => {
  const sessionKey = sessionKeyFromRequest(metadataRequest(), {});
  const store = new MemoryStore();
  const repeated = dataUrl("same pixels");
  const original = { input: viewBatch([repeated, repeated, dataUrl("later")]) };
  const first = rewriteImageWindow(original, { sessionKey, turnId: "turn-one", store, keepLatest: 1 });
  assert.notEqual(first.sentImageIds[0], first.sentImageIds[1]);
  store.markDelivered(sessionKey, [first.sentImageIds[0], first.sentImageIds[2]]);

  const next = rewriteImageWindow(original, { sessionKey, turnId: "turn-one", store, keepLatest: 1 });
  const items = next.body.input[2].output;
  assert.equal(items[0].type, "input_text", "previously delivered occurrence may age out");
  assert.equal(items[1].type, "input_image", "a new occurrence with equal pixels remains first exposure");
  assert.equal(items[2].type, "input_image", "the latest image remains in the window");
  assert.equal(next.report.firstExposure, 1);
});

test("image occurrence IDs remain compatible with existing cached placeholders", () => {
  const sessionKey = sessionKeyFromRequest(metadataRequest(), {});
  const result = rewriteImageWindow({ input: viewBatch([dataUrl("page-0"), dataUrl("page-1")]) }, {
    sessionKey, turnId: "turn-one", store: new MemoryStore(),
  });
  assert.deepEqual(result.sentImageIds, [
    "IWU-e13432833525f47d74f755c518c6802a9ce41a1ce490b27ddf0b45b0cc4af662",
    "IWU-080cc90a114198fc4b121b105995bebb02a9d6a69ac7b3a975ef5df7da6d5f24",
  ]);
});

test("unsupported image forms and non-tool images pass through unchanged", () => {
  const sessionKey = sessionKeyFromRequest(metadataRequest(), {});
  const store = new MemoryStore();
  const original = {
    input: [
      { type: "message", role: "user", content: [{ type: "input_image", image_url: dataUrl("user upload") }] },
      ...viewBatch([
        "https://example.test/image.png",
        "data:image/png;base64,%%%",
        dataUrl("oversized-form-not-decoded", "application/octet-stream"),
      ]).slice(1),
    ],
  };

  const output = rewriteImageWindow(original, { sessionKey, turnId: "turn-one", store, keepLatest: 1 });
  assert.equal(output.report.enabled, false);
  assert.equal(output.report.reason, "no-eligible-images");
  assert.strictEqual(output.body, original);
  assert.equal(store.blobs.size, 0);
});

test("missing turn boundaries and cross-boundary tool pairs fail open", () => {
  const sessionKey = sessionKeyFromRequest(metadataRequest(), {});
  const store = new MemoryStore();
  const noBoundary = { input: [viewCall(1), toolOutput([dataUrl("page")])] };
  const missingBoundaryResult = rewriteImageWindow(noBoundary, { sessionKey, turnId: "turn-one", store, keepLatest: 1 });
  assert.equal(missingBoundaryResult.report.reason, "missing-current-turn-boundary");
  assert.strictEqual(missingBoundaryResult.body, noBoundary);

  const crossBoundary = { input: [viewCall(1), userMessage(), toolOutput([dataUrl("page")])] };
  const crossBoundaryResult = rewriteImageWindow(crossBoundary, { sessionKey, turnId: "turn-one", store, keepLatest: 1 });
  assert.equal(crossBoundaryResult.report.reason, "no-eligible-images");
  assert.strictEqual(crossBoundaryResult.body, crossBoundary);
  assert.equal(store.blobs.size, 0);

  const missingTurn = rewriteImageWindow({ input: viewBatch([dataUrl("page")]) }, { sessionKey, store, keepLatest: 1 });
  assert.equal(missingTurn.report.reason, "missing-turn-identity");
  assert.equal(store.blobs.size, 0);
});

test("missing session identity, invalid windows and store failures fail open", () => {
  const store = new MemoryStore();
  const original = { input: viewBatch([dataUrl("page-1")]) };
  const key = sessionKeyFromRequest(metadataRequest(), {});

  const missing = rewriteImageWindow(original, { store, keepLatest: 1, turnId: "turn-one" });
  assert.equal(missing.report.enabled, false);
  assert.strictEqual(missing.body, original);
  assert.equal(rewriteImageWindow(original, { sessionKey: key, store, keepLatest: 0, turnId: "turn-one" }).report.enabled, false);

  const brokenStore = { register() { throw new Error("disk unavailable"); } };
  const failure = rewriteImageWindow(original, { sessionKey: key, store: brokenStore, keepLatest: 1, turnId: "turn-one" });
  assert.equal(failure.report.reason, "store-or-policy-error");
  assert.strictEqual(failure.body, original);
  assert.deepEqual(failure.sentImageIds, []);
});
