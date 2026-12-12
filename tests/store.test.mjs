import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ImageStore } from "../src/store.mjs";

const png = (text) => Buffer.from(`image:${text}`);

function fixture(options = {}) {
  const root = mkdtempSync(join(tmpdir(), "iwu-store-"));
  const store = new ImageStore(root, options);
  return {
    root,
    store,
    cleanup() {
      store.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("stores opaque originals and delivery state per session", () => {
  const f = fixture();
  try {
    const imageId = "IWU-" + "a".repeat(64);
    const bytes = png("one");
    assert.deepEqual(f.store.register("session-one", imageId, "image/png", bytes), {
      stored: true,
      sha256: "4c9c5c9501b695f96c367037e9dbb64beb309f9955a2229b67863c8616779ee0",
      size: bytes.length,
    });
    assert.equal(f.store.isDelivered("session-one", imageId), false);
    assert.equal(f.store.markDelivered("session-one", [imageId]), 1);
    assert.equal(f.store.markDelivered("session-one", [imageId]), 0);
    assert.equal(f.store.isDelivered("session-one", imageId), true);
    assert.equal(f.store.isDelivered("session-two", imageId), false);
    assert.deepEqual(f.store.get("session-one", imageId), { mimeType: "image/png", bytes });
    assert.equal(f.store.get("session-two", imageId), null);
  } finally {
    f.cleanup();
  }
});

test("rejects identifier collisions without replacing the original", () => {
  const f = fixture();
  try {
    const imageId = "IWU-" + "b".repeat(64);
    f.store.register("session", imageId, "image/png", png("original"));
    assert.throws(() => f.store.register("session", imageId, "image/png", png("different")), /collision/);
    assert.deepEqual(f.store.get("session", imageId).bytes, png("original"));
  } finally {
    f.cleanup();
  }
});

test("enforces a total byte quota by evicting the oldest cached image", () => {
  const first = png("first");
  const second = png("second");
  const f = fixture({ maxBytes: first.length + second.length - 1, maxImageBytes: 64 });
  try {
    const oldId = "IWU-" + "c".repeat(64);
    const newId = "IWU-" + "d".repeat(64);
    f.store.register("session", oldId, "image/png", first);
    f.store.register("session", newId, "image/png", second);
    assert.equal(f.store.get("session", oldId), null);
    assert.deepEqual(f.store.get("session", newId).bytes, second);
    const blobFiles = readdirSync(join(f.root, "blobs"));
    assert.equal(blobFiles.filter((name) => name.endsWith(".bin")).length, 1);
  } finally {
    f.cleanup();
  }
});

test("removes expired originals and delivery evidence", async () => {
  const f = fixture({ ttlMs: 5 });
  try {
    const imageId = "IWU-" + "e".repeat(64);
    f.store.register("session", imageId, "image/png", png("expires"));
    f.store.markDelivered("session", [imageId]);
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.deepEqual(f.store.cleanup(), { removed: 1, bytes: 0 });
    assert.equal(f.store.get("session", imageId), null);
    assert.equal(f.store.isDelivered("session", imageId), false);
    assert.deepEqual(readdirSync(join(f.root, "blobs")), []);
  } finally {
    f.cleanup();
  }
});

test("bounds IDs and rejects unsupported image types and payload sizes", () => {
  const f = fixture({ maxBytes: 16, maxImageBytes: 8 });
  try {
    assert.throws(() => f.store.register("s", "../../bad", "image/png", png("x")), /identifier/);
    assert.throws(() => f.store.register("s", "IWU-" + "f".repeat(64), "text/plain", png("x")), /MIME/);
    assert.throws(() => f.store.register("s", "IWU-" + "f".repeat(64), "image/png", Buffer.alloc(9)), /between/);
    assert.throws(() => f.store.register("", "IWU-" + "f".repeat(64), "image/png", png("x")), /session key/);
  } finally {
    f.cleanup();
  }
});

test("detects modified cached bytes instead of returning them", () => {
  const f = fixture();
  try {
    const imageId = "IWU-" + "9".repeat(64);
    f.store.register("session", imageId, "image/png", png("secure"));
    const [blobName] = readdirSync(join(f.root, "blobs"));
    writeFileSync(join(f.root, "blobs", blobName), Buffer.alloc(png("secure").length, 1));
    assert.throws(() => f.store.get("session", imageId), /integrity/);
  } finally {
    f.cleanup();
  }
});

test("derives stable unguessable IDs and supports scoped global retrieval", () => {
  const f = fixture();
  try {
    const firstId = f.store.imageIdFor("session-one", "/input/0/content/0\0hash");
    const secondId = f.store.imageIdFor("session-two", "/input/0/content/0\0hash");
    assert.match(firstId, /^IWU-[a-f0-9]{64}$/);
    assert.equal(firstId, f.store.imageIdFor("session-one", "/input/0/content/0\0hash"));
    assert.notEqual(firstId, secondId);
    const reloaded = new ImageStore(f.root);
    assert.equal(firstId, reloaded.imageIdFor("session-one", "/input/0/content/0\0hash"));
    f.store.register("session-one", firstId, "image/png", png("first"));
    assert.deepEqual(reloaded.getById(firstId), { mimeType: "image/png", bytes: png("first") });
    assert.equal(reloaded.getById(secondId), null);
    assert.throws(() => reloaded.getById("../../secret"), /identifier/);
  } finally {
    f.cleanup();
  }
});

test("returns null for a manually repeated identifier across sessions", () => {
  const f = fixture();
  try {
    const imageId = "IWU-" + "8".repeat(64);
    f.store.register("session-one", imageId, "image/png", png("first"));
    f.store.register("session-two", imageId, "image/png", png("first"));
    assert.equal(f.store.getById(imageId), null);
  } finally {
    f.cleanup();
  }
});
