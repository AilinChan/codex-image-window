# Changelog

## 0.1.2 — 2026-12-06

- Fix HTTP/2 uploads that queued a whole large request body and could fail when response headers arrived early. Send 64 KiB chunks, respect backpressure, and stop pending writes on cancellation, stream errors, or closure.
- Include the transport file in patch preflight, checksummed backups, rollback, and compatible CAM update preservation; retain support for legacy six-file backups.
- Report the transport hook in installation status and clarify that disabling the image window leaves the transport fix installed.
- Add synthetic loopback regression coverage for large and concurrent uploads, byte integrity, cancellation, early rejection, connection failure, and safe retries.
- Validate the fix with 55 standalone tests, 488 pinned integration tests, and all six Windows/Linux/macOS with Node.js 24/26 CI combinations.

## 0.1.1 — 2026-12-05

Documentation, task-guidance, and source-package update for CAM 0.14.0. Image-selection and successful-delivery checks are unchanged from 0.1.0.

- Include the project motivation and real-world results in both English and Chinese READMEs.
- Generalize documentation, metadata, CLI help, and injected guidance to ordinary conversations and tasks involving multiple images.
- Publish aggregate request measurements with separate attribution for CAM and the same-turn window.
- Record user feedback that the persistent "thinking" issue has noticeably improved.
- Credit chipfighter for CAM and 千刀佬 (LINUX DO: @andrew-hh) for ChatGPT API access.
- Include the verified CI record and all 37 reviewed project files in the source ZIP.

## 0.1.0 — 2026-12-05

Initial standalone release for CAM 0.14.0.

- Keep a configurable window of already-delivered images during one Codex turn.
- Protect first-exposure, pinned, unknown, failed, and cancelled image requests.
- Add continuous task guidance in Chinese and English.
- Restore compatible integration hooks after CAM-managed updates.
- Provide portable install, status, disable, and exact backup restore commands.
- Include synthetic unit tests, a real loopback proxy test, pinned upstream regression tests, and reproducible source ZIP packaging.

Restart Codex after installing or repairing this extension. Compatibility with future CAM releases is checked by exact source anchors and is not assumed.
