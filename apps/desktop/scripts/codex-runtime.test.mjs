import test from "node:test";
import assert from "node:assert/strict";
import {platformPackages, validateCodexRuntime, codexRuntimePath, claudeHostTarget} from "./codex-runtime.mjs";
import {existsSync} from "node:fs";
test("select only the requested Codex native packages", () => {
    assert.deepEqual(platformPackages("universal-apple-darwin"), ["@openai/codex-darwin-arm64", "@openai/codex-darwin-x64"]);
    assert.deepEqual(platformPackages("aarch64-pc-windows-msvc"), ["@openai/codex-win32-arm64"]);
    assert.throws(() => platformPackages("unknown"));
});
const target = claudeHostTarget();
const root = codexRuntimePath(target);
test("prepared Codex installation matches the target and lock", {skip: !existsSync(root)}, async () => {
    await validateCodexRuntime(root, target, true);
    await assert.rejects(validateCodexRuntime(root, "universal-apple-darwin", true), /Stale/);
});
