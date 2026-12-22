# Codex ACP

Run `npm run codex:prepare` from apps/desktop. Use `-- --target universal-apple-darwin` for both macOS architectures. The adapter runs outside ASAR with the embedded Node executable. Its own CLI launcher selects the native package.

To upgrade, pin the adapter in this folder, run `npm install --ignore-scripts` here and review the lockfile including all six native tarballs. Update baseline.json with the resolved versions and normalized SHA-256 of the published entry and CLI launcher (LF endings, trim trailing whitespace, one final newline). Keep patches.json empty. Force a clean preparation and run `npm run test:codex-runtime` before packaging.

Build the debug sidecar with `cargo build -p neverwrite-native-backend` and run
`npm run codex:smoke` from `apps/desktop`. This starts the actual adapter and CLI
with a temporary Codex home and local Responses API fixture. It checks a tool
turn, idle notification, fork and resume without a live account.

## Testing an upgrade

From `apps/desktop`, point `old` at the extracted 0.8.16 release and `new` at
the staged application. For example, on Linux x64 run

```bash
old=/path/to/extracted/opt/NeverWrite/resources/native-backend
new=dist-electron-codex/linux-unpacked/resources/native-backend
node scripts/smoke-codex-desktop-upgrade.mjs --previous "$old" --current "$new"
node scripts/smoke-codex-runtime-upgrade.mjs \
  --previous "$old/binaries/codex-acp" \
  --current "$new/embedded/codex-acp/dist/index.js"
```

Both scripts create temporary data. The first uses the old backend to save
a custom executable path and four nested chats, then checks the settings,
models, messages and parent links after upgrade and rollback. The second
requires the old Code Mode host beside the old adapter. It checks session
loading, resume, rollback, re-upgrade and paginated history against a local
Responses fixture. Verify live authentication separately with a test account.

For manual upgrade tests, copy both the application data and Codex home into isolated
directories before starting either version. Keep a pristine copy for rollback.
Run the previous release against a fresh copy of the pre-upgrade snapshot.
Restoring that snapshot excludes conversations and edits made after the backup.
