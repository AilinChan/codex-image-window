# Attribution

This extension integrates with Context Attachment Manager:

- Upstream: https://github.com/chipfighter/context-attachment-manager
- Copyright: Copyright (c) 2026 chipfighter
- License: MIT (the complete upstream notice is retained in `LICENSE`)
- Tested version: 0.14.0
- Tested commit: `de620b2f3a751ea0259aff064884e9305790ec94`

The patcher contains small integration anchors from upstream files. Integration tests use upstream module names and test helpers, and the integration runner exports the pinned upstream checkout supplied by the developer. The upstream runtime is a prerequisite; it is not bundled in this release.

The image-window policy, bounded response observer, repair hook, portable installer, tests, documentation, and packaging scripts are distributed under the same MIT terms. This package is maintained separately from the upstream project and OpenAI; it does not claim their endorsement.

Only synthetic images and synthetic conversation identifiers are included in tests. Production conversation exports, user images, credentials, installation receipts, and machine-specific diagnostics are not part of the project.
