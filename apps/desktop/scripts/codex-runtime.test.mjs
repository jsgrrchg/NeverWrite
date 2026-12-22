import test from "node:test";
import assert from "node:assert/strict";
import {
    platformPackages,
    validateCodexRuntime,
    codexRuntimePath,
    claudeHostTarget,
} from "./codex-runtime.mjs";
import { existsSync } from "node:fs";
test("select only the requested Codex native packages", () => {
    assert.deepEqual(platformPackages("universal-apple-darwin"), [
        "@openai/codex-darwin-arm64",
        "@openai/codex-darwin-x64",
    ]);
    assert.deepEqual(platformPackages("aarch64-pc-windows-msvc"), [
        "@openai/codex-win32-arm64",
    ]);
    assert.throws(() => platformPackages("unknown"));
});
const target = claudeHostTarget();
const root = codexRuntimePath(target);
test(
    "prepared Codex installation matches the target and lock",
    { skip: !existsSync(root) },
    async () => {
        await validateCodexRuntime(root, target, true);
        await assert.rejects(
            validateCodexRuntime(root, "universal-apple-darwin", true),
            /Stale/,
        );
    },
);

import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

for (const protocolVersion of [1, 2]) {
    test(
        "Codex negotiates ACP v" + protocolVersion,
        { skip: !existsSync(root), timeout: 15000 },
        async (t) => {
            const home = await mkdtemp(path.join(tmpdir(), "nw-acp-"));
            const proc = spawn(
                process.execPath,
                [path.join(root, "dist/index.js")],
                {
                    env: {
                        ...process.env,
                        CODEX_HOME: home,
                        CODEX_PATH: "",
                        OPENAI_API_KEY: "",
                        CODEX_API_KEY: "",
                    },
                    stdio: ["pipe", "pipe", "inherit"],
                },
            );
            t.after(async () => {
                proc.stdin.end();
                if (proc.exitCode === null) {
                    await new Promise((resolve) => {
                        const timeout = setTimeout(() => proc.kill(), 2000);
                        proc.once("exit", () => {
                            clearTimeout(timeout);
                            resolve();
                        });
                    });
                }
                await rm(home, { recursive: true, force: true, maxRetries: 3 });
            });
            const info = { name: "neverwrite", version: "test" };
            const params =
                protocolVersion === 1
                    ? {
                          protocolVersion,
                          clientInfo: info,
                          clientCapabilities: { subagents: {} },
                      }
                    : { protocolVersion, info, capabilities: {} };
            const lines = createInterface({ input: proc.stdout });
            proc.stdin.write(
                JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "initialize",
                    params,
                }) + "\n",
            );
            for await (const line of lines) {
                const message = JSON.parse(line);
                if (message.id !== 1) continue;
                assert.equal(
                    message.result?.protocolVersion,
                    protocolVersion,
                    JSON.stringify(message.error),
                );
                const methods = message.result.authMethods.map(
                    (m) => m.methodId ?? m.id,
                );
                assert.ok(
                    methods.includes("chat-gpt") && methods.includes("api-key"),
                );
                return;
            }
            assert.fail("Codex exited before initialize");
        },
    );
}
