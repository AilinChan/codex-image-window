# Security and privacy

This extension edits a local CAM runtime and registers a persistent local patch bundle. The user account and any process able to write that bundle can change code loaded by CAM. Store it in a directory controlled by the user, not in a shared writable folder.

The extension adds no remote service, credential store, or telemetry endpoint. CAM itself remains responsible for forwarding model traffic. Metadata written by the extension includes occurrence keys, hashes, counts, and success markers; it does not copy image contents into its state ledger.

Backups and diagnostics can contain local installation paths and original upstream code. Keep them outside the public repository. Never attach complete request bodies or chat rollouts to a public report. Use the synthetic tests to reproduce a problem.

For a security-sensitive report, use the repository owner's private reporting channel if available. Do not place credentials, user images, or private chat details in a public issue.

The source packaging check is an additional guard, not a general-purpose secret scanner. Review the staged files before publishing.
