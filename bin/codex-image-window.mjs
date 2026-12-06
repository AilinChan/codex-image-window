#!/usr/bin/env node
import { disable, install, restore, status } from "../lib/installer.mjs";

export const HELP = `codex-image-window — local image-window extension for Context Attachment Manager

Requires Node.js 24 or newer and an already installed Context Attachment Manager.

Usage:
  codex-image-window install [--plugin-root PATH] [--data-dir DIR]
                            [--install-dir DIR] [--keep NUMBER]
  codex-image-window status [--plugin-root PATH] [--data-dir DIR]
  codex-image-window disable [--data-dir DIR]
  codex-image-window restore --backup-dir PATH
  codex-image-window help

Options:
  --plugin-root PATH   Installed plugin version root (contains .codex-plugin/).
                       Omit only when CODEX_HOME has exactly one cached CAM version.
  --data-dir DIR       CAM data directory. Defaults to CAM_DATA_DIR, then the
                       platform's normal codex-attachment-manager data directory.
  --install-dir DIR    Persistent bundle directory; default:
                       <data-dir>/extensions/codex-image-window
  --keep NUMBER       Latest eligible images to keep; 1..100, default 5.
  --backup-dir PATH   Code backup returned as patchBackupDirectory or
                       restoreBackupDirectory by install. Not backupDirectory.
  -h, --help          Show this help.

install backs up configuration and registry, installs the persistent bundle,
patches the selected plugin and enables the window. Re-running it is supported.
Restart Codex completely after install or restore; this command never restarts it.
status is read-only and reports files and hooks, not live process state.
disable turns off the image window on the next request and preserves its keep
setting. The HTTP/2 transport fix remains until the relevant code is restored.
restore restores code only. Disable first if the window should stay off.
Backups are retained and their paths are printed. No chats, marketplace settings
or automatic-update switches are changed. No dependencies are downloaded.

Successful operations print JSON; errors go to stderr and return a nonzero code.
`;

const allowed = {
  install: new Set(["plugin-root", "data-dir", "install-dir", "keep"]),
  status: new Set(["plugin-root", "data-dir"]),
  disable: new Set(["data-dir"]),
  restore: new Set(["backup-dir"]),
};
const names = { "plugin-root": "pluginRoot", "data-dir": "dataDir", "install-dir": "installDir", keep: "keep", "backup-dir": "backupDir" };
function parse(args) {
  if (!args.length || args[0] === "help" || args[0] === "--help" || args[0] === "-h") {
    if (args.length > 1) throw new Error("help takes no arguments");
    return { command: "help", options: {} };
  }
  const [command, ...rest] = args;
  if (!allowed[command]) throw new Error(`Unknown command: ${command}. Run codex-image-window help.`);
  if (rest.length === 1 && ["--help", "-h"].includes(rest[0])) return { command: "help", options: {} };
  const options = {};
  for (let at = 0; at < rest.length; at++) {
    const match = /^--([a-z-]+)(?:=(.*))?$/.exec(rest[at]);
    if (!match || !allowed[command].has(match[1])) throw new Error(`Unknown option for ${command}: ${rest[at]}`);
    const name = names[match[1]];
    if (Object.hasOwn(options, name)) throw new Error(`Duplicate option: --${match[1]}`);
    const value = match[2] ?? rest[++at];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for --${match[1]}`);
    options[name] = value;
  }
  if (command === "restore" && !options.backupDir) throw new Error("restore requires --backup-dir");
  return { command, options };
}

try {
  if (Number(process.versions.node.split(".")[0]) < 24) throw new Error("Node.js 24 or newer is required");
  const { command, options } = parse(process.argv.slice(2));
  if (command === "help") process.stdout.write(HELP);
  else {
    const result = await ({ install, status, disable, restore })[command](options);
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  }
} catch (error) {
  process.stderr.write(JSON.stringify({ error: error.message, ...(error.backupDirectory ? { backupDirectory: error.backupDirectory } : {}), ...(error.patchBackupDirectory ? { patchBackupDirectory: error.patchBackupDirectory } : {}), ...(error.rollback ? { rollback: error.rollback } : {}) }, null, 2) + "\n");
  process.exitCode = 1;
}
