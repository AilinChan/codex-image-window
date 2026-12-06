# Installation and recovery

The installer is a local extension installer. It assumes CAM is already installed; it does not install Codex, CAM, Node.js, or configure an account.

## Paths

CAM data-directory resolution follows CAM's conventions:

| Platform | Default CAM data directory |
|---|---|
| Windows | `%USERPROFILE%\.codex-attachment-manager` |
| macOS | `~/Library/Application Support/codex-attachment-manager` |
| Linux | `$XDG_DATA_HOME/codex-attachment-manager`, or `~/.local/share/codex-attachment-manager` |

`--data-dir` takes precedence over `CAM_DATA_DIR`, which takes precedence over the platform default. Use the same directory as the running CAM engine. By default, the persistent extension bundle is copied to `<data-dir>/extensions/codex-image-window`; `--install-dir` overrides it.

The default Codex root is `CODEX_HOME`, or `~/.codex`. Automatic discovery examines `plugins/cache/codex-attachment-manager/codex-attachment-manager/`. When multiple valid versions exist, supply `--plugin-root` explicitly; the installer does not infer the active version from a numeric sort.

## Commands

```sh
node bin/codex-image-window.mjs help
node bin/codex-image-window.mjs install --plugin-root "/path/to/plugin/version" --keep 5
node bin/codex-image-window.mjs status --plugin-root "/path/to/plugin/version"
node bin/codex-image-window.mjs disable
node bin/codex-image-window.mjs restore --backup-dir "/path/to/patch-backup"
```

For a custom data directory, pass `--data-dir` to installation, status, and disable commands. Existing installation paths and restore information are emitted as JSON. No operation changes the CAM automatic-update preference or marketplace registration.

The installer emits three different backup fields. `backupDirectory` contains the installer transaction's original configuration, registry, and bundle files; retain it for recovery. `patchBackupDirectory` identifies the code backup created by this specific operation, or is null for an unchanged patch. `restoreBackupDirectory` retains a usable previous code-backup location across repeated installs. Pass a non-null code-backup path to `restore`, not the installer transaction directory.

An install copies the four runtime-bundle files out of the checkout into the persistent location. The source checkout may subsequently be moved. Keep the persistent bundle in place: CAM's update hook imports it by the registered absolute path.

The patch also changes CAM's HTTP/2 sender in `src/core/engine/upstream.ts`. It sends 64 KiB chunks and waits for writable capacity before continuing. This file participates in the same anchor preflight, checksummed backup, rollback, and compatible-update preservation as the image-window hooks. `status.hooks.http2Backpressure` reports its on-disk marker; it does not establish which code a running engine has loaded. Existing six-file backups remain restorable and do not modify a transport file they did not originally include.

## Restart

Fully exit and reopen Codex after changing runtime code. An existing proxy process or MCP service may keep its old imports in memory. The installer does not kill processes or interrupt active chats.

After restart, `status` confirms the disk setup. For live verification, inspect a new completed request in CAM's data directory at `state/requests/<chat-id>.json` and check `rewrite.viewWindow` and `viewWindowResponse` under `lastHttp`.

## Disable and restore

`disable` writes `enabled: false` while retaining the configured window size. The proxy reads this setting on subsequent requests, disabling image omission and the window's task guidance. It preserves the persistent bundle, backup records, and HTTP/2 transport fix.

`restore --backup-dir` restores exactly the files associated with one patch backup. It checks before/after hashes and refuses to overwrite unrelated later edits. The backup itself remains. It does not reverse a CAM version upgrade, change marketplace registration, remove other installation data, or restore all preferences.

To remove both the window and the transport changes, first run `disable`, restore the relevant code backup, and restart Codex. Each backup restores its own prior state; an upgrade backup may return to an older image-window installation rather than stock CAM. Removing a registered bundle while a patched updater still imports it causes future repair failures; retain the bundle until no running or installed updater references it.

## Common failures

| Condition | Action |
|---|---|
| More than one cached CAM version | Specify the runtime actually installed using `--plugin-root`. |
| Unknown or duplicate code anchor | Stop and adapt the extension to that upstream version; do not force application. |
| Windows access denied | Close Codex and retry against the correct runtime, preserving backups. |
| Status is enabled but no omissions appear | Confirm CAM automatic selection, a visible local chat index, enough eligible images, and completed Responses events. |
| Old code remains active after repair | Fully restart Codex, including its background plugin services. |
| A direct marketplace reinstall removes the patch | Run this installer again, then restart Codex. |

If installation fails partway through, read the reported backup and rollback diagnostics before retrying. An exact patch restore is narrower than a complete application rollback.
