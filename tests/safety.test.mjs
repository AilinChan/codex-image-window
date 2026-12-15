import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { rewriteImageWindow, sessionKeyFromRequest, threadKeyFromRequest } from "../src/policy.mjs";
import {
  filesWithin,
  identifiedRequest,
  imageContent,
  SYNTHETIC_PNG,
  temporaryStore,
  toolImageRequest,
} from "./fixtures.mjs";

test("an unidentified request retains every image and creates no cache records", (context) => {
  const { root, store } = temporaryStore(context);
  const body = toolImageRequest();
  const sessionKey = sessionKeyFromRequest({ headers: { authorization: "Bearer synthetic-secret" } }, body);

  assert.equal(sessionKey, null);
  const result = rewriteImageWindow(body, { sessionKey, turnId: "quality-turn", store, keepLatest: 1 });
  assert.strictEqual(result.body, body);
  assert.equal(result.report.enabled, false);
  assert.equal(result.report.omitted, 0);
  assert.deepEqual(result.sentImageIds, []);
  assert.deepEqual(filesWithin(root), []);
});

test("user reference images remain byte-identical while earlier tool images age out", (context) => {
  const { store } = temporaryStore(context);
  const body = toolImageRequest();
  const reference = {
    type: "message",
    role: "user",
    content: [{ type: "input_text", text: "Keep this visual reference available." }, imageContent()],
  };
  body.input.unshift(reference);
  const before = JSON.stringify(body);
  const sessionKey = sessionKeyFromRequest(identifiedRequest(), body);
  const initial = rewriteImageWindow(body, { sessionKey, turnId: "quality-turn", store, keepLatest: 2 });
  store.markDelivered(sessionKey, initial.sentImageIds);

  const result = rewriteImageWindow(body, { sessionKey, turnId: "quality-turn", store, keepLatest: 2 });
  assert.equal(result.report.omitted, 6);
  assert.strictEqual(result.body.input[0], reference);
  assert.deepEqual(result.body.input[0].content[1], imageContent());
  assert.equal(JSON.stringify(body), before);
  assert.equal(result.body.input[3].output.filter((item) => item.type === "input_image").length, 2);
});

test("unsupported image payloads survive a mixed tool-result rewrite unchanged", (context) => {
  const { store } = temporaryStore(context);
  const unsupported = [
    { type: "input_image", image_url: "https://example.invalid/reference.png" },
    { type: "input_image", image_url: "file:///synthetic/reference.png" },
    { type: "input_image", image_url: "data:image/png,plain-data" },
    { type: "input_image", image_url: "data:image/png;base64,%%%" },
    { type: "input_image", image_url: "data:image/png;base64,A" },
    { type: "input_image", image_url: "data:image/svg+xml;base64,PHN2Zy8+" },
    { type: "input_image", image_url: { url: "https://example.invalid/reference.png" } },
    { type: "input_image", file_id: "synthetic-file-reference" },
  ];
  const body = toolImageRequest(3);
  body.input[2].output.splice(2, 0, ...unsupported);
  const sessionKey = sessionKeyFromRequest(identifiedRequest(), body);
  const initial = rewriteImageWindow(body, { sessionKey, turnId: "quality-turn", store, keepLatest: 1 });
  store.markDelivered(sessionKey, initial.sentImageIds);

  const result = rewriteImageWindow(body, { sessionKey, turnId: "quality-turn", store, keepLatest: 1 });
  assert.equal(result.report.candidates, 3);
  assert.equal(result.report.omitted, 2);
  assert.deepEqual(result.body.input[2].output.slice(2, 2 + unsupported.length), unsupported);
});

test("image identifiers cannot be used as paths or prototype keys", (context) => {
  const { root, store } = temporaryStore(context);
  const invalidIds = [
    "../outside",
    "..\\outside",
    "/absolute/path",
    "C:\\absolute\\path",
    "IWU-../../outside",
    "__proto__",
    "constructor",
    "IWU-" + "a".repeat(64) + "/../outside",
  ];
  for (const imageId of invalidIds) {
    assert.throws(() => store.register("quality-session", imageId, "image/png", SYNTHETIC_PNG));
    assert.throws(() => store.get("quality-session", imageId));
    if (typeof store.getById === "function") assert.throws(() => store.getById(imageId));
  }
  assert.deepEqual(filesWithin(root), []);
});

test("cache persistence excludes credentials, prompt text, full bodies and raw session names", (context) => {
  const { root, store } = temporaryStore(context);
  const privatePrompt = "SYNTHETIC-PRIVATE-PROMPT-87b49907";
  const credential = "SYNTHETIC-UPSTREAM-KEY-dc49f6c8";
  const rawSession = "SYNTHETIC-CHAT-NAME-ef6f4101";
  const body = toolImageRequest(3);
  body.instructions = privatePrompt;
  body.input.unshift({ role: "user", content: privatePrompt });
  const request = identifiedRequest(rawSession);
  request.headers.authorization = `Bearer ${credential}`;
  request.headers["x-api-key"] = credential;
  const sessionKey = sessionKeyFromRequest(request, body);
  const result = rewriteImageWindow(body, { sessionKey, turnId: "quality-turn", store, keepLatest: 1 });
  store.markDelivered(sessionKey, result.sentImageIds);

  const files = filesWithin(root);
  assert.ok(files.length > 0);
  for (const file of files) {
    const bytes = readFileSync(file);
    for (const marker of [credential, privatePrompt, rawSession, JSON.stringify(body)]) {
      assert.equal(bytes.includes(Buffer.from(marker)), false);
      assert.equal(file.includes(marker), false);
    }
  }
  assert.deepEqual(store.get(sessionKey, result.sentImageIds[0]), { mimeType: "image/png", bytes: SYNTHETIC_PNG });
});

test("successful delivery in one chat cannot retire images in another or unidentified chat", (context) => {
  const { store } = temporaryStore(context);
  const body = toolImageRequest();
  const firstSession = sessionKeyFromRequest(identifiedRequest("quality-chat-one"), body);
  const secondSession = sessionKeyFromRequest(identifiedRequest("quality-chat-two"), body);
  const first = rewriteImageWindow(body, { sessionKey: firstSession, turnId: "quality-turn", store, keepLatest: 1 });
  store.markDelivered(firstSession, first.sentImageIds);
  assert.equal(rewriteImageWindow(body, { sessionKey: firstSession, turnId: "quality-turn", store, keepLatest: 1 }).report.omitted, 7);

  const second = rewriteImageWindow(body, { sessionKey: secondSession, turnId: "quality-turn", store, keepLatest: 1 });
  assert.equal(second.report.omitted, 0);
  assert.equal(second.report.firstExposure, 8);
  assert.strictEqual(second.body, body);
  assert.ok(second.sentImageIds.every((imageId) => !first.sentImageIds.includes(imageId)));
  assert.ok(first.sentImageIds.every((imageId) => !store.isDelivered(secondSession, imageId)));
  const unidentified = rewriteImageWindow(body, { sessionKey: null, turnId: "quality-turn", store, keepLatest: 1 });
  assert.strictEqual(unidentified.body, body);
  assert.equal(unidentified.report.omitted, 0);
});

test("only matching delivered history is reused while the original remains accessible", (context) => {
  const { store } = temporaryStore(context);
  const original = toolImageRequest(4);
  const options = (turnId) => {
    const request = identifiedRequest("same-chat", turnId);
    return { store, keepLatest: 1, turnId, sessionKey: sessionKeyFromRequest(request, original),
      threadKey: threadKeyFromRequest(request, original) };
  };
  const first = options("first");
  const initial = rewriteImageWindow(original, { ...first, threadKey: undefined });
  store.markDelivered(first.sessionKey, initial.sentImageIds);
  const indexed = rewriteImageWindow(original, first);
  assert.equal(indexed.report.omitted, 3);
  const followUp = structuredClone(original);
  followUp.input.push({ type: "message", role: "user", content: "continue" });
  followUp.input[2].output[0] = imageContent(Buffer.from("different"));
  const next = options("next");
  const result = rewriteImageWindow(followUp, next);
  assert.equal(result.report.firstExposure, 1);
  assert.deepEqual(result.report.omittedIds, initial.sentImageIds.slice(1, 3));
  assert.deepEqual(result.body.input[2].output[0], followUp.input[2].output[0]);
  const lookup = store.deliveredHistory.bind(store);
  store.deliveredHistory = (keys) => {
    const receipts = lookup(keys);
    for (const receipt of receipts.values()) receipt.getOriginal = () => null;
    return receipts;
  };
  assert.strictEqual(rewriteImageWindow(followUp, next).body, followUp);
});

test("conflicting header and body identities fail closed instead of merging ledgers", () => {
  const body = toolImageRequest(1);
  const conflicting = {
    headers: {
      "x-codex-conversation-id": "header-chat",
      "x-codex-turn-id": "header-turn",
      "x-codex-turn-metadata": JSON.stringify({ thread_id: "metadata-chat", turn_id: "metadata-turn" }),
    },
  };
  body.conversation_id = "body-chat";
  body.metadata = { conversation_id: "metadata-body-chat", turn_id: "body-turn" };
  assert.equal(sessionKeyFromRequest(conflicting, body), null);
  assert.equal(threadKeyFromRequest(conflicting, body), null);
});

test("only image outputs paired by call_id with view_image enter the rolling window", (context) => {
  const { store } = temporaryStore(context);
  const body = {
    input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "Inspect these outputs" }] },
      { type: "function_call", name: "view_image", call_id: "view-1", arguments: JSON.stringify({ path: "page-001.png" }) },
      { type: "function_call_output", call_id: "view-1", output: [imageContent(Buffer.from("page 1"))] },
      { type: "function_call", name: "iwu_view_image", call_id: "retrieve-1", arguments: JSON.stringify({ id: `IWU-${"a".repeat(64)}` }) },
      { type: "function_call_output", call_id: "retrieve-1", output: [imageContent(Buffer.from("retrieved original"))] },
      { type: "function_call_output", call_id: "unpaired-1", output: [imageContent(Buffer.from("unpaired tool image"))] },
      { type: "function_call", name: "make_chart", call_id: "chart-1", arguments: "{}" },
      { type: "function_call_output", call_id: "chart-1", output: [imageContent(Buffer.from("generated chart"))] },
    ],
  };
  const sessionKey = sessionKeyFromRequest(identifiedRequest(), body);

  const result = rewriteImageWindow(body, { sessionKey, turnId: "quality-turn", store, keepLatest: 1 });

  assert.equal(result.report.enabled, true);
  assert.equal(result.report.candidates, 1);
  assert.equal(result.sentImageIds.length, 1);
  assert.deepEqual(store.get(sessionKey, result.sentImageIds[0]).bytes, Buffer.from("page 1"));
  assert.strictEqual(result.body, body);
});
