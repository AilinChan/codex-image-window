export const MAX_RESPONSE_EVENT_BYTES = 256 * 1024;

const EVENT_SEPARATOR = /(?:\r\n|\r|\n){2}/;
const LINE_BREAK = /\r\n|\r|\n/;

function createFrameReader(onFrame, onFailure) {
  let pending = "";

  const fail = (reason) => {
    pending = "";
    onFailure(reason);
  };

  const drain = (atEnd = false) => {
    while (pending) {
      const separator = EVENT_SEPARATOR.exec(pending);
      if (!separator) break;
      const end = separator.index + separator[0].length;
      if (!atEnd && end === pending.length && separator[0].endsWith("\r")) break;
      const frame = pending.slice(0, separator.index);
      pending = pending.slice(end);
      onFrame(frame);
    }
    if (Buffer.byteLength(pending, "utf8") > MAX_RESPONSE_EVENT_BYTES + 4) {
      fail("sse-event-too-large");
    }
  };

  return {
    write(text) {
      pending += text;
      drain();
    },
    finish() {
      drain(true);
      return pending.length === 0;
    },
  };
}

function parseFrame(frame) {
  const lines = frame.split(LINE_BREAK);
  let size = 0;
  const data = [];
  let eventName = "";

  for (const line of lines) {
    size += Buffer.byteLength(line, "utf8") + 1;
    if (line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    const raw = colon < 0 ? "" : line.slice(colon + 1);
    const value = raw.startsWith(" ") ? raw.slice(1) : raw;
    if (field === "data") data.push(value);
    else if (field === "event") eventName = value;
  }

  return { data, eventName, tooLarge: size > MAX_RESPONSE_EVENT_BYTES };
}

export function observeResponseEvidence(stream, headers, enabled, callback, onTerminalEvent) {
  if (enabled !== true) return;

  const publish = (completed, reason) => {
    try {
      callback({ completed, reason });
    } catch {}
  };
  const header = (name) => {
    const value = headers?.[name] ?? Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === name)?.[1];
    return Array.isArray(value) ? value.join(",") : typeof value === "string" ? value : "";
  };
  const encoding = header("content-encoding").trim().toLowerCase();
  if (encoding && encoding !== "identity") {
    publish(false, "unsupported-content-encoding");
    return;
  }
  if (!/^text\/event-stream(?:\s*;|$)/i.test(header("content-type"))) {
    publish(false, "unsupported-content-type");
    return;
  }

  publish(false, "awaiting-response-completed");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let completionSeen = false;
  let responseId;
  let ended = false;
  let failure;

  const fail = (reason) => {
    failure ??= reason;
    publish(false, failure);
  };

  const inspectFrame = (frame) => {
    if (failure) return;
    const parsed = parseFrame(frame);
    if (parsed.tooLarge) {
      fail("sse-event-too-large");
      return;
    }
    if (!parsed.data.length) return;
    const text = parsed.data.join("\n");
    if (text === "[DONE]") return;

    let event;
    try {
      event = JSON.parse(text);
    } catch {
      fail("invalid-sse-event");
      return;
    }
    if (!event || typeof event !== "object" || Array.isArray(event)) {
      fail("invalid-sse-event");
      return;
    }

    const type = typeof event.type === "string" ? event.type : parsed.eventName;
    const status = event.response?.status;
    if ([type, parsed.eventName].some((value) => ["error", "response.failed", "response.incomplete"].includes(value))
      || ["failed", "incomplete", "cancelled"].includes(status)) {
      fail("response-failed-or-incomplete");
      return;
    }
    if (completionSeen) {
      fail(type === "response.completed" || parsed.eventName === "response.completed"
        ? "invalid-response-completed"
        : "event-after-response-completed");
      return;
    }
    if (typeof event.response?.id === "string") {
      if (responseId !== undefined && responseId !== event.response.id) {
        fail("response-id-mismatch");
        return;
      }
      responseId = event.response.id;
    }
    if (type === "response.completed" || parsed.eventName === "response.completed") {
      if (event.type !== "response.completed" || (parsed.eventName && parsed.eventName !== "response.completed")
        || status !== "completed" || event.response?.error) {
        fail("invalid-response-completed");
        return;
      }
      completionSeen = true;
      try { onTerminalEvent?.(); } catch {}
    }
  };

  const frames = createFrameReader(inspectFrame, fail);
  const consume = (chunk) => {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    for (let offset = 0; offset < bytes.length && !failure; offset += 8192) {
      frames.write(decoder.decode(bytes.subarray(offset, offset + 8192), { stream: true }));
    }
  };

  stream.on("data", (chunk) => {
    if (failure || ended) return;
    try {
      consume(chunk);
    } catch {
      fail("invalid-sse-stream");
    }
  });
  stream.on("error", () => fail("response-stream-error"));
  stream.on("aborted", () => fail("response-stream-aborted"));
  stream.on("end", () => {
    ended = true;
    if (stream.complete === false) {
      fail("incomplete-http-message");
      return;
    }
    if (!failure) {
      try {
        frames.write(decoder.decode());
      } catch {
        fail("invalid-sse-stream");
      }
    }
    if (!failure && !frames.finish()) fail("truncated-sse-event");
    if (failure) {
      publish(false, failure);
      return;
    }
    publish(completionSeen, completionSeen ? "response-completed" : "no-response-completed");
  });
  stream.on("close", () => {
    if (!ended) fail("response-stream-closed");
  });
}
