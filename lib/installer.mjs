// Local installer only. Never changes Codex marketplaces, starts processes, or opens chat records.
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const BUNDLE_FILES = Object.freeze(["image-window.ts", "image-window-response.ts", "image-window-update.ts", "image-window-patch.ts"]);
const SOURCE_ROOT = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
const SOURCE_BUNDLE = join(SOURCE_ROOT, "bundle");
const CONFIG = "image-window.json";
const REGISTRY = "image-window-package.json";
const MARKER = "codex-image-window-install.json";
const TOOL = "codex-image-window";
const PATCH_FILES = ["src/adapters/codex/engine.ts", "src/adapters/codex/update.ts", "src/proxy.ts", "src/core/engine/upstream.ts", ...BUNDLE_FILES.filter(name => name !== "image-window-patch.ts").map(name => `src/adapters/codex/${name}`)];
const digest = bytes => bytes === null ? null : createHash("sha256").update(bytes).digest("hex");
const same = (a, b) => a === null ? b === null : b !== null && a.equals(b);
const json = value => Buffer.from(JSON.stringify(value, null, 2) + "\n");
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);

export function validateKeep(value = 5) {
  if (typeof value === "string" && !/^[1-9]\d{0,2}$/.test(value)) throw new Error("--keep must be an integer from 1 to 100");
  const keep = Number(value);
  if (!Number.isSafeInteger(keep) || keep < 1 || keep > 100) throw new Error("--keep must be an integer from 1 to 100");
  return keep;
}

export function defaultDataDirectory(env = process.env, platform = process.platform, home = homedir()) {
  if (env.CAM_DATA_DIR?.trim()) return resolve(env.CAM_DATA_DIR);
  if (platform === "win32") return join(home, ".codex-attachment-manager");
  if (platform === "darwin") return join(home, "Library", "Application Support", "codex-attachment-manager");
  return join(env.XDG_DATA_HOME || join(home, ".local", "share"), "codex-attachment-manager");
}

function within(root, candidate) {
  const part = relative(root, candidate);
  return part === "" || (!isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`));
}
function overlap(a, b) { return within(a, b) || within(b, a); }
function stat(path) { return lstatSync(path, { throwIfNoEntry: false }); }

// Resolve existing ancestor aliases once (including a deliberate plugin-cache junction).
// All later operations use the fixed real path and reject redirects inside that selected root.
function directoryPath(value, mustExist = false) {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) throw new Error("A directory path is required");
  const path = resolve(value);
  let ancestor = path;
  const suffix = [];
  while (!stat(ancestor)) {
    const parent = dirname(ancestor);
    if (parent === ancestor) throw new Error(`Cannot resolve directory: ${path}`);
    suffix.unshift(basename(ancestor));
    ancestor = parent;
  }
  const entry = stat(ancestor);
  if (entry.isSymbolicLink() && ancestor === path) throw new Error(`Refusing a redirected directory: ${path}`);
  const real = realpathSync(ancestor);
  if (!stat(real).isDirectory()) throw new Error(`Expected a directory: ${ancestor}`);
  if (mustExist && suffix.length) throw new Error(`Directory does not exist: ${path}`);
  return join(real, ...suffix);
}

// Every controlled descendant is checked, not only its final filename.
function childPath(root, name) {
  const path = resolve(root, name);
  if (!within(root, path) || path === root) throw new Error(`Path escapes its directory: ${name}`);
  const rootStat = stat(root);
  if (rootStat && (!rootStat.isDirectory() || rootStat.isSymbolicLink() || realpathSync(root) !== root)) throw new Error(`Directory was redirected: ${root}`);
  const parts = relative(root, path).split(sep);
  let current = root;
  for (let index = 0; index < parts.length; index++) {
    current = join(current, parts[index]);
    const entry = stat(current);
    if (!entry) continue;
    if (entry.isSymbolicLink()) throw new Error(`Refusing a symbolic link inside a managed directory: ${current}`);
    if (index < parts.length - 1 && !entry.isDirectory()) throw new Error(`Expected a directory: ${current}`);
  }
  return path;
}

function optionalFile(root, name) {
  const file = childPath(root, name);
  const entry = stat(file);
  if (!entry) return null;
  if (!entry.isFile() || entry.nlink !== 1) throw new Error(`Expected an unlinked regular file: ${file}`);
  if (entry.size > 16 * 1024 * 1024) throw new Error(`Managed file is unexpectedly large: ${file}`);
  return readFileSync(file);
}
function requiredFile(root, name) {
  const bytes = optionalFile(root, name);
  if (bytes === null) throw new Error(`Required file is missing: ${join(root, name)}`);
  return bytes;
}
function jsonObject(bytes, label) {
  if (bytes === null) return {};
  let value;
  try { value = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, "")); } catch { throw new Error(`Invalid JSON in ${label}`); }
  if (!object(value)) throw new Error(`Expected a JSON object in ${label}`);
  return value;
}

function ensureDirectory(root, name) {
  const path = name ? childPath(root, name) : root;
  mkdirSync(path, { recursive: true });
  if (realpathSync(path) !== path || stat(path).isSymbolicLink()) throw new Error(`Directory was redirected: ${path}`);
  if (name) childPath(root, name);
  return path;
}
function writeAtomic(root, name, bytes) {
  const target = childPath(root, name);
  optionalFile(root, name); // reject symlinks, hard links and non-file targets
  const parent = dirname(target);
  if (parent !== root) ensureDirectory(root, relative(root, parent));
  const temporary = join(parent, `.${basename(name)}.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, bytes, { flag: "wx", mode: 0o600 });
    childPath(root, name);
    renameSync(temporary, target);
  } finally { try { unlinkSync(temporary); } catch { /* renamed or never created */ } }
}
function restoreFile(snapshot, expected) {
  const current = optionalFile(snapshot.root, snapshot.name);
  if (same(current, snapshot.bytes)) return;
  if (!same(current, expected)) throw new Error(`Refusing to overwrite a concurrent change: ${join(snapshot.root, snapshot.name)}`);
  if (snapshot.bytes === null) unlinkSync(childPath(snapshot.root, snapshot.name));
  else writeAtomic(snapshot.root, snapshot.name, snapshot.bytes);
}

function pluginInfo(root) {
  if (overlap(root, SOURCE_ROOT)) throw new Error("The plugin target must not overlap this project's source directory");
  const manifest = jsonObject(requiredFile(root, ".codex-plugin/plugin.json"), "plugin manifest");
  if (manifest.name !== "codex-attachment-manager" || typeof manifest.version !== "string") throw new Error("--plugin-root must be an installed codex-attachment-manager plugin root");
  for (const file of PATCH_FILES) optionalFile(root, file);
  for (const file of PATCH_FILES.slice(0, 4)) requiredFile(root, file);
  return { root, version: manifest.version };
}

export function findPluginRoot(explicit, { env = process.env, allowMissing = false } = {}) {
  if (explicit) return pluginInfo(directoryPath(explicit, true));
  const home = directoryPath(env.CODEX_HOME || join(homedir(), ".codex"));
  const cache = join(home, "plugins", "cache", "codex-attachment-manager", "codex-attachment-manager");
  if (!stat(cache)) {
    if (allowMissing) return null;
    throw new Error("No installed Context Attachment Manager was found; pass --plugin-root explicitly");
  }
  const root = directoryPath(cache, true);
  const directories = readdirSync(root, { withFileTypes: true }).filter(entry => /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(entry.name));
  if (directories.length > 1) throw new Error("Multiple plugin versions are cached; pass --plugin-root explicitly instead of guessing");
  if (!directories.length) {
    if (allowMissing) return null;
    throw new Error("No versioned plugin directory was found; pass --plugin-root explicitly");
  }
  if (!directories[0].isDirectory() || directories[0].isSymbolicLink()) throw new Error("The cached plugin version is not a regular directory");
  return pluginInfo(directoryPath(join(root, directories[0].name), true));
}

function dataDirectory(option) {
  const root = directoryPath(option || defaultDataDirectory());
  if (overlap(root, SOURCE_ROOT)) throw new Error("The data directory must not overlap this project's source directory");
  return root;
}
function validateInstallationRoots(pluginRoot, dataRoot, installRoot) {
  if (overlap(pluginRoot, dataRoot) || overlap(pluginRoot, installRoot) || overlap(SOURCE_ROOT, installRoot)) throw new Error("Plugin, data and package paths have a dangerous overlap");
  if (within(installRoot, dataRoot)) throw new Error("--install-dir must not be the data directory or its ancestor");
  if (within(dataRoot, installRoot)) childPath(dataRoot, relative(dataRoot, installRoot));
  for (const name of [...BUNDLE_FILES, MARKER]) optionalFile(installRoot, name);
  for (const name of ["image-window-backups", "image-window-patch-status.json"]) childPath(installRoot, name);
}

function ownedPackage(installRoot) {
  const marker = optionalFile(installRoot, MARKER);
  if (marker !== null) {
    const value = jsonObject(marker, MARKER);
    if (value.tool !== TOOL || value.formatVersion !== 1) throw new Error("The package directory belongs to another installer");
    return value;
  }
  if (stat(installRoot) && readdirSync(installRoot).length) throw new Error("--install-dir is not empty and has no codex-image-window ownership marker");
  return {};
}

function backupFiles(dataRoot, operation, snapshots) {
  const name = `installer-backups/${new Date().toISOString().replaceAll(":", "-")}-${randomUUID()}`;
  const root = ensureDirectory(dataRoot, name);
  const manifest = {
    formatVersion: 1, tool: TOOL, operation, at: new Date().toISOString(),
    files: snapshots.map((snapshot, index) => {
      const savedAs = snapshot.bytes === null ? null : `original-${index}.bin`;
      if (savedAs) writeAtomic(root, savedAs, snapshot.bytes);
      return { path: join(snapshot.root, snapshot.name), existed: snapshot.bytes !== null, sha256: digest(snapshot.bytes), savedAs };
    }),
  };
  writeAtomic(root, "manifest.json", json(manifest));
  return root;
}
async function patchModule(root = SOURCE_BUNDLE) {
  const bytes = requiredFile(root, "image-window-patch.ts");
  return import(`${pathToFileURL(join(root, "image-window-patch.ts")).href}?sha256=${digest(bytes)}`);
}

export async function install(options = {}) {
  const keepLatest = validateKeep(options.keep ?? 5);
  const plugin = findPluginRoot(options.pluginRoot);
  const dataRoot = dataDirectory(options.dataDir);
  const requestedInstall = options.installDir || join(dataRoot, "extensions", TOOL);
  // Inspect the lexical descendant before canonicalizing, so a symlink under dataRoot cannot hide itself.
  if (within(dataRoot, resolve(requestedInstall))) childPath(dataRoot, relative(dataRoot, resolve(requestedInstall)));
  const installRoot = directoryPath(requestedInstall);
  validateInstallationRoots(plugin.root, dataRoot, installRoot);
  const previousMarker = ownedPackage(installRoot);
  const source = BUNDLE_FILES.map(name => ({ name, bytes: requiredFile(SOURCE_BUNDLE, name) }));
  const config = { root: dataRoot, name: CONFIG, bytes: optionalFile(dataRoot, CONFIG) };
  const registry = { root: dataRoot, name: REGISTRY, bytes: optionalFile(dataRoot, REGISTRY) };
  const configValue = jsonObject(config.bytes, CONFIG);
  const registryValue = jsonObject(registry.bytes, REGISTRY);
  const packages = [...BUNDLE_FILES, MARKER].map(name => ({ root: installRoot, name, bytes: optionalFile(installRoot, name) }));
  const snapshots = [config, registry, ...packages];
  ensureDirectory(dataRoot);
  ensureDirectory(installRoot);
  const backupDirectory = backupFiles(dataRoot, "install", snapshots);
  const written = [];
  let patch;
  let patchResult;
  let attemptedPatch = false;
  const put = (snapshot, bytes) => {
    if (!same(optionalFile(snapshot.root, snapshot.name), snapshot.bytes)) throw new Error(`File changed after preflight: ${join(snapshot.root, snapshot.name)}`);
    if (same(snapshot.bytes, bytes)) return;
    writeAtomic(snapshot.root, snapshot.name, bytes);
    written.push({ snapshot, bytes });
  };
  try {
    for (const entry of source) put(packages.find(snapshot => snapshot.name === entry.name), entry.bytes);
    // Import only the just-copied, hash-matching package, never code from a pre-existing registry.
    patch = await patchModule(installRoot);
    attemptedPatch = true;
    patchResult = patch.applyImageWindowPatch(plugin.root, installRoot);
    writeAtomic(backupDirectory, "patch.json", json({ pluginRoot: plugin.root, backupDirectory: patchResult.backupDirectory, changed: patchResult.changed }));
    put(registry, json({ ...registryValue, packageRoot: installRoot }));
    put(config, json({ ...configValue, enabled: true, keepLatest }));
    const restoreBackupDirectory = patchResult.backupDirectory || previousMarker.restoreBackupDirectory || null;
    put(packages.find(snapshot => snapshot.name === MARKER), json({ formatVersion: 1, tool: TOOL, status: "installed", pluginRoot: plugin.root, pluginVersion: plugin.version, dataDir: dataRoot, restoreBackupDirectory }));
    return { command: "install", pluginRoot: plugin.root, pluginVersion: plugin.version, dataDir: dataRoot, installDir: installRoot, enabled: true, keepLatest, changed: patchResult.changed || written.length > 0, backupDirectory, patchBackupDirectory: patchResult.backupDirectory, restoreBackupDirectory, restartRequired: true };
  } catch (error) {
    const rollback = [];
    // Undo config first, then patch changes, then the persistent package files. Backups remain.
    for (const entry of [...written].reverse().filter(entry => entry.snapshot.root === dataRoot)) {
      try { restoreFile(entry.snapshot, entry.bytes); rollback.push(`restored ${entry.snapshot.name}`); }
      catch (failure) { rollback.push(`FAILED ${entry.snapshot.name}: ${failure.message}`); }
    }
    if (patchResult?.backupDirectory) {
      try { patch.restoreImageWindowBackup(patchResult.backupDirectory); rollback.push("restored patch files"); }
      catch (failure) { rollback.push(`FAILED patch restore: ${failure.message}`); }
    } else if (attemptedPatch && error.backupDirectory) rollback.push(`patcher failure backup: ${error.backupDirectory}`);
    for (const entry of [...written].reverse().filter(entry => entry.snapshot.root === installRoot)) {
      try { restoreFile(entry.snapshot, entry.bytes); rollback.push(`restored ${entry.snapshot.name}`); }
      catch (failure) { rollback.push(`FAILED ${entry.snapshot.name}: ${failure.message}`); }
    }
    // Claim only a newly created package directory, so a failed install can be repaired in place.
    if (!packages.find(snapshot => snapshot.name === MARKER).bytes) {
      try { writeAtomic(installRoot, MARKER, json({ formatVersion: 1, tool: TOOL, status: "failed", pluginRoot: plugin.root, dataDir: dataRoot, backupDirectory })); }
      catch (failure) { rollback.push(`FAILED ownership marker: ${failure.message}`); }
    }
    try { writeAtomic(backupDirectory, "failure.json", json({ reason: error.message, rollback, patchBackupDirectory: patchResult?.backupDirectory ?? error.backupDirectory ?? null })); } catch { /* primary error carries the backup path */ }
    throw Object.assign(new Error(`Install failed: ${error.message}; original files are backed up in ${backupDirectory}`, { cause: error }), { backupDirectory, patchBackupDirectory: patchResult?.backupDirectory ?? error.backupDirectory ?? null, rollback });
  }
}

const HOOKS = {
  http2Backpressure: ["src/core/engine/upstream.ts", "// codex-image-window: send HTTP/2 bodies with backpressure."],
  enginePolicy: ["src/adapters/codex/engine.ts", "const viewWindow = selection.auto && !origin ? applyViewWindow("],
  workflowNote: ["src/adapters/codex/engine.ts", "items = addViewWindowNote(items, viewWindow, currentLang());"],
  workflowOnFirstRequest: ["src/adapters/codex/engine.ts", "&& !viewWindow?.enabled) return"],
  updatePreservation: ["src/adapters/codex/update.ts", "await preserveImageWindow(join(cacheRoot, installed));"],
  responseEvidence: ["src/proxy.ts", "observeViewWindowResponse(stream, headers,"],
  identityEncoding: ["src/proxy.ts", 'if (report?.viewWindow?.enabled) outgoing["accept-encoding"] = "identity";'],
};

export function status(options = {}) {
  const dataRoot = dataDirectory(options.dataDir);
  const plugin = findPluginRoot(options.pluginRoot, { allowMissing: true });
  if (plugin && overlap(plugin.root, dataRoot)) throw new Error("Plugin and data directories must not overlap");
  const configBytes = optionalFile(dataRoot, CONFIG);
  const registryBytes = optionalFile(dataRoot, REGISTRY);
  const issues = [];
  let config = {}, registry = {};
  try { config = jsonObject(configBytes, CONFIG); } catch (error) { issues.push(error.message); }
  try { registry = jsonObject(registryBytes, REGISTRY); } catch (error) { issues.push(error.message); }
  const configValid = configBytes !== null && typeof config.enabled === "boolean" && Number.isSafeInteger(config.keepLatest) && config.keepLatest >= 1 && config.keepLatest <= 100;
  if (configBytes !== null) {
    if (typeof config.enabled !== "boolean") issues.push("image-window.json enabled must be a boolean");
    if (!Number.isSafeInteger(config.keepLatest) || config.keepLatest < 1 || config.keepLatest > 100) issues.push("image-window.json keepLatest must be an integer from 1 to 100");
  }
  let packageRoot = null;
  if (registryBytes && (typeof registry.packageRoot !== "string" || !isAbsolute(registry.packageRoot))) issues.push("Registry has no absolute packageRoot");
  else if (registry.packageRoot) {
    try {
      packageRoot = directoryPath(registry.packageRoot, true);
      if (overlap(packageRoot, SOURCE_ROOT) || (plugin && overlap(packageRoot, plugin.root))) throw new Error("Registry package path has a dangerous overlap");
    } catch (error) { issues.push(error.message); packageRoot = null; }
  }
  const hooks = {};
  for (const [name, [file, text]] of Object.entries(HOOKS)) hooks[name] = !!plugin && requiredFile(plugin.root, file).toString("utf8").includes(text);
  const modules = {};
  for (const name of BUNDLE_FILES.filter(name => name !== "image-window-patch.ts")) {
    const runtime = plugin ? optionalFile(plugin.root, `src/adapters/codex/${name}`) : null;
    const bundle = packageRoot ? optionalFile(packageRoot, name) : null;
    modules[name] = { runtimePresent: runtime !== null, packagePresent: bundle !== null, identical: runtime !== null && bundle !== null && runtime.equals(bundle) };
  }
  const patcherPresent = !!packageRoot && optionalFile(packageRoot, "image-window-patch.ts") !== null;
  const patchPresent = Object.values(hooks).every(Boolean) && Object.values(modules).every(entry => entry.identical) && patcherPresent;
  return { command: "status", dataDir: dataRoot, pluginRoot: plugin?.root ?? null, pluginVersion: plugin?.version ?? null, configured: configBytes !== null, enabled: config.enabled === true, keepLatest: config.keepLatest ?? null, configValid, effectiveConfigured: configValid && config.enabled === true && patchPresent, packageRoot, patchPresent, hooks, modules, patcherPresent, issues, runtimeState: "not-inspected" };
}

export function disable(options = {}) {
  const dataRoot = dataDirectory(options.dataDir);
  const snapshot = { root: dataRoot, name: CONFIG, bytes: optionalFile(dataRoot, CONFIG) };
  if (snapshot.bytes === null) return { command: "disable", dataDir: dataRoot, enabled: false, changed: false, backupDirectory: null, restartRequired: false };
  const value = jsonObject(snapshot.bytes, CONFIG);
  if (value.keepLatest !== undefined) validateKeep(value.keepLatest);
  if (value.enabled === false) return { command: "disable", dataDir: dataRoot, enabled: false, keepLatest: value.keepLatest ?? null, changed: false, backupDirectory: null, restartRequired: false };
  const backupDirectory = backupFiles(dataRoot, "disable", [snapshot]);
  const next = json({ ...value, enabled: false });
  try {
    if (!same(optionalFile(dataRoot, CONFIG), snapshot.bytes)) throw new Error("Configuration changed after preflight");
    writeAtomic(dataRoot, CONFIG, next);
  } catch (error) {
    try { restoreFile(snapshot, next); } catch { /* retain the backup for an explicit recovery */ }
    throw Object.assign(new Error(`Disable failed: ${error.message}; backup: ${backupDirectory}`, { cause: error }), { backupDirectory });
  }
  return { command: "disable", dataDir: dataRoot, enabled: false, keepLatest: value.keepLatest ?? null, changed: true, backupDirectory, restartRequired: false };
}

export async function restore(options = {}) {
  if (!options.backupDir) throw new Error("restore requires --backup-dir from a previous patch operation");
  const stored = directoryPath(options.backupDir, true);
  if (overlap(stored, SOURCE_ROOT)) throw new Error("A restore backup must not overlap this project's source directory");
  const manifest = jsonObject(requiredFile(stored, "manifest.json"), "patch backup manifest");
  if (manifest.formatVersion !== 1 || !isAbsolute(manifest.pluginRoot ?? "") || !isAbsolute(manifest.packageRoot ?? "") || !Array.isArray(manifest.files)) throw new Error("Not a patch backup; use patchBackupDirectory/restoreBackupDirectory, not installer backupDirectory");
  const plugin = pluginInfo(directoryPath(manifest.pluginRoot, true));
  const packageRoot = directoryPath(manifest.packageRoot, true);
  if (overlap(plugin.root, packageRoot) || overlap(packageRoot, SOURCE_ROOT) || !within(join(packageRoot, "image-window-backups"), stored)) throw new Error("Patch backup paths are inconsistent or overlapping");
  childPath(packageRoot, relative(packageRoot, stored));
  for (const entry of manifest.files) {
    if (!object(entry) || !PATCH_FILES.includes(entry.path)) throw new Error("Invalid path in patch backup manifest");
    if (entry.existed) requiredFile(stored, `original/${entry.path}`);
  }
  const patch = await patchModule();
  const result = patch.restoreImageWindowBackup(stored);
  return { command: "restore", ...result, backupDirectory: stored, configurationRestored: false, restartRequired: true, note: "Only patch code was restored. Configuration, registry and backups were retained; disable the window first if it should stay off." };
}
