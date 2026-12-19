# Codex ACP

Run `npm run codex:prepare` from apps/desktop. Use `-- --target universal-apple-darwin` for both macOS architectures. The adapter runs outside ASAR with the embedded Node executable. Its own CLI launcher selects the native package.

To upgrade, pin the adapter in this folder, run `npm install --ignore-scripts` here and review the lockfile including all six native tarballs. Update baseline.json with the resolved versions and normalized SHA-256 of the published entry and CLI launcher (LF endings, trim trailing whitespace, one final newline). Keep patches.json empty. Force a clean preparation and run `npm run test:codex-runtime` before packaging.

Build the debug sidecar with `cargo build -p neverwrite-native-backend` and run
`npm run codex:smoke` from `apps/desktop`. This starts the actual adapter and CLI
with a temporary Codex home and local Responses API fixture. It checks a tool
turn, idle notification, fork and resume without a live account.

For upgrade tests, copy both the application data and Codex home into isolated
directories before starting either version. Keep a pristine copy for rollback.
Run the previous release against a fresh copy of the pre-upgrade snapshot.
Restoring that snapshot excludes conversations and edits made after the backup.
