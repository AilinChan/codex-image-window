# Codex Image Window

[简体中文](README.zh-CN.md)

Reduce repeated image transmission and request-body size in everyday Codex conversations and tasks. This optional extension adds a rolling image window within the current turn to [Context Attachment Manager](https://github.com/chipfighter/context-attachment-manager) (CAM).

After a request containing images has completed successfully, older images become numbered placeholders in subsequent requests. The default window keeps the latest **5** eligible images. Original files and conversation history remain untouched; `cam_view_image` can retrieve an omitted image when needed.

The implementation is tested against **CAM 0.14.0**, commit `de620b2f3a751ea0259aff064884e9305790ec94`. It is an extension of CAM, maintained separately from CAM and OpenAI.

## Motivation

In everyday conversations and tasks, images accumulate and are repeatedly included in subsequent requests, increasing request-body size. In actual use, continuously reading images caused Codex to remain stuck in the "thinking" state until the conversation was reopened. This experience directly motivated the plugin.

Built on CAM, this plugin uses a rolling image window within the current turn to reduce redundant image data while retaining access to originals on demand. It reduces the request and context burden to support ongoing tasks and conversations.

## Real-world results

These observations were verified on **2026-12-05 at 19:00 (Asia/Shanghai)** during a real task on Windows with CAM 0.14.0 and a window size of 5. All three samples returned HTTP 200 with confirmed `response.completed` and no transport error.

| Request sample | Images (before → after) | Request body bytes (before → after) | Body reduction |
| --- | ---: | ---: | ---: |
| Initial main task | 20 → 5 | 12,062,338 → 3,220,845 | **73.30%** |
| Later main task | 56 → 5 | 26,749,933 → 3,950,258 | **85.23%** |
| Subagent | 49 → 5 | 21,058,951 → 1,541,888 | **92.68%** |

In the initial sample, all 15 omitted images were attributable to this extension's same-turn window. The later two reductions reflect **CAM and this extension working together**; the extension additionally omitted 5 and 8 current-turn images, respectively.

These successful requests demonstrate that the window is active in real use; user feedback indicates a noticeable improvement in the persistent "thinking" issue. The figures are selected successful request samples, not averages across all requests, and do not imply equivalent reductions in latency, tokens, or cost. See the [measurement method](docs/VALIDATION.md#real-world-observations) and [aggregate measurements](docs/REAL-WORLD-MEASUREMENTS.json).

## What it does

- Limits repeated eligible images **within one turn**, including eligible copies retrieved for review.
- Protects images until a complete, successful Responses stream is confirmed. HTTP 200 alone is insufficient.
- Preserves pinned references, unindexed images, and images that have not yet been delivered successfully.
- Sends HTTP/2 request bodies in 64 KiB chunks with backpressure, avoiding a large queued upload exhausting the session budget when response headers arrive early.
- Supplies Chinese/English guidance for tasks involving multiple images: read at most the configured window size per batch, record image identifiers, key findings, and results, then continue within the user's authorization and checkpoints.
- Reapplies its small hooks when CAM's own updater installs a compatible release.
- Makes checksummed backups before changing runtime files and supports exact restoration.

This reduces **repeated image data in the request body**. The limit is intentionally soft: first-exposure or protected images can temporarily exceed it. The proxy enforces omission; the model follows the batching guidance. This project does not start an independent background task or guarantee model compliance.

## Requirements

- Node.js **24 or newer**. No npm dependencies or API key is required by this extension.
- An installed and enabled CAM plugin in Codex, with automatic selection enabled for the target chat.
- A writable CAM runtime directory and a persistent directory for this extension's bundle.
- Restart Codex after installation or repair so the proxy and MCP updater load the changed code.

Version 0.1.1 passed 53 standalone tests and 477 integration tests locally on Windows. Its [verified CI run](https://github.com/ChanceMelin/codex-image-window/actions/runs/47514389116) passed all six combinations of Windows, Linux, and macOS with Node.js 24 and 26. The subsequent HTTP/2 fix has separate local regression coverage; see [validation](docs/VALIDATION.md) for the tested versions and scope.

## Install

Download or clone this repository, open a terminal in its root, then run:

```sh
node bin/codex-image-window.mjs install
```

The supported distribution is a source checkout or extracted source ZIP. This private package is not published as an npm global-install package.

Automatic discovery works only when the default CAM cache contains exactly one valid version. If several versions are present, identify the installed runtime explicitly:

```sh
node bin/codex-image-window.mjs install --plugin-root "/absolute/path/to/codex-attachment-manager/0.14.0" --keep 5
```

The plugin root is the directory containing `.codex-plugin/plugin.json` and `src/`. The default cache layout is `<CODEX_HOME>/plugins/cache/codex-attachment-manager/codex-attachment-manager/<version>`, where `CODEX_HOME` defaults to `~/.codex`. A junction or custom installation may put the actual runtime elsewhere.

The installer copies the four bundle files into a persistent location, applies the patch, and writes CAM's `image-window.json` and `image-window-package.json`. It does not change marketplace registration or the automatic-update switch. The command prints the actual paths and backup information as JSON.

Use `--data-dir` if the running CAM engine uses a custom data directory, and `--install-dir` to choose the persistent extension location. Both must match the environment where CAM runs. See [installation and recovery](docs/INSTALL.md) for platform defaults and details.

## Use and inspect

After restarting Codex, continue the conversation or start an authorized task. No special per-batch confirmation is required unless the user requested checkpoints.

```sh
node bin/codex-image-window.mjs status
node bin/codex-image-window.mjs disable
```

`status` reads the on-disk installation and settings; it does not prove that an already-running process has reloaded them. To verify actual effect, inspect CAM's per-chat request statistics:

```text
lastHttp.rewrite.viewWindow.enabled
lastHttp.rewrite.viewWindow.kept
lastHttp.rewrite.viewWindow.omitted
lastHttp.rewrite.encodedBefore
lastHttp.rewrite.encodedAfter
lastHttp.viewWindowResponse.completed
```

`disable` turns off the image window and its guidance for subsequent requests without disabling CAM or its updater. The HTTP/2 transport fix remains active until its code backup is restored. Re-run `install --keep <count>` to enable the window with another size (1–100).

## Updates and limitations

The updater hook loads the persistent bundle after CAM's own GitHub updater installs a release. All expected code anchors must match uniquely; an incompatible release fails preflight and records a diagnostic instead of replacing unrelated upstream code. Direct marketplace reinstalls or other external installers can bypass the hook. Re-run this installer and restart Codex when repair is needed.

No future upstream version is guaranteed compatible. A failing customization does not roll back the complete upstream installation. The backup restore command only restores files changed by this patch.

Other boundaries include missing chat indexes, manual-selection mode, compressed or non-SSE responses, incomplete streams, and oversized SSE events. These cases retain images instead of inferring successful delivery. Already-issued requests cannot be changed retroactively. See [design and compatibility](docs/DESIGN.md).

## Test and build

The standalone suite requires no dependencies, model calls, or network:

```sh
npm test
npm run check:release
npm run package
```

The generated ZIP and its SHA-256 checksum are placed in `dist/`. Only allowlisted source files, documentation, and synthetic tests are packaged. Runtime configuration, diagnostics, backups, real images, and real conversations are excluded.

To run the entire upstream regression suite plus the extension's integration tests, provide a CAM Git checkout that contains the pinned commit:

```sh
npm run test:integration -- --upstream "/absolute/path/to/context-attachment-manager"
```

This command additionally requires Git and `tar`. It exports the pinned commit to a fresh temporary directory, patches that copy, runs tests with isolated data directories, and removes the temporary export. It never modifies the supplied checkout or the live installation. See [validation](docs/VALIDATION.md).


## Acknowledgements

Thanks to [chipfighter](https://github.com/chipfighter) for open-sourcing and maintaining [Context Attachment Manager](https://github.com/chipfighter/context-attachment-manager), the foundation of this extension.

Special thanks to [千刀佬 (LINUX DO: @andrew-hh)](https://linux.do/u/andrew-hh/summary) for providing ChatGPT API access.

## License and attribution

MIT. The upstream copyright notice is retained in [LICENSE](LICENSE); [NOTICE.md](NOTICE.md) identifies the upstream project, compatibility target, and derived integration material.
