// Offline upgrade/repair checks. All mutations stay inside generated temporary plugin and package directories.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import test, { after, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { applyImageWindowPatch, restoreImageWindowBackup } from "../bundle/image-window-patch.ts";

const patcher = fileURLToPath(new URL("../bundle/image-window-patch.ts", import.meta.url));
const updater = fileURLToPath(new URL("../bundle/image-window-update.ts", import.meta.url));
// The updater's only upstream import is the default data-directory provider. All tests below
// pass an explicit scratch root. Full integration exercises the real upstream paths module.
const loaderRoot = mkdtempSync(join(tmpdir(), "codex-image-window-updater-module-"));
const loaderAdapter = join(loaderRoot, "src", "adapters", "codex");
mkdirSync(loaderAdapter, { recursive: true });
mkdirSync(join(loaderRoot, "src", "core"), { recursive: true });
writeFileSync(join(loaderRoot, "src", "core", "paths.ts"), 'export function dataDir() { throw new Error("Standalone tests must pass a scratch data directory"); }\n');
writeFileSync(join(loaderAdapter, "image-window-update.ts"), readFileSync(updater));
after(() => {
  const rel = relative(tmpdir(), loaderRoot);
  assert.ok(!isAbsolute(rel) && rel.startsWith("codex-image-window-updater-module-") && !rel.startsWith(`..${sep}`));
  rmSync(loaderRoot, { recursive: true, force: true });
});
const { preserveImageWindow } = await import(pathToFileURL(join(loaderAdapter, "image-window-update.ts")).href);

const responseObserver = fileURLToPath(new URL("../bundle/image-window-response.ts", import.meta.url));
const ENGINE = 'import { autoChoice, earlierCopies } from "../../core/session.ts";\n'
  + 'export const upstreamAddition = "new-version-behavior";\n'
  + 'export function rewriteBody() {\n'
  + '  const awaiting = chosen?.awaiting ?? new Set<string>();\n'
  + '  let items = rewritten.items;\n'
  + '  const summary: Json = {\n'
  + '    images: report.images,\n'
  + '  };\n'
  + '  if (!report.replaced.length && !report.copies.length && report.featureAt === undefined && !compacted) return { body: original, report: summary };\n'
  + '  return { items, summary, awaiting };\n'
  + '}\n';
const UPDATE = 'import { backupConfig, codexFiles, readConfig, replaceFile } from "./setup.ts";\n'
  + 'export async function upgraded() {\n'
  + '        const installed = "0.15.0";\n'
  + '        return installed;\n'
  + '}\n';
const POLICY = 'export function applyViewWindow() { return null; }\nexport function addViewWindowNote(items) { return items; }\n';
const PROXY = 'import { recordRequest } from "./core/request-stats.ts";\n'
  + 'export function receive(answer) {\n'
  + '      const beta = report?.experiment?.beta;\n'
  + '        const stream = answer.body;\n'
  + '        stream.on("end", () => finish());\n'
  + '}\n';

const UPSTREAM = "export function send(stream: any, out: any, signal: AbortSignal) {\n  const cancel = () => stream.close();\n    if (out.body?.length) stream.end(out.body);\n}\n";

function fixture(t: TestContext, eol = "\n") {
  const scratch = mkdtempSync(join(tmpdir(), "cam-image-window-update-"));
  t.after(() => {
    const rel = relative(tmpdir(), scratch);
    assert.ok(!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`) && rel.startsWith("cam-image-window-update-"));
    rmSync(scratch, { recursive: true, force: true });
  });
  const plugin = join(scratch, "cache", "0.15.0");
  const bundle = join(scratch, "customization");
  const data = join(scratch, "data");
  const adapter = join(plugin, "src", "adapters", "codex");
  mkdirSync(adapter, { recursive: true });
  mkdirSync(join(plugin, "src", "core", "engine"), { recursive: true });
  mkdirSync(join(plugin, ".codex-plugin"), { recursive: true });
  mkdirSync(bundle);
  mkdirSync(data);
  writeFileSync(join(plugin, ".codex-plugin", "plugin.json"), JSON.stringify({ name: "codex-attachment-manager", version: "0.15.0" }));
  const engineText = ENGINE.replaceAll("\n", eol);
  const updateText = UPDATE.replaceAll("\n", eol);
  writeFileSync(join(adapter, "engine.ts"), engineText);
  writeFileSync(join(adapter, "update.ts"), updateText);
  writeFileSync(join(plugin, "src", "proxy.ts"), PROXY.replaceAll("\n", eol));
  writeFileSync(join(plugin, "src", "core", "engine", "upstream.ts"), UPSTREAM.replaceAll("\n", eol));
  writeFileSync(join(bundle, "image-window.ts"), POLICY);
  writeFileSync(join(bundle, "image-window-update.ts"), readFileSync(updater));
  writeFileSync(join(bundle, "image-window-patch.ts"), readFileSync(patcher));
  writeFileSync(join(bundle, "image-window-response.ts"), readFileSync(responseObserver));
  return { scratch, plugin, bundle, data, adapter, engineText, updateText };
}
function snapshot(root: string): Record<string, string> {
  const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  return Object.fromEntries(files.map((entry) => {
    const file = join(entry.parentPath, entry.name);
    return [relative(root, file), readFileSync(file).toString("base64")];
  }));
}

test("a new upstream version receives the policy and updater hooks without losing its own changes", (t) => {
  const f = fixture(t, "\r\n");
  const result = applyImageWindowPatch(f.plugin, f.bundle);
  assert.equal(result.changed, true);
  assert.equal(result.files.length, 7);
  assert.ok(result.backupDirectory);
  const engine = readFileSync(join(f.adapter, "engine.ts"), "utf8");
  const update = readFileSync(join(f.adapter, "update.ts"), "utf8");
  const transport = readFileSync(join(f.plugin, "src", "core", "engine", "upstream.ts"), "utf8");
  assert.ok(transport.includes("// codex-image-window: send HTTP/2 bodies with backpressure."));
  assert.ok(!transport.replaceAll("\r\n", "").includes("\n"), "transport CRLF is preserved");
  assert.ok(engine.includes('export const upstreamAddition = "new-version-behavior";'));
  assert.ok(engine.includes("const viewWindow = selection.auto && !origin ? applyViewWindow("));
  assert.ok(engine.includes("  items = addViewWindowNote(items, viewWindow, currentLang());\r\n"));
  assert.ok(engine.includes("  const summary: Json = {\r\n    ...(viewWindow ? { viewWindow } : {}),"));
  assert.ok(engine.includes("&& !compacted && !viewWindow?.enabled) return { body: original, report: summary };"));
  assert.ok(update.includes("        await preserveImageWindow(join(cacheRoot, installed));\r\n        return installed;"));
  assert.ok(!engine.replaceAll("\r\n", "").includes("\n"), "existing CRLF is preserved");
  assert.deepEqual(readFileSync(join(f.adapter, "image-window.ts")), readFileSync(join(f.bundle, "image-window.ts")));
  assert.deepEqual(readFileSync(join(f.adapter, "image-window-update.ts")), readFileSync(updater));
  assert.deepEqual(readFileSync(join(f.adapter, "image-window-response.ts")), readFileSync(responseObserver));
  assert.match(readFileSync(join(f.plugin, "src", "proxy.ts"), "utf8"), /observeViewWindowResponse\(stream, headers/);
  assert.ok(readFileSync(join(f.plugin, "src", "proxy.ts"), "utf8").includes('      if (report?.viewWindow?.enabled) outgoing["accept-encoding"] = "identity";\r\n      const beta = report?.experiment?.beta;'));
  assert.deepEqual(readFileSync(join(result.backupDirectory!, "original", "src", "adapters", "codex", "engine.ts")), Buffer.from(f.engineText));
  for (const file of ["engine.ts", "update.ts"]) {
    const javascript = stripTypeScriptTypes(readFileSync(join(f.adapter, file), "utf8"));
    const checked = spawnSync(process.execPath, ["--input-type=module", "--check"], { input: javascript, encoding: "utf8", windowsHide: true });
    assert.equal(checked.status, 0, checked.stderr);
  }
});

test("repair is idempotent, and a newer policy bundle updates only its own module", (t) => {
  const f = fixture(t);
  applyImageWindowPatch(f.plugin, f.bundle);
  const before = snapshot(f.plugin);
  const again = applyImageWindowPatch(f.plugin, f.bundle);
  assert.equal(again.changed, false);
  assert.equal(again.backupDirectory, null);
  assert.deepEqual(snapshot(f.plugin), before);
  writeFileSync(join(f.bundle, "image-window.ts"), POLICY + "// policy revision 2\n");
  const revised = applyImageWindowPatch(f.plugin, f.bundle);
  assert.deepEqual(revised.files, ["src/adapters/codex/image-window.ts"]);
  assert.equal(readFileSync(join(f.adapter, "engine.ts"), "base64"), before[join("src", "adapters", "codex", "engine.ts")]);
});

for (const broken of ["engine", "updater", "proxy", "upstream", "response-header", "workflow", "ambiguous", "partial"]) {
  test(`incompatible ${broken} leaves every plugin file unchanged and records diagnostics`, (t) => {
    const f = fixture(t);
    if (broken === "upstream") writeFileSync(join(f.plugin, "src", "core", "engine", "upstream.ts"), UPSTREAM.replace("stream.end(out.body)", "stream.end(changedBody)"));
    if (broken === "engine") writeFileSync(join(f.adapter, "engine.ts"), ENGINE.replace("const awaiting", "const waiting"));
    if (broken === "updater") writeFileSync(join(f.adapter, "update.ts"), UPDATE.replace("return installed;", "return installedVersion;"));
    if (broken === "proxy") writeFileSync(join(f.plugin, "src", "proxy.ts"), PROXY.replace("const stream = answer.body;", "const stream = answer.response;"));
    if (broken === "response-header") writeFileSync(join(f.plugin, "src", "proxy.ts"), PROXY.replace("const beta = report?.experiment?.beta;", "const experimentBeta = report?.experiment?.beta;"));
    if (broken === "workflow") writeFileSync(join(f.adapter, "engine.ts"), ENGINE.replace("&& !compacted) return", "&& !compacted && someNewGuard) return"));
    if (broken === "ambiguous") writeFileSync(join(f.adapter, "engine.ts"), ENGINE + "  let items = rewritten.items;\n");
    if (broken === "partial") writeFileSync(join(f.adapter, "engine.ts"), ENGINE + "const viewWindow = somethingElse();\n");
    const before = snapshot(f.plugin);
    assert.throws(() => applyImageWindowPatch(f.plugin, f.bundle), /Incompatible/);
    assert.deepEqual(snapshot(f.plugin), before);
    const status = JSON.parse(readFileSync(join(f.bundle, "image-window-patch-status.json"), "utf8"));
    assert.equal(status.status, "failed");
    assert.ok(existsSync(join(status.backupDirectory, "manifest.json")));
  });
}

test("missing bundle modules fail preflight before changing any plugin file", (t) => {
  const f = fixture(t);
  rmSync(join(f.bundle, "image-window-update.ts"));
  const before = snapshot(f.plugin);
  assert.throws(() => applyImageWindowPatch(f.plugin, f.bundle), /Required file is missing/);
  assert.deepEqual(snapshot(f.plugin), before);
});

test("restoring a backup returns exact bytes and removes only modules introduced by the patch", (t) => {
  const f = fixture(t);
  writeFileSync(join(f.adapter, "image-window.ts"), "// previous customization\n");
  const before = snapshot(f.plugin);
  const result = applyImageWindowPatch(f.plugin, f.bundle);
  const restored = restoreImageWindowBackup(result.backupDirectory!);
  assert.equal(restored.restored.length, 7);
  assert.deepEqual(snapshot(f.plugin), before);
  assert.ok(existsSync(join(result.backupDirectory!, "manifest.json")), "restore retains the backup");
});

test("restore refuses to clobber later upstream edits and changes no other file", (t) => {
  const f = fixture(t);
  const result = applyImageWindowPatch(f.plugin, f.bundle);
  writeFileSync(join(f.adapter, "update.ts"), readFileSync(join(f.adapter, "update.ts"), "utf8") + "// later user edit\n");
  const before = snapshot(f.plugin);
  assert.throws(() => restoreImageWindowBackup(result.backupDirectory!), /changed after the patch/);
  assert.deepEqual(snapshot(f.plugin), before);
});

test("restore still accepts a six-file backup created before the transport fix", (t) => {
  const f = fixture(t);
  const result = applyImageWindowPatch(f.plugin, f.bundle);
  const manifestPath = join(result.backupDirectory!, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.files = manifest.files.filter((entry: { path: string }) => entry.path !== "src/core/engine/upstream.ts");
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const upstream = join(f.plugin, "src", "core", "engine", "upstream.ts");
  const before = readFileSync(upstream);
  const restored = restoreImageWindowBackup(result.backupDirectory!);
  assert.equal(restored.restored.length, 6);
  assert.deepEqual(readFileSync(upstream), before, "legacy backups do not claim to own the transport file");
  assert.equal(readFileSync(join(f.adapter, "engine.ts"), "utf8"), f.engineText);
});

test("the updater leaves a plugin without the optional registry alone", async (t) => {
  const f = fixture(t);
  const before = snapshot(f.plugin);
  await preserveImageWindow(f.plugin, f.data);
  assert.deepEqual(snapshot(f.plugin), before);
  assert.deepEqual(readdirSync(f.data), []);
});

test("the updater loads the external patcher and records a successful repair", async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.data, "image-window-package.json"), JSON.stringify({ packageRoot: f.bundle }));
  await preserveImageWindow(f.plugin, f.data);
  const status = JSON.parse(readFileSync(join(f.data, "state", "image-window-update.json"), "utf8"));
  assert.equal(status.status, "applied");
  assert.equal(status.changed, true);
  assert.ok(readFileSync(join(f.adapter, "update.ts"), "utf8").includes("await preserveImageWindow("));
  await preserveImageWindow(f.plugin, f.data);
  assert.equal(JSON.parse(readFileSync(join(f.data, "state", "image-window-update.json"), "utf8")).changed, false);
});

test("an incompatible upgrade reports customization failure without claiming to undo the installation", async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.data, "image-window-package.json"), JSON.stringify({ packageRoot: f.bundle }));
  writeFileSync(join(f.adapter, "engine.ts"), ENGINE.replace("const awaiting", "const waiting"));
  const before = snapshot(f.plugin);
  await assert.rejects(preserveImageWindow(f.plugin, f.data), /plugin was installed, but its image-window customization/);
  assert.deepEqual(snapshot(f.plugin), before);
  const status = JSON.parse(readFileSync(join(f.data, "state", "image-window-update.json"), "utf8"));
  assert.equal(status.status, "failed");
  assert.match(status.reason, /Incompatible/);
});

test("an invalid package registry reports failure without changing the plugin", async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.data, "image-window-package.json"), JSON.stringify({ packageRoot: "../relative-package" }));
  const before = snapshot(f.plugin);
  await assert.rejects(preserveImageWindow(f.plugin, f.data), /absolute packageRoot/);
  assert.deepEqual(snapshot(f.plugin), before);
  assert.equal(JSON.parse(readFileSync(join(f.data, "state", "image-window-update.json"), "utf8")).status, "failed");
});

test("the standalone repair and restore CLI work without importing the installed plugin", (t) => {
  const f = fixture(t);
  const before = snapshot(f.plugin);
  const installed = spawnSync(process.execPath, [join(f.bundle, "image-window-patch.ts"), f.plugin, f.bundle], { encoding: "utf8", windowsHide: true });
  assert.equal(installed.status, 0, installed.stderr);
  const result = JSON.parse(installed.stdout);
  const restored = spawnSync(process.execPath, [join(f.bundle, "image-window-patch.ts"), "--restore", result.backupDirectory], { encoding: "utf8", windowsHide: true });
  assert.equal(restored.status, 0, restored.stderr);
  assert.deepEqual(snapshot(f.plugin), before);
});
