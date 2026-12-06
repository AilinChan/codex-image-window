import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../bin/codex-image-window.mjs", import.meta.url));
const PROJECT = dirname(dirname(CLI));
const ENGINE = 'import { autoChoice, earlierCopies } from "../../core/session.ts";\n'
  + 'export const upstream = "keep upstream behavior";\n'
  + 'export function rewriteBody() {\n'
  + '  const awaiting = chosen?.awaiting ?? new Set<string>();\n'
  + '  let items = rewritten.items;\n'
  + '  const summary: Json = {\n    images: report.images,\n  };\n'
  + '  if (!report.replaced.length && !report.copies.length && report.featureAt === undefined && !compacted) return { body: original, report: summary };\n'
  + '  return { items, summary };\n}\n';
const UPDATE = 'import { backupConfig, codexFiles, readConfig, replaceFile } from "./setup.ts";\n'
  + 'export async function apply() {\n        return installed;\n}\n';
const PROXY = 'import { recordRequest } from "./core/request-stats.ts";\n'
  + 'export function request() {\n      const beta = report?.experiment?.beta;\n'
  + '        const stream = answer.body;\n}\n';

function upstream(root, version = "0.14.0") {
  mkdirSync(join(root, "src", "adapters", "codex"), { recursive: true });
  mkdirSync(join(root, ".codex-plugin"), { recursive: true });
  writeFileSync(join(root, ".codex-plugin", "plugin.json"), JSON.stringify({ name: "codex-attachment-manager", version }));
  writeFileSync(join(root, "src", "adapters", "codex", "engine.ts"), ENGINE);
  writeFileSync(join(root, "src", "adapters", "codex", "update.ts"), UPDATE);
  writeFileSync(join(root, "src", "proxy.ts"), PROXY);
  mkdirSync(join(root, "src", "core", "engine"), { recursive: true });
  writeFileSync(join(root, "src", "core", "engine", "upstream.ts"), "export function send(stream: any, out: any, signal: AbortSignal) {\n  const cancel = () => stream.close();\n    if (out.body?.length) stream.end(out.body);\n}\n");
  return root;
}
function fixture(t) {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), "codex-image-window-cli-"));
  t.after(() => {
    const part = relative(realpathSync(tmpdir()), scratch);
    assert.ok(!isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`) && part.startsWith("codex-image-window-cli-"));
    rmSync(scratch, { recursive: true, force: true });
  });
  const codex = join(scratch, "codex");
  const data = join(scratch, "data");
  const install = join(scratch, "persistent-package");
  const cache = join(codex, "plugins", "cache", "codex-attachment-manager", "codex-attachment-manager");
  const plugin = upstream(join(cache, "0.14.0"));
  mkdirSync(data);
  writeFileSync(join(codex, "config.toml"), 'model = "test"\n[marketplaces.codex-attachment-manager]\nsource_type = "git"\nsource = "upstream"\n');
  writeFileSync(join(data, "auto-update-sentinel.json"), '{"auto":true}\n');
  const env = { ...process.env, CODEX_HOME: codex, CAM_DATA_DIR: data, CAM_AUTO_UPDATE: "0" };
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env, windowsHide: true });
  return { scratch, codex, data, install, cache, plugin, env, run };
}
function success(result) {
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}
function files(root) {
  if (!existsSync(root)) return {};
  return Object.fromEntries(readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => {
    const file = join(entry.parentPath, entry.name);
    return [relative(root, file), readFileSync(file).toString("base64")];
  }));
}
function originalBackup(backup, path) {
  const manifest = JSON.parse(readFileSync(join(backup, "manifest.json"), "utf8"));
  const record = manifest.files.find(entry => entry.path === path);
  assert.ok(record);
  return record.savedAs ? readFileSync(join(backup, record.savedAs)) : null;
}

test("help documents the actual defaults without modifying any files", t => {
  const f = fixture(t);
  const before = files(f.scratch);
  const result = f.run("help");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /--keep NUMBER/);
  assert.match(result.stdout, /restore --backup-dir PATH/);
  assert.match(result.stdout, /Restart Codex completely/);
  assert.deepEqual(files(f.scratch), before);
});

test("install registers a persistent bundle, retains exact configuration backups and leaves Codex settings untouched", t => {
  const f = fixture(t);
  const originalConfig = Buffer.from('{\r\n "enabled": false, "keepLatest": 8, "extra": "preserved"\r\n}\r\n');
  const originalRegistry = Buffer.from('{"packageRoot":"/previous/package","extra":true}\n');
  writeFileSync(join(f.data, "image-window.json"), originalConfig);
  writeFileSync(join(f.data, "image-window-package.json"), originalRegistry);
  const codexConfig = readFileSync(join(f.codex, "config.toml"));
  const result = success(f.run("install", "--plugin-root", f.plugin, "--data-dir", f.data, "--install-dir", f.install, "--keep", "7"));
  assert.equal(result.keepLatest, 7);
  assert.equal(result.restartRequired, true);
  assert.equal(result.enabled, true);
  assert.ok(result.patchBackupDirectory);
  assert.deepEqual(originalBackup(result.backupDirectory, join(f.data, "image-window.json")), originalConfig);
  assert.deepEqual(originalBackup(result.backupDirectory, join(f.data, "image-window-package.json")), originalRegistry);
  assert.deepEqual(JSON.parse(readFileSync(join(f.data, "image-window.json"), "utf8")), { enabled: true, keepLatest: 7, extra: "preserved" });
  assert.equal(JSON.parse(readFileSync(join(f.data, "image-window-package.json"), "utf8")).packageRoot, realpathSync(f.install));
  assert.deepEqual(readFileSync(join(f.codex, "config.toml")), codexConfig);
  assert.equal(readFileSync(join(f.data, "auto-update-sentinel.json"), "utf8"), '{"auto":true}\n');
  assert.match(readFileSync(join(f.plugin, "src", "adapters", "codex", "update.ts"), "utf8"), /await preserveImageWindow/);
});

test("re-running install is idempotent and status is read-only with hook and module evidence", t => {
  const f = fixture(t);
  const first = success(f.run("install", "--install-dir", f.install));
  const afterFirst = files(f.plugin);
  const again = success(f.run("install", "--install-dir", f.install));
  assert.equal(again.changed, false);
  assert.equal(again.patchBackupDirectory, null);
  assert.equal(again.restoreBackupDirectory, first.patchBackupDirectory);
  assert.deepEqual(files(f.plugin), afterFirst);
  const beforeStatus = files(f.scratch);
  const state = success(f.run("status"));
  assert.equal(state.enabled, true);
  assert.equal(state.configValid, true);
  assert.equal(state.effectiveConfigured, true);
  assert.equal(state.patchPresent, true);
  assert.equal(state.runtimeState, "not-inspected");
  assert.ok(Object.values(state.hooks).every(Boolean));
  assert.ok(Object.values(state.modules).every(value => value.identical));
  assert.deepEqual(files(f.scratch), beforeStatus);
});

test("status reports invalid configuration types without writing or claiming an effective setup", t => {
  const f = fixture(t);
  success(f.run("install", "--install-dir", f.install));
  for (const config of [{ enabled: true, keepLatest: 0 }, { enabled: true, keepLatest: "5" }, { enabled: "true", keepLatest: 5 }, { enabled: true, keepLatest: 5.5 }]) {
    writeFileSync(join(f.data, "image-window.json"), JSON.stringify(config));
    const before = files(f.scratch);
    const result = success(f.run("status"));
    assert.equal(result.patchPresent, true, "code presence is distinct from a valid configuration");
    assert.equal(result.configValid, false);
    assert.equal(result.effectiveConfigured, false);
    assert.ok(result.issues.length > 0);
    assert.deepEqual(files(f.scratch), before);
  }
});

test("default install directory is inside the selected CAM data directory", t => {
  const f = fixture(t);
  const result = success(f.run("install"));
  assert.equal(result.installDir, join(realpathSync(f.data), "extensions", "codex-image-window"));
  assert.equal(result.keepLatest, 5);
});

test("disable preserves the keep setting, registry and patch and needs no restart", t => {
  const f = fixture(t);
  success(f.run("install", "--keep=9", "--install-dir", f.install));
  const plugin = files(f.plugin);
  const registry = readFileSync(join(f.data, "image-window-package.json"));
  const result = success(f.run("disable"));
  assert.equal(result.keepLatest, 9);
  assert.equal(result.restartRequired, false);
  assert.equal(result.enabled, false);
  assert.deepEqual(files(f.plugin), plugin);
  assert.deepEqual(readFileSync(join(f.data, "image-window-package.json")), registry);
  assert.equal(success(f.run("disable")).changed, false);
});

test("disable on an absent configuration is a read-only no-op", t => {
  const f = fixture(t);
  const before = files(f.scratch);
  assert.equal(success(f.run("disable")).changed, false);
  assert.deepEqual(files(f.scratch), before);
});

test("restore returns exact upstream files and retains disabled configuration and backups", t => {
  const f = fixture(t);
  const original = files(f.plugin);
  const installed = success(f.run("install", "--install-dir", f.install));
  success(f.run("disable"));
  const config = readFileSync(join(f.data, "image-window.json"));
  const result = success(f.run("restore", "--backup-dir", installed.patchBackupDirectory));
  assert.equal(result.configurationRestored, false);
  assert.equal(result.restartRequired, true);
  assert.deepEqual(files(f.plugin), original);
  assert.deepEqual(readFileSync(join(f.data, "image-window.json")), config);
  assert.ok(existsSync(installed.patchBackupDirectory));
  assert.equal(success(f.run("status")).patchPresent, false);
});

test("restore rejects the configuration backup and later edits", t => {
  const f = fixture(t);
  const installed = success(f.run("install", "--install-dir", f.install));
  assert.notEqual(f.run("restore", "--backup-dir", installed.backupDirectory).status, 0);
  writeFileSync(join(f.plugin, "src", "proxy.ts"), PROXY + "// newer upstream\n");
  const before = files(f.plugin);
  assert.notEqual(f.run("restore", "--backup-dir", installed.patchBackupDirectory).status, 0);
  assert.deepEqual(files(f.plugin), before);
});

test("multiple cached versions are rejected, while an explicit version is accepted", t => {
  const f = fixture(t);
  upstream(join(f.cache, "0.15.0"), "0.15.0");
  const before = files(f.scratch);
  for (const command of ["install", "status"]) {
    const result = f.run(command);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Multiple plugin versions/);
  }
  assert.deepEqual(files(f.scratch), before);
  assert.equal(success(f.run("install", "--plugin-root", f.plugin, "--install-dir", f.install)).pluginVersion, "0.14.0");
});

test("invalid arguments and keep values fail without changing files", t => {
  const f = fixture(t);
  const before = files(f.scratch);
  for (const args of [["unknown"], ["install", "--keep", "0"], ["install", "--keep", "101"], ["install", "--keep", "1.5"], ["install", "--keep", "five"], ["install", "--keep", "-1"], ["install", "--keep"], ["install", "--unknown", "x"], ["install", "--keep", "5", "--keep", "6"], ["restore"], ["disable", "--install-dir", f.install]]) {
    assert.notEqual(f.run(...args).status, 0, args.join(" "));
  }
  assert.deepEqual(files(f.scratch), before);
});

test("incompatible upstream creates backups but leaves config, registry and plugin unchanged", t => {
  const f = fixture(t);
  writeFileSync(join(f.data, "image-window.json"), '{"enabled":false,"keepLatest":11}\n');
  writeFileSync(join(f.data, "image-window-package.json"), '{"packageRoot":"/old/package"}\n');
  writeFileSync(join(f.plugin, "src", "proxy.ts"), "// incompatible future proxy\n");
  const plugin = files(f.plugin);
  const config = readFileSync(join(f.data, "image-window.json"));
  const registry = readFileSync(join(f.data, "image-window-package.json"));
  const failed = f.run("install", "--install-dir", f.install);
  assert.notEqual(failed.status, 0);
  const failure = JSON.parse(failed.stderr);
  assert.ok(existsSync(failure.backupDirectory));
  assert.deepEqual(files(f.plugin), plugin);
  assert.deepEqual(readFileSync(join(f.data, "image-window.json")), config);
  assert.deepEqual(readFileSync(join(f.data, "image-window-package.json")), registry);
  writeFileSync(join(f.plugin, "src", "proxy.ts"), PROXY);
  assert.equal(success(f.run("install", "--install-dir", f.install)).enabled, true, "a failed owned package remains repairable");
});

for (const failName of ["image-window-package.json", "image-window.json"]) {
  test(`a ${failName} write failure restores the patched code and original configuration`, t => {
    const f = fixture(t);
    const config = Buffer.from('{\r\n"enabled":false,"keepLatest":12\r\n}\r\n');
    const registry = Buffer.from('{"packageRoot":"/previous/package"}\n');
    writeFileSync(join(f.data, "image-window.json"), config);
    writeFileSync(join(f.data, "image-window-package.json"), registry);
    const plugin = files(f.plugin);
    // Inject one real filesystem rename failure in the child, then let the normal rollback use real fs.
    const script = `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import { resolve } from "node:path";
      import { pathToFileURL } from "node:url";
      const rename = fs.renameSync;
      const destination = ${JSON.stringify(join(f.data, failName))};
      fs.renameSync = (from, to) => {
        if (resolve(String(to)) === resolve(destination)) {
          fs.renameSync = rename;
          syncBuiltinESMExports();
          throw Object.assign(new Error("injected configuration write failure"), { code: "EACCES" });
        }
        return rename(from, to);
      };
      syncBuiltinESMExports();
      process.argv = [process.execPath, ${JSON.stringify(CLI)}, "install", "--install-dir", ${JSON.stringify(f.install)}];
      await import(pathToFileURL(${JSON.stringify(CLI)}).href);
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env: f.env, windowsHide: true });
    assert.notEqual(result.status, 0);
    const failure = JSON.parse(result.stderr);
    assert.match(failure.error, /injected configuration write failure/);
    assert.ok(failure.rollback.includes("restored patch files"));
    assert.ok(existsSync(failure.backupDirectory));
    assert.ok(existsSync(failure.patchBackupDirectory));
    assert.deepEqual(files(f.plugin), plugin);
    assert.deepEqual(readFileSync(join(f.data, "image-window.json")), config);
    assert.deepEqual(readFileSync(join(f.data, "image-window-package.json")), registry);
    for (const name of ["image-window.ts", "image-window-update.ts", "image-window-response.ts", "image-window-patch.ts"]) assert.equal(existsSync(join(f.install, name)), false);
  });
}

test("overlapping paths and nonempty unowned package directories are rejected", t => {
  const f = fixture(t);
  for (const install of [f.plugin, join(f.plugin, "custom"), f.data, f.scratch, join(PROJECT, "bundle")]) {
    const result = f.run("install", "--install-dir", install);
    assert.notEqual(result.status, 0, install);
  }
  mkdirSync(f.install);
  writeFileSync(join(f.install, "unrelated.txt"), "untouched");
  assert.notEqual(f.run("install", "--install-dir", f.install).status, 0);
  assert.equal(readFileSync(join(f.install, "unrelated.txt"), "utf8"), "untouched");
  assert.equal(existsSync(join(f.data, "image-window.json")), false);
});

test("redirected install directories and plugin subdirectories cannot redirect writes", t => {
  const f = fixture(t);
  const outside = join(f.scratch, "outside");
  mkdirSync(outside);
  symlinkSync(outside, f.install, process.platform === "win32" ? "junction" : "dir");
  assert.notEqual(f.run("install", "--install-dir", f.install).status, 0);
  assert.deepEqual(readdirSync(outside), []);
  const originalAdapter = join(f.plugin, "src", "adapters", "codex");
  const outsideAdapter = join(f.scratch, "outside-adapter");
  mkdirSync(outsideAdapter);
  writeFileSync(join(outsideAdapter, "engine.ts"), ENGINE);
  writeFileSync(join(outsideAdapter, "update.ts"), UPDATE);
  // This is a fixture-owned exact directory, verified inside its scratch root before removal.
  assert.ok(relative(f.scratch, originalAdapter).startsWith("codex" + sep));
  rmSync(originalAdapter, { recursive: true });
  symlinkSync(outsideAdapter, originalAdapter, process.platform === "win32" ? "junction" : "dir");
  const before = files(outsideAdapter);
  assert.notEqual(f.run("install", "--install-dir", join(f.scratch, "new-package")).status, 0);
  assert.deepEqual(files(outsideAdapter), before);
});

test("hard-linked configuration is rejected before writing its other name", t => {
  const f = fixture(t);
  const outside = join(f.scratch, "other-config.json");
  writeFileSync(outside, '{"enabled":false,"keepLatest":5}\n');
  linkSync(outside, join(f.data, "image-window.json"));
  assert.notEqual(f.run("install", "--install-dir", f.install).status, 0);
  assert.equal(readFileSync(outside, "utf8"), '{"enabled":false,"keepLatest":5}\n');
});
