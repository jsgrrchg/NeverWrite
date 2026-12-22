import assert from "node:assert/strict";
import os from "node:os";
import fs from "node:fs/promises";
import path from "node:path";
import { removeSmokeTempDirectory } from "./packaged-sidecar-isolation.mjs";
import { SidecarClient } from "./smoke-electron-ai-runtime.mjs";
import { startResponsesMock } from "./smoke-packaged-sidecar.mjs";

const marker = "neverwrite_native_codex_test";
const pending = Promise.withResolvers();
const mock = await startResponsesMock({
    marker,
    expectImage: false,
    allowContinuation: true,
    rejectRequest: (body) => JSON.stringify(body.input.at(-1)).includes("neverwrite-reject-turn"),
    holdRequest(body) {
        if (!JSON.stringify(body.input.at(-1)).includes("neverwrite-hold-for-cancel"))
            return false;
        pending.resolve();
        return true;
    },
    expectedToolOutput: (output) => output.includes(marker),
});
const root = await fs.mkdtemp(path.join(os.tmpdir(), "neverwrite-codex-v2-"));
const vaultPath = path.join(root, "workspace");
const home = path.join(root, "codex");
let client;
try {
    await fs.mkdir(vaultPath);
    await fs.mkdir(home);
    const savedLogin = JSON.stringify({
        OPENAI_API_KEY: "original-test-login",
    });
    const credentials = path.join(home, "auth.json");
    await fs.writeFile(credentials, savedLogin);
    await fs.mkdir(path.join(home, "prompts"));
    await fs.writeFile(
        path.join(home, "prompts", "test-codex.md"),
        "Run $TOPIC",
    );
    await fs.writeFile(
        path.join(home, "config.toml"),
        `model = "test-gpt-5.1-codex"
model_provider = "smoke"
cli_auth_credentials_store = "file"
[features]
plugins = false
[features.code_mode]
enabled = true
[model_providers.smoke]
name = "smoke"
base_url = "${mock.baseUrl}"
env_key = "NEVERWRITE_PACKAGING_SMOKE_API_KEY"
wire_api = "responses"
`,
    );
    client = new SidecarClient(
        process.env.NEVERWRITE_NATIVE_BACKEND_PATH ??
            path.resolve(
                import.meta.dirname,
                "../../../target/debug/neverwrite-native-backend" +
                    (process.platform === "win32" ? ".exe" : ""),
            ),
        root,
        {
            CODEX_HOME: home,
            CODEX_PATH: "",
            NEVERWRITE_CODEX_ACP_BIN: "",
            OPENAI_API_KEY: "neverwrite-test-key",
            APP_SERVER_LOGS: path.join(home, "sensitive-logs"),
            CODEX_API_KEY: "",
            NEVERWRITE_PACKAGING_SMOKE_API_KEY: "neverwrite-packaging-smoke",
        },
    );
    await client.invoke("start_open_vault", { path: vaultPath });
    const session = await client.invoke("ai_create_session", {
        input: { runtime_id: "codex-acp", additional_roots: null },
        vaultPath,
    });
    assert.equal(session.model_id, "test-gpt-5.1-codex");
    assert.equal(await fs.readFile(credentials, "utf8"), savedLogin);
    await assert.rejects(fs.stat(path.join(home, "sensitive-logs")), {
        code: "ENOENT",
    });
    async function runTurn(sessionId, content) {
        const cursor = client.eventCursor();
        await client.invoke("ai_send_message", {
            sessionId,
            content,
            attachments: [],
        });
        const result = await client.waitEventAfter(
            cursor,
            (e) =>
                e.eventName === "ai://session-error" ||
                (e.eventName === "ai://message-completed" &&
                    e.payload.session_id === sessionId &&
                    e.payload.turn_complete),
            "Codex idle",
            20000,
        );
        assert.equal(
            result.eventName,
            "ai://message-completed",
            JSON.stringify(result),
        );
        await client.waitEventAfter(
            cursor,
            (e) =>
                e.eventName === "ai://message-delta" &&
                e.payload.session_id === sessionId &&
                e.payload.delta.includes(marker),
            "Codex result",
        );
    }
    await runTurn(session.session_id, '/test-codex TOPIC="code mode"');
    assert.match(JSON.stringify(mock.requests[0].input), /Run code mode/);
    assert.equal(mock.requests.length, 2);
    const args = {
        input: {
            runtime_id: "codex-acp",
            session_id: session.session_id,
            additional_roots: null,
        },
        vaultPath,
    };
    const fork = await client.invoke("ai_fork_runtime_session", args);
    assert.notEqual(fork.session_id, session.session_id);
    assert.equal(fork.model_id, session.model_id);
    await runTurn(fork.session_id, "Continue the fork");
    await client.invoke("ai_delete_runtime_session", {
        sessionId: session.session_id,
    });
    const resumed = await client.invoke("ai_resume_runtime_session", args);
    assert.equal(resumed.session_id, session.session_id);
    assert.equal(resumed.model_id, session.model_id);
    await runTurn(resumed.session_id, "Continue the original");
    assert.equal(mock.requests.length, 4);
    const cursor = client.eventCursor();
    await client.invoke("ai_send_message", {
        sessionId: resumed.session_id,
        content: "neverwrite-hold-for-cancel",
        attachments: [],
    });
    await Promise.race([
        pending.promise,
        new Promise((_, reject) =>
            setTimeout(
                () =>
                    reject(
                        new Error(
                            "Codex did not start the cancellation fixture",
                        ),
                    ),
                15000,
            ).unref(),
        ),
    ]);
    await client.invoke("ai_cancel_turn", { sessionId: resumed.session_id });
    // Send immediately after the RPC returns, without waiting for a separate idle event.
    const nextCursor = client.eventCursor();
    await runTurn(resumed.session_id, "Continue immediately after stop");
    const stopped = await client.waitEventAfter(
        cursor,
        (event) =>
            event.eventName === "ai://message-completed" &&
            event.payload.session_id === resumed.session_id &&
            event.payload.turn_complete,
        "Codex cancellation",
        15000,
    );
    await client.waitNoEventAfter(nextCursor, (event) => event === stopped, "late cancellation", 0);
    const rejectionCursor = client.eventCursor();
    await client.invoke("ai_send_message", {
        sessionId: resumed.session_id,
        content: "neverwrite-reject-turn",
        attachments: [],
    });
    const rejection = await client.waitEventAfter(
        rejectionCursor,
        (event) =>
            event.payload.session_id === resumed.session_id &&
            (event.eventName === "ai://session-error" ||
                (event.eventName === "ai://message-completed" && event.payload.turn_complete)),
        "Codex provider failure",
        15000,
    );
    assert.equal(rejection.eventName, "ai://session-error", JSON.stringify(rejection));
    assert.match(rejection.payload.message, /Rejected test turn/);
    const loadStatus = async () =>
        (await client.invoke("ai_load_session", { sessionId: resumed.session_id })).status;
    assert.equal(await loadStatus(), "error");
    await runTurn(resumed.session_id, "Retry after the provider failure");
    assert.equal(await loadStatus(), "idle");

    // Codex continues a goal in turns that no prompt owns. Each one must finish.
    const goalCursor = client.eventCursor();
    await client.invoke("ai_send_message", {
        sessionId: resumed.session_id,
        content: "/goal Finish the test",
        attachments: [],
    });
    const goalTurns = new Set();
    await client.waitEventAfter(
        goalCursor,
        (event) => {
            if (event.eventName === "ai://message-completed" &&
                event.payload.session_id === resumed.session_id && event.payload.turn_complete)
                goalTurns.add(event.payload.message_id);
            return goalTurns.size >= 3;
        },
        "Codex goal continuations",
        15000,
    );
    await client.invoke("ai_cancel_turn", { sessionId: resumed.session_id });
    assert.equal(await loadStatus(), "idle");
    await client.invoke("ai_delete_runtime_session", {
        sessionId: resumed.session_id,
    });

    const keySetup = await client.invoke("ai_update_setup", {
        runtimeId: "codex-acp",
        input: {
            codex_api_key: {
                action: "set",
                value: "neverwrite-test-codex-key",
            },
        },
    });
    assert.equal(keySetup.auth_method, "codex-api-key");
    const keyed = await client.invoke("ai_create_session", {
        input: { runtime_id: "codex-acp", additional_roots: null },
        vaultPath,
    });
    await client.invoke("ai_delete_runtime_session", {
        sessionId: keyed.session_id,
    });
    await client.invoke("ai_logout", { runtimeId: "codex-acp", vaultPath });
    assert.equal(await fs.readFile(credentials, "utf8"), savedLogin);
    console.log(
        "Codex native session retained context after fork and resume and cancelled an active turn.",
    );
} finally {
    client?.dispose();
    await mock.close();
    await removeSmokeTempDirectory(root);
}
