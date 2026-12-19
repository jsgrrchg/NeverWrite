import { spawn } from "node:child_process";
import { rejects } from "node:assert/strict";
import { createInterface } from "node:readline";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const desktopRoot = path.resolve(import.meta.dirname, "..");
const workspaceRoot = path.resolve(desktopRoot, "..", "..");
const sidecarName =
  process.platform === "win32"
    ? "neverwrite-native-backend.exe"
    : "neverwrite-native-backend";
const defaultSidecar = path.join(workspaceRoot, "target", "debug", sidecarName);
const sidecarPath =
  process.env.NEVERWRITE_NATIVE_BACKEND_PATH?.trim() || defaultSidecar;

export class SidecarClient {
  #child;
  #nextId = 1;
  #pending = new Map();
  #events = [];
  #eventWaiters = [];
  #stderr = "";

  constructor(executablePath, appDataDir, environment = {}) {
    this.#child = spawn(executablePath, [], {
      cwd: desktopRoot,
      env: {
        ...process.env,
        ...environment,
        NEVERWRITE_APP_DATA_DIR: appDataDir,
        // Headless Linux CI does not provide a desktop keyring service. The
        // smoke test opts into process-memory secrets while production remains
        // backed by OS secure storage.
        NEVERWRITE_AI_SECRET_STORE:
          process.env.NEVERWRITE_AI_SECRET_STORE?.trim() || "memory",
        NEVERWRITE_CUSTOM_ACP_TEST_SECRET: "must-not-reach-custom-runtime",
        CUSTOM_ACP_INHERITED_ONLY: "must-not-be-inherited",
        // Grok smoke scenarios use only the fixture key or simulated CLI login.
        XAI_API_KEY: "",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    createInterface({ input: this.#child.stdout }).on("line", (line) => {
      this.#handleLine(line);
    });
    this.#child.stderr.on("data", (chunk) => {
      this.#stderr += String(chunk);
    });
    this.#child.on("exit", (code, signal) => {
      const error = new Error(
        `Sidecar exited early (${code ?? signal ?? "unknown"}).\n${this.#stderr}`,
      );
      for (const pending of this.#pending.values()) pending.reject(error);
      this.#pending.clear();
    });
  }

  async invoke(command, args = {}) {
    const id = this.#nextId++;
    const payload = JSON.stringify({ id, command, args });
    const result = new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
    });
    this.#child.stdin.write(`${payload}\n`);
    return await withTimeout(result, 5_000, `Timed out waiting for ${command}`);
  }

  eventCursor() {
    return this.#events.length;
  }

  async waitEventAfter(cursor, predicate, label, timeoutMs = 5_000) {
    const existing = this.#events.slice(cursor).find(predicate);
    if (existing) return existing;

    return await withTimeout(
      new Promise((resolve) => {
        this.#eventWaiters.push({
          predicate: (event) =>
            this.#events.indexOf(event) >= cursor && predicate(event),
          resolve,
        });
      }),
      timeoutMs,
      `Timed out waiting for event: ${label}`,
    );
  }

  async waitNoEventAfter(cursor, predicate, label, timeoutMs = 250) {
    await new Promise((resolve) => setTimeout(resolve, timeoutMs));
    const existing = this.#events.slice(cursor).find(predicate);
    assert(!existing, `Unexpected event: ${label}`);
  }

  dispose() {
    this.#child.stdin.end();
    this.#child.kill("SIGTERM");
  }

  #handleLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      throw new Error(`Malformed sidecar line: ${line}`);
    }

    if (message.type === "event") {
      this.#events.push(message);
      const remaining = [];
      for (const waiter of this.#eventWaiters) {
        if (waiter.predicate(message)) {
          waiter.resolve(message);
        } else {
          remaining.push(waiter);
        }
      }
      this.#eventWaiters = remaining;
      return;
    }

    const pending = this.#pending.get(Number(message.id));
    if (!pending) return;
    this.#pending.delete(Number(message.id));
    if (message.ok === true) {
      pending.resolve(message.result);
    } else {
      pending.reject(new Error(message.error || "Sidecar request failed"));
    }
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function withTimeout(promise, timeoutMs, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function isAiEvent(eventName) {
  return (event) => event.eventName === eventName;
}

export function minimalHistory(sessionId) {
  return {
    version: 1,
    session_id: sessionId,
    runtime_id: "codex-acp",
    model_id: "auto",
    mode_id: "default",
    created_at: Date.now(),
    updated_at: Date.now(),
    start_index: 0,
    message_count: 2,
    title: "Smoke prompt",
    custom_title: null,
    preview: "Smoke reply",
    messages: [
      {
        id: "user:1",
        role: "user",
        kind: "text",
        content: "Smoke prompt",
        timestamp: Date.now(),
      },
      {
        id: "assistant:1",
        role: "assistant",
        kind: "text",
        content: "Smoke reply with searchable runtime text",
        timestamp: Date.now(),
      },
    ],
  };
}

async function writeFixtureVault(vaultPath) {
  await fs.mkdir(path.join(vaultPath, "Notes"), { recursive: true });
  await fs.mkdir(path.join(vaultPath, "Files"), { recursive: true });
  await fs.writeFile(path.join(vaultPath, "Notes", "A.md"), "# Alpha\n");
  await fs.writeFile(
    path.join(vaultPath, "Files", "context.txt"),
    "Context file",
  );
}

async function writeFakeAcpRuntime(runtimeDir) {
  const runtimePath = path.join(
    runtimeDir,
    process.platform === "win32" ? "fake-acp.cmd" : "fake-acp",
  );
  const script =
    process.platform === "win32"
      ? `@echo off\r\nnode "%~dp0\\fake-acp.mjs"\r\n`
      : `#!/usr/bin/env node\nimport "./fake-acp.mjs";\n`;
  const modulePath = path.join(runtimeDir, "fake-acp.mjs");
  const requestLogPath = path.join(runtimeDir, "fake-acp-requests.jsonl");
  const providerFailurePath = path.join(
    runtimeDir,
    "fake-acp-provider-failure.txt",
  );
  await fs.writeFile(runtimePath, script);
  await fs.writeFile(
    modulePath,
    `
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const sessionId = process.env.FAKE_ACP_SESSION_ID ?? "fake-electron-acp-session";
const requestLogPath = ${JSON.stringify(requestLogPath)};
const providerFailurePath = ${JSON.stringify(providerFailurePath)};
const continuation = process.env.FAKE_ACP_CONTINUATION ?? "none";
const customCapturePath = process.env.CUSTOM_ACP_CAPTURE_FILE;
const interactive = process.env.FAKE_ACP_INTERACTIVE === "true";
if (process.env.FAKE_ACP_EXIT_EARLY === "true") process.exit(17);
if (customCapturePath) {
  writeFileSync(customCapturePath, JSON.stringify({
    argv: process.argv.slice(2),
    env: process.env,
    pid: process.pid
  }));
}
function send(message) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
}
function result(id, value) {
  send({ id, result: value });
}
function option(id, name) {
  return { value: id, name };
}
function configOptions(mode = "default") {
  return [
    {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: mode,
      options: [option("default", "Default"), option("review", "Review")]
    },
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "auto",
      options: [option("auto", "Auto")]
    }
  ];
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  appendFileSync(requestLogPath, JSON.stringify(message) + "\\n");
  if (message.method === "initialize") {
    if (process.env.FAKE_ACP_INVALID_HANDSHAKE === "true") {
      result(message.id, "invalid initialize response");
      return;
    }
    const providerFailure = readFileSync(providerFailurePath, "utf8").trim();
    const agentCapabilities = providerFailure === "no-capability" ? {} : { providers: {} };
    if (continuation === "resume") {
      agentCapabilities.sessionCapabilities = { resume: {} };
    } else if (continuation === "load") {
      agentCapabilities.loadSession = true;
    }
    result(message.id, {
      protocolVersion: 1,
      agentCapabilities,
      agentInfo: { name: "fake-electron-acp", title: "Fake Electron ACP", version: "0.0.0" }
    });
    return;
  }
  if (message.method === "providers/list") {
    if (readFileSync(providerFailurePath, "utf8").trim() === "list-method-not-found") {
      send({ id: message.id, error: { code: -32601, message: "Method not found" } });
      return;
    }
    result(message.id, {
      providers: [{
        providerId: "main",
        supported: ["anthropic", "bedrock", "vertex"],
        required: false,
        current: null
      }]
    });
    return;
  }
  if (message.method === "providers/set") {
    if (readFileSync(providerFailurePath, "utf8").trim() === "set-invalid-params") {
      send({
        id: message.id,
        error: {
          code: -32602,
          message: "Invalid provider configuration",
          data: message.params
        }
      });
      return;
    }
    result(message.id, {});
    return;
  }
  if (message.method === "session/new") {
    result(message.id, {
      sessionId,
      models: {
        currentModelId: "auto",
        availableModels: [{ modelId: "auto", name: "Auto" }]
      },
      modes: {
        currentModeId: "default",
        availableModes: [
          { id: "default", name: "Default" },
          { id: "review", name: "Review" }
        ]
      },
      configOptions: configOptions()
    });
    return;
  }
  if (message.method === "session/resume") {
    result(message.id, { configOptions: configOptions() });
    return;
  }
  if (message.method === "session/load") {
    result(message.id, {
      modes: {
        currentModeId: "default",
        availableModes: [
          { id: "default", name: "Default" },
          { id: "review", name: "Review" }
        ]
      },
      configOptions: configOptions()
    });
    return;
  }
  if (message.method === "session/set_model" || message.method === "session/set_mode") {
    result(message.id, {});
    return;
  }
  if (message.method === "session/set_config_option") {
    result(message.id, { configOptions: configOptions(message.params?.value?.value ?? "default") });
    return;
  }
  if (message.method === "session/prompt") {
    if (interactive) {
      send({
        method: "session/update",
        params: {
          sessionId: message.params.sessionId,
          update: {
            sessionUpdate: "config_option_update",
            configOptions: configOptions("review")
          }
        }
      });
      send({
        method: "session/update",
        params: {
          sessionId: message.params.sessionId,
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands: [{
              name: "inspect",
              description: "Inspect the custom runtime",
              input: { hint: "target" }
            }]
          }
        }
      });
      send({
        method: "session/update",
        params: {
          sessionId: message.params.sessionId,
          update: { sessionUpdate: "usage_update", used: 123, size: 456 }
        }
      });
      send({
        id: "fake-permission-request",
        method: "session/request_permission",
        params: {
          sessionId: message.params.sessionId,
          toolCall: {
            toolCallId: "tool-permission-1",
            title: "Allow reversible edit",
            kind: "edit",
            status: "pending",
            rawInput: { file_path: "Notes/A.md", content: "# Alpha changed\\n" },
            locations: [{ path: "Notes/A.md" }]
          },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }]
        }
      });
      send({
        id: "fake-user-input-request",
        method: "elicitation/create",
        params: {
          mode: "form",
          sessionId: message.params.sessionId,
          message: "Confirm the custom runtime input",
          requestedSchema: {
            type: "object",
            properties: {
              answer: { type: "string", title: "Answer" }
            },
            required: ["answer"]
          }
        }
      });
    }
    send({
      method: "session/update",
      params: {
        sessionId: message.params.sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tool-edit-1",
          title: "Edit Notes/A.md",
          kind: "edit",
          status: "completed",
          content: [
            {
              type: "diff",
              path: "Notes/A.md",
              oldText: "# Alpha\\n",
              newText: "# Alpha changed\\n"
            }
          ],
          locations: [{ path: "Notes/A.md" }]
        }
      }
    });
    send({
      method: "session/update",
      params: {
        sessionId: message.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Smoke reply with real ACP stream" }
        }
      }
    });
    result(message.id, { stopReason: "end_turn" });
    return;
  }
  if (message.method === "session/cancel") return;
  send({
    id: message.id,
    error: { code: -32601, message: "Method not found" }
  });
});
`.trimStart(),
  );
  await fs.writeFile(providerFailurePath, "");
  await fs.chmod(runtimePath, 0o755).catch(() => {});
  return { runtimePath, modulePath, requestLogPath, providerFailurePath };
}

async function readRequestLog(requestLogPath) {
  const encoded = await fs.readFile(requestLogPath, "utf8").catch(() => "");
  return encoded
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function waitForProcessExit(pid, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") return;
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Custom ACP process ${pid} did not exit`);
}

async function writeFakeGrokAcpRuntime(runtimeDir) {
  const runtimePath = path.join(
    runtimeDir,
    process.platform === "win32" ? "fake-grok-acp.cmd" : "fake-grok-acp",
  );
  const script =
    process.platform === "win32"
      ? `@echo off\r\nnode "%~dp0\\fake-grok-acp.mjs"\r\n`
      : `#!/usr/bin/env node\nimport "./fake-grok-acp.mjs";\n`;
  const modulePath = path.join(runtimeDir, "fake-grok-acp.mjs");
  const requestLogPath = path.join(runtimeDir, "fake-grok-requests.jsonl");
  const configPath = path.join(runtimeDir, "fake-grok-config.json");
  await fs.writeFile(requestLogPath, "");
  await fs.writeFile(configPath, "{}");
  await fs.writeFile(runtimePath, script);
  await fs.writeFile(
    modulePath,
    `
import { createInterface } from "node:readline";
import { appendFileSync, readFileSync } from "node:fs";

const requestLogPath = ${JSON.stringify(requestLogPath)};
const config = JSON.parse(readFileSync(${JSON.stringify(configPath)}, "utf8"));
const sessionId = config.sessionId ?? "fake-grok-acp-session";
let authenticated = false;
let authenticatedMethod = null;
let model = "grok-build";
let pendingPrompt = null;
function configOptions() {
  return [{
    id: "model", name: "Model", category: "model", type: "select",
    currentValue: model,
    options: [
      { value: "grok-build", name: "Grok Build" },
      { value: "grok-fast", name: "Grok Fast" }
    ]
  }];
}
function log(method, params) {
  appendFileSync(requestLogPath, JSON.stringify({ method, params }) + "\\n");
}

function send(message) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
}
function result(id, value) {
  send({ id, result: value });
}
function fail(id, message) {
  send({ id, error: { code: -32000, message } });
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  log(message.method ?? "client/response", message.method === "authenticate"
    ? { methodId: message.params.methodId, headless: message.params._meta?.headless,
        hasApiKey: Boolean(process.env.XAI_API_KEY) }
    : message.params ?? message.result);
  if (message.id === "grok-permission" && !message.method) {
    if (message.result?.outcome?.optionId !== "allow") {
      fail(pendingPrompt, "permission was not granted");
    } else {
      result(pendingPrompt, { stopReason: "end_turn" });
    }
    pendingPrompt = null;
    return;
  }
  if (message.method === "initialize") {
    if (message.params.protocolVersion !== 1) {
      fail(message.id, "Grok requires ACP wire protocol v1");
      return;
    }
    result(message.id, {
      protocolVersion: 1,
      agentCapabilities: {},
      agentInfo: { name: "fake-grok-acp", title: "Fake Grok ACP", version: "0.0.0" },
      _meta: { modelState: { currentModelId: "obsolete-initialize-model",
        availableModels: [{ modelId: "obsolete-initialize-model", name: "Obsolete" }] } },
      authMethods: config.missingAuthMethod ? [] : [
        { id: "cached_token", name: "Cached token" },
        { id: "xai.api_key", name: "xAI API key" }
      ]
    });
    return;
  }
  if (message.method === "authenticate") {
    const methodId = message.params?.methodId;
    if (config.authFailure) {
      fail(message.id, "Invalid API key");
      return;
    }
    if (methodId !== "cached_token" && methodId !== "xai.api_key") {
      fail(message.id, "unsupported auth method");
      return;
    }
    authenticated = true;
    authenticatedMethod = methodId;
    result(message.id, {});
    return;
  }
  if (message.method === "session/new") {
    if (!authenticated) {
      fail(message.id, "authentication required before session/new");
      return;
    }
    result(message.id, {
      sessionId,
      ...(config.modern ? { configOptions: configOptions() } : {}),
      models: {
        currentModelId: "obsolete-session-model",
        availableModels: [
          { modelId: "grok-composer-2.5-fast", name: "Composer 2.5" },
          { modelId: "grok-build", name: "Grok Build" }
        ]
      }
    });
    return;
  }
  if (message.method === "session/set_model") {
    fail(message.id, "legacy model RPC must never be called");
    return;
  }
  if (message.method === "session/set_config_option") {
    if (!config.modern || message.params.configId !== "model") {
      fail(message.id, "config option was not advertised");
      return;
    }
    const value = message.params.value;
    if (value !== "grok-build" && value !== "grok-fast") {
      fail(message.id, "unsupported model");
      return;
    }
    model = value;
    result(message.id, { configOptions: configOptions() });
    return;
  }
  if (message.method === "session/prompt") {
    if (!authenticated) {
      fail(message.id, "authentication required before session/prompt");
      return;
    }
    const text = message.params.prompt.map((block) => block.text ?? "").join(" ");
    if (text.includes("WAIT_FOR_CANCEL")) {
      pendingPrompt = message.id;
      send({ method: "session/update", params: { sessionId, update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Waiting for cancel" }
      } } });
      return;
    }
    if (text.includes("ASK_PERMISSION")) {
      pendingPrompt = message.id;
      send({ id: "grok-permission", method: "session/request_permission", params: {
        sessionId,
        toolCall: { toolCallId: "grok-permission-tool", title: "Allow Grok edit",
          kind: "edit", status: "pending",
          rawInput: { file_path: "Notes/A.md", content: "# Grok permitted edit\\n" },
          locations: [{ path: "Notes/A.md" }] },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }]
      } });
      return;
    }
    send({
      method: "session/update",
      params: {
        sessionId: message.params.sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "grok-tool-edit-1",
          title: "Edit Notes/A.md with Grok",
          kind: "edit",
          status: "completed",
          content: [
            {
              type: "diff",
              path: "Notes/A.md",
              oldText: "# Alpha\\n",
              newText: "# Alpha from Grok\\n"
            }
          ],
          locations: [{ path: "Notes/A.md" }]
        }
      }
    });
    send({
      method: "session/update",
      params: {
        sessionId: message.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Fake Grok reply via " + authenticatedMethod }
        }
      }
    });
    result(message.id, { stopReason: "end_turn" });
    return;
  }
  if (message.method === "session/cancel") {
    if (pendingPrompt !== null) result(pendingPrompt, { stopReason: "cancelled" });
    pendingPrompt = null;
    return;
  }
  send({
    id: message.id,
    error: { code: -32601, message: "Method not found" }
  });
});
`.trimStart(),
  );
  await fs.chmod(runtimePath, 0o755).catch(() => {});
  return { runtimePath, requestLogPath, configPath };
}

async function main() {
  await fs.access(sidecarPath).catch(() => {
    throw new Error(
      `Missing sidecar binary at ${sidecarPath}. Run npm run electron:sidecar:build first.`,
    );
  });

  const vaultPath = await fs.mkdtemp(path.join(os.tmpdir(), "neverwrite-ai-"));
  const appDataDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "neverwrite-ai-app-data-"),
  );
  const runtimeDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "neverwrite-fake-acp-"),
  );
  const {
    runtimePath: fakeAcpPath,
    modulePath: fakeAcpModulePath,
    requestLogPath: fakeAcpRequestLogPath,
    providerFailurePath: fakeAcpProviderFailurePath,
  } = await writeFakeAcpRuntime(runtimeDir);
  const {
    runtimePath: fakeGrokAcpPath,
    requestLogPath: fakeGrokRequestLogPath,
    configPath: fakeGrokConfigPath,
  } = await writeFakeGrokAcpRuntime(runtimeDir);
  await writeFixtureVault(vaultPath);
  const client = new SidecarClient(sidecarPath, appDataDir);

  try {
    await client.invoke("start_open_vault", { path: vaultPath });

    const runtimes = await client.invoke("ai_list_runtimes");
    for (const runtimeId of [
      "codex-acp",
      "claude-acp",
      "grok-acp",
      "kilo-acp",
      "opencode-acp",
    ]) {
      assert(
        runtimes.some((runtime) => runtime.runtime.id === runtimeId),
        `${runtimeId} runtime descriptor missing`,
      );
    }

    const customCapturePath = path.join(runtimeDir, "custom-acp-capture.json");
    const customShellMarkerPath = path.join(runtimeDir, "shell-must-not-run");
    const customDefinitionInput = {
      displayName: "Smoke custom ACP",
      command: process.execPath,
      args: [
        fakeAcpModulePath,
        "--literal-argument",
        `; touch ${customShellMarkerPath}`,
      ],
      env: {
        AGENT_COLOR: "blue",
        CUSTOM_ACP_CAPTURE_FILE: customCapturePath,
        FAKE_ACP_CONTINUATION: "resume",
        FAKE_ACP_INTERACTIVE: "true",
        FAKE_ACP_SESSION_ID: "fake-custom-resume-session",
      },
      authMode: "external",
    };
    const customDefinition = await client.invoke("ai_create_custom_runtime", {
      input: customDefinitionInput,
    });
    assert(
      customDefinition.id.startsWith("custom:") &&
        customDefinition.revision === 1 &&
        customDefinition.launchFingerprint.length === 64,
      "custom runtime definition should have stable launch identity",
    );
    const runtimesWithCustom = await client.invoke("ai_list_runtimes");
    const customDescriptor = runtimesWithCustom.find(
      (runtime) => runtime.runtime.id === customDefinition.id,
    );
    assert(customDescriptor, "custom runtime descriptor missing");
    assert(
      customDescriptor.runtime.capabilities.join(",") === "create_session",
      "custom runtime descriptor should advertise conservative capabilities",
    );
    const customSetup = await client.invoke("ai_get_setup_status", {
      runtimeId: customDefinition.id,
    });
    assert(
      customSetup.binary_ready === true &&
        customSetup.auth_ready === true &&
        customSetup.auth_method === "external" &&
        customSetup.auth_methods.length === 0,
      "custom runtime setup should use executable readiness and external auth",
    );

    await fs.writeFile(fakeAcpRequestLogPath, "");
    let cursor = client.eventCursor();
    const customSession = await client.invoke("ai_create_session", {
      input: {
        runtime_id: customDefinition.id,
        additional_roots: null,
      },
      vaultPath,
    });
    assert(customSession.status === "idle", "custom session should start idle");
    await client.waitEventAfter(
      cursor,
      (event) =>
        event.eventName === "ai://runtime-connection" &&
        event.payload?.runtime_id === customDefinition.id &&
        event.payload?.status === "ready",
      "custom runtime ready after session create",
    );
    const customRequests = await readRequestLog(fakeAcpRequestLogPath);
    assert(
      customRequests.map((request) => request.method).join(",") ===
        "initialize,session/new",
      "custom runtime should use current ACP without provider or auth handshakes",
    );
    const customCapture = JSON.parse(
      await fs.readFile(customCapturePath, "utf8"),
    );
    assert(
      customCapture.argv.join("|") ===
        `--literal-argument|; touch ${customShellMarkerPath}`,
      "custom arguments must be passed literally without a shell",
    );
    assert(
      !(await fs.stat(customShellMarkerPath).catch(() => null)),
      "custom arguments must never be evaluated as shell syntax",
    );
    assert(
      customCapture.env.AGENT_COLOR === "blue" &&
        customCapture.env.CUSTOM_ACP_CAPTURE_FILE === customCapturePath,
      "configured custom environment should reach only its runtime",
    );
    const resolvedNodeDir = path.dirname(await fs.realpath(process.execPath));
    const capturedRuntimePath = customCapture.env.PATH.split(path.delimiter);
    assert(
      (customCapture.env.HOME === process.env.HOME ||
        customCapture.env.USERPROFILE === process.env.USERPROFILE) &&
        capturedRuntimePath.includes(resolvedNodeDir),
      "custom runtime should receive safe platform environment and a controlled PATH",
    );
    assert(
      customCapture.env.NEVERWRITE_CUSTOM_ACP_TEST_SECRET === undefined &&
        customCapture.env.CUSTOM_ACP_INHERITED_ONLY === undefined &&
        customCapture.env.NEVERWRITE_AI_SECRET_STORE === undefined &&
        customCapture.env.CODEX_API_KEY === undefined &&
        customCapture.env.OPENAI_API_KEY === undefined,
      "custom runtime must not inherit sidecar or provider secrets",
    );
    const allowedCustomEnv = new Set([
      "APPDATA",
      "HOME",
      "LANG",
      "LC_ALL",
      "LOCALAPPDATA",
      "SystemRoot",
      "TEMP",
      "TMP",
      "TMPDIR",
      "USERPROFILE",
      "XDG_CACHE_HOME",
      "XDG_CONFIG_HOME",
      "XDG_DATA_HOME",
      "PATHEXT",
      "PATH",
      "AGENT_COLOR",
      "CUSTOM_ACP_CAPTURE_FILE",
      "FAKE_ACP_CONTINUATION",
      "FAKE_ACP_INTERACTIVE",
      "FAKE_ACP_SESSION_ID",
      // macOS injects this process-local locale hint after spawn even when the
      // parent uses env_clear(); it is not inherited from the sidecar payload.
      "__CF_USER_TEXT_ENCODING",
    ]);
    const unexpectedCustomEnv = Object.keys(customCapture.env).filter(
      (key) => !allowedCustomEnv.has(key),
    );
    assert(
      unexpectedCustomEnv.length === 0,
      `custom runtime inherited environment keys outside the allowlist: ${unexpectedCustomEnv.join(", ")}`,
    );

    cursor = client.eventCursor();
    await client.invoke("ai_send_message", {
      sessionId: customSession.session_id,
      content: "Exercise custom ACP events.",
      attachments: [],
    });
    const customCommands = await client.waitEventAfter(
      cursor,
      (event) =>
        event.eventName === "ai://available-commands-updated" &&
        event.payload?.session_id === customSession.session_id,
      "custom ACP slash commands",
    );
    assert(
      customCommands.payload?.commands?.[0]?.label === "/inspect",
      "custom ACP slash commands should update the owning session",
    );
    const customUsage = await client.waitEventAfter(
      cursor,
      (event) =>
        event.eventName === "ai://token-usage" &&
        event.payload?.session_id === customSession.session_id,
      "custom ACP token usage",
    );
    assert(
      customUsage.payload?.used === 123 && customUsage.payload?.size === 456,
      "custom ACP usage should update the owning session",
    );
    const customSessionAfterUpdates = await client.invoke("ai_load_session", {
      sessionId: customSession.session_id,
    });
    assert(
      customSessionAfterUpdates.config_options?.some(
        (option) => option.id === "mode" && option.value === "review",
      ),
      "custom ACP config updates should update the owning session",
    );
    const permission = await client.waitEventAfter(
      cursor,
      (event) =>
        event.eventName === "ai://permission-request" &&
        event.payload?.session_id === customSession.session_id,
      "custom ACP permission request",
    );
    assert(
      permission.payload?.diffs?.[0]?.reversible === true,
      "custom ACP permission diffs should be reversible",
    );
    const userInput = await client.waitEventAfter(
      cursor,
      (event) =>
        event.eventName === "ai://user-input-request" &&
        event.payload?.session_id === customSession.session_id,
      "custom ACP user input request",
    );
    await client.invoke("ai_respond_permission", {
      input: {
        session_id: customSession.session_id,
        request_id: permission.payload.request_id,
        option_id: "allow",
      },
    });
    await client.invoke("ai_respond_user_input", {
      input: {
        session_id: customSession.session_id,
        request_id: userInput.payload.request_id,
        answers: { answer: ["confirmed"] },
        action: "accept",
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    await fs.writeFile(fakeAcpRequestLogPath, "");
    const resumedCustomSession = await client.invoke(
      "ai_continue_custom_runtime_session",
      {
        input: {
          runtime_id: customDefinition.id,
          runtime_session_id: customSession.session_id,
          runtime_launch_fingerprint: customDefinition.launchFingerprint,
          continuation_strategy: "resume",
          confirmed_launch_fingerprint: null,
          additional_roots: null,
        },
        vaultPath,
      },
    );
    assert(
      resumedCustomSession.status === "connected" &&
        resumedCustomSession.session.session_id === customSession.session_id,
      "custom resume continuation should reconnect the persisted ACP session",
    );
    const resumeRequests = await readRequestLog(fakeAcpRequestLogPath);
    assert(
      resumeRequests.map((request) => request.method).join(",") ===
        "initialize,session/resume",
      "a custom runtime advertising resume must receive session/resume",
    );

    const secondCapturePath = path.join(
      runtimeDir,
      "second-custom-acp-capture.json",
    );
    const secondDefinition = await client.invoke("ai_create_custom_runtime", {
      input: {
        displayName: "Second smoke custom ACP",
        command: process.execPath,
        args: [fakeAcpModulePath, "--second-runtime"],
        env: {
          SECOND_ONLY: "green",
          CUSTOM_ACP_CAPTURE_FILE: secondCapturePath,
          FAKE_ACP_CONTINUATION: "load",
          FAKE_ACP_SESSION_ID: "fake-custom-load-session",
        },
        authMode: "external",
      },
    });
    const secondCustomSession = await client.invoke("ai_create_session", {
      input: {
        runtime_id: secondDefinition.id,
        additional_roots: null,
      },
      vaultPath,
    });
    const secondCapture = JSON.parse(
      await fs.readFile(secondCapturePath, "utf8"),
    );
    assert(
      secondCapture.env.SECOND_ONLY === "green" &&
        secondCapture.env.AGENT_COLOR === undefined &&
        customCapture.env.SECOND_ONLY === undefined,
      "custom runtimes must not share configured environment",
    );

    await fs.writeFile(fakeAcpRequestLogPath, "");
    const loadedCustomSession = await client.invoke(
      "ai_continue_custom_runtime_session",
      {
        input: {
          runtime_id: secondDefinition.id,
          runtime_session_id: secondCustomSession.session_id,
          runtime_launch_fingerprint: secondDefinition.launchFingerprint,
          continuation_strategy: "load",
          confirmed_launch_fingerprint: null,
          additional_roots: null,
        },
        vaultPath,
      },
    );
    assert(
      loadedCustomSession.status === "connected" &&
        loadedCustomSession.session.session_id === secondCustomSession.session_id,
      "custom load continuation should reconnect the persisted ACP session",
    );
    const loadRequests = await readRequestLog(fakeAcpRequestLogPath);
    assert(
      loadRequests.map((request) => request.method).join(",") ===
        "initialize,session/load",
      "a custom runtime advertising load must receive session/load",
    );
    const loadedSecondCapture = JSON.parse(
      await fs.readFile(secondCapturePath, "utf8"),
    );
    await client.invoke("ai_delete_runtime_session", {
      sessionId: loadedCustomSession.session.session_id,
    });
    await waitForProcessExit(loadedSecondCapture.pid);

    const newOnlyDefinition = await client.invoke("ai_create_custom_runtime", {
      input: {
        displayName: "New-session-only custom ACP",
        command: process.execPath,
        args: [fakeAcpModulePath, "--new-session-only"],
        env: {
          FAKE_ACP_CONTINUATION: "none",
          FAKE_ACP_SESSION_ID: "fake-custom-new-only-session",
        },
        authMode: "external",
      },
    });
    const newOnlySession = await client.invoke("ai_create_session", {
      input: { runtime_id: newOnlyDefinition.id, additional_roots: null },
      vaultPath,
    });
    assert(
      newOnlySession.continuation_strategy === "new_session_only",
      "a custom ACP without continuation capabilities should be transcript-only",
    );
    const newOnlyContinuation = await client.invoke(
      "ai_continue_custom_runtime_session",
      {
        input: {
          runtime_id: newOnlyDefinition.id,
          runtime_session_id: newOnlySession.session_id,
          runtime_launch_fingerprint: newOnlyDefinition.launchFingerprint,
          continuation_strategy: "new_session_only",
          confirmed_launch_fingerprint: null,
          additional_roots: null,
        },
        vaultPath,
      },
    );
    assert(
      newOnlyContinuation.status === "transcript_only",
      "a new-session-only custom ACP must not attempt to reconnect",
    );
    await client.invoke("ai_delete_runtime_session", {
      sessionId: newOnlySession.session_id,
    });

    const missingDefinition = await client.invoke("ai_create_custom_runtime", {
      input: {
        displayName: "Missing custom ACP",
        command: path.join(runtimeDir, "does-not-exist"),
        args: [],
        env: {},
        authMode: "external",
      },
    });
    const missingSetup = await client.invoke("ai_get_setup_status", {
      runtimeId: missingDefinition.id,
    });
    assert(
      missingSetup.binary_ready === false,
      "a missing custom executable must not be ready",
    );
    await client
      .invoke("ai_create_session", {
        input: { runtime_id: missingDefinition.id, additional_roots: null },
        vaultPath,
      })
      .then(
        () => {
          throw new Error("a missing custom executable should not start");
        },
        () => {},
      );
    const earlyExitDefinition = await client.invoke("ai_create_custom_runtime", {
      input: {
        displayName: "Early-exit custom ACP",
        command: process.execPath,
        args: [fakeAcpModulePath],
        env: { FAKE_ACP_EXIT_EARLY: "true" },
        authMode: "external",
      },
    });
    await client
      .invoke("ai_create_session", {
        input: { runtime_id: earlyExitDefinition.id, additional_roots: null },
        vaultPath,
      })
      .then(
        () => {
          throw new Error("an early-exit custom ACP should not start");
        },
        () => {},
      );
    const invalidHandshakeDefinition = await client.invoke(
      "ai_create_custom_runtime",
      {
        input: {
          displayName: "Invalid-handshake custom ACP",
          command: process.execPath,
          args: [fakeAcpModulePath],
          env: { FAKE_ACP_INVALID_HANDSHAKE: "true" },
          authMode: "external",
        },
      },
    );
    await client
      .invoke("ai_create_session", {
        input: {
          runtime_id: invalidHandshakeDefinition.id,
          additional_roots: null,
        },
        vaultPath,
      })
      .then(
        () => {
          throw new Error("an invalid custom ACP handshake should not start");
        },
        () => {},
      );

    await client.invoke("ai_save_session_history", {
      vaultPath,
      history: {
        ...minimalHistory(customSession.session_id),
        runtime_id: customDefinition.id,
        runtime_display_name: customDefinition.displayName,
        runtime_revision: customDefinition.revision,
        runtime_launch_fingerprint: customDefinition.launchFingerprint,
        runtime_session_id: customSession.session_id,
        continuation_strategy: "resume",
      },
    });
    await client.invoke("ai_update_custom_runtime", {
      input: {
        id: customDefinition.id,
        definition: {
          ...customDefinitionInput,
          command: path.join(runtimeDir, "missing-after-session-start"),
        },
      },
    });
    await client.invoke("ai_delete_custom_runtime", {
      input: { id: customDefinition.id },
    });
    cursor = client.eventCursor();
    await client.invoke("ai_send_message", {
      sessionId: customSession.session_id,
      content: "Continue after the custom definition was changed and deleted.",
      attachments: [],
    });
    await client.waitEventAfter(
      cursor,
      (event) =>
        event.eventName === "ai://message-completed" &&
        event.payload?.session_id === customSession.session_id,
      "active custom session survives definition edit and deletion",
    );
    const runtimesAfterCustomDelete = await client.invoke("ai_list_runtimes");
    assert(
      !runtimesAfterCustomDelete.some(
        (runtime) => runtime.runtime.id === customDefinition.id,
      ) &&
        runtimesAfterCustomDelete.some(
          (runtime) => runtime.runtime.id === secondDefinition.id,
        ),
      "deleting one custom definition must not affect other runtimes",
    );
    const customHistories = await client.invoke("ai_load_session_histories", {
      vaultPath,
      includeMessages: true,
    });
    assert(
      customHistories.some(
        (history) =>
          history.session_id === customSession.session_id &&
          history.runtime_id === customDefinition.id,
      ),
      "deleting a custom definition must retain its transcript",
    );
    await client.invoke("ai_restore_custom_runtime", {
      input: { id: customDefinition.id },
    });
    const restoredDefinition = await client.invoke("ai_update_custom_runtime", {
      input: {
        id: customDefinition.id,
        definition: {
          ...customDefinitionInput,
          args: [...customDefinitionInput.args, "--restored-definition"],
        },
      },
    });
    const confirmation = await client.invoke("ai_continue_custom_runtime_session", {
      input: {
        runtime_id: customDefinition.id,
        runtime_session_id: customSession.session_id,
        runtime_launch_fingerprint: customDefinition.launchFingerprint,
        continuation_strategy: "resume",
        confirmed_launch_fingerprint: null,
        additional_roots: null,
      },
      vaultPath,
    });
    assert(
      confirmation.status === "confirmation_required",
      "a restored changed custom definition should require continuation confirmation",
    );
    const restoredContinuation = await client.invoke(
      "ai_continue_custom_runtime_session",
      {
        input: {
          runtime_id: customDefinition.id,
          runtime_session_id: customSession.session_id,
          runtime_launch_fingerprint: customDefinition.launchFingerprint,
          continuation_strategy: "resume",
          confirmed_launch_fingerprint: restoredDefinition.launchFingerprint,
          additional_roots: null,
        },
        vaultPath,
      },
    );
    assert(
      restoredContinuation.status === "connected",
      "a restored custom definition should reconnect after confirmation",
    );

    const setup = await client.invoke("ai_get_setup_status", {
      runtimeId: "codex-acp",
    });
    assert(setup.runtime_id === "codex-acp", "setup status mismatch");
    const updatedSetup = await client.invoke("ai_update_setup", {
      runtimeId: "codex-acp",
      input: {
        custom_binary_path: fakeAcpPath,
        codex_api_key: { action: "set", value: "smoke-test-key" },
      },
    });
    assert(
      updatedSetup.binary_ready === true && updatedSetup.auth_ready === true,
      "Electron setup should accept a configured ACP runtime",
    );

    const diagnostics = await client.invoke("ai_get_environment_diagnostics");
    assert(
      diagnostics.runtimes.some(
        (runtime) => runtime.runtime_id === "codex-acp",
      ),
      "diagnostics missing codex runtime",
    );

    cursor = client.eventCursor();
    const session = await client.invoke("ai_create_session", {
      input: {
        runtime_id: "codex-acp",
        additional_roots: null,
      },
      vaultPath,
    });
    assert(session.status === "idle", "session should start idle");
    await client.waitEventAfter(
      cursor,
      isAiEvent("ai://session-created"),
      "session created",
    );

    await client.invoke("ai_set_model", {
      sessionId: session.session_id,
      modelId: "auto",
    });
    await client.invoke("ai_set_mode", {
      sessionId: session.session_id,
      modeId: "review",
    });
    await client.invoke("ai_set_config_option", {
      input: {
        session_id: session.session_id,
        option_id: "mode",
        value: "default",
      },
    });

    await client.waitEventAfter(
      cursor,
      (event) =>
        event.eventName === "ai://runtime-connection" &&
        event.payload?.status === "ready",
      "runtime ready after session create",
    );

    cursor = client.eventCursor();
    await client.invoke("ai_send_message", {
      sessionId: session.session_id,
      content: "Summarize this fixture.",
      attachments: [
        {
          label: "Selected text",
          type: "selection",
          content: "Selected fixture text",
        },
        {
          label: "Context",
          type: "file",
          filePath: path.join(vaultPath, "Files", "context.txt"),
          mimeType: "text/plain",
        },
      ],
    });
    const toolActivity = await client.waitEventAfter(
      cursor,
      (event) =>
        event.eventName === "ai://tool-activity" &&
        event.payload?.tool_call_id === "tool-edit-1",
      "tool activity with file diff",
    );
    const [fileDiff] = toolActivity.payload?.diffs ?? [];
    assert(fileDiff, "tool activity should include file diffs");
    assert(fileDiff.path === "Notes/A.md", "tool activity diff path mismatch");
    assert(fileDiff.kind === "update", "tool activity diff kind mismatch");
    assert(
      fileDiff.old_text === "# Alpha\n" &&
        fileDiff.new_text === "# Alpha changed\n",
      "tool activity should preserve old/new text",
    );
    assert(
      String(toolActivity.payload?.summary ?? "").includes("Notes/A.md"),
      "tool activity should include a visible snippet summary",
    );
    await client.waitEventAfter(
      cursor,
      (event) =>
        event.eventName === "ai://message-delta" &&
        String(event.payload?.delta ?? "").includes("real ACP stream"),
      "real ACP stream delta",
    );
    await client.waitEventAfter(
      cursor,
      isAiEvent("ai://message-completed"),
      "real ACP stream completion",
    );

    await fs.writeFile(fakeAcpRequestLogPath, "");
    await client.invoke("ai_update_setup", {
      runtimeId: "claude-acp",
      input: {
        custom_binary_path: fakeAcpPath,
        claude_provider_routing: {
          type: "vertex",
          base_url: "https://vertex.example",
          project_id: "smoke-project",
          region: "us-east5",
        },
        anthropic_custom_headers: {
          action: "set",
          value: "authorization: Bearer smoke-provider-secret",
        },
      },
    });
    const claudeSession = await client.invoke("ai_create_session", {
      input: {
        runtime_id: "claude-acp",
        additional_roots: null,
      },
      vaultPath,
    });
    assert(claudeSession.status === "idle", "Claude session should start idle");
    const claudeProviderRequests = await readRequestLog(fakeAcpRequestLogPath);
    assert(
      claudeProviderRequests.map((request) => request.method).join(",") ===
        "initialize,providers/list,providers/set,session/new",
      "Claude provider lifecycle order should be initialize -> list -> set -> session/new",
    );
    const providerSet = claudeProviderRequests.find(
      (request) => request.method === "providers/set",
    );
    assert(
      providerSet?.params?.providerId === "main" &&
        providerSet?.params?.apiType === "vertex" &&
        providerSet?.params?.baseUrl === "https://vertex.example" &&
        providerSet?.params?._meta?.claudeCode?.vertex?.projectId ===
          "smoke-project" &&
        providerSet?.params?._meta?.claudeCode?.vertex?.region === "us-east5" &&
        providerSet?.params?.headers?.authorization ===
          "Bearer smoke-provider-secret",
      "Claude should send the complete Vertex provider configuration before session/new",
    );

    await fs.writeFile(fakeAcpRequestLogPath, "");
    await client.invoke("ai_update_setup", {
      runtimeId: "claude-acp",
      input: {
        claude_provider_routing: { type: "default" },
      },
    });
    await client.invoke("ai_create_session", {
      input: {
        runtime_id: "claude-acp",
        additional_roots: null,
      },
      vaultPath,
    });
    const defaultClaudeRequests = await readRequestLog(fakeAcpRequestLogPath);
    assert(
      defaultClaudeRequests.map((request) => request.method).join(",") ===
        "initialize,session/new",
      "Default Claude routing should not call any providers method",
    );

    await client.invoke("ai_update_setup", {
      runtimeId: "claude-acp",
      input: {
        claude_provider_routing: {
          type: "vertex",
          base_url: "https://vertex.example",
          project_id: "private-smoke-project",
          region: "us-east5",
        },
        anthropic_custom_headers: {
          action: "set",
          value: "authorization: Bearer never-log-this-secret",
        },
      },
    });
    for (const [failureMode, expectedMethods] of [
      ["list-method-not-found", "initialize,providers/list"],
      ["set-invalid-params", "initialize,providers/list,providers/set"],
    ]) {
      await fs.writeFile(fakeAcpRequestLogPath, "");
      await fs.writeFile(fakeAcpProviderFailurePath, failureMode);
      let providerError;
      try {
        await client.invoke("ai_create_session", {
          input: {
            runtime_id: "claude-acp",
            additional_roots: null,
          },
          vaultPath,
        });
      } catch (error) {
        providerError = error;
      }
      assert(providerError, `${failureMode} should prevent session creation`);
      assert(
        String(providerError.message).includes(
          "could not apply the requested Vertex provider configuration",
        ),
        `${failureMode} should return a sanitized provider error`,
      );
      assert(
        !String(providerError.message).includes("never-log-this-secret") &&
          !String(providerError.message).includes("private-smoke-project"),
        `${failureMode} must not expose provider secrets or credentials`,
      );
      const failedRequests = await readRequestLog(fakeAcpRequestLogPath);
      assert(
        failedRequests.map((request) => request.method).join(",") ===
          expectedMethods,
        `${failureMode} must fail before session/new`,
      );
    }

    await fs.writeFile(fakeAcpRequestLogPath, "");
    await fs.writeFile(fakeAcpProviderFailurePath, "no-capability");
    await client.invoke("ai_update_setup", {
      runtimeId: "claude-acp",
      input: {
        claude_provider_routing: {
          type: "anthropic",
          base_url: "https://legacy-fallback.example",
        },
        anthropic_custom_headers: {
          action: "set",
          value: "x-api-key: fallback-secret",
        },
      },
    });
    await client.invoke("ai_create_session", {
      input: {
        runtime_id: "claude-acp",
        additional_roots: null,
      },
      vaultPath,
    });
    const fallbackRequests = await readRequestLog(fakeAcpRequestLogPath);
    assert(
      fallbackRequests.map((request) => request.method).join(",") ===
        "initialize,session/new",
      "A runtime without provider capability should use the session env fallback",
    );
    const fallbackSessionRequest = fallbackRequests.find(
      (request) => request.method === "session/new",
    );
    assert(
      fallbackSessionRequest?.params?._meta?.claudeCode?.options?.env
        ?.ANTHROPIC_BASE_URL === "https://legacy-fallback.example" &&
        fallbackSessionRequest?.params?._meta?.claudeCode?.options?.env
          ?.ANTHROPIC_CUSTOM_HEADERS === "x-api-key: fallback-secret",
      "Anthropic fallback routing should be scoped to session/new metadata",
    );
    await fs.writeFile(fakeAcpProviderFailurePath, "");

    const grokSetup = await client.invoke("ai_update_setup", {
      runtimeId: "grok-acp",
      input: {
        custom_binary_path: fakeGrokAcpPath,
        xai_api_key: { action: "set", value: "smoke-test-xai-key" },
      },
    });
    assert(
      grokSetup.binary_ready === true && grokSetup.auth_ready === true,
      "Grok setup should accept a configured fake ACP runtime",
    );

    cursor = client.eventCursor();
    const grokSession = await client.invoke("ai_create_session", {
      input: {
        runtime_id: "grok-acp",
        additional_roots: null,
      },
      vaultPath,
    });
    assert(grokSession.status === "idle", "Grok session should start idle");
    assert(
      grokSession.model_id === "" && grokSession.models.length === 0,
      "Grok should inherit its CLI model when only legacy model state is advertised",
    );
    await client.waitEventAfter(
      cursor,
      (event) =>
        event.eventName === "ai://runtime-connection" &&
        event.payload?.runtime_id === "grok-acp" &&
        event.payload?.status === "ready",
      "Grok runtime ready after authenticated session create",
    );

    cursor = client.eventCursor();
    await client.invoke("ai_send_message", {
      sessionId: grokSession.session_id,
      content: "Edit with Grok.",
      attachments: [],
    });
    const grokToolActivity = await client.waitEventAfter(
      cursor,
      (event) =>
        event.eventName === "ai://tool-activity" &&
        event.payload?.tool_call_id === "grok-tool-edit-1",
      "Grok tool activity with reversible file diff",
    );
    const [grokFileDiff] = grokToolActivity.payload?.diffs ?? [];
    assert(grokFileDiff, "Grok tool activity should include file diffs");
    assert(grokFileDiff.path === "Notes/A.md", "Grok diff path mismatch");
    assert(grokFileDiff.kind === "update", "Grok diff kind mismatch");
    assert(grokFileDiff.is_text === true, "Grok diff should be text");
    assert(grokFileDiff.reversible === true, "Grok diff should be reversible");
    assert(
      grokFileDiff.old_text === "# Alpha\n" &&
        grokFileDiff.new_text === "# Alpha from Grok\n",
      "Grok diff should preserve old/new text",
    );
    await client.waitEventAfter(
      cursor,
      (event) =>
        event.eventName === "ai://message-delta" &&
        String(event.payload?.delta ?? "").includes("Fake Grok reply via xai.api_key"),
      "Grok authenticated ACP stream delta",
    );
    await client.waitEventAfter(
      cursor,
      isAiEvent("ai://message-completed"),
      "Grok ACP stream completion",
    );

    const grokStartupRequests = await readRequestLog(fakeGrokRequestLogPath);
    assert(
      grokStartupRequests.slice(0, 3).map((request) => request.method).join(",") ===
        "initialize,authenticate,session/new",
      "Grok must authenticate through the shared ACP v1 actor before creating a session",
    );
    assert(
      grokStartupRequests[0].params.protocolVersion === 1 &&
        !grokStartupRequests[0].params.clientCapabilities.elicitation &&
        grokStartupRequests[1].params.methodId === "xai.api_key" &&
        grokStartupRequests[1].params.headless === true &&
        grokStartupRequests[1].params.hasApiKey === true,
      "Grok migration must preserve wire version, capabilities and headless API-key auth",
    );
    await rejects(client.invoke("ai_set_model", {
      sessionId: grokSession.session_id, modelId: "previously-saved-model",
    }), /managed by Grok CLI/);
    await rejects(client.invoke("ai_resume_runtime_session", {
      input: { runtime_id: "grok-acp", session_id: grokSession.session_id }, vaultPath,
    }), /does not support native session resume/);

    cursor = client.eventCursor();
    await client.invoke("ai_send_message", {
      sessionId: grokSession.session_id, content: "ASK_PERMISSION", attachments: [],
    });
    const grokPermission = await client.waitEventAfter(cursor, (event) =>
      event.eventName === "ai://permission-request" &&
      event.payload?.session_id === grokSession.session_id, "Grok permission request");
    assert(grokPermission.payload.diffs?.[0]?.reversible === true,
      "Grok permissions should preserve reversible diffs");
    await client.invoke("ai_respond_permission", { input: {
      session_id: grokSession.session_id,
      request_id: grokPermission.payload.request_id,
      option_id: "allow",
    } });
    await client.waitEventAfter(cursor, isAiEvent("ai://message-completed"),
      "Grok prompt completed after granting permission");

    cursor = client.eventCursor();
    await client.invoke("ai_send_message", {
      sessionId: grokSession.session_id, content: "WAIT_FOR_CANCEL", attachments: [],
    });
    await client.waitEventAfter(cursor, (event) =>
      event.eventName === "ai://message-delta" && event.payload?.delta === "Waiting for cancel",
      "Grok cancellable prompt started");
    const cancelledGrokSession = await client.invoke("ai_cancel_turn", {
      sessionId: grokSession.session_id,
    });
    assert(cancelledGrokSession.status === "idle", "Cancelled Grok session should return to idle");
    await client.waitEventAfter(cursor, isAiEvent("ai://message-completed"),
      "Grok prompt completed after cancellation");

    await fs.writeFile(fakeGrokConfigPath, JSON.stringify({ modern: true, sessionId: "grok-modern" }));
    const modernGrokSession = await client.invoke("ai_create_session", {
      input: { runtime_id: "grok-acp" }, vaultPath,
    });
    assert(modernGrokSession.model_id === "grok-build" && modernGrokSession.models.length === 2,
      "Modern Grok configOptions must take precedence over obsolete model descriptors");
    const changedGrokModel = await client.invoke("ai_set_model", {
      sessionId: modernGrokSession.session_id, modelId: "grok-fast",
    });
    assert(changedGrokModel.model_id === "grok-fast", "Grok model selection should use config options");
    const changedGrokConfig = await client.invoke("ai_set_config_option", { input: {
      session_id: modernGrokSession.session_id, option_id: "model", value: "grok-build",
    } });
    assert(changedGrokConfig.model_id === "grok-build", "Grok config changes should synchronize the model");
    await rejects(client.invoke("ai_set_model", {
      sessionId: modernGrokSession.session_id, modelId: "invalid-model",
    }), /unsupported model/);
    const unchangedGrokSession = await client.invoke("ai_load_session", {
      sessionId: modernGrokSession.session_id,
    });
    assert(unchangedGrokSession.model_id === "grok-build", "Failed model changes must not mutate the session");
    const grokRequests = await readRequestLog(fakeGrokRequestLogPath);
    assert(!grokRequests.some((request) => request.method === "session/set_model"),
      "Grok must never call the removed legacy model RPC");
    assert(grokRequests.filter((request) => request.method === "session/set_config_option").length === 3,
      "Only advertised Grok model options should send config-option RPCs");
    assert(grokRequests.some((request) => request.method === "session/cancel") &&
      grokRequests.some((request) => request.method === "client/response" &&
        request.params?.outcome?.optionId === "allow"),
      "Grok cancellation and permission responses must reach the runtime process");

    await fs.writeFile(fakeGrokConfigPath, JSON.stringify({ missingAuthMethod: true }));
    await fs.writeFile(fakeGrokRequestLogPath, "");
    await rejects(client.invoke("ai_create_session", {
      input: { runtime_id: "grok-acp" }, vaultPath,
    }), /auth method/i);
    const missingAuthRequests = await readRequestLog(fakeGrokRequestLogPath);
    assert(missingAuthRequests.length === 1 && missingAuthRequests[0].method === "initialize",
      "Missing Grok auth methods must stop startup before authenticate or session/new");

    await fs.writeFile(fakeGrokConfigPath, JSON.stringify({ authFailure: true }));
    await fs.writeFile(fakeGrokRequestLogPath, "");
    await rejects(client.invoke("ai_create_session", {
      input: { runtime_id: "grok-acp" }, vaultPath,
    }), /invalid api key/i);
    const failedAuthRequests = await readRequestLog(fakeGrokRequestLogPath);
    assert(failedAuthRequests.map((request) => request.method).join(",") === "initialize,authenticate",
      "Rejected Grok authentication must not create a session");

    await client.invoke("ai_start_auth", {
      input: { runtime_id: "grok-acp", method_id: "grok-login" }, vaultPath,
    });
    await fs.writeFile(fakeGrokConfigPath, JSON.stringify({ sessionId: "grok-cached-token" }));
    await fs.writeFile(fakeGrokRequestLogPath, "");
    const cachedGrokSession = await client.invoke("ai_create_session", {
      input: { runtime_id: "grok-acp" }, vaultPath,
    });
    assert(cachedGrokSession.status === "idle", "Simulated Grok CLI login should create a session");
    const cachedAuthRequests = await readRequestLog(fakeGrokRequestLogPath);
    assert(cachedAuthRequests[1]?.params.methodId === "cached_token" &&
      cachedAuthRequests[1]?.params.headless === true,
      "Grok CLI login must use the shared actor's headless cached_token handshake");

    const history = minimalHistory(session.session_id);
    await client.invoke("ai_save_session_history", { vaultPath, history });
    const histories = await client.invoke("ai_load_session_histories", {
      vaultPath,
      includeMessages: false,
    });
    assert(
      histories.some((history) => history.session_id === session.session_id),
      "history summary should load",
    );
    const page = await client.invoke("ai_load_session_history_page", {
      vaultPath,
      sessionId: session.session_id,
      startIndex: 0,
      limit: 1,
    });
    assert(page.messages.length === 1, "history page should load");
    const search = await client.invoke("ai_search_session_content", {
      vaultPath,
      query: "searchable",
    });
    assert(search.length >= 1, "history search should find content");
    const forkedId = await client.invoke("ai_fork_session_history", {
      vaultPath,
      sourceSessionId: session.session_id,
    });
    assert(forkedId !== session.session_id, "fork should create new id");
    await client.invoke("ai_delete_session_history", {
      vaultPath,
      sessionId: forkedId,
    });
    await client.invoke("ai_prune_session_histories", {
      vaultPath,
      maxAgeDays: 1,
    });

    const noteAbsolutePath = path.join(vaultPath, "Notes", "A.md");
    const originalHash = await client.invoke("ai_get_text_file_hash", {
      vaultPath,
      path: noteAbsolutePath,
    });
    cursor = client.eventCursor();
    const restoreChange = await client.invoke("ai_restore_text_file", {
      vaultPath,
      path: noteAbsolutePath,
      previousPath: null,
      content: "# Alpha restored\n",
    });
    assert(
      restoreChange.origin === "agent",
      "restore should emit agent-origin change",
    );
    await client.waitEventAfter(
      cursor,
      (event) =>
        event.eventName === "vault://note-changed" &&
        event.payload?.origin === "agent",
      "agent restore vault change",
    );
    const restoredHash = await client.invoke("ai_get_text_file_hash", {
      vaultPath,
      path: noteAbsolutePath,
    });
    assert(originalHash !== restoredHash, "restore should change file hash");

    await client
      .invoke("ai_start_auth_terminal_session", {
        input: { runtimeId: "codex-acp", vaultPath },
      })
      .then(
        () => {
          throw new Error("codex auth terminal should be rejected");
        },
        (error) => {
          assert(
            error.message.includes("Unsupported terminal auth method"),
            "codex auth terminal error should be explicit",
          );
        },
      );

    console.log("Electron AI runtime sidecar smoke passed.");
  } finally {
    client.dispose();
    await fs.rm(vaultPath, { recursive: true, force: true });
    await fs.rm(runtimeDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) main().catch((error) => {
  console.error(error);
  process.exit(1);
});
