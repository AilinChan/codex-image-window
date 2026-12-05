# Validation

All committed fixtures are synthetic. Tests do not call a model, upload user documents, or contact a production provider.

## Standalone tests

`npm test` covers the bounded SSE observer, unique patch anchors, idempotence, backup/restore, external updater registration, and portable CLI installation against temporary fixtures. Installer tests must use isolated explicit data and plugin directories.

## Pinned integration

`npm run test:integration -- --upstream <checkout>` exports CAM commit `de620b2f3a751ea0259aff064884e9305790ec94` using Git, applies the published bundle to the exported runtime, installs the four extension tests into the export, and runs the upstream `node --test` suite. Uncommitted changes in the input checkout are not copied.

The original development run passed **477 tests** on Windows with Node.js 26.13.1. The release package is validated separately against the same immutable export; the generated release-validation record documents that run. CI definitions exercise other environments when the repository is pushed.

Coverage includes first-exposure protection, repeated image content at a new occurrence, retries, turn/chat isolation, pinned and unknown images, `cam_view_image` retrieval, disabled/manual modes, corrupt configuration/state, zstd request bodies, updater preservation, and complete local proxy transport.

The loopback HTTP test starts the real proxy against a plaintext local upstream by replacing only outbound TLS in a child fixture. Its requests contain generated PNGs and synthetic chat identifiers. The upstream measures the received bytes rather than relying only on a planned image count.

## Synthetic measurement

In the development fixture with 40 generated pages and the current workflow note:

| Metric | Before window | After successful first delivery |
|---|---:|---:|
| Images | 40 | 5 |
| Request body bytes | 640,108 | 94,750 |
| Body reduction | — | 85.20% |

These values describe this synthetic fixture only. They are not a latency guarantee, a token estimate, or a claim about another user's workload. Real-world validation records are intentionally excluded from this repository.

## Release checks

`npm run check:release` enumerates an explicit source allowlist, rejects runtime files and links, verifies UTF-8 text, and scans for common private-path, chat-link, and credential patterns. The ZIP uses the same allowlist with deterministic metadata.

The archive is additionally opened using an independent ZIP implementation and its entries are compared with source hashes before delivery. Runtime backups, settings, logs, actual images, chat identifiers, and installed-process metadata do not belong in a public release.
