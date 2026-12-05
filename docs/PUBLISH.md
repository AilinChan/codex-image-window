# Submitting to GitHub

The project is ready to be placed in a repository you own. No remote repository is embedded in its package metadata, and packaging does not publish anything.

1. Review `README.md`, `README.zh-CN.md`, `LICENSE`, and `NOTICE.md`.
2. Run the standalone, integration, and release checks described in the README.
3. Create an empty GitHub repository named `codex-image-window` under your own account.
4. In this project directory, initialize Git if needed, review the staged files, then commit and push.

```sh
git init -b main
git add .
git diff --cached --stat
git diff --cached --check
git commit -m "feat: package Codex image window extension"
git remote add origin git@github.com:YOUR_ACCOUNT/codex-image-window.git
git push -u origin main
```

Replace `YOUR_ACCOUNT` with your account name. If `.git` already exists, skip `git init`. If an `origin` remote already exists, inspect it before changing it. Keep generated `dist/`, `.local/`, runtime backups, and configuration out of Git; the supplied `.gitignore` covers them.

After CI has run successfully, create a release tag matching the version in `package.json` (for example, `v0.1.1`) and attach the corresponding ZIP and `.sha256` file from `dist/`. The checksummed ZIP is a portable source release, not a copy of the author's installed Codex profile. Keep previously published tags and assets intact when preparing a new version.

For a GitHub web upload, upload the **contents** of the project directory, including `.github/`, `.gitignore`, and `.gitattributes`. Do not upload the outer ZIP as a substitute for source files; the ZIP belongs in release assets.

Review any real-world bug report before posting it publicly. Remove tokens, local account paths, chat links, and document contents; a synthetic reproduction is preferable.
