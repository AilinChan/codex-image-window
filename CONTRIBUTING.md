# Contributing

Use Node.js 24 or later. No dependency installation is required to run the standalone tests.

```sh
npm test
npm run check:release
```

Changes to the policy, response observer, updater, patcher, or installer also require integration testing against the pinned CAM commit:

```sh
npm run test:integration -- --upstream "/path/to/context-attachment-manager"
```

Keep the public package independent from any installed user copy. Never use real conversations, user documents, images, account tokens, or private machine paths in fixtures, examples, logs, or issues. Integration fixtures must remain synthetic. Temporary validation outputs belong in `.local/`, which is ignored.

The copies under `tests/integration/` are placed at their original CAM test paths by the integration runner. The standalone response and patcher tests exercise the published `bundle/` directly; the updater test substitutes only the default data-directory lookup and always passes an explicit scratch directory. Integration testing exercises the real upstream import.

Do not expand matching rules merely to make a changed upstream version pass. Review the new transport and request-rewrite semantics, add regression tests, and update the compatibility target deliberately. Failures must preserve the original inputs and must not silently claim that images reached a model.

Pull requests should explain the concrete behavior change and relevant test results. Do not include runtime receipts or private validation reports in a PR description.
