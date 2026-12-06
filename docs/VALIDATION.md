# Validation

All committed fixtures are synthetic. Tests do not call a model, upload user documents, or contact a production provider.

## Standalone tests

`npm test` covers the bounded SSE observer, unique patch anchors, idempotence, backup/restore, external updater registration, and portable CLI installation against temporary fixtures. Installer tests must use isolated explicit data and plugin directories.

## Pinned integration

`npm run test:integration -- --upstream <checkout>` exports CAM commit `de620b2f3a751ea0259aff064884e9305790ec94` using Git, applies the published bundle to the exported runtime, copies the extension's integration test files into the export, and runs the upstream `node --test` suite. Uncommitted changes in the input checkout are not copied.

The original development run passed **477 tests** on Windows with Node.js 26.13.1. Preparing version 0.1.1 reran and passed **53 standalone tests** and **477 integration tests** on the same platform and Node.js version. The historical [0.1.1 validation record](RELEASE-VALIDATION.json) documents that run. Version 0.1.1 generalizes the task guidance and updates documentation and packaging metadata; image-selection and successful-delivery checks are unchanged from 0.1.0.

GitHub Actions [run 47514389116](https://github.com/ChanceMelin/codex-image-window/actions/runs/47514389116), verified on 2026-12-05, passed all six combinations of Windows, Linux, and macOS with Node.js 24 and 26 for commit `4bc9ee70b4a0be445ed5ab6ffef387b2136598b6`. Each job ran standalone tests, release checks, the pinned integration suite, and source ZIP packaging. This records a completed run for that commit, not a promise about future commits or upstream versions.

Coverage includes first-exposure protection, repeated image content at a new occurrence, retries, turn/chat isolation, pinned and unknown images, `cam_view_image` retrieval, disabled/manual modes, corrupt configuration/state, zstd request bodies, updater preservation, and complete local proxy transport.

The loopback HTTP test starts the real proxy against a plaintext local upstream by replacing only outbound TLS in a child fixture. Its requests contain generated PNGs and synthetic chat identifiers. The upstream measures the received bytes rather than relying only on a planned image count.

## Synthetic measurement

### HTTP/2 upload regression

On 2026-12-06, the HTTP/2 fix included in version 0.1.2 passed **55 standalone tests** and **488 pinned integration tests** locally on Windows with Node.js 26.13.1, including 10 dedicated HTTP/2 upload cases. The same 117,245,014-byte regression case failed on the unmodified pinned CAM source with `ERR_HTTP2_STREAM_ERROR / NGHTTP2_ENHANCE_YOUR_CALM` and passed with the patch, with matching byte count and SHA-256 digest.

GitHub Actions [run 47611193576](https://github.com/AilinChan/codex-image-window/actions/runs/47611193576), verified on 2026-12-06, passed all six Windows/Linux/macOS and Node.js 24/26 combinations for the fix at commit `5890bd722b4529da6841b131af8b82490d7366cb`. Each job passed standalone tests, release checks, pinned integration tests, and source ZIP packaging. The [0.1.2 validation record](RELEASE-VALIDATION-0.1.2.json) identifies this implementation commit; the release notes separately identify validation of the final versioned release commit.

The transport fix is tested against the actual patched CAM sender with a loopback HTTP/2 server. The principal fixture uploads 117,245,014 synthetic bytes while the server sends response headers immediately and pauses body reads for 200 ms. Before the fix, queuing the complete body with `stream.end(body)` reproduced `NGHTTP2_ENHANCE_YOUR_CALM` on Windows with Node.js 26.13.1 and CAM's unchanged 64 MiB session budget.

The replacement writes at most 64 KiB per chunk and waits for `drain` when `write()` returns false. Tests compare the complete received byte count and SHA-256 digest, and cover empty/small bodies, cancellation during backpressure, an already-aborted signal with a pooled connection, resets before and after headers, connection loss, concurrent large uploads, a single safe `REFUSED_STREAM` retry, and an early complete rejection. Terminated uploads must have no pending upload `drain` listener.

This addresses the reproduced local HTTP/2 send-queue failure. It does not change image eligibility, shrink the body itself, remove upstream request-size limits, or establish that every HTTP/2 error or persistent thinking incident has the same cause. All traffic in these transport tests stays on localhost; no model calls or user images are used.

### Image window

In the version 0.1.0 development fixture with 40 generated images and that version's workflow note:

| Metric | Before window | After successful first delivery |
|---|---:|---:|
| Images | 40 | 5 |
| Request body bytes | 640,108 | 94,750 |
| Body reduction | — | 85.20% |

These values describe this synthetic fixture only. They are not a latency guarantee, a token estimate, or a claim about another user's workload. Raw production records remain private; selected aggregate observations are documented below.

## Real-world observations

The [aggregate measurement record](REAL-WORLD-MEASUREMENTS.json) was verified on 2026-12-05 at 19:00:47, Asia/Shanghai. It describes a real task involving repeated image reads and its subagent running on Windows with CAM 0.14.0, extension 0.1.0, and `keepLatest: 5`.

The sample consists of one saved early request and the latest completed successful request found for the main task and subagent at verification time. All three had HTTP 200, no transport error, and `viewWindowResponse.completed: true` with reason `response-completed`. These are selected successful requests, not a complete request history or an average.

| Request start (UTC+8) | Role | Total images before → after | Window candidates → kept | Window omissions | Other CAM omissions | Body bytes before → after | Reduction |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 17:42:33.981 | Initial main | 20 → 5 | 20 → 5 | 15 | 0 | 12,062,338 → 3,220,845 | 73.30% |
| 18:58:56.425 | Later main | 56 → 5 | 10 → 5 | 5 | 46 | 26,749,933 → 3,950,258 | 85.23% |
| 18:57:53.350 | Subagent | 49 → 5 | 13 → 5 | 8 | 36 | 21,058,951 → 1,541,888 | 92.68% |

The first sample isolates the image-omission mechanism: all 15 replacements correspond to the window's omissions, with no additional CAM image omissions. Its byte totals still measure the complete rewritten request, including placeholders and instructions. The other two samples combine CAM's existing image-selection policy with the additional same-turn window; their total byte reductions must not be attributed solely to this extension.

`rewrite.encodedBefore` and `rewrite.encodedAfter` measure request-body bytes before and after the full rewrite. Reduction is calculated as `(before - after) / before * 100`. No content encoding was applied in these three samples. Image totals are cross-checked against `rewrite.replaced`, `rewrite.sentImageHashes`, and `rewrite.viewWindow`; these samples had no additional copies, unknown-image, or compacted-image adjustments. Hashes and image identifiers are excluded from the public record.

The runtime check also found the extension enabled with a window of five, all expected hooks present, and the runtime modules matching the persistent bundle. Successful window reports were observed in both the main task and this subagent. This does not establish support for every side-chat route or every subagent configuration.

These observations establish reduced repeated image transmission. User feedback reports a noticeable improvement in the persistent "thinking" issue; this qualitative assessment is separate from the measured byte reductions. The selected samples do not quantify latency, token or cost savings, or an overall request success rate. The wider run also contained interrupted or incomplete responses. First-exposure and pinned images remain protected, so five is not an unconditional total-image limit.

Only aggregate counts, byte sizes, completion flags, environment versions, and timestamps are published. Original logs, private paths, chat identifiers, credentials, document text, images, and image hashes are not included. The earlier workflow rule to keep individual images below 1 MB is not a requirement of this extension; it does not resize or recompress images.

## Release checks

`npm run check:release` enumerates an explicit source allowlist, rejects runtime files and links, verifies UTF-8 text, and scans for common private-path, chat-link, and credential patterns. The ZIP uses the same allowlist with deterministic metadata.

The archive is additionally opened using an independent ZIP implementation and its entries are compared with source hashes before delivery. Runtime backups, settings, logs, actual images, chat identifiers, and installed-process metadata do not belong in a public release.
