import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

import { minimalHistory, SidecarClient } from "./smoke-electron-ai-runtime.mjs";

const { values } = parseArgs({
    options: { previous: { type: "string" }, current: { type: "string" } },
});
assert(
    values.previous && values.current,
    "Supply --previous and --current native-backend directories",
);
const previous = path.resolve(values.previous);
const current = path.resolve(values.current);
assert.notEqual(previous, current);
const suffix = process.platform === "win32" ? ".exe" : "";
const customPath = path.join(previous, "binaries", "codex-acp" + suffix);
await fs.access(customPath);

const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "neverwrite desktop upgrade "),
);
const vaultPath = path.join(root, "vault");
const home = path.join(root, "codex");
const original = path.join(root, "original");
const migrated = path.join(root, "migrated");
const restored = path.join(root, "restored");
const runtimeId = "codex-acp";
const chats = [
    ["root", null],
    ["left", "root"],
    ["right", "root"],
    ["leaf", "left"],
];

async function checkDesktop(resources, appData, seed = false) {
    const client = new SidecarClient(
        path.join(resources, "neverwrite-native-backend" + suffix),
        appData,
        {
            NEVERWRITE_ELECTRON_ACP_RESOURCE_DIR: resources,
            NEVERWRITE_CODEX_ACP_BIN: "",
            NEVERWRITE_AI_SECRET_STORE: "memory",
            CODEX_HOME: home,
            HOME: root,
            USERPROFILE: root,
            OPENAI_API_KEY: "",
            CODEX_API_KEY: "",
        },
    );
    try {
        await client.invoke("start_open_vault", { path: vaultPath });
        if (seed) {
            await client.invoke("ai_update_setup", {
                runtimeId,
                input: { custom_binary_path: customPath },
            });
            for (const [id, parent] of chats) {
                await client.invoke("ai_save_session_history", {
                    vaultPath,
                    history: {
                        ...minimalHistory(id),
                        runtime_session_id: id,
                        parent_session_id: parent,
                        model_id: "test-codex",
                    },
                });
            }
        }
        const setup = await client.invoke("ai_get_setup_status", { runtimeId });
        assert.equal(setup.has_custom_binary_path, true);
        assert.equal(setup.binary_path, customPath);
        const histories = await client.invoke("ai_load_session_histories", {
            vaultPath,
            includeMessages: true,
        });
        assert.equal(histories.length, chats.length);
        for (const [id, parent] of chats) {
            const history = histories.find((item) => item.session_id === id);
            assert.equal(history.runtime_id, runtimeId);
            assert.equal(history.parent_session_id ?? null, parent);
            assert.equal(history.model_id, "test-codex");
            assert.deepEqual(
                history.messages.map((item) => item.content),
                minimalHistory(id).messages.map((item) => item.content),
            );
        }
    } finally {
        client.dispose();
    }
}

try {
    for (const dir of [home, vaultPath, original]) await fs.mkdir(dir);
    await checkDesktop(previous, original, true);
    await fs.cp(original, migrated, { recursive: true });
    await fs.cp(original, restored, { recursive: true });
    await checkDesktop(current, migrated);
    await checkDesktop(previous, restored);
    console.log(
        "Desktop upgrade and rollback preserved the Codex executable override, models, nested sessions and messages.",
    );
} finally {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
}
