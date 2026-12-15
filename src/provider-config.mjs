import { createHash, randomUUID } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const MAX_ROUTES = 64;
const MAX_CONFIG_BYTES = 2 * 1024 * 1024;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);

function hostname(url) {
  return url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
}

function readBytes(path) {
  const bytes = readFileSync(path);
  if (bytes.length > MAX_CONFIG_BYTES) throw new Error("Provider configuration exceeds the size limit");
  if (!isUtf8(bytes)) throw new Error("Provider configuration must use valid UTF-8");
  return bytes;
}

function stringAt(text, offset) {
  const quote = text[offset];
  if ((quote !== '"' && quote !== "'") || text.slice(offset, offset + 3) === quote.repeat(3)) return null;
  for (let index = offset + 1; index < text.length; index++) {
    if (quote === '"' && text[index] === "\\") { index++; continue; }
    if (text[index] !== quote) continue;
    const literal = text.slice(offset, index + 1);
    try {
      return { value: quote === "'" ? literal.slice(1, -1) : JSON.parse(literal), end: index + 1 };
    } catch { return null; }
  }
  return null;
}

function sectionPath(text) {
  const parts = [];
  let offset = 0;
  while (offset < text.length) {
    while (/\s/.test(text[offset] ?? "") && offset < text.length) offset++;
    const quoted = stringAt(text, offset);
    if (quoted) {
      parts.push(quoted.value);
      offset = quoted.end;
    } else {
      const bare = /^[A-Za-z0-9_-]+/.exec(text.slice(offset));
      if (!bare) return null;
      parts.push(bare[0]);
      offset += bare[0].length;
    }
    while (/\s/.test(text[offset] ?? "") && offset < text.length) offset++;
    if (offset === text.length) return parts;
    if (text[offset++] !== ".") return null;
    if (offset === text.length) return null;
  }
  return null;
}

// Track TOML containers and multiline strings so that apparent assignments in
// strings, inline tables, and arrays can never become provider settings.
function advanceLexicalState(text, state) {
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (state.quote) {
      if (state.quote[0] === '"' && character === "\\") { index++; continue; }
      if (text.startsWith(state.quote, index)) {
        index += state.quote.length - 1;
        state.quote = null;
      }
      continue;
    }
    if (character === "#") break;
    if (character === '"' || character === "'") {
      state.quote = text.startsWith(character.repeat(3), index) ? character.repeat(3) : character;
      index += state.quote.length - 1;
    } else if (character === "[" || character === "{") {
      state.depth++;
    } else if (character === "]" || character === "}") {
      state.depth--;
    }
  }
}

function findSettings(text) {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const tables = new Map();
  let section = [];
  let table = null;
  const state = { quote: null, depth: 0 };
  const getTable = () => {
    if (!section) return null;
    const key = JSON.stringify(section);
    if (!tables.has(key)) tables.set(key, { key, section, fields: new Map(), ambiguous: false });
    return tables.get(key);
  };
  table = getTable();
  for (let index = 0; index < lines.length; index++) {
    const bomLength = index === 0 && lines[index].startsWith("\uFEFF") ? 1 : 0;
    const textLine = lines[index].slice(bomLength).replace(/\r?\n$/, "");
    if (state.quote || state.depth !== 0) {
      advanceLexicalState(textLine, state);
      continue;
    }
    const header = /^\s*\[([^\[\]]+)\]\s*(?:#.*)?$/.exec(textLine);
    if (header) {
      section = sectionPath(header[1]);
      table = getTable();
      continue;
    }
    if (/^\s*\[/.test(textLine)) {
      section = null;
      table = null;
      advanceLexicalState(textLine, state);
      continue;
    }
    const assignment = /^\s*(openai_base_url|base_url|wire_api)\s*=\s*/.exec(textLine);
    if (assignment && table) {
      const parsed = stringAt(textLine, assignment[0].length);
      if (parsed && /^\s*(?:#.*)?$/.test(textLine.slice(parsed.end))) {
        if (table.fields.has(assignment[1])) table.ambiguous = true;
        table.fields.set(assignment[1], { ...parsed, end: parsed.end + bomLength, line: index, start: assignment[0].length + bomLength });
      }
    }
    advanceLexicalState(textLine, state);
  }
  const settings = [];
  for (const entry of tables.values()) {
    if (entry.ambiguous) continue;
    const { section: path, fields } = entry;
    const root = path.length === 0;
    const provider = (path.length === 2 && path[0] === "model_providers")
      || (path.length === 4 && path[0] === "profiles" && path[2] === "model_providers");
    if (!root && !provider) continue;
    const field = fields.get(root ? "openai_base_url" : "base_url");
    const wireApi = fields.get("wire_api")?.value;
    if (field && (root || wireApi === undefined || wireApi === "responses")) {
      settings.push({ ...field, key: entry.key, root });
    }
  }
  return { lines, settings };
}

function upstreamUrl(value) {
  let url;
  try { url = new URL(value); } catch { return null; }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
  return url;
}

function isRootResponsesApiUrl(url) {
  return url.pathname === "/v1" || url.pathname.endsWith("/v1/")
    || (LOOPBACK.has(hostname(url)) && /^\/backend-api\/codex\/?$/.test(url.pathname));
}

function readRoutes(path) {
  if (!existsSync(path)) return { bytes: null, routes: [] };
  const bytes = readBytes(path);
  let parsed;
  try { parsed = JSON.parse(bytes.toString("utf8")); } catch { throw new Error("Provider routes file is not valid JSON"); }
  if (parsed?.version !== 1 || !Array.isArray(parsed.routes) || parsed.routes.length > MAX_ROUTES) {
    throw new Error("Provider routes file must contain version 1 and at most 64 routes");
  }
  const ids = new Set();
  const paths = new Set();
  for (const route of parsed.routes) {
    if (!route || typeof route.id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(route.id)
      || typeof route.localBasePath !== "string" || !/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+$/.test(route.localBasePath)
      || !upstreamUrl(route.upstreamBaseUrl) || ids.has(route.id) || paths.has(route.localBasePath)) {
      throw new Error("Provider routes file contains an invalid or duplicate route");
    }
    ids.add(route.id);
    paths.add(route.localBasePath);
  }
  return { bytes, routes: parsed.routes.map(({ id, localBasePath, upstreamBaseUrl }) => ({ id, localBasePath, upstreamBaseUrl })) };
}

function unchanged(path, expected) {
  try { return expected === null ? !existsSync(path) : readBytes(path).equals(expected); }
  catch { return false; }
}

function atomicWrite(path, content, expected) {
  const temporary = join(dirname(path), `.${randomUUID()}.iwu-tmp`);
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(temporary, content, { flag: "wx", mode: 0o600 });
    if (!unchanged(path, expected)) throw new Error("Configuration changed concurrently; retrying without overwriting it");
    renameSync(temporary, path);
  } finally {
    try { unlinkSync(temporary); } catch {}
  }
}

/** Follow Codex provider edits while preserving every unrelated TOML byte. */
export function createProviderConfigFollower(options = {}) {
  const configPath = resolve(options.configPath ?? join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "config.toml"));
  const routesPath = resolve(options.routesPath ?? join(dirname(configPath), "image-window", "routes.json"));
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 17893;
  if (!LOOPBACK.has(host.replace(/^\[|\]$/g, "").toLowerCase()) || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new TypeError("Provider follower requires a loopback host and a valid TCP port");
  }
  const intervalMs = options.intervalMs ?? 1000;
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 10) throw new TypeError("Provider polling interval must be a positive integer");
  if (typeof options.onRoutes !== "function") throw new TypeError("Provider follower requires a synchronous onRoutes callback");
  const address = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  let timer = null;
  let backupPath = null;
  let installedSignature = null;
  const sync = () => {
    const before = readBytes(configPath);
    const parsed = findSettings(before.toString("utf8"));
    const persisted = readRoutes(routesPath);
    const routes = [...persisted.routes];
    let changed = 0;
    let skipped = 0;
    for (const setting of parsed.settings) {
      const target = upstreamUrl(setting.value);
      if (!target) { skipped++; continue; }
      const targetPort = Number(target.port || (target.protocol === "https:" ? 443 : 80));
      if (LOOPBACK.has(hostname(target)) && targetPort === port) {
        // An unknown route may belong to another configuration. Never infer its
        // upstream, and never add a route back into this proxy.
        const existing = routes.find((route) => target.protocol === "http:" && target.pathname === route.localBasePath);
        const owned = existing && existing.id === createHash("sha256")
          .update(`${configPath}\0${setting.key}\0${existing.upstreamBaseUrl}`).digest("hex").slice(0, 32);
        if (setting.root && owned && !isRootResponsesApiUrl(new URL(existing.upstreamBaseUrl))) {
          parsed.lines[setting.line] = parsed.lines[setting.line].slice(0, setting.start)
            + JSON.stringify(existing.upstreamBaseUrl) + parsed.lines[setting.line].slice(setting.end);
          changed++;
          continue;
        }
        if (!owned) skipped++;
        continue;
      }
      if (setting.root && !isRootResponsesApiUrl(target)) { skipped++; continue; }
      const upstreamBaseUrl = target.href.replace(/\/$/, "");
      const id = createHash("sha256").update(`${configPath}\0${setting.key}\0${upstreamBaseUrl}`).digest("hex").slice(0, 32);
      const localBasePath = `/__iwu/providers/${id}`;
      const existing = routes.find((route) => route.id === id || route.localBasePath === localBasePath);
      if (existing && (existing.id !== id || existing.localBasePath !== localBasePath || existing.upstreamBaseUrl !== upstreamBaseUrl)) {
        throw new Error("Provider route identity conflicts with an existing route");
      }
      if (!existing) routes.push({ id, localBasePath, upstreamBaseUrl });
      const replacement = JSON.stringify(`http://${address}:${port}${localBasePath}`);
      parsed.lines[setting.line] = parsed.lines[setting.line].slice(0, setting.start)
        + replacement + parsed.lines[setting.line].slice(setting.end);
      changed++;
    }
    if (routes.length > MAX_ROUTES) throw new Error("Provider route limit reached; configuration was not changed");
    for (const route of routes) {
      const upstream = upstreamUrl(route.upstreamBaseUrl);
      if (LOOPBACK.has(hostname(upstream)) && Number(upstream.port || (upstream.protocol === "https:" ? 443 : 80)) === port) {
        throw new Error("A provider route cannot point back to the IWU proxy");
      }
    }
    if (!unchanged(configPath, before)) throw new Error("Configuration changed concurrently; retrying without overwriting it");
    const routeText = `${JSON.stringify({ version: 1, routes }, null, 2)}\n`;
    if (routes.length && (!persisted.bytes || persisted.bytes.toString("utf8") !== routeText)) {
      atomicWrite(routesPath, routeText, persisted.bytes);
    }
    const signature = JSON.stringify(routes);
    if (routes.length && installedSignature !== signature) {
      const result = options.onRoutes(routes);
      if (result && typeof result.then === "function") throw new TypeError("onRoutes must install provider routes synchronously");
      installedSignature = signature;
    }
    if (changed) {
      if (!unchanged(configPath, before)) throw new Error("Configuration changed concurrently; retrying without overwriting it");
      if (!backupPath) {
        backupPath = `${configPath}.iwu-backup-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
        writeFileSync(backupPath, before, { flag: "wx", mode: 0o600 });
      }
      atomicWrite(configPath, parsed.lines.join(""), before);
    }
    return { changed, skipped, routes, backupPath };
  };
  const start = () => {
    if (timer) return;
    timer = setInterval(() => {
      try { sync(); } catch (error) { options.onError?.(error); }
    }, intervalMs);
    timer.unref();
  };
  return { sync, start, close() { clearInterval(timer); timer = null; }, get backupPath() { return backupPath; } };
}
