// Reapply the user's optional image-window customization after a Codex plugin update.
// The package registry and bundle live outside Codex's replaceable plugin cache.
// A failure here reports an incomplete customization; it does not undo the upstream installation.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { dataDir } from "../../core/paths.ts";

function diagnostic(root: string, value: Record<string, unknown>): void {
  try {
    const directory = join(root, "state");
    mkdirSync(directory, { recursive: true });
    const file = join(directory, "image-window-update.json");
    const temporary = `${file}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify({ at: new Date().toISOString(), ...value }, null, 2));
    renameSync(temporary, file);
  } catch { /* The updater also records the thrown failure in its own status. */ }
}

export async function preserveImageWindow(pluginRoot: string, root = dataDir()): Promise<void> {
  const registry = join(root, "image-window-package.json");
  if (!existsSync(registry)) return;
  let packageRoot: string | undefined;
  try {
    const entry = JSON.parse(readFileSync(registry, "utf8"));
    if (!entry || typeof entry.packageRoot !== "string" || !isAbsolute(entry.packageRoot)) {
      throw new Error("image-window-package.json must name an absolute packageRoot");
    }
    const selectedPackage: string = entry.packageRoot;
    packageRoot = selectedPackage;
    const patcher = join(selectedPackage, "image-window-patch.ts");
    // An updated bundle must not reuse a module cached by a long-running plugin service.
    const revision = createHash("sha256").update(readFileSync(patcher)).digest("hex");
    const module = await import(`${pathToFileURL(patcher).href}?revision=${revision}`);
    if (typeof module.applyImageWindowPatch !== "function") throw new Error("image-window package has no applyImageWindowPatch export");
    const result = await module.applyImageWindowPatch(pluginRoot, selectedPackage);
    diagnostic(root, { status: "applied", pluginRoot, packageRoot, changed: result?.changed === true, backupDirectory: result?.backupDirectory ?? null });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    diagnostic(root, { status: "failed", pluginRoot, packageRoot, reason });
    throw new Error(`The plugin was installed, but its image-window customization could not be reapplied: ${reason}`, { cause: error });
  }
}
