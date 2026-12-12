import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { ImageStore } from "../src/store.mjs";

export const SYNTHETIC_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aPmQAAAAASUVORK5CYII=",
  "base64",
);

export function imageContent(bytes = SYNTHETIC_PNG) {
  return { type: "input_image", image_url: `data:image/png;base64,${bytes.toString("base64")}` };
}

export function toolImageRequest(count = 8) {
  return {
    model: "synthetic-test-model",
    stream: true,
    input: [
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Synthetic image review" }],
      },
      {
        type: "custom_tool_call",
        name: "exec",
        call_id: "synthetic-view-call",
        input: Array.from({ length: count }, (_, index) => `await tools.view_image("synthetic-${index}.png");`).join("\n"),
      },
      {
        type: "custom_tool_call_output",
        call_id: "synthetic-view-call",
        output: Array.from({ length: count }, () => imageContent()),
      },
    ],
  };
}

export function identifiedRequest(threadId = "quality-chat", turnId = "quality-turn") {
  return {
    headers: {
      "x-codex-turn-metadata": JSON.stringify({ thread_id: threadId, turn_id: turnId }),
    },
  };
}

export function filesWithin(root) {
  const files = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) files.push(...filesWithin(path));
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

export function temporaryStore(context, options = {}) {
  const temporaryParent = realpathSync(tmpdir());
  const root = mkdtempSync(join(temporaryParent, "iwu-safety-"));
  const store = new ImageStore(root, options);
  context.after(() => {
    store.close();
    const resolved = realpathSync(root);
    const difference = relative(temporaryParent, resolved);
    assert.ok(!isAbsolute(difference) && difference !== ".." && !difference.startsWith(`..${sep}`));
    assert.ok(basename(resolved).startsWith("iwu-safety-"));
    rmSync(resolved, { recursive: true, force: true });
  });
  return { root, store };
}
