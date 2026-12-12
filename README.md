# Codex Image Window

**A local image window for Codex custom Responses API providers.**

English | [简体中文](README.zh-CN.md)

[![Release](https://img.shields.io/github/v/release/AilinChan/codex-image-window)](https://github.com/AilinChan/codex-image-window/releases/latest)
[![Tests](https://github.com/AilinChan/codex-image-window/actions/workflows/ci.yml/badge.svg)](https://github.com/AilinChan/codex-image-window/actions/workflows/ci.yml)
[![MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Codex Image Window keeps recent tool images available while replacing older, already-delivered images with retrievable IDs. It runs locally as a Codex plugin: a loopback Responses API proxy handles the image window, and the `iwu_view_image` MCP tool returns cached originals.

[Quick start](#quick-start) · [Image behavior](#image-behavior) · [Configuration](#configuration) · [Development](#development)

## What it does

| Feature | Behavior |
| --- | --- |
| Rolling image window | Keeps the latest **5 eligible tool images in the current turn** by default. |
| First-exposure protection | Sends new images in full; older images become eligible for replacement after a successful, complete response. |
| Original-image retrieval | Retrieves a cached original using the exact `IWU-…` ID in its placeholder. |
| Provider following | Checks supported Codex provider URLs at startup and every second, maintaining a separate local route for each upstream. |
| Local storage | Stores originals and route mappings outside the versioned plugin cache. |
| Small runtime | Uses Node.js built-in modules, with **zero third-party npm dependencies**. |

## Quick start

### 1. Check the prerequisites

- **Node.js 24 or newer**, available as `node`.
- **Codex with plugin support**, including `codex plugin marketplace add` and `codex plugin add`.
- A configured **custom Responses API provider** in Codex, with its authentication already set up.

```sh
node --version
codex plugin --help
```

### 2. Download and install

Download **`codex-image-window-0.2.0.zip`** from [Releases](https://github.com/AilinChan/codex-image-window/releases/latest), extract it, and open a terminal in the `codex-image-window` directory containing `plugin.json`:

```sh
codex plugin marketplace add .
codex plugin add codex-image-window@codex-image-window-local
```

The ZIP includes the runtime, plugin manifests, local marketplace, license, and these instructions. Installation uses those files directly; no build step or `npm install` is required. Keep the extracted folder as the local marketplace source.

### 3. Open Codex

Fully restart Codex after installation. The plugin starts its MCP server and a shared proxy on **`127.0.0.1:17894`**, then connects supported provider endpoints through that proxy. If Codex was already using a provider URL when it was rewritten, restart Codex to load the updated endpoint.

Use your normal image-reading workflow. When a previous image appears as an IWU placeholder, Codex can call `iwu_view_image` with that placeholder's ID to see the original.

To inspect the running proxy in PowerShell:

```powershell
Invoke-RestMethod http://127.0.0.1:17894/__iwu/status
```

Its response includes the application name, version, process ID, route count, and image-window size.

## Image behavior

The proxy processes JSON `POST …/responses` requests with recognizable conversation and turn identities. Within the current turn, it pairs `view_image` calls and their outputs by `call_id`, using the last explicit user message as the turn boundary.

1. **First delivery:** new images are sent in full and cached locally.
2. **Delivery confirmation:** an HTTP success response, a complete `response.completed` SSE stream, and completed downstream delivery establish that the images were delivered.
3. **Later requests:** eligible images outside the latest-five window are replaced with text containing their IWU IDs. Newly exposed images stay in full, so the window can temporarily exceed five images.
4. **Revisit:** `iwu_view_image` reads a cached original by ID and returns its image content.

User images, other tools' outputs, earlier-turn history, and requests without the required identity or pairing are preserved. Original files and Codex chat records remain unchanged.

The local cache defaults to **512 MiB**, **10,000 images**, and a **7-day retention period**. Retrieval verifies the stored image's size and SHA-256; IDs remain usable while their entries are in the cache.

## Configuration

The supplied plugin manifests enable provider following and use port `17894`. Provider authentication stays in Codex, and the proxy forwards the request headers supplied by the client to the selected upstream.

Supported endpoint settings use ordinary quoted TOML strings:

| Setting | Selection |
| --- | --- |
| Root `openai_base_url` | `/v1` Responses API endpoint |
| `[model_providers.<name>]` → `base_url` | `wire_api = "responses"` or omitted |
| `[profiles.<profile>.model_providers.<name>]` → `base_url` | `wire_api = "responses"` or omitted |

The follower preserves provider API paths, authentication fields, headers, model selection, and unrelated configuration text. Before its first rewrite, it creates a sibling `config.toml.iwu-backup-…` file. Route mappings are saved before the endpoint is changed; ambiguous settings and unrelated endpoints retain their original values.

| Variable | Default / purpose |
| --- | --- |
| `IWU_KEEP_LATEST` | `5`; number of recent eligible images retained |
| `CODEX_HOME` | `~/.codex`; Codex configuration home |
| `IWU_DATA_DIR` | `<CODEX_HOME>/image-window`; image cache and default route storage |
| `IWU_CONFIG_FILE` | `<CODEX_HOME>/config.toml`; configuration to follow |
| `IWU_ROUTES_FILE` | `<IWU_DATA_DIR>/routes.json`; upstream mapping file |
| `IWU_UPSTREAM_TIMEOUT_MS` | `300000`; upstream idle timeout in milliseconds |

These variables are read when the proxy starts. To change settings for an existing instance, close Codex and restart the computer, then set the variables in the terminal used to launch Codex. For example, in PowerShell:

```powershell
$env:IWU_KEEP_LATEST = "5"
codex
```

Keep the cache, route file, and configuration backups private. They contain image data, provider addresses, or the original configuration. Multiple MCP sessions share a compatible running proxy; the proxy continues running after an individual session closes.

## Updating and removing

To replace an installed standalone version:

1. Remove the plugin with `codex plugin remove codex-image-window@codex-image-window-local`, then close Codex.
2. Restart the computer to end the detached proxy process.
3. Before reopening the Codex app, extract the new ZIP, run the two installation commands above, then open Codex.

Keep `<CODEX_HOME>/image-window` during this process so the new proxy can use the existing upstream mappings and image cache.

To remove the plugin permanently, follow steps 1 and 2, then restore each IWU local URL in `config.toml` to its corresponding `upstreamBaseUrl` from `routes.json` before reopening Codex. Restore only those URL values so current authentication and other settings are preserved. Keep the route file until the restored provider connection has been checked.

## Development

Clone the repository to run the tests and packaging tools:

```sh
git clone https://github.com/AilinChan/codex-image-window.git
cd codex-image-window
npm test
npm run test:routing
npm run check:release
npm run package
```

The tests cover image selection, completed-delivery evidence, cache integrity, MCP calls, proxy forwarding, configuration preservation, and detached-process behavior. The routing test starts temporary local upstreams and verifies an A → B provider change using a temporary configuration.

`npm run package` builds a ZIP and its SHA-256 file in `dist/` using an explicit runtime-file list. Tests, build tools, Git history, and local data stay outside the runtime ZIP. CI runs tests, routing checks, packaging, and independent archive verification on Windows, Linux, and macOS with Node.js 24 and 26.

```text
src/                         Proxy, image policy, cache, and MCP server
plugin.json + mcp.json        Portable plugin definition
.codex-plugin/ + .mcp.json    Codex metadata and environment overlay
.agents/plugins/             Local marketplace
tests/                       Regression and routing tests
scripts/                     Release construction and verification
```

## License and acknowledgments

[MIT License](LICENSE). The rolling-window idea is inspired by [Context Attachment Manager](https://github.com/chipfighter/context-attachment-manager). This package provides its own local proxy and MCP runtime.
