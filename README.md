# Codex Image Window

**A local image window for Codex custom Responses API providers.**

English | [简体中文](README.zh-CN.md)

[![Release](https://img.shields.io/github/v/release/AilinChan/codex-image-window)](https://github.com/AilinChan/codex-image-window/releases/latest)
[![Tests](https://github.com/AilinChan/codex-image-window/actions/workflows/ci.yml/badge.svg)](https://github.com/AilinChan/codex-image-window/actions/workflows/ci.yml)
[![MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Codex Image Window keeps recent tool images available while replacing older, already-delivered images with retrievable IDs. It runs locally as a Codex plugin: a loopback Responses API proxy handles the image window, and the `iwu_view_image` MCP tool returns cached originals.

[How it works](#how-it-works) · [Measured benefits](#measured-benefits) · [Quick start](#quick-start) · [Image behavior](#image-behavior) · [Configuration](#configuration)

## What it does

| Feature | Behavior |
| --- | --- |
| Rolling image window | Keeps the latest **5 eligible tool images in the current turn** by default. |
| First-exposure protection | Sends new images in full; older images become eligible for replacement after a successful, complete response. |
| Original-image retrieval | Retrieves a cached original using the exact `IWU-…` ID in its placeholder. |
| Provider following | Checks supported Codex provider URLs at startup and every second, maintaining a separate local route for each upstream. |
| Local storage | Stores originals and route mappings outside the versioned plugin cache. |
| Small runtime | Uses Node.js built-in modules, with **zero third-party npm dependencies**. |

## How it works

**Replace older, delivered images with stable placeholders, keep recent originals, and retrieve earlier originals by ID.** Codex sends requests through a local proxy. The proxy caches originals, rewrites eligible image content on its way upstream, and relays the response to Codex. The `iwu_view_image` tool retrieves originals from the local cache.

Services with prompt caching can reuse an identical prefix at the start of a request; image content and ordering also affect that match. OpenAI's [Prompt Caching 101](https://github.com/openai/openai-cookbook/blob/main/examples/Prompt_Caching101.ipynb) demonstrates this with text, tools, and images. Once this plugin replaces an older image with a stable ID, later eligible requests use the same placeholder, keeping that part consistent.

![How it works: prefix comparison for full resends, re-encoding, history reduction, and the rolling image window](docs/images/how-it-works.en.svg)

Each row compares a strategy with its own preceding request within one user turn. Block widths show order, not size. With a window of 5 and image 7 newly added, image 1 was already a placeholder in the preceding request and stays unchanged; image 2 becomes a placeholder for the first time; images 3–7 remain full originals. **Content after the first replacement no longer forms an identical prefix with the preceding request**, so the orange suffix includes recent images that remain unchanged. The diagram shows content equality; actual cache reuse is determined by the upstream service.

A “current turn” means the tool-call sequence after the last explicit user message. New images are sent in full and only become eligible for replacement after a complete successful response. Images from earlier user turns, user uploads, and other tools' outputs stay unchanged.

## Measured benefits

The plugin reduces repeated original-image payloads during consecutive image reads while preserving first exposure and access to cached originals. These measurements were taken on **2026-12-12** using the **v0.2.0** source: the actual HTTP proxy connected to a local mock Responses upstream, with 20 consecutive requests in one user turn, adding one distinct 128 × 128 RGBA PNG per request, generated with PNG deflate level 0. Each image was **65,737 bytes**, and the window was **5**. Each request received HTTP 200 and a complete `response.completed` SSE stream before the next request began.

| Metric | Full resend | Plugin enabled | Reduction |
| --- | ---: | ---: | ---: |
| Full-image transmissions across 20 requests | 210 | 90 | **57.14%** |
| Total JSON request-body bytes across 20 requests | 18,459,656 | 7,955,456 | **56.90%** |
| Full images in request 20 | 20 | 5 | **75.00%** |
| JSON request-body bytes in request 20 | 1,757,898 | 444,873 | **74.69%** |

The first 5 requests retained every image; from request 6 onward, older images became placeholders. Request 20 contained **5 full images and 15 placeholders**. All 20 new images were sent intact on first exposure, and every retained image was unchanged. All 15 replaced originals were retrieved through actual MCP stdio calls, with SHA-256 matching the originals. Two independent runs produced identical per-request measurements.

The counts cover JSON request bodies received upstream, excluding HTTP headers, response data, and the separate retrieval check; revisiting an image transfers its original again. These percentages describe payload reductions for this fixed input, not reductions in model tokens, cost, cache misses, or latency. Image size, batch size, request text, and retrieval frequency affect actual benefits.

Reproduce from the repository directory:

```sh
node scripts/benchmark-images.mjs
```

The [benchmark script](https://github.com/AilinChan/codex-image-window/blob/main/scripts/benchmark-images.mjs) uses Node.js built-ins, calls no external model API, and does not read or modify the user's Codex configuration. The [per-request measurements](https://github.com/AilinChan/codex-image-window/blob/main/docs/benchmarks/image-window-v0.2.0.json) include the environment, source and image-set SHA-256 hashes, request counts, and original-image retrieval checks.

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

Special thanks to [千刀佬 (LINUX DO: @andrew-hh)](https://linux.do/u/andrew-hh/summary) for providing ChatGPT API support, and to [sub.omniai.cc](https://sub.omniai.cc) for providing API support.
