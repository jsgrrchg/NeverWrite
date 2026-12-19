# Codex ACP

Run `npm run codex:prepare` from apps/desktop. Use `-- --target universal-apple-darwin` for both macOS architectures. The adapter runs outside ASAR with the embedded Node executable. Its own CLI launcher selects the native package.

To upgrade, pin the adapter in this folder, run `npm install --ignore-scripts` here and review the lockfile including all six native tarballs. Update baseline.json with the resolved versions and normalized SHA-256 of the published entry and CLI launcher (LF endings, trim trailing whitespace, one final newline). Keep patches.json empty. Force a clean preparation and run `npm run test:codex-runtime` before packaging.
