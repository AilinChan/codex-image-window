# Codex Image Window

**面向 Codex 自定义 Responses API 服务的本地图片窗口插件。**

[English](README.md) | 简体中文

[![Release](https://img.shields.io/github/v/release/AilinChan/codex-image-window)](https://github.com/AilinChan/codex-image-window/releases/latest)
[![Tests](https://github.com/AilinChan/codex-image-window/actions/workflows/ci.yml/badge.svg)](https://github.com/AilinChan/codex-image-window/actions/workflows/ci.yml)
[![MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Codex Image Window 保留近期工具图片，将较早且已确认送达的图片替换为可回看的 ID。插件在本机运行：Responses API 代理管理图片窗口，MCP 工具 `iwu_view_image` 按 ID 返回缓存原图。

[快速开始](#快速开始) · [图片处理规则](#图片处理规则) · [配置](#配置) · [开发与验证](#开发与验证)

## 功能

| 功能 | 实际行为 |
| --- | --- |
| 图片滚动窗口 | 默认保留**当前轮最近 5 张符合条件的工具图片**。 |
| 首次发送保护 | 新图片完整发送；收到完整成功响应后，较早图片才可被替换。 |
| 原图回看 | 使用占位符中的完整 `IWU-…` ID 取回缓存原图。 |
| Provider 自动跟随 | 启动时及每秒检查受支持的 Codex 服务地址，为各上游保留独立路由。 |
| 本地存储 | 原图与路由映射保存在插件版本缓存之外。 |
| 轻量运行 | 仅使用 Node.js 内置模块，**零第三方 npm 依赖**。 |

## 快速开始

### 1. 检查运行环境

- **Node.js 24 或以上**，终端可执行 `node`。
- **支持插件的 Codex**，提供 `codex plugin marketplace add` 和 `codex plugin add` 命令。
- Codex 已配置可用的**自定义 Responses API 服务及认证信息**。

```sh
node --version
codex plugin --help
```

### 2. 下载并安装

从 [Releases](https://github.com/AilinChan/codex-image-window/releases/latest) 下载 **`codex-image-window-0.2.0.zip`**，解压后在包含 `plugin.json` 的 `codex-image-window` 目录打开终端：

```sh
codex plugin marketplace add .
codex plugin add codex-image-window@codex-image-window-local
```

ZIP 包含运行源码、插件清单、本地 marketplace、许可证和中英文说明。安装直接使用这些文件，无需构建或执行 `npm install`。请保留解压目录，作为本地 marketplace 的来源。

### 3. 打开 Codex

安装后完全退出并重新打开 Codex。插件启动 MCP 服务和共享代理，默认监听 **`127.0.0.1:17894`**，并将受支持的 provider 地址接入本地代理。如果地址改写时 Codex 已经加载了原地址，再完整重启一次，使更新后的地址生效。

按平常方式让 Codex 读取图片即可。较早图片显示为 IWU 占位符时，Codex 可使用其中的 ID 调用 `iwu_view_image` 回看原图。

在 PowerShell 中查看代理状态：

```powershell
Invoke-RestMethod http://127.0.0.1:17894/__iwu/status
```

返回内容包含应用名称、版本、进程 ID、路由数量和图片窗口大小。

## 图片处理规则

代理处理具有可识别会话与轮次标识的 JSON `POST …/responses` 请求。当前轮以最后一条明确的用户消息为边界，`view_image` 调用及其输出按 `call_id` 配对。

1. **首次发送：**新图片完整发送，并缓存到本机。
2. **确认送达：**HTTP 成功状态、完整的 `response.completed` SSE 流及下游传输完成，共同确认图片已送达。
3. **后续请求：**最近 5 张窗口之外、已确认送达的合格图片替换为带 IWU ID 的文字占位符。新出现的图片继续完整保留，因此窗口可暂时超过 5 张。
4. **再次查看：**`iwu_view_image` 根据 ID 读取缓存原图并返回图片内容。

用户图片、其他工具输出、此前轮次的历史，以及缺少所需标识或配对的请求均保留原内容。原始文件和 Codex 聊天记录保持原样。

本地缓存默认上限为 **512 MiB、10,000 张图片、保留 7 天**。读取原图时校验文件大小和 SHA-256；ID 在对应缓存条目存续期间可用。

## 配置

随附插件清单默认启用 provider 自动跟随，端口为 `17894`。认证信息继续由 Codex 管理，代理将客户端实际发送的请求头转发给对应上游。

以下设置使用普通引号包裹的 TOML 字符串：

| 设置位置 | 接入条件 |
| --- | --- |
| 根级 `openai_base_url` | `/v1` Responses API 地址 |
| `[model_providers.<名称>]` 中的 `base_url` | `wire_api = "responses"` 或省略该字段 |
| `[profiles.<配置名>.model_providers.<名称>]` 中的 `base_url` | `wire_api = "responses"` 或省略该字段 |

跟随器保留上游 API 路径、认证字段、请求头、模型选择及其他配置文本。首次改写前，在配置文件旁生成 `config.toml.iwu-backup-…` 备份；先保存路由映射，再更新地址。含糊的设置和无关端点保留原值。

| 环境变量 | 默认值或用途 |
| --- | --- |
| `IWU_KEEP_LATEST` | `5`；保留的近期合格图片数量 |
| `CODEX_HOME` | `~/.codex`；Codex 配置目录 |
| `IWU_DATA_DIR` | `<CODEX_HOME>/image-window`；原图缓存及默认路由目录 |
| `IWU_CONFIG_FILE` | `<CODEX_HOME>/config.toml`；跟随的配置文件 |
| `IWU_ROUTES_FILE` | `<IWU_DATA_DIR>/routes.json`；上游映射文件 |
| `IWU_UPSTREAM_TIMEOUT_MS` | `300000`；上游空闲超时，单位毫秒 |

这些变量在代理启动时读取。调整已运行实例的设置时，先退出 Codex 并重启电脑，再在用于启动 Codex 的终端中设置变量。例如 PowerShell：

```powershell
$env:IWU_KEEP_LATEST = "5"
codex
```

缓存、路由文件和配置备份应存放在私有目录，其中包含原图、provider 地址或原始配置。多个 MCP 会话可共用兼容的代理进程；单个会话结束后，代理继续运行。

## 更新与移除

替换已安装的独立插件版本：

1. 执行 `codex plugin remove codex-image-window@codex-image-window-local`，然后关闭 Codex。
2. 重启电脑，结束独立运行的代理进程。
3. 再次打开 Codex 应用前，解压新版 ZIP，执行上面的两条安装命令，再打开 Codex。

更新过程中保留 `<CODEX_HOME>/image-window`，让新版代理继续使用原有上游映射和图片缓存。

永久移除时，先完成第 1、2 步，再根据 `routes.json` 将 `config.toml` 中属于 IWU 的本地 URL 恢复为对应的 `upstreamBaseUrl`，之后打开 Codex。只恢复 URL 字段，以保留当前认证及其他配置；确认服务连接恢复后，再处理路由文件。

## 开发与验证

克隆仓库后运行测试和打包工具：

```sh
git clone https://github.com/AilinChan/codex-image-window.git
cd codex-image-window
npm test
npm run test:routing
npm run check:release
npm run package
```

测试覆盖图片选择、完整送达证据、缓存完整性、MCP 调用、代理转发、配置保留和独立进程行为。路由测试使用临时配置及本地上游，验证 provider 从 A 切换到 B 后的实际转发。

`npm run package` 按明确的运行文件清单，在 `dist/` 生成 ZIP 和 SHA-256 校验文件。测试、构建工具、Git 历史及本地数据均不进入运行包。CI 在 Windows、Linux、macOS 与 Node.js 24、26 的组合中执行测试、路由检查、打包和独立压缩包校验。

```text
src/                         代理、图片策略、缓存与 MCP 服务
plugin.json + mcp.json        可移植插件定义
.codex-plugin/ + .mcp.json    Codex 元数据与环境变量覆盖配置
.agents/plugins/             本地 marketplace
tests/                       回归及路由测试
scripts/                     发行构建与校验
```

## 许可证与致谢

采用 [MIT 许可证](LICENSE)。图片滚动窗口思路受到 [Context Attachment Manager](https://github.com/chipfighter/context-attachment-manager) 启发；本项目提供独立的本地代理及 MCP 运行实现。
