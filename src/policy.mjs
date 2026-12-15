import { createHash } from "node:crypto";

const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function stringHeader(request, name) {
  const headers = request?.headers ?? {};
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === name);
  const value = entry?.[1];
  return Array.isArray(value) ? value : value === undefined ? [] : [value];
}

function identity(request, body) {
  const threads = [];
  const turns = [];
  const add = (target, value) => {
    if (value === undefined || value === null || value === "") return;
    if (!validId(value)) throw new Error("invalid-explicit-identity");
    target.push(value);
  };
  for (const name of ["x-codex-conversation-id", "x-codex-session-id"]) {
    const values = stringHeader(request, name);
    if (values.length > 1) throw new Error("duplicate-identity-header");
    if (values.length) add(threads, values[0]);
  }
  const headerTurns = stringHeader(request, "x-codex-turn-id");
  if (headerTurns.length > 1) throw new Error("duplicate-turn-header");
  if (headerTurns.length) add(turns, headerTurns[0]);

  const metadataHeaders = stringHeader(request, "x-codex-turn-metadata");
  if (metadataHeaders.length > 1) throw new Error("duplicate-turn-metadata-header");
  if (metadataHeaders.length) {
    const metadataHeader = metadataHeaders[0];
    if (typeof metadataHeader !== "string" || metadataHeader.length > 16_384) throw new Error("invalid-turn-metadata-header");
    try {
      const metadata = JSON.parse(metadataHeader);
      if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) throw new Error("invalid-turn-metadata");
      add(threads, metadata.thread_id);
      add(turns, metadata.turn_id);
    } catch { throw new Error("invalid-turn-metadata-header"); }
  }

  const metadata = body?.metadata;
  add(threads, body?.conversation_id);
  add(threads, metadata?.conversation_id);
  add(threads, body?.thread_id);
  add(threads, metadata?.thread_id);
  add(turns, body?.turn_id);
  add(turns, metadata?.turn_id);
  if (!threads.length) return null;
  if (new Set(threads).size !== 1 || new Set(turns).size > 1) return null;
  return { threadId: threads[0], turnId: turns[0] ?? null };
}

function validId(value) {
  return typeof value === "string" && ID_PATTERN.test(value);
}

export function sessionKeyFromRequest(request, body) {
  let selected;
  try { selected = identity(request, body); } catch { return null; }
  if (!selected) return null;
  return createHash("sha256").update(`codex-image-window-session-v1\0${selected.threadId}\0${selected.turnId ?? ""}`).digest("hex");
}

export function threadKeyFromRequest(request, body) {
  let selected;
  try { selected = identity(request, body); } catch { return null; }
  if (!selected?.turnId) return null;
  return createHash("sha256").update("codex-image-window-thread-v1\0").update(selected.threadId).digest("hex");
}

export function turnIdFromRequest(request, body) {
  let selected;
  try { selected = identity(request, body); } catch { return null; }
  return selected?.turnId ?? null;
}

function decodeImage(value) {
  if (typeof value !== "string" || value.length > Math.ceil(MAX_IMAGE_BYTES * 4 / 3) + 128) return null;
  const match = /^data:(image\/(?:png|jpe?g|webp|gif|bmp|tiff|avif));base64,([A-Za-z0-9+/]*={0,2})$/i.exec(value);
  if (!match || match[2].length % 4 === 1) return null;
  const mimeType = match[1].toLowerCase();
  const encoded = match[2];
  const bytes = Buffer.from(encoded, "base64");
  if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) return null;
  if (bytes.toString("base64").replace(/=+$/, "") !== encoded.replace(/=+$/, "")) return null;
  return { mimeType, bytes };
}

function eligibleToolOutput(item) {
  return item?.type === "custom_tool_call_output"
    || item?.type === "function_call_output"
    || (item?.type === "message" && item?.role === "tool");
}

// Inspect only the small subset used by Codex exec. Never run tool input.
// Keep literals intact for store/load keys and ignore examples in text or comments.
function execImageCount(source, readers) {
  if (!/view_image|store|eval/.test(source)) return 0;
  // Don't tokenize arbitrarily large tool input or reuse a possibly overwritten reader.
  if (source.length > 256 * 1024) { readers?.clear(); return 0; }
  const tokens = source.match(/\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|[\w$]+|[^\s]/g)
    ?.filter((token) => !token.startsWith("//") && !token.startsWith("/*")) ?? [];
  const literal = (token) => token?.length >= 2 && /^["'`]/.test(token) ? token.slice(1, -1) : null;
  const viewed = new Set();
  // Infinity means that a loop determines the number of returned images.
  let count = 0;
  let loop = false;
  let mixed = false;
  const ends = new Map();
  const open = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] === "(") open.push(i);
    if (tokens[i] === ")" && open.length) ends.set(open.pop(), i);
  }
  const viewAt = (i) => (tokens[i] === "tools" && tokens[i + 1] === "."
    && tokens[i + 2] === "view_image" && tokens[i + 3] === "(")
    || (tokens[i] === "view_image" && tokens[i - 1] !== "." && tokens[i + 1] === "(");
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (tokens[i + 1] === "=") {
      viewed.delete(token);
      if (tokens[i - 1] === ".") viewed.delete(tokens[i - 2]);
    }
    if (["for", "while", "map", "forEach"].includes(token) && tokens[i + 1] === "(") loop = true;
    if (token === "image" && tokens[i + 1] !== "(") mixed = true;
    if (["generatedImage", "emitImage", "iwu_view_image"].includes(token)) mixed = true;
    if (token === "tools" && tokens[i + 1] === "." && !viewAt(i)) mixed = true;
    if (viewAt(i)) {
      count++;
      const end = ends.get(i + (token === "tools" ? 3 : 1));
      if (end === undefined || [".", "?", "|", "&", "["].includes(tokens[end + 1])) mixed = true;
      const assign = tokens[i - 1] === "await" ? i - 2 : i - 1;
      if (tokens[assign] === "=") viewed.add(tokens[assign - 1]);
    }
    if (tokens[i + 1] !== "(") continue;
    if (token === "store" && readers) {
      const name = literal(tokens[i + 2]);
      if (name === null || tokens[i + 3] !== ",") { readers.clear(); continue; }
      readers.delete(name);
      const value = literal(tokens[i + 4]);
      if (tokens[i + 5] === ")" && value?.includes("view_image")) {
        const expected = execImageCount(value, null);
        if (expected) readers.set(name, expected);
      }
    } else if (token === "eval") {
      const known = tokens[i + 2] === "load" && tokens[i + 3] === "(" && readers?.has(literal(tokens[i + 4]))
        && tokens[i + 5] === ")" && tokens[i + 6] === ")" && tokens[i + 7] === "(";
      if (known) count += readers.get(literal(tokens[i + 4]));
      else mixed = true;
    } else if (token === "image") {
      const wrapped = tokens[i + 2] === "(";
      let arg = wrapped ? i + 3 : i + 2;
      if (tokens[arg] === "await") arg++;
      let end = viewAt(arg) ? ends.get(arg + (tokens[arg] === "tools" ? 3 : 1)) : viewed.has(tokens[arg]) ? arg : undefined;
      if (end === undefined) { mixed = true; continue; }
      if (wrapped && tokens[end + 1] === ")") end++;
      if (tokens[end + 1] === "." && tokens[end + 2] === "image_url") end += 2;
      if (ends.get(i + 1) !== end + 1) mixed = true;
    }
  }
  if (!count || mixed) return 0;
  return loop ? Infinity : count;
}

function viewImageCalls(items, start) {
  const calls = new Map();
  const readers = new Map();
  let boundary = -1;
  for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
    const item = items[itemIndex];
    if (item?.type === "message" && item.role === "user") {
      boundary = itemIndex;
      readers.clear();
    }
    if (!validId(item?.call_id) || !["function_call", "custom_tool_call"].includes(item.type)) continue;
    if (calls.has(item.call_id) || boundary < start) {
      calls.set(item.call_id, null);
      continue;
    }
    let count = item.name === "view_image" ? 1 : 0;
    if (item.type === "custom_tool_call" && (item.name === "exec" || item.name === "functions.exec")
      && typeof item.input === "string") count = execImageCount(item.input, readers);
    calls.set(item.call_id, count ? { type: item.type, count, itemIndex, boundary } : null);
  }
  return calls;
}

function toolOutputCallId(item) {
  return item?.call_id ?? item?.tool_call_id;
}

function recognizedImages(roots) {
  const found = [];
  for (const root of roots) collectImages(root, found);
  return found;
}

function viewOutputCandidates(items, start) {
  const calls = viewImageCalls(items, start);
  const candidates = [];
  const outputCounts = new Map();
  for (const item of items) {
    if (!eligibleToolOutput(item)) continue;
    const callId = toolOutputCallId(item);
    if (validId(callId)) outputCounts.set(callId, (outputCounts.get(callId) ?? 0) + 1);
  }
  let boundary = -1;
  for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
    const item = items[itemIndex];
    if (item?.type === "message" && item.role === "user") boundary = itemIndex;
    if (!eligibleToolOutput(item)) continue;
    const callId = toolOutputCallId(item);
    if (!validId(callId)) continue;
    if (outputCounts.get(callId) !== 1) continue;
    const call = calls.get(callId);
    if (!call) continue;
    if (call.boundary !== boundary || call.itemIndex >= itemIndex) continue;
    const expectedType = item.type === "function_call_output" ? "function_call"
      : item.type === "custom_tool_call_output" ? "custom_tool_call"
        : call.type;
    if (call.type !== expectedType) continue;
    const images = recognizedImages(contentRoots(item));
    // A loop or saved reader can emit many images from one view_image expression.
    if (!images.length || (call.count !== Infinity && images.length !== call.count)) continue;
    for (let imageOrdinal = 0; imageOrdinal < images.length; imageOrdinal++) {
      candidates.push({ ...images[imageOrdinal], item, itemIndex, imageOrdinal, callId });
    }
  }
  return candidates;
}

function contentRoots(item) {
  const roots = [];
  if (Array.isArray(item.output)) roots.push(item.output);
  if (Array.isArray(item.content)) roots.push(item.content);
  return roots;
}

function collectImages(value, found) {
  if (Array.isArray(value)) {
    for (const child of value) collectImages(child, found);
    return;
  }
  if (!value || typeof value !== "object") return;
  if (value.type === "input_image") {
    const decoded = decodeImage(value.image_url);
    if (decoded) found.push({ node: value, ...decoded });
    return;
  }
  for (const child of Object.values(value)) collectImages(child, found);
}

function replaceImages(value, replacements) {
  if (Array.isArray(value)) {
    return value.map((child) => replaceImages(child, replacements));
  }
  if (!value || typeof value !== "object") return value;
  const replacement = replacements.get(value);
  if (replacement) return { type: "input_text", text: replacement };
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, replaceImages(child, replacements)]));
}

function cloneInputItem(item, replacements) {
  const roots = new Set(contentRoots(item));
  return Object.fromEntries(Object.entries(item).map(([key, child]) => [key, roots.has(child) ? replaceImages(child, replacements) : child]));
}

function imageOccurrence({ item, callId, imageOrdinal, bytes }) {
  const digest = createHash("sha256").update(bytes).digest("hex");
  const sourceId = validId(callId) ? callId : item.id;
  if (!validId(sourceId)) throw new Error("missing-stable-image-source-id");
  // A unique call_id has one output; retain its zero ordinal for cache-ID compatibility.
  return JSON.stringify([item.type, sourceId, 0, imageOrdinal, digest]);
}

function disabled(body, reason) {
  return { body, sentImageIds: [], report: { enabled: false, omitted: 0, reason } };
}

export function rewriteImageWindow(body, { sessionKey, threadKey, store, keepLatest = 5, turnId } = {}) {
  if (!sessionKey || !/^[a-f0-9]{64}$/.test(sessionKey) || !store) return disabled(body, "missing-session-or-store");
  if (!validId(turnId)) return disabled(body, "missing-turn-identity");
  if (!Number.isSafeInteger(keepLatest) || keepLatest < 1 || keepLatest > 100) return disabled(body, "invalid-window-size");
  if (!body || typeof body !== "object" || Array.isArray(body) || !Array.isArray(body.input)) return disabled(body, "unsupported-request-shape");

  const currentTurnStart = body.input.reduce((lastUser, item, index) =>
    item?.type === "message" && item?.role === "user" ? index : lastUser, -1);
  if (currentTurnStart < 0) return disabled(body, "missing-current-turn-boundary");

  try {
    const acrossTurns = typeof threadKey === "string" && /^[a-f0-9]{64}$/.test(threadKey)
      && typeof store.deliveredHistory === "function";
    const eligible = viewOutputCandidates(body.input, acrossTurns ? 0 : currentTurnStart);
    if (!eligible.length) return disabled(body, "no-eligible-images");
    const candidates = eligible.map((candidate) => {
      const occurrence = imageOccurrence(candidate);
      const historyKey = acrossTurns ? createHash("sha256").update(threadKey).update("\0").update(occurrence).digest("hex") : undefined;
      return { ...candidate, occurrence, historyKey };
    });
    const prior = candidates.filter((candidate) => candidate.itemIndex < currentTurnStart);
    const receipts = prior.length ? store.deliveredHistory(new Set(prior.map((candidate) => candidate.historyKey))) : new Map();
    for (const candidate of candidates) {
      candidate.receipt = candidate.itemIndex < currentTurnStart ? receipts.get(candidate.historyKey) : undefined;
      candidate.id = candidate.receipt?.id ?? store.imageIdFor(sessionKey, candidate.occurrence);
      if (typeof candidate.id !== "string" || !/^IWU-[a-f0-9]{64}$/.test(candidate.id)) throw new Error("invalid-image-id");
      if (!candidate.receipt) store.register(sessionKey, candidate.id, candidate.mimeType, candidate.bytes, candidate.historyKey);
    }

    const delivered = candidates.map(({ id, receipt }) => Boolean(receipt) || store.isDelivered(sessionKey, id));
    const tailStart = Math.max(0, candidates.length - keepLatest);
    const retrievable = candidates.map((candidate, index) => {
      if (!delivered[index] || index >= tailStart) return false;
      try {
        const stored = candidate.receipt ? candidate.receipt.getOriginal() : store.get(sessionKey, candidate.id);
        return Boolean(stored && stored.mimeType === candidate.mimeType && Buffer.isBuffer(stored.bytes)
          && stored.bytes.equals(candidate.bytes));
      } catch {
        return false;
      }
    });
    const replacements = new Map();
    const omittedIds = [];
    let firstExposure = 0;
    const sentImageIds = [];
    for (let index = 0; index < candidates.length; index++) {
      const candidate = candidates[index];
      if (!delivered[index]) firstExposure++;
      if (delivered[index] && retrievable[index] && index < tailStart) {
        replacements.set(candidate.node, `[IWU: earlier image omitted; retrieve original with iwu_view_image using id ${candidate.id}]`);
        omittedIds.push(candidate.id);
      } else if (!candidate.receipt) {
        sentImageIds.push(candidate.id);
      }
    }

    if (!omittedIds.length) {
      return {
        body,
        sentImageIds,
        report: { enabled: true, keepLatest, candidates: candidates.length, firstExposure, omitted: 0 },
      };
    }

    const nextBody = { ...body, input: body.input.map((item, itemIndex) => {
      if (!eligibleToolOutput(item)) return item;
      const hasReplacement = candidates.some((candidate) => candidate.itemIndex === itemIndex && replacements.has(candidate.node));
      return hasReplacement ? cloneInputItem(item, replacements) : item;
    }) };
    return {
      body: nextBody,
      sentImageIds,
      report: {
        enabled: true,
        keepLatest,
        candidates: candidates.length,
        firstExposure,
        omitted: omittedIds.length,
        omittedIds,
      },
    };
  } catch {
    return disabled(body, "store-or-policy-error");
  }
}
