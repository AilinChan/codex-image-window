// Local, opt-in extension: bound already-delivered view_image results within one Codex turn.
// Originals and rollouts stay read-only. Unknown, first-exposure and pinned images are protected.
// State is metadata only, isolated by chat and turn, under the plugin's own data directory.

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Lang } from "../../core/lang.ts";
import { requestStatsDirOf } from "../../core/paths.ts";
import { readRequestStats, renameWithRetry } from "../../core/request-stats.ts";
import { THREAD_ID } from "../../core/selection.ts";
import type { SessionIndex } from "../../core/session.ts";
import { findImages, type ImageRef } from "../protocols/openai-responses/images.ts";

type Json = Record<string, any>;
export const WINDOW_CONFIG = "image-window.json";
export type ViewWindowReport = {
  enabled: boolean; keepLatest?: number; candidates?: number; kept?: number;
  omitted?: number; omittedIds?: string[]; firstExposure?: number; protectedPinned?: number;
  reason?: string;
};
type Seen = { schemaVersion: 1; turn: number; seen: Record<string, string>; completed?: string };
type Candidate = { ref: ImageRef; id: string; fetched: boolean };

export function viewWindowStateFile(root: string, threadId: string): string {
  if (!THREAD_ID.test(threadId)) throw new Error("invalid image-window chat id");
  return join(root, "state", "image-window", `${threadId}.json`);
}

// Malformed or unsupported configuration never makes more images disappear.
function configuration(root: string): { keepLatest: number } | null {
  const file = join(root, WINDOW_CONFIG);
  if (!existsSync(file)) return null;
  if (statSync(file).size > 16_384) throw new Error("image-window config too large");
  const value = JSON.parse(readFileSync(file, "utf8"));
  if (value.enabled === false) return null;
  if (value.enabled !== true || !Number.isSafeInteger(value.keepLatest) || value.keepLatest < 1 || value.keepLatest > 100) {
    throw new Error("image-window config requires enabled and keepLatest 1..100");
  }
  return { keepLatest: value.keepLatest };
}

function readSeen(file: string, turn: number): Seen {
  if (!existsSync(file)) return { schemaVersion: 1, turn, seen: {} };
  if (statSync(file).size > 4 * 1024 * 1024) throw new Error("image-window state too large");
  const value = JSON.parse(readFileSync(file, "utf8"));
  if (value.schemaVersion !== 1 || !Number.isSafeInteger(value.turn) || !value.seen || typeof value.seen !== "object" || Array.isArray(value.seen)) {
    throw new Error("invalid image-window state");
  }
  if (value.turn !== turn) return { schemaVersion: 1, turn, seen: {} };
  const seen: Record<string, string> = {};
  for (const [key, hash] of Object.entries(value.seen)) {
    if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash) || key.length > 512) throw new Error("invalid image-window image identity");
    seen[key] = hash;
  }
  return { schemaVersion: 1, turn, seen, ...(typeof value.completed === "string" ? { completed: value.completed } : {}) };
}

export function applyViewWindow(options: {
  input: Json[]; index: SessionIndex; current: number; pinned: Record<string, unknown>;
  leaveOut: Set<string>; copies: Map<string, string>; threadId: string; selectionDirectory: string;
}): ViewWindowReport | null {
  const root = dirname(options.selectionDirectory);
  let config: { keepLatest: number } | null;
  try { config = configuration(root); } catch { return { enabled: false, reason: "invalid-config; originals retained" }; }
  if (!config) return null;
  const { index, current, pinned, leaveOut, copies, threadId } = options;
  try {
    const refs = findImages(options.input);
    const candidates: Candidate[] = [];
    let protectedPinned = 0;
    for (const ref of refs) {
      if (!ref.replaceable || leaveOut.has(ref.key) || copies.has(ref.key)) continue;
      const image = index.byKey.get(ref.key);
      const fetched = ref.fetchedId ? index.copies.get(ref.key) : undefined;
      if (fetched?.turn === current && ref.fetchedId) {
        candidates.push({ ref, id: ref.fetchedId, fetched: true });
      } else if (image?.turn === current && image.kind === "view" && image.replaceable) {
        if (pinned[image.key]) { protectedPinned++; continue; }
        candidates.push({ ref, id: image.id, fetched: false });
      }
    }
    const file = viewWindowStateFile(root, threadId);
    const state = readSeen(file, current);
    const latest = readRequestStats(threadId, requestStatsDirOf(root))?.lastHttp;
    // Require both a complete HTTP stream and the response.completed protocol event. HTTP 200
    // alone may carry response.failed/error. A failed or cancelled request is not delivery
    // evidence. Occurrence keys stop an old
    // image's repeated content hash from incorrectly marking a newly requested copy as seen.
    const latestTurn = latest?.turnId ? index.turnNumbers.get(latest.turnId) : undefined;
    if (latest && latest.threadId === threadId && latestTurn === current && latest.status >= 200 && latest.status < 300 && !latest.error && latest.viewWindowResponse?.completed === true) {
      const completed = `${latest.at}:${latest.id ?? ""}`;
      if (state.completed !== completed) {
        const sent = new Set<string>(latest.rewrite?.sentImageHashes ?? []);
        for (const { ref } of candidates) {
          if (Object.hasOwn(latest.imageSizes ?? {}, ref.key) && sent.has(ref.contentId.slice(0, 16))) state.seen[ref.key] = ref.contentId;
        }
        state.completed = completed;
        mkdirSync(dirname(file), { recursive: true });
        const temporary = `${file}.${process.pid}.tmp`;
        writeFileSync(temporary, JSON.stringify(state), "utf8");
        renameWithRetry(temporary, file);
      }
    }
    const tail = new Set(candidates.slice(-config.keepLatest).map(({ ref }) => ref.key));
    const omit = candidates.filter(({ ref }) => !tail.has(ref.key) && state.seen[ref.key] === ref.contentId);
    // Mutate the existing official plan only after every fallible read/write has completed.
    for (const candidate of omit) {
      if (candidate.fetched) copies.set(candidate.ref.key, candidate.id);
      else leaveOut.add(candidate.ref.key);
    }
    return {
      enabled: true, keepLatest: config.keepLatest, candidates: candidates.length,
      kept: candidates.length - omit.length, omitted: omit.length,
      omittedIds: [...new Set(omit.map(({ id }) => id))],
      firstExposure: candidates.filter(({ ref }) => state.seen[ref.key] !== ref.contentId).length,
      protectedPinned,
    };
  } catch {
    return { enabled: false, reason: "state-unavailable; originals retained" };
  }
}

// Kept separate from the upstream wording so the local extension remains easy to reapply.
// A stable note at the end does not split tool calls from their outputs or claim unseen pages
// were read. The existing official placeholders keep their stable IMG identifiers.
export function addViewWindowNote(items: Json[], report: ViewWindowReport | null, lang: Lang): Json[] {
  if (!report?.enabled) return items;
  const text = lang === "zh"
    ? `本轮图片窗口：当前轮中已经成功提供过的较早页面图片也会被编号占位替代，通常保留最近 ${report.keepLatest} 张。首次提供的新图和固定参考图仍保留，因此可能临时超过此数量。执行用户已授权的连续多页校对时，每批最多读取 ${report.keepLatest} 张页面图片，完成该批后先记录页码、发现的问题和修改结论，再在已有任务范围内自动继续下一批，无须逐批等待确认；应遵守用户要求的检查点。长任务将校对进度保存在工作目录的文字记录中。占位处的原图仍保存在本机；需要复查时调用 cam_view_image 按编号取回。不要根据占位文字猜测细节。`
    : `Image window within this turn: older page images already delivered successfully may also become numbered placeholders; normally the latest ${report.keepLatest} are kept. First-exposure and pinned reference images remain, so the count may temporarily exceed this limit. For user-authorized continuous multipage proofreading, read at most ${report.keepLatest} page images per batch, record page numbers, findings and corrections, then continue to the next batch within the authorized task without requesting confirmation for each batch; honor any checkpoints the user requested. Save progress as text in the working directory for long tasks. Originals remain on this machine; fetch a needed image by its ID with cam_view_image. Do not infer visual details from placeholders.`;
  return [...items, { type: "message", role: "developer", content: [{ type: "input_text", text }] }];
}
