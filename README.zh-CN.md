# Codex Image Window

[English](README.md)

为 [Context Attachment Manager](https://github.com/chipfighter/context-attachment-manager)（CAM）增加同一轮中的页面图片窗口，适合长文档连续校对。

图片请求成功完成后，代理会把后续请求中的较早页面图替换成编号占位，默认保留最近 **5 张**符合条件的图片。原图和聊天记录不修改，需要复查时仍可通过 `cam_view_image` 按编号取回。

当前验证的兼容目标为 **CAM 0.14.0**，提交 `de620b2f3a751ea0259aff064884e9305790ec94`。本项目是独立维护的 CAM 扩展。

## 已实现的功能

- 同一轮连续工作时自动省略旧页面图，不必等下一条用户消息。
- 只有完整 HTTP 响应和成功的 `response.completed` 事件才能确认送达；仅 HTTP 200 不够。
- 首次送达的新图、固定参考图、无法确认索引的图片受保护。
- 注入中英文连续校对说明：每批最多读取窗口数量的页面，记录页码、问题和结论，再在已授权范围内自动继续；遵守用户要求的检查点。
- 在 CAM 自带更新器升级后，对兼容版本重新应用补丁。
- 修改前备份和校验，支持恢复具体一次补丁。

压缩的是**请求体中的重复图片内容**，并非 HTTP 请求头。5 张是带保护例外的窗口，新图尚未确认送达时可以临时超出。图片淘汰由代码执行；分批阅读、记录和继续由模型遵循提示执行，因此不能保证任意模型都严格遵守批次大小。本项目不会独立启动后台校对任务。

## 安装

需要 Node.js **24 或以上**，以及已经安装并启用、目标聊天开启自动选图的 CAM。项目没有 npm 依赖，不需要额外 API 密钥。

在项目根目录运行：

```sh
node bin/codex-image-window.mjs install
```

支持从源码仓库或解压后的源码 ZIP 运行；本项目未作为 npm 全局安装包发布。

自动识别仅适用于默认插件缓存中恰好有一个有效 CAM 版本的情况。存在多个版本或使用自定义路径时，明确指定当前安装版本：

```sh
node bin/codex-image-window.mjs install --plugin-root "/绝对路径/codex-attachment-manager/0.14.0" --keep 5
```

`--plugin-root` 指向同时包含 `.codex-plugin/plugin.json` 和 `src/` 的目录。Windows 路径包含空格时加引号即可。`--data-dir` 可指定 CAM 数据目录，`--install-dir` 可指定独立修复包存放目录。

安装命令会复制持久修复包、备份并修改插件文件、写入窗口配置和修复包登记。输出为 JSON，包含实际使用的目录和备份信息。它不改变市场来源或自动更新开关。

**安装后完整退出并重新打开 Codex 一次**，让代理和后台更新器都加载新代码。随后在校对聊天中发起或继续已授权任务即可。

## 检查、调整和停用

```sh
node bin/codex-image-window.mjs status
node bin/codex-image-window.mjs disable
```

`status` 检查磁盘文件和配置，不能替代运行进程或真实请求验证。实际请求是否受益，可查看 CAM 请求统计中的 `lastHttp.rewrite.viewWindow`、`encodedBefore`、`encodedAfter` 和 `lastHttp.viewWindowResponse.completed`。

`disable` 只关闭本扩展，后续请求恢复 CAM 原策略。再次运行 `install --keep 3` 可重新开启并改为 3 张；有效范围为 1–100。

恢复具体一次补丁代码：

```sh
node bin/codex-image-window.mjs restore --backup-dir "/安装输出中的补丁备份目录"
```

建议先停用，再恢复代码并重启 Codex。恢复不会撤销插件版本、市场登记或其他配置，也不会删除备份。详见[安装与恢复](docs/INSTALL.md)。

## 自动更新的边界

CAM 自带更新器安装新版后，会调用独立修复包。补丁对代码锚点进行唯一性检查；上游结构不兼容时会保留诊断，不强行覆盖新版逻辑。直接从市场重装或其他安装器可能绕过此机制，届时可重跑安装命令修复。

当前只验证了指定兼容版本，不能保证所有未来版本可用。缺失索引、手动选图、不支持的响应格式、响应中断等情况会保留图片。已经发出的请求不会被追溯缩减。

## 测试和打包

```sh
npm test
npm run check:release
npm run package
```

独立测试不调用模型，也不联网。压缩包和 SHA-256 文件生成在 `dist/`。发布内容采用白名单，只包括源码、说明、CI 和合成测试；不包括真实聊天、图片、日志、运行配置或本机备份。

如需运行完整 CAM 回归和本扩展的代理测试，准备包含固定提交的 CAM Git 仓库，并确保 Git 和 `tar` 可用：

```sh
npm run test:integration -- --upstream "/绝对路径/context-attachment-manager"
```

测试在临时导出的副本中进行，不修改输入仓库或现有安装。跨平台 CI 已配置，但只有实际运行产生的结果才算平台验证证据。参见[验证说明](docs/VALIDATION.md)。

## 致谢

感谢 [chipfighter](https://github.com/chipfighter) 开源并维护原项目 [Context Attachment Manager](https://github.com/chipfighter/context-attachment-manager)，为本扩展提供基础。

特别感谢 [千刀佬（LINUX DO：@andrew-hh）](https://linux.do/u/andrew-hh/summary) 提供 ChatGPT API 支持。
