// Reapply a small local customization to a freshly installed Codex plugin without replacing upstream files.
// Uses only Node built-ins so the external bundle remains usable after the plugin cache is replaced.
// Repair: node image-window-patch.ts <plugin-root> <package-root>
// Undo this patch only: node image-window-patch.ts --restore <backup-directory>
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ADAPTER = "src/adapters/codex/";
const ENGINE = `${ADAPTER}engine.ts`;
const UPDATE = `${ADAPTER}update.ts`;
const PROXY = "src/proxy.ts";
const UPSTREAM = "src/core/engine/upstream.ts";
const MODULES = ["image-window.ts", "image-window-update.ts", "image-window-response.ts"] as const;
const TARGETS = [ENGINE, UPDATE, PROXY, UPSTREAM, ...MODULES.map((name) => `${ADAPTER}${name}`)];
const LEGACY_TARGETS = TARGETS.filter((name) => name !== UPSTREAM);
type Snapshot = { path: string; bytes: Buffer | null };
type Change = Snapshot & { next: Buffer };
type BackupEntry = { path: string; existed: boolean; beforeSha256: string | null; afterSha256: string | null };
type Backup = { formatVersion: 1; pluginRoot: string; packageRoot: string; files: BackupEntry[] };
export type ImageWindowPatchResult = { changed: boolean; pluginRoot: string; packageRoot: string; backupDirectory: string | null; files: string[] };

const hash = (bytes: Buffer | null): string | null => bytes === null ? null : createHash("sha256").update(bytes).digest("hex");
const equal = (left: Buffer | null, right: Buffer | null): boolean => left === null ? right === null : right !== null && left.equals(right);
function within(root: string, path: string): boolean {
  const part = relative(root, path);
  return part === "" || (!isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`));
}
function directory(path: string): string {
  const canonical = realpathSync(resolve(path));
  if (!lstatSync(canonical).isDirectory()) throw new Error(`Expected a directory: ${path}`);
  return canonical;
}
function targetPath(root: string, name: string): string {
  if (!TARGETS.includes(name)) throw new Error(`Unsupported patch target: ${name}`);
  const path = join(root, name);
  if (!within(root, realpathSync(dirname(path)))) throw new Error(`Patch target escapes the plugin directory: ${name}`);
  return path;
}
function readOptional(path: string): Buffer | null {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Expected a regular file: ${path}`);
  return readFileSync(path);
}
function required(path: string): Buffer {
  const bytes = readOptional(path);
  if (bytes === null) throw new Error(`Required file is missing: ${path}`);
  return bytes;
}
function checkPlugin(root: string): void {
  const manifest = JSON.parse(required(join(root, ".codex-plugin", "plugin.json")).toString("utf8"));
  if (manifest?.name !== "codex-attachment-manager" || typeof manifest.version !== "string") {
    throw new Error("The target is not a versioned codex-attachment-manager plugin");
  }
}
function diagnostic(packageRoot: string, value: Record<string, unknown>): void {
  const file = join(packageRoot, "image-window-patch-status.json");
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify({ at: new Date().toISOString(), ...value }, null, 2), { flag: "wx" });
    renameSync(temporary, file);
  } catch { /* The CLI/updater also receives the failure; keep its original reason. */ }
  finally { try { unlinkSync(temporary); } catch { /* renamed or never written */ } }
}

type Insertion = { label: string; anchor: string; added: string; marker: string; before?: boolean; replace?: boolean };
const ENGINE_INSERTIONS: Insertion[] = [
  { label: "engine import", anchor: 'import { autoChoice, earlierCopies } from "../../core/session.ts";\n', added: 'import { applyViewWindow, addViewWindowNote } from "./image-window.ts";\n', marker: "import { applyViewWindow" },
  { label: "selection policy", anchor: "  const awaiting = chosen?.awaiting ?? new Set<string>();\n", added: "  const viewWindow = selection.auto && !origin ? applyViewWindow({ input: json.input, index, current, pinned: selection.pinned ?? {}, leaveOut, copies, threadId, selectionDirectory: dir }) : null;\n", marker: "const viewWindow =" },
  { label: "window note", anchor: "  let items = rewritten.items;\n", added: "  items = addViewWindowNote(items, viewWindow, currentLang());\n", marker: "items = addViewWindowNote(" },
  { label: "request statistics", anchor: "  const summary: Json = {\n", added: "    ...(viewWindow ? { viewWindow } : {}),\n", marker: "...(viewWindow ?" },
  { label: "enabled window workflow", anchor: "  if (!report.replaced.length && !report.copies.length && report.featureAt === undefined && !compacted) return { body: original, report: summary };\n", added: "  if (!report.replaced.length && !report.copies.length && report.featureAt === undefined && !compacted && !viewWindow?.enabled) return { body: original, report: summary };\n", marker: "&& !viewWindow?.enabled) return", replace: true },
];
const UPDATE_INSERTIONS: Insertion[] = [
  { label: "update import", anchor: 'import { backupConfig, codexFiles, readConfig, replaceFile } from "./setup.ts";\n', added: 'import { preserveImageWindow } from "./image-window-update.ts";\n', marker: "import { preserveImageWindow" },
  { label: "update completion", anchor: "        return installed;\n", added: "        await preserveImageWindow(join(cacheRoot, installed));\n", marker: "await preserveImageWindow(", before: true },
];
const PROXY_INSERTIONS: Insertion[] = [
  { label: "response observer import", anchor: 'import { recordRequest } from "./core/request-stats.ts";\n', added: 'import { observeViewWindowResponse } from "./adapters/codex/image-window-response.ts";\n', marker: "import { observeViewWindowResponse" },
  { label: "uncompressed response preference", anchor: "      const beta = report?.experiment?.beta;\n", added: '      if (report?.viewWindow?.enabled) outgoing["accept-encoding"] = "identity";\n', marker: '      if (report?.viewWindow?.enabled) outgoing["accept-encoding"]', before: true },
  { label: "response completion evidence", anchor: "        const stream = answer.body;\n", added: '        observeViewWindowResponse(stream, headers, platform === "codex" && /\\/responses$/.test(path) ? report : null, (evidence) => { extra = { ...extra, viewWindowResponse: evidence }; });\n', marker: "        observeViewWindowResponse(" },
];
const UPSTREAM_INSERTIONS: Insertion[] = [{
  label: "bounded HTTP/2 upload",
  anchor: "    if (out.body?.length) stream.end(out.body);\n",
  marker: "// codex-image-window: send HTTP/2 bodies with backpressure.",
  replace: true,
  added: [
    "    // codex-image-window: send HTTP/2 bodies with backpressure.",
    "    // A queued large body can exhaust Node's HTTP/2 session budget when headers arrive early.",
    "    if (signal.aborted) { cancel(); return; }",
    "    if (out.body?.length) {",
    "      const body = out.body;",
    "      let offset = 0;",
    "      let stopped = false;",
    "      const stop = () => {",
    "        stopped = true;",
    '        stream.removeListener("drain", write);',
    '        stream.removeListener("error", stop);',
    '        stream.removeListener("close", stop);',
    '        signal.removeEventListener("abort", stop);',
    "      };",
    "      const write = () => {",
    "        if (stopped || signal.aborted || stream.destroyed || stream.closed || stream.writableEnded) { stop(); return; }",
    "        try {",
    "          while (offset < body.length) {",
    "            const end = Math.min(offset + 64 * 1024, body.length);",
    "            const chunk = body.subarray(offset, end);",
    "            offset = end;",
    '            if (!stream.write(chunk)) { stream.once("drain", write); return; }',
    "          }",
    "          stop();",
    "          stream.end();",
    "        } catch (error) {",
    "          stop();",
    "          stream.destroy(error instanceof Error ? error : new Error(String(error)));",
    "        }",
    "      };",
    '      stream.once("error", stop);',
    '      stream.once("close", stop);',
    '      signal.addEventListener("abort", stop, { once: true });',
    "      write();",
    "    }",
    "",
  ].join("\n"),
}];
function count(text: string, needle: string): number { return text.split(needle).length - 1; }
function patchText(bytes: Buffer, insertions: Insertion[], file: string): Buffer {
  const original = bytes.toString("utf8");
  if (!Buffer.from(original, "utf8").equals(bytes)) throw new Error(`Unsupported encoding in ${file}`);
  const crlf = original.includes("\r\n");
  if (crlf && original.replaceAll("\r\n", "").includes("\n")) throw new Error(`Mixed line endings in ${file}`);
  let text = original.replaceAll("\r\n", "\n");
  for (const insertion of insertions) {
    const { anchor, added, marker, label, before } = insertion;
    if (insertion.replace) {
      if (count(text, added) === 1 && count(text, anchor) === 0 && count(text, marker) === 1) continue;
      if (count(text, anchor) !== 1 || text.includes(marker)) throw new Error(`Incompatible ${file}: ${label} replacement must occur exactly once`);
      text = text.replace(anchor, added);
      continue;
    }
    if (count(text, anchor) !== 1) throw new Error(`Incompatible ${file}: ${label} anchor must occur exactly once`);
    const patched = before ? added + anchor : anchor + added;
    if (count(text, added) === 1 && count(text, patched) === 1 && count(text, marker) === 1) continue;
    if (text.includes(marker)) throw new Error(`Incompatible ${file}: unexpected existing ${label} hook`);
    text = text.replace(anchor, patched);
  }
  return Buffer.from(crlf ? text.replaceAll("\n", "\r\n") : text, "utf8");
}

function backup(pluginRoot: string, packageRoot: string, snapshots: Snapshot[], changes: Change[]): string {
  const directory = join(packageRoot, "image-window-backups", `${new Date().toISOString().replaceAll(":", "-")}-${randomUUID()}`);
  mkdirSync(directory, { recursive: true });
  const files = snapshots.map((snapshot): BackupEntry => {
    if (snapshot.bytes !== null) {
      const path = join(directory, "original", snapshot.path);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, snapshot.bytes, { flag: "wx" });
    }
    return { path: snapshot.path, existed: snapshot.bytes !== null, beforeSha256: hash(snapshot.bytes), afterSha256: hash(changes.find((change) => change.path === snapshot.path)?.next ?? snapshot.bytes) };
  });
  writeFileSync(join(directory, "manifest.json"), JSON.stringify({ formatVersion: 1, pluginRoot, packageRoot, files } satisfies Backup, null, 2), { flag: "wx" });
  return directory;
}

// Stage every file before changing any target, then verify the preflight snapshots still match.
function commit(pluginRoot: string, changes: Change[], committed: string[]): void {
  const staged: { target: string; temporary: string; change: Change }[] = [];
  try {
    for (const change of changes) {
      const target = targetPath(pluginRoot, change.path);
      const temporary = join(dirname(target), `.${basename(target)}.image-window-${randomUUID()}.tmp`);
      writeFileSync(temporary, change.next, { flag: "wx" });
      staged.push({ target, temporary, change });
    }
    for (const entry of staged) if (!equal(readOptional(entry.target), entry.change.bytes)) throw new Error(`Patch target changed after preflight: ${entry.change.path}`);
    for (const entry of staged) {
      renameSync(entry.temporary, entry.target);
      committed.push(entry.change.path);
    }
  } finally {
    for (const entry of staged) { try { unlinkSync(entry.temporary); } catch { /* already committed */ } }
  }
}

export function applyImageWindowPatch(pluginRoot: string, packageRoot: string): ImageWindowPatchResult {
  let target: string | undefined;
  let bundle: string | undefined;
  let snapshots: Snapshot[] = [];
  let changes: Change[] = [];
  let backupDirectory: string | null = null;
  const committed: string[] = [];
  try {
    target = directory(pluginRoot);
    const selectedBundle = directory(packageRoot);
    if (within(target, selectedBundle)) throw new Error("The image-window package must live outside the replaceable plugin directory");
    bundle = selectedBundle;
    checkPlugin(target);
    snapshots = TARGETS.map((path) => ({ path, bytes: readOptional(targetPath(target!, path)) }));
    const byPath = new Map(snapshots.map((entry) => [entry.path, entry]));
    const engine = byPath.get(ENGINE)!;
    const updater = byPath.get(UPDATE)!;
    const proxy = byPath.get(PROXY)!;
    const upstream = byPath.get(UPSTREAM)!;
    if (engine.bytes === null || updater.bytes === null || proxy.bytes === null || upstream.bytes === null) throw new Error("The plugin is missing the Codex engine, updater, proxy or upstream transport");
    // Preflight all source files and all anchors before writing target modules or code.
    required(join(bundle, "image-window-patch.ts"));
    const replacements = [
      ...MODULES.map((name) => ({ ...byPath.get(`${ADAPTER}${name}`)!, next: required(join(bundle!, name)) })),
      { ...engine, next: patchText(engine.bytes, ENGINE_INSERTIONS, ENGINE) },
      { ...updater, next: patchText(updater.bytes, UPDATE_INSERTIONS, UPDATE) },
      { ...proxy, next: patchText(proxy.bytes, PROXY_INSERTIONS, PROXY) },
      { ...upstream, next: patchText(upstream.bytes, UPSTREAM_INSERTIONS, UPSTREAM) },
    ];
    changes = replacements.filter((entry) => !equal(entry.bytes, entry.next));
    if (changes.length) {
      backupDirectory = backup(target, bundle, snapshots, changes);
      commit(target, changes, committed);
    }
    const result = { changed: changes.length > 0, pluginRoot: target, packageRoot: bundle, backupDirectory, files: changes.map((entry) => entry.path) };
    diagnostic(bundle, { status: result.changed ? "applied" : "unchanged", ...result });
    return result;
  } catch (error) {
    let rollback: string | null = null;
    if (target && bundle && snapshots.length && !backupDirectory) {
      try { backupDirectory = backup(target, bundle, snapshots, changes); } catch (backupError) { rollback = `backup failed: ${String(backupError)}`; }
    }
    if (committed.length && backupDirectory) {
      try { restoreImageWindowBackup(backupDirectory); rollback = "patch changes restored"; }
      catch (restoreError) { rollback = `patch restore failed: ${String(restoreError)}`; }
    }
    const reason = error instanceof Error ? error.message : String(error);
    if (bundle) diagnostic(bundle, { status: "failed", pluginRoot: target ?? pluginRoot, reason, backupDirectory, committed, rollback });
    throw Object.assign(new Error(`Image-window patch failed: ${reason}${backupDirectory ? `; backup: ${backupDirectory}` : ""}${rollback ? `; ${rollback}` : ""}`, { cause: error }), { backupDirectory });
  }
}

// Restore only the customization files, and refuse to overwrite changes made after this patch.
// This does not roll back the plugin marketplace, its version, or any Codex configuration.
export function restoreImageWindowBackup(backupDirectory: string): { restored: string[]; pluginRoot: string } {
  const stored = directory(backupDirectory);
  const manifest = JSON.parse(required(join(stored, "manifest.json")).toString("utf8")) as Backup;
  if (manifest.formatVersion !== 1 || !isAbsolute(manifest.pluginRoot) || !isAbsolute(manifest.packageRoot) || !Array.isArray(manifest.files)
    || ![TARGETS, LEGACY_TARGETS].some((targets) => manifest.files.length === targets.length && new Set(manifest.files.map((entry) => entry.path)).size === targets.length && manifest.files.every((entry) => targets.includes(entry.path)))
    || manifest.files.some((entry) => !TARGETS.includes(entry.path))) throw new Error("Invalid image-window backup manifest");
  const target = directory(manifest.pluginRoot);
  checkPlugin(target);
  const desired = manifest.files.map((entry) => {
    const original = entry.existed ? required(join(stored, "original", entry.path)) : null;
    if (hash(original) !== entry.beforeSha256) throw new Error(`Backup checksum mismatch: ${entry.path}`);
    const current = readOptional(targetPath(target, entry.path));
    const digest = hash(current);
    if (digest !== entry.beforeSha256 && digest !== entry.afterSha256) throw new Error(`Refusing to overwrite a file changed after the patch: ${entry.path}`);
    return { path: entry.path, bytes: current, original };
  });
  const replacements = desired.filter((entry) => entry.original !== null && !equal(entry.bytes, entry.original)).map((entry) => ({ path: entry.path, bytes: entry.bytes, next: entry.original! }));
  const restored: string[] = [];
  commit(target, replacements, restored);
  for (const entry of desired) if (entry.original === null && entry.bytes !== null) {
    const path = targetPath(target, entry.path);
    if (!equal(readOptional(path), entry.bytes)) throw new Error(`Restore target changed after preflight: ${entry.path}`);
    unlinkSync(path);
    restored.push(entry.path);
  }
  diagnostic(manifest.packageRoot, { status: "restored", pluginRoot: target, backupDirectory: stored, restored });
  return { restored, pluginRoot: target };
}

function isMain(): boolean {
  try { return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
}
if (isMain()) {
  try {
    const args = process.argv.slice(2);
    if (args[0] === "--restore" && args.length === 2) console.log(JSON.stringify(restoreImageWindowBackup(args[1]), null, 2));
    else if (args.length === 2 && args[0] !== "--restore") console.log(JSON.stringify(applyImageWindowPatch(args[0], args[1]), null, 2));
    else throw new Error("Usage: node image-window-patch.ts <plugin-root> <package-root> | --restore <backup-directory>");
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
