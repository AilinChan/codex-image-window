# Changelog

## 0.1.1 — 2026-12-05

Documentation and source-package update for CAM 0.14.0. Runtime behavior is unchanged from 0.1.0.

- Include the project motivation and real-world results in both English and Chinese READMEs.
- Publish aggregate request measurements with separate attribution for CAM and the same-turn window.
- Record user feedback that the persistent "thinking" issue has noticeably improved.
- Credit chipfighter for CAM and 千刀佬 (LINUX DO: @andrew-hh) for ChatGPT API access.
- Include the verified CI record and all 37 reviewed project files in the source ZIP.

## 0.1.0 — 2026-12-05

Initial standalone release for CAM 0.14.0.

- Keep a configurable window of already-delivered page images during one Codex turn.
- Protect first-exposure, pinned, unknown, failed, and cancelled image requests.
- Add continuous proofreading guidance in Chinese and English.
- Restore compatible integration hooks after CAM-managed updates.
- Provide portable install, status, disable, and exact backup restore commands.
- Include synthetic unit tests, a real loopback proxy test, pinned upstream regression tests, and reproducible source ZIP packaging.

Restart Codex after installing or repairing this extension. Compatibility with future CAM releases is checked by exact source anchors and is not assumed.
