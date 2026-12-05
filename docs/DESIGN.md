# Design and compatibility

## Request window

`bundle/image-window.ts` is installed under CAM's `src/adapters/codex/`. It extends the existing automatic-selection plan only for indexed, replaceable current-turn `view` images and eligible fetched copies. Current request order defines the window; this is not a sort by page filename.

The policy keeps the latest `keepLatest` candidates and any candidates without successful first-delivery evidence. Pinned original references and unknown images remain protected. Existing upstream omissions remain upstream decisions. Each chat and turn has its own metadata-only ledger.

A successful previous request must match the chat and turn, have HTTP 2xx without a transport error, and have a confirmed completed response. The original occurrence key and sent-image hash must also match. Reusing identical pixels under a new occurrence does not borrow first-exposure evidence.

Files and original rollouts are read-only. Only the outgoing request is rewritten, using CAM's established placeholders and retrieval identifiers. Invalid or unavailable configuration/state fails open, retaining images. State updates use temporary files and replacement before the new omission plan is applied.

## Response evidence

`bundle/image-window-response.ts` observes the existing response stream without altering its bytes. It only accepts a complete SSE `response.completed` event with matching completed status and a clean stream end. Errors, incomplete responses, premature closes, malformed events, inconsistent completion fields, and events over 256 KiB do not establish success.

Window-enabled requests ask for `accept-encoding: identity`. If the upstream still sends compressed or non-SSE data, the observer records failure to establish evidence and the new images remain eligible for delivery. HTTP 200 and `[DONE]` by themselves do not establish completion.

The observer is registered before the upstream proxy writes final request statistics, so completion evidence is published synchronously before those statistics are persisted.

## Task guidance

A stable developer message is added when the extension is enabled, including before the first image. For tasks involving multiple images, it asks the model to limit each image batch, record image identifiers and results, save textual progress for complex tasks, continue within the user's authorization, and respect user checkpoints. This is an instruction to the model, not a separate scheduler or guaranteed execution engine.

## Update and repair

`bundle/image-window-patch.ts` validates the plugin manifest, expected files, and unique source anchors before writing. It adds the policy, response observer, and updater modules plus small hooks in the engine, proxy, and updater. It preserves LF/CRLF and detects incompatible partial patches.

Before changes, it records original bytes and SHA-256 checksums outside the replaceable plugin runtime. Writes are staged, checked for intervening edits, and renamed. Restoration accepts only expected before/after hashes and refuses to clobber other changes.

`bundle/image-window-update.ts` reads the external package registry after CAM's updater installs a new version. It imports the external patcher with a content-hash query so a long-running process does not reuse an old cached patcher module. Failures are recorded and propagated; no complete upstream-version rollback is claimed.

## Compatibility boundary

The target is CAM 0.14.0 at the pinned commit, with Node.js 24+. The extension uses internal CAM types, state, indexes, and source layout; it is not a stable public plugin API. A future release can require changes even if anchor strings still match. Direct reinstalls can bypass the update hook.

No image window is claimed for chats without a usable local index, manual-selection mode, or separately handled side-chat requests. Active requests are not rewritten retroactively. Pinned and unexposed images mean the total count is not an unconditional hard cap.
