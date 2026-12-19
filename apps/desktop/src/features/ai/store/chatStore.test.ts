import { useChatSubmissionStore } from "./chatSubmissionStore";
import { useUnreadChatsStore } from "./unreadChatsStore";
import { useArchivedChatsStore } from "./archivedChatsStore";
import { selectChatForTest } from "../../../test/test-utils";
import { confirm, invoke, listen, openUrl } from "@neverwrite/runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    isChatTab,
    isFileTab,
    isNoteTab,
    isReviewTab,
    useEditorStore,
} from "../../../app/store/editorStore";
import { useSettingsStore } from "../../../app/store/settingsStore";
import { useVaultStore } from "../../../app/store/vaultStore";
import { serializeComposerParts } from "../composerParts";
import {
    getConversationSelection,
    updateConversationBindingsFromLegacySession,
} from "../conversationModel";
import type {
    AIChatAttachment,
    AIChatMessage,
    AIChatSession,
    AIComposerPart,
    DraftAttachmentId,
    ManagedAttachmentId,
    PersistedSessionHistory,
    QueuedChatMessage,
} from "../types";
import { deriveReviewItems } from "../diff/editedFilesPresentationModel";
import * as reviewProjectionIndexModule from "../diff/reviewProjectionIndex";
import * as reviewProjectionModule from "../diff/reviewProjection";
import { buildReviewProjection } from "../diff/reviewProjection";
import { selectVisibleTrackedFiles } from "./editedFilesBufferModel";
import type { TrackedFile } from "../diff/actionLogTypes";
import {
    buildPatchFromTexts,
    buildTextRangePatchFromTexts,
    emptyActionLogState,
    emptyPatch,
    hashTextContent,
    setTrackedFilesForWorkCycle,
} from "./actionLogModel";
import { resetChatTabsStore, useChatTabsStore } from "./chatTabsStore";
import { usePinnedChatsStore } from "./pinnedChatsStore";
import {
    disposeChatStoreRuntime,
    flushDeltasSync,
    initializeChatStoreRuntime,
    REMOVED_GEMINI_ACP_COMPOSER_MESSAGE,
    resetChatStore,
    useChatStore,
} from "./chatStore";
import { resolveEditorTargetForOpenTab } from "../../editor/editorTargetResolver";
import { subscribeEditorReviewSync } from "../../editor/editorReviewSync";
import {
    rememberExternalReloadBaseline,
    resetExternalReloadBaselinesForTests,
} from "../../editor/externalReloadBaselineCache";
import { useChatRowUiStore } from "./chatRowUiStore";
import { resetClaudeCodeInstalledCacheForTests } from "../../terminal/claudeCodeTerminal";
import { CLAUDE_TERMINAL_RUNTIME_ID } from "../utils/runtimeMetadata";

const invokeMock = vi.mocked(invoke);
const confirmMock = vi.mocked(confirm);
const openUrlMock = vi.mocked(openUrl);
const AI_PREFS_KEY = "neverwrite.ai.preferences";
const AI_AUTO_CONTEXT_KEY_PREFIX = "neverwrite.ai.auto-context:";

function createDraftScreenshotPart(
    draftAttachmentId: DraftAttachmentId,
): AIComposerPart {
    return {
        id: `screenshot-${draftAttachmentId}`,
        type: "screenshot",
        draftAttachmentId,
        fileName: "pasted-image.png",
        mimeType: "image/png",
        label: "Screenshot 10:32",
        createdAt: 123,
    };
}

function createQueuedDraftMessage(
    id: string,
    draftAttachmentId: DraftAttachmentId,
): QueuedChatMessage {
    return {
        ...createQueuedMessage(id, "Inspect screenshot"),
        composerParts: [
            { id: `text-${id}`, type: "text", text: "Inspect " },
            createDraftScreenshotPart(draftAttachmentId),
        ],
        attachments: [],
    };
}

function getAutoContextKey(vaultPath: string | null) {
    return `${AI_AUTO_CONTEXT_KEY_PREFIX}${vaultPath ?? "__global__"}`;
}

function getVisibleBuffer(sessionId: string): TrackedFile[] {
    return selectVisibleTrackedFiles(useChatStore.getState(), sessionId);
}

function createSessionWithTrackedFiles(
    sessionId: string,
    files: TrackedFile[],
    workCycleId = "wc-test",
): AIChatSession {
    let actionLog = emptyActionLogState();
    if (files.length > 0) {
        actionLog = setTrackedFilesForWorkCycle(
            actionLog,
            workCycleId,
            Object.fromEntries(files.map((file) => [file.identityKey, file])),
        );
    }

    return {
        sessionId,
        historySessionId: sessionId,
        status: "idle",
        activeWorkCycleId: workCycleId,
        visibleWorkCycleId: workCycleId,
        actionLog,
        runtimeId: "test-runtime",
        modelId: "test-model",
        modeId: "default",
        models: [],
        modes: [],
        configOptions: [],
        messages: [],
        attachments: [],
        isPersistedSession: false,
        resumeContextPending: false,
    };
}

function createTrackedFile(
    path: string,
    diffBase: string,
    currentText: string,
    overrides?: Partial<TrackedFile>,
): TrackedFile {
    return {
        identityKey: path,
        originPath: path,
        path,
        previousPath: null,
        status: { kind: "modified" },
        diffBase,
        currentText,
        unreviewedEdits:
            diffBase === currentText
                ? emptyPatch()
                : buildPatchFromTexts(diffBase, currentText),
        version: 1,
        isText: true,
        updatedAt: 1,
        ...overrides,
    };
}

const runtimePayload = [
    {
        runtime: {
            id: "codex-acp",
            name: "Codex ACP",
            description: "Codex runtime embedded as an ACP sidecar.",
            capabilities: [
                "attachments",
                "permissions",
                "reasoning",
                "create_session",
                "user_input",
            ],
        },
        // Models, modes and config come from the ACP session, not the descriptor.
        models: [],
        modes: [],
        config_options: [],
    },
];

// Session payload simulates what the ACP returns at session creation time.
const acpModels = [
    {
        id: "test-model",
        runtime_id: "codex-acp",
        name: "Test Model",
        description: "A test model for unit tests.",
    },
];

const acpModes = [
    {
        id: "default",
        runtime_id: "codex-acp",
        name: "Default",
        description: "Prompt for actions that need explicit approval.",
        disabled: false,
    },
];

const acpConfigOptions = [
    {
        id: "model",
        runtime_id: "codex-acp",
        category: "model",
        label: "Model",
        type: "select",
        value: "test-model",
        options: [
            { value: "test-model", label: "Test Model" },
            { value: "wide-model", label: "Wide Model" },
        ],
    },
    {
        id: "reasoning_effort",
        runtime_id: "codex-acp",
        category: "reasoning",
        label: "Reasoning Effort",
        type: "select",
        value: "medium",
        options: [
            { value: "medium", label: "Medium" },
            { value: "high", label: "High" },
        ],
    },
];

const sessionPayload = {
    session_id: "codex-session-1",
    runtime_id: "codex-acp",
    model_id: "test-model",
    mode_id: "default",
    status: "idle" as const,
    efforts_by_model: {
        "test-model": ["medium", "high"],
        "wide-model": ["low", "medium", "high", "xhigh"],
    },
    models: acpModels,
    modes: acpModes,
    config_options: acpConfigOptions,
};

const readySetupStatus = {
    runtime_id: "codex-acp",
    binary_ready: true,
    binary_path: "/Applications/NeverWrite/codex-acp",
    binary_source: "bundled" as const,
    auth_ready: true,
    auth_method: "openai-api-key",
    auth_methods: [
        {
            id: "chatgpt",
            name: "ChatGPT account",
            description:
                "Sign in with your paid ChatGPT account to connect Codex.",
        },
        {
            id: "openai-api-key",
            name: "API key",
            description: "Use an OpenAI API key stored locally in NeverWrite.",
        },
    ],
    onboarding_required: false,
    message: null,
};

const readySetupStatusState = {
    runtimeId: readySetupStatus.runtime_id,
    binaryReady: readySetupStatus.binary_ready,
    binaryPath: readySetupStatus.binary_path,
    binarySource: readySetupStatus.binary_source,
    authReady: readySetupStatus.auth_ready,
    authMethod: readySetupStatus.auth_method,
    authMethods: readySetupStatus.auth_methods,
    onboardingRequired: readySetupStatus.onboarding_required,
    message: readySetupStatus.message ?? undefined,
};

function getActiveSessionId(): string {
    const id = useChatStore.getState().activeSessionId;
    expect(id, "activeSessionId should not be null").not.toBeNull();
    return id!;
}

function createTextParts(text: string): AIComposerPart[] {
    return [
        {
            id: `part:${text}`,
            type: "text",
            text,
        },
    ];
}

function createQueuedMessage(
    id: string,
    text: string,
    overrides: Partial<QueuedChatMessage> = {},
): QueuedChatMessage {
    return {
        id,
        content: overrides.content ?? text,
        prompt: overrides.prompt ?? text,
        composerParts: overrides.composerParts ?? createTextParts(text),
        attachments: overrides.attachments ?? [],
        createdAt: overrides.createdAt ?? 1,
        status: overrides.status ?? "queued",
        modelId: overrides.modelId ?? "test-model",
        modeId: overrides.modeId ?? "default",
        optionsSnapshot: overrides.optionsSnapshot ?? {
            model: "test-model",
            reasoning_effort: "medium",
        },
        optimisticMessageId: overrides.optimisticMessageId,
    };
}

function cloneSessionForTest(
    source: AIChatSession,
    sessionId: string,
    overrides: Partial<AIChatSession> = {},
): AIChatSession {
    return {
        ...source,
        sessionId,
        historySessionId: sessionId,
        models: source.models.map((model) => ({ ...model })),
        modes: source.modes.map((mode) => ({ ...mode })),
        configOptions: source.configOptions.map((option) => ({
            ...option,
            options: option.options.map((item) => ({ ...item })),
        })),
        messages: [],
        attachments: [],
        ...overrides,
    };
}

function createDeferred<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

type MockTrackedFilePatch = {
    linePatch: ReturnType<typeof buildPatchFromTexts>;
    textRangePatch: ReturnType<typeof buildTextRangePatchFromTexts>;
};

type MockTrackedFilePatchInput = {
    oldText: string;
    newText: string;
};

function createMockTrackedFilePatch(
    oldText: string,
    newText: string,
): MockTrackedFilePatch {
    const linePatch = buildPatchFromTexts(oldText, newText);
    return {
        linePatch,
        textRangePatch: buildTextRangePatchFromTexts(
            oldText,
            newText,
            linePatch,
        ),
    };
}

function getMockTrackedFilePatchInputs(
    args: unknown,
): MockTrackedFilePatchInput[] {
    if (
        typeof args !== "object" ||
        args === null ||
        !("inputs" in args) ||
        !Array.isArray((args as { inputs?: unknown }).inputs)
    ) {
        throw new Error("Expected tracked file patch inputs.");
    }

    return (args as { inputs: MockTrackedFilePatchInput[] }).inputs;
}

async function defaultInvokeImplementation(command: string, args?: unknown) {
    if (command === "devtools_check_binary") {
        return { found: false };
    }

    if (command === "ai_list_runtimes") {
        return runtimePayload;
    }

    if (command === "ai_create_session") {
        return sessionPayload;
    }

    if (command === "ai_list_sessions") {
        return [];
    }

    if (command === "ai_get_setup_status") {
        return readySetupStatus;
    }

    if (command === "ai_update_setup") {
        return readySetupStatus;
    }

    if (command === "ai_start_auth") {
        return readySetupStatus;
    }

    if (command === "ai_load_session") {
        return sessionPayload;
    }

    if (command === "ai_set_model") {
        return {
            ...sessionPayload,
            model_id: "test-model",
        };
    }

    if (command === "ai_set_config_option") {
        const input =
            typeof args === "object" && args !== null && "input" in args
                ? (args.input as {
                      option_id: string;
                      value: string;
                  })
                : null;

        if (input?.option_id === "model") {
            return {
                ...sessionPayload,
                model_id: input.value,
                config_options: [
                    {
                        ...acpConfigOptions[0],
                        value: input.value,
                    },
                    {
                        ...acpConfigOptions[1],
                        value: "low",
                        options: [
                            { value: "low", label: "Low" },
                            { value: "medium", label: "Medium" },
                            { value: "high", label: "High" },
                            { value: "xhigh", label: "Extra High" },
                        ],
                    },
                ],
            };
        }

        return {
            ...sessionPayload,
            config_options: acpConfigOptions.map((option) =>
                option.id === input?.option_id
                    ? { ...option, value: input.value }
                    : option,
            ),
        };
    }

    if (command === "ai_send_message") {
        throw new Error("Codex ACP is unavailable.");
    }

    if (command === "ai_cancel_turn") {
        return {
            ...sessionPayload,
            status: "idle",
        };
    }

    if (command === "ai_respond_user_input") {
        return {
            ...sessionPayload,
            status: "streaming",
        };
    }

    if (command === "ai_respond_url_elicitation") {
        return {
            ...sessionPayload,
            status: "streaming",
        };
    }

    if (command === "ai_load_session_histories") {
        return [];
    }

    if (command === "ai_get_history_storage_status") {
        return {
            vaultKey: "vault-key",
            generation: 1,
            status: "ready",
            scope: "device",
            orphanedDeviceHistories: [],
        };
    }

    if (command === "ai_load_session_history_page") {
        return {
            session_id: "history-1",
            total_messages: 0,
            start_index: 0,
            end_index: 0,
            messages: [],
        };
    }

    return sessionPayload;
}

function mockRustTrackedFilePatches(
    resolver: (
        inputs: MockTrackedFilePatchInput[],
        callIndex: number,
    ) => MockTrackedFilePatch[] | Promise<MockTrackedFilePatch[]>,
    options: {
        allowSendMessage?: boolean;
    } = {},
) {
    let callIndex = 0;
    invokeMock.mockImplementation(async (command, args) => {
        if (command === "compute_tracked_file_patches") {
            return await resolver(
                getMockTrackedFilePatchInputs(args),
                callIndex++,
            );
        }

        if (options.allowSendMessage && command === "ai_send_message") {
            return { ...sessionPayload, status: "streaming" };
        }

        if (
            command === "ai_save_session_history" ||
            command === "ai_prune_session_histories"
        ) {
            return undefined;
        }

        return defaultInvokeImplementation(command, args);
    });
}

async function drainRustTrackedFileWork(iterations = 8) {
    for (let attempt = 0; attempt < iterations; attempt += 1) {
        await Promise.resolve();
        await new Promise((resolve) => setTimeout(resolve, 0));
    }
}

function expectTrackedFileToMatchAccumulatedDiff(
    file: TrackedFile,
    diffBase: string,
    currentText: string,
) {
    const linePatch = buildPatchFromTexts(diffBase, currentText);
    expect(file).toMatchObject({
        diffBase,
        currentText,
    });
    expect(file.unreviewedEdits).toEqual(linePatch);
    expect(file.unreviewedRanges).toEqual(
        buildTextRangePatchFromTexts(diffBase, currentText, linePatch),
    );
}

describe("chatStore", () => {
    beforeEach(() => {
        useChatSubmissionStore.setState({ revision: 0, submissionsBySessionId: {} });
        useSettingsStore.setState({
            aiReviewEnabled: true,
            inlineReviewEnabled: true,
        });
        disposeChatStoreRuntime();
        initializeChatStoreRuntime();
        resetClaudeCodeInstalledCacheForTests();
        resetChatStore();
        resetChatTabsStore();
        usePinnedChatsStore.setState({ entries: {} });
        resetExternalReloadBaselinesForTests();
        vi.clearAllMocks();
        delete (globalThis as Record<string, unknown>)
            .__NEVERWRITE_FORCE_RUST_LINE_DIFFS__;
        useVaultStore.setState({ vaultPath: null, notes: [] });
        useEditorStore.setState({
            tabs: [],
            activeTabId: null,
            activationHistory: [],
            tabNavigationHistory: [],
            tabNavigationIndex: -1,
            currentSelection: null,
        });
        invokeMock.mockImplementation(defaultInvokeImplementation);
        openUrlMock.mockResolvedValue(undefined);
    });

    afterEach(() => {
        disposeChatStoreRuntime();
    });

    it("loads the default edit diff zoom when no preference is stored", () => {
        expect(useChatStore.getState().editDiffZoom).toBe(0.72);
    });

    it("uses collapsed tool activity display by default", () => {
        expect(useChatStore.getState().toolActivityDisplayMode).toBe(
            "collapsed",
        );
    });

    it("projects session state under its canonical conversation identity", () => {
        const session = createSessionWithTrackedFiles("local-session", []);
        session.historySessionId = "conversation-1";
        session.runtimeSessionId = "native-session";
        useChatStore.getState().upsertSession(session, true);
        const bindingId = useChatStore.getState().conversationsById[
            "conversation-1"
        ]?.activeBindingId;
        expect(bindingId).toBeTruthy();

        const queued = createQueuedMessage("queued-1", "Continue");
        useChatStore.setState((state) => ({
            composerPartsBySessionId: {
                ...state.composerPartsBySessionId,
                [session.sessionId]: createTextParts("Draft"),
            },
            queuedMessagesBySessionId: {
                ...state.queuedMessagesBySessionId,
                [session.sessionId]: [queued],
            },
        }));
        useChatStore.getState().applyTokenUsage({
            session_id: bindingId!,
            used: 12,
            size: 100,
        });

        const state = useChatStore.getState();
        expect(state.activeConversationId).toBe("conversation-1");
        expect(state.conversationOrder).toEqual(["conversation-1"]);
        expect(state.conversationsById["conversation-1"]).toMatchObject({
            conversationId: "conversation-1",
            actionLog: session.actionLog,
        });
        expect(state.composerPartsByConversationId["conversation-1"]).toEqual(
            createTextParts("Draft"),
        );
        expect(state.queuedMessagesByConversationId["conversation-1"]).toEqual(
            [queued],
        );
        expect(state.tokenUsageByConversationId["conversation-1"]).toMatchObject(
            { used: 12, size: 100 },
        );
        expect(state.conversationIdBySessionRef["native-session"]).toBe(
            "conversation-1",
        );
        expect(state.conversationIdBySessionRef[bindingId!]).toBe(
            "conversation-1",
        );
    });

    it("keeps one canonical conversation when the local session id changes", () => {
        const persisted = createSessionWithTrackedFiles(
            "persisted:conversation-1",
            [],
        );
        persisted.historySessionId = "conversation-1";
        persisted.runtimeState = "persisted_only";
        useChatStore.getState().upsertSession(persisted, true);
        useChatStore.setState((state) => ({
            composerPartsBySessionId: {
                ...state.composerPartsBySessionId,
                [persisted.sessionId]: createTextParts("Survives resume"),
            },
        }));

        const live = cloneSessionForTest(persisted, "local-live", {
            historySessionId: "conversation-1",
            runtimeSessionId: "native-live",
            runtimeState: "live",
            isPersistedSession: false,
        });
        useChatStore.getState().upsertSession(live, true);

        const state = useChatStore.getState();
        expect(state.conversationOrder).toEqual(["conversation-1"]);
        expect(state.sessionIdByConversationId["conversation-1"]).toBe(
            "local-live",
        );
        expect(state.composerPartsByConversationId["conversation-1"]).toEqual(
            createTextParts("Survives resume"),
        );
    });

    it("updates only the active canonical conversation for timeline events", () => {
        const background = createSessionWithTrackedFiles(
            "background-session",
            [],
        );
        background.historySessionId = "background-conversation";
        const active = createSessionWithTrackedFiles("active-session", []);
        active.historySessionId = "active-conversation";

        useChatStore.getState().upsertSession(background, true);
        useChatStore.getState().upsertSession(active, true);

        const stagedSelection = {
            ...useChatStore.getState().conversationsById[
                "active-conversation"
            ].preferredSelection,
            modelId: "staged-model",
        };
        useChatStore.setState((state) => ({
            conversationsById: {
                ...state.conversationsById,
                "active-conversation": {
                    ...state.conversationsById["active-conversation"],
                    preferredSelection: stagedSelection,
                },
            },
        }));

        const before = useChatStore.getState();
        const backgroundConversation =
            before.conversationsById["background-conversation"];
        const bindingsById = before.bindingsById;
        const conversationOrder = before.conversationOrder;
        const sessionOrder = before.sessionOrder;
        const conversationIdBySessionRef =
            before.conversationIdBySessionRef;
        const sessionIdByConversationId =
            before.sessionIdByConversationId;

        useChatStore.getState().applyStatusEvent({
            session_id: active.sessionId,
            event_id: "status-1",
            kind: "progress",
            status: "in_progress",
            title: "Working",
            detail: "Inspecting files",
            emphasis: "neutral",
        });

        const after = useChatStore.getState();
        expect(after.conversationsById["active-conversation"]).not.toBe(
            before.conversationsById["active-conversation"],
        );
        expect(after.conversationsById["background-conversation"]).toBe(
            backgroundConversation,
        );
        expect(
            after.conversationsById["active-conversation"].preferredSelection,
        ).toBe(stagedSelection);
        expect(after.bindingsById).toBe(bindingsById);
        expect(after.conversationOrder).toBe(conversationOrder);
        expect(after.sessionOrder).toBe(sessionOrder);
        expect(after.conversationIdBySessionRef).toBe(
            conversationIdBySessionRef,
        );
        expect(after.sessionIdByConversationId).toBe(
            sessionIdByConversationId,
        );

        useChatStore.getState().applyMessageDelta({
            session_id: active.sessionId,
            message_id: "assistant-1",
            delta: "Streaming reply",
            role: "assistant",
        });
        flushDeltasSync();

        const afterDelta = useChatStore.getState();
        expect(afterDelta.conversationsById["background-conversation"]).toBe(
            backgroundConversation,
        );
        expect(afterDelta.bindingsById).toBe(bindingsById);
        expect(
            afterDelta.conversationsById["active-conversation"].messages.at(
                -1,
            )?.content,
        ).toBe("Streaming reply");
        expect(
            afterDelta.conversationsById["active-conversation"]
                .preferredSelection,
        ).toBe(stagedSelection);
    });

    it("updates token usage without rebuilding conversations or other maps", () => {
        const session = createSessionWithTrackedFiles("local-session", []);
        session.historySessionId = "conversation-1";
        useChatStore.getState().upsertSession(session, true);

        const before = useChatStore.getState();
        useChatStore.getState().applyTokenUsage({
            session_id: session.sessionId,
            used: 21,
            size: 100,
        });

        const after = useChatStore.getState();
        expect(after.conversationsById).toBe(before.conversationsById);
        expect(after.bindingsById).toBe(before.bindingsById);
        expect(after.composerPartsByConversationId).toBe(
            before.composerPartsByConversationId,
        );
        expect(after.queuedMessagesByConversationId).toBe(
            before.queuedMessagesByConversationId,
        );
        expect(after.tokenUsageByConversationId).not.toBe(
            before.tokenUsageByConversationId,
        );
        expect(after.tokenUsageByConversationId["conversation-1"]).toMatchObject(
            { used: 21, size: 100 },
        );
    });

    it("falls back to full reconciliation when session routing changes", () => {
        const session = createSessionWithTrackedFiles("local-session", []);
        session.historySessionId = "conversation-1";
        session.runtimeSessionId = "native-old";
        useChatStore.getState().upsertSession(session, true);

        const before = useChatStore.getState();
        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [session.sessionId]: {
                    ...state.sessionsById[session.sessionId],
                    runtimeSessionId: "native-new",
                },
            },
        }));

        const after = useChatStore.getState();
        expect(after.bindingsById).not.toBe(before.bindingsById);
        expect(after.conversationIdBySessionRef).not.toBe(
            before.conversationIdBySessionRef,
        );
        expect(after.conversationIdBySessionRef["native-old"]).toBeUndefined();
        expect(after.conversationIdBySessionRef["native-new"]).toBe(
            "conversation-1",
        );
    });

    it("does not let an older storage refresh overwrite a newer snapshot", async () => {
        disposeChatStoreRuntime();
        useVaultStore.setState({ vaultPath: "/vault" });
        useChatStore.setState({
            historyStorageStatus: {
                vaultKey: "vault-key",
                generation: 4,
                status: "ready",
                scope: "vault",
                orphanedDeviceHistories: [],
            },
        });
        invokeMock.mockResolvedValueOnce({
            vaultKey: "vault-key",
            generation: 3,
            status: "ready",
            scope: "device",
            orphanedDeviceHistories: [],
        });

        await useChatStore
            .getState()
            .refreshAiHistoryStorageStatus("/vault");

        expect(useChatStore.getState().historyStorageStatus).toMatchObject({
            generation: 4,
            scope: "vault",
        });
    });

    it("ignores a pending storage refresh after switching vaults", async () => {
        disposeChatStoreRuntime();
        useVaultStore.setState({ vaultPath: "/vault" });
        const response = createDeferred<unknown>();
        invokeMock.mockReturnValueOnce(response.promise);

        const refresh = useChatStore
            .getState()
            .refreshAiHistoryStorageStatus("/vault");
        useVaultStore.setState({ vaultPath: "/other" });
        response.resolve({
            vaultKey: "vault-key",
            generation: 2,
            status: "ready",
            scope: "device",
            orphanedDeviceHistories: [],
        });
        await refresh;

        expect(useChatStore.getState().historyStorageStatus).toBeNull();
    });

    it("does not load persisted histories when storage is unavailable", async () => {
        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_get_history_storage_status") {
                return {
                    vaultKey: "vault-key",
                    generation: 1,
                    status: "error",
                    message: "Unknown AI history artifact at .DS_Store.",
                };
            }
            return defaultInvokeImplementation(command);
        });
        useChatStore.setState({
            historyStorageVaultPath: null,
            historyStorageStatus: null,
        });
        useVaultStore.setState({ vaultPath: "/vault" });

        await useChatStore.getState().initialize();

        expect(invokeMock).not.toHaveBeenCalledWith(
            "ai_load_session_histories",
            expect.anything(),
        );
        expect(useChatStore.getState().historyStorageStatus).toMatchObject({
            status: "error",
        });
    });

    it("refreshes the active vault when a detached window receives an early storage event", async () => {
        disposeChatStoreRuntime();
        useVaultStore.setState({ vaultPath: "/vault" });
        let onStorageChanged:
            | ((event: {
                  payload: {
                      vaultKey: string;
                      generation: number;
                      status: "ready";
                      scope: "device" | "vault";
                      orphanedDeviceHistories: [];
                  };
              }) => void)
            | undefined;
        vi.mocked(listen).mockImplementationOnce(async (_event, callback) => {
            onStorageChanged = callback as typeof onStorageChanged;
            return () => undefined;
        });
        invokeMock.mockImplementation((command) => {
            if (command === "ai_get_history_storage_status") {
                return Promise.resolve({
                    vaultKey: "active-vault",
                    generation: 5,
                    status: "ready",
                    scope: "vault",
                    orphanedDeviceHistories: [],
                });
            }
            throw new Error(`Unexpected command: ${command}`);
        });

        initializeChatStoreRuntime();
        await Promise.resolve();
        onStorageChanged?.({
            payload: {
                vaultKey: "other-window-vault",
                generation: 9,
                status: "ready",
                scope: "device",
                orphanedDeviceHistories: [],
            },
        });
        await Promise.resolve();
        await Promise.resolve();
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(invokeMock).toHaveBeenCalledWith(
            "ai_get_history_storage_status",
            { vaultPath: "/vault" },
        );
        expect(useChatStore.getState().historyStorageStatus).toMatchObject({
            vaultKey: "active-vault",
            generation: 5,
            scope: "vault",
        });
    });

    it("refreshes the active vault when the window regains focus", async () => {
        disposeChatStoreRuntime();
        useVaultStore.setState({ vaultPath: "/vault" });
        invokeMock.mockImplementation((command) => {
            if (command === "ai_get_history_storage_status") {
                return Promise.resolve({
                    vaultKey: "vault-key",
                    generation: 2,
                    status: "ready",
                    scope: "device",
                    orphanedDeviceHistories: [],
                });
            }
            throw new Error(`Unexpected command: ${command}`);
        });
        initializeChatStoreRuntime();

        window.dispatchEvent(new Event("focus"));
        await Promise.resolve();

        expect(invokeMock).toHaveBeenCalledWith(
            "ai_get_history_storage_status",
            { vaultPath: "/vault" },
        );
    });

    it("changes the storage projection only after reconcile completes", async () => {
        disposeChatStoreRuntime();
        useVaultStore.setState({ vaultPath: "/vault" });
        useChatStore.setState({
            historyStorageStatus: {
                vaultKey: "vault-key",
                generation: 1,
                status: "ready",
                scope: "device",
                orphanedDeviceHistories: [],
            },
        });
        const reconcile = createDeferred<unknown>();
        invokeMock.mockImplementation((command) => {
            if (command === "reconcile_ai_history_storage") {
                return reconcile.promise;
            }
            if (command === "ai_load_session_histories") return Promise.resolve([]);
            throw new Error(`Unexpected command: ${command}`);
        });

        const change = useChatStore
            .getState()
            .changeAiHistoryStorage("/vault", "vault");
        expect(useChatStore.getState().historyStorageStatus).toMatchObject({
            scope: "device",
        });

        reconcile.resolve({
            completed: true,
            status: {
                vaultKey: "vault-key",
                generation: 2,
                status: "ready",
                scope: "vault",
                orphanedDeviceHistories: [],
            },
            historiesMoved: 0,
            attachmentsMoved: 0,
            conflicts: [],
        });

        await expect(change).resolves.toBe(true);
        expect(useChatStore.getState().historyStorageStatus).toMatchObject({
            generation: 2,
            scope: "vault",
        });
    });

    it("applies an adopted identity snapshot before reloading persisted history", async () => {
        disposeChatStoreRuntime();
        useVaultStore.setState({ vaultPath: "/vault" });
        useChatStore.setState({
            historyStorageVaultPath: "/vault",
            historyStorageStatus: {
                vaultKey: "vault-key",
                generation: 1,
                status: "recovery_required",
                details: {
                    reason: "filesystem_identity_changed",
                    message: "Identity changed.",
                    canReconcile: false,
                    canAdoptIdentity: true,
                    conflictingSessionIds: [],
                    conflictingAttachmentIds: [],
                    renamedDeviceHistory: false,
                },
            },
        });
        invokeMock.mockImplementation((command) => {
            if (command === "ai_adopt_history_storage_identity") {
                return Promise.resolve({
                    vaultKey: "vault-key",
                    generation: 2,
                    status: "ready",
                    scope: "device",
                    orphanedDeviceHistories: [],
                });
            }
            if (command === "ai_load_session_histories") {
                return Promise.resolve([]);
            }
            throw new Error(`Unexpected command: ${command}`);
        });

        await expect(
            useChatStore
                .getState()
                .adoptAiHistoryStorageIdentity(
                    "/vault",
                    "previous-identity",
                    "current-identity",
                ),
        ).resolves.toBe(true);

        expect(invokeMock).toHaveBeenCalledWith(
            "ai_adopt_history_storage_identity",
            {
                vaultPath: "/vault",
                expectedPreviousFilesystemIdentity: "previous-identity",
                expectedCurrentFilesystemIdentity: "current-identity",
            },
        );
        expect(useChatStore.getState().historyStorageStatus).toMatchObject({
            generation: 2,
            status: "ready",
            scope: "device",
        });
        expect(invokeMock).toHaveBeenCalledWith(
            "ai_load_session_histories",
            { vaultPath: "/vault", includeMessages: false, includeDiagnostics: true },
        );
    });

    it("refreshes identity recovery after a stale adoption fails", async () => {
        disposeChatStoreRuntime();
        useVaultStore.setState({ vaultPath: "/vault" });
        useChatStore.setState({
            historyStorageVaultPath: "/vault",
            historyStorageStatus: {
                vaultKey: "vault-key",
                generation: 1,
                status: "recovery_required",
                details: {
                    reason: "filesystem_identity_changed",
                    message: "Identity changed.",
                    canReconcile: false,
                    canAdoptIdentity: true,
                    conflictingSessionIds: [],
                    conflictingAttachmentIds: [],
                    renamedDeviceHistory: false,
                },
            },
        });
        invokeMock.mockImplementation((command) => {
            if (command === "ai_adopt_history_storage_identity") {
                return Promise.reject(new Error("stale identity"));
            }
            if (command === "ai_get_history_storage_status") {
                return Promise.resolve({
                    vaultKey: "vault-key",
                    generation: 2,
                    status: "recovery_required",
                    details: {
                        reason: "filesystem_identity_changed",
                        message: "Identity changed again.",
                        canReconcile: false,
                        canAdoptIdentity: true,
                        conflictingSessionIds: [],
                        conflictingAttachmentIds: [],
                        renamedDeviceHistory: false,
                    },
                });
            }
            throw new Error(`Unexpected command: ${command}`);
        });

        await expect(
            useChatStore
                .getState()
                .adoptAiHistoryStorageIdentity(
                    "/vault",
                    "previous-identity",
                    "current-identity",
                ),
        ).resolves.toBe(false);

        expect(useChatStore.getState().historyStorageStatus).toMatchObject({
            generation: 2,
            status: "recovery_required",
            details: { message: "Identity changed again." },
        });
        expect(invokeMock).not.toHaveBeenCalledWith(
            "ai_load_session_histories",
            expect.anything(),
        );
    });

    it("ignores a completed storage move after switching vaults", async () => {
        disposeChatStoreRuntime();
        useVaultStore.setState({ vaultPath: "/vault" });
        useChatStore.setState({
            historyStorageStatus: {
                vaultKey: "vault-key",
                generation: 1,
                status: "ready",
                scope: "device",
                orphanedDeviceHistories: [],
            },
        });
        const reconcile = createDeferred<unknown>();
        invokeMock.mockImplementation((command) => {
            if (command === "reconcile_ai_history_storage") {
                return reconcile.promise;
            }
            if (command === "ai_load_session_histories") {
                throw new Error("A stale vault must not reload its history inventory.");
            }
            throw new Error(`Unexpected command: ${command}`);
        });

        const change = useChatStore
            .getState()
            .changeAiHistoryStorage("/vault", "vault");
        useVaultStore.setState({ vaultPath: "/other-vault" });
        reconcile.resolve({
            completed: true,
            status: {
                vaultKey: "vault-key",
                generation: 2,
                status: "ready",
                scope: "vault",
                orphanedDeviceHistories: [],
            },
            historiesMoved: 0,
            attachmentsMoved: 0,
            conflicts: [],
        });

        await expect(change).resolves.toBe(true);
        expect(useChatStore.getState().historyStorageStatus).toMatchObject({
            generation: 1,
            scope: "device",
        });
        expect(invokeMock).not.toHaveBeenCalledWith(
            "ai_load_session_histories",
            expect.objectContaining({ vaultPath: "/vault" }),
        );
    });

    it("restores a valid persisted tool activity display preference", () => {
        localStorage.setItem(
            AI_PREFS_KEY,
            JSON.stringify({ toolActivityDisplayMode: "expanded" }),
        );

        resetChatStore();

        expect(useChatStore.getState().toolActivityDisplayMode).toBe(
            "expanded",
        );
    });

    it("normalizes an invalid persisted tool activity display preference", () => {
        localStorage.setItem(
            AI_PREFS_KEY,
            JSON.stringify({ toolActivityDisplayMode: "always-open" }),
        );

        resetChatStore();

        expect(useChatStore.getState().toolActivityDisplayMode).toBe(
            "collapsed",
        );
    });

    it("persists tool activity display updates globally", () => {
        useChatStore.getState().setToolActivityDisplayMode("hidden");

        expect(useChatStore.getState().toolActivityDisplayMode).toBe("hidden");
        expect(
            JSON.parse(localStorage.getItem(AI_PREFS_KEY) ?? "{}"),
        ).toMatchObject({ toolActivityDisplayMode: "hidden" });
    });

    it("restores persisted edit diff zoom from AI preferences", () => {
        localStorage.setItem(
            AI_PREFS_KEY,
            JSON.stringify({
                editDiffZoom: 0.88,
            }),
        );

        resetChatStore();

        expect(useChatStore.getState().editDiffZoom).toBe(0.88);
    });

    it("persists edit diff zoom updates rounded to two decimals", () => {
        useChatStore.getState().setEditDiffZoom(0.823);

        expect(useChatStore.getState().editDiffZoom).toBe(0.82);
        expect(
            JSON.parse(localStorage.getItem(AI_PREFS_KEY) ?? "{}"),
        ).toMatchObject({
            editDiffZoom: 0.82,
        });
    });

    it("uses a finite default for screenshot retention unless Forever is saved", () => {
        expect(useChatStore.getState().screenshotRetentionSeconds).toBe(1800);

        localStorage.setItem(
            AI_PREFS_KEY,
            JSON.stringify({
                screenshotRetentionSeconds: 0,
            }),
        );

        resetChatStore();

        expect(useChatStore.getState().screenshotRetentionSeconds).toBe(0);
    });

    it("migrates removed screenshot retention preferences into saved options", () => {
        localStorage.setItem(
            AI_PREFS_KEY,
            JSON.stringify({
                screenshotRetentionSeconds: 900,
            }),
        );

        resetChatStore();

        expect(useChatStore.getState().screenshotRetentionSeconds).toBe(1800);
        expect(
            JSON.parse(localStorage.getItem(AI_PREFS_KEY) ?? "{}"),
        ).toMatchObject({
            screenshotRetentionSeconds: 1800,
        });
    });

    it("persists only supported screenshot retention updates", () => {
        useChatStore.getState().setScreenshotRetentionSeconds(30);

        expect(useChatStore.getState().screenshotRetentionSeconds).toBe(60);
        expect(
            JSON.parse(localStorage.getItem(AI_PREFS_KEY) ?? "{}"),
        ).toMatchObject({
            screenshotRetentionSeconds: 60,
        });
    });

    it("keeps root backend streaming upserts from reviving stale sessions", () => {
        const session = createSessionWithTrackedFiles("root-session", []);
        useChatStore.getState().upsertSession(session, true);
        useChatStore.getState().upsertSession({
            ...session,
            status: "streaming",
            runtimeState: "live",
        });

        expect(
            useChatStore.getState().sessionsById["root-session"]?.status,
        ).toBe("idle");
    });

    it("allows backend streaming upserts to reactivate live child sessions", () => {
        const parent = createSessionWithTrackedFiles("parent-session", []);
        const child = {
            ...createSessionWithTrackedFiles("child-session", []),
            parentSessionId: "parent-session",
            runtimeSessionId: "child-runtime-session",
            runtimeState: "live" as const,
        };

        useChatStore.getState().upsertSession(parent, true);
        useChatStore.getState().upsertSession(child);
        useChatStore.getState().upsertSession({
            ...child,
            status: "streaming",
        });

        expect(
            useChatStore.getState().sessionsById["child-session"]?.status,
        ).toBe("streaming");
    });

    it("preserves manual renames when runtime titles arrive later", () => {
        const session = {
            ...createSessionWithTrackedFiles("live-session", []),
            persistedTitle: "Initial runtime title",
            customTitle: "Manual title",
            runtimeState: "live" as const,
        };

        useChatStore.getState().upsertSession(session, true);
        useChatStore.getState().upsertSession({
            ...session,
            persistedTitle: "Late ACP title",
            customTitle: null,
        });

        const updated = useChatStore.getState().sessionsById["live-session"];
        expect(updated?.customTitle).toBe("Manual title");
        expect(updated?.persistedTitle).toBe("Late ACP title");
    });

    it("continues rejecting unexpected non-active root session upserts", () => {
        useChatStore
            .getState()
            .upsertSession(createSessionWithTrackedFiles("unexpected-root", []));

        expect(
            useChatStore.getState().sessionsById["unexpected-root"],
        ).toBeUndefined();
    });

    it("hydrates trusted detached-window session groups without dropping relatives", () => {
        const parent = {
            ...createSessionWithTrackedFiles("parent-session", []),
            historySessionId: "parent-history",
        };
        const child = {
            ...createSessionWithTrackedFiles("child-session", []),
            historySessionId: "child-history",
            parentSessionId: "parent-history",
            runtimeSessionId: "child-runtime",
        };
        const sibling = {
            ...createSessionWithTrackedFiles("sibling-session", []),
            historySessionId: "sibling-history",
            parentSessionId: "parent-history",
            runtimeSessionId: "sibling-runtime",
        };

        useChatStore
            .getState()
            .upsertSession(child, true, { allowUnknownSession: true });
        useChatStore
            .getState()
            .upsertSession(parent, false, { allowUnknownSession: true });
        useChatStore
            .getState()
            .upsertSession(sibling, false, { allowUnknownSession: true });

        const state = useChatStore.getState();
        expect(state.activeSessionId).toBe("child-session");
        expect(state.sessionsById["child-session"]).toBeDefined();
        expect(state.sessionsById["parent-session"]).toBeDefined();
        expect(state.sessionsById["sibling-session"]).toBeDefined();
    });

    it("persists auto context per vault path", () => {
        useVaultStore.setState({ vaultPath: "/vaults/one" });
        resetChatStore();

        expect(useChatStore.getState().autoContextEnabled).toBe(false);

        useChatStore.getState().toggleAutoContext();

        expect(useChatStore.getState().autoContextEnabled).toBe(true);
        expect(localStorage.getItem(getAutoContextKey("/vaults/one"))).toBe(
            "true",
        );
        expect(localStorage.getItem(AI_PREFS_KEY)).toBeNull();
    });

    it("reloads auto context when switching vaults", () => {
        localStorage.setItem(getAutoContextKey("/vaults/one"), "false");
        localStorage.setItem(getAutoContextKey("/vaults/two"), "true");

        useVaultStore.setState({ vaultPath: "/vaults/one" });
        resetChatStore();
        expect(useChatStore.getState().autoContextEnabled).toBe(false);

        useVaultStore.setState({ vaultPath: "/vaults/two" });
        expect(useChatStore.getState().autoContextEnabled).toBe(true);

        useVaultStore.setState({ vaultPath: "/vaults/one" });
        expect(useChatStore.getState().autoContextEnabled).toBe(false);
    });

    it("restores persisted AI font families from preferences", () => {
        localStorage.setItem(
            AI_PREFS_KEY,
            JSON.stringify({
                composerFontFamily: "serif",
                chatFontFamily: "typewriter",
            }),
        );

        resetChatStore();

        expect(useChatStore.getState().composerFontFamily).toBe("serif");
        expect(useChatStore.getState().chatFontFamily).toBe("typewriter");
    });

    it("normalizes invalid persisted AI font families back to system", () => {
        localStorage.setItem(
            AI_PREFS_KEY,
            JSON.stringify({
                composerFontFamily: "not-a-font",
                chatFontFamily: "also-bad",
            }),
        );

        resetChatStore();

        expect(useChatStore.getState().composerFontFamily).toBe("system");
        expect(useChatStore.getState().chatFontFamily).toBe("system");
    });

    it("persists AI font family updates", () => {
        useChatStore.getState().setComposerFontFamily("reading");
        useChatStore.getState().setChatFontFamily("rounded");

        expect(useChatStore.getState().composerFontFamily).toBe("reading");
        expect(useChatStore.getState().chatFontFamily).toBe("rounded");
        expect(
            JSON.parse(localStorage.getItem(AI_PREFS_KEY) ?? "{}"),
        ).toMatchObject({
            composerFontFamily: "reading",
            chatFontFamily: "rounded",
        });
    });

    it("persists the context usage bar preference", () => {
        useChatStore.getState().setContextUsageBarEnabled(false);

        expect(useChatStore.getState().contextUsageBarEnabled).toBe(false);
        expect(
            JSON.parse(localStorage.getItem(AI_PREFS_KEY) ?? "{}"),
        ).toMatchObject({
            contextUsageBarEnabled: false,
        });
    });

    it("coalesces rapid AI preference storage events and applies only the latest values", () => {
        vi.useFakeTimers();

        localStorage.setItem(
            AI_PREFS_KEY,
            JSON.stringify({
                editDiffZoom: 0.8,
            }),
        );
        window.dispatchEvent(
            new StorageEvent("storage", {
                key: AI_PREFS_KEY,
                newValue: localStorage.getItem(AI_PREFS_KEY),
            }),
        );

        localStorage.setItem(
            AI_PREFS_KEY,
            JSON.stringify({
                editDiffZoom: 0.9,
            }),
        );
        window.dispatchEvent(
            new StorageEvent("storage", {
                key: AI_PREFS_KEY,
                newValue: localStorage.getItem(AI_PREFS_KEY),
            }),
        );

        expect(useChatStore.getState().editDiffZoom).toBe(0.72);

        vi.advanceTimersByTime(80);

        expect(useChatStore.getState().editDiffZoom).toBe(0.9);
        vi.useRealTimers();
    });

    it("synchronizes tool activity display changes from another window", () => {
        vi.useFakeTimers();

        localStorage.setItem(
            AI_PREFS_KEY,
            JSON.stringify({ toolActivityDisplayMode: "expanded" }),
        );
        window.dispatchEvent(
            new StorageEvent("storage", {
                key: AI_PREFS_KEY,
                newValue: localStorage.getItem(AI_PREFS_KEY),
            }),
        );

        vi.advanceTimersByTime(80);

        expect(useChatStore.getState().toolActivityDisplayMode).toBe(
            "expanded",
        );
        vi.useRealTimers();
    });

    it("ignores global AI preference storage events for auto context and syncs only the active vault key", () => {
        vi.useFakeTimers();

        useVaultStore.setState({ vaultPath: "/vaults/one" });
        resetChatStore();
        expect(useChatStore.getState().autoContextEnabled).toBe(false);

        localStorage.setItem(
            AI_PREFS_KEY,
            JSON.stringify({
                autoContextEnabled: false,
                editDiffZoom: 0.8,
            }),
        );
        window.dispatchEvent(
            new StorageEvent("storage", {
                key: AI_PREFS_KEY,
                newValue: localStorage.getItem(AI_PREFS_KEY),
            }),
        );

        vi.advanceTimersByTime(80);

        expect(useChatStore.getState().editDiffZoom).toBe(0.8);
        expect(useChatStore.getState().autoContextEnabled).toBe(false);

        localStorage.setItem(getAutoContextKey("/vaults/two"), "false");
        window.dispatchEvent(
            new StorageEvent("storage", {
                key: getAutoContextKey("/vaults/two"),
                newValue: "false",
            }),
        );

        vi.advanceTimersByTime(80);
        expect(useChatStore.getState().autoContextEnabled).toBe(false);

        localStorage.setItem(getAutoContextKey("/vaults/one"), "false");
        window.dispatchEvent(
            new StorageEvent("storage", {
                key: getAutoContextKey("/vaults/one"),
                newValue: "false",
            }),
        );

        vi.advanceTimersByTime(80);
        expect(useChatStore.getState().autoContextEnabled).toBe(false);
        vi.useRealTimers();
    });

    it("loads runtimes and creates an initial session", async () => {
        await useChatStore.getState().initialize();

        const state = useChatStore.getState();
        expect(state.runtimeConnectionByRuntimeId["codex-acp"]?.status).toBe(
            "ready",
        );
        // One backend runtime + the claude-code-terminal pseudo-runtime.
        expect(state.runtimes).toHaveLength(2);
        expect(state.activeSessionId).toBe("codex-session-1");
        expect(state.sessionsById["codex-session-1"]?.runtimeId).toBe(
            "codex-acp",
        );
    });

    it("keeps Claude Code available without making it the implicit default", async () => {
        localStorage.removeItem(AI_PREFS_KEY);
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "devtools_check_binary") {
                return { found: true };
            }

            if (command === "ai_create_session") {
                const runtimeId =
                    typeof args === "object" &&
                    args !== null &&
                    "input" in args
                        ? (args.input as { runtime_id?: string }).runtime_id
                        : null;

                expect(runtimeId).toBe("codex-acp");
                return sessionPayload;
            }

            return defaultInvokeImplementation(command, args);
        });

        await useChatStore.getState().initialize();

        const state = useChatStore.getState();
        expect(state.runtimes.map((runtime) => runtime.runtime.id)).toContain(
            CLAUDE_TERMINAL_RUNTIME_ID,
        );
        expect(
            state.setupStatusByRuntimeId[CLAUDE_TERMINAL_RUNTIME_ID],
        ).toMatchObject({
            authReady: true,
            binaryReady: true,
        });
        expect(state.selectedRuntimeId).toBe("codex-acp");
        expect(state.defaultRuntimeId).toBeNull();
        expect(state.activeSessionId).toBe("codex-session-1");
        expect(state.getDefaultNewChatRuntimeId()).toBe("codex-acp");
        expect(
            JSON.parse(localStorage.getItem(AI_PREFS_KEY) ?? "{}")
                .defaultRuntimeId,
        ).toBeUndefined();
    });

    it("migrates a Claude Code default back to the automatic ACP provider", async () => {
        localStorage.setItem(
            AI_PREFS_KEY,
            JSON.stringify({
                defaultRuntimeId: CLAUDE_TERMINAL_RUNTIME_ID,
            }),
        );
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "devtools_check_binary") {
                return { found: true };
            }

            return defaultInvokeImplementation(command, args);
        });

        await useChatStore
            .getState()
            .initialize({ createDefaultSession: false });

        const state = useChatStore.getState();
        expect(state.defaultRuntimeId).toBeNull();
        expect(state.selectedRuntimeId).toBe("codex-acp");
        expect(state.getDefaultNewChatRuntimeId()).toBe("codex-acp");
        expect(
            JSON.parse(localStorage.getItem(AI_PREFS_KEY) ?? "{}")
                .defaultRuntimeId,
        ).toBeUndefined();
    });

    it("keeps Automatic when the default is cleared during initialization", async () => {
        localStorage.setItem(
            AI_PREFS_KEY,
            JSON.stringify({ defaultRuntimeId: "codex-acp" }),
        );

        const setupDeferred = createDeferred<typeof readySetupStatus>();
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_get_setup_status") {
                return setupDeferred.promise;
            }

            return defaultInvokeImplementation(command, args);
        });

        const initializePromise = useChatStore
            .getState()
            .initialize({ createDefaultSession: false });
        await Promise.resolve();
        await Promise.resolve();

        useChatStore.getState().setDefaultRuntime(null);
        // Simulate a stale persisted snapshot still reporting the old explicit
        // default after the in-memory setting has already moved to Automatic.
        localStorage.setItem(
            AI_PREFS_KEY,
            JSON.stringify({ defaultRuntimeId: "codex-acp" }),
        );

        setupDeferred.resolve(readySetupStatus);
        await initializePromise;

        const state = useChatStore.getState();
        expect(state.defaultRuntimeId).toBeNull();
        expect(state.selectedRuntimeId).toBe("codex-acp");
        expect(state.getDefaultNewChatRuntimeId()).toBe("codex-acp");
    });

    it("falls back when a persisted default runtime is no longer available", async () => {
        localStorage.setItem(
            AI_PREFS_KEY,
            JSON.stringify({ defaultRuntimeId: "missing-runtime" }),
        );

        await useChatStore.getState().initialize();

        const state = useChatStore.getState();
        expect(state.defaultRuntimeId).toBeNull();
        expect(state.selectedRuntimeId).toBe("codex-acp");
        expect(state.getDefaultNewChatRuntimeId()).toBe("codex-acp");
        expect(state.sessionsById["codex-session-1"]?.runtimeId).toBe(
            "codex-acp",
        );
    });

    it("replaces a deleted custom default for new chats without touching live custom sessions", async () => {
        const customRuntimeId =
            "custom:123e4567-e89b-12d3-a456-426614174000";
        useChatStore.setState({
            runtimes: [
                {
                    runtime: {
                        id: customRuntimeId,
                        name: "Local reviewer",
                        description: "Custom ACP runtime.",
                        capabilities: ["create_session"],
                    },
                    models: [],
                    modes: [],
                    configOptions: [],
                },
                {
                    runtime: {
                        id: "codex-acp",
                        name: "Codex ACP",
                        description: "Codex runtime.",
                        capabilities: ["create_session"],
                    },
                    models: [],
                    modes: [],
                    configOptions: [],
                },
            ],
            setupStatusByRuntimeId: {
                [customRuntimeId]: {
                    ...readySetupStatusState,
                    runtimeId: customRuntimeId,
                    authMethod: "external",
                    authMethods: [],
                },
                "codex-acp": readySetupStatusState,
            },
            defaultRuntimeId: customRuntimeId,
            selectedRuntimeId: customRuntimeId,
            sessionsById: {
                "custom-session-1": {
                    ...createSessionWithTrackedFiles("custom-session-1", []),
                    runtimeId: customRuntimeId,
                    runtimeDisplayName: "Local reviewer",
                },
            },
            sessionOrder: ["custom-session-1"],
        });

        await useChatStore.getState().refreshRuntimeCatalog();

        const state = useChatStore.getState();
        expect(state.runtimes.map((runtime) => runtime.runtime.id)).toEqual([
            "codex-acp",
        ]);
        expect(state.defaultRuntimeId).toBe("codex-acp");
        expect(state.selectedRuntimeId).toBe("codex-acp");
        expect(state.sessionsById["custom-session-1"]?.runtimeId).toBe(
            customRuntimeId,
        );
    });

    it("falls back when a persisted Claude Code default is no longer ready", async () => {
        localStorage.setItem(
            AI_PREFS_KEY,
            JSON.stringify({
                defaultRuntimeId: CLAUDE_TERMINAL_RUNTIME_ID,
            }),
        );

        await useChatStore.getState().initialize();

        const state = useChatStore.getState();
        expect(
            state.setupStatusByRuntimeId[CLAUDE_TERMINAL_RUNTIME_ID],
        ).toMatchObject({
            authReady: false,
            binaryReady: false,
        });
        expect(state.defaultRuntimeId).toBeNull();
        expect(state.selectedRuntimeId).toBe("codex-acp");
        expect(state.getDefaultNewChatRuntimeId()).toBe("codex-acp");
    });

    it("keeps current runtime changes separate from the explicit default preference", () => {
        useChatStore.setState({
            runtimes: [
                {
                    runtime: { ...runtimePayload[0].runtime },
                    models: [],
                    modes: [],
                    configOptions: [],
                },
                {
                    runtime: {
                        ...runtimePayload[0].runtime,
                        id: "claude-acp",
                        name: "Claude ACP",
                    },
                    models: [],
                    modes: [],
                    configOptions: [],
                },
            ],
            setupStatusByRuntimeId: {
                "codex-acp": readySetupStatusState,
                "claude-acp": {
                    ...readySetupStatusState,
                    runtimeId: "claude-acp",
                },
            },
            selectedRuntimeId: "codex-acp",
        });

        useChatStore.getState().setDefaultRuntime("codex-acp");
        useChatStore.getState().setSelectedRuntime("claude-acp");

        const state = useChatStore.getState();
        expect(state.defaultRuntimeId).toBe("codex-acp");
        expect(state.selectedRuntimeId).toBe("claude-acp");
        expect(state.getDefaultNewChatRuntimeId()).toBe("codex-acp");
        expect(
            JSON.parse(localStorage.getItem(AI_PREFS_KEY) ?? "{}")
                .defaultRuntimeId,
        ).toBe("codex-acp");
    });

    it("uses the explicit default runtime when newSession is called without a runtime", async () => {
        useChatStore.setState({
            defaultRuntimeId: "codex-acp",
            selectedRuntimeId: CLAUDE_TERMINAL_RUNTIME_ID,
            runtimes: [
                {
                    runtime: { ...runtimePayload[0].runtime },
                    models: [],
                    modes: [],
                    configOptions: [],
                },
                {
                    runtime: {
                        id: CLAUDE_TERMINAL_RUNTIME_ID,
                        name: "Claude Code",
                        description: "Claude Code terminal pseudo-runtime",
                        capabilities: ["create_session"],
                    },
                    models: [],
                    modes: [],
                    configOptions: [],
                },
            ],
            setupStatusByRuntimeId: {
                "codex-acp": readySetupStatusState,
                [CLAUDE_TERMINAL_RUNTIME_ID]: {
                    ...readySetupStatusState,
                    runtimeId: CLAUDE_TERMINAL_RUNTIME_ID,
                    authMethod: "claude-code",
                },
            },
        });
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_get_setup_status") {
                expect(
                    (args as { runtimeId?: string } | undefined)?.runtimeId,
                ).toBe("codex-acp");
                return readySetupStatus;
            }
            if (command === "ai_create_session") {
                expect(
                    (
                        args as
                            | { input?: { runtime_id?: string } }
                            | undefined
                    )?.input?.runtime_id,
                ).toBe("codex-acp");
                return sessionPayload;
            }
            return defaultInvokeImplementation(command, args);
        });

        await useChatStore.getState().newSession();

        expect(invokeMock).toHaveBeenCalledWith(
            "ai_create_session",
            expect.objectContaining({
                input: expect.objectContaining({
                    runtime_id: "codex-acp",
                }),
            }),
        );
    });

    it("keeps sidebar pins when a provisional session becomes live", async () => {
        const provisionalSessionId = "pending-session";
        const liveSessionId = sessionPayload.session_id;
        usePinnedChatsStore.getState().pin(provisionalSessionId);
        useChatStore.setState((state) => ({
            ...state,
            runtimes: [
                {
                    runtime: runtimePayload[0].runtime,
                    models: [],
                    modes: [],
                    configOptions: [],
                },
            ],
            sessionsById: {
                [provisionalSessionId]: {
                    ...createSessionWithTrackedFiles(provisionalSessionId, []),
                    isPendingSessionCreation: true,
                },
            },
            sessionOrder: [provisionalSessionId],
            activeSessionId: provisionalSessionId,
            selectedRuntimeId: "codex-acp",
        }));

        const createdSessionId = await useChatStore
            .getState()
            .newSession("codex-acp", provisionalSessionId);

        expect(createdSessionId).toBe(liveSessionId);
        expect(usePinnedChatsStore.getState().entries).toEqual({
            [liveSessionId]: expect.objectContaining({
                pinnedAt: expect.any(Number),
            }),
        });
    });

    it("selects the first configured runtime on fresh boot", async () => {
        const claudeRuntimePayload = {
            runtime: {
                ...runtimePayload[0].runtime,
                id: "claude-acp",
                name: "Claude ACP",
                description: "Claude runtime embedded as an ACP sidecar.",
            },
            models: [],
            modes: [],
            config_options: [],
        };

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_list_runtimes") {
                return [runtimePayload[0], claudeRuntimePayload];
            }

            if (command === "ai_get_setup_status") {
                const runtimeId =
                    typeof args === "object" &&
                    args !== null &&
                    "runtimeId" in args
                        ? (args.runtimeId as string)
                        : null;

                if (runtimeId === "claude-acp") {
                    return {
                        ...readySetupStatus,
                        runtime_id: "claude-acp",
                        auth_method: "anthropic-api-key",
                    };
                }

                return {
                    ...readySetupStatus,
                    auth_ready: false,
                    onboarding_required: true,
                    message: "Connect Codex to continue.",
                };
            }

            if (command === "ai_create_session") {
                const runtimeId =
                    typeof args === "object" &&
                    args !== null &&
                    "input" in args
                        ? (args.input as { runtime_id?: string }).runtime_id
                        : null;

                expect(runtimeId).toBe("claude-acp");
                return {
                    ...sessionPayload,
                    session_id: "claude-session-1",
                    runtime_id: "claude-acp",
                };
            }

            return defaultInvokeImplementation(command, args);
        });

        await useChatStore.getState().initialize();

        const state = useChatStore.getState();
        expect(state.selectedRuntimeId).toBe("claude-acp");
        expect(state.activeSessionId).toBe("claude-session-1");
        expect(state.sessionsById["claude-session-1"]?.runtimeId).toBe(
            "claude-acp",
        );
    });

    it("reports session inventory load failures without pretending restoration succeeded", async () => {
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_list_sessions") {
                throw new Error("session discovery failed");
            }

            return defaultInvokeImplementation(command, args);
        });

        const result = await useChatStore.getState().initialize();

        expect(result).toEqual({ sessionInventoryLoaded: false });
        expect(useChatStore.getState().sessionsById).toEqual({});
        expect(
            useChatStore.getState().runtimeConnectionByRuntimeId["codex-acp"],
        ).toMatchObject({
            status: "error",
            message: "session discovery failed",
        });
    });

    it.each([false, true])("reactivates an archived chat on send (persisted: %s)", async (persisted) => {
        await useChatStore.getState().initialize();
        const sessionId = getActiveSessionId();
        const original = { ...useChatStore.getState().sessionsById[sessionId]!, historySessionId: sessionId };
        useChatStore.getState().upsertSession(original, true);
        const historyId = original.historySessionId!;
        useArchivedChatsStore.setState({ vaultPath: "/vault", entries: {} });
        useArchivedChatsStore.getState().archive(historyId);
        useArchivedChatsStore.getState().archive("unrelated-archived-chat");
        const resumedId = persisted ? "resumed-archived-chat" : sessionId;
        const resumeSession = vi.spyOn(useChatStore.getState(), "resumeSession");
        if (persisted) {
            useChatStore.getState().upsertSession({ ...original, runtimeState: "persisted_only" }, true);
            resumeSession.mockImplementation(async () => {
                useChatStore.getState().upsertSession({
                    ...original,
                    sessionId: resumedId,
                    runtimeSessionId: resumedId,
                    runtimeState: "live",
                }, true);
                return resumedId;
            });
        }
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_send_message") {
                return { ...sessionPayload, session_id: resumedId, status: "streaming" };
            }
            return defaultInvokeImplementation(command, args);
        });
        try {
            useChatStore.getState().setComposerParts(createTextParts("Continue archived chat"), sessionId);
            expect(useArchivedChatsStore.getState().isArchived(historyId)).toBe(true);
            await useChatStore.getState().sendMessage(sessionId);
            expect(useArchivedChatsStore.getState().isArchived(historyId)).toBe(false);
            expect(useArchivedChatsStore.getState().isArchived("unrelated-archived-chat")).toBe(true);
            expect(invokeMock).toHaveBeenCalledWith("ai_send_message", expect.objectContaining({ sessionId: resumedId }));
            expect(useChatStore.getState().sessionsById[resumedId]?.messages.some(
                message => message.role === "user" && message.content === "Continue archived chat",
            )).toBe(true);
            if (persisted) expect(resumeSession).toHaveBeenCalledWith(sessionId);
        } finally {
            resumeSession.mockRestore();
            useArchivedChatsStore.setState({ vaultPath: "/vault", entries: {} });
        }
    });

    it("keeps an archived chat archived when there is no message to send", async () => {
        await useChatStore.getState().initialize();
        const sessionId = getActiveSessionId();
        const historyId = useChatStore.getState().sessionsById[sessionId]!.historySessionId ?? sessionId;
        useArchivedChatsStore.setState({ vaultPath: "/vault", entries: {} });
        useArchivedChatsStore.getState().archive(historyId);
        try {
            useChatStore.getState().setComposerParts(createTextParts("   "), sessionId);
            await useChatStore.getState().sendMessage(sessionId);
            expect(useArchivedChatsStore.getState().isArchived(historyId)).toBe(true);
            expect(invokeMock.mock.calls.some(([command]) => command === "ai_send_message")).toBe(false);
        } finally {
            useArchivedChatsStore.setState({ vaultPath: "/vault", entries: {} });
        }
    });

    it("moves an existing session only after its turn completes", async () => {
        useUnreadChatsStore.setState({ entries: {} });
        await useChatStore.getState().initialize();
        const sessionId = getActiveSessionId();
        const other = createSessionWithTrackedFiles("other", []);
        useChatStore.getState().upsertSession(other, true);
        expect(useChatStore.getState().sessionOrder).toEqual(["other", sessionId]);
        await useChatStore.getState().loadSession(sessionId);
        expect(useChatStore.getState().sessionOrder).toEqual(["other", sessionId]);
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_send_message") return { ...sessionPayload, status: "streaming" };
            return defaultInvokeImplementation(command, args);
        });
        useChatStore.getState().setComposerParts(createTextParts("Next turn"), sessionId);
        await useChatStore.getState().sendMessage(sessionId);
        expect(useChatStore.getState().sessionOrder).toEqual(["other", sessionId]);
        useChatStore.getState().applyMessageCompleted({ session_id: sessionId, message_id: "partial", turn_complete: false });
        expect(useChatStore.getState().sessionOrder).toEqual(["other", sessionId]);
        expect(useUnreadChatsStore.getState().entries[sessionId]).toBeUndefined();
        useChatStore.getState().applyMessageCompleted({ session_id: sessionId, message_id: "final" });
        expect(useUnreadChatsStore.getState().entries[sessionId]).toBe(true);
        useUnreadChatsStore.getState().markRead(sessionId);
        expect(useChatStore.getState().sessionOrder).toEqual([sessionId, "other"]);
        useChatStore.getState().upsertSession({ ...other, status: "streaming" });
        useChatStore.getState().applyMessageCompleted({ session_id: "other", message_id: "other-result" });
        // A repeated final event must not promote it or mark it unread again.
        useChatStore.getState().applyMessageCompleted({ session_id: sessionId, message_id: "final" });
        expect(useChatStore.getState().sessionOrder).toEqual(["other", sessionId]);
        expect(useUnreadChatsStore.getState().entries[sessionId]).toBeUndefined();
    });

    it("starts a new local work cycle when sending a message", async () => {
        await useChatStore.getState().initialize();
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_send_message") {
                return {
                    ...sessionPayload,
                    status: "streaming",
                };
            }

            return defaultInvokeImplementation(command, args);
        });

        const activeSessionId = getActiveSessionId();
        useChatStore.getState().setComposerParts(createTextParts("Ship it"));

        await useChatStore.getState().sendMessage();

        const session = useChatStore.getState().sessionsById[activeSessionId]!;
        const userMessage = session.messages.at(-1);

        expect(session.activeWorkCycleId).toBeTruthy();
        expect(session.visibleWorkCycleId).toBe(session.activeWorkCycleId);
        expect(userMessage?.workCycleId).toBe(session.activeWorkCycleId);
        expect(useChatSubmissionStore.getState().submissionsBySessionId[activeSessionId]).toMatchObject({
            sessionId: activeSessionId,
            messageId: userMessage?.id,
        });
    });

    it("sends plain full paths to the agent for path-based composer parts", async () => {
        await useChatStore.getState().initialize();
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_send_message") {
                return {
                    ...sessionPayload,
                    status: "streaming",
                };
            }

            return sessionPayload;
        });

        useChatStore.getState().setComposerParts([
            { id: "text-1", type: "text", text: "Review " },
            {
                id: "mention-1",
                type: "mention",
                noteId: "notes/spec.md",
                label: "Spec",
                path: "notes/spec.md",
            },
            { id: "text-2", type: "text", text: " and " },
            {
                id: "folder-1",
                type: "folder_mention",
                label: "docs",
                folderPath: "docs",
            },
            { id: "text-3", type: "text", text: " with " },
            {
                id: "selection-1",
                type: "selection_mention",
                noteId: "notes/spec.md",
                label: "Lines 3-4",
                path: "notes/spec.md",
                selectedText: "selected",
                startLine: 3,
                endLine: 4,
            },
            { id: "text-4", type: "text", text: " plus " },
            {
                id: "file-1",
                type: "file_attachment",
                filePath: "/vault/docs/guide.md",
                mimeType: "text/markdown",
                label: "guide.md",
            },
        ]);

        await useChatStore.getState().sendMessage();

        const sendCall = invokeMock.mock.calls.find(
            ([command]) => command === "ai_send_message",
        );

        expect(sendCall).toBeTruthy();
        expect(sendCall?.[1]).toMatchObject({
            content:
                "Review /vault/notes/spec.md and /vault/docs with /vault/notes/spec.md:3-4 plus /vault/docs/guide.md",
        });
    });

    it("normalizes pasted screenshot parts into file attachments", async () => {
        await useChatStore.getState().initialize();
        const activeSessionId = getActiveSessionId();
        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    status: "waiting_permission",
                    attachments: [],
                },
            },
        }));
        useChatStore.getState().setComposerParts([
            { id: "text-1", type: "text", text: "Inspect " },
            {
                id: "screenshot-1",
                type: "screenshot",
                filePath: "/vault/assets/chat/screenshot.png",
                mimeType: "image/png",
                label: "Screenshot 10:32",
                createdAt: 123,
            },
        ]);

        await useChatStore.getState().sendMessage();

        const queuedMessage =
            useChatStore.getState().queuedMessagesBySessionId[
                activeSessionId
            ]?.[0];
        expect(queuedMessage?.prompt).toBe("Inspect");
        expect(queuedMessage?.attachments).toEqual([
            expect.objectContaining({
                type: "file",
                noteId: null,
                label: "Screenshot 10:32",
                path: null,
                filePath: "/vault/assets/chat/screenshot.png",
                mimeType: "image/png",
            }),
        ]);
    });

    it("keeps managed screenshot IDs through queue payloads without persisting a path", async () => {
        await useChatStore.getState().initialize();
        const activeSessionId = getActiveSessionId();
        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    status: "waiting_permission",
                    attachments: [],
                },
            },
        }));
        useChatStore.getState().setComposerParts([
            { id: "text-1", type: "text", text: "Inspect " },
            {
                id: "screenshot-1",
                type: "screenshot",
                managedAttachmentId:
                    "ma_0123456789abcdef0123456789abcdef" as ManagedAttachmentId,
                fileName: "pasted-image.png",
                mimeType: "image/png",
                label: "Screenshot 10:32",
                createdAt: 123,
            },
        ]);

        await useChatStore.getState().sendMessage();

        const queuedMessage =
            useChatStore.getState().queuedMessagesBySessionId[
                activeSessionId
            ]?.[0];
        expect(queuedMessage?.attachments).toEqual([
            expect.objectContaining({
                managedAttachmentId:
                    "ma_0123456789abcdef0123456789abcdef",
                fileName: "pasted-image.png",
                mimeType: "image/png",
            }),
        ]);
        expect(queuedMessage?.attachments[0]).not.toHaveProperty("filePath");
    });

    it("keeps draft screenshot identity in a queue without treating it as durable", async () => {
        await useChatStore.getState().initialize();
        const activeSessionId = getActiveSessionId();
        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    status: "waiting_permission",
                    attachments: [],
                },
            },
        }));
        useChatStore.getState().setComposerParts([
            { id: "text-1", type: "text", text: "Inspect " },
            {
                id: "screenshot-1",
                type: "screenshot",
                draftAttachmentId:
                    "da_0123456789abcdef0123456789abcdef" as DraftAttachmentId,
                fileName: "pasted-image.png",
                mimeType: "image/png",
                label: "Screenshot 10:32",
                createdAt: 123,
            },
        ]);

        await useChatStore.getState().sendMessage();

        const queuedMessage =
            useChatStore.getState().queuedMessagesBySessionId[
                activeSessionId
            ]?.[0];
        expect(queuedMessage?.composerParts).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    draftAttachmentId:
                        "da_0123456789abcdef0123456789abcdef",
                }),
            ]),
        );
        expect(queuedMessage?.attachments).toEqual([]);
    });

    it("releases queue-owned drafts when messages are removed or the queue is cleared", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();
        const activeSessionId = getActiveSessionId();
        const removedDraftId =
            "da_11111111111111111111111111111111" as DraftAttachmentId;
        const clearedDraftId =
            "da_22222222222222222222222222222222" as DraftAttachmentId;
        useChatStore
            .getState()
            .enqueueMessage(
                activeSessionId,
                createQueuedDraftMessage("remove-draft", removedDraftId),
            );
        useChatStore
            .getState()
            .enqueueMessage(
                activeSessionId,
                createQueuedDraftMessage("clear-draft", clearedDraftId),
            );

        useChatStore
            .getState()
            .removeQueuedMessage(activeSessionId, "remove-draft");
        expect(invokeMock).toHaveBeenCalledWith(
            "ai_delete_draft_attachment",
            expect.objectContaining({ draftAttachmentId: removedDraftId }),
        );

        useChatStore.getState().clearSessionQueue(activeSessionId);
        expect(invokeMock).toHaveBeenCalledWith(
            "ai_delete_draft_attachment",
            expect.objectContaining({ draftAttachmentId: clearedDraftId }),
        );
    });

    it("releases the removed draft when a queued edit is confirmed", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();
        const activeSessionId = getActiveSessionId();
        const draftAttachmentId =
            "da_33333333333333333333333333333333" as DraftAttachmentId;
        const queuedItem = createQueuedDraftMessage(
            "edited-draft",
            draftAttachmentId,
        );
        useChatStore.getState().enqueueMessage(activeSessionId, queuedItem);
        useChatStore.getState().editQueuedMessage(activeSessionId, queuedItem.id);
        useChatStore
            .getState()
            .setComposerParts([{ id: "text-edited", type: "text", text: "No image" }]);

        await useChatStore.getState().sendMessage(activeSessionId);

        expect(invokeMock).toHaveBeenCalledWith(
            "ai_delete_draft_attachment",
            expect.objectContaining({ draftAttachmentId }),
        );
    });

    it("releases a newly pasted draft when a queued edit is cancelled", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();
        const activeSessionId = getActiveSessionId();
        const draftAttachmentId =
            "da_88888888888888888888888888888888" as DraftAttachmentId;
        const queuedItem = createQueuedMessage("cancel-new-draft", "Original");
        useChatStore.getState().enqueueMessage(activeSessionId, queuedItem);
        useChatStore.getState().editQueuedMessage(activeSessionId, queuedItem.id);
        useChatStore.getState().setComposerParts([
            { id: "text-cancel", type: "text", text: "Changed " },
            createDraftScreenshotPart(draftAttachmentId),
        ]);

        useChatStore.getState().cancelQueuedMessageEdit(activeSessionId);

        expect(invokeMock).toHaveBeenCalledWith(
            "ai_delete_draft_attachment",
            expect.objectContaining({ draftAttachmentId }),
        );
    });

    it("promotes a retained queued-edit draft before releasing its local file", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();
        const activeSessionId = getActiveSessionId();
        const draftAttachmentId =
            "da_66666666666666666666666666666666" as DraftAttachmentId;
        const queuedItem = createQueuedDraftMessage(
            "retained-edit-draft",
            draftAttachmentId,
        );
        const lifecycle: string[] = [];
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_promote_draft_attachment") {
                lifecycle.push("promote");
                return {
                    attachment_id:
                        "ma_66666666666666666666666666666666",
                    file_name: "pasted-image.png",
                    mime_type: "image/png",
                };
            }
            if (command === "ai_delete_draft_attachment") {
                lifecycle.push("delete");
                return undefined;
            }
            return defaultInvokeImplementation(command, args);
        });
        useChatStore.getState().enqueueMessage(activeSessionId, queuedItem);
        useChatStore.getState().editQueuedMessage(activeSessionId, queuedItem.id);

        await useChatStore.getState().sendMessage(activeSessionId);

        expect(lifecycle).toEqual(["promote", "delete"]);
    });

    it("keeps a retained queued-edit draft owned while a stop is pending", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();
        const activeSessionId = getActiveSessionId();
        const draftAttachmentId =
            "da_77777777777777777777777777777777" as DraftAttachmentId;
        const queuedItem = createQueuedDraftMessage(
            "pending-stop-draft",
            draftAttachmentId,
        );
        let resolveCancel!: (session: typeof sessionPayload) => void;
        const cancelResult = new Promise<typeof sessionPayload>((resolve) => {
            resolveCancel = resolve;
        });
        const lifecycle: string[] = [];
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_cancel_turn") {
                return cancelResult;
            }
            if (command === "ai_promote_draft_attachment") {
                lifecycle.push("promote");
                return {
                    attachment_id:
                        "ma_77777777777777777777777777777777",
                    file_name: "pasted-image.png",
                    mime_type: "image/png",
                };
            }
            if (command === "ai_delete_draft_attachment") {
                lifecycle.push("delete");
                return undefined;
            }
            return defaultInvokeImplementation(command, args);
        });
        useChatStore.getState().enqueueMessage(activeSessionId, queuedItem);
        useChatStore.getState().editQueuedMessage(activeSessionId, queuedItem.id);
        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    status: "streaming",
                },
            },
        }));

        const stopping = useChatStore
            .getState()
            .stopStreaming(activeSessionId);
        await useChatStore.getState().sendMessage(activeSessionId);
        expect(lifecycle).toEqual([]);

        resolveCancel({ ...sessionPayload, status: "idle" });
        await stopping;
        await vi.waitFor(() => expect(lifecycle).toEqual(["promote", "delete"]));
    });

    it("preserves organization after failed history deletion and clears it only on success", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        const session = createSessionWithTrackedFiles("delete-organized", []);
        useChatStore.setState({ sessionsById: { [session.sessionId]: session }, sessionOrder: [session.sessionId] });
        useArchivedChatsStore.getState().archive(session.historySessionId!);
        usePinnedChatsStore.getState().pin(session.sessionId);
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_delete_session_history") throw new Error("disk unavailable");
            return defaultInvokeImplementation(command, args);
        });
        await expect(useChatStore.getState().deleteSession(session.sessionId)).rejects.toThrow("disk unavailable");
        expect(useArchivedChatsStore.getState().isArchived(session.historySessionId!)).toBe(true);
        expect(usePinnedChatsStore.getState().entries[session.sessionId]).toBeDefined();
        expect(useChatStore.getState().sessionsById[session.sessionId]).toBeDefined();
        invokeMock.mockImplementation(defaultInvokeImplementation);
        await useChatStore.getState().deleteSession(session.sessionId);
        expect(useArchivedChatsStore.getState().isArchived(session.historySessionId!)).toBe(false);
        expect(usePinnedChatsStore.getState().entries[session.sessionId]).toBeUndefined();
        expect(useChatStore.getState().sessionsById[session.sessionId]).toBeUndefined();
    });

    it("releases session-owned drafts when deleting one or all sessions", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();
        const firstSessionId = getActiveSessionId();
        const firstDraftId =
            "da_44444444444444444444444444444444" as DraftAttachmentId;
        useChatStore.setState((state) => ({
            composerPartsBySessionId: {
                ...state.composerPartsBySessionId,
                [firstSessionId]: [createDraftScreenshotPart(firstDraftId)],
            },
        }));

        await useChatStore.getState().deleteSession(firstSessionId);

        expect(invokeMock).toHaveBeenCalledWith(
            "ai_delete_draft_attachment",
            expect.objectContaining({ draftAttachmentId: firstDraftId }),
        );

        expect(useChatStore.getState().activeSessionId).toBeNull();
        await useChatStore.getState().newSession();
        const replacementSessionId = getActiveSessionId();
        const secondDraftId =
            "da_55555555555555555555555555555555" as DraftAttachmentId;
        useChatStore.setState((state) => ({
            composerPartsBySessionId: {
                ...state.composerPartsBySessionId,
                [replacementSessionId]: [
                    createDraftScreenshotPart(secondDraftId),
                ],
            },
        }));

        await useChatStore.getState().deleteAllSessions();

        expect(invokeMock).toHaveBeenCalledWith(
            "ai_delete_draft_attachment",
            expect.objectContaining({ draftAttachmentId: secondDraftId }),
        );
    });

    it("promotes drafts before optimistic persistence and runtime send", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();
        const activeSessionId = getActiveSessionId();
        const commandOrder: string[] = [];
        invokeMock.mockImplementation(async (command, args) => {
            commandOrder.push(command);
            if (command === "ai_promote_draft_attachment") {
                return {
                    attachment_id:
                        "ma_0123456789abcdef0123456789abcdef",
                    file_name: "pasted-image.png",
                    mime_type: "image/png",
                };
            }
            if (command === "ai_send_message") {
                return { ...sessionPayload, status: "streaming" };
            }
            if (
                command === "ai_save_session_history" ||
                command === "ai_delete_draft_attachment"
            ) {
                return undefined;
            }
            return defaultInvokeImplementation(command, args);
        });
        useChatStore.getState().setComposerParts([
            { id: "text-1", type: "text", text: "Inspect " },
            {
                id: "screenshot-1",
                type: "screenshot",
                draftAttachmentId:
                    "da_0123456789abcdef0123456789abcdef" as DraftAttachmentId,
                fileName: "pasted-image.png",
                mimeType: "image/png",
                label: "Screenshot 10:32",
                createdAt: 123,
            },
        ]);

        await useChatStore.getState().sendMessage();
        await vi.waitFor(() => {
            expect(commandOrder).toContain("ai_save_session_history");
        });

        const promotionIndex = commandOrder.indexOf(
            "ai_promote_draft_attachment",
        );
        expect(promotionIndex).toBeGreaterThanOrEqual(0);
        expect(promotionIndex).toBeLessThan(
            commandOrder.indexOf("ai_save_session_history"),
        );
        expect(promotionIndex).toBeLessThan(
            commandOrder.indexOf("ai_send_message"),
        );
        const userMessage = useChatStore
            .getState()
            .sessionsById[activeSessionId]?.messages.find(
                (message) => message.role === "user",
            );
        expect(userMessage?.attachments).toEqual([
            expect.objectContaining({
                managedAttachmentId:
                    "ma_0123456789abcdef0123456789abcdef",
                fileName: "pasted-image.png",
                mimeType: "image/png",
            }),
        ]);
        expect(userMessage?.attachments?.[0]).not.toHaveProperty(
            "draftAttachmentId",
        );
        expect(userMessage?.attachments?.[0]).not.toHaveProperty("filePath");
    });

    it("keeps the composer untouched when draft promotion fails", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();
        const activeSessionId = getActiveSessionId();
        const draftParts: AIComposerPart[] = [
            { id: "text-1", type: "text", text: "Inspect " },
            {
                id: "screenshot-1",
                type: "screenshot",
                draftAttachmentId:
                    "da_0123456789abcdef0123456789abcdef" as DraftAttachmentId,
                fileName: "pasted-image.png",
                mimeType: "image/png",
                label: "Screenshot 10:32",
                createdAt: 123,
            },
        ];
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_promote_draft_attachment") {
                throw new Error("disk full");
            }
            return defaultInvokeImplementation(command, args);
        });
        useChatStore.getState().setComposerParts(draftParts);

        await useChatStore.getState().sendMessage();

        expect(
            useChatStore.getState().composerPartsBySessionId[activeSessionId],
        ).toEqual(draftParts);
        expect(
            useChatStore
                .getState()
                .sessionsById[activeSessionId]?.messages.some(
                    (message) => message.role === "user",
                ),
        ).toBe(false);
        expect(invokeMock).not.toHaveBeenCalledWith(
            "ai_send_message",
            expect.anything(),
        );
        const savedHistories = invokeMock.mock.calls
            .filter(([command]) => command === "ai_save_session_history")
            .map(([, args]) => JSON.stringify(args));
        expect(savedHistories).not.toEqual(
            expect.arrayContaining([
                expect.stringContaining(
                    "da_0123456789abcdef0123456789abcdef",
                ),
            ]),
        );
    });

    it("owns the composer snapshot while promotion is pending", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();
        const activeSessionId = getActiveSessionId();
        const sentDraftId =
            "da_99999999999999999999999999999999" as DraftAttachmentId;
        const newDraftId =
            "da_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaab" as DraftAttachmentId;
        let resolvePromotion!: (value: {
            attachment_id: ManagedAttachmentId;
            file_name: string;
            mime_type: string;
        }) => void;
        const promotion = new Promise<{
            attachment_id: ManagedAttachmentId;
            file_name: string;
            mime_type: string;
        }>((resolve) => {
            resolvePromotion = resolve;
        });
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_promote_draft_attachment") return promotion;
            return defaultInvokeImplementation(command, args);
        });
        useChatStore.getState().setComposerParts([
            { id: "text-preflight", type: "text", text: "Send this " },
            createDraftScreenshotPart(sentDraftId),
        ]);

        const firstSend = useChatStore.getState().sendMessage(activeSessionId);
        expect(
            serializeComposerParts(
                useChatStore.getState().composerPartsBySessionId[
                    activeSessionId
                ] ?? [],
            ),
        ).toBe("");

        const duplicateSend = useChatStore
            .getState()
            .sendMessage(activeSessionId);
        useChatStore.getState().setComposerParts([
            { id: "text-after-preflight", type: "text", text: "Next message " },
            createDraftScreenshotPart(newDraftId),
        ]);
        resolvePromotion({
            attachment_id:
                "ma_99999999999999999999999999999999" as ManagedAttachmentId,
            file_name: "pasted-image.png",
            mime_type: "image/png",
        });
        await Promise.all([firstSend, duplicateSend]);

        expect(
            invokeMock.mock.calls.filter(
                ([command]) => command === "ai_promote_draft_attachment",
            ),
        ).toHaveLength(1);
        expect(
            invokeMock.mock.calls.filter(
                ([command]) => command === "ai_send_message",
            ),
        ).toHaveLength(1);
        expect(
            useChatStore.getState().composerPartsBySessionId[activeSessionId],
        ).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ text: "Next message " }),
                expect.objectContaining({ draftAttachmentId: newDraftId }),
            ]),
        );
        expect(
            useChatStore
                .getState()
                .sessionsById[activeSessionId]?.messages.filter(
                    (message) => message.role === "user",
                ),
        ).toHaveLength(1);
    });

    it("merges edits made while a failed promotion is pending", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();
        const activeSessionId = getActiveSessionId();
        const draftAttachmentId =
            "da_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as DraftAttachmentId;
        let rejectPromotion!: (reason: Error) => void;
        const promotion = new Promise<never>((_, reject) => {
            rejectPromotion = reject;
        });
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_promote_draft_attachment") return promotion;
            return defaultInvokeImplementation(command, args);
        });
        useChatStore.getState().setComposerParts([
            { id: "text-original", type: "text", text: "Original " },
            createDraftScreenshotPart(draftAttachmentId),
        ]);

        const sending = useChatStore.getState().sendMessage(activeSessionId);
        useChatStore.getState().setComposerParts([
            { id: "text-new", type: "text", text: "New input" },
        ]);
        rejectPromotion(new Error("disk full"));
        await sending;

        const restored =
            useChatStore.getState().composerPartsBySessionId[activeSessionId];
        expect(restored).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ text: "Original " }),
                expect.objectContaining({ draftAttachmentId }),
                expect.objectContaining({ text: "New input" }),
            ]),
        );
    });

    it("serializes queued promotion against a concurrent manual send", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();
        const activeSessionId = getActiveSessionId();
        const draftAttachmentId =
            "da_dddddddddddddddddddddddddddddddd" as DraftAttachmentId;
        let resolvePromotion!: (value: {
            attachment_id: ManagedAttachmentId;
            file_name: string;
            mime_type: string;
        }) => void;
        const promotion = new Promise<{
            attachment_id: ManagedAttachmentId;
            file_name: string;
            mime_type: string;
        }>((resolve) => {
            resolvePromotion = resolve;
        });
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_promote_draft_attachment") return promotion;
            return defaultInvokeImplementation(command, args);
        });
        useChatStore
            .getState()
            .enqueueMessage(
                activeSessionId,
                createQueuedDraftMessage("queued-preflight", draftAttachmentId),
            );

        const draining = useChatStore
            .getState()
            .tryDrainQueue(activeSessionId);
        await vi.waitFor(() => {
            expect(invokeMock).toHaveBeenCalledWith(
                "ai_promote_draft_attachment",
                expect.objectContaining({ draftAttachmentId }),
            );
        });
        useChatStore
            .getState()
            .setComposerParts([{ id: "manual", type: "text", text: "Manual" }]);
        const manualSend = useChatStore
            .getState()
            .sendMessage(activeSessionId);
        resolvePromotion({
            attachment_id:
                "ma_dddddddddddddddddddddddddddddddd" as ManagedAttachmentId,
            file_name: "pasted-image.png",
            mime_type: "image/png",
        });
        await Promise.all([draining, manualSend]);

        expect(
            invokeMock.mock.calls.filter(
                ([command]) => command === "ai_send_message",
            ),
        ).toHaveLength(1);
        expect(
            serializeComposerParts(
                useChatStore.getState().composerPartsBySessionId[
                    activeSessionId
                ] ?? [],
            ),
        ).toBe("Manual");
    });

    it("keeps draft identity stable when queued promotion fails and is retried", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();
        const activeSessionId = getActiveSessionId();
        const draftAttachmentId =
            "da_0123456789abcdef0123456789abcdef" as DraftAttachmentId;
        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    status: "waiting_permission",
                },
            },
        }));
        useChatStore.getState().setComposerParts([
            { id: "text-1", type: "text", text: "Inspect " },
            {
                id: "screenshot-1",
                type: "screenshot",
                draftAttachmentId,
                fileName: "pasted-image.png",
                mimeType: "image/png",
                label: "Screenshot 10:32",
                createdAt: 123,
            },
        ]);
        await useChatStore.getState().sendMessage();
        const queuedId = useChatStore.getState().queuedMessagesBySessionId[
            activeSessionId
        ]?.[0]?.id;
        expect(queuedId).toBeTruthy();

        let failPromotion = true;
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_promote_draft_attachment") {
                if (failPromotion) throw new Error("disk full");
                return {
                    attachment_id:
                        "ma_0123456789abcdef0123456789abcdef",
                    file_name: "pasted-image.png",
                    mime_type: "image/png",
                };
            }
            if (command === "ai_send_message") {
                return { ...sessionPayload, status: "streaming" };
            }
            if (
                command === "ai_save_session_history" ||
                command === "ai_delete_draft_attachment"
            ) {
                return undefined;
            }
            return defaultInvokeImplementation(command, args);
        });
        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    status: "idle",
                },
            },
        }));

        await useChatStore
            .getState()
            .retryQueuedMessage(activeSessionId, queuedId!);
        expect(
            useChatStore.getState().queuedMessagesBySessionId[activeSessionId]?.[0],
        ).toMatchObject({
            status: "failed",
            composerParts: expect.arrayContaining([
                expect.objectContaining({ draftAttachmentId }),
            ]),
        });

        failPromotion = false;
        await useChatStore
            .getState()
            .retryQueuedMessage(activeSessionId, queuedId!);

        const promotionCalls = invokeMock.mock.calls.filter(
            ([command]) => command === "ai_promote_draft_attachment",
        );
        expect(promotionCalls).toHaveLength(2);
        expect(promotionCalls.map(([, args]) => args)).toEqual([
            expect.objectContaining({ draftAttachmentId }),
            expect.objectContaining({ draftAttachmentId }),
        ]);
        const userMessage = useChatStore
            .getState()
            .sessionsById[activeSessionId]?.messages.find(
                (message) => message.role === "user",
            );
        expect(userMessage?.attachments).toEqual([
            expect.objectContaining({
                managedAttachmentId:
                    "ma_0123456789abcdef0123456789abcdef",
            }),
        ]);
    });

    it("restores a send-now queue item when draft promotion fails", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();
        const activeSessionId = getActiveSessionId();
        const draftAttachmentId =
            "da_0123456789abcdef0123456789abcdef" as DraftAttachmentId;
        const queuedItem: QueuedChatMessage = {
            ...createQueuedMessage("queued-draft", "Inspect screenshot"),
            composerParts: [
                { id: "text-1", type: "text", text: "Inspect " },
                {
                    id: "screenshot-1",
                    type: "screenshot",
                    draftAttachmentId,
                    fileName: "pasted-image.png",
                    mimeType: "image/png",
                    label: "Screenshot 10:32",
                    createdAt: 123,
                },
            ],
            attachments: [],
        };
        useChatStore.getState().enqueueMessage(activeSessionId, queuedItem);
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_promote_draft_attachment") {
                throw new Error("disk full");
            }
            return defaultInvokeImplementation(command, args);
        });

        await useChatStore
            .getState()
            .sendQueuedMessageNow(activeSessionId, queuedItem.id);

        expect(
            useChatStore.getState().queuedMessagesBySessionId[activeSessionId],
        ).toEqual([
            expect.objectContaining({
                id: queuedItem.id,
                status: "failed",
                composerParts: expect.arrayContaining([
                    expect.objectContaining({ draftAttachmentId }),
                ]),
            }),
        ]);
    });

    it("restores queued edit state when draft promotion fails", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();
        const activeSessionId = getActiveSessionId();
        const draftAttachmentId =
            "da_0123456789abcdef0123456789abcdef" as DraftAttachmentId;
        const queuedItem: QueuedChatMessage = {
            ...createQueuedMessage("queued-edit-draft", "Inspect screenshot"),
            composerParts: [
                { id: "text-1", type: "text", text: "Inspect " },
                {
                    id: "screenshot-1",
                    type: "screenshot",
                    draftAttachmentId,
                    fileName: "pasted-image.png",
                    mimeType: "image/png",
                    label: "Screenshot 10:32",
                    createdAt: 123,
                },
            ],
            attachments: [],
        };
        useChatStore.getState().enqueueMessage(activeSessionId, queuedItem);
        useChatStore.getState().editQueuedMessage(activeSessionId, queuedItem.id);
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_promote_draft_attachment") {
                throw new Error("disk full");
            }
            return defaultInvokeImplementation(command, args);
        });

        await useChatStore.getState().sendMessage(activeSessionId);

        expect(
            useChatStore.getState().queuedMessageEditBySessionId[activeSessionId],
        ).toMatchObject({
            item: {
                id: queuedItem.id,
                composerParts: expect.arrayContaining([
                    expect.objectContaining({ draftAttachmentId }),
                ]),
            },
        });
        expect(
            useChatStore.getState().composerPartsBySessionId[activeSessionId],
        ).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ draftAttachmentId }),
            ]),
        );
    });

    it("normalizes image file attachment parts into the same file attachment shape", async () => {
        await useChatStore.getState().initialize();
        const activeSessionId = getActiveSessionId();
        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    status: "waiting_permission",
                    attachments: [],
                },
            },
        }));
        useChatStore.getState().setComposerParts([
            { id: "text-1", type: "text", text: "Inspect " },
            {
                id: "file-1",
                type: "file_attachment",
                filePath: "/vault/assets/chat/frame.jpg",
                mimeType: "image/jpeg",
                label: "frame.jpg",
            },
        ]);

        await useChatStore.getState().sendMessage();

        const queuedMessage =
            useChatStore.getState().queuedMessagesBySessionId[
                activeSessionId
            ]?.[0];
        expect(queuedMessage?.prompt).toBe("Inspect");
        expect(queuedMessage?.attachments).toEqual([
            expect.objectContaining({
                type: "file",
                noteId: null,
                label: "frame.jpg",
                path: null,
                filePath: "/vault/assets/chat/frame.jpg",
                mimeType: "image/jpeg",
            }),
        ]);
    });

    it("allows image-only composer messages without echoing the image path into the prompt", async () => {
        await useChatStore.getState().initialize();
        const activeSessionId = getActiveSessionId();
        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    status: "waiting_permission",
                    attachments: [],
                },
            },
        }));
        useChatStore.getState().setComposerParts([
            {
                id: "screenshot-1",
                type: "screenshot",
                filePath: "/vault/assets/chat/screenshot.png",
                mimeType: "image/png",
                label: "Screenshot 10:32",
                createdAt: 123,
            },
        ]);

        await useChatStore.getState().sendMessage();

        const queuedMessage =
            useChatStore.getState().queuedMessagesBySessionId[
                activeSessionId
            ]?.[0];
        expect(queuedMessage).toMatchObject({
            content: "[Screenshot 10:32]",
            prompt: "",
            attachments: [
                expect.objectContaining({
                    filePath: "/vault/assets/chat/screenshot.png",
                    mimeType: "image/png",
                }),
            ],
        });
    });

    it("copies pasted screenshot attachments onto the optimistic user message", async () => {
        await useChatStore.getState().initialize();
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_send_message") {
                return {
                    ...sessionPayload,
                    status: "streaming",
                };
            }

            return defaultInvokeImplementation(command, args);
        });
        useChatStore.getState().setComposerParts([
            { id: "text-1", type: "text", text: "Inspect " },
            {
                id: "screenshot-1",
                type: "screenshot",
                filePath: "/vault/assets/chat/screenshot.png",
                mimeType: "image/png",
                label: "Screenshot 10:32",
                createdAt: 123,
            },
        ]);

        await useChatStore.getState().sendMessage();

        const activeSessionId = getActiveSessionId();
        const userMessage =
            useChatStore.getState().sessionsById[activeSessionId]?.messages[0];
        expect(userMessage).toMatchObject({
            role: "user",
            attachments: [
                expect.objectContaining({
                    type: "file",
                    noteId: null,
                    label: "Screenshot 10:32",
                    path: null,
                    filePath: "/vault/assets/chat/screenshot.png",
                    mimeType: "image/png",
                }),
            ],
        });
    });

    it("carries queued screenshot attachments into the sent user message", async () => {
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_send_message") {
                return {
                    ...sessionPayload,
                    status: "streaming",
                    session_id:
                        typeof args === "object" &&
                        args !== null &&
                        "sessionId" in args &&
                        typeof args.sessionId === "string"
                            ? args.sessionId
                            : sessionPayload.session_id,
                };
            }

            return defaultInvokeImplementation(command, args);
        });

        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    status: "streaming",
                    attachments: [],
                },
            },
        }));
        useChatStore.getState().setComposerParts([
            { id: "text-1", type: "text", text: "Inspect " },
            {
                id: "screenshot-1",
                type: "screenshot",
                filePath: "/vault/assets/chat/screenshot.png",
                mimeType: "image/png",
                label: "Screenshot 10:32",
                createdAt: 123,
            },
        ]);

        await useChatStore.getState().sendMessage();

        const queuedMessage =
            useChatStore.getState().queuedMessagesBySessionId[
                activeSessionId
            ]?.[0];
        expect(queuedMessage?.prompt).toBe("Inspect");
        expect(queuedMessage?.attachments).toEqual([
            expect.objectContaining({
                type: "file",
                noteId: null,
                label: "Screenshot 10:32",
                path: null,
                filePath: "/vault/assets/chat/screenshot.png",
                mimeType: "image/png",
            }),
        ]);

        useChatStore.getState().applyMessageCompleted({
            session_id: activeSessionId,
            message_id: "assistant-1",
        });
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(
            invokeMock.mock.calls.some(
                ([command, payload]) =>
                    command === "ai_send_message" &&
                    typeof payload === "object" &&
                    payload !== null &&
                    "content" in payload &&
                    payload.content === "Inspect" &&
                    "attachments" in payload &&
                    Array.isArray(payload.attachments) &&
                    payload.attachments.some(
                        (attachment) =>
                            attachment.filePath ===
                                "/vault/assets/chat/screenshot.png" &&
                            attachment.mimeType === "image/png",
                    ),
            ),
        ).toBe(true);
        expect(
            useChatStore
                .getState()
                .sessionsById[activeSessionId]?.messages.some(
                    (message) =>
                        message.role === "user" &&
                        message.attachments?.some(
                            (attachment) =>
                                attachment.filePath ===
                                    "/vault/assets/chat/screenshot.png" &&
                                attachment.mimeType === "image/png",
                        ),
                ),
        ).toBe(true);
    });

    it("does not synthesize legacy auto-context attachments when sending a plain composer message", async () => {
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [
                {
                    id: "notes/current",
                    path: "/vault/notes/current.md",
                    title: "Current",
                    modified_at: 0,
                    created_at: 0,
                },
            ],
        });
        useEditorStore.setState({
            tabs: [
                {
                    id: "note-tab",
                    kind: "note",
                    noteId: "notes/current",
                    title: "Current",
                    content: "- [ ] Win bug",
                    history: [],
                    historyIndex: 0,
                },
            ],
            activeTabId: "note-tab",
            activationHistory: ["note-tab"],
            tabNavigationHistory: ["note-tab"],
            tabNavigationIndex: 0,
            currentSelection: {
                noteId: "notes/current",
                path: "/vault/notes/current.md",
                text: "- [ ] Win bug",
                from: 0,
                to: 13,
                startLine: 11,
                endLine: 11,
            },
        });
        await useChatStore.getState().initialize();
        const activeSessionId = getActiveSessionId();
        useChatStore.setState((state) => ({
            autoContextEnabled: true,
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    status: "waiting_permission",
                    attachments: [],
                },
            },
        }));
        useChatStore.getState().setComposerParts(createTextParts("Check this"));

        await useChatStore.getState().sendMessage();

        const queuedMessage =
            useChatStore.getState().queuedMessagesBySessionId[
                activeSessionId
            ]?.[0];

        expect(queuedMessage?.attachments).toEqual([]);
    });

    it("keeps the previous visible work cycle while its permission buffer is unresolved", async () => {
        await useChatStore.getState().initialize();
        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_send_message") {
                return {
                    ...sessionPayload,
                    status: "streaming",
                };
            }

            return sessionPayload;
        });

        const activeSessionId = getActiveSessionId();
        const session = useChatStore.getState().sessionsById[activeSessionId]!;

        useChatStore.setState({
            sessionsById: {
                ...useChatStore.getState().sessionsById,
                [activeSessionId]: {
                    ...session,
                    activeWorkCycleId: "cycle-old",
                    visibleWorkCycleId: "cycle-old",
                    messages: [
                        {
                            id: "permission:req-1",
                            role: "assistant",
                            kind: "permission",
                            content: "Edit watcher",
                            title: "Permission request",
                            timestamp: Date.now() - 1_000,
                            workCycleId: "cycle-old",
                            permissionRequestId: "req-1",
                            permissionOptions: [
                                {
                                    option_id: "allow_once",
                                    name: "Allow once",
                                    kind: "allow_once",
                                },
                            ],
                            diffs: [
                                {
                                    path: "/vault/src/watcher.rs",
                                    kind: "update",
                                    old_text: "old line",
                                    new_text: "new line",
                                },
                            ],
                            meta: {
                                status: "pending",
                                target: "/vault/src/watcher.rs",
                            },
                        },
                    ],
                },
            },
        });

        useChatStore
            .getState()
            .setComposerParts(createTextParts("Second turn"));
        await useChatStore.getState().sendMessage();

        const updatedSession =
            useChatStore.getState().sessionsById[activeSessionId]!;
        const userMessages = updatedSession.messages.filter(
            (message) => message.role === "user",
        );

        expect(updatedSession.activeWorkCycleId).toBeTruthy();
        expect(updatedSession.activeWorkCycleId).not.toBe("cycle-old");
        expect(updatedSession.visibleWorkCycleId).toBe("cycle-old");
        expect(userMessages.at(-1)?.workCycleId).toBe(
            updatedSession.activeWorkCycleId,
        );
    });

    it("keeps accumulated tracked edits visible when a new prompt starts before the previous review is resolved", async () => {
        await useChatStore.getState().initialize();
        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_send_message") {
                return {
                    ...sessionPayload,
                    status: "streaming",
                };
            }

            return sessionPayload;
        });

        const activeSessionId = getActiveSessionId();
        const session = useChatStore.getState().sessionsById[activeSessionId]!;
        const firstTracked = createTrackedFile(
            "/vault/src/watcher.rs",
            "original",
            "first edit",
        );

        useChatStore.setState({
            sessionsById: {
                ...useChatStore.getState().sessionsById,
                [activeSessionId]: {
                    ...session,
                    activeWorkCycleId: "cycle-old",
                    visibleWorkCycleId: "cycle-old",
                    actionLog: setTrackedFilesForWorkCycle(
                        emptyActionLogState(),
                        "cycle-old",
                        {
                            [firstTracked.identityKey]: firstTracked,
                        },
                    ),
                    messages: [
                        {
                            id: "permission:req-1",
                            role: "assistant",
                            kind: "permission",
                            content: "Edit watcher",
                            title: "Permission request",
                            timestamp: Date.now() - 1_000,
                            workCycleId: "cycle-old",
                            permissionRequestId: "req-1",
                            permissionOptions: [
                                {
                                    option_id: "allow_once",
                                    name: "Allow once",
                                    kind: "allow_once",
                                },
                            ],
                            diffs: [
                                {
                                    path: "/vault/src/watcher.rs",
                                    kind: "update",
                                    old_text: "original",
                                    new_text: "first edit",
                                },
                            ],
                            meta: {
                                status: "pending",
                                target: "/vault/src/watcher.rs",
                            },
                        },
                    ],
                },
            },
        });

        useChatStore
            .getState()
            .setComposerParts(createTextParts("Second turn"));
        await useChatStore.getState().sendMessage();

        let updatedSession =
            useChatStore.getState().sessionsById[activeSessionId]!;
        expect(updatedSession.visibleWorkCycleId).toBe("cycle-old");
        expect(updatedSession.activeWorkCycleId).not.toBe("cycle-old");
        expect(getVisibleBuffer(activeSessionId)).toMatchObject([
            {
                identityKey: "/vault/src/watcher.rs",
                diffBase: "original",
                currentText: "first edit",
            },
        ]);

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-cycle-b-same-file",
            title: "Edit watcher",
            kind: "edit",
            status: "completed",
            target: "/vault/src/watcher.rs",
            summary: "Updated watcher.rs again",
            diffs: [
                {
                    path: "/vault/src/watcher.rs",
                    kind: "update",
                    old_text: "first edit",
                    new_text: "second edit",
                },
            ],
        });

        updatedSession = useChatStore.getState().sessionsById[activeSessionId]!;
        expect(getVisibleBuffer(activeSessionId)).toMatchObject([
            {
                identityKey: "/vault/src/watcher.rs",
                diffBase: "original",
                currentText: "second edit",
            },
        ]);
        const oldCycleTracked =
            updatedSession.actionLog?.trackedFilesByWorkCycleId?.["cycle-old"];
        expect(
            oldCycleTracked == null ||
                Object.keys(oldCycleTracked).length === 0,
        ).toBe(true);
    });

    it("reloads an open markdown note when agent diffs are consolidated", async () => {
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [
                {
                    id: "notes/current",
                    path: "/vault/notes/current.md",
                    title: "Current",
                    modified_at: 0,
                    created_at: 0,
                },
            ],
        });
        useEditorStore.setState({
            tabs: [
                {
                    id: "tab-1",
                    kind: "note",
                    noteId: "notes/current",
                    title: "Current",
                    content: "old line",
                    history: [],
                    historyIndex: 0,
                },
            ],
            activeTabId: "tab-1",
            activationHistory: ["tab-1"],
            tabNavigationHistory: ["tab-1"],
            tabNavigationIndex: 0,
        });
        await useChatStore.getState().initialize();
        const stopSync = subscribeEditorReviewSync(() =>
            resolveEditorTargetForOpenTab(
                (() => {
                    const activeTab =
                        useEditorStore
                            .getState()
                            .tabs.find(
                                (tab) =>
                                    tab.id ===
                                    useEditorStore.getState().activeTabId,
                            ) ?? null;
                    return activeTab && isNoteTab(activeTab) ? activeTab : null;
                })(),
            ),
        );

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-open-note-sync",
            title: "Edit current note",
            kind: "edit",
            status: "completed",
            target: "/vault/notes/current.md",
            summary: "Updated current.md",
            diffs: [
                {
                    path: "/vault/notes/current.md",
                    kind: "update",
                    old_text: "old line",
                    new_text: "new line",
                },
            ],
        });

        await new Promise((resolve) => setTimeout(resolve, 0));

        const editorState = useEditorStore.getState();
        const tab = editorState.tabs[0];
        expect(tab).toMatchObject({
            noteId: "notes/current",
            content: "new line",
        });
        expect(editorState._pendingForceReloads.has("notes/current")).toBe(
            true,
        );
        expect(editorState._noteReloadMetadata["notes/current"]).toMatchObject({
            origin: "agent",
            revision: 0,
            contentHash: null,
        });
        stopSync();
    });

    it("reloads an open text file tab when agent diffs are consolidated", async () => {
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [],
        });
        useEditorStore.setState({
            tabs: [
                {
                    id: "tab-1",
                    kind: "file",
                    relativePath: "src/watcher.rs",
                    path: "/vault/src/watcher.rs",
                    title: "watcher.rs",
                    content: "old line",
                    mimeType: "text/rust",
                    viewer: "text",
                    history: [],
                    historyIndex: 0,
                },
            ],
            activeTabId: "tab-1",
            activationHistory: ["tab-1"],
            tabNavigationHistory: ["tab-1"],
            tabNavigationIndex: 0,
        });
        await useChatStore.getState().initialize();
        const stopSync = subscribeEditorReviewSync(() =>
            resolveEditorTargetForOpenTab(
                (() => {
                    const activeTab =
                        useEditorStore
                            .getState()
                            .tabs.find(
                                (tab) =>
                                    tab.id ===
                                    useEditorStore.getState().activeTabId,
                            ) ?? null;
                    return activeTab && isFileTab(activeTab) ? activeTab : null;
                })(),
            ),
        );

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-open-file-sync",
            title: "Edit watcher",
            kind: "edit",
            status: "completed",
            target: "/vault/src/watcher.rs",
            summary: "Updated watcher.rs",
            diffs: [
                {
                    path: "/vault/src/watcher.rs",
                    kind: "update",
                    old_text: "old line",
                    new_text: "new line",
                },
            ],
        });

        await new Promise((resolve) => setTimeout(resolve, 0));

        const editorState = useEditorStore.getState();
        const tab = editorState.tabs[0];
        expect(tab).toMatchObject({
            kind: "file",
            relativePath: "src/watcher.rs",
            content: "new line",
        });
        expect(editorState._pendingForceFileReloads.has("src/watcher.rs")).toBe(
            true,
        );
        stopSync();
    });

    it("clears the auth error banner when setup status becomes ready again", async () => {
        useChatStore.setState({
            runtimes: [
                {
                    runtime: { ...runtimePayload[0].runtime },
                    models: [],
                    modes: [],
                    configOptions: [],
                },
            ],
            runtimeConnectionByRuntimeId: {
                "codex-acp": {
                    status: "error",
                    message:
                        "You were signed out. Reconnect in AI setup to continue chatting.",
                },
            },
            setupStatusByRuntimeId: {
                "codex-acp": {
                    ...readySetupStatusState,
                    authReady: false,
                    onboardingRequired: true,
                },
            },
            selectedRuntimeId: "codex-acp",
        });

        await useChatStore.getState().refreshSetupStatus();

        expect(
            useChatStore.getState().runtimeConnectionByRuntimeId["codex-acp"],
        ).toEqual({
            status: "ready",
            message: null,
        });
    });

    it("clears the auth error banner after startAuth succeeds", async () => {
        useChatStore.setState({
            runtimes: [
                {
                    runtime: { ...runtimePayload[0].runtime },
                    models: [],
                    modes: [],
                    configOptions: [],
                },
            ],
            runtimeConnectionByRuntimeId: {
                "codex-acp": {
                    status: "error",
                    message:
                        "You were signed out. Reconnect in AI setup to continue chatting.",
                },
            },
            setupStatusByRuntimeId: {
                "codex-acp": {
                    ...readySetupStatusState,
                    authReady: false,
                    onboardingRequired: true,
                },
            },
            selectedRuntimeId: "codex-acp",
        });

        await useChatStore.getState().startAuth({
            methodId: "openai-api-key",
            codexApiKey: { action: "unchanged" },
            openaiApiKey: { action: "unchanged" },
            gatewayHeaders: { action: "unchanged" },
            anthropicCustomHeaders: { action: "unchanged" },
            anthropicAuthToken: { action: "unchanged" },
        });

        expect(
            useChatStore.getState().runtimeConnectionByRuntimeId["codex-acp"],
        ).toEqual({
            status: "ready",
            message: null,
        });
    });

    it("sends Grok setup and auth payloads through the selected runtime", async () => {
        const grokSetupStatus = {
            ...readySetupStatus,
            runtime_id: "grok-acp",
            binary_path: "/usr/local/bin/grok",
            binary_source: "custom",
            auth_method: "xai-api-key",
            auth_methods: [
                {
                    id: "grok-login",
                    name: "Grok login",
                    description: "Open the Grok CLI sign-in flow.",
                },
                {
                    id: "xai-api-key",
                    name: "xAI API key",
                    description: "Use an xAI API key stored locally.",
                },
            ],
        };
        const grokDescriptor = {
            runtime: {
                ...runtimePayload[0].runtime,
                id: "grok-acp",
                name: "Grok ACP",
            },
            models: [],
            modes: [],
            configOptions: [],
        };
        const calls: Array<{ command: string; args: unknown }> = [];
        invokeMock.mockImplementation(async (command, args) => {
            calls.push({ command, args });
            if (command === "ai_update_setup") {
                return grokSetupStatus;
            }
            if (command === "ai_start_auth") {
                return {
                    ...grokSetupStatus,
                    auth_method: "grok-login",
                    onboarding_required: false,
                };
            }
            if (
                command === "ai_save_session_history" ||
                command === "ai_prune_session_histories"
            ) {
                return undefined;
            }
            return defaultInvokeImplementation(command, args);
        });

        useChatStore.setState({
            selectedRuntimeId: "grok-acp",
            runtimes: [grokDescriptor],
            setupStatusByRuntimeId: {
                "grok-acp": {
                    ...readySetupStatusState,
                    runtimeId: "grok-acp",
                    authReady: false,
                    onboardingRequired: false,
                },
            },
        });

        await useChatStore.getState().saveSetup({
            customBinaryPath: "/usr/local/bin/grok",
            codexApiKey: { action: "unchanged" },
            openaiApiKey: { action: "unchanged" },
            xaiApiKey: { action: "set", value: "xai-test-secret" },
            gatewayHeaders: { action: "unchanged" },
            anthropicCustomHeaders: { action: "unchanged" },
            anthropicAuthToken: { action: "unchanged" },
            anthropicApiKey: { action: "unchanged" },
        });
        await useChatStore.getState().startAuth({
            runtimeId: "grok-acp",
            methodId: "grok-login",
            codexApiKey: { action: "unchanged" },
            openaiApiKey: { action: "unchanged" },
            xaiApiKey: { action: "unchanged" },
            gatewayHeaders: { action: "unchanged" },
            anthropicCustomHeaders: { action: "unchanged" },
            anthropicAuthToken: { action: "unchanged" },
            anthropicApiKey: { action: "unchanged" },
        });

        expect(calls).toContainEqual(
            expect.objectContaining({
                command: "ai_update_setup",
                args: expect.objectContaining({
                    runtimeId: "grok-acp",
                    input: expect.objectContaining({
                        custom_binary_path: "/usr/local/bin/grok",
                        xai_api_key: {
                            action: "set",
                            value: "xai-test-secret",
                        },
                    }),
                }),
            }),
        );
        expect(calls).toContainEqual(
            expect.objectContaining({
                command: "ai_start_auth",
                args: {
                    input: {
                        method_id: "grok-login",
                        runtimeId: "grok-acp",
                    },
                    vaultPath: null,
                },
            }),
        );
        expect(useChatStore.getState().selectedRuntimeId).toBe("grok-acp");
        expect(
            useChatStore.getState().setupStatusByRuntimeId["grok-acp"],
        ).toMatchObject({
            runtimeId: "grok-acp",
            authReady: true,
            authMethod: "grok-login",
            onboardingRequired: false,
        });
    });

    it("opens the selected runtime after onboarding completes while another runtime is active", async () => {
        const claudeReadySetupStatus = {
            ...readySetupStatus,
            runtime_id: "claude-acp",
            auth_method: "claude-login",
        };
        const codexSession = {
            sessionId: "codex-session-1",
            historySessionId: "codex-session-1",
            runtimeId: "codex-acp",
            modelId: "test-model",
            modeId: "default",
            status: "idle" as const,
            models: [],
            modes: [],
            configOptions: [],
            messages: [],
            attachments: [],
            runtimeState: "live" as const,
        };

        useChatStore.setState((state) => ({
            ...state,
            runtimes: [
                {
                    runtime: runtimePayload[0].runtime,
                    models: [],
                    modes: [],
                    configOptions: [],
                },
                {
                    runtime: {
                        id: "claude-acp",
                        name: "Claude ACP",
                        description:
                            "Claude runtime embedded as an ACP sidecar.",
                        capabilities: [
                            "attachments",
                            "permissions",
                            "plans",
                            "create_session",
                        ],
                    },
                    models: [],
                    modes: [],
                    configOptions: [],
                },
            ],
            sessionsById: {
                [codexSession.sessionId]: codexSession,
            },
            sessionOrder: [codexSession.sessionId],
            activeSessionId: codexSession.sessionId,
            selectedRuntimeId: "claude-acp",
            setupStatusByRuntimeId: {
                "claude-acp": {
                    runtimeId: "claude-acp",
                    binaryReady: true,
                    binarySource: "bundled",
                    authReady: false,
                    authMethods: [
                        {
                            id: "claude-login",
                            name: "Claude login",
                            description:
                                "Open a terminal-based Claude login flow.",
                        },
                    ],
                    onboardingRequired: true,
                },
            },
        }));

        invokeMock.mockImplementation(async (command, payload) => {
            if (
                command === "ai_get_setup_status" &&
                (payload as { runtimeId?: string } | undefined)?.runtimeId ===
                    "claude-acp"
            ) {
                return claudeReadySetupStatus;
            }
            if (command === "ai_create_session") {
                return {
                    ...sessionPayload,
                    session_id: "claude-session-1",
                    runtime_id: "claude-acp",
                };
            }
            if (command === "ai_save_session_history") {
                return null;
            }
            throw new Error(`Unexpected command: ${String(command)}`);
        });

        await useChatStore.getState().refreshSetupStatus("claude-acp");

        expect(useChatStore.getState().activeSessionId).toBe(
            "claude-session-1",
        );
    });

    it("updates setup copy with the active runtime when authentication expires", () => {
        useChatStore.setState({
            runtimes: [
                {
                    runtime: { ...runtimePayload[0].runtime },
                    models: [],
                    modes: [],
                    configOptions: [],
                },
            ],
            setupStatusByRuntimeId: {
                "codex-acp": {
                    ...readySetupStatusState,
                    runtimeId: "codex-acp",
                },
            },
            sessionsById: {
                "codex-session-1": {
                    sessionId: "codex-session-1",
                    historySessionId: "codex-session-1",
                    runtimeId: "codex-acp",
                    modelId: "test-model",
                    modeId: "default",
                    status: "streaming",
                    models: [],
                    modes: [],
                    configOptions: [],
                    messages: [
                        {
                            id: "assistant-1",
                            role: "assistant",
                            kind: "text",
                            content: "Working",
                            timestamp: 10,
                            inProgress: true,
                        },
                    ],
                    attachments: [],
                    runtimeState: "live",
                },
            },
            selectedRuntimeId: "codex-acp",
        });

        useChatStore.getState().applySessionError({
            session_id: "codex-session-1",
            message: "authentication required",
        });

        expect(
            useChatStore.getState().setupStatusByRuntimeId["codex-acp"],
        ).toMatchObject({
            authReady: false,
            onboardingRequired: true,
            message: "You were signed out. Reconnect Codex to continue.",
        });
        expect(
            useChatStore.getState().sessionsById["codex-session-1"]?.messages[0]
                ?.inProgress,
        ).toBe(false);
    });

    it("keeps custom runtime authentication errors out of built-in onboarding", () => {
        const runtimeId = "custom:123e4567-e89b-12d3-a456-426614174000";
        const setupStatus = {
            ...readySetupStatusState,
            runtimeId,
            authMethod: "external",
            authMethods: [],
        };
        useChatStore.setState({
            runtimes: [
                {
                    runtime: {
                        id: runtimeId,
                        name: "Local reviewer",
                        description: "Custom ACP runtime.",
                        capabilities: ["create_session"],
                    },
                    models: [],
                    modes: [],
                    configOptions: [],
                },
                {
                    runtime: { ...runtimePayload[0].runtime },
                    models: [],
                    modes: [],
                    configOptions: [],
                },
            ],
            setupStatusByRuntimeId: {
                [runtimeId]: setupStatus,
                "codex-acp": readySetupStatusState,
            },
            sessionsById: {
                "custom-session-1": {
                    ...createSessionWithTrackedFiles("custom-session-1", []),
                    runtimeId,
                    runtimeState: "live",
                },
            },
            selectedRuntimeId: runtimeId,
        });

        useChatStore.getState().applySessionError({
            session_id: "custom-session-1",
            message: "authentication required by the local runtime",
        });

        expect(useChatStore.getState().setupStatusByRuntimeId[runtimeId]).toEqual(
            setupStatus,
        );
        expect(
            useChatStore.getState().setupStatusByRuntimeId["codex-acp"],
        ).toEqual(readySetupStatusState);
        expect(
            useChatStore.getState().runtimeConnectionByRuntimeId[runtimeId],
        ).toMatchObject({
            status: "error",
            message: "authentication required by the local runtime",
        });
    });

    it("treats the normalized signed-out message as an authentication error", () => {
        useChatStore.setState({
            runtimes: [
                {
                    runtime: {
                        ...runtimePayload[0].runtime,
                        id: "claude-acp",
                        name: "Claude ACP",
                    },
                    models: [],
                    modes: [],
                    configOptions: [],
                },
            ],
            setupStatusByRuntimeId: {
                "claude-acp": {
                    ...readySetupStatusState,
                    runtimeId: "claude-acp",
                },
            },
            sessionsById: {
                "claude-session-1": {
                    sessionId: "claude-session-1",
                    historySessionId: "claude-session-1",
                    runtimeId: "claude-acp",
                    modelId: "test-model",
                    modeId: "default",
                    status: "error",
                    models: [],
                    modes: [],
                    configOptions: [],
                    messages: [],
                    attachments: [],
                    runtimeState: "live",
                },
            },
            selectedRuntimeId: "claude-acp",
        });

        useChatStore.getState().applySessionError({
            session_id: "claude-session-1",
            message:
                "You were signed out. Reconnect in AI setup to continue chatting.",
        });

        expect(
            useChatStore.getState().setupStatusByRuntimeId["claude-acp"],
        ).toMatchObject({
            authReady: false,
            onboardingRequired: true,
            message: "You were signed out. Reconnect Claude to continue.",
        });
    });

    it("treats OpenCode auth guidance as an authentication error", () => {
        useChatStore.setState({
            runtimes: [
                {
                    runtime: {
                        ...runtimePayload[0].runtime,
                        id: "opencode-acp",
                        name: "OpenCode ACP",
                    },
                    models: [],
                    modes: [],
                    configOptions: [],
                },
            ],
            setupStatusByRuntimeId: {
                "opencode-acp": {
                    ...readySetupStatusState,
                    runtimeId: "opencode-acp",
                    authMethod: "opencode-login",
                    authMethods: [
                        {
                            id: "opencode-login",
                            name: "OpenCode login",
                            description:
                                "Open the OpenCode CLI sign-in flow in an integrated terminal.",
                        },
                    ],
                },
            },
            sessionsById: {
                "opencode-session-1": {
                    sessionId: "opencode-session-1",
                    historySessionId: "opencode-session-1",
                    runtimeId: "opencode-acp",
                    modelId: "test-model",
                    modeId: "default",
                    status: "streaming",
                    models: [],
                    modes: [],
                    configOptions: [],
                    messages: [],
                    attachments: [],
                    runtimeState: "live",
                },
            },
            selectedRuntimeId: "opencode-acp",
        });

        useChatStore.getState().applySessionError({
            session_id: "opencode-session-1",
            message: "Missing API key. Run `opencode auth login` or use /connect.",
        });

        expect(
            useChatStore.getState().setupStatusByRuntimeId["opencode-acp"],
        ).toMatchObject({
            authReady: false,
            authMethod: undefined,
            onboardingRequired: true,
            message: "You were signed out. Reconnect OpenCode to continue.",
        });
    });

    it("does not treat a generic non-OpenCode 401 as an authentication error", () => {
        useChatStore.setState({
            runtimes: [
                {
                    runtime: { ...runtimePayload[0].runtime },
                    models: [],
                    modes: [],
                    configOptions: [],
                },
            ],
            setupStatusByRuntimeId: {
                "codex-acp": {
                    ...readySetupStatusState,
                    runtimeId: "codex-acp",
                    authReady: true,
                    onboardingRequired: false,
                },
            },
            sessionsById: {
                "codex-session-1": {
                    sessionId: "codex-session-1",
                    historySessionId: "codex-session-1",
                    runtimeId: "codex-acp",
                    modelId: "test-model",
                    modeId: "default",
                    status: "streaming",
                    models: [],
                    modes: [],
                    configOptions: [],
                    messages: [],
                    attachments: [],
                    runtimeState: "live",
                },
            },
            selectedRuntimeId: "codex-acp",
        });

        useChatStore.getState().applySessionError({
            session_id: "codex-session-1",
            message: "401 from a downstream document fetch",
        });

        expect(
            useChatStore.getState().setupStatusByRuntimeId["codex-acp"],
        ).toMatchObject({
            authReady: true,
            onboardingRequired: false,
        });
        expect(
            useChatStore.getState().runtimeConnectionByRuntimeId["codex-acp"],
        ).toMatchObject({
            status: "error",
            message: "401 from a downstream document fetch",
        });
    });

    it("shows provider quota errors as provider limits", () => {
        useChatStore.setState({
            runtimes: [
                {
                    runtime: { ...runtimePayload[0].runtime },
                    models: [],
                    modes: [],
                    configOptions: [],
                },
            ],
            setupStatusByRuntimeId: {
                "codex-acp": {
                    ...readySetupStatusState,
                    runtimeId: "codex-acp",
                },
            },
            sessionsById: {
                "codex-session-1": {
                    sessionId: "codex-session-1",
                    historySessionId: "codex-session-1",
                    runtimeId: "codex-acp",
                    modelId: "test-model",
                    modeId: "default",
                    status: "streaming",
                    models: [],
                    modes: [],
                    configOptions: [],
                    messages: [],
                    attachments: [],
                    runtimeState: "live",
                },
            },
            selectedRuntimeId: "codex-acp",
        });

        useChatStore.getState().applySessionError({
            session_id: "codex-session-1",
            message: "Internal error: Limitation until 12 May 2026.",
        });

        const expected =
            "Provider quota reached. Check your plan or wait until it resets.";
        expect(
            useChatStore.getState().runtimeConnectionByRuntimeId["codex-acp"],
        ).toMatchObject({
            status: "error",
            message: expected,
        });
        expect(
            useChatStore
                .getState()
                .sessionsById["codex-session-1"]?.messages.at(-1),
        ).toMatchObject({
            kind: "error",
            content: expected,
        });
        expect(
            useChatStore.getState().setupStatusByRuntimeId["codex-acp"],
        ).toMatchObject({
            authReady: true,
            onboardingRequired: false,
        });
    });

    it("retains known chats on partial inventories and clears diagnostics after retry", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        let mode: "ready" | "partial" | "error" = "ready";
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_load_session_histories") {
                if (mode === "error") throw new Error("Disk temporarily unavailable");
                if (mode === "partial") return { histories: [], issues: [{ relative_path: "sessions/known", message: "Waiting for transcript" }] };
                return { histories: [{ version: 1, session_id: "known", runtime_id: "codex-acp",
                    model_id: "test", mode_id: "default", created_at: 1, updated_at: 2,
                    message_count: 1, messages: [], title: "Known chat" }], issues: [] };
            }
            return defaultInvokeImplementation(command, args);
        });
        await useChatStore.getState().retryAiHistoryLoad("/vault");
        expect(useChatStore.getState().sessionsById["persisted:known"]).toBeDefined();
        mode = "partial";
        await useChatStore.getState().retryAiHistoryLoad("/vault");
        expect(useChatStore.getState().sessionsById["persisted:known"]).toBeDefined();
        expect(useChatStore.getState().historyLoadIssues).toHaveLength(1);
        mode = "error";
        await useChatStore.getState().retryAiHistoryLoad("/vault");
        expect(useChatStore.getState().sessionsById["persisted:known"]).toBeDefined();
        expect(useChatStore.getState().historyLoadError).toBe("Disk temporarily unavailable");
        mode = "ready";
        await useChatStore.getState().retryAiHistoryLoad("/vault");
        expect(useChatStore.getState().historyLoadIssues).toEqual([]);
        expect(useChatStore.getState().historyLoadError).toBeNull();
        expect(invokeMock.mock.calls.some(([command]) => command === "ai_get_setup_status")).toBe(false);
    });

    it("publishes saved chat inventory before a slow runtime probe completes", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        let release!: (value: unknown) => void;
        const probe = new Promise((resolve) => { release = resolve; });
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_get_setup_status") return probe;
            if (command === "ai_load_session_histories") return [{
                version: 1, session_id: "early-history", runtime_id: "codex-acp",
                model_id: "test", mode_id: "default", created_at: 1, updated_at: 2,
                message_count: 1, messages: [], title: "Saved chat",
            }];
            return defaultInvokeImplementation(command, args);
        });
        const initialization = useChatStore.getState().initialize({ createDefaultSession: false });
        await vi.waitFor(() => {
            expect(useChatStore.getState().sessionInventoryLoaded).toBe(false);
            expect(Object.values(useChatStore.getState().sessionsById).some(
                (session) => session.historySessionId === "early-history",
            )).toBe(true);
        });
        expect(useChatStore.getState().isInitializing).toBe(true);
        release(readySetupStatus);
        await initialization;
        expect(useChatStore.getState().sessionInventoryLoaded).toBe(true);
    });

    it("hydrates existing backend sessions before creating a new one", async () => {
        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_list_runtimes") {
                return runtimePayload;
            }

            if (command === "ai_list_sessions") {
                return [
                    {
                        ...sessionPayload,
                        session_id: "codex-session-existing",
                    },
                ];
            }

            if (command === "ai_create_session") {
                throw new Error("Should not create a new session");
            }

            if (command === "ai_get_setup_status") {
                return readySetupStatus;
            }

            if (command === "ai_load_session_histories") {
                return [];
            }

            return sessionPayload;
        });

        await useChatStore.getState().initialize();

        const state = useChatStore.getState();
        expect(state.activeSessionId).toBe("codex-session-existing");
        expect(state.sessionOrder).toEqual(["codex-session-existing"]);
    });

    it("hydrates normalized transcript metadata when a live session adopts persisted history on initialize", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });

        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_list_runtimes") {
                return runtimePayload;
            }

            if (command === "ai_list_sessions") {
                return [
                    {
                        ...sessionPayload,
                        session_id: "codex-session-existing",
                        models: [],
                        modes: [],
                        config_options: [],
                    },
                ];
            }

            if (command === "ai_load_session_histories") {
                return [
                    {
                        version: 1,
                        session_id: "codex-session-existing",
                        runtime_id: "codex-acp",
                        model_id: "test-model",
                        mode_id: "default",
                        models: acpModels,
                        modes: acpModes,
                        config_options: acpConfigOptions,
                        created_at: 10,
                        updated_at: 20,
                        messages: [
                            {
                                id: "status:init-turn",
                                role: "system",
                                kind: "status",
                                content: "New turn",
                                title: "New turn",
                                timestamp: 10,
                                meta: {
                                    status_event: "turn_started",
                                    status: "completed",
                                    emphasis: "neutral",
                                },
                            },
                            {
                                id: "assistant:init",
                                role: "assistant",
                                kind: "text",
                                content: "Recovered text",
                                timestamp: 11,
                            },
                            {
                                id: "plan:init",
                                role: "assistant",
                                kind: "plan",
                                content: "Recovered plan",
                                title: "Plan",
                                timestamp: 12,
                                plan_entries: [
                                    {
                                        content: "Recovered plan",
                                        priority: "medium",
                                        status: "in_progress",
                                    },
                                ],
                            },
                            {
                                id: "user-input:input-stale-1",
                                role: "assistant",
                                kind: "user_input_request",
                                content: "Choose scope",
                                title: "Need a choice",
                                timestamp: 13,
                                meta: {
                                    status: "pending",
                                },
                                user_input_request_id: "input-stale-1",
                                user_input_questions: [
                                    {
                                        id: "scope",
                                        header: "Scope",
                                        question: "Which scope should I use?",
                                        is_other: false,
                                        is_secret: false,
                                        options: [
                                            {
                                                label: "Safe",
                                                value: "safe",
                                                description: "Use the narrow scope.",
                                            },
                                        ],
                                    },
                                ],
                            },
                            {
                                id: "url-elicitation:url-stale-1",
                                role: "assistant",
                                kind: "url_elicitation_request",
                                content: "https://example.com/auth",
                                title: "Authorize access",
                                timestamp: 14,
                                meta: {
                                    status: "pending",
                                },
                                url_elicitation_request_id: "url-stale-1",
                                url_elicitation_id: "elicitation-stale-1",
                                url_elicitation_url: "https://example.com/auth",
                            },
                            {
                                id: "url-elicitation:url-final-1",
                                role: "assistant",
                                kind: "url_elicitation_request",
                                content: "https://example.com/done",
                                title: "Completed access",
                                timestamp: 15,
                                meta: {
                                    status: "completed",
                                    action: "complete",
                                },
                                url_elicitation_request_id: "url-final-1",
                                url_elicitation_id: "elicitation-final-1",
                                url_elicitation_url: "https://example.com/done",
                            },
                        ],
                    },
                ];
            }

            if (command === "ai_get_setup_status") {
                return readySetupStatus;
            }

            if (command === "ai_create_session") {
                throw new Error("Should not create a new session");
            }

            return sessionPayload;
        });

        await useChatStore.getState().initialize();

        const session =
            useChatStore.getState().sessionsById["codex-session-existing"]!;

        expect(session.messages.map((message) => message.id)).toEqual([
            "status:init-turn",
            "assistant:init",
            "plan:init",
            "restored:user-input:input-stale-1",
            "restored:url-elicitation:url-stale-1",
            "restored:url-elicitation:url-final-1",
        ]);
        expect(session.messageOrder).toEqual([
            "status:init-turn",
            "assistant:init",
            "plan:init",
            "restored:user-input:input-stale-1",
            "restored:url-elicitation:url-stale-1",
            "restored:url-elicitation:url-final-1",
        ]);
        expect(session.messagesById?.["assistant:init"]?.content).toBe(
            "Recovered text",
        );
        expect(session.lastTurnStartedMessageId).toBe("status:init-turn");
        expect(session.lastAssistantMessageId).toBe("assistant:init");
        expect(session.activePlanMessageId).toBe("plan:init");
        expect(
            session.messagesById?.["restored:user-input:input-stale-1"],
        ).toMatchObject({
            kind: "user_input_request",
            userInputRequestId: undefined,
            meta: {
                status: "resolved",
                answered: false,
                action: "cancel",
                expiredAfterRestore: true,
            },
        });
        expect(
            session.messagesById?.["restored:url-elicitation:url-stale-1"],
        ).toMatchObject({
            kind: "url_elicitation_request",
            urlElicitationRequestId: undefined,
            meta: {
                status: "cancelled",
                action: "cancel",
                expiredAfterRestore: true,
            },
        });
        expect(
            session.messagesById?.["restored:url-elicitation:url-final-1"],
        ).toMatchObject({
            kind: "url_elicitation_request",
            urlElicitationRequestId: undefined,
            meta: {
                status: "completed",
                action: "complete",
            },
        });
        useChatStore.getState().applyUrlElicitationRequest({
            session_id: "codex-session-existing",
            request_id: "url-stale-1",
            elicitation_id: "elicitation-live-1",
            title: "Authorize access again",
            url: "https://example.com/live-auth",
            status: "pending",
        });
        const afterLiveRequest =
            useChatStore.getState().sessionsById["codex-session-existing"]!;
        expect(afterLiveRequest.messages.map((message) => message.id)).toEqual([
            "status:init-turn",
            "assistant:init",
            "plan:init",
            "restored:user-input:input-stale-1",
            "restored:url-elicitation:url-stale-1",
            "restored:url-elicitation:url-final-1",
            "url-elicitation:url-stale-1",
        ]);
        expect(afterLiveRequest.messagesById?.["url-elicitation:url-stale-1"])
            .toMatchObject({
                kind: "url_elicitation_request",
                urlElicitationRequestId: "url-stale-1",
                urlElicitationUrl: "https://example.com/live-auth",
                meta: {
                    status: "pending",
                },
            });
        useChatStore.getState().applyUrlElicitationRequest({
            session_id: "codex-session-existing",
            request_id: "url-final-1",
            elicitation_id: "elicitation-live-2",
            title: "Authorize access one more time",
            url: "https://example.com/live-auth-2",
            status: "pending",
        });
        const afterFinalCollision =
            useChatStore.getState().sessionsById["codex-session-existing"]!;
        expect(afterFinalCollision.messages.map((message) => message.id)).toEqual([
            "status:init-turn",
            "assistant:init",
            "plan:init",
            "restored:user-input:input-stale-1",
            "restored:url-elicitation:url-stale-1",
            "restored:url-elicitation:url-final-1",
            "url-elicitation:url-stale-1",
            "url-elicitation:url-final-1",
        ]);
        expect(afterFinalCollision.messagesById?.["url-elicitation:url-final-1"])
            .toMatchObject({
                kind: "url_elicitation_request",
                urlElicitationRequestId: "url-final-1",
                urlElicitationUrl: "https://example.com/live-auth-2",
                meta: {
                    status: "pending",
                },
            });
        expect(session.models).toEqual([
            {
                id: "test-model",
                runtimeId: "codex-acp",
                name: "Test Model",
                description: "A test model for unit tests.",
            },
        ]);
        expect(session.modes).toEqual([
            {
                id: "default",
                runtimeId: "codex-acp",
                name: "Default",
                description: "Prompt for actions that need explicit approval.",
                disabled: false,
            },
        ]);
        expect(
            session.configOptions.find((option) => option.id === "model"),
        ).toMatchObject({
            id: "model",
            runtimeId: "codex-acp",
            category: "model",
            value: "test-model",
        });
    });

    it("refreshes the active live session catalog on initialize when ACP lists it empty", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_list_runtimes") {
                return runtimePayload;
            }

            if (command === "ai_get_setup_status") {
                return readySetupStatus;
            }

            if (command === "ai_list_sessions") {
                return [
                    {
                        ...sessionPayload,
                        session_id: "codex-session-existing",
                        models: [],
                        modes: [],
                        config_options: [],
                    },
                ];
            }

            if (command === "ai_load_session_histories") {
                return [];
            }

            if (command === "ai_load_session") {
                expect(
                    (args as { sessionId?: string } | undefined)?.sessionId,
                ).toBe("codex-session-existing");
                return {
                    ...sessionPayload,
                    session_id: "codex-session-existing",
                };
            }

            if (command === "ai_create_session") {
                throw new Error("Should not create a new session");
            }

            return sessionPayload;
        });

        await useChatStore.getState().initialize();

        const session =
            useChatStore.getState().sessionsById["codex-session-existing"]!;

        expect(session.models).toHaveLength(1);
        expect(session.modes).toHaveLength(1);
        expect(session.configOptions).not.toHaveLength(0);
        expect(invokeMock).toHaveBeenCalledWith("ai_load_session", {
            sessionId: "codex-session-existing",
        });
    });

    it("rehydrates a restored live session from the workspace history id when startup ACP data is empty", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_list_runtimes") {
                return runtimePayload;
            }

            if (command === "ai_get_setup_status") {
                return readySetupStatus;
            }

            if (command === "ai_list_sessions") {
                return [
                    {
                        ...sessionPayload,
                        session_id: "codex-session-existing",
                        models: [],
                        modes: [],
                        config_options: [],
                    },
                ];
            }

            if (command === "ai_load_session_histories") {
                return [
                    {
                        version: 1,
                        session_id: "history-1",
                        runtime_id: "codex-acp",
                        model_id: "test-model",
                        mode_id: "default",
                        models: acpModels,
                        modes: acpModes,
                        config_options: acpConfigOptions,
                        created_at: 10,
                        updated_at: 20,
                        messages: [
                            {
                                id: "m1",
                                role: "user",
                                kind: "text",
                                content: "Recovered from disk",
                                timestamp: 20,
                            },
                        ],
                    },
                ];
            }

            if (command === "ai_load_session") {
                expect(
                    (args as { sessionId?: string } | undefined)?.sessionId,
                ).toBe("codex-session-existing");
                return {
                    ...sessionPayload,
                    session_id: "codex-session-existing",
                    models: [],
                    modes: [],
                    config_options: [],
                };
            }

            if (command === "ai_load_session_history_page") {
                expect(args).toMatchObject({
                    vaultPath: "/vault",
                    sessionId: "history-1",
                    startIndex: 0,
                    limit: 1,
                });
                return {
                    session_id: "history-1",
                    total_messages: 1,
                    start_index: 0,
                    end_index: 1,
                    messages: [
                        {
                            id: "m1",
                            role: "user",
                            kind: "text",
                            content: "Recovered from disk",
                            timestamp: 20,
                        },
                    ],
                };
            }

            return sessionPayload;
        });

        await useChatStore.getState().initialize();

        await useChatStore.getState().reconcileRestoredWorkspaceTabs(
            [
                {
                    id: "tab-restored",
                    sessionId: "codex-session-existing",
                    historySessionId: "history-1",
                    runtimeId: "codex-acp",
                },
            ],
            "tab-restored",
        );

        const session =
            useChatStore.getState().sessionsById["codex-session-existing"]!;
        expect(session.historySessionId).toBe("history-1");
        expect(session.models).toHaveLength(1);
        expect(session.modes).toHaveLength(1);
        expect(session.configOptions).not.toHaveLength(0);
    });

    it("loads the active restored workspace session after history metadata is reconciled", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_list_runtimes") {
                return runtimePayload;
            }

            if (command === "ai_get_setup_status") {
                return readySetupStatus;
            }

            if (command === "ai_list_sessions") {
                return [
                    {
                        ...sessionPayload,
                        session_id: "codex-session-existing",
                        models: [],
                        modes: [],
                        config_options: [],
                    },
                ];
            }

            if (command === "ai_load_session_histories") {
                return [
                    {
                        version: 1,
                        session_id: "history-1",
                        runtime_id: "codex-acp",
                        model_id: "test-model",
                        mode_id: "default",
                        created_at: 10,
                        updated_at: 200,
                        message_count: 2,
                        title: "Restored title",
                        preview: "Recovered latest",
                        messages: [],
                    },
                ];
            }

            if (command === "ai_load_session_history_page") {
                expect(args).toMatchObject({
                    vaultPath: "/vault",
                    sessionId: "history-1",
                    startIndex: 0,
                    limit: 2,
                });
                return {
                    session_id: "history-1",
                    total_messages: 2,
                    start_index: 0,
                    end_index: 2,
                    messages: [
                        {
                            id: "m1",
                            role: "user",
                            kind: "text",
                            content: "Recovered from disk",
                            timestamp: 10,
                            attachments: [
                                {
                                    id: "attachment-1",
                                    type: "file",
                                    noteId: null,
                                    label: "Screenshot",
                                    path: null,
                                    filePath:
                                        "/vault/assets/chat/screenshot.png",
                                    mimeType: "image/png",
                                },
                            ],
                        },
                        {
                            id: "m2",
                            role: "assistant",
                            kind: "text",
                            content: "Recovered reply",
                            timestamp: 20,
                        },
                    ],
                };
            }

            return sessionPayload;
        });

        await useChatStore.getState().initialize();

        const sessionBefore =
            useChatStore.getState().sessionsById["codex-session-existing"]!;
        expect(sessionBefore.messages).toHaveLength(0);
        expect(sessionBefore.persistedMessageCount ?? 0).toBe(0);

        await useChatStore.getState().reconcileRestoredWorkspaceTabs(
            [
                {
                    id: "tab-restored",
                    sessionId: "codex-session-existing",
                    historySessionId: "history-1",
                    runtimeId: "codex-acp",
                },
            ],
            "tab-restored",
        );

        const sessionAfter =
            useChatStore.getState().sessionsById["codex-session-existing"]!;
        expect(sessionAfter.historySessionId).toBe("history-1");
        expect(sessionAfter.persistedMessageCount).toBe(2);
        expect(sessionAfter.messages.map((message) => message.id)).toEqual([
            "m1",
            "m2",
        ]);
        expect(sessionAfter.messages[0]?.attachments).toEqual([
            expect.objectContaining({
                type: "file",
                filePath: "/vault/assets/chat/screenshot.png",
                mimeType: "image/png",
            }),
        ]);
    });

    it("filters internal runtime user echoes when loading persisted transcript pages", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });

        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_list_runtimes") {
                return runtimePayload;
            }

            if (command === "ai_get_setup_status") {
                return readySetupStatus;
            }

            if (command === "ai_list_sessions") {
                return [
                    {
                        ...sessionPayload,
                        session_id: "codex-session-existing",
                        models: [],
                        modes: [],
                        config_options: [],
                    },
                ];
            }

            if (command === "ai_load_session_histories") {
                return [
                    {
                        version: 1,
                        session_id: "history-1",
                        runtime_id: "codex-acp",
                        model_id: "test-model",
                        mode_id: "default",
                        created_at: 10,
                        updated_at: 200,
                        message_count: 3,
                        title:
                            "Use the saved transcript below as prior conversation context for this session.",
                        preview:
                            '<attached_selection name="leaked">secret</attached_selection>',
                        messages: [],
                    },
                ];
            }

            if (command === "ai_load_session_history_page") {
                return {
                    session_id: "history-1",
                    total_messages: 3,
                    start_index: 0,
                    end_index: 3,
                    messages: [
                        {
                            id: "m1",
                            role: "user",
                            kind: "text",
                            content: "Clean prompt",
                            timestamp: 10,
                        },
                        {
                            id: "leaked-selection",
                            role: "user",
                            kind: "text",
                            content:
                                '<attached_selection name="leaked">secret</attached_selection>',
                            timestamp: 11,
                        },
                        {
                            id: "leaked-resume",
                            role: "user",
                            kind: "text",
                            title: "User",
                            content:
                                "User: Use the saved transcript below as prior conversation context for this session.\n\nSaved transcript:\nUser: leaked\n\nNew user message: leaked",
                            timestamp: 12,
                        },
                    ],
                };
            }

            return sessionPayload;
        });

        await useChatStore.getState().initialize();

        await useChatStore.getState().reconcileRestoredWorkspaceTabs(
            [
                {
                    id: "tab-restored",
                    sessionId: "codex-session-existing",
                    historySessionId: "history-1",
                    runtimeId: "codex-acp",
                },
            ],
            "tab-restored",
        );

        const session =
            useChatStore.getState().sessionsById["codex-session-existing"]!;
        expect(session.persistedTitle).toBeNull();
        expect(session.persistedPreview).toBeNull();
        expect(session.messages.map((message) => message.id)).toEqual(["m1"]);
        expect(session.messages[0]?.content).toBe("Clean prompt");
    });

    it("loads every restored workspace chat tab after history metadata is reconciled", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });

        const pages = {
            "history-active": [
                {
                    id: "active-m1",
                    role: "user",
                    kind: "text",
                    content: "Active recovered prompt",
                    timestamp: 10,
                },
            ],
            "history-background": [
                {
                    id: "background-m1",
                    role: "assistant",
                    kind: "text",
                    content: "Background recovered reply",
                    timestamp: 20,
                },
            ],
        } as const;

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_list_runtimes") {
                return runtimePayload;
            }

            if (command === "ai_get_setup_status") {
                return readySetupStatus;
            }

            if (command === "ai_list_sessions") {
                return [
                    {
                        ...sessionPayload,
                        session_id: "session-active",
                        models: [],
                        modes: [],
                        config_options: [],
                    },
                    {
                        ...sessionPayload,
                        session_id: "session-background",
                        models: [],
                        modes: [],
                        config_options: [],
                    },
                ];
            }

            if (command === "ai_load_session_histories") {
                return [
                    {
                        version: 1,
                        session_id: "history-active",
                        runtime_id: "codex-acp",
                        model_id: "test-model",
                        mode_id: "default",
                        models: acpModels,
                        modes: acpModes,
                        config_options: acpConfigOptions,
                        created_at: 10,
                        updated_at: 0,
                        message_count: 1,
                        title: "Active restored",
                        preview: "Active recovered prompt",
                        messages: [],
                    },
                    {
                        version: 1,
                        session_id: "history-background",
                        runtime_id: "codex-acp",
                        model_id: "test-model",
                        mode_id: "default",
                        models: acpModels,
                        modes: acpModes,
                        config_options: acpConfigOptions,
                        created_at: 20,
                        updated_at: 0,
                        message_count: 1,
                        title: "Background restored",
                        preview: "Background recovered reply",
                        messages: [],
                    },
                ];
            }

            if (command === "ai_load_session_history_page") {
                const sessionId =
                    (args as { sessionId?: keyof typeof pages } | undefined)
                        ?.sessionId ?? "history-active";
                const messages = pages[sessionId] ?? [];
                return {
                    session_id: sessionId,
                    total_messages: messages.length,
                    start_index: 0,
                    end_index: messages.length,
                    messages,
                };
            }

            return sessionPayload;
        });

        await useChatStore.getState().initialize();

        await useChatStore.getState().reconcileRestoredWorkspaceTabs(
            [
                {
                    id: "tab-active",
                    sessionId: "session-active",
                    historySessionId: "history-active",
                    runtimeId: "codex-acp",
                },
                {
                    id: "tab-background",
                    sessionId: "session-background",
                    historySessionId: "history-background",
                    runtimeId: "codex-acp",
                },
            ],
            "tab-active",
        );

        expect(
            useChatStore
                .getState()
                .sessionsById["session-active"]?.messages.map(
                    (message) => message.id,
                ),
        ).toEqual(["active-m1"]);
        expect(
            useChatStore
                .getState()
                .sessionsById["session-background"]?.messages.map(
                    (message) => message.id,
                ),
        ).toEqual(["background-m1"]);
        expect(
            invokeMock.mock.calls
                .filter(
                    ([command]) => command === "ai_load_session_history_page",
                )
                .map(([, args]) => (args as { sessionId?: string }).sessionId)
                .sort(),
        ).toEqual(["history-active", "history-background"]);
    });

    it("loads only the latest persisted transcript page for the active live session on initialize", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });

        const latestPageMessages = Array.from({ length: 60 }, (_, index) => ({
            id: `assistant:${index + 20}`,
            role: "assistant",
            kind: "text",
            content: `Recovered message ${index + 20}`,
            timestamp: 1_000 + index,
        }));

        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_list_runtimes") {
                return runtimePayload;
            }

            if (command === "ai_get_setup_status") {
                return readySetupStatus;
            }

            if (command === "ai_list_sessions") {
                return [
                    {
                        ...sessionPayload,
                        session_id: "codex-session-existing",
                    },
                ];
            }

            if (command === "ai_load_session_histories") {
                return [
                    {
                        version: 1,
                        session_id: "codex-session-existing",
                        runtime_id: "codex-acp",
                        model_id: "test-model",
                        mode_id: "default",
                        created_at: 10,
                        updated_at: 2_000,
                        message_count: 80,
                        title: "Seed prompt",
                        preview: "Recovered message 79",
                        messages: [],
                    },
                ];
            }

            if (command === "ai_load_session_history_page") {
                return {
                    session_id: "codex-session-existing",
                    total_messages: 80,
                    start_index: 20,
                    end_index: 80,
                    messages: latestPageMessages,
                };
            }

            return sessionPayload;
        });

        await useChatStore.getState().initialize();

        const session =
            useChatStore.getState().sessionsById["codex-session-existing"]!;

        expect(session.persistedMessageCount).toBe(80);
        expect(session.loadedPersistedMessageStart).toBe(20);
        expect(session.persistedTitle).toBe("Seed prompt");
        expect(session.persistedPreview).toBe("Recovered message 79");
        expect(session.messages).toHaveLength(60);
        expect(session.messages[0]?.id).toBe("assistant:20");
        expect(session.messages.at(-1)?.id).toBe("assistant:79");
        expect(invokeMock).toHaveBeenCalledWith(
            "ai_load_session_history_page",
            {
                vaultPath: "/vault",
                sessionId: "codex-session-existing",
                startIndex: 20,
                limit: 60,
            },
        );
    });

    it("preserves loaded persisted transcripts when initialize refreshes metadata-only histories", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });

        useChatStore.getState().upsertSession(
            {
                ...createSessionWithTrackedFiles("session-active", []),
                historySessionId: "session-active",
                runtimeId: "codex-acp",
                runtimeState: "live",
                modelId: "test-model",
                modeId: "default",
            },
            true,
        );
        useChatStore.getState().upsertSession(
            {
                ...createSessionWithTrackedFiles(
                    "persisted:history-background",
                    [],
                ),
                historySessionId: "history-background",
                runtimeId: "codex-acp",
                runtimeState: "persisted_only",
                isPersistedSession: true,
                persistedMessageCount: 1,
                loadedPersistedMessageStart: 0,
                messages: [
                    {
                        id: "background-loaded",
                        role: "assistant",
                        kind: "text",
                        content: "Already loaded background transcript",
                        timestamp: 30,
                    },
                ],
            },
            false,
            { allowUnknownSession: true },
        );

        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_list_runtimes") {
                return runtimePayload;
            }

            if (command === "ai_get_setup_status") {
                return readySetupStatus;
            }

            if (command === "ai_list_sessions") {
                return [
                    {
                        ...sessionPayload,
                        session_id: "session-active",
                    },
                ];
            }

            if (command === "ai_load_session_histories") {
                return [
                    {
                        version: 1,
                        session_id: "history-background",
                        runtime_id: "codex-acp",
                        model_id: "test-model",
                        mode_id: "default",
                        models: acpModels,
                        modes: acpModes,
                        config_options: acpConfigOptions,
                        created_at: 10,
                        updated_at: 20,
                        message_count: 1,
                        title: "Background restored",
                        preview: "Already loaded background transcript",
                        messages: [],
                    },
                ];
            }

            return sessionPayload;
        });

        await useChatStore.getState().initialize();

        const background =
            useChatStore.getState().sessionsById[
                "persisted:history-background"
            ]!;
        expect(background.messages.map((message) => message.id)).toEqual([
            "background-loaded",
        ]);
        expect(background.loadedPersistedMessageStart).toBe(0);
        expect(background.persistedTitle).toBe("Background restored");
    });

    it("replaces stale persisted transcript windows when refreshed metadata grows", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });

        const refreshedPersistedMessages = [
            ...Array.from({ length: 5 }, (_, index) => ({
                id: `persisted-new-${index}`,
                role: index % 2 === 0 ? "user" : "assistant",
                kind: "text",
                content: `New persisted message ${index}`,
                timestamp: 100 + index,
            })),
            {
                id: "live-tail-persisted",
                role: "assistant",
                kind: "text",
                content: "Live tail already persisted",
                timestamp: 105,
            },
        ];

        useChatStore.getState().upsertSession(
            {
                ...createSessionWithTrackedFiles("session-growing", []),
                historySessionId: "session-growing",
                runtimeId: "codex-acp",
                runtimeState: "live",
                modelId: "test-model",
                modeId: "default",
                persistedMessageCount: 4,
                loadedPersistedMessageStart: 1,
                messages: [
                    {
                        id: "persisted-old-1",
                        role: "user",
                        kind: "text",
                        content: "Old persisted message 1",
                        timestamp: 10,
                    },
                    {
                        id: "persisted-old-2",
                        role: "assistant",
                        kind: "text",
                        content: "Old persisted message 2",
                        timestamp: 11,
                    },
                    {
                        id: "persisted-old-3",
                        role: "user",
                        kind: "text",
                        content: "Old persisted message 3",
                        timestamp: 12,
                    },
                    {
                        id: "live-tail-persisted",
                        role: "assistant",
                        kind: "text",
                        content: "Live tail that was persisted after metadata refresh",
                        timestamp: 13,
                    },
                    {
                        id: "live-tail-local",
                        role: "assistant",
                        kind: "text",
                        content: "Live tail that is not persisted yet",
                        timestamp: 14,
                    },
                ],
            },
            true,
        );

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_list_runtimes") {
                return runtimePayload;
            }

            if (command === "ai_get_setup_status") {
                return readySetupStatus;
            }

            if (command === "ai_list_sessions") {
                return [
                    {
                        ...sessionPayload,
                        session_id: "session-growing",
                    },
                ];
            }

            if (command === "ai_load_session_histories") {
                return [
                    {
                        version: 1,
                        session_id: "session-growing",
                        runtime_id: "codex-acp",
                        model_id: "test-model",
                        mode_id: "default",
                        models: acpModels,
                        modes: acpModes,
                        config_options: acpConfigOptions,
                        created_at: 10,
                        updated_at: 200,
                        message_count: 6,
                        title: "Growing history",
                        preview: "New persisted message 5",
                        messages: [],
                    },
                ];
            }

            if (command === "ai_load_session_history_page") {
                expect(args).toMatchObject({
                    vaultPath: "/vault",
                    sessionId: "session-growing",
                    startIndex: 0,
                    limit: 6,
                });
                return {
                    session_id: "session-growing",
                    total_messages: 6,
                    start_index: 0,
                    end_index: 6,
                    messages: refreshedPersistedMessages,
                };
            }

            return sessionPayload;
        });

        await useChatStore.getState().initialize();

        expect(
            useChatStore
                .getState()
                .sessionsById["session-growing"]?.messages.map(
                    (message) => message.id,
                ),
        ).toEqual([
            ...refreshedPersistedMessages.map((message) => message.id),
            "live-tail-local",
        ]);
    });

    it("does not replace an already-normalized empty persisted transcript session", async () => {
        const sessionId = "persisted:empty-history";

        useChatStore.setState((state) => ({
            ...state,
            sessionsById: {
                ...state.sessionsById,
                [sessionId]: {
                    sessionId,
                    historySessionId: "empty-history",
                    status: "idle",
                    runtimeId: "codex-acp",
                    modelId: "test-model",
                    modeId: "default",
                    models: [],
                    modes: [],
                    configOptions: [],
                    messages: [],
                    attachments: [],
                    runtimeState: "persisted_only",
                    isPersistedSession: true,
                    persistedMessageCount: 0,
                    loadedPersistedMessageStart: 0,
                    isLoadingPersistedMessages: false,
                    activeWorkCycleId: null,
                    visibleWorkCycleId: null,
                    resumeContextPending: false,
                },
            },
        }));

        const before = useChatStore.getState().sessionsById[sessionId]!;

        await useChatStore
            .getState()
            .ensureSessionTranscriptLoaded(sessionId, "full");

        const after = useChatStore.getState().sessionsById[sessionId]!;

        expect(after).toBe(before);
        expect(invokeMock).not.toHaveBeenCalledWith(
            "ai_load_session_history_page",
            expect.anything(),
        );
    });

    it("rejects lazy transcript pages that belong to a different session", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });

        const consoleWarnSpy = vi
            .spyOn(console, "warn")
            .mockImplementation(() => {});

        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_list_runtimes") {
                return runtimePayload;
            }

            if (command === "ai_get_setup_status") {
                return readySetupStatus;
            }

            if (command === "ai_list_sessions") {
                return [
                    {
                        ...sessionPayload,
                        session_id: "codex-session-existing",
                    },
                ];
            }

            if (command === "ai_load_session_histories") {
                return [
                    {
                        version: 1,
                        session_id: "codex-session-existing",
                        runtime_id: "codex-acp",
                        model_id: "test-model",
                        mode_id: "default",
                        created_at: 10,
                        updated_at: 2_000,
                        message_count: 80,
                        title: "Seed prompt",
                        preview: "Recovered message 79",
                        messages: [],
                    },
                ];
            }

            if (command === "ai_load_session_history_page") {
                return {
                    session_id: "wrong-session",
                    total_messages: 80,
                    start_index: 20,
                    end_index: 80,
                    messages: [],
                };
            }

            return sessionPayload;
        });

        await useChatStore.getState().initialize();

        const session =
            useChatStore.getState().sessionsById["codex-session-existing"]!;
        expect(session.messages).toHaveLength(0);
        expect(session.isLoadingPersistedMessages).toBe(false);
        expect(consoleWarnSpy).toHaveBeenCalledWith(
            "[chat-store] Failed to load persisted session transcript page",
            expect.any(Error),
        );

        consoleWarnSpy.mockRestore();
    });

    it("stops before creating a session when onboarding is still required", async () => {
        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_list_runtimes") {
                return runtimePayload;
            }

            if (command === "ai_get_setup_status") {
                return {
                    ...readySetupStatus,
                    binary_ready: false,
                    auth_methods: readySetupStatus.auth_methods,
                    onboarding_required: true,
                };
            }

            if (command === "ai_create_session") {
                throw new Error(
                    "Should not create a session while onboarding is required",
                );
            }

            if (command === "ai_load_session_histories") {
                return [];
            }

            return [];
        });

        await useChatStore.getState().initialize();

        expect(useChatStore.getState().activeSessionId).toBeNull();
        expect(
            useChatStore.getState().setupStatusByRuntimeId["codex-acp"]
                ?.onboardingRequired,
        ).toBe(true);
    });

    it("prevents duplicate note attachments of the same type", async () => {
        await useChatStore.getState().initialize();

        const note = {
            id: "notes/runtime",
            title: "Runtime",
            path: "/vault/notes/runtime.md",
        };

        useChatStore.getState().attachNote(note);
        useChatStore.getState().attachNote(note);

        const activeSessionId = getActiveSessionId();
        expect(
            useChatStore.getState().sessionsById[activeSessionId]?.attachments,
        ).toHaveLength(1);
    });

    it("prevents duplicate vault file attachments for the same path", async () => {
        await useChatStore.getState().initialize();

        const file = {
            id: "src/main.ts",
            title: "main",
            path: "/vault/src/main.ts",
            relativePath: "src/main.ts",
            fileName: "main.ts",
            mimeType: "text/typescript",
        };

        useChatStore.getState().attachVaultFile(file);
        useChatStore.getState().attachVaultFile(file);

        const activeSessionId = getActiveSessionId();
        expect(
            useChatStore.getState().sessionsById[activeSessionId]?.attachments,
        ).toEqual([
            expect.objectContaining({
                type: "file",
                path: "/vault/src/main.ts",
            }),
        ]);
    });

    it("serializes mention parts into the current session draft", async () => {
        await useChatStore.getState().initialize();

        useChatStore.getState().setComposerParts([
            {
                id: "text-1",
                type: "text",
                text: "Use ",
            },
            {
                id: "mention-1",
                type: "mention",
                noteId: "README.md",
                label: "README.md",
                path: "/vault/README.md",
            },
        ]);

        const activeSessionId = getActiveSessionId();
        const parts =
            useChatStore.getState().composerPartsBySessionId[activeSessionId] ??
            [];

        expect(serializeComposerParts(parts)).toBe("Use [@README.md]");
    });

    it("prunes composer-backed vault file attachments when the file mention is removed", async () => {
        await useChatStore.getState().initialize();

        const file = {
            id: "src/watcher.rs",
            title: "watcher",
            path: "/vault/src/watcher.rs",
            relativePath: "src/watcher.rs",
            fileName: "watcher.rs",
            mimeType: "text/rust",
        };

        useChatStore.getState().attachVaultFile(file);
        useChatStore.getState().setComposerParts([
            {
                id: "file-mention-1",
                type: "file_mention",
                label: "watcher.rs",
                path: "/vault/src/watcher.rs",
                relativePath: "src/watcher.rs",
                mimeType: "text/rust",
            },
        ]);

        const activeSessionId = getActiveSessionId();
        expect(
            useChatStore.getState().sessionsById[activeSessionId]?.attachments,
        ).toHaveLength(1);

        useChatStore.getState().setComposerParts(createTextParts("Check this"));

        expect(
            useChatStore.getState().sessionsById[activeSessionId]?.attachments,
        ).toHaveLength(0);
    });

    it("keeps streaming updates in place until the turn completes", async () => {
        await useChatStore.getState().initialize();

        useChatStore.getState().upsertSession(
            {
                sessionId: "codex-session-2",
                historySessionId: "codex-session-2",
                runtimeId: "codex-acp",
                modelId: "test-model",
                modeId: "default",
                status: "idle",
                models: acpModels.map((model) => ({
                    id: model.id,
                    runtimeId: model.runtime_id,
                    name: model.name,
                    description: model.description,
                })),
                modes: acpModes.map((mode) => ({
                    id: mode.id,
                    runtimeId: mode.runtime_id,
                    name: mode.name,
                    description: mode.description,
                    disabled: mode.disabled,
                })),
                configOptions: [],
                messages: [],
                attachments: [],
            },
            true,
        );

        useChatStore.getState().applyMessageStarted({
            session_id: "codex-session-1",
            message_id: "assistant-1",
        });

        expect(useChatStore.getState().sessionOrder).toEqual([
            "codex-session-2",
            "codex-session-1",
        ]);
        useChatStore.getState().applyMessageCompleted({
            session_id: "codex-session-1",
            message_id: "assistant-1",
        });
        expect(useChatStore.getState().sessionOrder).toEqual([
            "codex-session-1",
            "codex-session-2",
        ]);
    });

    it("switches the active session without losing the per-session draft", async () => {
        await useChatStore.getState().initialize();

        useChatStore.getState().upsertSession(
            {
                sessionId: "codex-session-2",
                historySessionId: "codex-session-2",
                runtimeId: "codex-acp",
                modelId: "test-model",
                modeId: "default",
                status: "idle",
                models: acpModels.map((model) => ({
                    id: model.id,
                    runtimeId: model.runtime_id,
                    name: model.name,
                    description: model.description,
                })),
                modes: acpModes.map((mode) => ({
                    id: mode.id,
                    runtimeId: mode.runtime_id,
                    name: mode.name,
                    description: mode.description,
                    disabled: mode.disabled,
                })),
                configOptions: [],
                messages: [],
                attachments: [],
            },
            true,
        );
        useChatStore.getState().setActiveSession("codex-session-1");

        useChatStore.getState().setComposerParts([
            {
                id: "draft-1",
                type: "text",
                text: "first draft",
            },
        ]);

        useChatStore.getState().setActiveSession("codex-session-2");
        useChatStore.getState().setComposerParts([
            {
                id: "draft-2",
                type: "text",
                text: "second draft",
            },
        ]);
        useChatStore.getState().setActiveSession("codex-session-1");

        expect(
            serializeComposerParts(
                useChatStore.getState().composerPartsBySessionId[
                    "codex-session-1"
                ] ?? [],
            ),
        ).toBe("first draft");
        expect(
            serializeComposerParts(
                useChatStore.getState().composerPartsBySessionId[
                    "codex-session-2"
                ] ?? [],
            ),
        ).toBe("second draft");
    });

    it("keeps drafts, attachments and agent events isolated between sessions", async () => {
        await useChatStore.getState().initialize();

        useChatStore.getState().upsertSession(
            {
                sessionId: "codex-session-2",
                historySessionId: "codex-session-2",
                runtimeId: "codex-acp",
                modelId: "test-model",
                modeId: "default",
                status: "idle",
                models: acpModels.map((model) => ({
                    id: model.id,
                    runtimeId: model.runtime_id,
                    name: model.name,
                    description: model.description,
                })),
                modes: acpModes.map((mode) => ({
                    id: mode.id,
                    runtimeId: mode.runtime_id,
                    name: mode.name,
                    description: mode.description,
                    disabled: mode.disabled,
                })),
                configOptions: [],
                messages: [],
                attachments: [],
            },
            true,
        );

        useChatStore.getState().setActiveSession("codex-session-1");
        useChatStore.getState().setComposerParts([
            {
                id: "draft-1",
                type: "text",
                text: "draft session 1",
            },
        ]);
        useChatStore.getState().attachNote({
            id: "notes/one",
            title: "Note One",
            path: "/vault/Note One.md",
        });

        useChatStore.getState().setActiveSession("codex-session-2");
        useChatStore.getState().setComposerParts([
            {
                id: "draft-2",
                type: "text",
                text: "draft session 2",
            },
        ]);
        useChatStore.getState().attachNote({
            id: "notes/two",
            title: "Note Two",
            path: "/vault/Note Two.md",
        });

        useChatStore.getState().applyMessageDelta({
            session_id: "codex-session-1",
            message_id: "assistant-1",
            delta: "response for session 1",
        });
        flushDeltasSync();

        const state = useChatStore.getState();

        expect(
            serializeComposerParts(
                state.composerPartsBySessionId["codex-session-1"] ?? [],
            ),
        ).toBe("draft session 1");
        expect(
            serializeComposerParts(
                state.composerPartsBySessionId["codex-session-2"] ?? [],
            ),
        ).toBe("draft session 2");

        expect(
            state.sessionsById["codex-session-1"]?.attachments.map(
                (attachment) => attachment.label,
            ),
        ).toEqual(["Note One"]);
        expect(
            state.sessionsById["codex-session-2"]?.attachments.map(
                (attachment) => attachment.label,
            ),
        ).toEqual(["Note Two"]);

        expect(
            state.sessionsById["codex-session-1"]?.messages.at(-1)?.content,
        ).toBe("response for session 1");
        expect(state.sessionsById["codex-session-2"]?.messages).toHaveLength(0);
        expect(state.activeSessionId).toBe("codex-session-2");
    });

    it("does not reorder session history when flushing streamed deltas", async () => {
        await useChatStore.getState().initialize();

        const activeSession =
            useChatStore.getState().sessionsById[getActiveSessionId()]!;
        const secondSession = cloneSessionForTest(
            activeSession,
            "codex-session-2",
        );

        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [secondSession.sessionId]: secondSession,
            },
            sessionOrder: [secondSession.sessionId, activeSession.sessionId],
            activeSessionId: secondSession.sessionId,
        }));

        useChatStore.getState().applyMessageDelta({
            session_id: activeSession.sessionId,
            message_id: "assistant-stream-1",
            delta: "background delta",
        });
        flushDeltasSync();

        expect(useChatStore.getState().sessionOrder).toEqual([
            secondSession.sessionId,
            activeSession.sessionId,
        ]);
    });

    it("ignores empty assistant deltas without creating transcript messages", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        const before = useChatStore.getState().sessionsById[activeSessionId]!;

        useChatStore.getState().applyMessageDelta({
            session_id: activeSessionId,
            message_id: "assistant-empty",
            delta: "",
            role: "assistant",
        });
        flushDeltasSync();

        const state = useChatStore.getState();
        const after = state.sessionsById[activeSessionId]!;
        expect(after.messages).toEqual(before.messages);
        expect(after.messageOrder).toEqual(before.messageOrder);
    });

    it("ignores empty user-role deltas without creating runtime user echoes", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        const before = useChatStore.getState().sessionsById[activeSessionId]!;

        useChatStore.getState().applyMessageDelta({
            session_id: activeSessionId,
            message_id: "runtime-user-empty",
            delta: "",
            role: "user",
        });
        flushDeltasSync();

        const state = useChatStore.getState();
        const after = state.sessionsById[activeSessionId]!;
        expect(after.messages).toEqual(before.messages);
        expect(after.messageOrder).toEqual(before.messageOrder);
    });

    it("creates runtime user text messages from user-role deltas", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        useChatStore.getState().applyMessageDelta({
            session_id: activeSessionId,
            message_id: "runtime-user-1",
            delta: "Parent task for child agent",
            role: "user",
        });
        flushDeltasSync();

        const message =
            useChatStore.getState().sessionsById[activeSessionId]?.messages.at(-1);
        expect(message).toMatchObject({
            id: "runtime-user-1",
            role: "user",
            kind: "text",
            content: "Parent task for child agent",
            title: "User",
            inProgress: true,
        });
    });

    it("keeps user and assistant deltas separate in one flush", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        useChatStore.getState().applyMessageDelta({
            session_id: activeSessionId,
            message_id: "runtime-user-1",
            delta: "Investigate this",
            role: "user",
        });
        useChatStore.getState().applyMessageDelta({
            session_id: activeSessionId,
            message_id: "assistant-1",
            delta: "On it",
            role: "assistant",
        });
        flushDeltasSync();

        const messages =
            useChatStore.getState().sessionsById[activeSessionId]?.messages ?? [];
        expect(messages.map((message) => message.role)).toEqual([
            "user",
            "assistant",
        ]);
        expect(messages.map((message) => message.content)).toEqual([
            "Investigate this",
            "On it",
        ]);
    });

    it("completes only the runtime user message for user-role completions", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        useChatStore.getState().applyMessageDelta({
            session_id: activeSessionId,
            message_id: "runtime-user-1",
            delta: "Investigate this",
            role: "user",
        });
        useChatStore.getState().applyMessageDelta({
            session_id: activeSessionId,
            message_id: "assistant-1",
            delta: "On it",
            role: "assistant",
        });
        flushDeltasSync();

        useChatStore.getState().applyMessageCompleted({
            session_id: activeSessionId,
            message_id: "runtime-user-1",
            role: "user",
        });

        const session = useChatStore.getState().sessionsById[activeSessionId]!;
        expect(session.status).toBe("streaming");
        expect(
            session.messages.find((message) => message.id === "runtime-user-1"),
        ).toMatchObject({
            role: "user",
            inProgress: false,
        });
        expect(
            session.messages.find((message) => message.id === "assistant-1"),
        ).toMatchObject({
            role: "assistant",
            inProgress: true,
        });
    });

    it("does not duplicate an exact local composer echo in the same session", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        const session = useChatStore.getState().sessionsById[activeSessionId]!;
        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...session,
                    messages: [
                        {
                            id: "local-user-1",
                            role: "user",
                            kind: "text",
                            content: "Echo me exactly",
                            timestamp: 1,
                        },
                    ],
                },
            },
        }));

        useChatStore.getState().applyMessageDelta({
            session_id: activeSessionId,
            message_id: "runtime-user-1",
            delta: "Echo me exactly",
            role: "user",
        });
        flushDeltasSync();

        const messages =
            useChatStore.getState().sessionsById[activeSessionId]?.messages ?? [];
        expect(messages).toHaveLength(1);
        expect(messages[0]).toMatchObject({
            id: "local-user-1",
            role: "user",
            content: "Echo me exactly",
        });
    });

    it("does not duplicate a clean runtime echo for a local selection prompt", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        const session = useChatStore.getState().sessionsById[activeSessionId]!;
        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...session,
                    messages: [
                        {
                            id: "local-user-1",
                            role: "user",
                            kind: "text",
                            content: "(10:13) Al doblar la manecil... elimina esto",
                            timestamp: 1,
                        },
                    ],
                },
            },
        }));

        useChatStore.getState().applyMessageDelta({
            session_id: activeSessionId,
            message_id: "runtime-user-1",
            delta: "elimina ",
            role: "user",
        });
        flushDeltasSync();
        useChatStore.getState().applyMessageDelta({
            session_id: activeSessionId,
            message_id: "runtime-user-1",
            delta: "esto",
            role: "user",
        });
        flushDeltasSync();
        useChatStore.getState().applyMessageCompleted({
            session_id: activeSessionId,
            message_id: "runtime-user-1",
            role: "user",
        });

        const messages =
            useChatStore.getState().sessionsById[activeSessionId]?.messages ?? [];
        expect(messages).toHaveLength(1);
        expect(messages[0]).toMatchObject({
            id: "local-user-1",
            role: "user",
            content: "(10:13) Al doblar la manecil... elimina esto",
        });
    });

    it("suppresses runtime user echoes of transcript recovery prompts", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        const session = useChatStore.getState().sessionsById[activeSessionId]!;
        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...session,
                    messages: [
                        {
                            id: "local-user-1",
                            role: "user",
                            kind: "text",
                            content: "(7) Es un reloj de feri... elimina esto",
                            timestamp: 1,
                        },
                    ],
                },
            },
        }));

        const resumePrompt =
            "User: Use the saved transcript below as prior conversation context for this session.\n\n" +
            "Saved transcript:\nUser: stale context\n\n" +
            "New user message: /Users/jfg/Desktop/testing/cuento.md:7-7 elimina esto";

        useChatStore.getState().applyMessageDelta({
            session_id: activeSessionId,
            message_id: "runtime-user-resume",
            delta: resumePrompt.slice(0, 80),
            role: "user",
        });
        flushDeltasSync();
        useChatStore.getState().applyMessageDelta({
            session_id: activeSessionId,
            message_id: "runtime-user-resume",
            delta: resumePrompt.slice(80),
            role: "user",
        });
        flushDeltasSync();
        useChatStore.getState().applyMessageCompleted({
            session_id: activeSessionId,
            message_id: "runtime-user-resume",
            role: "user",
        });

        const messages =
            useChatStore.getState().sessionsById[activeSessionId]?.messages ?? [];
        expect(messages).toHaveLength(1);
        expect(messages[0]).toMatchObject({
            id: "local-user-1",
            role: "user",
            content: "(7) Es un reloj de feri... elimina esto",
        });
    });

    it("does not duplicate a chunked local composer echo across flushes", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        const session = useChatStore.getState().sessionsById[activeSessionId]!;
        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...session,
                    messages: [
                        {
                            id: "local-user-1",
                            role: "user",
                            kind: "text",
                            content: "Echo me exactly",
                            timestamp: 1,
                        },
                    ],
                },
            },
        }));

        useChatStore.getState().applyMessageDelta({
            session_id: activeSessionId,
            message_id: "runtime-user-1",
            delta: "Echo me ",
            role: "user",
        });
        flushDeltasSync();
        useChatStore.getState().applyMessageDelta({
            session_id: activeSessionId,
            message_id: "runtime-user-1",
            delta: "exactly",
            role: "user",
        });
        flushDeltasSync();
        useChatStore.getState().applyMessageCompleted({
            session_id: activeSessionId,
            message_id: "runtime-user-1",
            role: "user",
        });

        const messages =
            useChatStore.getState().sessionsById[activeSessionId]?.messages ?? [];
        expect(messages).toHaveLength(1);
        expect(messages[0]).toMatchObject({
            id: "local-user-1",
            role: "user",
            content: "Echo me exactly",
        });
    });

    it("restores a suppressed runtime user echo when chunks diverge", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        const session = useChatStore.getState().sessionsById[activeSessionId]!;
        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...session,
                    messages: [
                        {
                            id: "local-user-1",
                            role: "user",
                            kind: "text",
                            content: "Echo me exactly",
                            timestamp: 1,
                        },
                    ],
                },
            },
        }));

        useChatStore.getState().applyMessageDelta({
            session_id: activeSessionId,
            message_id: "runtime-user-1",
            delta: "Echo me ",
            role: "user",
        });
        flushDeltasSync();
        useChatStore.getState().applyMessageDelta({
            session_id: activeSessionId,
            message_id: "runtime-user-1",
            delta: "differently",
            role: "user",
        });
        flushDeltasSync();

        const messages =
            useChatStore.getState().sessionsById[activeSessionId]?.messages ?? [];
        expect(messages.map((message) => message.content)).toEqual([
            "Echo me exactly",
            "Echo me differently",
        ]);
        expect(messages[1]).toMatchObject({
            id: "runtime-user-1",
            role: "user",
            title: "User",
            inProgress: true,
        });
    });

    it("restores a divergent suppressed runtime user echo before later timeline events", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        const session = useChatStore.getState().sessionsById[activeSessionId]!;
        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...session,
                    messages: [
                        {
                            id: "local-user-1",
                            role: "user",
                            kind: "text",
                            content: "Echo me exactly",
                            timestamp: 1,
                        },
                    ],
                },
            },
        }));

        useChatStore.getState().applyMessageDelta({
            session_id: activeSessionId,
            message_id: "runtime-user-1",
            delta: "Echo me ",
            role: "user",
        });
        flushDeltasSync();

        useChatStore.getState().applyStatusEvent({
            session_id: activeSessionId,
            event_id: "after-first-runtime-user-chunk",
            kind: "subagent_lifecycle",
            status: "in_progress",
            title: "Spawning subagent",
            detail: "Starting Pauli",
            emphasis: "neutral",
        });

        useChatStore.getState().applyMessageDelta({
            session_id: activeSessionId,
            message_id: "runtime-user-1",
            delta: "differently",
            role: "user",
        });
        flushDeltasSync();

        const messages =
            useChatStore.getState().sessionsById[activeSessionId]?.messages ?? [];
        expect(
            messages.map((message) => ({
                id: message.id,
                kind: message.kind,
                content: message.content,
            })),
        ).toEqual([
            {
                id: "local-user-1",
                kind: "text",
                content: "Echo me exactly",
            },
            {
                id: "runtime-user-1",
                kind: "text",
                content: "Echo me differently",
            },
            {
                id: "status:after-first-runtime-user-chunk",
                kind: "status",
                content: "Starting Pauli",
            },
        ]);
    });

    it("shows parent-sent user chunks in child sessions without a local echo", async () => {
        await useChatStore.getState().initialize();

        const parentSession = useChatStore.getState().sessionsById[getActiveSessionId()]!;
        const childSessionId = "child-session-1";
        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [childSessionId]: cloneSessionForTest(parentSession, childSessionId, {
                    parentSessionId: parentSession.sessionId,
                }),
            },
            sessionOrder: [childSessionId, ...state.sessionOrder],
        }));

        useChatStore.getState().applyMessageDelta({
            session_id: childSessionId,
            message_id: "runtime-user-1",
            delta: "Parent task for child agent",
            role: "user",
        });
        flushDeltasSync();

        const messages =
            useChatStore.getState().sessionsById[childSessionId]?.messages ?? [];
        expect(messages).toHaveLength(1);
        expect(messages[0]).toMatchObject({
            id: "runtime-user-1",
            role: "user",
            kind: "text",
            content: "Parent task for child agent",
        });
    });

    it("keeps runtime text before immediate status and tool timeline events", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyMessageDelta({
            session_id: activeSessionId,
            message_id: "runtime-user-1",
            delta: "Parent task for child agent",
            role: "user",
        });
        useChatStore.getState().applyStatusEvent({
            session_id: activeSessionId,
            event_id: "subagent-spawning-1",
            kind: "subagent_lifecycle",
            status: "in_progress",
            title: "Spawning subagent",
            detail: "Starting Pauli",
            emphasis: "neutral",
        });
        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "subagent-pauli",
            title: "Spawned Pauli",
            kind: "subagent",
            status: "completed",
            summary: "Pauli is ready",
        });
        useChatStore.getState().applyMessageDelta({
            session_id: activeSessionId,
            message_id: "assistant-1",
            delta: "Child response",
            role: "assistant",
        });
        useChatStore.getState().applyStatusEvent({
            session_id: activeSessionId,
            event_id: "subagent-finished-1",
            kind: "subagent_lifecycle",
            status: "completed",
            title: "Subagents finished",
            detail: "All child agents completed",
            emphasis: "neutral",
        });
        flushDeltasSync();

        const messages =
            useChatStore.getState().sessionsById[activeSessionId]?.messages ?? [];
        expect(
            messages.map((message) => ({
                id: message.id,
                role: message.role,
                kind: message.kind,
                title: message.title,
                content: message.content,
            })),
        ).toEqual([
            {
                id: "runtime-user-1",
                role: "user",
                kind: "text",
                title: "User",
                content: "Parent task for child agent",
            },
            {
                id: "status:subagent-spawning-1",
                role: "system",
                kind: "status",
                title: "Spawning subagent",
                content: "Starting Pauli",
            },
            {
                id: "tool:subagent-pauli",
                role: "assistant",
                kind: "tool",
                title: "Spawned Pauli",
                content: "Pauli is ready",
            },
            {
                id: "assistant-1",
                role: "assistant",
                kind: "text",
                title: "Assistant",
                content: "Child response",
            },
            {
                id: "status:subagent-finished-1",
                role: "system",
                kind: "status",
                title: "Subagents finished",
                content: "All child agents completed",
            },
        ]);
    });

    it("replaces fallback activity timestamps with the first backend timestamp", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        vi.spyOn(Date, "now").mockReturnValue(8_000_000);
        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "fallback-tool",
            title: "Read README.md",
            kind: "read",
            status: "in_progress",
            summary: "Reading README.md",
            started_at_ms: null,
        });
        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "fallback-tool",
            title: "Read README.md",
            kind: "read",
            status: "completed",
            summary: "README.md",
            started_at_ms: 1_234_567,
        });
        useChatStore.getState().applyStatusEvent({
            session_id: activeSessionId,
            event_id: "fallback-status",
            kind: "item_activity",
            status: "in_progress",
            title: "Waiting",
            detail: "500ms",
            emphasis: "neutral",
            started_at_ms: 0,
        });
        useChatStore.getState().applyStatusEvent({
            session_id: activeSessionId,
            event_id: "fallback-status",
            kind: "item_activity",
            status: "completed",
            title: "Waiting",
            detail: "500ms",
            emphasis: "neutral",
            started_at_ms: 2_345_678,
        });

        const messages =
            useChatStore.getState().sessionsById[activeSessionId]?.messages ?? [];
        expect(
            messages.find((message) => message.id === "tool:fallback-tool"),
        ).toMatchObject({
            timestamp: 1_234_567,
            meta: {
                status: "completed",
                activity_timestamp_source: "backend",
            },
        });
        expect(
            messages.find(
                (message) => message.id === "status:fallback-status",
            ),
        ).toMatchObject({
            timestamp: 2_345_678,
            meta: {
                status: "completed",
                activity_timestamp_source: "backend",
            },
        });
    });

    it("preserves the first fallback timestamp across fallback updates", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        const now = vi.spyOn(Date, "now").mockReturnValue(3_456_789);
        useChatStore.getState().applyStatusEvent({
            session_id: activeSessionId,
            event_id: "repeated-fallback-status",
            kind: "item_activity",
            status: "in_progress",
            title: "Waiting",
            detail: "500ms",
            emphasis: "neutral",
            started_at_ms: null,
        });
        now.mockReturnValue(9_999_999);
        useChatStore.getState().applyStatusEvent({
            session_id: activeSessionId,
            event_id: "repeated-fallback-status",
            kind: "item_activity",
            status: "completed",
            title: "Waiting",
            detail: "500ms",
            emphasis: "neutral",
            started_at_ms: 0,
        });

        expect(
            useChatStore
                .getState()
                .sessionsById[activeSessionId]?.messages.find(
                    (message) =>
                        message.id === "status:repeated-fallback-status",
                ),
        ).toMatchObject({
            timestamp: 3_456_789,
            meta: {
                status: "completed",
                activity_timestamp_source: "fallback",
            },
        });
    });

    it("uses restored backend activity start times without changing them on updates", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "restored-tool",
            title: "Read README.md",
            kind: "read",
            status: "completed",
            summary: "README.md",
            started_at_ms: 1_234_567,
        });
        useChatStore.getState().applyStatusEvent({
            session_id: activeSessionId,
            event_id: "neverwrite:status:item:sleep-restored",
            kind: "item_activity",
            status: "in_progress",
            title: "Waiting",
            detail: "500ms",
            emphasis: "neutral",
            started_at_ms: 2_345_678,
        });
        useChatStore.getState().applyStatusEvent({
            session_id: activeSessionId,
            event_id: "neverwrite:status:item:sleep-restored",
            kind: "item_activity",
            status: "completed",
            title: "Waiting",
            detail: "500ms",
            emphasis: "neutral",
            started_at_ms: 9_999_999,
        });

        const messages =
            useChatStore.getState().sessionsById[activeSessionId]?.messages ?? [];
        expect(
            messages.find((message) => message.id === "tool:restored-tool")
                ?.timestamp,
        ).toBe(1_234_567);
        const sleepMessages = messages.filter(
            (message) =>
                message.id ===
                "status:neverwrite:status:item:sleep-restored",
        );
        expect(sleepMessages).toHaveLength(1);
        expect(sleepMessages[0]?.timestamp).toBe(2_345_678);
        expect(sleepMessages[0]?.meta?.status).toBe("completed");
        expect(sleepMessages[0]?.meta?.activity_timestamp_source).toBe(
            "backend",
        );
    });

    it("persists timestamp provenance and upgrades a replayed fallback", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        vi.spyOn(Date, "now").mockReturnValue(4_567_890);
        useChatStore.getState().applyStatusEvent({
            session_id: activeSessionId,
            event_id: "persisted-fallback-status",
            kind: "item_activity",
            status: "completed",
            title: "Waiting",
            detail: "500ms",
            emphasis: "neutral",
            started_at_ms: null,
        });
        await Promise.resolve();

        const saveCall = invokeMock.mock.calls.findLast(
            ([command]) => command === "ai_save_session_history",
        );
        const persistedMessages = (
            saveCall?.[1] as {
                history?: { messages?: AIChatMessage[] };
            }
        )?.history?.messages;
        const persistedMessage = persistedMessages?.find(
            (message) => message.id === "status:persisted-fallback-status",
        );
        expect(persistedMessage).toMatchObject({
            timestamp: 4_567_890,
            meta: {
                activity_timestamp_source: "fallback",
            },
        });
        if (!persistedMessage) {
            throw new Error("Expected the fallback activity to be persisted");
        }

        const replaySessionId = "replayed-activity-session";
        const replaySession = createSessionWithTrackedFiles(
            replaySessionId,
            [],
        );
        replaySession.messages = [structuredClone(persistedMessage)];
        resetChatStore();
        useChatStore.setState({
            sessionsById: { [replaySessionId]: replaySession },
            sessionOrder: [replaySessionId],
            activeSessionId: replaySessionId,
        });

        useChatStore.getState().applyStatusEvent({
            session_id: replaySessionId,
            event_id: "persisted-fallback-status",
            kind: "item_activity",
            status: "completed",
            title: "Waiting",
            detail: "500ms",
            emphasis: "neutral",
            started_at_ms: 5_678_901,
        });

        expect(
            useChatStore.getState().sessionsById[replaySessionId]?.messages[0],
        ).toMatchObject({
            timestamp: 5_678_901,
            meta: {
                activity_timestamp_source: "backend",
            },
        });
    });

    it("keeps assistant text segments around tool activity in runtime order", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        useChatStore.getState().applyMessageDelta({
            session_id: activeSessionId,
            message_id: "assistant-before-tool",
            delta: "Before tool",
            role: "assistant",
        });
        useChatStore.getState().applyMessageCompleted({
            session_id: activeSessionId,
            message_id: "assistant-before-tool",
            role: "assistant",
            turn_complete: false,
        });
        useChatStore.getState().applyMessageDelta({
            session_id: activeSessionId,
            message_id: "assistant-empty-before-tool",
            delta: "",
            role: "assistant",
        });
        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-1",
            title: "Read file",
            kind: "read",
            status: "completed",
            summary: "README.md",
        });
        useChatStore.getState().applyMessageDelta({
            session_id: activeSessionId,
            message_id: "assistant-after-tool",
            delta: "After tool",
            role: "assistant",
        });
        useChatStore.getState().applyMessageDelta({
            session_id: activeSessionId,
            message_id: "assistant-empty-after-tool",
            delta: "",
            role: "assistant",
        });
        flushDeltasSync();

        const session = useChatStore.getState().sessionsById[activeSessionId]!;
        expect(session.status).toBe("streaming");
        expect(
            session.messages.map((message) => ({
                id: message.id,
                kind: message.kind,
                content: message.content,
                inProgress: message.inProgress,
            })),
        ).toEqual([
            {
                id: "assistant-before-tool",
                kind: "text",
                content: "Before tool",
                inProgress: false,
            },
            {
                id: "tool:tool-1",
                kind: "tool",
                content: "README.md",
                inProgress: undefined,
            },
            {
                id: "assistant-after-tool",
                kind: "text",
                content: "After tool",
                inProgress: true,
            },
        ]);
    });

    it("loads a session from backend and promotes it to the top of the history", async () => {
        await useChatStore.getState().initialize();

        useChatStore.getState().upsertSession(
            {
                sessionId: "codex-session-2",
                historySessionId: "codex-session-2",
                runtimeId: "codex-acp",
                modelId: "test-model",
                modeId: "default",
                status: "idle",
                models: acpModels.map((model) => ({
                    id: model.id,
                    runtimeId: model.runtime_id,
                    name: model.name,
                    description: model.description,
                })),
                modes: acpModes.map((mode) => ({
                    id: mode.id,
                    runtimeId: mode.runtime_id,
                    name: mode.name,
                    description: mode.description,
                    disabled: mode.disabled,
                })),
                configOptions: [],
                messages: [],
                attachments: [],
            },
            true,
        );

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_list_runtimes") return runtimePayload;
            if (command === "ai_list_sessions") return [];
            if (command === "ai_load_session") {
                return {
                    ...sessionPayload,
                    session_id: (args as { sessionId: string }).sessionId,
                };
            }
            return sessionPayload;
        });

        await useChatStore.getState().loadSession("codex-session-2");

        expect(useChatStore.getState().activeSessionId).toBe("codex-session-2");
        expect(useChatStore.getState().sessionOrder[0]).toBe("codex-session-2");
    });

    it("prepends older persisted transcript pages on demand", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();

        const sessionId = getActiveSessionId();
        const latestMessages = Array.from({ length: 20 }, (_, index) => ({
            id: `assistant:${index + 60}`,
            role: "assistant" as const,
            kind: "text" as const,
            content: `Loaded message ${index + 60}`,
            timestamp: index + 60,
        }));

        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [sessionId]: {
                    ...state.sessionsById[sessionId]!,
                    messages: latestMessages,
                    persistedCreatedAt: 1,
                    persistedUpdatedAt: 120,
                    persistedTitle: "Persisted title",
                    persistedPreview: "Loaded message 79",
                    persistedMessageCount: 80,
                    loadedPersistedMessageStart: 60,
                    isLoadingPersistedMessages: false,
                },
            },
        }));

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_load_session_history_page") {
                expect(args).toMatchObject({
                    vaultPath: "/vault",
                    sessionId,
                    startIndex: 0,
                    limit: 60,
                });
                return {
                    session_id: sessionId,
                    total_messages: 80,
                    start_index: 0,
                    end_index: 60,
                    messages: Array.from({ length: 60 }, (_, index) => ({
                        id: `assistant:${index}`,
                        role: "assistant",
                        kind: "text",
                        content: `Loaded message ${index}`,
                        timestamp: index,
                    })),
                };
            }

            return defaultInvokeImplementation(command, args);
        });

        await useChatStore.getState().loadOlderMessages(sessionId);

        const session = useChatStore.getState().sessionsById[sessionId]!;
        expect(session.loadedPersistedMessageStart).toBe(0);
        expect(session.messages).toHaveLength(80);
        expect(session.messages[0]?.id).toBe("assistant:0");
        expect(session.messages[59]?.id).toBe("assistant:59");
        expect(session.messages[60]?.id).toBe("assistant:60");
        expect(session.messages.at(-1)?.id).toBe("assistant:79");
    });

    it("migrates virtualized row UI state when a detached session is resumed", async () => {
        await useChatStore.getState().initialize();

        const detachedSessionId = "persisted:history-42";
        const resumedSessionId = "codex-session-resumed";
        const messageId = "plan:resume";
        const queuedMessage = createQueuedMessage(
            "queued-resume",
            "Queued after resume",
        );
        const editedQueuedMessage = createQueuedMessage(
            "queued-edit",
            "Edit after resume",
        );
        const draftParts = createTextParts("Resume draft");
        const previousDraftParts = createTextParts("Previous draft");
        const activeSession =
            useChatStore.getState().sessionsById[getActiveSessionId()]!;

        useChatStore.getState().upsertSession(
            cloneSessionForTest(activeSession, detachedSessionId, {
                historySessionId: "history-42",
                runtimeId: "codex-acp",
                runtimeState: "detached",
                isPersistedSession: true,
                status: "idle",
                messages: [
                    {
                        id: messageId,
                        role: "assistant",
                        kind: "plan",
                        title: "Plan",
                        content: "Resume work",
                        timestamp: 10,
                        planEntries: [
                            {
                                content: "Resume work",
                                priority: "medium",
                                status: "in_progress",
                            },
                        ],
                    },
                ],
                attachments: [],
            }),
            true,
        );

        useChatRowUiStore.getState().patchRow(detachedSessionId, messageId, {
            expanded: false,
        });
        useChatTabsStore.setState({
            tabs: [
                {
                    id: "tab-detached",
                    sessionId: detachedSessionId,
                },
            ],
            activeTabId: "tab-detached",
        });
        selectChatForTest(detachedSessionId, {
            title: "Detached chat",
        });
        useChatStore.setState((state) => ({
            composerPartsBySessionId: {
                ...state.composerPartsBySessionId,
                [detachedSessionId]: draftParts,
            },
            queuedMessagesBySessionId: {
                ...state.queuedMessagesBySessionId,
                [detachedSessionId]: [queuedMessage, editedQueuedMessage],
            },
            queuedMessageEditBySessionId: {
                ...state.queuedMessageEditBySessionId,
                [detachedSessionId]: {
                    item: editedQueuedMessage,
                    originalIndex: 1,
                    previousItemId: queuedMessage.id,
                    nextItemId: null,
                    previousComposerParts: previousDraftParts,
                    previousAttachments: [],
                },
            },
            activeQueuedMessageBySessionId: {
                ...state.activeQueuedMessageBySessionId,
                [detachedSessionId]: {
                    item: queuedMessage,
                    originalIndex: 0,
                    previousItemId: null,
                    nextItemId: editedQueuedMessage.id,
                },
            },
            pausedQueueBySessionId: {
                ...state.pausedQueueBySessionId,
                [detachedSessionId]: {
                    reinstateAfterNextManualSend: [
                        {
                            item: editedQueuedMessage,
                            originalIndex: 1,
                            previousItemId: queuedMessage.id,
                            nextItemId: null,
                        },
                    ],
                },
            },
        }));

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_create_session") {
                return {
                    ...sessionPayload,
                    session_id: resumedSessionId,
                };
            }

            return defaultInvokeImplementation(command, args);
        });

        const nextSessionId = await useChatStore
            .getState()
            .resumeSession(detachedSessionId);

        expect(nextSessionId).toBe(resumedSessionId);
        expect(
            useChatRowUiStore.getState().rowsBySessionId[detachedSessionId],
        ).toBeUndefined();
        expect(
            useChatRowUiStore.getState().rowsBySessionId[resumedSessionId]?.[
                messageId
            ],
        ).toMatchObject({
            expanded: false,
        });
        expect(
            useChatStore.getState().sessionsById[resumedSessionId]
                ?.messageOrder,
        ).toEqual([messageId]);
        expect(
            useChatStore.getState().sessionsById[resumedSessionId]
                ?.messagesById?.[messageId]?.content,
        ).toBe("Resume work");
        expect(
            useChatStore.getState().sessionsById[resumedSessionId]
                ?.activePlanMessageId,
        ).toBe(messageId);
        expect(
            serializeComposerParts(
                useChatStore.getState().composerPartsBySessionId[
                    resumedSessionId
                ] ?? [],
            ),
        ).toBe("Resume draft");
        expect(
            useChatStore.getState().queuedMessagesBySessionId[resumedSessionId],
        ).toEqual([queuedMessage, editedQueuedMessage]);
        expect(
            useChatStore.getState().queuedMessageEditBySessionId[
                resumedSessionId
            ],
        ).toMatchObject({
            item: editedQueuedMessage,
            previousComposerParts: previousDraftParts,
        });
        expect(
            useChatStore.getState().activeQueuedMessageBySessionId[
                resumedSessionId
            ],
        ).toMatchObject({
            item: queuedMessage,
            nextItemId: editedQueuedMessage.id,
        });
        expect(
            useChatStore.getState().pausedQueueBySessionId[resumedSessionId],
        ).toMatchObject({
            reinstateAfterNextManualSend: [
                expect.objectContaining({
                    item: editedQueuedMessage,
                }),
            ],
        });
        expect(
            useChatStore.getState().composerPartsBySessionId[detachedSessionId],
        ).toBeUndefined();
        expect(
            useChatStore.getState().queuedMessagesBySessionId[
                detachedSessionId
            ],
        ).toBeUndefined();
        expect(
            useChatStore.getState().queuedMessageEditBySessionId[
                detachedSessionId
            ],
        ).toBeUndefined();
        expect(
            useChatStore.getState().activeQueuedMessageBySessionId[
                detachedSessionId
            ],
        ).toBeUndefined();
        expect(
            useChatStore.getState().pausedQueueBySessionId[detachedSessionId],
        ).toBeUndefined();
        expect(
            useChatStore.getState().sessionsById[resumedSessionId],
        ).toMatchObject({
            isResumingSession: false,
            runtimeState: "live",
        });
        expect(useChatTabsStore.getState().tabs).toEqual([
            {
                id: "tab-detached",
                conversationId: "history-42",
                sessionId: resumedSessionId,
                historySessionId: "history-42",
                runtimeId: "codex-acp",
            },
        ]);
        expect(useChatTabsStore.getState().view).toEqual({ mode: "conversation", sessionId: resumedSessionId });
        expect(
            useEditorStore
                .getState()
                .tabs.some(
                    (tab) =>
                        isChatTab(tab) && tab.sessionId === detachedSessionId,
                ),
        ).toBe(false);
    });

    it("adds the user message and turns the session into error when the runtime fails", async () => {
        await useChatStore.getState().initialize();

        useChatStore.getState().setComposerParts([
            {
                id: "text-1",
                type: "text",
                text: "Please rewrite this note",
            },
        ]);

        await useChatStore.getState().sendMessage();

        const activeSessionId = getActiveSessionId();
        const session = useChatStore.getState().sessionsById[activeSessionId]!;

        expect(session.status).toBe("error");
        expect(session.messages[0]?.role).toBe("user");
        expect(session.messages.at(-1)?.kind).toBe("error");
    });

    it("normalizes oversized context errors into a start-new-chat message", async () => {
        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_list_runtimes") return runtimePayload;
            if (command === "ai_create_session") return sessionPayload;
            if (command === "ai_list_sessions") return [];
            if (command === "ai_get_setup_status") return readySetupStatus;
            if (command === "ai_update_setup") return readySetupStatus;
            if (command === "ai_start_auth") return readySetupStatus;
            if (command === "ai_load_session") return sessionPayload;
            if (command === "ai_set_model") return sessionPayload;
            if (command === "ai_set_mode") return sessionPayload;
            if (command === "ai_set_config_option") return sessionPayload;
            if (command === "ai_send_message") {
                throw new Error(
                    'Internal error: {"codex_error_info":"other","message":"{\n  \\"type\\": \\"error\\",\n  \\"error\\": {\n    \\"type\\": \\"invalid_request_error\\",\n    \\"message\\": \\"[LargeStringParam] [input[2].content[0].text] [string_above_max_length] Invalid \'input[2].content[0].text\': string too long. Expected a string with maximum length 10485760, but got a string with length 14274669 instead.\\"\n  },\n  \\"status\\": 400\n}"}',
                );
            }
            if (command === "ai_cancel_turn") {
                return {
                    ...sessionPayload,
                    status: "idle",
                };
            }
            if (command === "ai_respond_user_input") {
                return {
                    ...sessionPayload,
                    status: "streaming",
                };
            }
            if (command === "ai_load_session_histories") return [];
            return sessionPayload;
        });

        await useChatStore.getState().initialize();

        useChatStore.getState().setComposerParts(createTextParts("hola"));
        await useChatStore.getState().sendMessage();

        const activeSessionId = getActiveSessionId();
        const session = useChatStore.getState().sessionsById[activeSessionId]!;

        expect(session.messages.at(-1)?.kind).toBe("error");
        expect(session.messages.at(-1)?.content).toBe(
            "This chat context grew too large to continue. Start a new chat and resend your last message.",
        );
    });

    it("queues a new turn while the session is waiting for permission", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        useChatStore.setState({
            sessionsById: {
                ...useChatStore.getState().sessionsById,
                [activeSessionId]: {
                    ...useChatStore.getState().sessionsById[activeSessionId]!,
                    status: "waiting_permission",
                    attachments: [
                        {
                            id: "file-1",
                            type: "file",
                            noteId: null,
                            label: "Scope.md",
                            path: null,
                            filePath: "/tmp/Scope.md",
                            mimeType: "text/markdown",
                            status: "ready",
                        },
                    ],
                },
            },
        });
        useChatStore.getState().setComposerParts([
            {
                id: "text-1",
                type: "text",
                text: "Queue this next",
            },
        ]);

        await useChatStore.getState().sendMessage();

        expect(useChatSubmissionStore.getState().submissionsBySessionId[activeSessionId]).toBeUndefined();
        const state = useChatStore.getState();
        expect(
            invokeMock.mock.calls.filter(
                ([command]) => command === "ai_send_message",
            ),
        ).toHaveLength(0);
        expect(state.queuedMessagesBySessionId[activeSessionId]).toEqual([
            expect.objectContaining({
                content: "Queue this next",
                status: "queued",
                modelId: "test-model",
                modeId: "default",
                attachments: [
                    expect.objectContaining({
                        id: "file-1",
                        label: "Scope.md",
                    }),
                ],
            }),
        ]);
        expect(
            serializeComposerParts(
                state.composerPartsBySessionId[activeSessionId] ?? [],
            ),
        ).toBe("");
        expect(state.sessionsById[activeSessionId]?.attachments).toEqual([]);
    });

    it("clears the composer after sending immediately", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        useChatStore
            .getState()
            .setComposerParts(createTextParts("Send right away"));

        await useChatStore.getState().sendMessage();

        expect(
            serializeComposerParts(
                useChatStore.getState().composerPartsBySessionId[
                    activeSessionId
                ] ?? [],
            ),
        ).toBe("");
        expect(
            useChatStore
                .getState()
                .sessionsById[
                    activeSessionId
                ]?.messages.some((message) => message.role === "user" && message.content === "Send right away"),
        ).toBe(true);
    });

    it("drains the next queued message when the session returns to idle", async () => {
        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_list_runtimes") return runtimePayload;
            if (command === "ai_create_session") return sessionPayload;
            if (command === "ai_list_sessions") return [];
            if (command === "ai_get_setup_status") return readySetupStatus;
            if (command === "ai_update_setup") return readySetupStatus;
            if (command === "ai_start_auth") return readySetupStatus;
            if (command === "ai_load_session") return sessionPayload;
            if (command === "ai_set_model") return sessionPayload;
            if (command === "ai_set_mode") return sessionPayload;
            if (command === "ai_set_config_option") return sessionPayload;
            if (command === "ai_send_message") {
                return {
                    ...sessionPayload,
                    status: "streaming",
                };
            }
            if (command === "ai_cancel_turn") {
                return {
                    ...sessionPayload,
                    status: "idle",
                };
            }
            if (command === "ai_respond_user_input") {
                return {
                    ...sessionPayload,
                    status: "streaming",
                };
            }
            if (command === "ai_load_session_histories") return [];
            return sessionPayload;
        });

        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        useChatStore.setState({
            sessionsById: {
                ...useChatStore.getState().sessionsById,
                [activeSessionId]: {
                    ...useChatStore.getState().sessionsById[activeSessionId]!,
                    status: "streaming",
                },
            },
        });
        useChatStore.getState().setComposerParts([
            {
                id: "text-1",
                type: "text",
                text: "Send after this turn",
            },
        ]);

        await useChatStore.getState().sendMessage();

        expect(
            useChatStore.getState().queuedMessagesBySessionId[activeSessionId],
        ).toHaveLength(1);

        expect(useChatSubmissionStore.getState().submissionsBySessionId[activeSessionId]).toBeUndefined();
        useChatStore.getState().applyMessageCompleted({
            session_id: activeSessionId,
            message_id: "assistant-1",
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        const dispatchedPrompt = useChatStore.getState().sessionsById[activeSessionId]
            ?.messages.find((message) => message.role === "user" && message.content === "Send after this turn");
        expect(dispatchedPrompt).toBeDefined();
        expect(useChatSubmissionStore.getState().submissionsBySessionId[activeSessionId]).toMatchObject({
            sessionId: activeSessionId,
            messageId: dispatchedPrompt!.id,
        });

        expect(
            invokeMock.mock.calls.some(
                ([command, payload]) =>
                    command === "ai_send_message" &&
                    typeof payload === "object" &&
                    payload !== null &&
                    "content" in payload &&
                    payload.content === "Send after this turn",
            ),
        ).toBe(true);
        expect(
            useChatStore.getState().queuedMessagesBySessionId[activeSessionId],
        ).toBeUndefined();
        expect(
            useChatStore.getState().activeQueuedMessageBySessionId[
                activeSessionId
            ]?.item,
        ).toMatchObject({
            content: "Send after this turn",
            status: "sending",
        });
        expect(
            useChatStore
                .getState()
                .sessionsById[
                    activeSessionId
                ]?.messages.some((message) => message.role === "user" && message.content === "Send after this turn"),
        ).toBe(true);
    });

    it("pauses the queue on cancel and resumes it only after the next manual send", async () => {
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_list_runtimes") return runtimePayload;
            if (command === "ai_create_session") return sessionPayload;
            if (command === "ai_list_sessions") return [];
            if (command === "ai_get_setup_status") return readySetupStatus;
            if (command === "ai_update_setup") return readySetupStatus;
            if (command === "ai_start_auth") return readySetupStatus;
            if (command === "ai_load_session") return sessionPayload;
            if (command === "ai_set_model") return sessionPayload;
            if (command === "ai_set_mode") return sessionPayload;
            if (command === "ai_set_config_option") return sessionPayload;
            if (command === "ai_send_message") {
                const content =
                    typeof args === "object" &&
                    args !== null &&
                    "content" in args &&
                    typeof args.content === "string"
                        ? args.content
                        : "";
                return {
                    ...sessionPayload,
                    status: "streaming",
                    session_id:
                        typeof args === "object" &&
                        args !== null &&
                        "sessionId" in args &&
                        typeof args.sessionId === "string"
                            ? args.sessionId
                            : sessionPayload.session_id,
                    model_id:
                        content === "Manual redirect"
                            ? sessionPayload.model_id
                            : sessionPayload.model_id,
                };
            }
            if (command === "ai_cancel_turn") {
                return {
                    ...sessionPayload,
                    status: "idle",
                };
            }
            if (command === "ai_load_session_histories") return [];
            return sessionPayload;
        });

        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    status: "streaming",
                },
            },
            queuedMessagesBySessionId: {
                ...state.queuedMessagesBySessionId,
                [activeSessionId]: [
                    createQueuedMessage("queued-1", "Queued after cancel"),
                ],
            },
        }));

        await useChatStore.getState().stopStreaming(activeSessionId);

        expect(
            useChatStore
                .getState()
                .queuedMessagesBySessionId[
                    activeSessionId
                ]?.map((item) => item.id),
        ).toEqual(["queued-1"]);
        expect(
            useChatStore.getState().pausedQueueBySessionId[activeSessionId]
                ?.reinstateAfterNextManualSend,
        ).toEqual([]);

        useChatStore.getState().applyMessageCompleted({
            session_id: activeSessionId,
            message_id: "assistant-cancelled",
        });
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(
            invokeMock.mock.calls.filter(
                ([command, payload]) =>
                    command === "ai_send_message" &&
                    typeof payload === "object" &&
                    payload !== null &&
                    "content" in payload &&
                    payload.content === "Queued after cancel",
            ),
        ).toHaveLength(0);

        useChatStore
            .getState()
            .setComposerParts(createTextParts("Manual redirect"));
        await useChatStore.getState().sendMessage(activeSessionId);

        expect(
            invokeMock.mock.calls.filter(
                ([command, payload]) =>
                    command === "ai_send_message" &&
                    typeof payload === "object" &&
                    payload !== null &&
                    "content" in payload &&
                    payload.content === "Manual redirect",
            ),
        ).toHaveLength(1);
        expect(
            useChatStore.getState().pausedQueueBySessionId[activeSessionId],
        ).toBeUndefined();
        expect(
            useChatStore
                .getState()
                .queuedMessagesBySessionId[
                    activeSessionId
                ]?.map((item) => item.id),
        ).toEqual(["queued-1"]);

        useChatStore.getState().applyMessageCompleted({
            session_id: activeSessionId,
            message_id: "assistant-after-manual",
        });
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(
            invokeMock.mock.calls.filter(
                ([command, payload]) =>
                    command === "ai_send_message" &&
                    typeof payload === "object" &&
                    payload !== null &&
                    "content" in payload &&
                    payload.content === "Queued after cancel",
            ),
        ).toHaveLength(1);
    });

    it("requeues the in-flight queued message after cancel and preserves order after the next manual send", async () => {
        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_list_runtimes") return runtimePayload;
            if (command === "ai_create_session") return sessionPayload;
            if (command === "ai_list_sessions") return [];
            if (command === "ai_get_setup_status") return readySetupStatus;
            if (command === "ai_update_setup") return readySetupStatus;
            if (command === "ai_start_auth") return readySetupStatus;
            if (command === "ai_load_session") return sessionPayload;
            if (command === "ai_set_model") return sessionPayload;
            if (command === "ai_set_mode") return sessionPayload;
            if (command === "ai_set_config_option") return sessionPayload;
            if (command === "ai_send_message") {
                return {
                    ...sessionPayload,
                    status: "streaming",
                };
            }
            if (command === "ai_cancel_turn") {
                return {
                    ...sessionPayload,
                    status: "idle",
                };
            }
            if (command === "ai_load_session_histories") return [];
            return sessionPayload;
        });

        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        useChatStore.setState((state) => ({
            queuedMessagesBySessionId: {
                ...state.queuedMessagesBySessionId,
                [activeSessionId]: [
                    createQueuedMessage("queued-1", "First queued"),
                    createQueuedMessage("queued-2", "Second queued"),
                ],
            },
        }));

        await useChatStore.getState().tryDrainQueue(activeSessionId);

        expect(
            useChatStore
                .getState()
                .queuedMessagesBySessionId[
                    activeSessionId
                ]?.map((item) => item.id),
        ).toEqual(["queued-2"]);
        expect(
            useChatStore.getState().activeQueuedMessageBySessionId[
                activeSessionId
            ]?.item.id,
        ).toBe("queued-1");

        await useChatStore.getState().stopStreaming(activeSessionId);

        expect(
            useChatStore
                .getState()
                .queuedMessagesBySessionId[
                    activeSessionId
                ]?.map((item) => item.id),
        ).toEqual(["queued-1", "queued-2"]);
        expect(
            useChatStore.getState().pausedQueueBySessionId[activeSessionId]
                ?.reinstateAfterNextManualSend,
        ).toEqual([]);
        expect(
            useChatStore.getState().activeQueuedMessageBySessionId[
                activeSessionId
            ],
        ).toBeUndefined();

        useChatStore
            .getState()
            .setComposerParts(createTextParts("Manual redirect"));
        await useChatStore.getState().sendMessage(activeSessionId);

        expect(
            useChatStore
                .getState()
                .queuedMessagesBySessionId[
                    activeSessionId
                ]?.map((item) => item.id),
        ).toEqual(["queued-1", "queued-2"]);
        expect(
            useChatStore.getState().activeQueuedMessageBySessionId[
                activeSessionId
            ],
        ).toBeUndefined();
        expect(
            useChatStore.getState().pausedQueueBySessionId[activeSessionId],
        ).toBeUndefined();

        useChatStore.getState().applyMessageCompleted({
            session_id: activeSessionId,
            message_id: "assistant-after-manual",
        });
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(
            invokeMock.mock.calls.filter(
                ([command, payload]) =>
                    command === "ai_send_message" &&
                    typeof payload === "object" &&
                    payload !== null &&
                    "content" in payload &&
                    payload.content === "First queued",
            ),
        ).toHaveLength(2);
    });

    it("waits for an in-flight stop before sending the next manual message", async () => {
        const cancelTurn = createDeferred<typeof sessionPayload>();

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_list_runtimes") return runtimePayload;
            if (command === "ai_create_session") return sessionPayload;
            if (command === "ai_list_sessions") return [];
            if (command === "ai_get_setup_status") return readySetupStatus;
            if (command === "ai_update_setup") return readySetupStatus;
            if (command === "ai_start_auth") return readySetupStatus;
            if (command === "ai_load_session") return sessionPayload;
            if (command === "ai_set_model") return sessionPayload;
            if (command === "ai_set_mode") return sessionPayload;
            if (command === "ai_set_config_option") return sessionPayload;
            if (command === "ai_send_message") {
                return {
                    ...sessionPayload,
                    status: "streaming" as const,
                    session_id:
                        typeof args === "object" &&
                        args !== null &&
                        "sessionId" in args &&
                        typeof args.sessionId === "string"
                            ? args.sessionId
                            : sessionPayload.session_id,
                };
            }
            if (command === "ai_cancel_turn") {
                return await cancelTurn.promise;
            }
            if (command === "ai_load_session_histories") return [];
            return sessionPayload;
        });

        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    status: "streaming",
                },
            },
            queuedMessagesBySessionId: {
                ...state.queuedMessagesBySessionId,
                [activeSessionId]: [
                    createQueuedMessage("queued-1", "Queued after cancel"),
                ],
            },
        }));

        const stopPromise = useChatStore
            .getState()
            .stopStreaming(activeSessionId);
        await Promise.resolve();

        useChatStore
            .getState()
            .setComposerParts(createTextParts("Manual redirect"));
        const sendPromise = useChatStore
            .getState()
            .sendMessage(activeSessionId);

        expect(
            invokeMock.mock.calls.filter(
                ([command]) => command === "ai_send_message",
            ),
        ).toHaveLength(0);

        cancelTurn.resolve({
            ...sessionPayload,
            session_id: activeSessionId,
            status: "idle",
        });

        await stopPromise;
        await sendPromise;

        expect(
            invokeMock.mock.calls.filter(
                ([command, payload]) =>
                    command === "ai_send_message" &&
                    typeof payload === "object" &&
                    payload !== null &&
                    "content" in payload &&
                    payload.content === "Manual redirect",
            ),
        ).toHaveLength(1);
        expect(
            useChatStore.getState().pausedQueueBySessionId[activeSessionId],
        ).toBeUndefined();
        expect(
            useChatStore
                .getState()
                .queuedMessagesBySessionId[
                    activeSessionId
                ]?.map((item) => item.id),
        ).toBeUndefined();
        expect(
            useChatStore.getState().activeQueuedMessageBySessionId[
                activeSessionId
            ]?.item,
        ).toMatchObject({
            id: "queued-1",
            status: "sending",
        });
    });

    it("dispatches the first manual send after stop without requiring a second submit", async () => {
        const cancelTurn = createDeferred<typeof sessionPayload>();

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_list_runtimes") return runtimePayload;
            if (command === "ai_create_session") return sessionPayload;
            if (command === "ai_list_sessions") return [];
            if (command === "ai_get_setup_status") return readySetupStatus;
            if (command === "ai_update_setup") return readySetupStatus;
            if (command === "ai_start_auth") return readySetupStatus;
            if (command === "ai_load_session") return sessionPayload;
            if (command === "ai_set_model") return sessionPayload;
            if (command === "ai_set_mode") return sessionPayload;
            if (command === "ai_set_config_option") return sessionPayload;
            if (command === "ai_send_message") {
                return {
                    ...sessionPayload,
                    status: "streaming" as const,
                    session_id:
                        typeof args === "object" &&
                        args !== null &&
                        "sessionId" in args &&
                        typeof args.sessionId === "string"
                            ? args.sessionId
                            : sessionPayload.session_id,
                };
            }
            if (command === "ai_cancel_turn") {
                return await cancelTurn.promise;
            }
            if (command === "ai_load_session_histories") return [];
            return sessionPayload;
        });

        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    status: "streaming",
                },
            },
        }));

        const stopPromise = useChatStore
            .getState()
            .stopStreaming(activeSessionId);
        await Promise.resolve();

        useChatStore
            .getState()
            .setComposerParts(createTextParts("First send should stick"));
        await useChatStore.getState().sendMessage(activeSessionId);

        expect(
            useChatStore.getState().interruptedTurnStateBySessionId[
                activeSessionId
            ]?.pendingManualSend?.item.content,
        ).toBe("First send should stick");
        expect(
            useChatStore.getState().composerPartsBySessionId[activeSessionId],
        ).toMatchObject([{ type: "text", text: "" }]);
        expect(
            invokeMock.mock.calls.filter(
                ([command]) => command === "ai_send_message",
            ),
        ).toHaveLength(0);

        cancelTurn.resolve({
            ...sessionPayload,
            session_id: activeSessionId,
            status: "idle",
        });

        await stopPromise;
        await Promise.resolve();

        expect(
            invokeMock.mock.calls.filter(
                ([command, payload]) =>
                    command === "ai_send_message" &&
                    typeof payload === "object" &&
                    payload !== null &&
                    "content" in payload &&
                    payload.content === "First send should stick",
            ),
        ).toHaveLength(1);
    });

    it("restores an interrupted composer when draft promotion fails", async () => {
        const cancelTurn = createDeferred<typeof sessionPayload>();
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_cancel_turn") {
                return await cancelTurn.promise;
            }
            if (command === "ai_promote_draft_attachment") {
                throw new Error("disk full");
            }
            return defaultInvokeImplementation(command, args);
        });
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    status: "streaming",
                },
            },
        }));
        const draftAttachmentId =
            "da_0123456789abcdef0123456789abcdef" as DraftAttachmentId;
        const stopPromise = useChatStore
            .getState()
            .stopStreaming(activeSessionId);
        await Promise.resolve();
        useChatStore.getState().setComposerParts([
            { id: "text-1", type: "text", text: "Inspect " },
            {
                id: "screenshot-1",
                type: "screenshot",
                draftAttachmentId,
                fileName: "pasted-image.png",
                mimeType: "image/png",
                label: "Screenshot 10:32",
                createdAt: 123,
            },
        ]);
        await useChatStore.getState().sendMessage(activeSessionId);
        expect(
            useChatStore.getState().composerPartsBySessionId[activeSessionId],
        ).toMatchObject([{ type: "text", text: "" }]);

        cancelTurn.resolve({
            ...sessionPayload,
            session_id: activeSessionId,
            status: "idle",
        });
        await stopPromise;
        await vi.waitFor(() => {
            expect(
                useChatStore.getState().composerPartsBySessionId[
                    activeSessionId
                ],
            ).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({ draftAttachmentId }),
                ]),
            );
        });
        expect(
            useChatStore
                .getState()
                .sessionsById[activeSessionId]?.messages.some(
                    (message) => message.role === "user",
                ),
        ).toBe(false);
    });

    it("drops buffered assistant deltas from a stopped turn before the next turn starts", async () => {
        vi.useFakeTimers();
        try {
            invokeMock.mockImplementation(async (command) => {
                if (command === "ai_list_runtimes") return runtimePayload;
                if (command === "ai_create_session") return sessionPayload;
                if (command === "ai_list_sessions") return [];
                if (command === "ai_get_setup_status") return readySetupStatus;
                if (command === "ai_update_setup") return readySetupStatus;
                if (command === "ai_start_auth") return readySetupStatus;
                if (command === "ai_load_session") return sessionPayload;
                if (command === "ai_set_model") return sessionPayload;
                if (command === "ai_set_mode") return sessionPayload;
                if (command === "ai_set_config_option") return sessionPayload;
                if (command === "ai_cancel_turn") {
                    return {
                        ...sessionPayload,
                        status: "idle",
                    };
                }
                if (command === "ai_load_session_histories") return [];
                return sessionPayload;
            });

            await useChatStore.getState().initialize();

            const activeSessionId = getActiveSessionId();
            useChatStore.setState((state) => ({
                sessionsById: {
                    ...state.sessionsById,
                    [activeSessionId]: {
                        ...state.sessionsById[activeSessionId]!,
                        status: "streaming",
                    },
                },
            }));

            useChatStore.getState().applyMessageDelta({
                session_id: activeSessionId,
                message_id: "assistant-stale",
                delta: "Old cancelled response",
            });

            await useChatStore.getState().stopStreaming(activeSessionId);

            useChatStore.getState().applyThinkingStarted({
                session_id: activeSessionId,
                message_id: "thinking-next",
            });

            expect(
                useChatStore
                    .getState()
                    .sessionsById[
                        activeSessionId
                    ]?.messages.some((message) => message.role === "assistant" && message.content.includes("Old cancelled response")),
            ).toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });

    it("ignores late assistant activity after stop until a fresh turn starts", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    status: "streaming",
                },
            },
        }));

        await useChatStore.getState().stopStreaming(activeSessionId);

        useChatStore.getState().applyMessageDelta({
            session_id: activeSessionId,
            message_id: "assistant-late",
            delta: "Too late",
        });
        flushDeltasSync();

        expect(
            useChatStore.getState().sessionsById[activeSessionId]?.status,
        ).toBe("idle");
        expect(
            useChatStore
                .getState()
                .sessionsById[
                    activeSessionId
                ]?.messages.some((message) => message.content.includes("Too late")),
        ).toBe(false);
    });

    it("retries a failed queued message without duplicating the user turn", async () => {
        let sendAttempts = 0;
        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_list_runtimes") return runtimePayload;
            if (command === "ai_create_session") return sessionPayload;
            if (command === "ai_list_sessions") return [];
            if (command === "ai_get_setup_status") return readySetupStatus;
            if (command === "ai_update_setup") return readySetupStatus;
            if (command === "ai_start_auth") return readySetupStatus;
            if (command === "ai_load_session") return sessionPayload;
            if (command === "ai_set_model") return sessionPayload;
            if (command === "ai_set_mode") return sessionPayload;
            if (command === "ai_set_config_option") return sessionPayload;
            if (command === "ai_send_message") {
                sendAttempts += 1;
                if (sendAttempts === 1) {
                    throw new Error("Temporary send failure.");
                }
                return {
                    ...sessionPayload,
                    status: "streaming",
                };
            }
            if (command === "ai_cancel_turn") {
                return {
                    ...sessionPayload,
                    status: "idle",
                };
            }
            if (command === "ai_respond_user_input") {
                return {
                    ...sessionPayload,
                    status: "streaming",
                };
            }
            if (command === "ai_load_session_histories") return [];
            return sessionPayload;
        });

        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        useChatStore.setState({
            sessionsById: {
                ...useChatStore.getState().sessionsById,
                [activeSessionId]: {
                    ...useChatStore.getState().sessionsById[activeSessionId]!,
                    status: "streaming",
                },
            },
        });
        useChatStore.getState().setComposerParts([
            {
                id: "text-1",
                type: "text",
                text: "Retry me once",
            },
        ]);

        await useChatStore.getState().sendMessage();
        useChatStore.getState().applyMessageCompleted({
            session_id: activeSessionId,
            message_id: "assistant-1",
        });
        await new Promise((resolve) => setTimeout(resolve, 0));

        const failedItem =
            useChatStore.getState().queuedMessagesBySessionId[
                activeSessionId
            ]?.[0];
        expect(failedItem?.status).toBe("failed");

        await useChatStore
            .getState()
            .retryQueuedMessage(activeSessionId, failedItem!.id);
        await new Promise((resolve) => setTimeout(resolve, 0));

        const session = useChatStore.getState().sessionsById[activeSessionId]!;
        expect(
            session.messages.filter(
                (message) =>
                    message.role === "user" &&
                    message.content === "Retry me once",
            ),
        ).toHaveLength(1);
        expect(
            useChatStore.getState().queuedMessagesBySessionId[activeSessionId],
        ).toBeUndefined();
        expect(
            useChatStore.getState().activeQueuedMessageBySessionId[
                activeSessionId
            ]?.item,
        ).toMatchObject({
            content: "Retry me once",
            status: "sending",
        });
        expect(sendAttempts).toBe(2);
    });

    it("retries a failed idle ACP send without reinjecting the unsent prompt", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        let sendAttempts = 0;
        let persistedMessages: Array<{ content: string }> = [];
        const sentPrompts: string[] = [];
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_save_session_history") {
                const history = (args as { history?: { messages?: unknown } })
                    .history;
                persistedMessages = Array.isArray(history?.messages)
                    ? history.messages.map((message) => ({
                          content:
                              typeof message === "object" &&
                              message !== null &&
                              "content" in message &&
                              typeof message.content === "string"
                                  ? message.content
                                  : "",
                      }))
                    : [];
                return;
            }
            if (command === "ai_load_session_history_page") {
                const requestedSessionId = (args as { sessionId?: string })
                    .sessionId;
                return {
                    session_id: requestedSessionId ?? "codex-session-1",
                    total_messages: persistedMessages.length,
                    start_index: 0,
                    end_index: persistedMessages.length,
                    messages: persistedMessages.map((message, index) => ({
                        id: `persisted-${index}`,
                        role: "assistant",
                        kind: "error",
                        content: message.content,
                        timestamp: index,
                    })),
                };
            }
            if (command === "ai_send_message") {
                sendAttempts += 1;
                sentPrompts.push(
                    (args as { content?: string }).content ?? "",
                );
                if (sendAttempts === 1) {
                    throw new Error(
                        "The AI runtime disconnected while sending. Reconnect the chat and retry the message.",
                    );
                }
                return { ...sessionPayload, status: "streaming" };
            }
            return defaultInvokeImplementation(command, args);
        });

        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        useChatStore.getState().setComposerParts([
            { id: "text-idle-retry", type: "text", text: "Continue this chat" },
        ]);

        await useChatStore.getState().sendMessage(activeSessionId);

        expect(useChatStore.getState().sessionsById[activeSessionId]).toMatchObject({
            runtimeState: "detached",
            status: "error",
            resumeContextPending: false,
        });
        expect(
            serializeComposerParts(
                useChatStore.getState().composerPartsBySessionId[activeSessionId] ?? [],
            ),
        ).toContain("Continue this chat");
        expect(
            useChatStore
                .getState()
                .sessionsById[activeSessionId]?.messages.some(
                    (message) =>
                        message.role === "user" &&
                        message.content === "Continue this chat",
                ),
        ).toBe(false);

        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(
            persistedMessages.some(
                (message) => message.content === "Continue this chat",
            ),
        ).toBe(false);

        await useChatStore.getState().sendMessage(activeSessionId);

        expect(sendAttempts).toBe(2);
        expect(
            sentPrompts[1]?.match(/Continue this chat/g),
        ).toHaveLength(1);
    });

    it("interrupts the current turn and sends the queued message immediately when sending it now", async () => {
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_list_runtimes") return runtimePayload;
            if (command === "ai_create_session") return sessionPayload;
            if (command === "ai_list_sessions") return [];
            if (command === "ai_get_setup_status") return readySetupStatus;
            if (command === "ai_update_setup") return readySetupStatus;
            if (command === "ai_start_auth") return readySetupStatus;
            if (command === "ai_load_session") return sessionPayload;
            if (command === "ai_set_model") return sessionPayload;
            if (command === "ai_set_mode") return sessionPayload;
            if (command === "ai_set_config_option") return sessionPayload;
            if (command === "ai_cancel_turn") {
                return {
                    ...sessionPayload,
                    status: "idle",
                    session_id:
                        typeof args === "object" &&
                        args !== null &&
                        "sessionId" in args &&
                        typeof args.sessionId === "string"
                            ? args.sessionId
                            : sessionPayload.session_id,
                };
            }
            if (command === "ai_send_message") {
                return {
                    ...sessionPayload,
                    status: "streaming",
                    session_id:
                        typeof args === "object" &&
                        args !== null &&
                        "sessionId" in args &&
                        typeof args.sessionId === "string"
                            ? args.sessionId
                            : sessionPayload.session_id,
                };
            }
            if (command === "ai_load_session_histories") return [];
            return sessionPayload;
        });

        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        useChatStore.setState({
            sessionsById: {
                ...useChatStore.getState().sessionsById,
                [activeSessionId]: {
                    ...useChatStore.getState().sessionsById[activeSessionId]!,
                    status: "streaming",
                },
            },
        });

        useChatStore
            .getState()
            .enqueueMessage(
                activeSessionId,
                createQueuedMessage("queued-1", "First"),
            );
        useChatStore
            .getState()
            .enqueueMessage(
                activeSessionId,
                createQueuedMessage("queued-2", "Second"),
            );
        await useChatStore
            .getState()
            .sendQueuedMessageNow(activeSessionId, "queued-2");

        expect(
            invokeMock.mock.calls.filter(
                ([command]) => command === "ai_cancel_turn",
            ),
        ).toHaveLength(1);
        expect(
            invokeMock.mock.calls.filter(
                ([command, payload]) =>
                    command === "ai_send_message" &&
                    typeof payload === "object" &&
                    payload !== null &&
                    "content" in payload &&
                    payload.content === "Second",
            ),
        ).toHaveLength(1);
        expect(
            useChatStore
                .getState()
                .queuedMessagesBySessionId[
                    activeSessionId
                ]?.map((item) => item.id),
        ).toEqual(["queued-1"]);
        expect(
            useChatStore.getState().pausedQueueBySessionId[activeSessionId],
        ).toBeUndefined();
        expect(
            useChatStore.getState().activeQueuedMessageBySessionId[
                activeSessionId
            ],
        ).toBeUndefined();
    });

    it("requeues the interrupted queued turn and still sends the selected queued message immediately", async () => {
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_list_runtimes") return runtimePayload;
            if (command === "ai_create_session") return sessionPayload;
            if (command === "ai_list_sessions") return [];
            if (command === "ai_get_setup_status") return readySetupStatus;
            if (command === "ai_update_setup") return readySetupStatus;
            if (command === "ai_start_auth") return readySetupStatus;
            if (command === "ai_load_session") return sessionPayload;
            if (command === "ai_set_model") return sessionPayload;
            if (command === "ai_set_mode") return sessionPayload;
            if (command === "ai_set_config_option") return sessionPayload;
            if (command === "ai_cancel_turn") {
                return {
                    ...sessionPayload,
                    status: "idle",
                    session_id:
                        typeof args === "object" &&
                        args !== null &&
                        "sessionId" in args &&
                        typeof args.sessionId === "string"
                            ? args.sessionId
                            : sessionPayload.session_id,
                };
            }
            if (command === "ai_send_message") {
                return {
                    ...sessionPayload,
                    status: "streaming",
                    session_id:
                        typeof args === "object" &&
                        args !== null &&
                        "sessionId" in args &&
                        typeof args.sessionId === "string"
                            ? args.sessionId
                            : sessionPayload.session_id,
                };
            }
            if (command === "ai_load_session_histories") return [];
            return sessionPayload;
        });

        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    status: "streaming",
                },
            },
            activeQueuedMessageBySessionId: {
                ...state.activeQueuedMessageBySessionId,
                [activeSessionId]: {
                    item: createQueuedMessage("queued-1", "First", {
                        status: "sending",
                    }),
                    originalIndex: 0,
                    previousItemId: null,
                    nextItemId: "queued-2",
                },
            },
            queuedMessagesBySessionId: {
                ...state.queuedMessagesBySessionId,
                [activeSessionId]: [
                    createQueuedMessage("queued-2", "Second"),
                    createQueuedMessage("queued-3", "Third"),
                ],
            },
        }));

        await useChatStore
            .getState()
            .sendQueuedMessageNow(activeSessionId, "queued-3");

        expect(
            invokeMock.mock.calls.filter(
                ([command]) => command === "ai_cancel_turn",
            ),
        ).toHaveLength(1);
        expect(
            invokeMock.mock.calls.filter(
                ([command, payload]) =>
                    command === "ai_send_message" &&
                    typeof payload === "object" &&
                    payload !== null &&
                    "content" in payload &&
                    payload.content === "Third",
            ),
        ).toHaveLength(1);
        expect(
            useChatStore
                .getState()
                .queuedMessagesBySessionId[
                    activeSessionId
                ]?.map((item) => item.id),
        ).toEqual(["queued-1", "queued-2"]);
        expect(
            useChatStore.getState().activeQueuedMessageBySessionId[
                activeSessionId
            ],
        ).toBeUndefined();
    });

    it("dispatches the prioritized queued message immediately when sending it now from idle", async () => {
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_list_runtimes") return runtimePayload;
            if (command === "ai_create_session") return sessionPayload;
            if (command === "ai_list_sessions") return [];
            if (command === "ai_get_setup_status") return readySetupStatus;
            if (command === "ai_update_setup") return readySetupStatus;
            if (command === "ai_start_auth") return readySetupStatus;
            if (command === "ai_load_session") return sessionPayload;
            if (command === "ai_set_model") return sessionPayload;
            if (command === "ai_set_mode") return sessionPayload;
            if (command === "ai_set_config_option") return sessionPayload;
            if (command === "ai_send_message") {
                return {
                    ...sessionPayload,
                    status: "streaming",
                    session_id:
                        typeof args === "object" &&
                        args !== null &&
                        "sessionId" in args &&
                        typeof args.sessionId === "string"
                            ? args.sessionId
                            : sessionPayload.session_id,
                };
            }
            if (command === "ai_load_session_histories") return [];
            return sessionPayload;
        });

        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        useChatStore.setState((state) => ({
            queuedMessagesBySessionId: {
                ...state.queuedMessagesBySessionId,
                [activeSessionId]: [
                    createQueuedMessage("queued-1", "First"),
                    createQueuedMessage("queued-2", "Second"),
                ],
            },
        }));

        await useChatStore
            .getState()
            .sendQueuedMessageNow(activeSessionId, "queued-2");

        expect(
            invokeMock.mock.calls.filter(
                ([command, payload]) =>
                    command === "ai_send_message" &&
                    typeof payload === "object" &&
                    payload !== null &&
                    "content" in payload &&
                    payload.content === "Second",
            ),
        ).toHaveLength(1);
        expect(
            useChatStore
                .getState()
                .queuedMessagesBySessionId[
                    activeSessionId
                ]?.map((item) => item.id),
        ).toEqual(["queued-1"]);
        expect(
            useChatStore.getState().activeQueuedMessageBySessionId[
                activeSessionId
            ],
        ).toBeUndefined();

        useChatStore.getState().applyMessageCompleted({
            session_id: activeSessionId,
            message_id: "assistant-priority",
        });
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(
            invokeMock.mock.calls.filter(
                ([command, payload]) =>
                    command === "ai_send_message" &&
                    typeof payload === "object" &&
                    payload !== null &&
                    "content" in payload &&
                    payload.content === "First",
            ),
        ).toHaveLength(1);
        expect(
            useChatStore.getState().activeQueuedMessageBySessionId[
                activeSessionId
            ]?.item,
        ).toMatchObject({
            id: "queued-1",
            status: "sending",
        });
        expect(
            useChatStore.getState().queuedMessagesBySessionId[activeSessionId],
        ).toBeUndefined();
    });

    it("removes a queued message from the visible list once it has been sent", async () => {
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_list_runtimes") return runtimePayload;
            if (command === "ai_create_session") return sessionPayload;
            if (command === "ai_list_sessions") return [];
            if (command === "ai_get_setup_status") return readySetupStatus;
            if (command === "ai_update_setup") return readySetupStatus;
            if (command === "ai_start_auth") return readySetupStatus;
            if (command === "ai_load_session") return sessionPayload;
            if (command === "ai_set_model") return sessionPayload;
            if (command === "ai_set_mode") return sessionPayload;
            if (command === "ai_set_config_option") return sessionPayload;
            if (command === "ai_send_message") {
                return {
                    ...sessionPayload,
                    status: "streaming",
                    session_id:
                        typeof args === "object" &&
                        args !== null &&
                        "sessionId" in args &&
                        typeof args.sessionId === "string"
                            ? args.sessionId
                            : sessionPayload.session_id,
                };
            }
            if (command === "ai_load_session_histories") return [];
            return sessionPayload;
        });

        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        useChatStore.setState((state) => ({
            queuedMessagesBySessionId: {
                ...state.queuedMessagesBySessionId,
                [activeSessionId]: [
                    createQueuedMessage("queued-1", "Only queued"),
                ],
            },
        }));

        await useChatStore.getState().tryDrainQueue(activeSessionId);

        expect(
            useChatStore.getState().queuedMessagesBySessionId[activeSessionId],
        ).toBeUndefined();
        expect(
            useChatStore.getState().activeQueuedMessageBySessionId[
                activeSessionId
            ]?.item,
        ).toMatchObject({
            id: "queued-1",
            status: "sending",
        });

        useChatStore.getState().applyMessageCompleted({
            session_id: activeSessionId,
            message_id: "assistant-final",
        });
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(
            useChatStore.getState().queuedMessagesBySessionId[activeSessionId],
        ).toBeUndefined();
        expect(
            useChatStore.getState().activeQueuedMessageBySessionId[
                activeSessionId
            ],
        ).toBeUndefined();
    });

    it("heals stale sending queue entries when the session is already idle", async () => {
        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_list_runtimes") return runtimePayload;
            if (command === "ai_create_session") return sessionPayload;
            if (command === "ai_list_sessions") return [];
            if (command === "ai_get_setup_status") return readySetupStatus;
            if (command === "ai_update_setup") return readySetupStatus;
            if (command === "ai_start_auth") return readySetupStatus;
            if (command === "ai_load_session") return sessionPayload;
            if (command === "ai_set_model") return sessionPayload;
            if (command === "ai_set_mode") return sessionPayload;
            if (command === "ai_set_config_option") return sessionPayload;
            if (command === "ai_send_message") {
                return {
                    ...sessionPayload,
                    status: "streaming",
                };
            }
            if (command === "ai_load_session_histories") return [];
            return sessionPayload;
        });

        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    status: "idle",
                },
            },
            queuedMessagesBySessionId: {
                ...state.queuedMessagesBySessionId,
                [activeSessionId]: [
                    createQueuedMessage("queued-stale", "Already sent", {
                        status: "sending",
                    }),
                    createQueuedMessage("queued-next", "Send this now"),
                ],
            },
            activeQueuedMessageBySessionId: {
                ...state.activeQueuedMessageBySessionId,
                [activeSessionId]: {
                    item: createQueuedMessage("queued-stale", "Already sent", {
                        status: "sending",
                    }),
                    originalIndex: 0,
                    previousItemId: null,
                    nextItemId: "queued-next",
                },
            },
        }));

        await useChatStore
            .getState()
            .sendQueuedMessageNow(activeSessionId, "queued-next");

        expect(
            useChatStore
                .getState()
                .queuedMessagesBySessionId[
                    activeSessionId
                ]?.map((item) => `${item.id}:${item.status}`),
        ).toBeUndefined();
        expect(
            useChatStore.getState().activeQueuedMessageBySessionId[
                activeSessionId
            ],
        ).toBeUndefined();
        expect(
            invokeMock.mock.calls.filter(
                ([command, payload]) =>
                    command === "ai_send_message" &&
                    typeof payload === "object" &&
                    payload !== null &&
                    "content" in payload &&
                    payload.content === "Send this now",
            ),
        ).toHaveLength(1);
    });

    it("moves a queued message into the composer and restores the previous draft on cancel", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        const currentDraft = createTextParts("Current draft");
        const currentAttachment: AIChatAttachment = {
            id: "current-file",
            type: "file",
            noteId: null,
            label: "Current.txt",
            path: null,
            filePath: "/tmp/current.txt",
            mimeType: "text/plain",
            status: "ready",
        };
        const queuedAttachment: AIChatAttachment = {
            id: "queued-file",
            type: "file",
            noteId: null,
            label: "Queued.txt",
            path: null,
            filePath: "/tmp/queued.txt",
            mimeType: "text/plain",
            status: "ready",
        };

        useChatStore.setState((state) => ({
            composerPartsBySessionId: {
                ...state.composerPartsBySessionId,
                [activeSessionId]: currentDraft,
            },
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    attachments: [currentAttachment],
                },
            },
        }));
        useChatStore.getState().enqueueMessage(
            activeSessionId,
            createQueuedMessage("queued-1", "Queued draft", {
                attachments: [queuedAttachment],
            }),
        );

        useChatStore.getState().editQueuedMessage(activeSessionId, "queued-1");

        expect(
            useChatStore.getState().queuedMessagesBySessionId[activeSessionId],
        ).toBeUndefined();
        expect(
            serializeComposerParts(
                useChatStore.getState().composerPartsBySessionId[
                    activeSessionId
                ] ?? [],
            ),
        ).toBe("Queued draft");
        expect(
            useChatStore.getState().sessionsById[activeSessionId]?.attachments,
        ).toEqual([queuedAttachment]);

        useChatStore.getState().cancelQueuedMessageEdit(activeSessionId);

        expect(
            useChatStore
                .getState()
                .queuedMessagesBySessionId[
                    activeSessionId
                ]?.map((item) => item.id),
        ).toEqual(["queued-1"]);
        expect(
            serializeComposerParts(
                useChatStore.getState().composerPartsBySessionId[
                    activeSessionId
                ] ?? [],
            ),
        ).toBe("Current draft");
        expect(
            useChatStore.getState().sessionsById[activeSessionId]?.attachments,
        ).toEqual([currentAttachment]);
    });

    it("clears queue editing and deferred state even when no visible queue entry remains", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        const editingItem = createQueuedMessage("queued-edit", "Editing");

        useChatStore.setState((state) => ({
            queuedMessageEditBySessionId: {
                ...state.queuedMessageEditBySessionId,
                [activeSessionId]: {
                    item: editingItem,
                    originalIndex: 0,
                    previousItemId: null,
                    nextItemId: null,
                    previousComposerParts: createTextParts("Draft"),
                    previousAttachments: [],
                },
            },
            activeQueuedMessageBySessionId: {
                ...state.activeQueuedMessageBySessionId,
                [activeSessionId]: {
                    item: editingItem,
                    originalIndex: 0,
                    previousItemId: null,
                    nextItemId: null,
                },
            },
            pausedQueueBySessionId: {
                ...state.pausedQueueBySessionId,
                [activeSessionId]: {
                    reinstateAfterNextManualSend: [
                        {
                            item: editingItem,
                            originalIndex: 0,
                            previousItemId: null,
                            nextItemId: null,
                        },
                    ],
                },
            },
        }));

        useChatStore.getState().clearSessionQueue(activeSessionId);

        expect(
            useChatStore.getState().queuedMessageEditBySessionId[
                activeSessionId
            ],
        ).toBeUndefined();
        expect(
            useChatStore.getState().activeQueuedMessageBySessionId[
                activeSessionId
            ],
        ).toBeUndefined();
        expect(
            useChatStore.getState().pausedQueueBySessionId[activeSessionId],
        ).toBeUndefined();
    });

    it("keeps an edited message ahead of later items when canceling after the queue changes", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore
            .getState()
            .enqueueMessage(
                activeSessionId,
                createQueuedMessage("queued-1", "First"),
            );
        useChatStore
            .getState()
            .enqueueMessage(
                activeSessionId,
                createQueuedMessage("queued-2", "Second"),
            );
        useChatStore
            .getState()
            .enqueueMessage(
                activeSessionId,
                createQueuedMessage("queued-3", "Third"),
            );

        useChatStore.getState().editQueuedMessage(activeSessionId, "queued-2");
        useChatStore
            .getState()
            .removeQueuedMessage(activeSessionId, "queued-1");
        useChatStore.getState().cancelQueuedMessageEdit(activeSessionId);

        expect(
            useChatStore
                .getState()
                .queuedMessagesBySessionId[
                    activeSessionId
                ]?.map((item) => item.id),
        ).toEqual(["queued-2", "queued-3"]);
    });

    it("requeues an edited message ahead of later items when saving from the composer while the session is busy", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        const previousDraft = createTextParts("Side draft");
        const previousAttachment: AIChatAttachment = {
            id: "side-file",
            type: "file",
            noteId: null,
            label: "Side.txt",
            path: null,
            filePath: "/tmp/side.txt",
            mimeType: "text/plain",
            status: "ready",
        };

        useChatStore.setState((state) => ({
            composerPartsBySessionId: {
                ...state.composerPartsBySessionId,
                [activeSessionId]: previousDraft,
            },
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    status: "waiting_permission",
                    attachments: [previousAttachment],
                },
            },
        }));

        useChatStore
            .getState()
            .enqueueMessage(
                activeSessionId,
                createQueuedMessage("queued-1", "First"),
            );
        useChatStore
            .getState()
            .enqueueMessage(
                activeSessionId,
                createQueuedMessage("queued-2", "Second"),
            );
        useChatStore
            .getState()
            .enqueueMessage(
                activeSessionId,
                createQueuedMessage("queued-3", "Third"),
            );

        useChatStore.getState().editQueuedMessage(activeSessionId, "queued-2");
        useChatStore
            .getState()
            .removeQueuedMessage(activeSessionId, "queued-1");
        useChatStore
            .getState()
            .setComposerParts(createTextParts("Second updated"));

        await useChatStore.getState().sendMessage();

        expect(
            useChatStore
                .getState()
                .queuedMessagesBySessionId[
                    activeSessionId
                ]?.map((item) => item.id),
        ).toEqual(["queued-2", "queued-3"]);
        expect(
            useChatStore.getState().queuedMessagesBySessionId[
                activeSessionId
            ]?.[0]?.content,
        ).toBe("Second updated");
        expect(
            serializeComposerParts(
                useChatStore.getState().composerPartsBySessionId[
                    activeSessionId
                ] ?? [],
            ),
        ).toBe("Side draft");
        expect(
            useChatStore.getState().sessionsById[activeSessionId]?.attachments,
        ).toEqual([previousAttachment]);
        expect(
            useChatStore.getState().queuedMessageEditBySessionId[
                activeSessionId
            ],
        ).toBeUndefined();
    });

    it("requeues an edited message only once when stale queue state already contains the same item", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        const previousDraft = createTextParts("Side draft");
        const previousAttachment: AIChatAttachment = {
            id: "side-file",
            type: "file",
            noteId: null,
            label: "Side.txt",
            path: null,
            filePath: "/tmp/side.txt",
            mimeType: "text/plain",
            status: "ready",
        };
        const staleEditedItem = createQueuedMessage("queued-2", "Second stale");

        useChatStore.setState((state) => ({
            composerPartsBySessionId: {
                ...state.composerPartsBySessionId,
                [activeSessionId]: createTextParts("Second updated"),
            },
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    status: "waiting_permission",
                    attachments: staleEditedItem.attachments.map(
                        (attachment) => ({
                            ...attachment,
                        }),
                    ),
                },
            },
            queuedMessagesBySessionId: {
                ...state.queuedMessagesBySessionId,
                [activeSessionId]: [
                    createQueuedMessage("queued-1", "First"),
                    staleEditedItem,
                    createQueuedMessage("queued-3", "Third"),
                ],
            },
            queuedMessageEditBySessionId: {
                ...state.queuedMessageEditBySessionId,
                [activeSessionId]: {
                    item: staleEditedItem,
                    originalIndex: 1,
                    previousItemId: "queued-1",
                    nextItemId: "queued-3",
                    previousComposerParts: previousDraft,
                    previousAttachments: [previousAttachment],
                },
            },
        }));

        await useChatStore.getState().sendMessage();

        expect(
            useChatStore
                .getState()
                .queuedMessagesBySessionId[
                    activeSessionId
                ]?.map((item) => item.id),
        ).toEqual(["queued-1", "queued-2", "queued-3"]);
        expect(
            useChatStore
                .getState()
                .queuedMessagesBySessionId[
                    activeSessionId
                ]?.filter((item) => item.id === "queued-2"),
        ).toHaveLength(1);
        expect(
            useChatStore.getState().queuedMessagesBySessionId[
                activeSessionId
            ]?.[1]?.content,
        ).toBe("Second updated");
    });

    it("sends an edited queued message immediately without keeping it in the queue when the session is idle", async () => {
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_send_message") {
                expect(
                    typeof args === "object" &&
                        args !== null &&
                        "content" in args &&
                        args.content,
                ).toBe("Second updated");
                return {
                    ...sessionPayload,
                    status: "streaming" as const,
                };
            }

            return defaultInvokeImplementation(command, args);
        });

        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        const previousDraft = createTextParts("Side draft");
        const previousAttachment: AIChatAttachment = {
            id: "side-file",
            type: "file",
            noteId: null,
            label: "Side.txt",
            path: null,
            filePath: "/tmp/side.txt",
            mimeType: "text/plain",
            status: "ready",
        };

        useChatStore.setState((state) => ({
            composerPartsBySessionId: {
                ...state.composerPartsBySessionId,
                [activeSessionId]: previousDraft,
            },
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    attachments: [previousAttachment],
                },
            },
        }));

        useChatStore
            .getState()
            .enqueueMessage(
                activeSessionId,
                createQueuedMessage("queued-1", "First"),
            );
        useChatStore
            .getState()
            .enqueueMessage(
                activeSessionId,
                createQueuedMessage("queued-2", "Second"),
            );
        useChatStore
            .getState()
            .enqueueMessage(
                activeSessionId,
                createQueuedMessage("queued-3", "Third"),
            );

        useChatStore.getState().editQueuedMessage(activeSessionId, "queued-2");
        useChatStore
            .getState()
            .removeQueuedMessage(activeSessionId, "queued-1");
        useChatStore
            .getState()
            .setComposerParts(createTextParts("Second updated"));

        await useChatStore.getState().sendMessage();

        expect(
            useChatStore
                .getState()
                .queuedMessagesBySessionId[
                    activeSessionId
                ]?.map((item) => item.id),
        ).toEqual(["queued-3"]);
        expect(
            useChatStore.getState().queuedMessagesBySessionId[
                activeSessionId
            ]?.[0]?.content,
        ).toBe("Third");
        expect(
            serializeComposerParts(
                useChatStore.getState().composerPartsBySessionId[
                    activeSessionId
                ] ?? [],
            ),
        ).toBe("Side draft");
        expect(
            useChatStore.getState().sessionsById[activeSessionId]?.attachments,
        ).toEqual([previousAttachment]);
        expect(
            useChatStore.getState().queuedMessageEditBySessionId[
                activeSessionId
            ],
        ).toBeUndefined();
        expect(
            useChatStore
                .getState()
                .sessionsById[
                    activeSessionId
                ]?.messages.some((message) => message.role === "user" && message.content === "Second updated"),
        ).toBe(true);
    });

    it("does not duplicate image attachments when saving an edited queued screenshot message", async () => {
        let sentAttachments: AIChatAttachment[] = [];
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_send_message") {
                sentAttachments =
                    typeof args === "object" &&
                    args !== null &&
                    "attachments" in args &&
                    Array.isArray(args.attachments)
                        ? (args.attachments as AIChatAttachment[])
                        : [];
                return {
                    ...sessionPayload,
                    status: "streaming" as const,
                };
            }

            return defaultInvokeImplementation(command, args);
        });

        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        const screenshotPart: AIComposerPart = {
            id: "screenshot-1",
            type: "screenshot",
            filePath: "/vault/assets/chat/screenshot.png",
            mimeType: "image/png",
            label: "Screenshot 10:32",
            createdAt: 123,
        };
        const queuedAttachment: AIChatAttachment = {
            id: "queued-image",
            type: "file",
            noteId: null,
            label: "Screenshot 10:32",
            path: null,
            filePath: "/vault/assets/chat/screenshot.png",
            mimeType: "image/png",
            status: "ready",
        };

        useChatStore
            .getState()
            .enqueueMessage(
                activeSessionId,
                createQueuedMessage("queued-image", "Inspect this", {
                    content: "Inspect this [Screenshot 10:32]",
                    prompt: "Inspect this",
                    composerParts: [
                        { id: "text-1", type: "text", text: "Inspect this " },
                        screenshotPart,
                    ],
                    attachments: [queuedAttachment],
                }),
            );

        useChatStore
            .getState()
            .editQueuedMessage(activeSessionId, "queued-image");
        useChatStore.getState().setComposerParts([
            { id: "text-2", type: "text", text: "Inspect this again " },
            screenshotPart,
        ]);

        await useChatStore.getState().sendMessage();

        expect(
            sentAttachments.filter(
                (attachment) =>
                    attachment.filePath ===
                        "/vault/assets/chat/screenshot.png" &&
                    attachment.mimeType === "image/png",
            ),
        ).toHaveLength(1);
    });

    it("drops stale queued copies of an edited message when sending it immediately", async () => {
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_send_message") {
                expect(
                    typeof args === "object" &&
                        args !== null &&
                        "content" in args &&
                        args.content,
                ).toBe("Second updated");
                return {
                    ...sessionPayload,
                    status: "streaming" as const,
                };
            }

            return defaultInvokeImplementation(command, args);
        });

        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        const staleEditedItem = createQueuedMessage("queued-2", "Second stale");

        useChatStore.setState((state) => ({
            composerPartsBySessionId: {
                ...state.composerPartsBySessionId,
                [activeSessionId]: createTextParts("Second updated"),
            },
            queuedMessagesBySessionId: {
                ...state.queuedMessagesBySessionId,
                [activeSessionId]: [
                    createQueuedMessage("queued-1", "First"),
                    staleEditedItem,
                    createQueuedMessage("queued-3", "Third"),
                ],
            },
            queuedMessageEditBySessionId: {
                ...state.queuedMessageEditBySessionId,
                [activeSessionId]: {
                    item: staleEditedItem,
                    originalIndex: 1,
                    previousItemId: "queued-1",
                    nextItemId: "queued-3",
                    previousComposerParts: createTextParts("Side draft"),
                    previousAttachments: [],
                },
            },
        }));

        await useChatStore.getState().sendMessage();

        expect(
            useChatStore
                .getState()
                .queuedMessagesBySessionId[
                    activeSessionId
                ]?.map((item) => item.id),
        ).toEqual(["queued-1", "queued-3"]);
        expect(
            useChatStore
                .getState()
                .queuedMessagesBySessionId[
                    activeSessionId
                ]?.find((item) => item.id === "queued-2"),
        ).toBeUndefined();
        expect(
            useChatStore.getState().queuedMessageEditBySessionId[
                activeSessionId
            ],
        ).toBeUndefined();
    });

    it("does not force the session back to idle after a quiet tool event", async () => {
        vi.useFakeTimers();
        try {
            await useChatStore.getState().initialize();

            const activeSessionId = getActiveSessionId();
            const session =
                useChatStore.getState().sessionsById[activeSessionId]!;

            useChatStore.setState({
                sessionsById: {
                    ...useChatStore.getState().sessionsById,
                    [activeSessionId]: {
                        ...session,
                        status: "streaming",
                        messages: [
                            {
                                id: "user-1",
                                role: "user",
                                kind: "text",
                                content: "Open the file and fix it",
                                timestamp: Date.now() - 10,
                            },
                        ],
                    },
                },
            });

            useChatStore.getState().applyToolActivity({
                session_id: activeSessionId,
                tool_call_id: "tool-1",
                title: "Read file",
                kind: "read",
                status: "completed",
                summary: "README.md",
            });
            vi.runAllTimers();

            expect(
                useChatStore.getState().sessionsById[activeSessionId]?.status,
            ).toBe("streaming");
        } finally {
            vi.useRealTimers();
        }
    });

    it("flushes assistant deltas without waiting for a later lifecycle event", async () => {
        vi.useFakeTimers();
        try {
            await useChatStore.getState().initialize();

            const activeSessionId = getActiveSessionId();
            useChatStore.setState((state) => ({
                sessionsById: {
                    ...state.sessionsById,
                    [activeSessionId]: {
                        ...state.sessionsById[activeSessionId]!,
                        status: "idle",
                    },
                },
            }));

            useChatStore.getState().applyMessageDelta({
                session_id: activeSessionId,
                message_id: "assistant-live",
                delta: "Streaming now",
            });

            expect(
                useChatStore
                    .getState()
                    .sessionsById[
                        activeSessionId
                    ]?.messages.some((message) => message.id === "assistant-live" && message.content.includes("Streaming now")),
            ).toBe(false);

            vi.runAllTimers();

            expect(
                useChatStore.getState().sessionsById[activeSessionId]?.status,
            ).toBe("streaming");
            expect(
                useChatStore
                    .getState()
                    .sessionsById[
                        activeSessionId
                    ]?.messages.some((message) => message.id === "assistant-live" && message.content.includes("Streaming now")),
            ).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });

    it("restores streaming when late activity arrives on a live idle session", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    status: "idle",
                },
            },
        }));

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-restore-1",
            title: "Write file",
            kind: "edit",
            status: "in_progress",
            summary: "notes/today.md",
        });
        expect(
            useChatStore.getState().sessionsById[activeSessionId]?.status,
        ).toBe("streaming");

        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    status: "idle",
                },
            },
        }));

        useChatStore.getState().applyStatusEvent({
            session_id: activeSessionId,
            event_id: "status-restore-1",
            kind: "turn_started",
            status: "in_progress",
            title: "Turn started",
            detail: "Agent resumed work",
            emphasis: "normal",
        });
        expect(
            useChatStore.getState().sessionsById[activeSessionId]?.status,
        ).toBe("streaming");

        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    status: "idle",
                },
            },
        }));

        useChatStore.getState().applyPlanUpdate({
            session_id: activeSessionId,
            plan_id: "plan-restore-1",
            title: "Continue execution",
            detail: "Still running",
            entries: [
                {
                    content: "Finish the write",
                    priority: "medium",
                    status: "in_progress",
                },
            ],
        });
        expect(
            useChatStore.getState().sessionsById[activeSessionId]?.status,
        ).toBe("streaming");

        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    status: "idle",
                },
            },
        }));

        useChatStore.getState().applyMessageDelta({
            session_id: activeSessionId,
            message_id: "assistant-restore-1",
            delta: "Still working",
        });
        flushDeltasSync();
        expect(
            useChatStore.getState().sessionsById[activeSessionId]?.status,
        ).toBe("streaming");
    });

    it("upserts tool diffs into a single tool message and preserves its timestamp", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-1",
            title: "Edit watcher",
            kind: "edit",
            status: "in_progress",
            target: "/vault/src/watcher.rs",
            summary: "Updated watcher.rs",
            diffs: [
                {
                    path: "/vault/src/watcher.rs",
                    kind: "update",
                    old_text: "old line",
                    new_text: "new line",
                },
            ],
        });

        const firstMessage =
            useChatStore.getState().sessionsById[activeSessionId]?.messages[0];

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-1",
            title: "Edit watcher",
            kind: "edit",
            status: "completed",
            target: "/vault/src/watcher.rs",
            summary: "Updated watcher.rs",
            diffs: [
                {
                    path: "/vault/src/watcher.rs",
                    kind: "update",
                    old_text: "old line",
                    new_text: "new line",
                },
            ],
        });

        const session = useChatStore.getState().sessionsById[activeSessionId]!;
        const toolMessages = session.messages.filter(
            (message) => message.kind === "tool",
        );

        expect(toolMessages).toHaveLength(1);
        expect(toolMessages[0]).toMatchObject({
            id: "tool:tool-1",
            kind: "tool",
            content: "Updated watcher.rs",
            diffs: [
                {
                    path: "/vault/src/watcher.rs",
                    kind: "update",
                    old_text: "old line",
                    new_text: "new line",
                },
            ],
            meta: {
                tool: "edit",
                status: "completed",
                target: "/vault/src/watcher.rs",
            },
        });
        expect(toolMessages[0].workCycleId).toBeTruthy();
        expect(session.activeWorkCycleId).toBe(toolMessages[0].workCycleId);
        expect(toolMessages[0].timestamp).toBe(firstMessage?.timestamp);
    });

    it("consolidates edited files only for completed tool diffs", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-progress",
            title: "Edit watcher",
            kind: "edit",
            status: "in_progress",
            target: "/vault/src/watcher.rs",
            summary: "Updated watcher.rs",
            diffs: [
                {
                    path: "/vault/src/watcher.rs",
                    kind: "update",
                    old_text: "old line",
                    new_text: "new line",
                },
            ],
        });

        expect(getVisibleBuffer(activeSessionId)).toHaveLength(0);

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-complete",
            title: "Edit watcher",
            kind: "edit",
            status: "completed",
            target: "/vault/src/watcher.rs",
            summary: "Updated watcher.rs",
            diffs: [
                {
                    path: "/vault/src/watcher.rs",
                    kind: "update",
                    old_text: "old line",
                    new_text: "new line",
                },
            ],
        });

        expect(getVisibleBuffer(activeSessionId)).toMatchObject([
            {
                identityKey: "/vault/src/watcher.rs",
                originPath: "/vault/src/watcher.rs",
                path: "/vault/src/watcher.rs",
                status: { kind: "modified" },
                diffBase: "old line",
                currentText: "new line",
                isText: true,
            },
        ]);
    });

    it("stops tracking new tool diffs immediately when AI change review is disabled", async () => {
        await useChatStore.getState().initialize();
        const activeSessionId = getActiveSessionId();

        useSettingsStore.getState().setSetting("aiReviewEnabled", false);

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-review-disabled",
            title: "Edit watcher",
            kind: "edit",
            status: "completed",
            target: "/vault/src/watcher.rs",
            summary: "Updated watcher.rs",
            diffs: [
                {
                    path: "/vault/src/watcher.rs",
                    kind: "update",
                    old_text: "old line",
                    new_text: "new line",
                },
            ],
        });

        expect(getVisibleBuffer(activeSessionId)).toHaveLength(0);
        const session = useChatStore.getState().sessionsById[activeSessionId]!;
        expect(session.actionLog).toBeUndefined();
        expect(
            session.messages.find(
                (message) => message.id === "tool:tool-review-disabled",
            )?.diffs,
        ).toEqual([
            {
                path: "/vault/src/watcher.rs",
                kind: "update",
                old_text: "old line",
                new_text: "new line",
            },
        ]);

        useSettingsStore.getState().setSetting("aiReviewEnabled", true);
        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-review-reenabled",
            title: "Edit watcher again",
            kind: "edit",
            status: "completed",
            target: "/vault/src/watcher.rs",
            summary: "Updated watcher.rs again",
            diffs: [
                {
                    path: "/vault/src/watcher.rs",
                    kind: "update",
                    old_text: "new line",
                    new_text: "final line",
                },
            ],
        });

        expect(getVisibleBuffer(activeSessionId)).toMatchObject([
            {
                path: "/vault/src/watcher.rs",
                diffBase: "new line",
                currentText: "final line",
            },
        ]);
    });

    it("clears existing review tracking as soon as AI change review is disabled", async () => {
        await useChatStore.getState().initialize();
        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-before-review-disabled",
            title: "Edit watcher",
            kind: "edit",
            status: "completed",
            target: "/vault/src/watcher.rs",
            summary: "Updated watcher.rs",
            diffs: [
                {
                    path: "/vault/src/watcher.rs",
                    kind: "update",
                    old_text: "old line",
                    new_text: "new line",
                },
            ],
        });

        expect(getVisibleBuffer(activeSessionId)).toHaveLength(1);

        useSettingsStore.getState().setSetting("aiReviewEnabled", false);

        expect(getVisibleBuffer(activeSessionId)).toHaveLength(0);
        expect(
            useChatStore.getState().sessionsById[activeSessionId]?.actionLog,
        ).toBeUndefined();
    });

    it("does not track permission-request diffs when AI change review is disabled", async () => {
        await useChatStore.getState().initialize();
        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-before-disabled-permission",
            title: "Read watcher",
            kind: "read",
            status: "completed",
            summary: "watcher.rs",
        });
        useSettingsStore.getState().setSetting("aiReviewEnabled", false);

        useChatStore.getState().applyPermissionRequest({
            session_id: activeSessionId,
            request_id: "permission-review-disabled",
            tool_call_id: "tool-permission-review-disabled",
            title: "Edit watcher",
            target: "/vault/src/watcher.rs",
            options: [],
            diffs: [
                {
                    path: "/vault/src/watcher.rs",
                    kind: "update",
                    old_text: "old line",
                    new_text: "new line",
                },
            ],
        });

        expect(getVisibleBuffer(activeSessionId)).toHaveLength(0);
        expect(
            useChatStore.getState().sessionsById[activeSessionId]?.actionLog,
        ).toBeUndefined();
        expect(
            useChatStore
                .getState()
                .sessionsById[activeSessionId]?.messages.find(
                    (message) =>
                        message.permissionRequestId ===
                        "permission-review-disabled",
                )?.diffs,
        ).toEqual([
            {
                path: "/vault/src/watcher.rs",
                kind: "update",
                old_text: "old line",
                new_text: "new line",
            },
        ]);
    });

    it("keeps rule-forced bypass permissions pending until the user allows or cancels", async () => {
        await useChatStore.getState().initialize();
        const activeSessionId = getActiveSessionId();
        const permissionResponse = createDeferred<unknown>();

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_respond_permission") {
                return permissionResponse.promise;
            }
            return defaultInvokeImplementation(command, args);
        });

        useChatStore.getState().applyPermissionRequest({
            session_id: activeSessionId,
            request_id: "matched-ask-allow",
            tool_call_id: "tool-matched-ask-allow",
            title: "Run terraform destroy",
            target: "terraform destroy",
            options: [
                {
                    option_id: "allow",
                    name: "Allow",
                    kind: "allow_once",
                },
                {
                    option_id: "reject",
                    name: "Reject",
                    kind: "reject_once",
                },
            ],
            diffs: [],
        });

        let permissionMessage = useChatStore
            .getState()
            .sessionsById[activeSessionId]?.messages.find(
                (message) =>
                    message.permissionRequestId === "matched-ask-allow",
            );
        expect(permissionMessage).toMatchObject({
            kind: "permission",
            content: "Run terraform destroy",
            permissionOptions: [
                { option_id: "allow", kind: "allow_once" },
                { option_id: "reject", kind: "reject_once" },
            ],
            meta: { status: "pending" },
        });
        expect(
            useChatStore.getState().sessionsById[activeSessionId]?.status,
        ).toBe("waiting_permission");
        expect(
            invokeMock.mock.calls.some(
                ([command]) => command === "ai_respond_permission",
            ),
        ).toBe(false);

        const allowPromise = useChatStore
            .getState()
            .respondPermissionForSession(
                activeSessionId,
                "matched-ask-allow",
                "allow",
            );

        await vi.waitFor(() => {
            expect(invokeMock).toHaveBeenCalledWith("ai_respond_permission", {
                input: {
                    session_id: activeSessionId,
                    request_id: "matched-ask-allow",
                    option_id: "allow",
                },
            });
        });
        permissionMessage = useChatStore
            .getState()
            .sessionsById[activeSessionId]?.messages.find(
                (message) =>
                    message.permissionRequestId === "matched-ask-allow",
            );
        expect(permissionMessage?.meta).toMatchObject({
            status: "responding",
            resolved_option: "allow",
        });

        permissionResponse.resolve({ ...sessionPayload, status: "streaming" });
        await allowPromise;
        permissionMessage = useChatStore
            .getState()
            .sessionsById[activeSessionId]?.messages.find(
                (message) =>
                    message.permissionRequestId === "matched-ask-allow",
            );
        expect(permissionMessage?.meta).toMatchObject({
            status: "resolved",
            resolved_option: "allow",
        });

        useChatStore.getState().applyPermissionRequest({
            session_id: activeSessionId,
            request_id: "matched-ask-cancel",
            tool_call_id: "tool-matched-ask-cancel",
            title: "Run terraform destroy",
            target: "terraform destroy",
            options: [],
            diffs: [],
        });
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_respond_permission") {
                return { ...sessionPayload, status: "streaming" };
            }
            return defaultInvokeImplementation(command, args);
        });

        await useChatStore
            .getState()
            .respondPermissionForSession(
                activeSessionId,
                "matched-ask-cancel",
                undefined,
            );

        expect(invokeMock).toHaveBeenLastCalledWith("ai_respond_permission", {
            input: {
                session_id: activeSessionId,
                request_id: "matched-ask-cancel",
                option_id: null,
            },
        });
        const cancelledMessage = useChatStore
            .getState()
            .sessionsById[activeSessionId]?.messages.find(
                (message) =>
                    message.permissionRequestId === "matched-ask-cancel",
            );
        expect(cancelledMessage?.meta).toMatchObject({
            status: "resolved",
            resolved_option: null,
        });
    });

    it("ignores failed tool diffs when consolidating the edited files buffer", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-failed",
            title: "Edit watcher",
            kind: "edit",
            status: "failed",
            target: "/vault/src/watcher.rs",
            summary: "Updated watcher.rs",
            diffs: [
                {
                    path: "/vault/src/watcher.rs",
                    kind: "update",
                    old_text: "old line",
                    new_text: "new line",
                },
            ],
        });

        expect(getVisibleBuffer(activeSessionId)).toHaveLength(0);
    });

    it("consolidates repeated edits for the same file into a single buffer entry", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-1",
            title: "Edit watcher",
            kind: "edit",
            status: "completed",
            target: "/vault/src/watcher.rs",
            summary: "Updated watcher.rs",
            diffs: [
                {
                    path: "/vault/src/watcher.rs",
                    kind: "update",
                    old_text: "old line",
                    new_text: "mid line",
                },
            ],
        });

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-2",
            title: "Edit watcher",
            kind: "edit",
            status: "completed",
            target: "/vault/src/watcher.rs",
            summary: "Updated watcher.rs again",
            diffs: [
                {
                    path: "/vault/src/watcher.rs",
                    kind: "update",
                    old_text: "mid line",
                    new_text: "final line",
                },
            ],
        });

        const buffer = getVisibleBuffer(activeSessionId);

        expect(buffer).toHaveLength(1);
        expect(buffer[0]).toMatchObject({
            identityKey: "/vault/src/watcher.rs",
            originPath: "/vault/src/watcher.rs",
            path: "/vault/src/watcher.rs",
            diffBase: "old line",
            currentText: "final line",
            status: { kind: "modified" },
        });
    });

    it("removes the buffer entry when a later diff restores the base snapshot", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-1",
            title: "Edit watcher",
            kind: "edit",
            status: "completed",
            target: "/vault/src/watcher.rs",
            summary: "Updated watcher.rs",
            diffs: [
                {
                    path: "/vault/src/watcher.rs",
                    kind: "update",
                    old_text: "old line",
                    new_text: "new line",
                },
            ],
        });

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-2",
            title: "Restore watcher",
            kind: "edit",
            status: "completed",
            target: "/vault/src/watcher.rs",
            summary: "Restored watcher.rs",
            diffs: [
                {
                    path: "/vault/src/watcher.rs",
                    kind: "update",
                    old_text: "new line",
                    new_text: "old line",
                },
            ],
        });

        expect(getVisibleBuffer(activeSessionId)).toHaveLength(0);
    });

    it("keeps the edited files buffer after message completion transitions the session to idle", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-buffer-survives-complete",
            title: "Edit watcher",
            kind: "edit",
            status: "completed",
            target: "/vault/src/watcher.rs",
            summary: "Updated watcher.rs",
            diffs: [
                {
                    path: "/vault/src/watcher.rs",
                    kind: "update",
                    old_text: "old line",
                    new_text: "new line",
                },
            ],
        });

        const workCycleId =
            useChatStore.getState().sessionsById[activeSessionId]!
                .activeWorkCycleId!;

        useChatStore.getState().applyMessageCompleted({
            session_id: activeSessionId,
            message_id: "assistant-1",
        });

        const session = useChatStore.getState().sessionsById[activeSessionId]!;
        expect(session.status).toBe("idle");
        expect(session.visibleWorkCycleId).toBe(workCycleId);
        expect(getVisibleBuffer(activeSessionId)).toMatchObject([
            {
                identityKey: "/vault/src/watcher.rs",
                path: "/vault/src/watcher.rs",
                diffBase: "old line",
                currentText: "new line",
            },
        ]);
    });

    it("keeps the edited files buffer when an empty delta arrives before completion", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-buffer-empty-delta",
            title: "Edit watcher",
            kind: "edit",
            status: "completed",
            target: "/vault/src/watcher.rs",
            summary: "Updated watcher.rs",
            diffs: [
                {
                    path: "/vault/src/watcher.rs",
                    kind: "update",
                    old_text: "old line",
                    new_text: "new line",
                },
            ],
        });

        useChatStore.getState().applyMessageDelta({
            session_id: activeSessionId,
            message_id: "assistant-empty-before-complete",
            delta: "",
            role: "assistant",
        });
        useChatStore.getState().applyMessageCompleted({
            session_id: activeSessionId,
            message_id: "assistant-empty-before-complete",
        });

        const session = useChatStore.getState().sessionsById[activeSessionId]!;
        expect(session.messages.some((message) => message.content === "")).toBe(
            false,
        );
        expect(getVisibleBuffer(activeSessionId)).toMatchObject([
            {
                identityKey: "/vault/src/watcher.rs",
                path: "/vault/src/watcher.rs",
                diffBase: "old line",
                currentText: "new line",
            },
        ]);
    });

    it("consolidates the edited files buffer when a permission request carries diffs", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        // First, trigger a tool activity so a work cycle is created
        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-before-perm",
            title: "Read file",
            kind: "read",
            status: "completed",
            summary: "file.rs",
        });

        // Now send a permission request with diffs
        useChatStore.getState().applyPermissionRequest({
            session_id: activeSessionId,
            request_id: "perm-1",
            tool_call_id: "tool-patch",
            title: "Edit watcher.rs",
            target: "/vault/src/watcher.rs",
            options: [],
            diffs: [
                {
                    path: "/vault/src/watcher.rs",
                    kind: "update",
                    old_text: "old content",
                    new_text: "new content",
                },
            ],
        });

        expect(getVisibleBuffer(activeSessionId)).toMatchObject([
            {
                identityKey: "/vault/src/watcher.rs",
                path: "/vault/src/watcher.rs",
                status: { kind: "modified" },
                diffBase: "old content",
                currentText: "new content",
            },
        ]);
    });

    it("reconstructs a fragmentary permission diff from the open editor content", async () => {
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [
                {
                    id: "notes/current",
                    path: "/vault/notes/current.md",
                    title: "Current",
                    modified_at: 0,
                    created_at: 0,
                },
            ],
        });
        useEditorStore.setState({
            tabs: [
                {
                    id: "tab-1",
                    kind: "note",
                    noteId: "notes/current",
                    title: "Current",
                    content: "before\nold line\nafter",
                    history: [],
                    historyIndex: 0,
                },
            ],
            activeTabId: "tab-1",
            activationHistory: ["tab-1"],
            tabNavigationHistory: ["tab-1"],
            tabNavigationIndex: 0,
        });
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-before-fragment-perm",
            title: "Read file",
            kind: "read",
            status: "completed",
            summary: "current.md",
        });

        useChatStore.getState().applyPermissionRequest({
            session_id: activeSessionId,
            request_id: "perm-fragment",
            tool_call_id: "tool-fragment",
            title: "Edit current.md",
            target: "/vault/notes/current.md",
            options: [],
            diffs: [
                {
                    path: "/vault/notes/current.md",
                    kind: "update",
                    old_text: "old line",
                    new_text: "new line",
                    reversible: true,
                },
            ],
        });

        expect(getVisibleBuffer(activeSessionId)).toMatchObject([
            {
                identityKey: "/vault/notes/current.md",
                path: "/vault/notes/current.md",
                diffBase: "before\nold line\nafter",
                currentText: "before\nnew line\nafter",
            },
        ]);
    });

    it("reconstructs a fragmentary tool diff from the pre-reload external baseline", async () => {
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [],
        });
        useEditorStore.setState({
            tabs: [
                {
                    id: "tab-1",
                    kind: "file",
                    relativePath: "src/watcher.rs",
                    path: "/vault/src/watcher.rs",
                    title: "watcher.rs",
                    content: "before\nnew line\nafter",
                    mimeType: "text/rust",
                    viewer: "text",
                    history: [],
                    historyIndex: 0,
                },
            ],
            activeTabId: "tab-1",
            activationHistory: ["tab-1"],
            tabNavigationHistory: ["tab-1"],
            tabNavigationIndex: 0,
        });
        rememberExternalReloadBaseline(
            "src/watcher.rs",
            "before\nold line\nafter",
            "before\nnew line\nafter",
        );
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-fragment-reload-baseline",
            title: "Edit watcher.rs",
            kind: "edit",
            status: "completed",
            summary: "watcher.rs",
            diffs: [
                {
                    path: "/vault/src/watcher.rs",
                    kind: "update",
                    old_text: "old line",
                    new_text: "new line",
                    reversible: true,
                },
            ],
        });

        expect(getVisibleBuffer(activeSessionId)).toMatchObject([
            {
                identityKey: "/vault/src/watcher.rs",
                path: "/vault/src/watcher.rs",
                diffBase: "before\nold line\nafter",
                currentText: "before\nnew line\nafter",
            },
        ]);
    });

    it("stores chat tool fragment hunks with file-relative line numbers", async () => {
        const oldLines = Array.from(
            { length: 1180 },
            (_, index) => `line ${index + 1}`,
        );
        oldLines[1] = "old target";
        oldLines[1175] = "unique context before target";
        oldLines[1176] = "old target";
        oldLines[1177] = "unique context after target";
        const oldText = oldLines.join("\n");
        const newLines = [...oldLines];
        newLines[1176] = "new target";
        const newText = newLines.join("\n");

        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [],
        });
        useEditorStore.setState({
            tabs: [
                {
                    id: "tab-1",
                    kind: "file",
                    relativePath: "posts/article.md",
                    path: "/vault/posts/article.md",
                    title: "article.md",
                    content: oldText,
                    mimeType: "text/markdown",
                    viewer: "text",
                    history: [],
                    historyIndex: 0,
                },
            ],
            activeTabId: "tab-1",
            activationHistory: ["tab-1"],
            tabNavigationHistory: ["tab-1"],
            tabNavigationIndex: 0,
        });
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-fragment-hunk-lines",
            title: "Edit article.md",
            kind: "edit",
            status: "completed",
            target: "/vault/posts/article.md",
            diffs: [
                {
                    path: "/vault/posts/article.md",
                    kind: "update",
                    old_text:
                        "unique context before target\nold target\nunique context after target",
                    new_text:
                        "unique context before target\nnew target\nunique context after target",
                    reversible: true,
                    hunks: [
                        {
                            old_start: 2,
                            old_count: 1,
                            new_start: 2,
                            new_count: 1,
                            lines: [
                                { type: "remove", text: "old target" },
                                { type: "add", text: "new target" },
                            ],
                        },
                    ],
                },
            ],
        });

        const message =
            useChatStore.getState().sessionsById[activeSessionId]!
                .messages.find(
                    (item) => item.id === "tool:tool-fragment-hunk-lines",
                );
        const diff = message?.diffs?.[0];

        expect(diff).toMatchObject({
            old_text: oldText,
            new_text: newText,
        });
        expect(diff?.hunks?.[0]).toMatchObject({
            old_start: 1177,
            new_start: 1177,
        });
        expect(getVisibleBuffer(activeSessionId)).toMatchObject([
            {
                diffBase: oldText,
                currentText: newText,
            },
        ]);
    });

    it("derives chat tool hunks for normalized large fragment diffs", async () => {
        const oldLines = Array.from(
            { length: 1200 },
            (_, index) => `line ${index + 1}`,
        );
        oldLines[1094] = "paragraph to remove";
        const oldText = oldLines.join("\n");
        const newLines = oldLines.filter((_, index) => index !== 1094);
        const newText = newLines.join("\n");

        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [],
        });
        useEditorStore.setState({
            tabs: [
                {
                    id: "tab-1",
                    kind: "file",
                    relativePath: "posts/article.md",
                    path: "/vault/posts/article.md",
                    title: "article.md",
                    content: oldText,
                    mimeType: "text/markdown",
                    viewer: "text",
                    history: [],
                    historyIndex: 0,
                },
            ],
            activeTabId: "tab-1",
            activationHistory: ["tab-1"],
            tabNavigationHistory: ["tab-1"],
            tabNavigationIndex: 0,
        });
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-fragment-derived-hunk",
            title: "Edit article.md",
            kind: "edit",
            status: "completed",
            target: "/vault/posts/article.md",
            diffs: [
                {
                    path: "/vault/posts/article.md",
                    kind: "update",
                    old_text: "paragraph to remove\n",
                    new_text: "",
                    reversible: true,
                },
            ],
        });

        const message =
            useChatStore.getState().sessionsById[activeSessionId]!
                .messages.find(
                    (item) => item.id === "tool:tool-fragment-derived-hunk",
                );
        const diff = message?.diffs?.[0];

        expect(diff).toMatchObject({
            old_text: oldText,
            new_text: newText,
        });
        expect(diff?.hunks).toEqual([
            {
                old_start: 1095,
                old_count: 1,
                new_start: 1095,
                new_count: 0,
                lines: [{ type: "remove", text: "paragraph to remove" }],
            },
        ]);
    });

    it("treats fragmentary delete diffs as inline updates when the file still has content", async () => {
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [
                {
                    id: "notes/current",
                    path: "/vault/notes/current.md",
                    title: "Current",
                    modified_at: 0,
                    created_at: 0,
                },
            ],
        });
        useEditorStore.setState({
            tabs: [
                {
                    id: "tab-1",
                    kind: "note",
                    noteId: "notes/current",
                    title: "Current",
                    content: "before\nremove me\nafter",
                    history: [],
                    historyIndex: 0,
                },
            ],
            activeTabId: "tab-1",
            activationHistory: ["tab-1"],
            tabNavigationHistory: ["tab-1"],
            tabNavigationIndex: 0,
        });
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-before-fragment-delete",
            title: "Read file",
            kind: "read",
            status: "completed",
            summary: "current.md",
        });

        useChatStore.getState().applyPermissionRequest({
            session_id: activeSessionId,
            request_id: "perm-fragment-delete",
            tool_call_id: "tool-fragment-delete",
            title: "Edit current.md",
            target: "/vault/notes/current.md",
            options: [],
            diffs: [
                {
                    path: "/vault/notes/current.md",
                    kind: "delete",
                    old_text: "remove me\n",
                    reversible: true,
                },
            ],
        });

        expect(getVisibleBuffer(activeSessionId)).toMatchObject([
            {
                identityKey: "/vault/notes/current.md",
                path: "/vault/notes/current.md",
                status: { kind: "modified" },
                diffBase: "before\nremove me\nafter",
                currentText: "before\nafter",
            },
        ]);
    });

    it("reconstructs fragmentary diffs against an empty tracked baseline", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    actionLog: setTrackedFilesForWorkCycle(
                        emptyActionLogState(),
                        "wc-empty-file",
                        {
                            "/vault/src/new.cpp": {
                                identityKey: "/vault/src/new.cpp",
                                originPath: "/vault/src/new.cpp",
                                path: "/vault/src/new.cpp",
                                previousPath: null,
                                status: { kind: "modified" },
                                reviewState: "finalized",
                                diffBase: "",
                                currentText: "",
                                unreviewedRanges: { spans: [] },
                                unreviewedEdits: { edits: [] },
                                version: 1,
                                isText: true,
                                updatedAt: 1,
                                conflictHash: null,
                            },
                        },
                    ),
                    activeWorkCycleId: "wc-empty-file",
                    visibleWorkCycleId: "wc-empty-file",
                },
            },
        }));

        useChatStore.getState().applyPermissionRequest({
            session_id: activeSessionId,
            request_id: "perm-empty-file",
            tool_call_id: "tool-empty-file",
            title: "Edit new.cpp",
            target: "/vault/src/new.cpp",
            options: [],
            diffs: [
                {
                    path: "/vault/src/new.cpp",
                    kind: "update",
                    old_text: "",
                    new_text: "int main() {}\n",
                    reversible: true,
                },
            ],
        });

        expect(getVisibleBuffer(activeSessionId)).toMatchObject([
            {
                identityKey: "/vault/src/new.cpp",
                path: "/vault/src/new.cpp",
                diffBase: "",
                currentText: "int main() {}\n",
            },
        ]);
    });

    it("replaces a resolved visible work cycle when a new turn starts", async () => {
        await useChatStore.getState().initialize();
        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_send_message") {
                return {
                    ...sessionPayload,
                    status: "streaming",
                };
            }

            return sessionPayload;
        });

        const activeSessionId = getActiveSessionId();
        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    visibleWorkCycleId: "cycle-old",
                    activeWorkCycleId: "cycle-old",
                    actionLog: {
                        trackedFilesByWorkCycleId: {
                            "cycle-old": {
                                "/vault/src/old.rs": createTrackedFile(
                                    "/vault/src/old.rs",
                                    "old base",
                                    "old applied",
                                ),
                            },
                        },
                        lastRejectUndo: null,
                    },
                },
            },
        }));

        useChatStore
            .getState()
            .setComposerParts(createTextParts("Second turn"));
        await useChatStore.getState().sendMessage();

        let session = useChatStore.getState().sessionsById[activeSessionId]!;

        expect(session.activeWorkCycleId).toBeTruthy();
        expect(session.activeWorkCycleId).not.toBe("cycle-old");
        expect(session.visibleWorkCycleId).toBe(session.activeWorkCycleId);
        // Old cycle key is gone, but entries are carried forward to the new cycle
        const oldCycleTracked =
            session.actionLog?.trackedFilesByWorkCycleId?.["cycle-old"];
        expect(
            oldCycleTracked == null ||
                Object.keys(oldCycleTracked).length === 0,
        ).toBe(true);
        expect(getVisibleBuffer(activeSessionId)).toMatchObject([
            expect.objectContaining({
                identityKey: "/vault/src/old.rs",
                diffBase: "old base",
                currentText: "old applied",
            }),
        ]);

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-new-cycle",
            title: "Edit new file",
            kind: "edit",
            status: "completed",
            target: "/vault/src/new.rs",
            summary: "Updated new.rs",
            diffs: [
                {
                    path: "/vault/src/new.rs",
                    kind: "update",
                    old_text: "new old",
                    new_text: "new applied",
                },
            ],
        });

        session = useChatStore.getState().sessionsById[activeSessionId]!;

        expect(session.visibleWorkCycleId).toBe(session.activeWorkCycleId);
        // Buffer now has both the carried-forward entry and the new one
        const visibleBuf = getVisibleBuffer(activeSessionId);
        expect(visibleBuf).toHaveLength(2);
        expect(visibleBuf).toMatchObject(
            expect.arrayContaining([
                expect.objectContaining({
                    identityKey: "/vault/src/old.rs",
                    diffBase: "old base",
                    currentText: "old applied",
                }),
                expect.objectContaining({
                    identityKey: "/vault/src/new.rs",
                    diffBase: "new old",
                    currentText: "new applied",
                }),
            ]),
        );
        const oldCycleTracked2 =
            session.actionLog?.trackedFilesByWorkCycleId?.["cycle-old"];
        expect(
            oldCycleTracked2 == null ||
                Object.keys(oldCycleTracked2).length === 0,
        ).toBe(true);
    });

    it("starts a new work cycle without waiting for deprecated tracked-file precomputation", async () => {
        (
            globalThis as Record<string, unknown>
        ).__NEVERWRITE_FORCE_RUST_LINE_DIFFS__ = true;
        await useChatStore.getState().initialize();

        invokeMock.mockImplementation(async (command) => {
            if (command === "compute_tracked_file_patches") {
                throw new Error(
                    "compute_tracked_file_patches should not be called from the ActionLog write path.",
                );
            }

            if (command === "ai_send_message") {
                return { ...sessionPayload, status: "streaming" };
            }

            if (
                command === "ai_save_session_history" ||
                command === "ai_prune_session_histories"
            ) {
                return undefined;
            }

            return sessionPayload;
        });

        const activeSessionId = getActiveSessionId();
        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-rust-cycle-a",
            title: "Edit watcher",
            kind: "edit",
            status: "completed",
            target: "/vault/src/watcher.rs",
            summary: "Updated watcher.rs",
            diffs: [
                {
                    path: "/vault/src/watcher.rs",
                    kind: "update",
                    old_text: "old line",
                    new_text: "new line",
                },
            ],
        });

        const firstWorkCycleId =
            useChatStore.getState().sessionsById[activeSessionId]!
                .activeWorkCycleId;

        useChatStore.getState().setComposerParts(createTextParts("Next turn"));
        await useChatStore.getState().sendMessage();

        const session = useChatStore.getState().sessionsById[activeSessionId]!;
        expect(
            invokeMock.mock.calls.some(
                ([command]) => command === "ai_send_message",
            ),
        ).toBe(true);
        expect(
            invokeMock.mock.calls.some(
                ([command]) => command === "compute_tracked_file_patches",
            ),
        ).toBe(false);
        expect(session.activeWorkCycleId).toBeTruthy();
        expect(session.activeWorkCycleId).not.toBe(firstWorkCycleId);
        expect(session.visibleWorkCycleId).toBe(session.activeWorkCycleId);
        expect(getVisibleBuffer(activeSessionId)).toMatchObject([
            {
                identityKey: "/vault/src/watcher.rs",
                diffBase: "old line",
                currentText: "new line",
            },
        ]);

        const oldCycleTracked =
            firstWorkCycleId == null
                ? null
                : session.actionLog?.trackedFilesByWorkCycleId?.[
                      firstWorkCycleId
                  ];
        expect(
            oldCycleTracked == null ||
                Object.keys(oldCycleTracked).length === 0,
        ).toBe(true);
    });

    it("keeps accumulated hunks when Rust refinement reprocesses the same file in one cycle", async () => {
        (
            globalThis as Record<string, unknown>
        ).__NEVERWRITE_FORCE_RUST_LINE_DIFFS__ = true;
        await useChatStore.getState().initialize();
        mockRustTrackedFilePatches((inputs) =>
            inputs.map((input) =>
                createMockTrackedFilePatch(input.oldText, input.newText),
            ),
        );

        const activeSessionId = getActiveSessionId();
        const baseText = "aaa\nbbb\nccc\nddd";
        const midText = "aaa\nBBB\nccc\nddd";
        const finalText = "aaa\nBBB\nccc\nDDD";

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-rust-same-cycle-a",
            title: "Edit file",
            kind: "edit",
            status: "completed",
            diffs: [
                {
                    path: "/notes/file.md",
                    kind: "update",
                    old_text: baseText,
                    new_text: midText,
                },
            ],
        });

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-rust-same-cycle-b",
            title: "Edit file again",
            kind: "edit",
            status: "completed",
            diffs: [
                {
                    path: "/notes/file.md",
                    kind: "update",
                    old_text: midText,
                    new_text: finalText,
                },
            ],
        });

        await drainRustTrackedFileWork();

        const buffer = getVisibleBuffer(activeSessionId);
        expect(buffer).toHaveLength(1);
        expect(buffer[0].unreviewedEdits.edits).toHaveLength(2);
        expectTrackedFileToMatchAccumulatedDiff(buffer[0], baseText, finalText);
    });

    it("keeps accumulated hunks across cycles when Rust refinement revisits the same file", async () => {
        (
            globalThis as Record<string, unknown>
        ).__NEVERWRITE_FORCE_RUST_LINE_DIFFS__ = true;
        await useChatStore.getState().initialize();
        mockRustTrackedFilePatches(
            (inputs) =>
                inputs.map((input) =>
                    createMockTrackedFilePatch(input.oldText, input.newText),
                ),
            { allowSendMessage: true },
        );

        const activeSessionId = getActiveSessionId();
        const baseText = "aaa\nbbb\nccc\nddd";
        const midText = "aaa\nBBB\nccc\nddd";
        const finalText = "aaa\nBBB\nccc\nDDD";

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-rust-cycle-a",
            title: "Edit file",
            kind: "edit",
            status: "completed",
            diffs: [
                {
                    path: "/notes/file.md",
                    kind: "update",
                    old_text: baseText,
                    new_text: midText,
                },
            ],
        });
        await drainRustTrackedFileWork();

        useChatStore.getState().setComposerParts(createTextParts("Next turn"));
        await useChatStore.getState().sendMessage();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-rust-cycle-b",
            title: "Edit file again",
            kind: "edit",
            status: "completed",
            diffs: [
                {
                    path: "/notes/file.md",
                    kind: "update",
                    old_text: midText,
                    new_text: finalText,
                },
            ],
        });

        await drainRustTrackedFileWork();

        const buffer = getVisibleBuffer(activeSessionId);
        expect(buffer).toHaveLength(1);
        expect(buffer[0].unreviewedEdits.edits).toHaveLength(2);
        expectTrackedFileToMatchAccumulatedDiff(buffer[0], baseText, finalText);
    });

    it("keeps earlier hunks after a user edit and a later Rust-refined agent edit", async () => {
        (
            globalThis as Record<string, unknown>
        ).__NEVERWRITE_FORCE_RUST_LINE_DIFFS__ = true;
        await useChatStore.getState().initialize();
        mockRustTrackedFilePatches(
            (inputs) =>
                inputs.map((input) =>
                    createMockTrackedFilePatch(input.oldText, input.newText),
                ),
            { allowSendMessage: true },
        );

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-rust-user-edit-a",
            title: "Edit file",
            kind: "edit",
            status: "completed",
            diffs: [
                {
                    path: "/notes/file.md",
                    kind: "update",
                    old_text: "aaa\nbbb\nccc\nddd",
                    new_text: "aaa\nBBB\nccc\nddd",
                },
            ],
        });
        await drainRustTrackedFileWork();

        useChatStore.getState().notifyUserEditOnFile(
            "/notes/file.md",
            [
                {
                    oldFrom: 2,
                    oldTo: 2,
                    newFrom: 2,
                    newTo: 3,
                },
            ],
            "aaXa\nBBB\nccc\nddd",
        );

        useChatStore.getState().setComposerParts(createTextParts("Next turn"));
        await useChatStore.getState().sendMessage();
        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-rust-user-edit-b",
            title: "Edit file again",
            kind: "edit",
            status: "completed",
            diffs: [
                {
                    path: "/notes/file.md",
                    kind: "update",
                    old_text: "aaXa\nBBB\nccc\nddd",
                    new_text: "aaXa\nBBB\nccc\nDDD",
                },
            ],
        });

        await drainRustTrackedFileWork();

        useChatStore.getState().applyMessageCompleted({
            session_id: activeSessionId,
            message_id: "assistant-cycle-b",
        });

        const buffer = getVisibleBuffer(activeSessionId);
        expect(buffer).toHaveLength(1);
        expect(buffer[0].reviewState).toBe("finalized");
        expect(buffer[0].unreviewedEdits.edits).toHaveLength(2);
        expectTrackedFileToMatchAccumulatedDiff(
            buffer[0],
            "aaXa\nbbb\nccc\nddd",
            "aaXa\nBBB\nccc\nDDD",
        );

        const reviewItems = deriveReviewItems(
            buffer,
            new Set(["/notes/file.md"]),
        );
        expect(reviewItems).toHaveLength(1);
        expect(reviewItems[0]).toMatchObject({
            canReject: true,
            canResolveHunks: true,
        });
    });

    it("keeps accumulated hunks when a Rust-refined permission diff updates an already tracked file", async () => {
        (
            globalThis as Record<string, unknown>
        ).__NEVERWRITE_FORCE_RUST_LINE_DIFFS__ = true;
        await useChatStore.getState().initialize();
        mockRustTrackedFilePatches((inputs) =>
            inputs.map((input) =>
                createMockTrackedFilePatch(input.oldText, input.newText),
            ),
        );

        const activeSessionId = getActiveSessionId();
        const baseText = "aaa\nbbb\nccc\nddd";
        const midText = "aaa\nBBB\nccc\nddd";
        const finalText = "aaa\nBBB\nccc\nDDD";

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-rust-permission-a",
            title: "Edit file",
            kind: "edit",
            status: "completed",
            diffs: [
                {
                    path: "/notes/file.md",
                    kind: "update",
                    old_text: baseText,
                    new_text: midText,
                },
            ],
        });
        await drainRustTrackedFileWork();

        useChatStore.getState().applyPermissionRequest({
            session_id: activeSessionId,
            request_id: "permission-rust-accumulated",
            tool_call_id: "tool-rust-permission-b",
            title: "Edit file again",
            target: "/notes/file.md",
            options: [],
            diffs: [
                {
                    path: "/notes/file.md",
                    kind: "update",
                    old_text: midText,
                    new_text: finalText,
                },
            ],
        });

        await drainRustTrackedFileWork();

        const buffer = getVisibleBuffer(activeSessionId);
        expect(buffer).toHaveLength(1);
        expect(buffer[0].unreviewedEdits.edits).toHaveLength(2);
        expectTrackedFileToMatchAccumulatedDiff(buffer[0], baseText, finalText);
    });

    it("does not let a late Rust refinement collapse earlier hunks on an accumulated file", async () => {
        (
            globalThis as Record<string, unknown>
        ).__NEVERWRITE_FORCE_RUST_LINE_DIFFS__ = true;
        await useChatStore.getState().initialize();

        const firstRefinement = createDeferred<MockTrackedFilePatch[]>();
        mockRustTrackedFilePatches((inputs, callIndex) => {
            if (callIndex === 0) {
                return firstRefinement.promise;
            }

            return inputs.map((input) =>
                createMockTrackedFilePatch(input.oldText, input.newText),
            );
        });

        const activeSessionId = getActiveSessionId();
        const baseText = "aaa\nbbb\nccc\nddd";
        const midText = "aaa\nBBB\nccc\nddd";
        const finalText = "aaa\nBBB\nccc\nDDD";

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-rust-late-a",
            title: "Edit file",
            kind: "edit",
            status: "completed",
            diffs: [
                {
                    path: "/notes/file.md",
                    kind: "update",
                    old_text: baseText,
                    new_text: midText,
                },
            ],
        });

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-rust-late-b",
            title: "Edit file again",
            kind: "edit",
            status: "completed",
            diffs: [
                {
                    path: "/notes/file.md",
                    kind: "update",
                    old_text: midText,
                    new_text: finalText,
                },
            ],
        });

        const optimisticBuffer = getVisibleBuffer(activeSessionId);
        expect(optimisticBuffer).toHaveLength(1);
        expectTrackedFileToMatchAccumulatedDiff(
            optimisticBuffer[0],
            baseText,
            finalText,
        );

        firstRefinement.resolve([
            createMockTrackedFilePatch(baseText, midText),
        ]);
        await drainRustTrackedFileWork();

        const buffer = getVisibleBuffer(activeSessionId);
        expect(buffer).toHaveLength(1);
        expect(buffer[0].unreviewedEdits.edits).toHaveLength(2);
        expectTrackedFileToMatchAccumulatedDiff(buffer[0], baseText, finalText);
    });

    it("merges accumulated entries when the same file is edited across cycles", async () => {
        await useChatStore.getState().initialize();
        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_send_message") {
                return { ...sessionPayload, status: "streaming" };
            }
            return sessionPayload;
        });

        const activeSessionId = getActiveSessionId();

        // Cycle A: edit file.md
        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-cycle-a",
            title: "Edit file",
            kind: "edit",
            status: "completed",
            diffs: [
                {
                    path: "/notes/file.md",
                    kind: "update",
                    old_text: "original",
                    new_text: "first edit",
                },
            ],
        });
        const firstMessageBeforeCycleB =
            useChatStore.getState().sessionsById[activeSessionId]!.messages.find(
                (message) => message.id === "tool:tool-cycle-a",
            );
        expect(firstMessageBeforeCycleB?.reviewDiffs?.[0]).toMatchObject({
            path: "/notes/file.md",
            old_text: "original",
            new_text: "first edit",
        });

        // Start cycle B
        useChatStore.getState().setComposerParts(createTextParts("Next turn"));
        await useChatStore.getState().sendMessage();

        // Cycle B: edit same file again
        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-cycle-b",
            title: "Edit file",
            kind: "edit",
            status: "completed",
            diffs: [
                {
                    path: "/notes/file.md",
                    kind: "update",
                    old_text: "first edit",
                    new_text: "second edit",
                },
            ],
        });

        // Should have one merged entry: diffBase from cycle A, currentText from cycle B
        const mergedBuf = getVisibleBuffer(activeSessionId);
        expect(mergedBuf).toHaveLength(1);
        expect(mergedBuf).toMatchObject([
            {
                identityKey: "/notes/file.md",
                diffBase: "original",
                currentText: "second edit",
            },
        ]);
        const firstMessageAfterCycleB =
            useChatStore.getState().sessionsById[activeSessionId]!.messages.find(
                (message) => message.id === "tool:tool-cycle-a",
            );
        expect(firstMessageAfterCycleB?.reviewDiffs?.[0]).toMatchObject({
            path: "/notes/file.md",
            old_text: "original",
            new_text: "first edit",
        });
        const secondMessage =
            useChatStore.getState().sessionsById[activeSessionId]!.messages.find(
                (message) => message.id === "tool:tool-cycle-b",
            );
        expect(secondMessage?.reviewDiffs?.[0]).toMatchObject({
            path: "/notes/file.md",
            old_text: "first edit",
            new_text: "second edit",
        });
    });

    it("freezes non-trackable tool diff cards before later tracked edits touch the same file", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-untracked-preview",
            title: "Edit file",
            kind: "edit",
            status: "completed",
            diffs: [
                {
                    path: "/notes/file.md",
                    kind: "update",
                    old_text: "opaque old",
                    new_text: "opaque preview",
                    reversible: false,
                },
            ],
        });

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-later-tracked",
            title: "Edit file again",
            kind: "edit",
            status: "completed",
            diffs: [
                {
                    path: "/notes/file.md",
                    kind: "update",
                    old_text: "base",
                    new_text: "later tracked edit",
                },
            ],
        });

        const firstMessage =
            useChatStore.getState().sessionsById[activeSessionId]!.messages.find(
                (message) => message.id === "tool:tool-untracked-preview",
            );
        expect(firstMessage?.reviewDiffs).toEqual(firstMessage?.diffs);
        expect(firstMessage?.reviewDiffs?.[0]).toMatchObject({
            path: "/notes/file.md",
            old_text: "opaque old",
            new_text: "opaque preview",
            reversible: false,
        });
    });

    it("does not freeze a later non-trackable tool card from an earlier tracked edit on the same file", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-earlier-tracked",
            title: "Edit file",
            kind: "edit",
            status: "completed",
            diffs: [
                {
                    path: "/notes/file.md",
                    kind: "update",
                    old_text: "tracked old",
                    new_text: "tracked new",
                },
            ],
        });

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-later-untracked-preview",
            title: "Edit file again",
            kind: "edit",
            status: "completed",
            diffs: [
                {
                    path: "/notes/file.md",
                    kind: "update",
                    old_text: "opaque old",
                    new_text: "opaque preview",
                    reversible: false,
                },
            ],
        });

        const laterMessage =
            useChatStore.getState().sessionsById[activeSessionId]!.messages.find(
                (message) => message.id === "tool:tool-later-untracked-preview",
            );
        expect(laterMessage?.reviewDiffs).toEqual(laterMessage?.diffs);
        expect(laterMessage?.reviewDiffs?.[0]).toMatchObject({
            path: "/notes/file.md",
            old_text: "opaque old",
            new_text: "opaque preview",
            reversible: false,
        });
    });

    it("keeps earlier agent hunks rejectable when the user edits the file and the agent edits it again later", async () => {
        await useChatStore.getState().initialize();
        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_send_message") {
                return { ...sessionPayload, status: "streaming" };
            }
            return sessionPayload;
        });

        const activeSessionId = getActiveSessionId();

        // Cycle A: agent edits line 1.
        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-cycle-a-user-interleaved",
            title: "Edit file",
            kind: "edit",
            status: "completed",
            diffs: [
                {
                    path: "/notes/file.md",
                    kind: "update",
                    old_text: "aaa\nbbb\nccc\nddd",
                    new_text: "aaa\nBBB\nccc\nddd",
                },
            ],
        });

        // User edits a different line before resolving the pending agent hunk.
        useChatStore.getState().notifyUserEditOnFile(
            "/notes/file.md",
            [
                {
                    oldFrom: 2,
                    oldTo: 2,
                    newFrom: 2,
                    newTo: 3,
                },
            ],
            "aaXa\nBBB\nccc\nddd",
        );

        // Cycle B: same file gets another agent edit on a different line.
        useChatStore.getState().setComposerParts(createTextParts("Next turn"));
        await useChatStore.getState().sendMessage();
        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-cycle-b-user-interleaved",
            title: "Edit file again",
            kind: "edit",
            status: "completed",
            diffs: [
                {
                    path: "/notes/file.md",
                    kind: "update",
                    old_text: "aaXa\nBBB\nccc\nddd",
                    new_text: "aaXa\nBBB\nccc\nDDD",
                },
            ],
        });

        // Finishing the second turn should restore review controls, not
        // silently accept the older hunk.
        useChatStore.getState().applyMessageCompleted({
            session_id: activeSessionId,
            message_id: "assistant-cycle-b",
        });

        const buffer = getVisibleBuffer(activeSessionId);
        expect(buffer).toHaveLength(1);
        expect(buffer[0]).toMatchObject({
            identityKey: "/notes/file.md",
            diffBase: "aaXa\nbbb\nccc\nddd",
            currentText: "aaXa\nBBB\nccc\nDDD",
            reviewState: "finalized",
        });
        expect(buffer[0].unreviewedEdits.edits).toEqual([
            {
                oldStart: 1,
                oldEnd: 2,
                newStart: 1,
                newEnd: 2,
            },
            {
                oldStart: 3,
                oldEnd: 4,
                newStart: 3,
                newEnd: 4,
            },
        ]);

        const reviewItems = deriveReviewItems(
            buffer,
            new Set(["/notes/file.md"]),
        );
        expect(reviewItems).toHaveLength(1);
        expect(reviewItems[0]).toMatchObject({
            canReject: true,
            canResolveHunks: true,
        });
    });

    it("auto-removes a carried entry when a later cycle reverts the file", async () => {
        await useChatStore.getState().initialize();
        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_send_message") {
                return { ...sessionPayload, status: "streaming" };
            }
            return sessionPayload;
        });

        const activeSessionId = getActiveSessionId();

        // Cycle A: edit file.md
        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-revert-a",
            title: "Edit file",
            kind: "edit",
            status: "completed",
            diffs: [
                {
                    path: "/notes/file.md",
                    kind: "update",
                    old_text: "original",
                    new_text: "changed",
                },
            ],
        });

        // Start cycle B
        useChatStore
            .getState()
            .setComposerParts(createTextParts("Revert turn"));
        await useChatStore.getState().sendMessage();

        // Cycle B: revert file back to original
        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-revert-b",
            title: "Edit file",
            kind: "edit",
            status: "completed",
            diffs: [
                {
                    path: "/notes/file.md",
                    kind: "update",
                    old_text: "changed",
                    new_text: "original",
                },
            ],
        });

        // Entry should be auto-removed since diffBase === currentText
        expect(getVisibleBuffer(activeSessionId)).toHaveLength(0);
    });

    it("applies user edits immediately without deferred Rust replay", async () => {
        (
            globalThis as Record<string, unknown>
        ).__NEVERWRITE_FORCE_RUST_LINE_DIFFS__ = true;
        await useChatStore.getState().initialize();

        invokeMock.mockImplementation(async (command) => {
            if (command === "compute_tracked_file_patches") {
                throw new Error(
                    "compute_tracked_file_patches should not be called from the ActionLog write path.",
                );
            }

            if (
                command === "ai_save_session_history" ||
                command === "ai_prune_session_histories"
            ) {
                return undefined;
            }

            return sessionPayload;
        });

        const activeSessionId = getActiveSessionId();
        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-rust-user-edit",
            title: "Edit file",
            kind: "edit",
            status: "completed",
            diffs: [
                {
                    path: "/notes/file.md",
                    kind: "update",
                    old_text: "aaa\nbbb\nccc",
                    new_text: "aaa\nBBB\nccc",
                },
            ],
        });

        // JS consolidation creates the buffer entry immediately
        expect(getVisibleBuffer(activeSessionId)).toHaveLength(1);

        useChatStore.getState().notifyUserEditOnFile(
            "/notes/file.md",
            [
                {
                    oldFrom: 2,
                    oldTo: 2,
                    newFrom: 2,
                    newTo: 3,
                },
            ],
            "aaXa\nBBB\nccc",
        );

        const buffer = getVisibleBuffer(activeSessionId);
        expect(buffer).toHaveLength(1);
        expect(
            invokeMock.mock.calls.some(
                ([command]) => command === "compute_tracked_file_patches",
            ),
        ).toBe(false);
        expect(buffer[0]).toMatchObject({
            identityKey: "/notes/file.md",
            diffBase: "aaXa\nbbb\nccc",
            currentText: "aaXa\nBBB\nccc",
        });
        expect(buffer[0].unreviewedEdits.edits).toEqual([
            {
                oldStart: 1,
                oldEnd: 2,
                newStart: 1,
                newEnd: 2,
            },
        ]);
    });

    it("applies user text edits from the editor while preserving untouched agent spans", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        const workCycleId = "cycle-user-edit";

        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    activeWorkCycleId: workCycleId,
                    visibleWorkCycleId: workCycleId,
                    actionLog: {
                        trackedFilesByWorkCycleId: {
                            [workCycleId]: {
                                "/notes/file.md": createTrackedFile(
                                    "/notes/file.md",
                                    "aaa\nbbb\nccc",
                                    "aaa\nBBB\nccc",
                                ),
                            },
                        },
                        lastRejectUndo: null,
                    },
                },
            },
        }));

        useChatStore.getState().notifyUserEditOnFile(
            "/notes/file.md",
            [
                {
                    oldFrom: 2,
                    oldTo: 2,
                    newFrom: 2,
                    newTo: 3,
                },
            ],
            "aaXa\nBBB\nccc",
        );

        const buffer = getVisibleBuffer(activeSessionId);
        expect(buffer).toHaveLength(1);
        expect(buffer[0]).toMatchObject({
            identityKey: "/notes/file.md",
            diffBase: "aaXa\nbbb\nccc",
            currentText: "aaXa\nBBB\nccc",
        });
        expect(buffer[0].unreviewedEdits.edits).toEqual([
            {
                oldStart: 1,
                oldEnd: 2,
                newStart: 1,
                newEnd: 2,
            },
        ]);

        // Verify spans (source of truth) are also correctly preserved
        expect(buffer[0].unreviewedRanges).toBeDefined();
        expect(buffer[0].unreviewedRanges!.spans.length).toBeGreaterThan(0);
        // The agent span for "bbb"→"BBB" should be within line 1 of the new text
        const agentSpan = buffer[0].unreviewedRanges!.spans[0];
        const line1Start = "aaXa\n".length; // 5
        expect(agentSpan.currentFrom).toBeGreaterThanOrEqual(line1Start);
        expect(agentSpan.currentTo).toBeLessThanOrEqual(
            line1Start + "BBB".length,
        );
    });

    it("propagates user text edits to every session tracking the same file", async () => {
        await useChatStore.getState().initialize();

        const firstSessionId = getActiveSessionId();
        const firstSession =
            useChatStore.getState().sessionsById[firstSessionId]!;
        const secondSessionId = "codex-session-2";
        const firstWorkCycleId = "cycle-user-edit-1";
        const secondWorkCycleId = "cycle-user-edit-2";

        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [firstSessionId]: {
                    ...state.sessionsById[firstSessionId]!,
                    activeWorkCycleId: firstWorkCycleId,
                    visibleWorkCycleId: firstWorkCycleId,
                    actionLog: {
                        trackedFilesByWorkCycleId: {
                            [firstWorkCycleId]: {
                                "/notes/file.md": createTrackedFile(
                                    "/notes/file.md",
                                    "aaa\nbbb\nccc",
                                    "aaa\nBBB\nccc",
                                ),
                            },
                        },
                        lastRejectUndo: null,
                    },
                },
                [secondSessionId]: {
                    ...firstSession,
                    sessionId: secondSessionId,
                    historySessionId: secondSessionId,
                    activeWorkCycleId: secondWorkCycleId,
                    visibleWorkCycleId: secondWorkCycleId,
                    actionLog: {
                        trackedFilesByWorkCycleId: {
                            [secondWorkCycleId]: {
                                "/notes/file.md": createTrackedFile(
                                    "/notes/file.md",
                                    "aaa\nbbb\nccc",
                                    "aaa\nBBB\nccc",
                                ),
                            },
                        },
                        lastRejectUndo: null,
                    },
                },
            } as Record<string, AIChatSession>,
            sessionOrder: [...state.sessionOrder, secondSessionId],
        }));

        useChatStore.getState().notifyUserEditOnFile(
            "/notes/file.md",
            [
                {
                    oldFrom: 2,
                    oldTo: 2,
                    newFrom: 2,
                    newTo: 3,
                },
            ],
            "aaXa\nBBB\nccc",
        );

        const firstBuffer = getVisibleBuffer(firstSessionId);
        const secondBuffer = getVisibleBuffer(secondSessionId);

        expect(firstBuffer).toHaveLength(1);
        expect(secondBuffer).toHaveLength(1);
        expect(firstBuffer[0]).toMatchObject({
            identityKey: "/notes/file.md",
            diffBase: "aaXa\nbbb\nccc",
            currentText: "aaXa\nBBB\nccc",
        });
        expect(secondBuffer[0]).toMatchObject({
            identityKey: "/notes/file.md",
            diffBase: "aaXa\nbbb\nccc",
            currentText: "aaXa\nBBB\nccc",
        });
        expect(firstBuffer[0].unreviewedEdits.edits).toEqual([
            {
                oldStart: 1,
                oldEnd: 2,
                newStart: 1,
                newEnd: 2,
            },
        ]);
        expect(secondBuffer[0].unreviewedEdits.edits).toEqual([
            {
                oldStart: 1,
                oldEnd: 2,
                newStart: 1,
                newEnd: 2,
            },
        ]);
    });

    it("normalizes move entries to the destination path so later edits merge into one row", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-move",
            title: "Move watcher",
            kind: "move",
            status: "completed",
            target: "/vault/src/watcher-final.rs",
            summary: "Moved watcher.rs",
            diffs: [
                {
                    path: "/vault/src/watcher-final.rs",
                    previous_path: "/vault/src/watcher.rs",
                    kind: "move",
                    old_text: "old line",
                    new_text: "old line",
                },
            ],
        });

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-update-after-move",
            title: "Edit moved watcher",
            kind: "edit",
            status: "completed",
            target: "/vault/src/watcher-final.rs",
            summary: "Updated watcher-final.rs",
            diffs: [
                {
                    path: "/vault/src/watcher-final.rs",
                    kind: "update",
                    old_text: "old line",
                    new_text: "new line",
                },
            ],
        });

        const buffer = getVisibleBuffer(activeSessionId);

        expect(buffer).toHaveLength(1);
        expect(buffer[0]).toMatchObject({
            identityKey: "/vault/src/watcher-final.rs",
            originPath: "/vault/src/watcher.rs",
            path: "/vault/src/watcher-final.rs",
            previousPath: "/vault/src/watcher.rs",
            status: { kind: "modified" },
            diffBase: "old line",
            currentText: "new line",
        });
    });

    it("keeps only the visible buffer in memory when Keep All is used", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-keep-all",
            title: "Edit watcher",
            kind: "edit",
            status: "completed",
            target: "/vault/src/watcher.rs",
            summary: "Updated watcher.rs",
            diffs: [
                {
                    path: "/vault/src/watcher.rs",
                    kind: "update",
                    old_text: "old line",
                    new_text: "new line",
                },
            ],
        });

        useChatStore.getState().keepAllEditedFiles(activeSessionId);

        const session = useChatStore.getState().sessionsById[activeSessionId]!;

        // keepAllEditedFiles clears tracked files but keeps work cycle IDs
        expect(session.visibleWorkCycleId).toBeDefined();
        expect(session.activeWorkCycleId).toBeDefined();
        expect(getVisibleBuffer(activeSessionId)).toHaveLength(0);
    });

    it("keepEditedFile removes only the targeted entry and keeps other work-cycle entries intact", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        const visibleWorkCycleId = "wc-visible";
        const hiddenWorkCycleId = "wc-hidden";
        const visibleEntry = createTrackedFile(
            "/vault/visible.md",
            "before visible",
            "after visible",
        );
        const hiddenEntry = createTrackedFile(
            "/vault/hidden.md",
            "before hidden",
            "after hidden",
        );

        useChatStore.setState((state) => {
            const session = state.sessionsById[activeSessionId]!;
            let actionLog = emptyActionLogState();
            actionLog = setTrackedFilesForWorkCycle(
                actionLog,
                visibleWorkCycleId,
                {
                    [visibleEntry.identityKey]: visibleEntry,
                },
            );
            actionLog = setTrackedFilesForWorkCycle(
                actionLog,
                hiddenWorkCycleId,
                {
                    [hiddenEntry.identityKey]: hiddenEntry,
                },
            );

            return {
                sessionsById: {
                    ...state.sessionsById,
                    [activeSessionId]: {
                        ...session,
                        visibleWorkCycleId,
                        activeWorkCycleId: hiddenWorkCycleId,
                        actionLog,
                    },
                },
            };
        });

        useChatStore
            .getState()
            .keepEditedFile(activeSessionId, visibleEntry.identityKey);

        expect(getVisibleBuffer(activeSessionId)).toMatchObject([
            expect.objectContaining({
                identityKey: hiddenEntry.identityKey,
                path: hiddenEntry.path,
            }),
        ]);
        expect(
            useChatStore.getState().sessionsById[activeSessionId]?.actionLog
                ?.trackedFilesByWorkCycleId?.[visibleWorkCycleId],
        ).toBeUndefined();
        expect(
            useChatStore.getState().sessionsById[activeSessionId]?.actionLog
                ?.trackedFilesByWorkCycleId?.[hiddenWorkCycleId],
        ).toMatchObject({
            [hiddenEntry.identityKey]: expect.objectContaining({
                path: hiddenEntry.path,
            }),
        });
    });

    function getEditedBufferEntry(sessionId: string, workCycleId: string) {
        const session = useChatStore.getState().sessionsById[sessionId]!;
        expect(session.visibleWorkCycleId).toBe(workCycleId);
        const entries = getVisibleBuffer(sessionId);
        expect(entries).toHaveLength(1);
        return entries[0];
    }

    it("rejects a single edited file when the on-disk hash still matches the applied snapshot", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-reject-one",
            title: "Edit watcher",
            kind: "edit",
            status: "completed",
            target: "/vault/src/watcher.rs",
            summary: "Updated watcher.rs",
            diffs: [
                {
                    path: "/vault/src/watcher.rs",
                    kind: "update",
                    old_text: "old line",
                    new_text: "new line",
                },
            ],
        });

        const workCycleId =
            useChatStore.getState().sessionsById[activeSessionId]!
                .activeWorkCycleId!;
        const entry = getEditedBufferEntry(activeSessionId, workCycleId);

        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_get_text_file_hash") {
                return hashTextContent(entry.currentText);
            }

            if (command === "ai_restore_text_file") {
                return {
                    vault_path: "/vault",
                    kind: "upsert",
                    note: null,
                    note_id: null,
                    entry: null,
                    relative_path: "src/watcher.rs",
                    origin: "agent",
                    op_id: "agent-merged-1",
                    revision: 3,
                    content_hash: "hash-merged-line",
                    graph_revision: 1,
                };
            }

            if (
                command === "ai_save_session_history" ||
                command === "ai_prune_session_histories"
            ) {
                return undefined;
            }

            throw new Error(`Unexpected command: ${command}`);
        });

        await useChatStore
            .getState()
            .rejectEditedFile(activeSessionId, entry.identityKey);

        const session = useChatStore.getState().sessionsById[activeSessionId]!;
        // rejectEditedFile removes the tracked file but keeps work cycle IDs
        expect(session.visibleWorkCycleId).toBeDefined();
        expect(session.activeWorkCycleId).toBeDefined();
        expect(getVisibleBuffer(activeSessionId)).toHaveLength(0);
        expect(invokeMock).toHaveBeenCalledWith("ai_restore_text_file", {
            vaultPath: "/vault",
            path: "src/watcher.rs",
            previousPath: null,
            content: "old line",
        });
    });

    it("rejects an accumulated multi-turn file against the carried diffBase", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_send_message") {
                return { ...sessionPayload, status: "streaming" };
            }
            return defaultInvokeImplementation(command, args);
        });

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-accumulated-reject-a",
            title: "Edit watcher",
            kind: "edit",
            status: "completed",
            target: "/vault/src/watcher.rs",
            summary: "Updated watcher.rs",
            diffs: [
                {
                    path: "/vault/src/watcher.rs",
                    kind: "update",
                    old_text: "aaa\nbbb\nccc\nddd",
                    new_text: "aaa\nBBB\nccc\nddd",
                },
            ],
        });

        useChatStore.getState().notifyUserEditOnFile(
            "/vault/src/watcher.rs",
            [
                {
                    oldFrom: 2,
                    oldTo: 2,
                    newFrom: 2,
                    newTo: 3,
                },
            ],
            "aaXa\nBBB\nccc\nddd",
        );

        useChatStore.getState().setComposerParts(createTextParts("Next turn"));
        await useChatStore.getState().sendMessage();
        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-accumulated-reject-b",
            title: "Edit watcher again",
            kind: "edit",
            status: "completed",
            target: "/vault/src/watcher.rs",
            summary: "Updated watcher.rs again",
            diffs: [
                {
                    path: "/vault/src/watcher.rs",
                    kind: "update",
                    old_text: "aaXa\nBBB\nccc\nddd",
                    new_text: "aaXa\nBBB\nccc\nDDD",
                },
            ],
        });
        useChatStore.getState().applyMessageCompleted({
            session_id: activeSessionId,
            message_id: "assistant-accumulated-reject-b",
        });

        const entry = getVisibleBuffer(activeSessionId)[0]!;
        expectTrackedFileToMatchAccumulatedDiff(
            entry,
            "aaXa\nbbb\nccc\nddd",
            "aaXa\nBBB\nccc\nDDD",
        );
        expect(entry.reviewState).toBe("finalized");

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_send_message") {
                return { ...sessionPayload, status: "streaming" };
            }

            if (command === "ai_get_text_file_hash") {
                return hashTextContent(entry.currentText);
            }

            if (command === "ai_restore_text_file") {
                return undefined;
            }

            if (
                command === "ai_save_session_history" ||
                command === "ai_prune_session_histories"
            ) {
                return undefined;
            }

            return defaultInvokeImplementation(command, args);
        });

        await useChatStore
            .getState()
            .rejectEditedFile(activeSessionId, entry.identityKey);

        expect(getVisibleBuffer(activeSessionId)).toHaveLength(0);
        expect(invokeMock).toHaveBeenCalledWith("ai_restore_text_file", {
            vaultPath: "/vault",
            path: "src/watcher.rs",
            previousPath: null,
            content: "aaXa\nbbb\nccc\nddd",
        });
    });

    it("keeps the review tab open after rejectEditedFile resolves the last pending file", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-reject-one-review-open",
            title: "Edit watcher",
            kind: "edit",
            status: "completed",
            target: "/vault/src/watcher.rs",
            summary: "Updated watcher.rs",
            diffs: [
                {
                    path: "/vault/src/watcher.rs",
                    kind: "update",
                    old_text: "old line",
                    new_text: "new line",
                },
            ],
        });

        useEditorStore.getState().openReview(activeSessionId, {
            title: "Review Codex",
        });

        const workCycleId =
            useChatStore.getState().sessionsById[activeSessionId]!
                .activeWorkCycleId!;
        const entry = getEditedBufferEntry(activeSessionId, workCycleId);

        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_get_text_file_hash") {
                return hashTextContent(entry.currentText);
            }

            if (command === "ai_restore_text_file") {
                return undefined;
            }

            if (
                command === "ai_save_session_history" ||
                command === "ai_prune_session_histories"
            ) {
                return undefined;
            }

            throw new Error(`Unexpected command: ${command}`);
        });

        await useChatStore
            .getState()
            .rejectEditedFile(activeSessionId, entry.identityKey);

        expect(getVisibleBuffer(activeSessionId)).toHaveLength(0);
        expect(
            useEditorStore
                .getState()
                .tabs.find(
                    (tab) =>
                        isReviewTab(tab) && tab.sessionId === activeSessionId,
                ),
        ).toBeDefined();
    });

    it("skips deleting an agent-created note if the open editor content has changed", async () => {
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [
                {
                    id: "notes/new-note",
                    path: "/vault/notes/new-note.md",
                    title: "New note",
                    modified_at: 0,
                    created_at: 0,
                },
            ],
        });
        useEditorStore.setState({
            tabs: [
                {
                    id: "tab-1",
                    kind: "note",
                    noteId: "notes/new-note",
                    title: "New note",
                    content: "user edited content",
                    history: [],
                    historyIndex: 0,
                },
            ],
            activeTabId: "tab-1",
            activationHistory: ["tab-1"],
            tabNavigationHistory: ["tab-1"],
            tabNavigationIndex: 0,
        });
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-created-note",
            title: "Create note",
            kind: "write",
            status: "completed",
            target: "/vault/notes/new-note.md",
            summary: "Created new note",
            diffs: [
                {
                    path: "/vault/notes/new-note.md",
                    kind: "add",
                    old_text: null,
                    new_text: "agent content",
                },
            ],
        });

        const workCycleId =
            useChatStore.getState().sessionsById[activeSessionId]!
                .activeWorkCycleId!;
        const entry = getEditedBufferEntry(activeSessionId, workCycleId);

        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_get_text_file_hash") {
                return hashTextContent(entry.currentText);
            }

            if (
                command === "ai_save_session_history" ||
                command === "ai_prune_session_histories"
            ) {
                return undefined;
            }

            throw new Error(`Unexpected command: ${command}`);
        });

        await useChatStore
            .getState()
            .rejectEditedFile(activeSessionId, entry.identityKey);

        expect(getVisibleBuffer(activeSessionId)).toHaveLength(0);
        expect(invokeMock).not.toHaveBeenCalledWith(
            "ai_restore_text_file",
            expect.anything(),
        );
        expect(useEditorStore.getState().tabs[0]).toMatchObject({
            noteId: "notes/new-note",
            content: "user edited content",
        });
        expect(
            useChatStore.getState().sessionsById[activeSessionId]?.actionLog
                ?.lastRejectUndo,
        ).toBeNull();
    });

    it("marks a reject as conflict when the file changed after the tool completed", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-conflict",
            title: "Edit watcher",
            kind: "edit",
            status: "completed",
            target: "/vault/src/watcher.rs",
            summary: "Updated watcher.rs",
            diffs: [
                {
                    path: "/vault/src/watcher.rs",
                    kind: "update",
                    old_text: "old line",
                    new_text: "new line",
                },
            ],
        });

        const workCycleId =
            useChatStore.getState().sessionsById[activeSessionId]!
                .activeWorkCycleId!;
        const entry = getEditedBufferEntry(activeSessionId, workCycleId);

        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_get_text_file_hash") {
                return "different-hash";
            }

            if (command === "ai_restore_text_file") {
                return undefined;
            }

            if (
                command === "ai_save_session_history" ||
                command === "ai_prune_session_histories"
            ) {
                return undefined;
            }

            throw new Error(`Unexpected command: ${command}`);
        });

        await useChatStore
            .getState()
            .rejectEditedFile(activeSessionId, entry.identityKey);

        const remainingEntry = getVisibleBuffer(activeSessionId)[0] ?? null;

        expect(remainingEntry).toMatchObject({
            identityKey: entry.identityKey,
            conflictHash: "different-hash",
        });
        expect(invokeMock).not.toHaveBeenCalledWith("ai_restore_text_file", {
            vaultPath: "/vault",
            path: "/vault/src/watcher.rs",
            previousPath: null,
            content: "old line",
        });
    });

    it("waits for the applied file hash to settle before rejecting a tracked file", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-conflict-settle",
            title: "Edit watcher",
            kind: "edit",
            status: "completed",
            target: "/vault/src/watcher.rs",
            summary: "Updated watcher.rs",
            diffs: [
                {
                    path: "/vault/src/watcher.rs",
                    kind: "update",
                    old_text: "old line",
                    new_text: "new line",
                },
            ],
        });

        const workCycleId =
            useChatStore.getState().sessionsById[activeSessionId]!
                .activeWorkCycleId!;
        const entry = getEditedBufferEntry(activeSessionId, workCycleId);
        const oldHash = hashTextContent(entry.diffBase);
        const appliedHash = hashTextContent(entry.currentText);
        let hashCalls = 0;

        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_get_text_file_hash") {
                hashCalls += 1;
                return hashCalls === 1 ? oldHash : appliedHash;
            }

            if (command === "ai_restore_text_file") {
                return undefined;
            }

            if (
                command === "ai_save_session_history" ||
                command === "ai_prune_session_histories"
            ) {
                return undefined;
            }

            throw new Error(`Unexpected command: ${command}`);
        });

        vi.useFakeTimers();
        try {
            const rejectPromise = useChatStore
                .getState()
                .rejectEditedFile(activeSessionId, entry.identityKey);
            await vi.advanceTimersByTimeAsync(1000);
            await rejectPromise;
        } finally {
            vi.useRealTimers();
        }

        expect(getVisibleBuffer(activeSessionId)).toHaveLength(0);
        expect(hashCalls).toBeGreaterThan(1);
        expect(invokeMock).toHaveBeenCalledWith("ai_restore_text_file", {
            vaultPath: "/vault",
            path: "src/watcher.rs",
            previousPath: null,
            content: "old line",
        });
    });

    it("marks move rejects as conflict when the original path has been reused", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-move-conflict",
            title: "Move watcher",
            kind: "move",
            status: "completed",
            target: "/vault/src/watcher-final.rs",
            summary: "Moved watcher.rs",
            diffs: [
                {
                    path: "/vault/src/watcher-final.rs",
                    previous_path: "/vault/src/watcher.rs",
                    kind: "move",
                    old_text: "same content",
                    new_text: "same content",
                },
            ],
        });

        const workCycleId =
            useChatStore.getState().sessionsById[activeSessionId]!
                .activeWorkCycleId!;
        const entry = getEditedBufferEntry(activeSessionId, workCycleId);

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_get_text_file_hash") {
                const path =
                    typeof args === "object" && args !== null && "path" in args
                        ? String(args.path)
                        : "";
                return path === "src/watcher-final.rs"
                    ? hashTextContent(entry.currentText)
                    : "origin-reused-hash";
            }

            if (command === "ai_restore_text_file") {
                return undefined;
            }

            if (
                command === "ai_save_session_history" ||
                command === "ai_prune_session_histories"
            ) {
                return undefined;
            }

            throw new Error(`Unexpected command: ${command}`);
        });

        await useChatStore
            .getState()
            .rejectEditedFile(activeSessionId, entry.identityKey);

        const remainingEntry = getVisibleBuffer(activeSessionId)[0] ?? null;

        expect(remainingEntry).toMatchObject({
            identityKey: entry.identityKey,
            conflictHash: "origin-reused-hash",
        });
        expect(invokeMock).not.toHaveBeenCalledWith("ai_restore_text_file", {
            vaultPath: "/vault",
            path: "/vault/src/watcher-final.rs",
            previousPath: "/vault/src/watcher.rs",
            content: "same content",
        });
    });

    it("clears stale conflictHash when a new diff arrives for the same tracked file", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-conflict-repro-1",
            title: "Edit watcher",
            kind: "edit",
            status: "completed",
            target: "/vault/src/watcher.rs",
            summary: "Updated watcher.rs",
            diffs: [
                {
                    path: "/vault/src/watcher.rs",
                    kind: "update",
                    old_text: "old line",
                    new_text: "new line",
                },
            ],
        });

        const workCycleId =
            useChatStore.getState().sessionsById[activeSessionId]!
                .activeWorkCycleId!;
        const entry = getEditedBufferEntry(activeSessionId, workCycleId);

        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_get_text_file_hash") {
                return "different-hash";
            }

            if (
                command === "ai_save_session_history" ||
                command === "ai_prune_session_histories"
            ) {
                return undefined;
            }

            throw new Error(`Unexpected command: ${command}`);
        });

        await useChatStore
            .getState()
            .rejectEditedFile(activeSessionId, entry.identityKey);

        expect(getVisibleBuffer(activeSessionId)[0]?.conflictHash).toBe(
            "different-hash",
        );

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-conflict-repro-2",
            title: "Edit watcher again",
            kind: "edit",
            status: "completed",
            target: "/vault/src/watcher.rs",
            summary: "Updated watcher.rs again",
            diffs: [
                {
                    path: "/vault/src/watcher.rs",
                    kind: "update",
                    old_text: "new line",
                    new_text: "newer line",
                },
            ],
        });

        expect(getVisibleBuffer(activeSessionId)[0]?.conflictHash).toBeNull();
    });

    it("reconciles tracked note content from the persisted vault change", async () => {
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [
                {
                    id: "notes/file",
                    path: "/vault/notes/file.md",
                    title: "file",
                    created_at: 1,
                    modified_at: 1,
                },
            ],
        });
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        const authoritativeText = "before\nagent line\nafter";
        const authoritativeHash = hashTextContent(authoritativeText);

        invokeMock.mockImplementation(async (command) => {
            if (command === "read_note") {
                return {
                    title: "file",
                    content: authoritativeText,
                };
            }

            if (
                command === "ai_save_session_history" ||
                command === "ai_prune_session_histories"
            ) {
                return undefined;
            }

            throw new Error(`Unexpected command: ${command}`);
        });

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-reconcile-note",
            title: "Edit note",
            kind: "edit",
            status: "completed",
            target: "/vault/notes/file.md",
            summary: "Updated file.md",
            diffs: [
                {
                    path: "/vault/notes/file.md",
                    kind: "update",
                    old_text: "before\nold line\nafter",
                    new_text: "agent line",
                },
            ],
        });

        await useChatStore.getState().reconcileTrackedFilesFromVaultChange({
            vault_path: "/vault",
            kind: "upsert",
            note: {
                id: "notes/file",
                path: "/vault/notes/file.md",
                title: "file",
                created_at: 1,
                modified_at: 1,
            },
            note_id: "notes/file",
            entry: null,
            relative_path: null,
            origin: "agent",
            op_id: "agent-op-1",
            revision: 1,
            content_hash: authoritativeHash,
            graph_revision: 1,
        });

        expect(getVisibleBuffer(activeSessionId)).toMatchObject([
            {
                identityKey: "/vault/notes/file.md",
                currentText: authoritativeText,
                diffBase: "before\nold line\nafter",
            },
        ]);
    });

    it("rejectAllEditedFiles uses the reconciled vault-change snapshot for markdown notes", async () => {
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [
                {
                    id: "notes/file",
                    path: "/vault/notes/file.md",
                    title: "file",
                    created_at: 1,
                    modified_at: 1,
                },
            ],
        });
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        const authoritativeText = "before\nagent line\nafter";
        const authoritativeHash = hashTextContent(authoritativeText);

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-reject-all-note-reconcile",
            title: "Edit note",
            kind: "edit",
            status: "completed",
            target: "/vault/notes/file.md",
            summary: "Updated file.md",
            diffs: [
                {
                    path: "/vault/notes/file.md",
                    kind: "update",
                    old_text: "before\nold line\nafter",
                    new_text: "agent line",
                },
            ],
        });

        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_get_text_file_hash") {
                return authoritativeHash;
            }

            if (command === "read_note") {
                return {
                    title: "file",
                    content: authoritativeText,
                };
            }

            if (command === "ai_restore_text_file") {
                return undefined;
            }

            if (
                command === "ai_save_session_history" ||
                command === "ai_prune_session_histories"
            ) {
                return undefined;
            }

            throw new Error(`Unexpected command: ${command}`);
        });

        await useChatStore.getState().reconcileTrackedFilesFromVaultChange({
            vault_path: "/vault",
            kind: "upsert",
            note: {
                id: "notes/file",
                path: "/vault/notes/file.md",
                title: "file",
                created_at: 1,
                modified_at: 1,
            },
            note_id: "notes/file",
            entry: null,
            relative_path: null,
            origin: "agent",
            op_id: "agent-op-2",
            revision: 2,
            content_hash: authoritativeHash,
            graph_revision: 1,
        });

        await useChatStore.getState().rejectAllEditedFiles(activeSessionId);

        expect(getVisibleBuffer(activeSessionId)).toHaveLength(0);
        expect(invokeMock).toHaveBeenCalledWith("ai_restore_text_file", {
            vaultPath: "/vault",
            path: "notes/file.md",
            previousPath: null,
            content: "before\nold line\nafter",
        });
    });

    it("rejects all safe entries and leaves conflicting rows visible", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-safe",
            title: "Edit watcher",
            kind: "edit",
            status: "completed",
            target: "/vault/src/watcher.rs",
            summary: "Updated watcher.rs",
            diffs: [
                {
                    path: "/vault/src/watcher.rs",
                    kind: "update",
                    old_text: "old line",
                    new_text: "new line",
                },
            ],
        });

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-conflict-all",
            title: "Edit parser",
            kind: "edit",
            status: "completed",
            target: "/vault/src/parser.rs",
            summary: "Updated parser.rs",
            diffs: [
                {
                    path: "/vault/src/parser.rs",
                    kind: "update",
                    old_text: "old parser",
                    new_text: "new parser",
                },
            ],
        });

        const workCycleId =
            useChatStore.getState().sessionsById[activeSessionId]!
                .activeWorkCycleId!;
        const entries = getVisibleBuffer(activeSessionId);
        const safeEntry = entries.find(
            (entry) => entry.path === "/vault/src/watcher.rs",
        )!;

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_get_text_file_hash") {
                const path =
                    typeof args === "object" && args !== null && "path" in args
                        ? String(args.path)
                        : "";
                return path === "src/watcher.rs"
                    ? hashTextContent(safeEntry.currentText)
                    : "different-hash";
            }

            if (command === "ai_restore_text_file") {
                return undefined;
            }

            if (
                command === "ai_save_session_history" ||
                command === "ai_prune_session_histories"
            ) {
                return undefined;
            }

            throw new Error(`Unexpected command: ${command}`);
        });

        await useChatStore.getState().rejectAllEditedFiles(activeSessionId);

        const session = useChatStore.getState().sessionsById[activeSessionId]!;
        const remainingEntries = getVisibleBuffer(activeSessionId);

        expect(remainingEntries).toHaveLength(1);
        expect(remainingEntries[0]).toMatchObject({
            path: "/vault/src/parser.rs",
            conflictHash: "different-hash",
        });
        expect(session.visibleWorkCycleId).toBe(workCycleId);
        expect(invokeMock).toHaveBeenCalledWith("ai_restore_text_file", {
            vaultPath: "/vault",
            path: "src/watcher.rs",
            previousPath: null,
            content: "old line",
        });
    });

    it("clears tracking without deleting when rejectAll hits an agent-created note edited in the editor", async () => {
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [
                {
                    id: "notes/new-note",
                    path: "/vault/notes/new-note.md",
                    title: "New note",
                    modified_at: 0,
                    created_at: 0,
                },
            ],
        });
        useEditorStore.setState({
            tabs: [
                {
                    id: "tab-1",
                    kind: "note",
                    noteId: "notes/new-note",
                    title: "New note",
                    content: "user edited content",
                    history: [],
                    historyIndex: 0,
                },
            ],
            activeTabId: "tab-1",
            activationHistory: ["tab-1"],
            tabNavigationHistory: ["tab-1"],
            tabNavigationIndex: 0,
        });
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-created-note-bulk",
            title: "Create note",
            kind: "write",
            status: "completed",
            target: "/vault/notes/new-note.md",
            summary: "Created new note",
            diffs: [
                {
                    path: "/vault/notes/new-note.md",
                    kind: "add",
                    old_text: null,
                    new_text: "agent content",
                },
            ],
        });

        const workCycleId =
            useChatStore.getState().sessionsById[activeSessionId]!
                .activeWorkCycleId!;
        const entry = getEditedBufferEntry(activeSessionId, workCycleId);

        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_get_text_file_hash") {
                return hashTextContent(entry.currentText);
            }

            if (
                command === "ai_save_session_history" ||
                command === "ai_prune_session_histories"
            ) {
                return undefined;
            }

            throw new Error(`Unexpected command: ${command}`);
        });

        await useChatStore.getState().rejectAllEditedFiles(activeSessionId);

        expect(getVisibleBuffer(activeSessionId)).toHaveLength(0);
        expect(invokeMock).not.toHaveBeenCalledWith(
            "ai_restore_text_file",
            expect.anything(),
        );
        expect(
            useChatStore.getState().sessionsById[activeSessionId]?.actionLog
                ?.lastRejectUndo,
        ).toBeNull();
    });

    it("keeps the review tab open after rejectAll resolves the last pending file", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-reject-all-review-open",
            title: "Edit watcher",
            kind: "edit",
            status: "completed",
            target: "/vault/src/watcher.rs",
            summary: "Updated watcher.rs",
            diffs: [
                {
                    path: "/vault/src/watcher.rs",
                    kind: "update",
                    old_text: "old line",
                    new_text: "new line",
                },
            ],
        });

        useEditorStore.getState().openReview(activeSessionId, {
            title: "Review Codex",
        });

        const entry = getVisibleBuffer(activeSessionId)[0]!;

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_get_text_file_hash") {
                const path =
                    typeof args === "object" && args !== null && "path" in args
                        ? String(args.path)
                        : "";
                return path === "src/watcher.rs"
                    ? hashTextContent(entry.currentText)
                    : null;
            }

            if (command === "ai_restore_text_file") {
                return undefined;
            }

            if (
                command === "ai_save_session_history" ||
                command === "ai_prune_session_histories"
            ) {
                return undefined;
            }

            throw new Error(`Unexpected command: ${command}`);
        });

        await useChatStore.getState().rejectAllEditedFiles(activeSessionId);

        expect(getVisibleBuffer(activeSessionId)).toHaveLength(0);
        expect(
            useEditorStore
                .getState()
                .tabs.find(
                    (tab) =>
                        isReviewTab(tab) && tab.sessionId === activeSessionId,
                ),
        ).toBeDefined();
    });

    it("consolidates successful rejects before a later rejectAll failure", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-partial-safe",
            title: "Edit watcher",
            kind: "edit",
            status: "completed",
            target: "/vault/src/watcher.rs",
            summary: "Updated watcher.rs",
            diffs: [
                {
                    path: "/vault/src/watcher.rs",
                    kind: "update",
                    old_text: "old line",
                    new_text: "new line",
                },
            ],
        });

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-partial-fail",
            title: "Edit parser",
            kind: "edit",
            status: "completed",
            target: "/vault/src/parser.rs",
            summary: "Updated parser.rs",
            diffs: [
                {
                    path: "/vault/src/parser.rs",
                    kind: "update",
                    old_text: "old parser",
                    new_text: "new parser",
                },
            ],
        });

        const workCycleId =
            useChatStore.getState().sessionsById[activeSessionId]!
                .activeWorkCycleId!;
        const entries = getVisibleBuffer(activeSessionId);
        const watcherEntry = entries.find(
            (entry) => entry.path === "/vault/src/watcher.rs",
        )!;
        const parserEntry = entries.find(
            (entry) => entry.path === "/vault/src/parser.rs",
        )!;

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_get_text_file_hash") {
                const path =
                    typeof args === "object" && args !== null && "path" in args
                        ? String(args.path)
                        : "";
                if (path === "src/watcher.rs") {
                    return hashTextContent(watcherEntry.currentText);
                }
                if (path === "src/parser.rs") {
                    return hashTextContent(parserEntry.currentText);
                }
                return null;
            }

            if (command === "ai_restore_text_file") {
                const path =
                    typeof args === "object" && args !== null && "path" in args
                        ? String(args.path)
                        : "";
                if (path === "src/parser.rs") {
                    throw new Error("disk failure");
                }
                return undefined;
            }

            if (
                command === "ai_save_session_history" ||
                command === "ai_prune_session_histories"
            ) {
                return undefined;
            }

            throw new Error(`Unexpected command: ${command}`);
        });

        await useChatStore.getState().rejectAllEditedFiles(activeSessionId);

        const session = useChatStore.getState().sessionsById[activeSessionId]!;
        const remainingEntries = getVisibleBuffer(activeSessionId);

        expect(session.visibleWorkCycleId).toBe(workCycleId);
        expect(remainingEntries).toHaveLength(1);
        expect(remainingEntries[0]).toMatchObject({
            path: "/vault/src/parser.rs",
            currentText: "new parser",
        });
        expect(session.actionLog?.lastRejectUndo?.snapshots).toMatchObject({
            "/vault/src/watcher.rs": expect.objectContaining({
                path: "/vault/src/watcher.rs",
                currentText: "new line",
            }),
        });
        expect(
            session.actionLog?.lastRejectUndo?.snapshots?.[
                "/vault/src/parser.rs"
            ],
        ).toBeUndefined();
    });

    it("keeps only failed snapshots in undoLastReject after a partial restore", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-undo-partial-a",
            title: "Edit watcher",
            kind: "edit",
            status: "completed",
            target: "/vault/src/watcher.rs",
            summary: "Updated watcher.rs",
            diffs: [
                {
                    path: "/vault/src/watcher.rs",
                    kind: "update",
                    old_text: "old line",
                    new_text: "new line",
                },
            ],
        });

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-undo-partial-b",
            title: "Edit parser",
            kind: "edit",
            status: "completed",
            target: "/vault/src/parser.rs",
            summary: "Updated parser.rs",
            diffs: [
                {
                    path: "/vault/src/parser.rs",
                    kind: "update",
                    old_text: "old parser",
                    new_text: "new parser",
                },
            ],
        });

        const entries = getVisibleBuffer(activeSessionId);
        const watcherEntry = entries.find(
            (entry) => entry.path === "/vault/src/watcher.rs",
        )!;
        const parserEntry = entries.find(
            (entry) => entry.path === "/vault/src/parser.rs",
        )!;

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_get_text_file_hash") {
                const path =
                    typeof args === "object" && args !== null && "path" in args
                        ? String(args.path)
                        : "";
                if (path === "src/watcher.rs") {
                    return hashTextContent(watcherEntry.currentText);
                }
                if (path === "src/parser.rs") {
                    return hashTextContent(parserEntry.currentText);
                }
                return null;
            }

            if (command === "ai_restore_text_file") {
                return undefined;
            }

            if (
                command === "ai_save_session_history" ||
                command === "ai_prune_session_histories"
            ) {
                return undefined;
            }

            throw new Error(`Unexpected command: ${command}`);
        });

        await useChatStore.getState().rejectAllEditedFiles(activeSessionId);
        expect(getVisibleBuffer(activeSessionId)).toHaveLength(0);

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_get_text_file_hash") {
                const path =
                    typeof args === "object" && args !== null && "path" in args
                        ? String(args.path)
                        : "";
                if (path === "src/watcher.rs") {
                    return hashTextContent("old line");
                }
                if (path === "src/parser.rs") {
                    return hashTextContent("old parser");
                }
                return null;
            }

            if (command === "ai_restore_text_file") {
                const path =
                    typeof args === "object" && args !== null && "path" in args
                        ? String(args.path)
                        : "";
                if (path === "src/parser.rs") {
                    throw new Error("undo failure");
                }
                return undefined;
            }

            if (
                command === "ai_save_session_history" ||
                command === "ai_prune_session_histories"
            ) {
                return undefined;
            }

            throw new Error(`Unexpected command: ${command}`);
        });

        await useChatStore.getState().undoLastReject(activeSessionId);

        const session = useChatStore.getState().sessionsById[activeSessionId]!;
        const remainingEntries = getVisibleBuffer(activeSessionId);

        expect(remainingEntries).toHaveLength(1);
        expect(remainingEntries[0]).toMatchObject({
            path: "/vault/src/watcher.rs",
            currentText: "new line",
        });
        expect(session.actionLog?.lastRejectUndo?.snapshots).toMatchObject({
            "/vault/src/parser.rs": expect.objectContaining({
                path: "/vault/src/parser.rs",
                currentText: "new parser",
            }),
        });
        expect(
            session.actionLog?.lastRejectUndo?.snapshots?.[
                "/vault/src/watcher.rs"
            ],
        ).toBeUndefined();
    });

    it("upserts status events as system messages and updates them by event id", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyStatusEvent({
            session_id: activeSessionId,
            event_id: "neverwrite:status:item:plan-1",
            kind: "item_activity",
            status: "in_progress",
            title: "Updating plan",
            detail: "Drafting next steps",
            emphasis: "neutral",
        });

        useChatStore.getState().applyStatusEvent({
            session_id: activeSessionId,
            event_id: "neverwrite:status:item:plan-1",
            kind: "item_activity",
            status: "completed",
            title: "Updating plan",
            detail: "Plan ready",
            emphasis: "neutral",
        });

        const session = useChatStore.getState().sessionsById[activeSessionId]!;
        const statusMessages = session.messages.filter(
            (message) => message.kind === "status",
        );

        expect(statusMessages).toHaveLength(1);
        expect(statusMessages[0]).toMatchObject({
            id: "status:neverwrite:status:item:plan-1",
            role: "system",
            kind: "status",
            title: "Updating plan",
            content: "Plan ready",
            meta: {
                status_event: "item_activity",
                status: "completed",
                emphasis: "neutral",
            },
        });
    });

    it("retains file-backed image references without treating them as image data", async () => {
        await useChatStore.getState().initialize();
        const sessionId = getActiveSessionId();
        useChatStore.getState().applyImageGeneration({
            session_id: sessionId, image_id: "image-file", status: "completed", title: "Generated image", file_id: "file-123",
        });
        expect(useChatStore.getState().sessionsById[sessionId]!.messages.find((message) => message.id === "image:image-file")?.meta)
            .toMatchObject({ image_file_id: "file-123", result: null, image_path: null });
    });

    it("retires a permission when its tool ends while preserving other pending requests", async () => {
        await useChatStore.getState().initialize();
        const sessionId = getActiveSessionId();
        for (const id of ["tool-1", "tool-2"]) {
            useChatStore.getState().applyPermissionRequest({
                session_id: sessionId, request_id: id, tool_call_id: id, title: "Approval", target: null, options: [], diffs: [],
            });
        }
        const finish = (id: string) => useChatStore.getState().applyToolActivity({
            session_id: sessionId, tool_call_id: id, title: "Approval", kind: "other", status: "failed", summary: "Request abandoned", diffs: [],
        });
        finish("tool-1");
        let session = useChatStore.getState().sessionsById[sessionId]!;
        expect(session.messages.find((message) => message.permissionRequestId === "tool-1")?.meta?.status).toBe("cancelled");
        expect(session.messages.find((message) => message.permissionRequestId === "tool-2")?.meta?.status).toBe("pending");
        expect(session.status).toBe("waiting_permission");
        finish("tool-2");
        session = useChatStore.getState().sessionsById[sessionId]!;
        expect(session.status).toBe("streaming");
    });

    it("upserts generated images as assistant image messages", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyImageGeneration({
            session_id: activeSessionId,
            image_id: "neverwrite:image:ig-1",
            status: "in_progress",
            title: "Generating image",
        });

        useChatStore.getState().applyImageGeneration({
            session_id: activeSessionId,
            image_id: "neverwrite:image:ig-1",
            status: "completed",
            title: "Generated image",
            path: "/Users/test/.codex/generated_images/session/ig_1.png",
            mime_type: "image/png",
            revised_prompt: "A tiny blue square",
            result: "Zm9v",
        });

        const session = useChatStore.getState().sessionsById[activeSessionId]!;
        const imageMessages = session.messages.filter(
            (message) => message.kind === "image",
        );

        expect(imageMessages).toHaveLength(1);
        expect(imageMessages[0]).toMatchObject({
            id: "image:neverwrite:image:ig-1",
            role: "assistant",
            kind: "image",
            title: "Generated image",
            content: "Generated image",
            inProgress: false,
            meta: {
                image_status: "completed",
                image_path:
                    "/Users/test/.codex/generated_images/session/ig_1.png",
                image_mime_type: "image/png",
                revised_prompt: "A tiny blue square",
                result: "Zm9v",
            },
        });
    });

    it("tracks token usage outside the transcript and clears it when the model changes", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        const session = useChatStore.getState().sessionsById[activeSessionId]!;

        useChatStore.getState().applyTokenUsage({
            session_id: activeSessionId,
            used: 136_000,
            size: 272_000,
            cost: {
                amount: 0.0421,
                currency: "USD",
            },
        });

        expect(
            useChatStore.getState().tokenUsageBySessionId[activeSessionId],
        ).toMatchObject({
            session_id: activeSessionId,
            used: 136_000,
            size: 272_000,
            cost: {
                amount: 0.0421,
                currency: "USD",
            },
        });
        expect(
            useChatStore
                .getState()
                .sessionsById[activeSessionId]?.messages.filter(
                    (message) => message.kind === "status",
                ),
        ).toHaveLength(0);

        useChatStore.getState().upsertSession({
            ...session,
            modelId: "wide-model",
        });

        expect(
            useChatStore.getState().tokenUsageBySessionId[activeSessionId],
        ).toBeUndefined();
    });

    it("upserts plan updates into a single live plan message", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyPlanUpdate({
            session_id: activeSessionId,
            plan_id: "plan-1",
            title: "Plan de ejecución",
            detail: "Resumen breve del trabajo pendiente.",
            entries: [
                {
                    content: "Inspect current chat state",
                    priority: "medium",
                    status: "in_progress",
                },
                {
                    content: "Render the plan UI",
                    priority: "medium",
                    status: "pending",
                },
            ],
        });

        useChatStore.getState().applyPlanUpdate({
            session_id: activeSessionId,
            plan_id: "plan-1",
            title: "Plan de ejecución",
            detail: "Resumen breve del trabajo pendiente.",
            entries: [
                {
                    content: "Inspect current chat state",
                    priority: "medium",
                    status: "completed",
                },
                {
                    content: "Render the plan UI",
                    priority: "medium",
                    status: "in_progress",
                },
            ],
        });

        const session = useChatStore.getState().sessionsById[activeSessionId]!;
        const planMessages = session.messages.filter(
            (message) => message.kind === "plan",
        );

        expect(planMessages).toHaveLength(1);
        expect(planMessages[0]).toMatchObject({
            id: "plan:plan-1",
            kind: "plan",
            title: "Plan de ejecución",
            planDetail: "Resumen breve del trabajo pendiente.",
            meta: {
                status: "in_progress",
                completed_count: 1,
                total_count: 2,
            },
        });
        expect(planMessages[0].planEntries).toEqual([
            {
                content: "Inspect current chat state",
                priority: "medium",
                status: "completed",
            },
            {
                content: "Render the plan UI",
                priority: "medium",
                status: "in_progress",
            },
        ]);
    });

    it("tracks user input requests and resumes streaming after responding", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyUserInputRequest({
            session_id: activeSessionId,
            request_id: "input-1",
            title: "Need more detail",
            questions: [
                {
                    id: "scope",
                    header: "Scope",
                    question: "Which option should I use?",
                    is_other: true,
                    is_secret: false,
                    options: [
                        {
                            label: "Safe",
                            value: "safe",
                            description: "Conservative option",
                        },
                    ],
                },
            ],
        });

        let session = useChatStore.getState().sessionsById[activeSessionId]!;
        expect(session.status).toBe("waiting_user_input");
        expect(session.messages.at(-1)).toMatchObject({
            id: "user-input:input-1",
            kind: "user_input_request",
            userInputRequestId: "input-1",
        });

        await useChatStore
            .getState()
            .respondUserInput("input-1", { scope: ["Safe"] });

        session = useChatStore.getState().sessionsById[activeSessionId]!;
        expect(session.status).toBe("streaming");
        expect(session.messages.at(-1)?.meta).toMatchObject({
            status: "resolved",
            answered: true,
        });
    });

    it("sends Claude user input responses to the backend when the runtime supports user input", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_respond_user_input") {
                const input =
                    typeof args === "object" && args !== null && "input" in args
                        ? (
                              args as {
                                  input?: {
                                      session_id?: string;
                                      request_id?: string;
                                      answers?: Record<string, string[]>;
                                      action?: string;
                                  };
                              }
                          ).input
                        : undefined;

                expect(input).toMatchObject({
                    session_id: activeSessionId,
                    request_id: "input-claude-1",
                    answers: { scope: ["Safe"] },
                    action: "accept",
                });
                return {
                    ...sessionPayload,
                    runtime_id: "claude-acp",
                    status: "streaming" as const,
                    models: [],
                    modes: [],
                    config_options: [],
                };
            }

            return defaultInvokeImplementation(command, args);
        });

        useChatStore.setState((state) => ({
            runtimes: [
                {
                    runtime: {
                        id: "claude-acp",
                        name: "Claude ACP",
                        description: "Claude runtime",
                        capabilities: [
                            "attachments",
                            "permissions",
                            "user_input",
                        ],
                    },
                    models: [],
                    modes: [],
                    configOptions: [],
                },
            ],
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    runtimeId: "claude-acp",
                },
            },
        }));

        useChatStore.getState().applyUserInputRequest({
            session_id: activeSessionId,
            request_id: "input-claude-1",
            title: "Need more detail",
            questions: [
                {
                    id: "scope",
                    header: "Scope",
                    question: "Which option should I use?",
                    is_other: true,
                    is_secret: false,
                    options: [
                        {
                            label: "Safe",
                            value: "safe",
                            description: "Conservative option",
                        },
                    ],
                },
            ],
        });

        await useChatStore
            .getState()
            .respondUserInput("input-claude-1", { scope: ["Safe"] });

        const session = useChatStore.getState().sessionsById[activeSessionId]!;
        expect(session.status).toBe("streaming");
        expect(session.messages.at(-1)?.meta).toMatchObject({
            status: "resolved",
            answered: true,
            action: "accept",
        });
        expect(session.messages.at(-1)).toMatchObject({
            kind: "user_input_request",
            userInputRequestId: "input-claude-1",
        });
        expect(
            invokeMock.mock.calls.some(
                ([command]) => command === "ai_respond_user_input",
            ),
        ).toBe(true);
    });

    it("marks cancelled user input requests as resolved without answers", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_respond_user_input") {
                const input =
                    typeof args === "object" && args !== null && "input" in args
                        ? (
                              args as {
                                  input?: {
                                      answers?: Record<string, string[]>;
                                      action?: string;
                                  };
                              }
                          ).input
                        : undefined;

                expect(input?.answers).toEqual({});
                expect(input?.action).toBe("cancel");
                return {
                    ...sessionPayload,
                    status: "streaming" as const,
                };
            }

            return defaultInvokeImplementation(command, args);
        });

        useChatStore.getState().applyUserInputRequest({
            session_id: activeSessionId,
            request_id: "input-cancel-1",
            title: "Need more detail",
            questions: [
                {
                    id: "scope",
                    header: "Scope",
                    question: "Which option should I use?",
                    is_other: true,
                    is_secret: false,
                    options: [
                        {
                            label: "Safe",
                            value: "safe",
                            description: "Conservative option",
                        },
                    ],
                },
            ],
        });

        await useChatStore
            .getState()
            .respondUserInput("input-cancel-1", {}, activeSessionId, "cancel");

        const session = useChatStore.getState().sessionsById[activeSessionId]!;
        expect(session.status).toBe("streaming");
        expect(session.messages.at(-1)?.meta).toMatchObject({
            status: "resolved",
            answered: false,
            action: "cancel",
        });
    });

    it("marks user input requests as errored when the backend response fails", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_respond_user_input") {
                throw new Error("input waiter closed");
            }

            return defaultInvokeImplementation(command, args);
        });

        useChatStore.getState().applyUserInputRequest({
            session_id: activeSessionId,
            request_id: "input-fail-1",
            title: "Need more detail",
            questions: [
                {
                    id: "scope",
                    header: "Scope",
                    question: "Which option should I use?",
                    is_other: true,
                    is_secret: false,
                    options: [
                        {
                            label: "Safe",
                            value: "safe",
                            description: "Conservative option",
                        },
                    ],
                },
            ],
        });

        await useChatStore
            .getState()
            .respondUserInput("input-fail-1", { scope: ["Safe"] });

        const session = useChatStore.getState().sessionsById[activeSessionId]!;
        expect(session.status).toBe("waiting_user_input");
        expect(session.messages.at(-2)?.meta).toMatchObject({
            status: "error",
            answered: false,
            action: "accept",
        });
        expect(session.messages.at(-1)).toMatchObject({
            kind: "error",
            content: "input waiter closed",
        });
    });

    it("tracks URL elicitation requests and opens URLs explicitly", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyUrlElicitationRequest({
            session_id: activeSessionId,
            request_id: "url-1",
            elicitation_id: "elicitation-1",
            title: "Authorize access",
            url: "https://example.com/auth",
            status: "pending",
            scope: "session",
            runtime_session_id: "runtime-session-1",
            tool_call_id: "tool-1",
        });

        let session = useChatStore.getState().sessionsById[activeSessionId]!;
        expect(session.status).toBe("waiting_user_input");
        expect(session.messages.at(-1)).toMatchObject({
            id: "url-elicitation:url-1",
            kind: "url_elicitation_request",
            urlElicitationRequestId: "url-1",
            urlElicitationId: "elicitation-1",
            urlElicitationUrl: "https://example.com/auth",
            meta: {
                status: "pending",
                toolCallId: "tool-1",
            },
        });

        await useChatStore.getState().openUrlElicitation("url-1");

        expect(openUrlMock).toHaveBeenCalledWith("https://example.com/auth");
        session = useChatStore.getState().sessionsById[activeSessionId]!;
        expect(session.messages.at(-1)?.meta).toMatchObject({
            status: "pending",
            opened: true,
        });
    });

    it("does not downgrade URL elicitations completed while Open is in flight", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        let resolveOpen!: () => void;
        openUrlMock.mockImplementation(
            () =>
                new Promise<void>((resolve) => {
                    resolveOpen = resolve;
                }),
        );

        useChatStore.getState().applyUrlElicitationRequest({
            session_id: activeSessionId,
            request_id: "url-open-race-1",
            elicitation_id: "elicitation-open-race-1",
            title: "Authorize access",
            url: "https://example.com/auth",
            status: "pending",
        });

        const openPromise = useChatStore
            .getState()
            .openUrlElicitation("url-open-race-1");
        useChatStore.getState().applyUrlElicitationRequest({
            session_id: activeSessionId,
            request_id: "url-open-race-1",
            elicitation_id: "elicitation-open-race-1",
            title: "Authorize access",
            url: "https://example.com/auth",
            status: "completed",
        });
        resolveOpen();
        await openPromise;

        const session = useChatStore.getState().sessionsById[activeSessionId]!;
        expect(session.messages.at(-1)?.meta).toMatchObject({
            status: "completed",
            completedByRuntime: true,
        });
    });

    it("responds to URL elicitation completion and cancellation", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        const commands: unknown[] = [];
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_respond_url_elicitation") {
                commands.push(args);
                return {
                    ...sessionPayload,
                    status: "streaming" as const,
                };
            }

            return defaultInvokeImplementation(command, args);
        });

        useChatStore.getState().applyUrlElicitationRequest({
            session_id: activeSessionId,
            request_id: "url-complete-1",
            elicitation_id: "elicitation-complete-1",
            title: "Authorize access",
            url: "https://example.com/auth",
            status: "pending",
        });

        await useChatStore
            .getState()
            .respondUrlElicitation("url-complete-1", "complete");

        let session = useChatStore.getState().sessionsById[activeSessionId]!;
        expect(session.status).toBe("streaming");
        expect(session.messages.at(-1)?.meta).toMatchObject({
            status: "completed",
            action: "complete",
        });
        expect(commands[0]).toMatchObject({
            input: {
                session_id: activeSessionId,
                request_id: "url-complete-1",
                action: "complete",
            },
        });

        useChatStore.getState().applyUrlElicitationRequest({
            session_id: activeSessionId,
            request_id: "url-cancel-1",
            elicitation_id: "elicitation-cancel-1",
            title: "Authorize access",
            url: "https://example.com/auth",
            status: "pending",
        });

        await useChatStore
            .getState()
            .respondUrlElicitation("url-cancel-1", "cancel");

        session = useChatStore.getState().sessionsById[activeSessionId]!;
        expect(session.messages.at(-1)?.meta).toMatchObject({
            status: "cancelled",
            action: "cancel",
        });
        expect(commands[1]).toMatchObject({
            input: {
                request_id: "url-cancel-1",
                action: "cancel",
            },
        });
    });

    it("marks URL elicitation completed from backend notifications", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyUrlElicitationRequest({
            session_id: activeSessionId,
            request_id: "url-1",
            elicitation_id: "elicitation-1",
            title: "Authorize access",
            url: "https://example.com/auth",
            status: "pending",
        });
        useChatStore.getState().applyUrlElicitationRequest({
            session_id: activeSessionId,
            request_id: "url-1",
            elicitation_id: "elicitation-1",
            title: "Authorize access",
            url: "https://example.com/auth",
            status: "completed",
        });

        const session = useChatStore.getState().sessionsById[activeSessionId]!;
        expect(session.messages.at(-1)).toMatchObject({
            kind: "url_elicitation_request",
            urlElicitationUrl: "https://example.com/auth",
            meta: {
                status: "completed",
                completedByRuntime: true,
            },
        });
    });

    it("keeps URL elicitation completed when backend completion wins the response race", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_respond_url_elicitation") {
                useChatStore.getState().applyUrlElicitationRequest({
                    session_id: activeSessionId,
                    request_id: "url-race-1",
                    elicitation_id: "elicitation-race-1",
                    title: "Authorize access",
                    url: "https://example.com/auth",
                    status: "completed",
                });
                throw new Error(
                    "AI URL elicitation request already completed by runtime: url-race-1",
                );
            }

            return defaultInvokeImplementation(command, args);
        });

        useChatStore.getState().applyUrlElicitationRequest({
            session_id: activeSessionId,
            request_id: "url-race-1",
            elicitation_id: "elicitation-race-1",
            title: "Authorize access",
            url: "https://example.com/auth",
            status: "pending",
        });

        await useChatStore
            .getState()
            .respondUrlElicitation("url-race-1", "complete");

        const session = useChatStore.getState().sessionsById[activeSessionId]!;
        expect(session.status).toBe("streaming");
        expect(session.messages.at(-1)).toMatchObject({
            kind: "url_elicitation_request",
            meta: {
                status: "completed",
                completedByRuntime: true,
            },
        });
        expect(
            session.messages.some(
                (message) =>
                    message.kind === "error" &&
                    message.content.includes("URL elicitation request not found"),
            ),
        ).toBe(false);
    });

    it("treats runtime-completed URL elicitation waiters as idempotent responses", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_respond_url_elicitation") {
                throw new Error(
                    "AI URL elicitation request already completed by runtime: url-completed-1",
                );
            }

            return defaultInvokeImplementation(command, args);
        });

        useChatStore.getState().applyUrlElicitationRequest({
            session_id: activeSessionId,
            request_id: "url-completed-1",
            elicitation_id: "elicitation-completed-1",
            title: "Authorize access",
            url: "https://example.com/auth",
            status: "pending",
        });

        await useChatStore
            .getState()
            .respondUrlElicitation("url-completed-1", "complete");

        const session = useChatStore.getState().sessionsById[activeSessionId]!;
        expect(session.messages.at(-1)).toMatchObject({
            kind: "url_elicitation_request",
            meta: {
                status: "completed",
                action: "complete",
                completedByRuntime: true,
            },
        });
        expect(
            session.messages.some(
                (message) =>
                    message.kind === "error" &&
                    message.content.includes(
                        "URL elicitation request already completed",
                    ),
            ),
        ).toBe(false);
    });

    it("surfaces missing URL elicitation waiters as errors", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_respond_url_elicitation") {
                throw new Error("AI URL elicitation request not found: url-missing-1");
            }

            return defaultInvokeImplementation(command, args);
        });

        useChatStore.getState().applyUrlElicitationRequest({
            session_id: activeSessionId,
            request_id: "url-missing-1",
            elicitation_id: "elicitation-missing-1",
            title: "Authorize access",
            url: "https://example.com/auth",
            status: "pending",
        });

        await useChatStore
            .getState()
            .respondUrlElicitation("url-missing-1", "complete");

        const session = useChatStore.getState().sessionsById[activeSessionId]!;
        expect(session.messages.at(-2)).toMatchObject({
            kind: "url_elicitation_request",
            meta: {
                status: "error",
                action: "complete",
            },
        });
        expect(session.messages.at(-1)).toMatchObject({
            kind: "error",
            content: "AI URL elicitation request not found: url-missing-1",
        });
    });

    it("rejects unsafe URL elicitation opens in the client", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        useChatStore.getState().applyUrlElicitationRequest({
            session_id: activeSessionId,
            request_id: "url-unsafe-1",
            elicitation_id: "elicitation-unsafe-1",
            title: "Authorize access",
            url: "javascript:alert(1)",
            status: "pending",
        });

        await useChatStore.getState().openUrlElicitation("url-unsafe-1");

        expect(openUrlMock).not.toHaveBeenCalled();
        const session = useChatStore.getState().sessionsById[activeSessionId]!;
        expect(session.messages.at(-2)).toMatchObject({
            kind: "url_elicitation_request",
            meta: {
                status: "error",
                opened: false,
            },
        });
        expect(session.messages.at(-1)).toMatchObject({
            kind: "error",
            content: "Only http and https URLs can be opened from AI URL requests.",
        });
    });

    it("cancels pending URL elicitations when the runtime disconnects", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        useChatStore.getState().applyUrlElicitationRequest({
            session_id: activeSessionId,
            request_id: "url-disconnect-1",
            elicitation_id: "elicitation-disconnect-1",
            title: "Authorize access",
            url: "https://example.com/auth",
            status: "pending",
        });

        useChatStore.getState().applyRuntimeConnection({
            runtime_id: "codex-acp",
            status: "error",
            message: "runtime disconnected",
        });

        const session = useChatStore.getState().sessionsById[activeSessionId]!;
        const urlMessage = session.messages.find(
            (message) =>
                message.urlElicitationRequestId === "url-disconnect-1",
        );
        expect(urlMessage?.meta).toMatchObject({
            status: "cancelled",
            action: "cancel",
        });
    });

    it("marks pending URL elicitations cancelled when stopping a turn", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        useChatStore.getState().applyUrlElicitationRequest({
            session_id: activeSessionId,
            request_id: "url-stop-1",
            elicitation_id: "elicitation-stop-1",
            title: "Authorize access",
            url: "https://example.com/auth",
            status: "pending",
        });

        await useChatStore.getState().stopStreaming(activeSessionId);

        const session = useChatStore.getState().sessionsById[activeSessionId]!;
        expect(session.status).toBe("idle");
        expect(session.messages.at(-1)).toMatchObject({
            kind: "url_elicitation_request",
            meta: {
                status: "cancelled",
                action: "cancel",
            },
        });
    });

    it("marks URL elicitation requests as errored when backend response fails", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_respond_url_elicitation") {
                throw new Error("url waiter closed");
            }

            return defaultInvokeImplementation(command, args);
        });

        useChatStore.getState().applyUrlElicitationRequest({
            session_id: activeSessionId,
            request_id: "url-fail-1",
            elicitation_id: "elicitation-fail-1",
            title: "Authorize access",
            url: "https://example.com/auth",
            status: "pending",
        });

        await useChatStore
            .getState()
            .respondUrlElicitation("url-fail-1", "complete");

        const session = useChatStore.getState().sessionsById[activeSessionId]!;
        expect(session.status).toBe("waiting_user_input");
        expect(session.messages.at(-2)?.meta).toMatchObject({
            status: "error",
            action: "complete",
        });
        expect(session.messages.at(-1)).toMatchObject({
            kind: "error",
            content: "url waiter closed",
        });
    });

    it("keeps interaction-only activity out of the edited files buffer and still resolves review hunks", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-read-no-diff",
            title: "Read file",
            kind: "read",
            status: "completed",
            target: "/vault/notes/context.md",
            summary: "Read context.md",
        });
        useChatStore.getState().applyPermissionRequest({
            session_id: activeSessionId,
            request_id: "permission-no-diff",
            tool_call_id: "tool-permission-no-diff",
            title: "Run command",
            target: "npm test",
            options: [
                {
                    option_id: "allow_once",
                    name: "Allow once",
                    kind: "allow_once",
                },
            ],
            diffs: [],
        });
        useChatStore.getState().applyUserInputRequest({
            session_id: activeSessionId,
            request_id: "ask-no-diff",
            title: "Need a choice",
            questions: [
                {
                    id: "scope",
                    header: "Scope",
                    question: "Which scope should I use?",
                    is_other: false,
                    is_secret: false,
                    options: [
                        {
                            label: "Safe",
                            value: "safe",
                            description: "Use the narrow scope.",
                        },
                    ],
                },
            ],
        });
        useChatStore.getState().applyUrlElicitationRequest({
            session_id: activeSessionId,
            request_id: "url-no-diff",
            elicitation_id: "elicitation-no-diff",
            title: "Authorize access",
            url: "https://example.com/auth",
            status: "pending",
        });

        expect(getVisibleBuffer(activeSessionId)).toHaveLength(0);

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-accept-hunk",
            title: "Edit accept.md",
            kind: "edit",
            status: "completed",
            target: "/vault/notes/accept.md",
            summary: "Edited accept.md",
            diffs: [
                {
                    path: "/vault/notes/accept.md",
                    kind: "update",
                    old_text: "alpha\nbeta\n",
                    new_text: "alpha\nBETA\n",
                },
            ],
        });
        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-reject-hunk",
            title: "Edit reject.md",
            kind: "edit",
            status: "completed",
            target: "/vault/notes/reject.md",
            summary: "Edited reject.md",
            diffs: [
                {
                    path: "/vault/notes/reject.md",
                    kind: "update",
                    old_text: "one\ntwo\n",
                    new_text: "one\nTWO\n",
                },
            ],
        });

        let entries = getVisibleBuffer(activeSessionId);
        expect(entries.map((entry) => entry.path).sort()).toEqual([
            "/vault/notes/accept.md",
            "/vault/notes/reject.md",
        ]);

        const hashByPath = new Map(
            entries.map((entry) => [entry.path, hashTextContent(entry.currentText)]),
        );
        const restoredFiles: unknown[] = [];
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_get_text_file_hash") {
                const path =
                    typeof args === "object" && args !== null && "path" in args
                        ? String((args as { path?: unknown }).path)
                        : "";
                const matchingEntry = entries.find(
                    (entry) =>
                        entry.path === path ||
                        entry.path.endsWith(`/${path.replace(/^\/+/, "")}`),
                );
                return matchingEntry
                    ? hashByPath.get(matchingEntry.path)
                    : hashTextContent("");
            }

            if (command === "ai_restore_text_file") {
                restoredFiles.push(args);
                return undefined;
            }

            if (
                command === "ai_save_session_history" ||
                command === "ai_prune_session_histories"
            ) {
                return undefined;
            }

            return defaultInvokeImplementation(command, args);
        });

        const acceptEntry = entries.find((entry) =>
            entry.path.endsWith("accept.md"),
        )!;
        const acceptProjection = buildReviewProjection(acceptEntry);
        await useChatStore
            .getState()
            .resolveReviewHunks(
                activeSessionId,
                acceptEntry.identityKey,
                "accepted",
                acceptEntry.version,
                [acceptProjection.hunks[0]!.id],
            );

        entries = getVisibleBuffer(activeSessionId);
        expect(entries.map((entry) => entry.path)).toEqual([
            "/vault/notes/reject.md",
        ]);

        const rejectEntry = entries[0]!;
        const rejectProjection = buildReviewProjection(rejectEntry);
        await useChatStore
            .getState()
            .resolveReviewHunks(
                activeSessionId,
                rejectEntry.identityKey,
                "rejected",
                rejectEntry.version,
                [rejectProjection.hunks[0]!.id],
            );

        expect(getVisibleBuffer(activeSessionId)).toHaveLength(0);
        expect(restoredFiles).toContainEqual({
            vaultPath: "/vault",
            path: "notes/reject.md",
            previousPath: null,
            content: "one\ntwo\n",
        });
        const session = useChatStore.getState().sessionsById[activeSessionId]!;
        expect(
            session.messages.filter((message) =>
                ["permission", "user_input_request", "url_elicitation_request"].includes(
                    message.kind,
                ),
            ),
        ).toHaveLength(3);
    });

    it("resumes the active persisted history into a live ACP session", async () => {
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [],
        });

        const emptyCatalogSessionPayload = {
            ...sessionPayload,
            models: [],
            modes: [],
            config_options: [],
        };

        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_list_runtimes") return runtimePayload;
            if (command === "ai_get_setup_status") return readySetupStatus;
            if (command === "ai_list_sessions") return [];
            if (command === "ai_load_session_histories") {
                return [
                    {
                        version: 1,
                        session_id: "history-1",
                        runtime_id: "codex-acp",
                        model_id: "test-model",
                        mode_id: "default",
                        models: acpModels,
                        modes: acpModes,
                        config_options: acpConfigOptions,
                        created_at: 10,
                        updated_at: 20,
                        messages: [
                            {
                                id: "m1",
                                role: "user",
                                kind: "text",
                                content: "Recovered from disk",
                                timestamp: 20,
                            },
                        ],
                    },
                ];
            }
            if (command === "ai_load_session_history_page") {
                throw new Error(
                    "initialize should not refetch a fully hydrated persisted transcript",
                );
            }
            if (command === "ai_create_session")
                return emptyCatalogSessionPayload;
            return emptyCatalogSessionPayload;
        });

        await useChatStore.getState().initialize();

        const state = useChatStore.getState();
        expect(state.activeSessionId).toBe("codex-session-1");
        expect(state.sessionsById["persisted:history-1"]).toBeUndefined();
        const restored = state.sessionsById["codex-session-1"];
        expect(restored?.isPersistedSession).toBe(false);
        expect(restored?.historySessionId).toBe("history-1");
        expect(restored?.messages[0]?.content).toBe("Recovered from disk");
        expect(restored?.resumeContextPending).toBe(true);
        expect(restored?.models).toEqual([
            {
                id: "test-model",
                runtimeId: "codex-acp",
                name: "Test Model",
                description: "A test model for unit tests.",
            },
        ]);
        expect(restored?.modes).toEqual([
            {
                id: "default",
                runtimeId: "codex-acp",
                name: "Default",
                description: "Prompt for actions that need explicit approval.",
                disabled: false,
            },
        ]);
        expect(
            restored?.configOptions.find((option) => option.id === "model"),
        ).toEqual({
            id: "model",
            runtimeId: "codex-acp",
            category: "model",
            label: "Model",
            description: undefined,
            type: "select",
            value: "test-model",
            options: [
                {
                    value: "test-model",
                    label: "Test Model",
                    description: undefined,
                },
                {
                    value: "wide-model",
                    label: "Wide Model",
                    description: undefined,
                },
            ],
        });
        expect(
            restored?.configOptions.find(
                (option) => option.id === "reasoning_effort",
            ),
        ).toEqual({
            id: "reasoning_effort",
            runtimeId: "codex-acp",
            category: "reasoning",
            label: "Reasoning Effort",
            description: undefined,
            type: "select",
            value: "medium",
            options: [
                {
                    value: "medium",
                    label: "Medium",
                    description: undefined,
                },
                {
                    value: "high",
                    label: "High",
                    description: undefined,
                },
            ],
        });
        expect(invokeMock).toHaveBeenCalledWith("ai_create_session", {
            input: {
                runtime_id: "codex-acp",
                additional_roots: [],
            },
            vaultPath: "/vault",
        });
    });

    it("sends saved transcript context when sending from a detached Codex session", async () => {
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [],
        });

        const detachedSessionId = "persisted:history-codex-detached";
        const historySessionId = "history-codex-detached";
        const resumedSessionId = "codex-session-recovered";
        let sentContent = "";

        useChatStore.setState((state) => ({
            ...state,
            runtimes: [
                {
                    runtime: runtimePayload[0].runtime,
                    models: [],
                    modes: [],
                    configOptions: [],
                },
            ],
            sessionsById: {
                [detachedSessionId]: {
                    ...createSessionWithTrackedFiles(detachedSessionId, []),
                    historySessionId,
                    runtimeId: "codex-acp",
                    runtimeState: "detached",
                    isPersistedSession: true,
                    status: "idle",
                    persistedMessageCount: 2,
                    loadedPersistedMessageStart: null,
                    messages: [],
                },
            },
            sessionOrder: [detachedSessionId],
            activeSessionId: detachedSessionId,
            selectedRuntimeId: "codex-acp",
            composerPartsBySessionId: {
                [detachedSessionId]: [],
            },
        }));

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_load_session_history_page") {
                expect(args).toMatchObject({
                    sessionId: historySessionId,
                    vaultPath: "/vault",
                    startIndex: 0,
                    limit: 2,
                });
                return {
                    session_id: historySessionId,
                    total_messages: 2,
                    start_index: 0,
                    end_index: 2,
                    messages: [
                        {
                            id: "m1",
                            role: "user",
                            kind: "text",
                            content: "Remember the prior requirement",
                            timestamp: 10,
                        },
                        {
                            id: "m2",
                            role: "assistant",
                            kind: "text",
                            content: "I will keep that constraint in mind.",
                            timestamp: 20,
                        },
                    ],
                };
            }

            if (command === "ai_create_session") {
                return {
                    ...sessionPayload,
                    session_id: resumedSessionId,
                };
            }

            if (command === "ai_send_message") {
                sentContent = (args as { content: string }).content;
                return {
                    ...sessionPayload,
                    session_id: resumedSessionId,
                    status: "streaming",
                };
            }

            return defaultInvokeImplementation(command, args);
        });

        useChatStore
            .getState()
            .setComposerParts(
                createTextParts("Continue from there"),
                detachedSessionId,
            );

        await useChatStore.getState().sendMessage(detachedSessionId);

        expect(
            useChatStore.getState().sessionsById[resumedSessionId],
        ).toMatchObject({
            runtimeState: "live",
            isPersistedSession: false,
            resumeContextPending: false,
        });

        expect(sentContent).toContain("Saved transcript:");
        expect(sentContent).toContain("User: Remember the prior requirement");
        expect(sentContent).toContain("New user message: Continue from there");
    });

    it("loads unloaded saved history before planning same-provider session creation", async () => {
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [],
        });

        const sourceSessionId = "live-history-shell";
        const historySessionId = "history-live-shell";
        const replacementSessionId = "codex-session-replacement";
        let sentContent = "";

        useChatStore.setState((state) => ({
            ...state,
            runtimes: [
                {
                    runtime: runtimePayload[0].runtime,
                    models: [],
                    modes: [],
                    configOptions: [],
                },
            ],
            sessionsById: {
                [sourceSessionId]: {
                    ...createSessionWithTrackedFiles(sourceSessionId, []),
                    historySessionId,
                    runtimeId: "codex-acp",
                    runtimeState: "live",
                    runtimeSessionId: null,
                    continuationStrategy: "new_session_only",
                    isPersistedSession: true,
                    persistedMessageCount: 2,
                    loadedPersistedMessageStart: null,
                    messages: [],
                },
            },
            sessionOrder: [sourceSessionId],
            activeSessionId: sourceSessionId,
            selectedRuntimeId: "codex-acp",
            composerPartsBySessionId: {
                [sourceSessionId]: [],
            },
        }));

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_load_session_history_page") {
                expect(args).toMatchObject({
                    sessionId: historySessionId,
                    vaultPath: "/vault",
                    startIndex: 0,
                    limit: 2,
                });
                return {
                    session_id: historySessionId,
                    total_messages: 2,
                    start_index: 0,
                    end_index: 2,
                    messages: [
                        {
                            id: "saved-user",
                            role: "user",
                            kind: "text",
                            content: "Keep the saved constraint",
                            timestamp: 10,
                        },
                        {
                            id: "saved-assistant",
                            role: "assistant",
                            kind: "text",
                            content: "The constraint is retained.",
                            timestamp: 20,
                        },
                    ],
                };
            }
            if (command === "ai_create_session") {
                return {
                    ...sessionPayload,
                    session_id: replacementSessionId,
                };
            }
            if (command === "ai_start_conversation_turn") return null;
            if (command === "ai_send_message") {
                sentContent = (args as { content: string }).content;
                return {
                    ...sessionPayload,
                    session_id: replacementSessionId,
                    status: "streaming",
                };
            }
            return defaultInvokeImplementation(command, args);
        });

        useChatStore
            .getState()
            .setComposerParts(createTextParts("Continue safely"), sourceSessionId);
        await useChatStore.getState().sendMessage(sourceSessionId);

        expect(invokeMock).toHaveBeenCalledWith(
            "ai_load_session_history_page",
            expect.objectContaining({ sessionId: historySessionId }),
        );
        expect(sentContent).toContain("Saved transcript:");
        expect(sentContent).toContain("User: Keep the saved constraint");
        expect(sentContent).toContain("New user message: Continue safely");
    });

    it("includes saved transcript context for live Codex sessions with pending recovery", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        let sentContent = "";

        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    runtimeState: "live",
                    status: "idle",
                    resumeContextPending: true,
                    messages: [
                        {
                            id: "m1",
                            role: "user",
                            kind: "text",
                            content: "The saved context matters",
                            timestamp: 10,
                        },
                        {
                            id: "url-elicitation:url-resume",
                            role: "assistant",
                            kind: "url_elicitation_request",
                            content: "https://example.com/auth",
                            timestamp: 11,
                            urlElicitationRequestId: "url-resume",
                            urlElicitationId: "elicitation-resume",
                            urlElicitationUrl: "https://example.com/auth",
                            meta: { status: "completed" },
                        },
                    ],
                },
            },
        }));

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_send_message") {
                sentContent = (args as { content: string }).content;
                return {
                    ...sessionPayload,
                    session_id: activeSessionId,
                    status: "streaming",
                };
            }

            return defaultInvokeImplementation(command, args);
        });
        invokeMock.mockClear();

        useChatStore
            .getState()
            .setComposerParts(createTextParts("Keep going"), activeSessionId);

        await useChatStore.getState().sendMessage(activeSessionId);

        expect(sentContent).toContain("Saved transcript:");
        expect(sentContent).toContain("User: The saved context matters");
        expect(sentContent).not.toContain("https://example.com/auth");
        expect(sentContent).toContain("New user message: Keep going");
        expect(
            invokeMock.mock.calls.some(
                ([command]) => command === "ai_create_session",
            ),
        ).toBe(false);
    });

    it("advances the active binding cursor only after a handoff is accepted", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        const session = useChatStore.getState().sessionsById[activeSessionId]!;
        const conversationBindings =
            updateConversationBindingsFromLegacySession(session);
        const bindingId = conversationBindings.activeBindingId!;

        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    runtimeState: "live",
                    status: "idle",
                    resumeContextPending: true,
                    conversationBindings,
                    messages: [
                        {
                            id: "handoff-user",
                            role: "user",
                            kind: "text",
                            content: "Retain this context",
                            timestamp: 10,
                        },
                        {
                            id: "handoff-assistant",
                            role: "assistant",
                            kind: "text",
                            content: "Context retained",
                            timestamp: 20,
                        },
                    ],
                },
            },
        }));

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_send_message") {
                expect((args as { content: string }).content).toContain(
                    "Assistant: Context retained",
                );
                return {
                    ...sessionPayload,
                    session_id: activeSessionId,
                    status: "streaming",
                };
            }
            return defaultInvokeImplementation(command, args);
        });

        useChatStore
            .getState()
            .setComposerParts(createTextParts("Continue"), activeSessionId);
        await useChatStore.getState().sendMessage(activeSessionId);

        const acceptedBindings =
            useChatStore.getState().sessionsById[activeSessionId]!
                .conversationBindings!;
        expect(acceptedBindings.revision).toBe(
            conversationBindings.revision + 1,
        );
        expect(
            acceptedBindings.providerBindings.find(
                (binding) => binding.bindingId === bindingId,
            )?.contextCursor,
        ).toBe("handoff-assistant");
    });

    it("allows choosing a provider before the first message", async () => {
        await useChatStore.getState().initialize();

        const sourceSessionId = getActiveSessionId();
        const conversationId = useChatStore.getState().activeConversationId!;
        useChatStore.setState((state) => ({
            ...state,
            runtimes: [
                ...state.runtimes,
                {
                    runtime: {
                        id: "provider-b",
                        name: "Provider B",
                        description: "Second ACP provider.",
                        capabilities: ["create_session"],
                    },
                    models: [],
                    modes: [],
                    configOptions: [],
                },
            ],
            setupStatusByRuntimeId: {
                ...state.setupStatusByRuntimeId,
                "provider-b": {
                    ...readySetupStatusState,
                    runtimeId: "provider-b",
                },
            },
        }));

        useChatStore.getState().setConversationTurnSelection(conversationId, {
            runtimeId: "provider-b",
            modelId: "model-b",
            modeId: "default",
            options: {},
        });

        expect(
            useChatStore.getState().sessionsById[sourceSessionId]
                ?.conversationBindings?.preferredSelection.runtimeId,
        ).toBe("provider-b");
    });

    it("replaces a bootstrap Auto selection with the discovered ACP default", async () => {
        await useChatStore.getState().initialize();

        const conversationId = useChatStore.getState().activeConversationId!;
        const bootstrapRuntime = {
            runtime: {
                id: "claude-acp",
                name: "Claude ACP",
                description: "Claude ACP provider.",
                capabilities: ["create_session"],
            },
            models: [
                {
                    id: "auto",
                    runtimeId: "claude-acp",
                    name: "Auto",
                    description: "Use the runtime default model.",
                },
            ],
            modes: [
                {
                    id: "default",
                    runtimeId: "claude-acp",
                    name: "Default",
                    description: "Default mode.",
                    disabled: false,
                },
            ],
            configOptions: [
                {
                    id: "model",
                    runtimeId: "claude-acp",
                    category: "model" as const,
                    label: "Model",
                    type: "select" as const,
                    value: "auto",
                    options: [{ value: "auto", label: "Auto" }],
                },
            ],
        };
        const claudeSession = {
            session_id: "claude-probe-session",
            runtime_id: "claude-acp",
            model_id: "claude-sonnet",
            mode_id: "default",
            status: "idle" as const,
            models: [
                {
                    id: "claude-sonnet",
                    runtime_id: "claude-acp",
                    name: "Claude Sonnet",
                    description: "Claude Sonnet model.",
                },
            ],
            modes: [
                {
                    id: "default",
                    runtime_id: "claude-acp",
                    name: "Default",
                    description: "Default mode.",
                    disabled: false,
                },
            ],
            config_options: [
                {
                    id: "model",
                    runtime_id: "claude-acp",
                    category: "model" as const,
                    label: "Model",
                    type: "select" as const,
                    value: "claude-sonnet",
                    options: [
                        {
                            value: "claude-sonnet",
                            label: "Claude Sonnet",
                        },
                        {
                            value: "claude-opus",
                            label: "Claude Opus",
                        },
                    ],
                },
            ],
        };
        useChatStore.setState((state) => ({
            runtimes: [...state.runtimes, bootstrapRuntime],
            setupStatusByRuntimeId: {
                ...state.setupStatusByRuntimeId,
                "claude-acp": {
                    ...readySetupStatusState,
                    runtimeId: "claude-acp",
                },
            },
        }));
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_create_session") {
                const runtimeId = (
                    args as { input?: { runtime_id?: string } } | undefined
                )?.input?.runtime_id;
                return runtimeId === "claude-acp"
                    ? claudeSession
                    : sessionPayload;
            }
            return defaultInvokeImplementation(command, args);
        });

        const bootstrapSelection = {
            runtimeId: "claude-acp",
            modelId: "auto",
            modeId: "default",
            options: { model: "auto" },
        };
        useChatStore
            .getState()
            .setConversationTurnSelection(
                conversationId,
                bootstrapSelection,
            );
        await useChatStore
            .getState()
            .prepareConversationTurnCatalog(
                conversationId,
                bootstrapSelection,
            );

        expect(
            useChatStore.getState().conversationsById[conversationId]
                ?.preferredSelection,
        ).toMatchObject({
            runtimeId: "claude-acp",
            modelId: "claude-sonnet",
            options: { model: "claude-sonnet" },
        });
        expect(
            useChatStore.getState().preparedTurnCatalogByConversationId[
                conversationId
            ],
        ).toMatchObject({
            runtimeId: "claude-acp",
            modelId: "claude-sonnet",
            models: [expect.objectContaining({ id: "claude-sonnet" })],
        });
        expect(
            useChatStore
                .getState()
                .runtimes.find(
                    (runtime) => runtime.runtime.id === "claude-acp",
                )?.models,
        ).toEqual([
            expect.objectContaining({ id: "claude-sonnet" }),
        ]);
    });

    it("drops catalog options unavailable for the discovered model", async () => {
        await useChatStore.getState().initialize();

        const sourceSessionId = getActiveSessionId();
        const conversationId = useChatStore.getState().activeConversationId!;
        const runtimeId = "provider-with-live-default";
        const liveSession = {
            session_id: "provider-live-session",
            runtime_id: runtimeId,
            model_id: "live-default-model",
            mode_id: "",
            status: "idle" as const,
            models: [
                {
                    id: "live-default-model",
                    runtime_id: runtimeId,
                    name: "Live Default Model",
                    description: "The default reported by the ACP.",
                },
            ],
            modes: [],
            config_options: [],
        };
        useChatStore.setState((state) => ({
            runtimes: [
                ...state.runtimes,
                {
                    runtime: {
                        id: runtimeId,
                        name: "Live Default Provider",
                        description: "Provider with a runtime-owned default.",
                        capabilities: ["create_session"],
                    },
                    models: [
                        {
                            id: "auto",
                            runtimeId,
                            name: "Auto",
                            description: "Bootstrap default.",
                        },
                    ],
                    modes: [],
                    configOptions: [
                        {
                            id: "effort",
                            runtimeId,
                            category: "reasoning",
                            label: "Effort",
                            type: "select",
                            value: "high",
                            options: [{ value: "high", label: "High" }],
                        },
                    ],
                },
            ],
            setupStatusByRuntimeId: {
                ...state.setupStatusByRuntimeId,
                [runtimeId]: {
                    ...readySetupStatusState,
                    runtimeId,
                },
            },
        }));
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_create_session") {
                const requestedRuntimeId = (
                    args as { input?: { runtime_id?: string } } | undefined
                )?.input?.runtime_id;
                return requestedRuntimeId === runtimeId
                    ? liveSession
                    : sessionPayload;
            }
            if (command === "ai_start_conversation_turn") {
                expect(args).toMatchObject({
                    input: {
                        conversation_id: conversationId,
                        runtime_id: runtimeId,
                        session_id: liveSession.session_id,
                        selection: {
                            runtime_id: runtimeId,
                            model_id: "live-default-model",
                            mode_id: "",
                            options: {},
                        },
                    },
                });
                return null;
            }
            if (command === "ai_send_message") {
                return { ...liveSession, status: "streaming" };
            }
            return defaultInvokeImplementation(command, args);
        });

        useChatStore.getState().setConversationTurnSelection(conversationId, {
            runtimeId,
            modelId: "auto",
            modeId: "",
            options: {
                effort: "high",
            },
        });
        useChatStore
            .getState()
            .setComposerParts(createTextParts("Start immediately"), sourceSessionId);
        await useChatStore.getState().sendMessage(sourceSessionId);

        expect(
            invokeMock.mock.calls.filter(
                ([command]) => command === "ai_start_conversation_turn",
            ),
        ).toHaveLength(1);
    });

    it.each(["catalog", "turn"])(
        "reconciles saved OpenCode effort absent from a fresh session during %s preparation",
        async (path) => {
            await useChatStore.getState().initialize();
            const sourceSessionId = getActiveSessionId();
            const conversationId =
                useChatStore.getState().activeConversationId!;
            const runtimeId = "opencode-acp";
            const liveSession = {
                ...sessionPayload,
                session_id: "opencode-no-effort",
                runtime_id: runtimeId,
                model_id: "plain-model",
                mode_id: "",
                models: [
                    {
                        id: "plain-model",
                        runtime_id: runtimeId,
                        name: "Plain",
                        description: "",
                    },
                ],
                modes: [],
                config_options: [],
                efforts_by_model: {},
            };
            useChatStore.setState((state) => ({
                runtimes: [
                    ...state.runtimes,
                    {
                        runtime: {
                            id: runtimeId,
                            name: "OpenCode",
                            description: "",
                            capabilities: ["create_session"],
                        },
                        models: [
                            {
                                id: "plain-model",
                                runtimeId,
                                name: "Plain",
                                description: "",
                            },
                        ],
                        modes: [],
                        configOptions: [
                            {
                                id: "effort",
                                runtimeId,
                                category: "reasoning",
                                label: "Effort",
                                type: "select",
                                value: "low",
                                options: [
                                    { value: "low", label: "Low" },
                                    { value: "high", label: "High" },
                                ],
                            },
                        ],
                    },
                ],
                setupStatusByRuntimeId: {
                    ...state.setupStatusByRuntimeId,
                    [runtimeId]: { ...readySetupStatusState, runtimeId },
                },
            }));
            invokeMock.mockImplementation(async (command, args) => {
                if (command === "ai_create_session") return liveSession;
                if (command === "ai_start_conversation_turn") return null;
                if (command === "ai_send_message")
                    return { ...liveSession, status: "streaming" };
                return defaultInvokeImplementation(command, args);
            });
            // Different from the runtime default: discovery must preserve this
            // explicit model selection while reconciling its saved effort.
            const selection = {
                runtimeId,
                modelId: "plain-model",
                modeId: "",
                options: { effort: "high" },
            };
            useChatStore
                .getState()
                .setConversationTurnSelection(conversationId, selection);
            invokeMock.mockClear();
            if (path === "catalog") {
                await useChatStore
                    .getState()
                    .prepareConversationTurnCatalog(conversationId, selection);
                expect(
                    useChatStore.getState().preparedTurnCatalogByConversationId[
                        conversationId
                    ],
                ).toMatchObject({
                    runtimeId,
                    modelId: "plain-model",
                    configOptions: [],
                });
            } else {
                useChatStore
                    .getState()
                    .setComposerParts(
                        createTextParts("Use OpenCode"),
                        sourceSessionId,
                    );
                await useChatStore.getState().sendMessage(sourceSessionId);
                expect(invokeMock).toHaveBeenCalledWith(
                    "ai_start_conversation_turn",
                    expect.objectContaining({
                        input: expect.objectContaining({
                            selection: {
                                runtime_id: runtimeId,
                                model_id: "plain-model",
                                mode_id: "",
                                options: {},
                            },
                        }),
                    }),
                );
                expect(
                    invokeMock.mock.calls.some(
                        ([command]) => command === "ai_send_message",
                    ),
                ).toBe(true);
            }
            expect(
                invokeMock.mock.calls.some(
                    ([command]) => command === "ai_set_config_option",
                ),
            ).toBe(false);
            expect(
                useChatStore.getState().conversationsById[conversationId]
                    ?.preferredSelection,
            ).toEqual({
                runtimeId,
                modelId: "plain-model",
                modeId: "",
                options: {},
            });
        },
    );

    it.each(["removed", "expired", "rejected"])(
        "uses the conversation catalog when a fresh ACP session has %s effort",
        async (change) => {
            await useChatStore.getState().initialize();
            const sourceSessionId = getActiveSessionId();
            const conversationId =
                useChatStore.getState().activeConversationId!;
            const sourceSession =
                useChatStore.getState().sessionsById[sourceSessionId]!;
            const selection = {
                ...getConversationSelection(sourceSession),
                options: { model: "test-model", reasoning_effort: "high" },
            };
            useChatStore
                .getState()
                .setConversationTurnSelection(conversationId, selection);
            // Remove runtime-wide metadata so only the conversation proves
            // that the saved effort was previously advertised.
            useChatStore.setState((state) => ({
                runtimes: state.runtimes.map((runtime) => ({
                    ...runtime,
                    configOptions: [],
                })),
            }));
            const liveSession = {
                ...sessionPayload,
                session_id: "probe-with-changed-effort",
                config_options:
                    change === "removed"
                        ? [acpConfigOptions[0]]
                        : [
                              acpConfigOptions[0],
                              {
                                  ...acpConfigOptions[1],
                                  value: "medium",
                                  options:
                                      change === "expired"
                                          ? [
                                                {
                                                    value: "medium",
                                                    label: "Medium",
                                                },
                                            ]
                                          : acpConfigOptions[1].options,
                              },
                          ],
            };
            invokeMock.mockImplementation(async (command, args) => {
                if (
                    command === "ai_create_session" ||
                    command === "ai_set_config_option"
                )
                    return liveSession;
                return defaultInvokeImplementation(command, args);
            });
            await useChatStore
                .getState()
                .prepareConversationTurnCatalog(conversationId, selection);
            const prepared =
                useChatStore.getState().preparedTurnCatalogByConversationId[
                    conversationId
                ];
            if (change === "rejected") {
                expect(prepared).toBeUndefined();
                expect(
                    useChatStore.getState().conversationsById[conversationId]
                        ?.preferredSelection,
                ).toEqual(selection);
            } else {
                expect(prepared?.configOptions).toHaveLength(
                    change === "removed" ? 1 : 2,
                );
                expect(
                    useChatStore.getState().conversationsById[conversationId]
                        ?.preferredSelection.options,
                ).toEqual(
                    change === "removed"
                        ? { model: "test-model" }
                        : { model: "test-model", reasoning_effort: "medium" },
                );
            }
        },
    );

    it("reconciles dependent options after each ACP configuration response", async () => {
        await useChatStore.getState().initialize();
        const sourceSessionId = getActiveSessionId();
        const conversationId = useChatStore.getState().activeConversationId!;
        const serviceTier = {
            ...acpConfigOptions[1],
            id: "service_tier",
            category: "service_tier",
            value: "standard",
            options: [
                { value: "standard", label: "Standard" },
                { value: "fast", label: "Fast" },
            ],
        };
        const liveSession = {
            ...sessionPayload,
            session_id: "dependent-options",
            config_options: [...acpConfigOptions, serviceTier],
        };
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_create_session") return liveSession;
            if (command === "ai_set_config_option") {
                const input = (args as { input: { option_id: string } }).input;
                expect(input.option_id).toBe("service_tier");
                // Fast service removes the reasoning control entirely.
                return {
                    ...liveSession,
                    config_options: [
                        acpConfigOptions[0],
                        { ...serviceTier, value: "fast" },
                    ],
                };
            }
            return defaultInvokeImplementation(command, args);
        });
        const selection = {
            ...getConversationSelection(
                useChatStore.getState().sessionsById[sourceSessionId]!,
            ),
            options: {
                model: "test-model",
                service_tier: "fast",
                reasoning_effort: "high",
            },
        };
        useChatStore
            .getState()
            .setConversationTurnSelection(conversationId, selection);
        await useChatStore
            .getState()
            .prepareConversationTurnCatalog(conversationId, selection);
        expect(
            useChatStore.getState().conversationsById[conversationId]
                ?.preferredSelection.options,
        ).toEqual({
            model: "test-model",
            service_tier: "fast",
        });
        expect(
            useChatStore
                .getState()
                .preparedTurnCatalogByConversationId[
                    conversationId
                ]?.configOptions.map((option) => option.id),
        ).toEqual(["model", "service_tier"]);
    });

    it.each(["model", "effort"])(
        "does not overwrite a newer %s selection when an old ACP probe completes",
        async (changedField) => {
            await useChatStore.getState().initialize();
            const sessionId = getActiveSessionId();
            const conversationId =
                useChatStore.getState().activeConversationId!;
            const selection = {
                ...getConversationSelection(
                    useChatStore.getState().sessionsById[sessionId]!,
                ),
                options: { model: "test-model", reasoning_effort: "high" },
            };
            useChatStore
                .getState()
                .setConversationTurnSelection(conversationId, selection);
            let resolveProbe!: (value: typeof sessionPayload) => void;
            const probe = new Promise<typeof sessionPayload>((resolve) => {
                resolveProbe = resolve;
            });
            invokeMock.mockImplementation(async (command, args) => {
                if (command === "ai_create_session") return probe;
                return defaultInvokeImplementation(command, args);
            });
            const preparing = useChatStore
                .getState()
                .prepareConversationTurnCatalog(conversationId, selection);
            const newerSelection =
                changedField === "model"
                    ? {
                          ...selection,
                          modelId: "wide-model",
                          options: {
                              model: "wide-model",
                              reasoning_effort: "high",
                          },
                      }
                    : {
                          ...selection,
                          options: {
                              model: "test-model",
                              reasoning_effort: "medium",
                          },
                      };
            useChatStore
                .getState()
                .setConversationTurnSelection(conversationId, newerSelection);
            resolveProbe({
                ...sessionPayload,
                session_id: "late-probe",
                config_options: [acpConfigOptions[0]],
            });
            await preparing;
            expect(
                useChatStore.getState().conversationsById[conversationId]
                    ?.preferredSelection,
            ).toEqual(newerSelection);
            expect(
                useChatStore.getState().preparedTurnCatalogByConversationId[
                    conversationId
                ],
            ).toBeUndefined();
            expect(invokeMock).toHaveBeenCalledWith(
                "ai_delete_runtime_session",
                { sessionId: "late-probe" },
            );
        },
    );

    it.each(["latest-first", "oldest-first"])(
        "publishes only the newest catalog across A -> B -> A effort changes (%s)",
        async (order) => {
            await useChatStore.getState().initialize();
            const sessionId = getActiveSessionId();
            const conversationId =
                useChatStore.getState().activeConversationId!;
            const initial = getConversationSelection(
                useChatStore.getState().sessionsById[sessionId]!,
            );
            const resolvers: Array<(value: typeof sessionPayload) => void> = [];
            invokeMock.mockImplementation(async (command, args) => {
                if (command === "ai_create_session") {
                    return new Promise<typeof sessionPayload>((resolve) =>
                        resolvers.push(resolve),
                    );
                }
                return defaultInvokeImplementation(command, args);
            });
            const preparations = ["high", "medium", "high"].map((effort) => {
                const selection = {
                    ...initial,
                    options: { model: "test-model", reasoning_effort: effort },
                };
                useChatStore
                    .getState()
                    .setConversationTurnSelection(conversationId, selection);
                return useChatStore
                    .getState()
                    .prepareConversationTurnCatalog(conversationId, selection);
            });
            expect(resolvers).toHaveLength(3);
            for (const index of order === "latest-first"
                ? [2, 0, 1]
                : [0, 1, 2]) {
                resolvers[index]({
                    ...sessionPayload,
                    session_id: `concurrent-probe-${index}`,
                    config_options:
                        index === 2
                            ? [
                                  acpConfigOptions[0],
                                  { ...acpConfigOptions[1], value: "high" },
                              ]
                            : [acpConfigOptions[0]],
                });
                await preparations[index];
                if (order === "oldest-first" && index !== 2) {
                    expect(
                        useChatStore.getState()
                            .preparedTurnCatalogByConversationId[
                            conversationId
                        ],
                    ).toBeUndefined();
                }
            }
            expect(
                useChatStore.getState().conversationsById[conversationId]
                    ?.preferredSelection.options,
            ).toEqual({
                model: "test-model",
                reasoning_effort: "high",
            });
            expect(
                useChatStore
                    .getState()
                    .preparedTurnCatalogByConversationId[
                        conversationId
                    ]?.configOptions.map((option) => option.id),
            ).toEqual(["model", "reasoning_effort"]);
            for (const index of [0, 1, 2]) {
                expect(invokeMock).toHaveBeenCalledWith(
                    "ai_delete_runtime_session",
                    { sessionId: `concurrent-probe-${index}` },
                );
            }
        },
    );

    it("keeps queued and reopened conversations free of effort removed by a model change", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();
        const sessionId = getActiveSessionId();
        const conversationId = useChatStore.getState().activeConversationId!;
        const liveSession = {
            ...sessionPayload,
            model_id: "wide-model",
            efforts_by_model: {},
            config_options: [{ ...acpConfigOptions[0], value: "wide-model" }],
        };
        let savedHistory: PersistedSessionHistory | undefined;
        invokeMock.mockImplementation(async (command, args) => {
            if (
                command === "ai_set_config_option" ||
                command === "ai_create_session" ||
                command === "ai_load_session"
            )
                return liveSession;
            if (command === "ai_start_conversation_turn") return null;
            if (command === "ai_send_message")
                return { ...liveSession, status: "streaming" };
            if (command === "ai_save_session_history") {
                savedHistory = (args as { history: PersistedSessionHistory })
                    .history;
                return undefined;
            }
            return defaultInvokeImplementation(command, args);
        });
        const queued = {
            ...createQueuedMessage("queue-with-effort", "Use the plain model"),
            modelId: "wide-model",
            optionsSnapshot: { model: "wide-model", reasoning_effort: "high" },
        };
        useChatStore.getState().enqueueMessage(sessionId, queued);
        useChatStore
            .getState()
            .enqueueMessage(sessionId, { ...queued, id: "second-queued-turn" });
        useChatStore.getState().enqueueMessage(sessionId, {
            ...queued,
            id: "other-model-turn",
            modelId: "test-model",
            optionsSnapshot: { model: "test-model", reasoning_effort: "high" },
        });
        await useChatStore.getState().tryDrainQueue(sessionId);
        expect(invokeMock).toHaveBeenCalledWith(
            "ai_start_conversation_turn",
            expect.objectContaining({
                input: expect.objectContaining({
                    selection: expect.objectContaining({
                        model_id: "wide-model",
                        options: { model: "wide-model" },
                    }),
                }),
            }),
        );
        const remaining =
            useChatStore.getState().queuedMessagesBySessionId[sessionId];
        expect(
            remaining?.find((item) => item.id === "second-queued-turn")
                ?.optionsSnapshot,
        ).toEqual({ model: "wide-model" });
        expect(
            remaining?.find((item) => item.id === "other-model-turn")
                ?.optionsSnapshot,
        ).toEqual({ model: "test-model", reasoning_effort: "high" });
        await vi.waitFor(() => {
            expect(
                savedHistory?.conversation_bindings?.preferred_selection
                    .options,
            ).toEqual({ model: "wide-model" });
        });
        const history = savedHistory!;
        resetChatStore();
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_load_session_histories") return [history];
            if (
                command === "ai_create_session" ||
                command === "ai_load_session"
            )
                return liveSession;
            if (command === "ai_load_session_history_page")
                return {
                    session_id: history.session_id,
                    total_messages: history.messages.length,
                    start_index: 0,
                    end_index: history.messages.length,
                    messages: history.messages,
                };
            return defaultInvokeImplementation(command, args);
        });
        await useChatStore.getState().initialize();
        expect(
            useChatStore.getState().conversationsById[conversationId]
                ?.preferredSelection.options,
        ).toEqual({ model: "wide-model" });
    });

    it("drops an ACP option removed after applying the selected model", async () => {
        await useChatStore.getState().initialize();

        const sourceSessionId = getActiveSessionId();
        const conversationId = useChatStore.getState().activeConversationId!;
        const runtimeId = "provider-with-model-specific-options";
        const modelOption = {
            id: "model",
            runtime_id: runtimeId,
            category: "model" as const,
            label: "Model",
            type: "select" as const,
            value: "sonnet",
            options: [
                { value: "sonnet", label: "Sonnet" },
                { value: "haiku", label: "Haiku" },
            ],
        };
        const effortOption = {
            id: "effort",
            runtime_id: runtimeId,
            category: "reasoning" as const,
            label: "Effort",
            type: "select" as const,
            value: "high",
            options: [{ value: "high", label: "High" }],
        };
        const models = [
            {
                id: "sonnet",
                runtime_id: runtimeId,
                name: "Sonnet",
                description: "Supports effort.",
            },
            {
                id: "haiku",
                runtime_id: runtimeId,
                name: "Haiku",
                description: "Does not expose effort.",
            },
        ];
        const liveSession = {
            session_id: "model-specific-session",
            runtime_id: runtimeId,
            model_id: "sonnet",
            mode_id: "",
            status: "idle" as const,
            models,
            modes: [],
            config_options: [modelOption, effortOption],
        };
        const haikuSession = {
            ...liveSession,
            model_id: "haiku",
            config_options: [{ ...modelOption, value: "haiku" }],
        };
        useChatStore.setState((state) => ({
            runtimes: [
                ...state.runtimes,
                {
                    runtime: {
                        id: runtimeId,
                        name: "Model-specific Provider",
                        description: "Provider with model-specific options.",
                        capabilities: ["create_session"],
                    },
                    models: models.map((model) => ({
                        id: model.id,
                        runtimeId,
                        name: model.name,
                        description: model.description,
                    })),
                    modes: [],
                    configOptions: [
                        {
                            ...modelOption,
                            runtimeId,
                        },
                        {
                            ...effortOption,
                            runtimeId,
                        },
                    ],
                },
            ],
            setupStatusByRuntimeId: {
                ...state.setupStatusByRuntimeId,
                [runtimeId]: {
                    ...readySetupStatusState,
                    runtimeId,
                },
            },
        }));
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_create_session") return liveSession;
            if (command === "ai_set_config_option") {
                expect(args).toMatchObject({
                    input: { option_id: "model", value: "haiku" },
                });
                return haikuSession;
            }
            if (command === "ai_start_conversation_turn") {
                expect(args).toMatchObject({
                    input: {
                        conversation_id: conversationId,
                        runtime_id: runtimeId,
                        session_id: liveSession.session_id,
                        selection: {
                            runtime_id: runtimeId,
                            model_id: "haiku",
                            mode_id: "",
                            options: { model: "haiku" },
                        },
                    },
                });
                return null;
            }
            if (command === "ai_send_message") {
                return { ...haikuSession, status: "streaming" };
            }
            return defaultInvokeImplementation(command, args);
        });

        useChatStore.getState().setConversationTurnSelection(conversationId, {
            runtimeId,
            modelId: "haiku",
            modeId: "",
            options: { model: "haiku", effort: "high" },
        });
        useChatStore
            .getState()
            .setComposerParts(createTextParts("Use Haiku"), sourceSessionId);
        await useChatStore.getState().sendMessage(sourceSessionId);

        expect(
            invokeMock.mock.calls.filter(
                ([command]) => command === "ai_start_conversation_turn",
            ),
        ).toHaveLength(1);
    });

    it("normalizes a queued mode removed after applying the selected model", async () => {
        await useChatStore.getState().initialize();

        const sourceSessionId = getActiveSessionId();
        const conversationId = useChatStore.getState().activeConversationId!;
        const runtimeId = "provider-with-model-specific-modes";
        const modelOption = {
            id: "model",
            runtime_id: runtimeId,
            category: "model" as const,
            label: "Model",
            type: "select" as const,
            value: "sonnet",
            options: [
                { value: "sonnet", label: "Sonnet" },
                { value: "haiku", label: "Haiku" },
            ],
        };
        const modeOption = {
            id: "mode",
            runtime_id: runtimeId,
            category: "mode" as const,
            label: "Approval Mode",
            type: "select" as const,
            value: "auto",
            options: [
                { value: "auto", label: "Auto" },
                { value: "default", label: "Default" },
            ],
        };
        const models = [
            {
                id: "sonnet",
                runtime_id: runtimeId,
                name: "Sonnet",
                description: "Supports auto mode.",
            },
            {
                id: "haiku",
                runtime_id: runtimeId,
                name: "Haiku",
                description: "Supports default mode only.",
            },
        ];
        const modes = [
            {
                id: "auto",
                runtime_id: runtimeId,
                name: "Auto",
                description: "Automatic approval.",
                disabled: false,
            },
            {
                id: "default",
                runtime_id: runtimeId,
                name: "Default",
                description: "Default approval.",
                disabled: false,
            },
        ];
        const liveSession = {
            session_id: "model-specific-mode-session",
            runtime_id: runtimeId,
            model_id: "sonnet",
            mode_id: "auto",
            status: "idle" as const,
            models,
            modes,
            config_options: [modelOption, modeOption],
        };
        const haikuSession = {
            ...liveSession,
            model_id: "haiku",
            mode_id: "default",
            modes: [modes[1]],
            config_options: [
                { ...modelOption, value: "haiku" },
                {
                    ...modeOption,
                    value: "default",
                    options: [{ value: "default", label: "Default" }],
                },
            ],
        };
        useChatStore.setState((state) => ({
            runtimes: [
                ...state.runtimes,
                {
                    runtime: {
                        id: runtimeId,
                        name: "Model-specific Mode Provider",
                        description: "Provider with model-specific modes.",
                        capabilities: ["create_session"],
                    },
                    models: models.map((model) => ({
                        id: model.id,
                        runtimeId,
                        name: model.name,
                        description: model.description,
                    })),
                    modes: modes.map((mode) => ({
                        id: mode.id,
                        runtimeId,
                        name: mode.name,
                        description: mode.description,
                        disabled: mode.disabled,
                    })),
                    configOptions: [modelOption, modeOption].map((option) => ({
                        ...option,
                        runtimeId,
                    })),
                },
            ],
            setupStatusByRuntimeId: {
                ...state.setupStatusByRuntimeId,
                [runtimeId]: {
                    ...readySetupStatusState,
                    runtimeId,
                },
            },
        }));
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_create_session") return liveSession;
            if (command === "ai_set_config_option") {
                expect(args).toMatchObject({
                    input: { option_id: "model", value: "haiku" },
                });
                return haikuSession;
            }
            if (command === "ai_set_mode") {
                throw new Error("The removed auto mode must not be sent.");
            }
            if (command === "ai_start_conversation_turn") {
                expect(args).toMatchObject({
                    input: {
                        conversation_id: conversationId,
                        runtime_id: runtimeId,
                        session_id: liveSession.session_id,
                        selection: {
                            runtime_id: runtimeId,
                            model_id: "haiku",
                            mode_id: "default",
                            options: { model: "haiku", mode: "default" },
                        },
                    },
                });
                return null;
            }
            if (command === "ai_send_message") {
                return { ...haikuSession, status: "streaming" };
            }
            return defaultInvokeImplementation(command, args);
        });

        useChatStore.getState().setConversationTurnSelection(conversationId, {
            runtimeId,
            modelId: "haiku",
            modeId: "auto",
            options: { model: "haiku", mode: "auto" },
        });
        useChatStore
            .getState()
            .setComposerParts(createTextParts("Use Haiku"), sourceSessionId);
        await useChatStore.getState().sendMessage(sourceSessionId);

        expect(
            invokeMock.mock.calls.filter(
                ([command]) => command === "ai_set_mode",
            ),
        ).toHaveLength(0);
        expect(
            invokeMock.mock.calls.filter(
                ([command]) => command === "ai_start_conversation_turn",
            ),
        ).toHaveLength(1);
    });

    it("applies an ACP option exposed only after selecting the target model", async () => {
        await useChatStore.getState().initialize();

        const sourceSessionId = getActiveSessionId();
        const conversationId = useChatStore.getState().activeConversationId!;
        const runtimeId = "provider-with-late-model-options";
        const modelOption = {
            id: "model",
            runtime_id: runtimeId,
            category: "model" as const,
            label: "Model",
            type: "select" as const,
            value: "haiku",
            options: [
                { value: "haiku", label: "Haiku" },
                { value: "opus", label: "Opus" },
            ],
        };
        const effortOption = {
            id: "effort",
            runtime_id: runtimeId,
            category: "reasoning" as const,
            label: "Effort",
            type: "select" as const,
            value: "medium",
            options: [
                { value: "medium", label: "Medium" },
                { value: "high", label: "High" },
            ],
        };
        const models = [
            {
                id: "haiku",
                runtime_id: runtimeId,
                name: "Haiku",
                description: "Does not expose effort.",
            },
            {
                id: "opus",
                runtime_id: runtimeId,
                name: "Opus",
                description: "Exposes effort after selection.",
            },
        ];
        const initialSession = {
            session_id: "late-options-session",
            runtime_id: runtimeId,
            model_id: "haiku",
            mode_id: "",
            status: "idle" as const,
            models,
            modes: [],
            config_options: [modelOption],
        };
        const opusSession = {
            ...initialSession,
            model_id: "opus",
            config_options: [
                { ...modelOption, value: "opus" },
                effortOption,
            ],
        };
        const configuredSession = {
            ...opusSession,
            config_options: [
                { ...modelOption, value: "opus" },
                { ...effortOption, value: "high" },
            ],
        };
        useChatStore.setState((state) => ({
            runtimes: [
                ...state.runtimes,
                {
                    runtime: {
                        id: runtimeId,
                        name: "Late Options Provider",
                        description: "Provider with model-specific options.",
                        capabilities: ["create_session"],
                    },
                    models: models.map((model) => ({
                        id: model.id,
                        runtimeId,
                        name: model.name,
                        description: model.description,
                    })),
                    modes: [],
                    configOptions: [{ ...modelOption, runtimeId }],
                },
            ],
            setupStatusByRuntimeId: {
                ...state.setupStatusByRuntimeId,
                [runtimeId]: {
                    ...readySetupStatusState,
                    runtimeId,
                },
            },
        }));
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_create_session") return initialSession;
            if (command === "ai_set_config_option") {
                const input = (args as {
                    input?: { option_id?: string; value?: string };
                }).input;
                if (input?.option_id === "model") return opusSession;
                if (input?.option_id === "effort") return configuredSession;
            }
            if (command === "ai_start_conversation_turn") {
                expect(args).toMatchObject({
                    input: {
                        conversation_id: conversationId,
                        runtime_id: runtimeId,
                        session_id: initialSession.session_id,
                        selection: {
                            runtime_id: runtimeId,
                            model_id: "opus",
                            mode_id: "",
                            options: { model: "opus", effort: "high" },
                        },
                    },
                });
                return null;
            }
            if (command === "ai_send_message") {
                return { ...configuredSession, status: "streaming" };
            }
            return defaultInvokeImplementation(command, args);
        });

        useChatStore.getState().setConversationTurnSelection(conversationId, {
            runtimeId,
            modelId: "opus",
            modeId: "",
            options: { model: "opus", effort: "high" },
        });
        useChatStore
            .getState()
            .setComposerParts(createTextParts("Use high effort"), sourceSessionId);
        await useChatStore.getState().sendMessage(sourceSessionId);

        expect(
            invokeMock.mock.calls.filter(
                ([command]) => command === "ai_set_config_option",
            ),
        ).toEqual([
            [
                "ai_set_config_option",
                expect.objectContaining({
                    input: expect.objectContaining({
                        option_id: "model",
                        value: "opus",
                    }),
                }),
            ],
            [
                "ai_set_config_option",
                expect.objectContaining({
                    input: expect.objectContaining({
                        option_id: "effort",
                        value: "high",
                    }),
                }),
            ],
        ]);
    });

    it("persists the selected provider native session before the first message", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();

        const sourceSessionId = getActiveSessionId();
        const conversationId = useChatStore.getState().activeConversationId!;
        const providerBSession = {
            ...sessionPayload,
            session_id: "provider-b-session-1",
            runtime_id: "provider-b",
            model_id: "model-b",
            models: [],
            modes: [],
            config_options: [],
        };
        useChatStore.setState((state) => ({
            ...state,
            runtimes: [
                ...state.runtimes,
                {
                    runtime: {
                        id: "provider-b",
                        name: "Provider B",
                        description: "Second ACP provider.",
                        capabilities: ["create_session", "resume_session"],
                    },
                    models: [],
                    modes: [],
                    configOptions: [],
                },
            ],
            setupStatusByRuntimeId: {
                ...state.setupStatusByRuntimeId,
                "provider-b": {
                    ...readySetupStatusState,
                    runtimeId: "provider-b",
                },
            },
        }));
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_create_session") {
                const runtimeId = (
                    args as { input?: { runtime_id?: string } } | undefined
                )?.input?.runtime_id;
                return runtimeId === "provider-b"
                    ? providerBSession
                    : sessionPayload;
            }
            if (command === "ai_send_message") {
                expect((args as { sessionId?: string }).sessionId).toBe(
                    "provider-b-session-1",
                );
                return { ...providerBSession, status: "streaming" };
            }
            if (command === "ai_start_conversation_turn") {
                expect(args).toMatchObject({
                    input: {
                        conversation_id: conversationId,
                        runtime_id: "provider-b",
                        session_id: "provider-b-session-1",
                        selection: {
                            runtime_id: "provider-b",
                            model_id: "model-b",
                            mode_id: "default",
                            options: {},
                        },
                    },
                });
                return null;
            }
            return defaultInvokeImplementation(command, args);
        });

        useChatStore.getState().setConversationTurnSelection(conversationId, {
            runtimeId: "provider-b",
            modelId: "model-b",
            modeId: "default",
            options: {},
        });
        useChatStore
            .getState()
            .setComposerParts(
                createTextParts("Start with provider B"),
                sourceSessionId,
            );
        await useChatStore.getState().sendMessage(sourceSessionId);
        await Promise.resolve();

        const acceptedSession =
            useChatStore.getState().sessionsById["provider-b-session-1"]!;
        const activeBinding =
            acceptedSession.conversationBindings?.providerBindings.find(
                (binding) =>
                    binding.bindingId ===
                    acceptedSession.conversationBindings?.activeBindingId,
            );
        expect(acceptedSession).toMatchObject({
            historySessionId: sourceSessionId,
            runtimeId: "provider-b",
            runtimeSessionId: "provider-b-session-1",
        });
        expect(activeBinding).toMatchObject({
            runtimeId: "provider-b",
            runtimeSessionId: "provider-b-session-1",
        });
        expect(
            invokeMock.mock.calls
                .filter(
                    ([command]) => command === "ai_delete_runtime_session",
                )
                .map(([, args]) =>
                    (args as { sessionId?: string }).sessionId,
                ),
        ).toEqual([sourceSessionId]);
        expect(invokeMock).toHaveBeenCalledWith("ai_save_session_history", {
            vaultPath: "/vault",
            history: expect.objectContaining({
                session_id: sourceSessionId,
                runtime_id: "provider-b",
                runtime_session_id: "provider-b-session-1",
                conversation_bindings: expect.objectContaining({
                    provider_bindings: [
                        expect.objectContaining({
                            runtime_id: "provider-b",
                            runtime_session_id: "provider-b-session-1",
                        }),
                    ],
                }),
            }),
        });
    });

    it("validates the requested selection before every conversation turn", async () => {
        await useChatStore.getState().initialize();

        const sessionId = getActiveSessionId();
        const conversationId = useChatStore.getState().activeConversationId!;
        const session = useChatStore.getState().sessionsById[sessionId]!;
        const requestedSelection = getConversationSelection(session);
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_start_conversation_turn") {
                expect(args).toMatchObject({
                    input: {
                        conversation_id: conversationId,
                        runtime_id: session.runtimeId,
                        session_id: sessionId,
                        selection: {
                            runtime_id: requestedSelection.runtimeId,
                            model_id: requestedSelection.modelId,
                            mode_id: requestedSelection.modeId,
                            options: requestedSelection.options,
                        },
                    },
                });
                return null;
            }
            if (command === "ai_send_message") {
                return { ...sessionPayload, status: "streaming" };
            }
            return defaultInvokeImplementation(command, args);
        });

        useChatStore
            .getState()
            .setComposerParts(createTextParts("Continue normally"), sessionId);
        await useChatStore.getState().sendMessage(sessionId);

        expect(
            invokeMock.mock.calls.filter(
                ([command]) => command === "ai_start_conversation_turn",
            ),
        ).toHaveLength(1);
    });

    it("keeps the source runtime session when the initial provider turn fails", async () => {
        await useChatStore.getState().initialize();

        const sourceSessionId = getActiveSessionId();
        const conversationId = useChatStore.getState().activeConversationId!;
        const providerBSessionId = "provider-b-failed-session";
        const providerBSession = {
            ...sessionPayload,
            session_id: providerBSessionId,
            runtime_id: "provider-b",
            model_id: "model-b",
            models: [],
            modes: [],
            config_options: [],
        };
        useChatStore.setState((state) => ({
            ...state,
            runtimes: [
                ...state.runtimes,
                {
                    runtime: {
                        id: "provider-b",
                        name: "Provider B",
                        description: "Second ACP provider.",
                        capabilities: ["create_session"],
                    },
                    models: [],
                    modes: [],
                    configOptions: [],
                },
            ],
            setupStatusByRuntimeId: {
                ...state.setupStatusByRuntimeId,
                "provider-b": {
                    ...readySetupStatusState,
                    runtimeId: "provider-b",
                },
            },
        }));
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_create_session") {
                const runtimeId = (
                    args as { input?: { runtime_id?: string } } | undefined
                )?.input?.runtime_id;
                return runtimeId === "provider-b"
                    ? providerBSession
                    : sessionPayload;
            }
            if (command === "ai_start_conversation_turn") return null;
            if (command === "ai_send_message") {
                throw new Error("Provider B rejected the turn");
            }
            return defaultInvokeImplementation(command, args);
        });

        useChatStore.getState().setConversationTurnSelection(conversationId, {
            runtimeId: "provider-b",
            modelId: "model-b",
            modeId: "default",
            options: {},
        });
        useChatStore
            .getState()
            .setComposerParts(
                createTextParts("Try provider B"),
                sourceSessionId,
            );
        await useChatStore.getState().sendMessage(sourceSessionId);

        expect(
            invokeMock.mock.calls
                .filter(
                    ([command]) => command === "ai_delete_runtime_session",
                )
                .map(([, args]) =>
                    (args as { sessionId?: string }).sessionId,
                ),
        ).toEqual([providerBSessionId]);
        expect(
            useChatStore.getState().sessionsById[sourceSessionId],
        ).toBeDefined();
    });

    it("rejects an unavailable requested option before sending", async () => {
        await useChatStore.getState().initialize();

        const sessionId = getActiveSessionId();
        const conversationId = useChatStore.getState().activeConversationId!;
        const session = useChatStore.getState().sessionsById[sessionId]!;
        const selection = getConversationSelection(session);
        useChatStore.getState().setConversationTurnSelection(conversationId, {
            ...selection,
            options: {
                ...selection.options,
                unavailable_option: "requested-value",
            },
        });
        useChatStore
            .getState()
            .setComposerParts(createTextParts("Do not send this"), sessionId);
        invokeMock.mockClear();

        await useChatStore.getState().sendMessage(sessionId);

        expect(
            invokeMock.mock.calls.some(
                ([command]) => command === "ai_start_conversation_turn",
            ),
        ).toBe(false);
        expect(
            invokeMock.mock.calls.some(
                ([command]) => command === "ai_send_message",
            ),
        ).toBe(false);
        expect(
            useChatStore.getState().sessionsById[sessionId]?.messages.at(-1),
        ).toMatchObject({
            kind: "error",
            content:
                "The selected ACP option is unavailable: unavailable_option",
        });
    });

    it("keeps a started conversation bound to its active provider", async () => {
        await useChatStore.getState().initialize();

        const sourceSessionId = getActiveSessionId();
        const conversationId =
            useChatStore.getState().activeConversationId!;
        useChatStore.setState((state) => ({
            ...state,
            runtimes: [
                ...state.runtimes,
                {
                    runtime: {
                        id: "provider-b",
                        name: "Provider B",
                        description: "Second ACP provider.",
                        capabilities: ["create_session"],
                    },
                    models: [],
                    modes: [],
                    configOptions: [],
                },
            ],
            setupStatusByRuntimeId: {
                ...state.setupStatusByRuntimeId,
                "provider-b": {
                    ...readySetupStatusState,
                    runtimeId: "provider-b",
                },
            },
            sessionsById: {
                ...state.sessionsById,
                [sourceSessionId]: {
                    ...state.sessionsById[sourceSessionId]!,
                    status: "idle",
                    messages: [
                        {
                            id: "existing",
                            role: "user",
                            kind: "text",
                            content: "Existing transcript",
                            timestamp: 1,
                        },
                    ],
                },
            },
        }));
        const targetSelection = {
            runtimeId: "provider-b",
            modelId: "model-b",
            modeId: "default",
            options: {},
        };

        useChatStore
            .getState()
            .setConversationTurnSelection(conversationId, targetSelection);

        const selectionAfterAttempt =
            updateConversationBindingsFromLegacySession(
                useChatStore.getState().sessionsById[sourceSessionId]!,
            ).preferredSelection;
        expect(selectionAfterAttempt.runtimeId).toBe("codex-acp");

        useChatStore
            .getState()
            .setComposerParts(createTextParts("Keep this draft"), sourceSessionId);
        invokeMock.mockClear();

        await useChatStore
            .getState()
            .startConversationTurn(conversationId, targetSelection);

        expect(
            invokeMock.mock.calls.some(([command]) =>
                [
                    "ai_create_session",
                    "ai_start_conversation_turn",
                    "ai_send_message",
                ].includes(command),
            ),
        ).toBe(false);
        expect(
            serializeComposerParts(
                useChatStore.getState().composerPartsBySessionId[
                    sourceSessionId
                ] ?? [],
            ),
        ).toContain("Keep this draft");
        expect(
            useChatStore.getState().sessionsById[sourceSessionId]?.runtimeId,
        ).toBe("codex-acp");
    });

    it("ignores a persisted cross-provider selection when sending", async () => {
        await useChatStore.getState().initialize();

        const sourceSessionId = getActiveSessionId();
        const sourceSession = useChatStore.getState().sessionsById[
            sourceSessionId
        ]!;
        const conversationBindings =
            updateConversationBindingsFromLegacySession(sourceSession);
        conversationBindings.preferredSelection = {
            runtimeId: "provider-b",
            modelId: "model-b",
            modeId: "default",
            options: {},
        };
        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [sourceSessionId]: {
                    ...sourceSession,
                    status: "idle",
                    runtimeState: "live",
                    conversationBindings,
                    messages: [
                        {
                            id: "existing",
                            role: "user",
                            kind: "text",
                            content: "Existing transcript",
                            timestamp: 1,
                        },
                    ],
                },
            },
        }));
        let sentContent = "";
        invokeMock.mockClear();
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_send_message") {
                sentContent = (args as { content: string }).content;
                return {
                    ...sessionPayload,
                    session_id: sourceSessionId,
                    status: "streaming",
                };
            }
            return defaultInvokeImplementation(command, args);
        });

        useChatStore
            .getState()
            .setComposerParts(createTextParts("Continue here"), sourceSessionId);
        await useChatStore.getState().sendMessage(sourceSessionId);

        expect(sentContent).toBe("Continue here");
        expect(
            invokeMock.mock.calls.some(
                ([command]) => command === "ai_create_session",
            ),
        ).toBe(false);
        expect(
            useChatStore.getState().sessionsById[sourceSessionId]?.runtimeId,
        ).toBe("codex-acp");
    });

    it("omits internal runtime user echoes from saved transcript recovery prompts", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        let sentContent = "";

        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    runtimeState: "live",
                    status: "idle",
                    resumeContextPending: true,
                    messages: [
                        {
                            id: "local-user",
                            role: "user",
                            kind: "text",
                            content: "(7) Es un reloj de feri... elimina esto",
                            timestamp: 10,
                        },
                        {
                            id: "runtime-user-selection",
                            role: "user",
                            kind: "text",
                            content:
                                '<attached_selection name="(7) Es un reloj de feri...">\nEs un reloj de feria.\n</attached_selection>\n\n/Users/jfg/Desktop/testing/cuento.md:7-7 elimina esto',
                            timestamp: 11,
                        },
                        {
                            id: "runtime-user-resume",
                            role: "user",
                            kind: "text",
                            title: "User",
                            content:
                                "Use the saved transcript below as prior conversation context for this session.\n\nSaved transcript:\nUser: leaked\n\nNew user message: leaked",
                            timestamp: 12,
                        },
                        {
                            id: "assistant",
                            role: "assistant",
                            kind: "text",
                            content: "Done.",
                            timestamp: 13,
                        },
                    ],
                },
            },
        }));

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_send_message") {
                sentContent = (args as { content: string }).content;
                return {
                    ...sessionPayload,
                    session_id: activeSessionId,
                    status: "streaming",
                };
            }

            return defaultInvokeImplementation(command, args);
        });

        useChatStore
            .getState()
            .setComposerParts(createTextParts("Sigue"), activeSessionId);

        await useChatStore.getState().sendMessage(activeSessionId);

        expect(sentContent).toContain("Saved transcript:");
        expect(sentContent).toContain(
            "User: (7) Es un reloj de feri... elimina esto",
        );
        expect(sentContent).toContain("Assistant: Done.");
        expect(sentContent).not.toContain("<attached_selection");
        expect(sentContent).not.toContain("New user message: leaked");
        expect(sentContent).toContain("New user message: Sigue");
    });

    it("loads the full saved transcript before sending live Codex recovery prompts", async () => {
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [],
        });
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        let sentContent = "";

        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    historySessionId: "history-live-pending",
                    runtimeState: "live",
                    status: "idle",
                    resumeContextPending: true,
                    persistedMessageCount: 2,
                    loadedPersistedMessageStart: 1,
                    messages: [
                        {
                            id: "m2",
                            role: "assistant",
                            kind: "text",
                            content: "Tail context only",
                            timestamp: 20,
                        },
                    ],
                },
            },
        }));

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_load_session_history_page") {
                expect(args).toMatchObject({
                    sessionId: "history-live-pending",
                    vaultPath: "/vault",
                    startIndex: 0,
                    limit: 2,
                });
                return {
                    session_id: "history-live-pending",
                    total_messages: 2,
                    start_index: 0,
                    end_index: 2,
                    messages: [
                        {
                            id: "m1",
                            role: "user",
                            kind: "text",
                            content: "Older recovered context",
                            timestamp: 10,
                        },
                        {
                            id: "m2",
                            role: "assistant",
                            kind: "text",
                            content: "Tail context only",
                            timestamp: 20,
                        },
                    ],
                };
            }

            if (command === "ai_send_message") {
                sentContent = (args as { content: string }).content;
                return {
                    ...sessionPayload,
                    session_id: activeSessionId,
                    status: "streaming",
                };
            }

            return defaultInvokeImplementation(command, args);
        });

        useChatStore
            .getState()
            .setComposerParts(createTextParts("Continue"), activeSessionId);

        await useChatStore.getState().sendMessage(activeSessionId);

        expect(sentContent).toContain("Saved transcript:");
        expect(sentContent).toContain("User: Older recovered context");
        expect(sentContent).toContain("Assistant: Tail context only");
        expect(
            useChatStore.getState().sessionsById[activeSessionId]
                ?.resumeContextPending,
        ).toBe(false);
    });

    it("keeps pending resume context across backend upserts until a prompt sends", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        let sentContent = "";

        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    runtimeState: "live",
                    status: "idle",
                    resumeContextPending: true,
                    messages: [
                        {
                            id: "m1",
                            role: "user",
                            kind: "text",
                            content: "Do not drop me on config refresh",
                            timestamp: 10,
                        },
                    ],
                },
            },
        }));

        const pendingSession =
            useChatStore.getState().sessionsById[activeSessionId]!;
        useChatStore.getState().upsertSession({
            ...pendingSession,
            resumeContextPending: false,
            messages: [],
            attachments: [],
            status: "idle",
        });

        expect(
            useChatStore.getState().sessionsById[activeSessionId]
                ?.resumeContextPending,
        ).toBe(true);

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_send_message") {
                sentContent = (args as { content: string }).content;
                return {
                    ...sessionPayload,
                    session_id: activeSessionId,
                    status: "streaming",
                };
            }

            return defaultInvokeImplementation(command, args);
        });

        useChatStore
            .getState()
            .setComposerParts(createTextParts("Now continue"), activeSessionId);

        await useChatStore.getState().sendMessage(activeSessionId);

        expect(sentContent).toContain("Saved transcript:");
        expect(sentContent).toContain("User: Do not drop me on config refresh");
        expect(
            useChatStore.getState().sessionsById[activeSessionId]
                ?.resumeContextPending,
        ).toBe(false);
    });

    it("detaches live Codex sessions when the backend has no connected runtime handle", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    runtimeState: "live",
                    status: "idle",
                    resumeContextPending: false,
                    messages: [
                        {
                            id: "m1",
                            role: "assistant",
                            kind: "text",
                            content: "Recovered answer",
                            timestamp: 10,
                        },
                    ],
                },
            },
        }));

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_send_message") {
                throw new Error("AI runtime session is not connected.");
            }

            return defaultInvokeImplementation(command, args);
        });

        useChatStore
            .getState()
            .setComposerParts(createTextParts("Continue"), activeSessionId);

        await useChatStore.getState().sendMessage(activeSessionId);

        expect(
            useChatStore.getState().sessionsById[activeSessionId],
        ).toMatchObject({
            status: "error",
            runtimeState: "detached",
            isPersistedSession: true,
            resumeContextPending: true,
        });
        expect(
            useChatStore
                .getState()
                .sessionsById[activeSessionId]?.messages.some(
                    (message) =>
                        message.kind === "status" &&
                        message.content ===
                            "The AI runtime lost its connection. Reconnecting with saved context...",
                ),
        ).toBe(true);
    });

    it("aborts resume when the required persisted transcript page cannot be loaded", async () => {
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [],
        });

        useChatStore.setState((state) => ({
            ...state,
            runtimes: [
                {
                    runtime: runtimePayload[0].runtime,
                    models: [],
                    modes: [],
                    configOptions: [],
                },
            ],
            sessionsById: {
                "persisted:history-1": {
                    sessionId: "persisted:history-1",
                    historySessionId: "history-1",
                    status: "idle",
                    runtimeId: "codex-acp",
                    modelId: "test-model",
                    modeId: "default",
                    models: [],
                    modes: [],
                    configOptions: [],
                    messages: [],
                    attachments: [],
                    runtimeState: "persisted_only",
                    isPersistedSession: true,
                    persistedMessageCount: 80,
                    loadedPersistedMessageStart: null,
                    persistedTitle: "Saved session",
                    persistedPreview: "Saved session",
                    resumeContextPending: false,
                },
            },
            sessionOrder: ["persisted:history-1"],
            activeSessionId: "persisted:history-1",
            selectedRuntimeId: "codex-acp",
            composerPartsBySessionId: {
                "persisted:history-1": [],
            },
        }));

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_load_session_history_page") {
                throw new Error("disk read failed");
            }
            if (command === "ai_create_session") {
                throw new Error("resume should stop before creating a session");
            }
            return defaultInvokeImplementation(command, args);
        });

        const nextSessionId = await useChatStore
            .getState()
            .resumeSession("persisted:history-1");

        expect(nextSessionId).toBeNull();
        expect(
            invokeMock.mock.calls.some(
                ([command]) => command === "ai_create_session",
            ),
        ).toBe(false);
        expect(
            useChatStore
                .getState()
                .sessionsById["persisted:history-1"]?.messages.at(-1),
        ).toMatchObject({
            kind: "error",
            content:
                "Could not reconnect this chat. Start a new session with saved transcript context?",
        });
        expect(
            useChatStore.getState().sessionsById["persisted:history-1"]
                ?.resumeReconnectFailed,
        ).toBe(true);
    });

    it("surfaces runtime configuration errors when a saved chat cannot reconnect", async () => {
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [],
        });

        useChatStore.setState((state) => ({
            ...state,
            runtimes: [
                {
                    runtime: runtimePayload[0].runtime,
                    models: [],
                    modes: [],
                    configOptions: [],
                },
            ],
            sessionsById: {
                "persisted:history-1": {
                    sessionId: "persisted:history-1",
                    historySessionId: "history-1",
                    status: "idle",
                    runtimeId: "codex-acp",
                    modelId: "test-model",
                    modeId: "default",
                    models: [],
                    modes: [],
                    configOptions: [],
                    messages: [],
                    attachments: [],
                    runtimeState: "persisted_only",
                    isPersistedSession: true,
                    persistedMessageCount: 2,
                    loadedPersistedMessageStart: null,
                    resumeContextPending: false,
                },
            },
            sessionOrder: ["persisted:history-1"],
            activeSessionId: "persisted:history-1",
            selectedRuntimeId: "codex-acp",
        }));

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_create_session") {
                throw new Error(
                    'Internal error: "The AI runtime process exited with status exit status: 1. The AI runtime configuration is invalid. AWS_SECRET_ACCESS_KEY=private-value"',
                );
            }
            return defaultInvokeImplementation(command, args);
        });

        const nextSessionId = await useChatStore
            .getState()
            .resumeSession("persisted:history-1");

        expect(nextSessionId).toBeNull();
        expect(
            useChatStore
                .getState()
                .sessionsById["persisted:history-1"]?.messages.at(-1),
        ).toMatchObject({
            kind: "error",
            content:
                "Could not reconnect this chat because the AI runtime configuration is invalid. Review its configuration and try again.",
        });
        expect(
            useChatStore.getState().sessionsById["persisted:history-1"]
                ?.resumeReconnectFailed,
        ).toBe(true);

        await useChatStore.getState().resumeSession("persisted:history-1");
        const configurationErrors =
            useChatStore
                .getState()
                .sessionsById["persisted:history-1"]?.messages.filter(
                    (message) =>
                        message.kind === "error" &&
                        message.content.startsWith(
                            "Could not reconnect this chat because the AI runtime configuration is invalid.",
                        ),
                ) ?? [];
        expect(configurationErrors).toHaveLength(1);
    });

    it("blocks removed Gemini ACP saved chats instead of reconnecting them", async () => {
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [],
        });

        useChatStore.setState((state) => ({
            ...state,
            sessionsById: {
                "persisted:gemini-history": {
                    sessionId: "persisted:gemini-history",
                    historySessionId: "gemini-history",
                    status: "idle",
                    runtimeId: "gemini-acp",
                    modelId: "gemini-pro",
                    modeId: "default",
                    models: [],
                    modes: [],
                    configOptions: [],
                    messages: [],
                    attachments: [],
                    runtimeState: "persisted_only",
                    isPersistedSession: true,
                    persistedMessageCount: 4,
                    loadedPersistedMessageStart: null,
                    resumeContextPending: false,
                },
            },
            sessionOrder: ["persisted:gemini-history"],
            activeSessionId: "persisted:gemini-history",
            selectedRuntimeId: "codex-acp",
        }));

        invokeMock.mockImplementation(async (command, args) => {
            if (
                command === "ai_create_session" ||
                command === "ai_resume_runtime_session" ||
                command === "ai_load_session_history_page"
            ) {
                throw new Error("Gemini ACP chats should not reconnect");
            }
            return defaultInvokeImplementation(command, args);
        });

        const nextSessionId = await useChatStore
            .getState()
            .resumeSession("persisted:gemini-history");

        expect(nextSessionId).toBeNull();
        expect(
            invokeMock.mock.calls.some(
                ([command]) =>
                    command === "ai_create_session" ||
                    command === "ai_resume_runtime_session" ||
                    command === "ai_load_session_history_page",
            ),
        ).toBe(false);
        expect(
            useChatStore
                .getState()
                .sessionsById["persisted:gemini-history"]?.messages.at(-1),
        ).toMatchObject({
            kind: "error",
            content: REMOVED_GEMINI_ACP_COMPOSER_MESSAGE,
        });
        expect(
            useChatStore.getState().sessionsById["persisted:gemini-history"]
                ?.resumeReconnectFailed,
        ).toBe(true);
    });

    it("deduplicates repeated saved-chat reconnect failures", async () => {
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [],
        });

        useChatStore.setState((state) => ({
            ...state,
            runtimes: [
                {
                    runtime: runtimePayload[0].runtime,
                    models: [],
                    modes: [],
                    configOptions: [],
                },
            ],
            sessionsById: {
                "persisted:history-1": {
                    sessionId: "persisted:history-1",
                    historySessionId: "history-1",
                    status: "idle",
                    runtimeId: "codex-acp",
                    modelId: "test-model",
                    modeId: "default",
                    models: [],
                    modes: [],
                    configOptions: [],
                    messages: [],
                    attachments: [],
                    runtimeState: "persisted_only",
                    isPersistedSession: true,
                    persistedMessageCount: 80,
                    loadedPersistedMessageStart: null,
                    resumeContextPending: false,
                },
            },
            sessionOrder: ["persisted:history-1"],
            activeSessionId: "persisted:history-1",
            selectedRuntimeId: "codex-acp",
        }));

        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_load_session_history_page") {
                throw new Error("disk read failed");
            }
            return defaultInvokeImplementation(command);
        });

        await useChatStore.getState().resumeSession("persisted:history-1");
        await useChatStore.getState().resumeSession("persisted:history-1");

        const failedMessages =
            useChatStore
                .getState()
                .sessionsById["persisted:history-1"]?.messages.filter(
                    (message) =>
                        message.kind === "error" &&
                        message.content ===
                            "Could not reconnect this chat. Start a new session with saved transcript context?",
                ) ?? [];

        expect(failedMessages).toHaveLength(1);
    });

    it("dismisses persisted reconnect errors and allows manual retry", () => {
        const session = createSessionWithTrackedFiles("persisted:history-1", []);
        useChatStore.setState((state) => ({
            ...state,
            sessionsById: {
                "persisted:history-1": {
                    ...session,
                    sessionId: "persisted:history-1",
                    historySessionId: "history-1",
                    runtimeState: "persisted_only",
                    isPersistedSession: true,
                    resumeReconnectFailed: true,
                    messages: [
                        {
                            id: "error:reconnect",
                            role: "assistant",
                            kind: "error",
                            content:
                                "Could not reconnect this chat. Start a new session with saved transcript context?",
                            timestamp: 10,
                        },
                    ],
                },
            },
            sessionOrder: ["persisted:history-1"],
            activeSessionId: "persisted:history-1",
        }));

        useChatStore
            .getState()
            .dismissMessage("persisted:history-1", "error:reconnect");

        expect(
            useChatStore.getState().sessionsById["persisted:history-1"]
                ?.messages,
        ).toEqual([]);
        expect(
            useChatStore.getState().sessionsById["persisted:history-1"]
                ?.resumeReconnectFailed,
        ).toBe(false);
    });

    it("falls back to transcript context when native saved-chat resume fails", async () => {
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [],
        });

        const persistedSessionId = "persisted:history-native-fallback";
        const historySessionId = "history-native-fallback";
        const previousRuntimeSessionId = "codex-runtime-before-restart";
        const fallbackSessionId = "codex-fallback-live";
        let sentContent = "";
        const persistedSession = {
            ...createSessionWithTrackedFiles(persistedSessionId, []),
            historySessionId,
            runtimeId: "codex-acp",
            runtimeSessionId: previousRuntimeSessionId,
            runtimeState: "persisted_only" as const,
            isPersistedSession: true,
            persistedMessageCount: 2,
            loadedPersistedMessageStart: null,
            resumeContextPending: false,
        };
        const conversationBindings =
            updateConversationBindingsFromLegacySession(persistedSession);
        conversationBindings.providerBindings[0] = {
            ...conversationBindings.providerBindings[0],
            runtimeSessionId: previousRuntimeSessionId,
            contextCursor: "m2",
            contextGeneration: 3,
        };

        useChatStore.setState((state) => ({
            ...state,
            runtimes: [
                {
                    runtime: {
                        ...runtimePayload[0].runtime,
                        capabilities: [
                            ...runtimePayload[0].runtime.capabilities,
                            "resume_session",
                        ],
                    },
                    models: [],
                    modes: [],
                    configOptions: [],
                },
            ],
            sessionsById: {
                [persistedSessionId]: {
                    ...persistedSession,
                    conversationBindings,
                },
            },
            sessionOrder: [persistedSessionId],
            activeSessionId: persistedSessionId,
            selectedRuntimeId: "codex-acp",
        }));

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_load_session_history_page") {
                expect(args).toMatchObject({
                    sessionId: historySessionId,
                    vaultPath: "/vault",
                });
                return {
                    session_id: historySessionId,
                    total_messages: 2,
                    start_index: 0,
                    end_index: 2,
                    messages: [
                        {
                            id: "m1",
                            role: "user",
                            kind: "text",
                            content: "Original saved request",
                            timestamp: 10,
                        },
                        {
                            id: "m2",
                            role: "assistant",
                            kind: "text",
                            content: "Original saved answer",
                            timestamp: 20,
                        },
                    ],
                };
            }
            if (command === "ai_resume_runtime_session") {
                throw new Error(
                    `thread ${previousRuntimeSessionId} already has an active writer`,
                );
            }
            if (command === "ai_create_session") {
                return {
                    ...sessionPayload,
                    session_id: fallbackSessionId,
                };
            }
            if (command === "ai_send_message") {
                sentContent = (args as { content: string }).content;
                return {
                    ...sessionPayload,
                    session_id: fallbackSessionId,
                    status: "streaming",
                };
            }
            return defaultInvokeImplementation(command, args);
        });

        const resumedSessionId = await useChatStore
            .getState()
            .resumeSession(persistedSessionId);

        expect(resumedSessionId).toBe(fallbackSessionId);
        expect(useChatStore.getState().sessionsById[fallbackSessionId]).toMatchObject(
            {
                runtimeState: "live",
                isPersistedSession: false,
                resumeContextPending: true,
                resumeReconnectFailed: false,
                status: "idle",
                activeWorkCycleId: null,
            },
        );
        expect(useChatStore.getState().sessionsById[persistedSessionId]).toBe(
            undefined,
        );
        expect(
            useChatStore
                .getState()
                .sessionsById[fallbackSessionId]?.messages.some(
                    (message) =>
                        message.kind === "error" &&
                        message.content ===
                            "Could not reconnect this chat. Start a new session with saved transcript context?",
                ),
        ).toBe(false);
        expect(
            invokeMock.mock.calls.some(
                ([command]) => command === "ai_create_session",
            ),
        ).toBe(true);

        useChatStore
            .getState()
            .setComposerParts(
                createTextParts("What were we discussing?"),
                fallbackSessionId,
            );
        await useChatStore.getState().sendMessage(fallbackSessionId);

        expect(sentContent).toContain("Saved transcript:");
        expect(sentContent).toContain("User: Original saved request");
        expect(sentContent).toContain("Assistant: Original saved answer");
        expect(sentContent).toContain(
            "New user message: What were we discussing?",
        );
        const recoveredBinding = useChatStore
            .getState()
            .sessionsById[fallbackSessionId]?.conversationBindings?.providerBindings.at(
                0,
            );
        expect(recoveredBinding).toMatchObject({
            runtimeSessionId: fallbackSessionId,
            contextCursor: "m2",
            contextGeneration: 4,
        });
    });

    it("does not ask the runtime backend to load an unknown persisted-only session id", async () => {
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [],
        });

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_load_session") {
                throw new Error("persisted-only ids must not hit the runtime");
            }
            return defaultInvokeImplementation(command, args);
        });

        await useChatStore.getState().loadSession("persisted:history-missing");

        expect(
            invokeMock.mock.calls.some(
                ([command]) => command === "ai_load_session",
            ),
        ).toBe(false);
    });

    it("does not send live runtime commands for persisted-only sessions", async () => {
        useChatStore.setState((state) => ({
            ...state,
            sessionsById: {
                "persisted:history-1": {
                    ...createSessionWithTrackedFiles("persisted:history-1", []),
                    historySessionId: "history-1",
                    runtimeState: "persisted_only",
                    isPersistedSession: true,
                    status: "waiting_permission",
                },
            },
            sessionOrder: ["persisted:history-1"],
            activeSessionId: "persisted:history-1",
        }));

        invokeMock.mockImplementation(async (command, args) =>
            defaultInvokeImplementation(command, args),
        );

        await useChatStore.getState().stopStreaming("persisted:history-1");
        await useChatStore
            .getState()
            .respondPermissionForSession(
                "persisted:history-1",
                "permission-1",
                "allow",
            );

        expect(
            invokeMock.mock.calls.some(
                ([command]) =>
                    command === "ai_cancel_turn" ||
                    command === "ai_respond_permission",
            ),
        ).toBe(false);
    });

    it("treats persisted-prefixed sessions as saved chats even if stale state marks them live", async () => {
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [],
        });

        useChatStore.setState((state) => ({
            ...state,
            runtimes: [
                {
                    runtime: {
                        id: "claude-acp",
                        name: "Claude ACP",
                        description: "Claude runtime embedded as an ACP sidecar.",
                        capabilities: ["create_session", "resume_session"],
                    },
                    models: [],
                    modes: [],
                    configOptions: [],
                },
            ],
            sessionsById: {
                "persisted:history-1": {
                    ...createSessionWithTrackedFiles(
                        "persisted:history-1",
                        [],
                    ),
                    historySessionId: "",
                    runtimeId: "claude-acp",
                    runtimeState: "live",
                    isPersistedSession: false,
                    persistedMessageCount: 0,
                    loadedPersistedMessageStart: 0,
                },
            },
            sessionOrder: ["persisted:history-1"],
            activeSessionId: "persisted:history-1",
        }));

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_load_session") {
                throw new Error("persisted ids must not hit ai_load_session");
            }

            if (command === "ai_resume_runtime_session") {
                expect(args).toMatchObject({
                    input: {
                        runtime_id: "claude-acp",
                        session_id: "history-1",
                    },
                    vaultPath: "/vault",
                });
                return {
                    ...sessionPayload,
                    session_id: "claude-session-1",
                    runtime_id: "claude-acp",
                };
            }

            return defaultInvokeImplementation(command, args);
        });

        await useChatStore.getState().loadSession("persisted:history-1");

        expect(useChatStore.getState().activeSessionId).toBe("claude-session-1");
        expect(
            invokeMock.mock.calls.some(
                ([command, args]) =>
                    command === "ai_resume_runtime_session" &&
                    (args as { input?: { session_id?: string } }).input
                        ?.session_id === "persisted:history-1",
            ),
        ).toBe(false);
    });

    it("resumes a saved chat with the active binding native session id", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });

        const persistedSessionId = "persisted:history-provider-b";
        const historySessionId = "history-provider-b";
        const nativeSessionId = "provider-b-native-session";
        const persistedSession = {
            ...createSessionWithTrackedFiles(persistedSessionId, []),
            historySessionId,
            runtimeId: "provider-b",
            runtimeSessionId: null,
            runtimeState: "persisted_only" as const,
            isPersistedSession: true,
            persistedMessageCount: 0,
            loadedPersistedMessageStart: 0,
        };
        const conversationBindings =
            updateConversationBindingsFromLegacySession(persistedSession);
        conversationBindings.revision = 7;
        conversationBindings.contextSummary = "Preserved canonical summary";
        conversationBindings.transcriptObservation = {
            messageCount: 12,
            updatedAt: 345,
            transcriptFingerprint: "canonical-fingerprint",
        };
        conversationBindings.providerBindings[0] = {
            ...conversationBindings.providerBindings[0],
            bindingId: "binding-provider-b",
            runtimeSessionId: nativeSessionId,
            capabilities: ["resume_session", "permissions"],
            contextCursor: "message-cursor-9",
            contextGeneration: 4,
            createdAt: 100,
            updatedAt: 345,
        };
        conversationBindings.activeBindingId = "binding-provider-b";

        useChatStore.setState((state) => ({
            ...state,
            runtimes: [
                {
                    runtime: {
                        id: "provider-b",
                        name: "Provider B",
                        description: "Second ACP provider.",
                        capabilities: ["create_session", "resume_session"],
                    },
                    models: [],
                    modes: [],
                    configOptions: [],
                },
            ],
            sessionsById: {
                [persistedSessionId]: {
                    ...persistedSession,
                    conversationBindings,
                },
            },
            sessionOrder: [persistedSessionId],
            activeSessionId: persistedSessionId,
            selectedRuntimeId: "provider-b",
        }));
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_resume_runtime_session") {
                expect(args).toMatchObject({
                    input: {
                        runtime_id: "provider-b",
                        session_id: nativeSessionId,
                    },
                    vaultPath: "/vault",
                });
                return {
                    ...sessionPayload,
                    session_id: nativeSessionId,
                    runtime_id: "provider-b",
                };
            }
            return defaultInvokeImplementation(command, args);
        });

        const resumedSessionId = await useChatStore
            .getState()
            .resumeSession(persistedSessionId);

        expect(resumedSessionId).toBe(nativeSessionId);
        expect(
            useChatStore.getState().sessionsById[nativeSessionId]
                ?.conversationBindings,
        ).toEqual(conversationBindings);
        expect(
            invokeMock.mock.calls.some(
                ([command, args]) =>
                    command === "ai_resume_runtime_session" &&
                    (args as { input?: { session_id?: string } }).input
                        ?.session_id === historySessionId,
            ),
        ).toBe(false);
    });

    it("rehydrates Claude histories with their runtime and resumes them natively", async () => {
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [],
        });

        const claudeRuntimePayload = [
            ...runtimePayload,
            {
                runtime: {
                    id: "claude-acp",
                    name: "Claude ACP",
                    description: "Claude runtime embedded as an ACP sidecar.",
                    capabilities: [
                        "create_session",
                        "list_sessions",
                        "resume_session",
                    ],
                },
                models: [],
                modes: [],
                config_options: [],
            },
        ];

        const claudeSessionPayload = {
            session_id: "claude-session-1",
            runtime_id: "claude-acp",
            model_id: "claude-sonnet",
            mode_id: "default",
            status: "idle" as const,
            models: [
                {
                    id: "claude-sonnet",
                    runtime_id: "claude-acp",
                    name: "Claude Sonnet",
                    description: "Claude test model.",
                },
            ],
            modes: [
                {
                    id: "default",
                    runtime_id: "claude-acp",
                    name: "Default",
                    description: "Claude default mode.",
                    disabled: false,
                },
            ],
            config_options: [
                {
                    id: "model",
                    runtime_id: "claude-acp",
                    category: "model",
                    label: "Model",
                    type: "select",
                    value: "claude-sonnet",
                    options: [
                        {
                            value: "claude-sonnet",
                            label: "Claude Sonnet",
                        },
                    ],
                },
            ],
        };

        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_list_runtimes") return claudeRuntimePayload;
            if (command === "ai_get_setup_status") return readySetupStatus;
            if (command === "ai_list_sessions") return [];
            if (command === "ai_load_session_histories") {
                return [
                    {
                        version: 1,
                        session_id: "history-claude-1",
                        runtime_id: "claude-acp",
                        model_id: "claude-sonnet",
                        mode_id: "default",
                        created_at: 10,
                        updated_at: 20,
                        messages: [
                            {
                                id: "m1",
                                role: "user",
                                kind: "text",
                                content: "Recovered Claude chat",
                                timestamp: 20,
                            },
                        ],
                    },
                ];
            }
            if (command === "ai_resume_runtime_session") {
                return claudeSessionPayload;
            }
            if (command === "ai_create_session") {
                throw new Error("should not create a fallback session");
            }
            return sessionPayload;
        });

        await useChatStore.getState().initialize();

        const state = useChatStore.getState();
        expect(state.activeSessionId).toBe("claude-session-1");
        expect(
            state.sessionsById["persisted:history-claude-1"],
        ).toBeUndefined();
        expect(state.sessionsById["claude-session-1"]).toMatchObject({
            historySessionId: "history-claude-1",
            runtimeId: "claude-acp",
            isPersistedSession: false,
            resumeContextPending: false,
        });
        expect(invokeMock).toHaveBeenCalledWith("ai_resume_runtime_session", {
            input: {
                runtime_id: "claude-acp",
                session_id: "history-claude-1",
                additional_roots: [],
            },
            vaultPath: "/vault",
        });
        expect(
            invokeMock.mock.calls.some(
                ([command]) => command === "ai_create_session",
            ),
        ).toBe(false);
    });

    it("preserves a saved child parent when native resume returns a new live session", async () => {
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [],
        });

        useChatStore.setState((state) => ({
            ...state,
            runtimes: [
                {
                    runtime: {
                        ...runtimePayload[0].runtime,
                        capabilities: [
                            ...runtimePayload[0].runtime.capabilities,
                            "resume_session",
                        ],
                    },
                    models: [],
                    modes: [],
                    configOptions: [],
                },
            ],
            sessionsById: {
                "persisted:parent-history": {
                    ...createSessionWithTrackedFiles(
                        "persisted:parent-history",
                        [],
                    ),
                    historySessionId: "parent-history",
                    runtimeId: "codex-acp",
                    runtimeState: "persisted_only",
                    isPersistedSession: true,
                    persistedMessageCount: 1,
                    loadedPersistedMessageStart: 0,
                },
                "persisted:child-history": {
                    ...createSessionWithTrackedFiles(
                        "persisted:child-history",
                        [],
                    ),
                    historySessionId: "child-history",
                    parentSessionId: "parent-history",
                    runtimeId: "codex-acp",
                    runtimeState: "persisted_only",
                    isPersistedSession: true,
                    persistedMessageCount: 1,
                    loadedPersistedMessageStart: null,
                },
            },
            sessionOrder: ["persisted:parent-history", "persisted:child-history"],
            activeSessionId: "persisted:child-history",
            selectedRuntimeId: "codex-acp",
            composerPartsBySessionId: {
                "persisted:child-history": [],
            },
        }));

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_load_session_history_page") {
                return {
                    session_id: "child-history",
                    total_messages: 1,
                    start_index: 0,
                    end_index: 1,
                    messages: [
                        {
                            id: "m-child",
                            role: "user",
                            kind: "text",
                            content: "Saved child prompt",
                            timestamp: 10,
                        },
                    ],
                };
            }

            if (command === "ai_resume_runtime_session") {
                return {
                    ...sessionPayload,
                    session_id: "live-child-session",
                    runtime_session_id: "runtime-child-session",
                };
            }

            return defaultInvokeImplementation(command, args);
        });

        const resumedSessionId = await useChatStore
            .getState()
            .resumeSession("persisted:child-history");

        expect(resumedSessionId).toBe("live-child-session");
        expect(
            useChatStore.getState().sessionsById["live-child-session"],
        ).toMatchObject({
            historySessionId: "child-history",
            parentSessionId: "parent-history",
            runtimeState: "live",
        });
        expect(
            useChatStore.getState().sessionsById["persisted:child-history"],
        ).toBeUndefined();
    });

    it("recreates an empty Claude session with additionalRoots on the first external file send", async () => {
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [],
        });

        const claudeRuntimePayload = [
            {
                runtime: {
                    id: "claude-acp",
                    name: "Claude ACP",
                    description: "Claude runtime embedded as an ACP sidecar.",
                    capabilities: ["create_session", "attachments"],
                },
                models: [],
                modes: [],
                config_options: [],
            },
        ];
        const claudeSetupStatus = {
            ...readySetupStatus,
            runtime_id: "claude-acp",
            binary_path: "/Applications/NeverWrite/claude-agent-acp",
        };
        const claudeSessionPayload = {
            session_id: "claude-session-1",
            runtime_id: "claude-acp",
            model_id: "claude-sonnet",
            mode_id: "default",
            status: "idle" as const,
            models: [
                {
                    id: "claude-sonnet",
                    runtime_id: "claude-acp",
                    name: "Claude Sonnet",
                    description: "Claude test model.",
                },
            ],
            modes: [
                {
                    id: "default",
                    runtime_id: "claude-acp",
                    name: "Default",
                    description: "Claude default mode.",
                    disabled: false,
                },
            ],
            config_options: [],
        };
        const replacementClaudeSessionPayload = {
            ...claudeSessionPayload,
            session_id: "claude-session-2",
            additional_roots: ["/home/user/projects/NeverWrite"],
        };

        let createSessionCount = 0;
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_list_runtimes") return claudeRuntimePayload;
            if (command === "ai_get_setup_status") return claudeSetupStatus;
            if (command === "ai_list_sessions") return [];
            if (command === "ai_create_session") {
                createSessionCount += 1;
                return createSessionCount === 1
                    ? claudeSessionPayload
                    : replacementClaudeSessionPayload;
            }
            if (command === "ai_promote_draft_attachment") {
                expect(args).toMatchObject({
                    vaultPath: "/vault",
                    draftAttachmentId:
                        "da_cccccccccccccccccccccccccccccccc",
                });
                return {
                    attachment_id:
                        "ma_cccccccccccccccccccccccccccccccc",
                    file_name: "pasted-image.png",
                    mime_type: "image/png",
                };
            }
            if (command === "ai_send_message") {
                expect(args).toMatchObject({
                    sessionId: "claude-session-2",
                    attachments: expect.arrayContaining([
                        expect.objectContaining({
                            filePath:
                                "/home/user/projects/NeverWrite/README.md",
                        }),
                        expect.objectContaining({
                            managedAttachmentId:
                                "ma_cccccccccccccccccccccccccccccccc",
                        }),
                    ]),
                });
                return {
                    ...replacementClaudeSessionPayload,
                    status: "streaming",
                };
            }
            if (
                command === "ai_save_session_history" ||
                command === "ai_prune_session_histories"
            ) {
                return undefined;
            }
            return defaultInvokeImplementation(command, args);
        });

        await useChatStore.getState().initialize();

        useChatStore
            .getState()
            .attachFile(
                "/home/user/projects/NeverWrite/README.md",
                "README.md",
                "text/markdown",
            );
        useChatStore
            .getState()
            .setComposerParts([
                { id: "text-replacement", type: "text", text: "Review this " },
                createDraftScreenshotPart(
                    "da_cccccccccccccccccccccccccccccccc" as DraftAttachmentId,
                ),
            ]);

        await useChatStore.getState().sendMessage();

        const state = useChatStore.getState();
        expect(state.activeSessionId).toBe("claude-session-2");
        expect(state.sessionsById["claude-session-1"]).toBeUndefined();
        expect(
            invokeMock.mock.calls.filter(
                ([command]) => command === "ai_create_session",
            ),
        ).toHaveLength(2);
        expect(invokeMock).toHaveBeenCalledWith("ai_create_session", {
            input: {
                runtime_id: "claude-acp",
                additional_roots: null,
            },
            vaultPath: "/vault",
        });
        expect(invokeMock).toHaveBeenCalledWith("ai_create_session", {
            input: {
                runtime_id: "claude-acp",
                additional_roots: ["/home/user/projects/NeverWrite"],
            },
            vaultPath: "/vault",
        });
        expect(invokeMock).toHaveBeenCalledWith("ai_delete_runtime_session", {
            sessionId: "claude-session-1",
        });
        expect(invokeMock).toHaveBeenCalledWith("ai_delete_session_history", {
            vaultPath: "/vault",
            sessionId: "claude-session-1",
        });
        expect(
            invokeMock.mock.calls.some(
                ([command, args]) =>
                    command === "ai_save_session_history" &&
                    JSON.stringify(args).includes(
                        "\"additional_roots\":[\"/home/user/projects/NeverWrite\"]",
                    ),
            ),
        ).toBe(true);
        const replacementUserMessage = state.sessionsById[
            "claude-session-2"
        ]?.messages.find((message) => message.role === "user");
        expect(replacementUserMessage?.attachments).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    managedAttachmentId:
                        "ma_cccccccccccccccccccccccccccccccc",
                }),
            ]),
        );
        expect(JSON.stringify(replacementUserMessage)).not.toContain(
            "draftAttachmentId",
        );
    });

    it("reuses approved additionalRoots when reconnecting a persisted Claude session", async () => {
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [],
        });

        useChatStore.setState((state) => ({
            ...state,
            runtimes: [
                {
                    runtime: {
                        id: "claude-acp",
                        name: "Claude ACP",
                        description: "Claude runtime embedded as an ACP sidecar.",
                        capabilities: ["create_session", "attachments"],
                    },
                    models: [],
                    modes: [],
                    configOptions: [],
                },
            ],
            sessionsById: {
                "persisted:history-1": {
                    sessionId: "persisted:history-1",
                    historySessionId: "history-1",
                    status: "idle",
                    runtimeId: "claude-acp",
                    additionalRoots: ["/home/user/projects/NeverWrite"],
                    modelId: "claude-sonnet",
                    modeId: "default",
                    models: [],
                    modes: [],
                    configOptions: [],
                    messages: [],
                    attachments: [],
                    runtimeState: "persisted_only",
                    isPersistedSession: true,
                    persistedMessageCount: 0,
                    loadedPersistedMessageStart: 0,
                    resumeContextPending: false,
                },
            },
            sessionOrder: ["persisted:history-1"],
            activeSessionId: "persisted:history-1",
            selectedRuntimeId: "claude-acp",
        }));

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_load_session_history_page") {
                return {
                    session_id: "history-1",
                    total_messages: 0,
                    start_index: 0,
                    end_index: 0,
                    messages: [],
                };
            }
            if (command === "ai_create_session") {
                expect(args).toMatchObject({
                    input: {
                        runtime_id: "claude-acp",
                        additional_roots: ["/home/user/projects/NeverWrite"],
                    },
                    vaultPath: "/vault",
                });
                return {
                    ...sessionPayload,
                    session_id: "claude-session-resumed",
                    runtime_id: "claude-acp",
                    model_id: "claude-sonnet",
                    mode_id: "default",
                    additional_roots: ["/home/user/projects/NeverWrite"],
                };
            }
            if (
                command === "ai_save_session_history" ||
                command === "ai_prune_session_histories"
            ) {
                return undefined;
            }
            return defaultInvokeImplementation(command, args);
        });

        const resumedSessionId = await useChatStore
            .getState()
            .resumeSession("persisted:history-1");

        expect(resumedSessionId).toBe("claude-session-resumed");
        expect(
            useChatStore.getState().sessionsById["claude-session-resumed"]
                ?.additionalRoots,
        ).toEqual(["/home/user/projects/NeverWrite"]);
    });

    it("surfaces discarded additional roots from the backend and lets the user dismiss them once", async () => {
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [],
        });

        useChatStore.setState((state) => ({
            ...state,
            runtimes: [
                {
                    runtime: {
                        id: "claude-acp",
                        name: "Claude ACP",
                        description: "Claude runtime embedded as an ACP sidecar.",
                        capabilities: ["create_session", "attachments"],
                    },
                    models: [],
                    modes: [],
                    configOptions: [],
                },
            ],
            sessionsById: {
                "persisted:history-discarded": {
                    sessionId: "persisted:history-discarded",
                    historySessionId: "history-discarded",
                    status: "idle",
                    runtimeId: "claude-acp",
                    additionalRoots: ["/Volumes/USB/notes"],
                    modelId: "claude-sonnet",
                    modeId: "default",
                    models: [],
                    modes: [],
                    configOptions: [],
                    messages: [],
                    attachments: [],
                    runtimeState: "persisted_only",
                    isPersistedSession: true,
                    persistedMessageCount: 0,
                    loadedPersistedMessageStart: 0,
                    resumeContextPending: false,
                },
            },
            sessionOrder: ["persisted:history-discarded"],
            activeSessionId: "persisted:history-discarded",
            selectedRuntimeId: "claude-acp",
        }));

        const backendDiscarded = [
            { raw: "/Volumes/USB/notes", reason: { kind: "not_found" } },
        ];

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_load_session_history_page") {
                return {
                    session_id: "history-discarded",
                    total_messages: 0,
                    start_index: 0,
                    end_index: 0,
                    messages: [],
                };
            }
            if (command === "ai_create_session") {
                return {
                    ...sessionPayload,
                    session_id: "claude-session-with-discards",
                    runtime_id: "claude-acp",
                    model_id: "claude-sonnet",
                    mode_id: "default",
                    additional_roots: [],
                    discarded_additional_roots: backendDiscarded,
                };
            }
            if (
                command === "ai_save_session_history" ||
                command === "ai_prune_session_histories"
            ) {
                return undefined;
            }
            return defaultInvokeImplementation(command, args);
        });

        const resumedSessionId = await useChatStore
            .getState()
            .resumeSession("persisted:history-discarded");

        expect(resumedSessionId).toBe("claude-session-with-discards");
        const resumed =
            useChatStore.getState().sessionsById["claude-session-with-discards"];
        expect(resumed?.additionalRoots).toEqual([]);
        expect(resumed?.discardedAdditionalRoots).toEqual(backendDiscarded);
        expect(resumed?.discardedRootsBannerDismissed).toBe(false);

        // Dismiss the banner — flag flips locally without touching the roots.
        useChatStore
            .getState()
            .dismissDiscardedRootsBanner("claude-session-with-discards");
        const dismissed =
            useChatStore.getState().sessionsById["claude-session-with-discards"];
        expect(dismissed?.discardedRootsBannerDismissed).toBe(true);
        expect(dismissed?.discardedAdditionalRoots).toEqual(backendDiscarded);

        // A backend session-updated event carrying the same discarded set must
        // preserve the dismissal — we never re-show what the user already
        // acknowledged.
        useChatStore.getState().upsertSession({
            ...(dismissed as AIChatSession),
            // Simulate the bridge handing a freshly normalized payload — the
            // dismissed flag is a client-only signal so it is absent here.
            discardedRootsBannerDismissed: undefined,
        });
        const afterRedundantUpdate =
            useChatStore.getState().sessionsById["claude-session-with-discards"];
        expect(afterRedundantUpdate?.discardedRootsBannerDismissed).toBe(true);

        // But if the backend reports a different set of discarded roots (e.g.
        // a new external root the user just approved went stale), reset the
        // dismissed flag so the user sees the new notice.
        useChatStore.getState().upsertSession({
            ...(afterRedundantUpdate as AIChatSession),
            discardedAdditionalRoots: [
                { raw: "/another/missing/path", reason: { kind: "not_found" } },
            ],
            discardedRootsBannerDismissed: undefined,
        });
        const afterChangedDiscards =
            useChatStore.getState().sessionsById["claude-session-with-discards"];
        expect(afterChangedDiscards?.discardedRootsBannerDismissed).toBe(false);
    });

    it("keeps the existing Claude session when the first file send stays inside the vault", async () => {
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [],
        });

        const claudeRuntimePayload = [
            {
                runtime: {
                    id: "claude-acp",
                    name: "Claude ACP",
                    description: "Claude runtime embedded as an ACP sidecar.",
                    capabilities: ["create_session", "attachments"],
                },
                models: [],
                modes: [],
                config_options: [],
            },
        ];
        const claudeSetupStatus = {
            ...readySetupStatus,
            runtime_id: "claude-acp",
            binary_path: "/Applications/NeverWrite/claude-agent-acp",
        };
        const claudeSessionPayload = {
            session_id: "claude-session-1",
            runtime_id: "claude-acp",
            model_id: "claude-sonnet",
            mode_id: "default",
            status: "idle" as const,
            models: [],
            modes: [],
            config_options: [],
        };

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_list_runtimes") return claudeRuntimePayload;
            if (command === "ai_get_setup_status") return claudeSetupStatus;
            if (command === "ai_list_sessions") return [];
            if (command === "ai_create_session") return claudeSessionPayload;
            if (command === "ai_send_message") {
                expect(args).toMatchObject({
                    sessionId: "claude-session-1",
                });
                return {
                    ...claudeSessionPayload,
                    status: "streaming",
                };
            }
            if (
                command === "ai_save_session_history" ||
                command === "ai_prune_session_histories"
            ) {
                return undefined;
            }
            return defaultInvokeImplementation(command, args);
        });

        await useChatStore.getState().initialize();

        useChatStore
            .getState()
            .attachFile("/vault/docs/guide.md", "guide.md", "text/markdown");
        useChatStore
            .getState()
            .setComposerParts(createTextParts("Review this"));

        await useChatStore.getState().sendMessage();

        expect(
            invokeMock.mock.calls.filter(
                ([command]) => command === "ai_create_session",
            ),
        ).toHaveLength(1);
        expect(
            invokeMock.mock.calls.some(
                ([command]) => command === "ai_delete_runtime_session",
            ),
        ).toBe(false);
    });

    it("restores persisted tool diffs from session history", async () => {
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [],
        });

        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_list_runtimes") return runtimePayload;
            if (command === "ai_get_setup_status") return readySetupStatus;
            if (command === "ai_list_sessions") return [];
            if (command === "ai_load_session_histories") {
                return [
                    {
                        version: 1,
                        session_id: "history-1",
                        model_id: "test-model",
                        mode_id: "default",
                        created_at: 10,
                        updated_at: 20,
                        messages: [
                            {
                                id: "tool-1",
                                role: "assistant",
                                kind: "tool",
                                content: "Updated watcher.rs",
                                timestamp: 20,
                                title: "Edit watcher",
                                meta: {
                                    tool: "edit",
                                    status: "completed",
                                    target: "/vault/src/watcher.rs",
                                },
                                diffs: [
                                    {
                                        path: "/vault/src/watcher.rs",
                                        kind: "update",
                                        old_text: "old line",
                                        new_text: "new line",
                                    },
                                ],
                            },
                        ],
                    },
                ];
            }
            if (command === "ai_load_session_history_page") {
                throw new Error(
                    "initialize should not refetch a fully hydrated persisted transcript",
                );
            }
            if (command === "ai_create_session") return sessionPayload;
            return sessionPayload;
        });

        await useChatStore.getState().initialize();

        const restored =
            useChatStore.getState().sessionsById["codex-session-1"];
        expect(restored?.messages[0]).toMatchObject({
            kind: "tool",
            content: "Updated watcher.rs",
            diffs: [
                {
                    path: "/vault/src/watcher.rs",
                    kind: "update",
                    old_text: "old line",
                    new_text: "new line",
                },
            ],
        });
    });

    it("restores persisted agent catalogs for history-only sessions when ACP descriptors are empty", async () => {
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [],
        });

        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_list_runtimes") return runtimePayload;
            if (command === "ai_get_setup_status") return readySetupStatus;
            if (command === "ai_list_sessions") {
                return [
                    {
                        ...sessionPayload,
                        session_id: "zzz-live",
                    },
                ];
            }
            if (command === "ai_load_session_histories") {
                return [
                    {
                        version: 1,
                        session_id: "history-1",
                        runtime_id: "codex-acp",
                        model_id: "test-model",
                        mode_id: "default",
                        models: acpModels,
                        modes: acpModes,
                        config_options: acpConfigOptions,
                        created_at: 10,
                        updated_at: 0,
                        message_count: 1,
                        title: "Recovered chat",
                        preview: "Recovered message",
                        messages: [],
                    },
                ];
            }

            return sessionPayload;
        });

        await useChatStore.getState().initialize();

        const state = useChatStore.getState();
        expect(state.activeSessionId).toBe("zzz-live");
        expect(state.sessionsById["persisted:history-1"]).toMatchObject({
            historySessionId: "history-1",
            runtimeId: "codex-acp",
            modelId: "test-model",
            modeId: "default",
            isPersistedSession: true,
            runtimeState: "persisted_only",
            resumeContextPending: true,
            models: [
                {
                    id: "test-model",
                    runtimeId: "codex-acp",
                    name: "Test Model",
                    description: "A test model for unit tests.",
                },
            ],
            modes: [
                {
                    id: "default",
                    runtimeId: "codex-acp",
                    name: "Default",
                    description:
                        "Prompt for actions that need explicit approval.",
                    disabled: false,
                },
            ],
            configOptions: [
                {
                    id: "model",
                    runtimeId: "codex-acp",
                    category: "model",
                    label: "Model",
                    type: "select",
                    value: "test-model",
                    options: [
                        {
                            value: "test-model",
                            label: "Test Model",
                        },
                        {
                            value: "wide-model",
                            label: "Wide Model",
                        },
                    ],
                },
                {
                    id: "reasoning_effort",
                    runtimeId: "codex-acp",
                    category: "reasoning",
                    label: "Reasoning Effort",
                    type: "select",
                    value: "medium",
                    options: [
                        {
                            value: "medium",
                            label: "Medium",
                        },
                        {
                            value: "high",
                            label: "High",
                        },
                    ],
                },
            ],
        });
        expect(
            invokeMock.mock.calls.some(
                ([command]) => command === "ai_resume_runtime_session",
            ),
        ).toBe(false);
    });

    it("keeps missing custom runtime history autonomous and transcript-only", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        useChatStore.setState({
            sessionsById: {},
            sessionOrder: [],
            activeSessionId: null,
        });

        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_list_runtimes") return runtimePayload;
            if (command === "ai_get_setup_status") return readySetupStatus;
            if (command === "ai_list_sessions") {
                return [{ ...sessionPayload, session_id: "live-session" }];
            }
            if (command === "ai_load_session_histories") {
                return [
                    {
                        version: 1,
                        session_id: "custom-history-1",
                        runtime_id:
                            "custom:123e4567-e89b-12d3-a456-426614174000",
                        runtime_display_name: "Local reviewer",
                        runtime_revision: 3,
                        runtime_launch_fingerprint: "fingerprint-v3",
                        runtime_session_id: "runtime-session-7",
                        model_id: "negotiated-model",
                        mode_id: "careful",
                        created_at: 10,
                        updated_at: 20,
                        message_count: 1,
                        messages: [
                            {
                                id: "user-1",
                                role: "user",
                                kind: "text",
                                content: "Review this",
                                timestamp: 10,
                            },
                        ],
                    },
                ];
            }
            if (
                command === "ai_create_session" ||
                command === "ai_resume_runtime_session" ||
                command === "ai_load_session"
            ) {
                throw new Error("missing custom runtime must not be replaced");
            }
            return sessionPayload;
        });

        await useChatStore.getState().initialize();

        const restored = Object.values(
            useChatStore.getState().sessionsById,
        ).find((session) => session.historySessionId === "custom-history-1");
        expect(restored).toBeDefined();
        expect(restored).toMatchObject({
            runtimeId: "custom:123e4567-e89b-12d3-a456-426614174000",
            runtimeDisplayName: "Local reviewer",
            runtimeRevision: 3,
            runtimeLaunchFingerprint: "fingerprint-v3",
            runtimeSessionId: "runtime-session-7",
            runtimeState: "transcript_only",
            models: [],
            modes: [],
            configOptions: [],
        });
        expect(restored?.messages).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ content: "Review this" }),
            ]),
        );
        expect(
            invokeMock.mock.calls.some(
                ([command]) =>
                    command === "ai_create_session" ||
                    command === "ai_resume_runtime_session",
            ),
        ).toBe(false);
    });

    it("continues custom history with its persisted ACP strategy and runtime session id", async () => {
        const runtimeId = "custom:123e4567-e89b-12d3-a456-426614174000";
        const persistedSessionId = "persisted:custom-history";
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        useChatStore.setState((state) => ({
            ...state,
            runtimes: [
                {
                    runtime: {
                        id: runtimeId,
                        name: "Local reviewer",
                        description: "Custom ACP runtime.",
                        capabilities: ["create_session"],
                    },
                    models: [],
                    modes: [],
                    configOptions: [],
                },
            ],
            sessionsById: {
                [persistedSessionId]: {
                    ...createSessionWithTrackedFiles(persistedSessionId, []),
                    historySessionId: "custom-history",
                    runtimeId,
                    runtimeDisplayName: "Local reviewer",
                    runtimeLaunchFingerprint: "launch-v1",
                    runtimeSessionId: "adapter-session-1",
                    continuationStrategy: "resume",
                    runtimeState: "persisted_only",
                    isPersistedSession: true,
                    persistedMessageCount: 0,
                    loadedPersistedMessageStart: 0,
                },
            },
            sessionOrder: [persistedSessionId],
            activeSessionId: persistedSessionId,
        }));

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_continue_custom_runtime_session") {
                expect(args).toMatchObject({
                    input: {
                        runtime_id: runtimeId,
                        runtime_session_id: "adapter-session-1",
                        runtime_launch_fingerprint: "launch-v1",
                        continuation_strategy: "resume",
                        confirmed_launch_fingerprint: null,
                    },
                    vaultPath: "/vault",
                });
                return {
                    status: "connected",
                    session: {
                        ...sessionPayload,
                        session_id: "adapter-session-1",
                        runtime_session_id: "adapter-session-1",
                        runtime_id: runtimeId,
                        runtime_display_name: "Local reviewer",
                        runtime_revision: 1,
                        runtime_launch_fingerprint: "launch-v1",
                        continuation_strategy: "resume",
                    },
                };
            }
            return defaultInvokeImplementation(command, args);
        });

        const resumedSessionId = await useChatStore
            .getState()
            .resumeSession(persistedSessionId);

        expect(resumedSessionId).toBe("adapter-session-1");
        expect(
            useChatStore.getState().sessionsById["adapter-session-1"],
        ).toMatchObject({
            runtimeId,
            runtimeSessionId: "adapter-session-1",
            continuationStrategy: "resume",
            runtimeState: "live",
        });
        expect(
            invokeMock.mock.calls.some(
                ([command]) => command === "ai_create_session",
            ),
        ).toBe(false);
    });

    it("confirms the current fingerprint before continuing modified custom history", async () => {
        const runtimeId = "custom:123e4567-e89b-12d3-a456-426614174000";
        const persistedSessionId = "persisted:custom-history";
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        useChatStore.setState((state) => ({
            ...state,
            runtimes: [
                {
                    runtime: {
                        id: runtimeId,
                        name: "Local reviewer",
                        description: "Custom ACP runtime.",
                        capabilities: ["create_session"],
                    },
                    models: [],
                    modes: [],
                    configOptions: [],
                },
            ],
            sessionsById: {
                [persistedSessionId]: {
                    ...createSessionWithTrackedFiles(persistedSessionId, []),
                    historySessionId: "custom-history",
                    runtimeId,
                    runtimeLaunchFingerprint: "launch-v1",
                    runtimeSessionId: "adapter-session-1",
                    continuationStrategy: "load",
                    runtimeState: "persisted_only",
                    isPersistedSession: true,
                    persistedMessageCount: 0,
                    loadedPersistedMessageStart: 0,
                },
            },
            sessionOrder: [persistedSessionId],
            activeSessionId: persistedSessionId,
        }));

        let continuationCalls = 0;
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_continue_custom_runtime_session") {
                continuationCalls += 1;
                const confirmed = (
                    args as {
                        input?: { confirmed_launch_fingerprint?: string | null };
                    }
                ).input?.confirmed_launch_fingerprint;
                if (!confirmed) {
                    return {
                        status: "confirmation_required",
                        runtimeId,
                        displayName: "Local reviewer",
                        launchFingerprint: "launch-v2",
                        message:
                            "This custom runtime definition changed since the chat was created. Continue with the modified configuration?",
                    };
                }
                expect(confirmed).toBe("launch-v2");
                return {
                    status: "connected",
                    session: {
                        ...sessionPayload,
                        session_id: "adapter-session-1",
                        runtime_session_id: "adapter-session-1",
                        runtime_id: runtimeId,
                        runtime_launch_fingerprint: "launch-v2",
                        continuation_strategy: "load",
                    },
                };
            }
            return defaultInvokeImplementation(command, args);
        });
        confirmMock.mockResolvedValue(true);

        await useChatStore.getState().resumeSession(persistedSessionId);

        expect(confirmMock).toHaveBeenCalledWith(
            "This custom runtime definition changed since the chat was created. Continue with the modified configuration?",
            expect.objectContaining({
                title: "Custom ACP runtime changed",
                okLabel: "Continue",
            }),
        );
        expect(continuationCalls).toBe(2);
        expect(
            useChatStore.getState().sessionsById["adapter-session-1"],
        ).toMatchObject({ runtimeLaunchFingerprint: "launch-v2" });
    });

    it("keeps custom history transcript-only when its persisted strategy is unavailable", async () => {
        const runtimeId = "custom:123e4567-e89b-12d3-a456-426614174000";
        const persistedSessionId = "persisted:custom-history";
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        useChatStore.setState((state) => ({
            ...state,
            runtimes: [
                {
                    runtime: {
                        id: runtimeId,
                        name: "Local reviewer",
                        description: "Custom ACP runtime.",
                        capabilities: ["create_session"],
                    },
                    models: [],
                    modes: [],
                    configOptions: [],
                },
            ],
            sessionsById: {
                [persistedSessionId]: {
                    ...createSessionWithTrackedFiles(persistedSessionId, []),
                    historySessionId: "custom-history",
                    runtimeId,
                    runtimeLaunchFingerprint: "launch-v1",
                    runtimeSessionId: "adapter-session-1",
                    continuationStrategy: "resume",
                    runtimeState: "persisted_only",
                    isPersistedSession: true,
                    persistedMessageCount: 0,
                    loadedPersistedMessageStart: 0,
                },
            },
            sessionOrder: [persistedSessionId],
            activeSessionId: persistedSessionId,
        }));

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_continue_custom_runtime_session") {
                return {
                    status: "transcript_only",
                    message:
                        "This runtime cannot continue its previous ACP session. The transcript is still available; start a new chat to keep working.",
                };
            }
            return defaultInvokeImplementation(command, args);
        });

        expect(
            await useChatStore.getState().resumeSession(persistedSessionId),
        ).toBeNull();
        expect(
            useChatStore.getState().sessionsById[persistedSessionId],
        ).toMatchObject({
            runtimeState: "transcript_only",
            isResumingSession: false,
            resumeReconnectFailed: false,
        });
        expect(
            useChatStore.getState().sessionsById[persistedSessionId]?.messages,
        ).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    kind: "status",
                    content:
                        "This runtime cannot continue its previous ACP session. The transcript is still available; start a new chat to keep working.",
                }),
            ]),
        );
    });

    it("starts a fresh ACP session when reopening a built-in runtime fork", async () => {
        const runtimeId = "codex-acp";
        const persistedSessionId = "persisted:built-in-fork";
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        useChatStore.setState((state) => ({
            ...state,
            runtimes: [
                {
                    runtime: {
                        id: runtimeId,
                        name: "Codex",
                        description: "Built-in ACP runtime.",
                        capabilities: ["create_session", "resume_session"],
                    },
                    models: [],
                    modes: [],
                    configOptions: [],
                },
            ],
            sessionsById: {
                [persistedSessionId]: {
                    ...createSessionWithTrackedFiles(persistedSessionId, []),
                    historySessionId: "built-in-fork",
                    runtimeId,
                    runtimeSessionId: null,
                    continuationStrategy: "new_session_only",
                    runtimeState: "persisted_only",
                    isPersistedSession: true,
                    persistedMessageCount: 1,
                    loadedPersistedMessageStart: 0,
                    messages: [
                        {
                            id: "user:source",
                            role: "user",
                            kind: "text",
                            content: "Inspect this change",
                            timestamp: 1,
                        },
                    ],
                },
            },
            sessionOrder: [persistedSessionId],
            activeSessionId: persistedSessionId,
        }));

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_create_session") {
                expect(args).toMatchObject({
                    input: { runtime_id: runtimeId },
                    vaultPath: "/vault",
                });
                return {
                    ...sessionPayload,
                    session_id: "fresh-built-in-runtime-session",
                    runtime_session_id: "fresh-built-in-runtime-session",
                };
            }
            return defaultInvokeImplementation(command, args);
        });

        await expect(
            useChatStore.getState().resumeSession(persistedSessionId),
        ).resolves.toBe("fresh-built-in-runtime-session");
        expect(
            invokeMock.mock.calls.some(
                ([command]) => command === "ai_resume_runtime_session",
            ),
        ).toBe(false);
        expect(
            useChatStore.getState().sessionsById[
                "fresh-built-in-runtime-session"
            ],
        ).toMatchObject({
            historySessionId: "built-in-fork",
            runtimeSessionId: "fresh-built-in-runtime-session",
            resumeContextPending: true,
        });
    });

    it("starts a fresh ACP session when reopening a custom runtime fork", async () => {
        const runtimeId = "custom:123e4567-e89b-12d3-a456-426614174000";
        const persistedSessionId = "persisted:custom-fork";
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        useChatStore.setState((state) => ({
            ...state,
            runtimes: [
                {
                    runtime: {
                        id: runtimeId,
                        name: "Local reviewer",
                        description: "Custom ACP runtime.",
                        capabilities: ["create_session"],
                    },
                    models: [],
                    modes: [],
                    configOptions: [],
                },
            ],
            sessionsById: {
                [persistedSessionId]: {
                    ...createSessionWithTrackedFiles(persistedSessionId, []),
                    historySessionId: "custom-fork",
                    runtimeId,
                    runtimeLaunchFingerprint: "source-launch-fingerprint",
                    runtimeSessionId: null,
                    continuationStrategy: "new_session_only",
                    runtimeState: "persisted_only",
                    isPersistedSession: true,
                    persistedMessageCount: 1,
                    loadedPersistedMessageStart: 0,
                    messages: [
                        {
                            id: "user:source",
                            role: "user",
                            kind: "text",
                            content: "Review this change",
                            timestamp: 1,
                        },
                    ],
                },
            },
            sessionOrder: [persistedSessionId],
            activeSessionId: persistedSessionId,
        }));

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_create_session") {
                expect(args).toMatchObject({
                    input: { runtime_id: runtimeId },
                    vaultPath: "/vault",
                });
                return {
                    ...sessionPayload,
                    session_id: "fresh-custom-runtime-session",
                    runtime_id: runtimeId,
                    runtime_session_id: "fresh-custom-runtime-session",
                    runtime_launch_fingerprint: "fresh-launch-fingerprint",
                    continuation_strategy: "resume",
                };
            }
            return defaultInvokeImplementation(command, args);
        });

        await expect(
            useChatStore.getState().resumeSession(persistedSessionId),
        ).resolves.toBe("fresh-custom-runtime-session");
        expect(
            invokeMock.mock.calls.some(
                ([command]) => command === "ai_continue_custom_runtime_session",
            ),
        ).toBe(false);
        expect(
            useChatStore.getState().sessionsById["fresh-custom-runtime-session"],
        ).toMatchObject({
            historySessionId: "custom-fork",
            runtimeSessionId: "fresh-custom-runtime-session",
            runtimeLaunchFingerprint: "fresh-launch-fingerprint",
            continuationStrategy: "resume",
            resumeContextPending: true,
        });
    });

    it("forks custom runtime history without retaining the source ACP session", async () => {
        const runtimeId = "custom:123e4567-e89b-12d3-a456-426614174000";
        const sourceSessionId = "source-custom-session";
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        useChatStore.setState((state) => ({
            ...state,
            runtimes: [
                {
                    runtime: {
                        id: runtimeId,
                        name: "Local reviewer",
                        description: "Custom ACP runtime.",
                        capabilities: ["create_session"],
                    },
                    models: [],
                    modes: [],
                    configOptions: [],
                },
            ],
            sessionsById: {
                [sourceSessionId]: {
                    ...createSessionWithTrackedFiles(sourceSessionId, []),
                    historySessionId: "source-custom-history",
                    runtimeId,
                    runtimeSessionId: "source-runtime-session",
                    continuationStrategy: "resume",
                    runtimeState: "live",
                    persistedMessageCount: 1,
                },
            },
            sessionOrder: [sourceSessionId],
            activeSessionId: sourceSessionId,
        }));

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_fork_session_history") {
                expect(args).toEqual({
                    vaultPath: "/vault",
                    sourceSessionId: "source-custom-history",
                });
                return "forked-custom-history";
            }
            return defaultInvokeImplementation(command, args);
        });

        await useChatStore.getState().forkSession(sourceSessionId);

        expect(
            useChatStore.getState().sessionsById[
                "persisted:forked-custom-history"
            ],
        ).toMatchObject({
            historySessionId: "forked-custom-history",
            runtimeSessionId: null,
            continuationStrategy: "new_session_only",
            runtimeState: "persisted_only",
        });
    });

    it("forks built-in history without retaining the source ACP session", async () => {
        const runtimeId = "codex-acp";
        const sourceSessionId = "source-built-in-session";
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        useChatStore.setState((state) => ({
            ...state,
            runtimes: [
                {
                    runtime: {
                        id: runtimeId,
                        name: "Codex",
                        description: "Built-in ACP runtime.",
                        capabilities: ["create_session", "resume_session"],
                    },
                    models: [],
                    modes: [],
                    configOptions: [],
                },
            ],
            sessionsById: {
                [sourceSessionId]: {
                    ...createSessionWithTrackedFiles(sourceSessionId, []),
                    historySessionId: "source-built-in-history",
                    runtimeId,
                    runtimeSessionId: "source-runtime-session",
                    continuationStrategy: "resume",
                    runtimeState: "live",
                    persistedMessageCount: 1,
                },
            },
            sessionOrder: [sourceSessionId],
            activeSessionId: sourceSessionId,
        }));

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_fork_session_history") {
                expect(args).toEqual({
                    vaultPath: "/vault",
                    sourceSessionId: "source-built-in-history",
                });
                return "forked-built-in-history";
            }
            return defaultInvokeImplementation(command, args);
        });

        await useChatStore.getState().forkSession(sourceSessionId);

        expect(
            useChatStore.getState().sessionsById[
                "persisted:forked-built-in-history"
            ],
        ).toMatchObject({
            historySessionId: "forked-built-in-history",
            runtimeSessionId: null,
            continuationStrategy: "new_session_only",
            runtimeState: "persisted_only",
        });
    });

    it("persists tool diffs when saving session history", async () => {
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [],
        });

        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        const session = useChatStore.getState().sessionsById[activeSessionId]!;

        useChatStore.setState({
            sessionsById: {
                ...useChatStore.getState().sessionsById,
                [activeSessionId]: {
                    ...session,
                    messages: [
                        {
                            id: "tool:tool-1",
                            role: "assistant",
                            kind: "tool",
                            title: "Edit watcher",
                            content: "Updated watcher.rs",
                            timestamp: 10,
                            diffs: [
                                {
                                    path: "/vault/src/watcher.rs",
                                    kind: "update",
                                    old_text: "old line",
                                    new_text: "new line",
                                },
                            ],
                            meta: {
                                tool: "edit",
                                status: "completed",
                                target: "/vault/src/watcher.rs",
                            },
                            turnProvenance: {
                                bindingId: "binding-codex",
                                runtimeId: "codex-acp",
                                runtimeSessionId: "runtime-session-1",
                                modelId: "test-model",
                                modeId: "default",
                                options: { reasoning_effort: "medium" },
                                startReason: "normal",
                            },
                        },
                    ],
                },
            },
        });

        useChatStore.getState().applySessionError({
            session_id: activeSessionId,
            message: "Trigger persistence",
        });
        await Promise.resolve();

        expect(invokeMock).toHaveBeenCalledWith("ai_save_session_history", {
            vaultPath: "/vault",
            history: expect.objectContaining({
                runtime_id: "codex-acp",
                models: acpModels,
                modes: acpModes,
                config_options: expect.arrayContaining([
                    expect.objectContaining({
                        id: "model",
                        runtime_id: "codex-acp",
                        category: "model",
                        value: "test-model",
                    }),
                    expect.objectContaining({
                        id: "reasoning_effort",
                        runtime_id: "codex-acp",
                        category: "reasoning",
                        value: "medium",
                    }),
                ]),
                conversation_bindings: expect.objectContaining({
                    version: 1,
                    revision: 0,
                    conversation_id: activeSessionId,
                    active_binding_id: expect.any(String),
                    provider_bindings: [
                        expect.objectContaining({
                            conversation_id: activeSessionId,
                            runtime_id: "codex-acp",
                            model_id: "test-model",
                            mode_id: "default",
                        }),
                    ],
                }),
                messages: expect.arrayContaining([
                    expect.objectContaining({
                        kind: "tool",
                        diffs: [
                            {
                                path: "/vault/src/watcher.rs",
                                kind: "update",
                                old_text: "old line",
                                new_text: "new line",
                            },
                        ],
                        turn_provenance: {
                            binding_id: "binding-codex",
                            runtime_id: "codex-acp",
                            runtime_session_id: "runtime-session-1",
                            model_id: "test-model",
                            mode_id: "default",
                            options: { reasoning_effort: "medium" },
                            start_reason: "normal",
                        },
                    }),
                ]),
            }),
        });
    });

    it("persists transcript windows with start_index and total message_count", async () => {
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [],
        });

        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    historySessionId: "history-windowed",
                    persistedCreatedAt: 10,
                    persistedUpdatedAt: 90,
                    persistedTitle: "Windowed chat",
                    persistedPreview: "Recovered 79",
                    persistedMessageCount: 80,
                    loadedPersistedMessageStart: 60,
                    messages: [
                        ...Array.from({ length: 20 }, (_, index) => ({
                            id: `assistant:${index + 60}`,
                            role: "assistant" as const,
                            kind: "text" as const,
                            content: `Recovered ${index + 60}`,
                            timestamp: 100 + index,
                        })),
                        {
                            id: "assistant:new",
                            role: "assistant",
                            kind: "text",
                            content: "New tail message",
                            timestamp: 999,
                        },
                    ],
                },
            },
        }));

        useChatStore.getState().applySessionError({
            session_id: activeSessionId,
            message: "Trigger persistence",
        });
        await Promise.resolve();

        expect(invokeMock).toHaveBeenCalledWith("ai_save_session_history", {
            vaultPath: "/vault",
            history: expect.objectContaining({
                session_id: "history-windowed",
                start_index: 60,
                message_count: 82,
                created_at: 10,
                updated_at: expect.any(Number),
                title: "Windowed chat",
                preview: "Error: Trigger persistence",
            }),
        });
    });

    it("does not persist the edited files buffer as part of session history", async () => {
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [],
        });

        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        const workCycleId = "cycle-pending";

        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    activeWorkCycleId: workCycleId,
                    visibleWorkCycleId: workCycleId,
                    actionLog: {
                        trackedFilesByWorkCycleId: {
                            [workCycleId]: {
                                "/vault/src/watcher.rs": createTrackedFile(
                                    "/vault/src/watcher.rs",
                                    "old line",
                                    "new line",
                                ),
                            },
                        },
                        lastRejectUndo: null,
                    },
                    messages: [
                        {
                            id: "assistant-1",
                            role: "assistant",
                            kind: "text",
                            content: "Done",
                            timestamp: 10,
                        },
                    ],
                },
            },
        }));

        useChatStore.getState().applySessionError({
            session_id: activeSessionId,
            message: "Trigger persistence",
        });
        await Promise.resolve();

        const historyCall = invokeMock.mock.calls.find(
            ([command]) => command === "ai_save_session_history",
        );
        expect(historyCall).toBeTruthy();

        const historyPayload =
            typeof historyCall?.[1] === "object" && historyCall[1] !== null
                ? (historyCall[1] as { history?: Record<string, unknown> })
                : null;

        expect(historyPayload?.history).toMatchObject({
            session_id: activeSessionId,
            messages: expect.arrayContaining([
                expect.objectContaining({
                    id: "assistant-1",
                    content: "Done",
                }),
            ]),
        });
        expect(historyPayload?.history).not.toHaveProperty("actionLog");
        expect(historyPayload?.history).not.toHaveProperty("activeWorkCycleId");
        expect(historyPayload?.history).not.toHaveProperty(
            "visibleWorkCycleId",
        );
    });

    it("persists user message attachments in session history", async () => {
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [],
        });

        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    messages: [
                        {
                            id: "user-with-screenshot",
                            role: "user",
                            kind: "text",
                            content: "Inspect this screenshot",
                            timestamp: 10,
                            attachments: [
                                {
                                    id: "attachment-1",
                                    type: "file",
                                    noteId: null,
                                    label: "Screenshot",
                                    path: null,
                                    filePath:
                                        "/vault/assets/chat/screenshot.png",
                                    mimeType: "image/png",
                                },
                            ],
                        },
                    ],
                },
            },
        }));

        useChatStore.getState().applySessionError({
            session_id: activeSessionId,
            message: "Trigger persistence",
        });
        await Promise.resolve();

        const historyCall = invokeMock.mock.calls.find(
            ([command]) => command === "ai_save_session_history",
        );
        expect(historyCall).toBeTruthy();

        const historyPayload =
            typeof historyCall?.[1] === "object" && historyCall[1] !== null
                ? (historyCall[1] as {
                      history?: {
                          messages?: Array<{
                              id?: string;
                              attachments?: AIChatAttachment[];
                          }>;
                      };
                  })
                : null;

        expect(
            historyPayload?.history?.messages?.find(
                (message) => message.id === "user-with-screenshot",
            )?.attachments,
        ).toEqual([
            expect.objectContaining({
                type: "file",
                filePath: "/vault/assets/chat/screenshot.png",
                mimeType: "image/png",
            }),
        ]);
    });

    it("persists managed attachment identity without its physical path", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();
        const activeSessionId = getActiveSessionId();
        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    messages: [
                        {
                            id: "user-with-managed-screenshot",
                            role: "user",
                            kind: "text",
                            content: "Inspect this screenshot",
                            timestamp: 10,
                            attachments: [
                                {
                                    id: "attachment-1",
                                    type: "file",
                                    noteId: null,
                                    label: "Screenshot",
                                    path: null,
                                    managedAttachmentId:
                                        "ma_0123456789abcdef0123456789abcdef" as ManagedAttachmentId,
                                    fileName: "pasted-image.png",
                                    mimeType: "image/png",
                                },
                            ],
                        },
                    ],
                },
            },
        }));

        useChatStore.getState().applySessionError({
            session_id: activeSessionId,
            message: "Trigger persistence",
        });
        await Promise.resolve();

        const historyCall = invokeMock.mock.calls.find(
            ([command]) => command === "ai_save_session_history",
        );
        const history = (historyCall?.[1] as {
            history?: { messages?: Array<{ attachments?: AIChatAttachment[] }> };
        })?.history;
        const attachment = history?.messages?.[0]?.attachments?.[0];
        expect(attachment).toMatchObject({
            managedAttachmentId:
                "ma_0123456789abcdef0123456789abcdef",
            fileName: "pasted-image.png",
            mimeType: "image/png",
        });
        expect(attachment).not.toHaveProperty("filePath");
    });

    it("coalesces repeated history persistence requests in the same microtask", async () => {
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [],
        });

        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    messages: [
                        {
                            id: "assistant-1",
                            role: "assistant",
                            kind: "text",
                            content: "Done",
                            timestamp: 10,
                        },
                    ],
                },
            },
        }));

        useChatStore.getState().applySessionError({
            session_id: activeSessionId,
            message: "First error",
        });
        useChatStore.getState().applySessionError({
            session_id: activeSessionId,
            message: "Second error",
        });

        await Promise.resolve();
        await Promise.resolve();

        const saveCalls = invokeMock.mock.calls.filter(
            ([command]) => command === "ai_save_session_history",
        );
        expect(saveCalls).toHaveLength(1);

        const payload =
            typeof saveCalls[0]?.[1] === "object" && saveCalls[0][1] !== null
                ? (saveCalls[0][1] as {
                      history?: { messages?: Array<{ content?: string }> };
                  })
                : null;

        expect(payload?.history?.messages?.at(-1)?.content).toBe(
            "Second error",
        );
    });

    it("marks a persisted session as resuming while reconnecting it to ACP", async () => {
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [],
        });

        let resolveCreateSession:
            | ((value: typeof sessionPayload) => void)
            | null = null;
        const createSessionPromise = new Promise<typeof sessionPayload>(
            (resolve) => {
                resolveCreateSession = resolve;
            },
        );

        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_list_runtimes") return runtimePayload;
            if (command === "ai_get_setup_status") return readySetupStatus;
            if (command === "ai_list_sessions") return [];
            if (command === "ai_load_session_histories") {
                return [
                    {
                        version: 1,
                        session_id: "history-1",
                        model_id: "test-model",
                        mode_id: "default",
                        created_at: 10,
                        updated_at: 20,
                        messages: [
                            {
                                id: "msg-1",
                                role: "user",
                                kind: "text",
                                content: "Hello",
                                timestamp: 20,
                            },
                        ],
                    },
                ];
            }
            if (command === "ai_load_session_history_page") {
                throw new Error(
                    "initialize should not refetch a fully hydrated persisted transcript",
                );
            }
            if (command === "ai_create_session") return createSessionPromise;
            return sessionPayload;
        });

        const initializePromise = useChatStore.getState().initialize();
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(
            useChatStore.getState().sessionsById["persisted:history-1"]
                ?.isResumingSession,
        ).toBe(true);
        expect(
            useChatStore
                .getState()
                .sessionsById["persisted:history-1"]?.messages.some(
                    (message) =>
                        message.kind === "status" &&
                        message.content === "Reconnecting saved chat...",
                ),
        ).toBe(true);

        if (!resolveCreateSession) {
            throw new Error("Missing create-session resolver");
        }
        (resolveCreateSession as (value: typeof sessionPayload) => void)(
            sessionPayload,
        );
        await initializePromise;
    });

    it("replaces persisted tab session ids when a saved chat is resumed", async () => {
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [],
        });
        useChatTabsStore.setState({
            tabs: [
                {
                    id: "tab-history-1",
                    sessionId: "persisted:history-1",
                },
            ],
            activeTabId: "tab-history-1",
        });

        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_list_runtimes") return runtimePayload;
            if (command === "ai_get_setup_status") return readySetupStatus;
            if (command === "ai_list_sessions") return [];
            if (command === "ai_load_session_histories") {
                return [
                    {
                        version: 1,
                        session_id: "history-1",
                        runtime_id: "codex-acp",
                        model_id: "test-model",
                        mode_id: "default",
                        created_at: 10,
                        updated_at: 20,
                        messages: [
                            {
                                id: "msg-1",
                                role: "user",
                                kind: "text",
                                content: "Hello",
                                timestamp: 20,
                            },
                        ],
                    },
                ];
            }
            if (command === "ai_load_session_history_page") {
                throw new Error(
                    "initialize should not refetch a fully hydrated persisted transcript",
                );
            }
            if (command === "ai_create_session") return sessionPayload;
            return sessionPayload;
        });

        await useChatStore.getState().initialize();

        expect(useChatTabsStore.getState().tabs).toEqual([
            {
                id: "tab-history-1",
                conversationId: "history-1",
                sessionId: "codex-session-1",
                historySessionId: "history-1",
                runtimeId: "codex-acp",
            },
        ]);
        expect(useChatTabsStore.getState().activeTabId).toBe("tab-history-1");
    });

    it("does not persist empty sessions and ignores empty persisted histories", async () => {
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [],
        });

        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_list_runtimes") return runtimePayload;
            if (command === "ai_get_setup_status") return readySetupStatus;
            if (command === "ai_list_sessions") return [];
            if (command === "ai_create_session") return sessionPayload;
            if (command === "ai_load_session_histories") {
                return [
                    {
                        version: 1,
                        session_id: "codex-session-1",
                        model_id: "test-model",
                        mode_id: "default",
                        created_at: 10,
                        updated_at: 20,
                        messages: [],
                    },
                ];
            }
            if (command === "ai_set_session_mode") return sessionPayload;
            if (command === "ai_set_session_model") return sessionPayload;
            if (command === "ai_set_config_option") return sessionPayload;
            return sessionPayload;
        });

        await useChatStore.getState().initialize();

        expect(invokeMock).not.toHaveBeenCalledWith(
            "ai_save_session_history",
            expect.anything(),
        );

        expect(useChatStore.getState().sessionOrder).toEqual([
            "codex-session-1",
        ]);
        expect(
            useChatStore.getState().sessionsById["codex-session-1"],
        ).toMatchObject({
            historySessionId: "codex-session-1",
            isPersistedSession: false,
            messages: [],
        });
        expect(useChatStore.getState().activeSessionId).toBe("codex-session-1");
    });

    it("does not wait for persistence when the initial session is still empty", async () => {
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [],
        });

        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_list_runtimes") return runtimePayload;
            if (command === "ai_get_setup_status") return readySetupStatus;
            if (command === "ai_list_sessions") return [];
            if (command === "ai_load_session_histories") return [];
            if (command === "ai_create_session") return sessionPayload;
            return sessionPayload;
        });

        let resolved = false;
        const initializePromise = useChatStore
            .getState()
            .initialize()
            .then(() => {
                resolved = true;
            });

        await new Promise((resolve) => setTimeout(resolve, 0));
        await initializePromise;

        expect(resolved).toBe(true);
        expect(invokeMock).not.toHaveBeenCalledWith(
            "ai_save_session_history",
            expect.anything(),
        );
    });

    it("does not create a replacement ACP session when deleting the last Claude terminal entry", async () => {
        const terminalSession: AIChatSession = {
            sessionId: "claude-terminal:term-1",
            historySessionId: "claude-terminal:term-1",
            runtimeId: CLAUDE_TERMINAL_RUNTIME_ID,
            terminalId: "term-1",
            modelId: "",
            modeId: "",
            status: "idle",
            models: [],
            modes: [],
            configOptions: [],
            messages: [],
            attachments: [],
        };

        useChatStore.setState({
            runtimes: [
                {
                    runtime: {
                        id: CLAUDE_TERMINAL_RUNTIME_ID,
                        name: "Claude Code",
                        description: "Claude Code terminal pseudo-runtime",
                        capabilities: ["attachments"],
                    },
                    models: [],
                    modes: [],
                    configOptions: [],
                },
            ],
            setupStatusByRuntimeId: {
                [CLAUDE_TERMINAL_RUNTIME_ID]: {
                    ...readySetupStatusState,
                    runtimeId: CLAUDE_TERMINAL_RUNTIME_ID,
                },
            },
            sessionsById: {
                [terminalSession.sessionId]: terminalSession,
            },
            sessionOrder: [terminalSession.sessionId],
            activeSessionId: terminalSession.sessionId,
            lastFocusedSessionId: terminalSession.sessionId,
            selectedRuntimeId: CLAUDE_TERMINAL_RUNTIME_ID,
        });

        await useChatStore.getState().deleteSession(terminalSession.sessionId);

        expect(useChatStore.getState().sessionsById).toEqual({});
        expect(useChatStore.getState().sessionOrder).toEqual([]);
        expect(invokeMock).not.toHaveBeenCalledWith(
            "ai_get_setup_status",
            expect.anything(),
        );
        expect(invokeMock).not.toHaveBeenCalledWith(
            "ai_create_session",
            expect.anything(),
        );
    });

    it("removes chat tabs when deleting a session", async () => {
        await useChatStore.getState().initialize();

        useChatStore.getState().upsertSession(
            {
                sessionId: "codex-session-2",
                historySessionId: "codex-session-2",
                runtimeId: "codex-acp",
                modelId: "test-model",
                modeId: "default",
                status: "idle",
                messages: [
                    {
                        id: "m2",
                        role: "user",
                        kind: "text",
                        content: "Second chat",
                        timestamp: 30,
                    },
                ],
                attachments: [],
                models: acpModels.map((model) => ({
                    id: model.id,
                    runtimeId: model.runtime_id,
                    name: model.name,
                    description: model.description,
                })),
                modes: acpModes.map((mode) => ({
                    id: mode.id,
                    runtimeId: mode.runtime_id,
                    name: mode.name,
                    description: mode.description,
                    disabled: mode.disabled,
                })),
                configOptions: [],
            },
            true,
        );

        useChatTabsStore.setState({
            tabs: [
                {
                    id: "tab-1",
                    sessionId: "codex-session-1",
                },
                {
                    id: "tab-2",
                    sessionId: "codex-session-2",
                },
            ],
            activeTabId: "tab-2",
        });

        await useChatStore.getState().deleteSession("codex-session-2");

        expect(useChatTabsStore.getState().tabs).toEqual([
            {
                id: "tab-1",
                sessionId: "codex-session-1",
            },
        ]);
        expect(useChatTabsStore.getState().activeTabId).toBe("tab-1");
    });

    it("accepts and persists a newly created child session for a known parent without activating it", async () => {
        const parent = {
            ...createSessionWithTrackedFiles("session-parent", []),
            runtimeId: "codex-acp",
            runtimeState: "live" as const,
            status: "streaming" as const,
            vaultPath: "/vault",
        };
        const child = {
            ...createSessionWithTrackedFiles("session-child", []),
            parentSessionId: parent.sessionId,
            runtimeId: "codex-acp",
            runtimeSessionId: "runtime-child",
            runtimeState: "live" as const,
            status: "streaming" as const,
            vaultPath: "/vault",
        };

        useVaultStore.setState({ vaultPath: "/vault" });
        useChatStore.setState({
            sessionsById: { [parent.sessionId]: parent },
            sessionOrder: [parent.sessionId],
            activeSessionId: parent.sessionId,
        });

        useChatStore.getState().upsertSession(child);

        expect(useChatStore.getState().sessionsById[child.sessionId]).toEqual(
            expect.objectContaining({
                parentSessionId: parent.sessionId,
                runtimeSessionId: "runtime-child",
            }),
        );
        expect(useChatStore.getState().sessionOrder).toEqual([
            parent.sessionId,
            child.sessionId,
        ]);
        expect(useChatStore.getState().activeSessionId).toBe(parent.sessionId);
        await Promise.resolve();
        expect(invokeMock).toHaveBeenCalledWith("ai_save_session_history", {
            vaultPath: "/vault",
            history: expect.objectContaining({
                session_id: child.sessionId,
                parent_session_id: parent.sessionId,
                messages: [],
            }),
        });
    });

    it("only cancels a running Codex child with permission and waits for its state update", async () => {
        const child = {
            ...createSessionWithTrackedFiles("session-child", []),
            parentSessionId: "parent",
            runtimeId: "codex-acp",
            runtimeState: "live" as const,
            status: "streaming" as const,
            subagentState: "running",
            vaultPath: "/vault",
        };
        useVaultStore.setState({ vaultPath: "/vault" });
        useChatStore.setState({
            sessionsById: { [child.sessionId]: child },
            sessionOrder: [child.sessionId],
            activeSessionId: child.sessionId,
        });
        invokeMock.mockClear();
        await useChatStore.getState().stopStreaming(child.sessionId);
        expect(invokeMock).not.toHaveBeenCalled();
        useChatStore.getState().upsertSession({ ...child, canCancelSubagent: true });
        await useChatStore.getState().stopStreaming(child.sessionId);
        expect(invokeMock).toHaveBeenCalledWith("ai_cancel_turn", { sessionId: child.sessionId });
        expect(useChatStore.getState().sessionsById[child.sessionId]?.status).toBe("streaming");
    });

    it("persists background child tool activity even when the child is not open", async () => {
        const parent = {
            ...createSessionWithTrackedFiles("session-parent", []),
            runtimeId: "codex-acp",
            runtimeState: "live" as const,
            status: "streaming" as const,
            vaultPath: "/vault",
        };
        const child = {
            ...createSessionWithTrackedFiles("session-child", []),
            parentSessionId: parent.sessionId,
            runtimeId: "codex-acp",
            runtimeSessionId: "runtime-child",
            runtimeState: "live" as const,
            status: "streaming" as const,
            vaultPath: "/vault",
        };

        useVaultStore.setState({ vaultPath: "/vault" });
        useChatStore.setState({
            sessionsById: {
                [parent.sessionId]: parent,
                [child.sessionId]: child,
            },
            sessionOrder: [parent.sessionId, child.sessionId],
            activeSessionId: parent.sessionId,
        });
        invokeMock.mockClear();

        useChatStore.getState().applyToolActivity({
            session_id: child.sessionId,
            tool_call_id: "tool-background-edit",
            title: "Run edit",
            kind: "edit",
            status: "in_progress",
            target: "/vault/notes/today.md",
            summary: "Editing notes/today.md",
        });
        await Promise.resolve();

        expect(invokeMock).toHaveBeenCalledWith("ai_save_session_history", {
            vaultPath: "/vault",
            history: expect.objectContaining({
                session_id: child.sessionId,
                parent_session_id: parent.sessionId,
                messages: expect.arrayContaining([
                    expect.objectContaining({
                        id: "tool:tool-background-edit",
                        kind: "tool",
                        content: "Editing notes/today.md",
                    }),
                ]),
            }),
        });
    });

    it("persists background child sessions to their own vault path", async () => {
        const parent = {
            ...createSessionWithTrackedFiles("session-parent", []),
            runtimeId: "codex-acp",
            runtimeState: "live" as const,
            status: "streaming" as const,
            vaultPath: "/vault-a",
        };
        const child = {
            ...createSessionWithTrackedFiles("session-child", []),
            parentSessionId: parent.sessionId,
            runtimeId: "codex-acp",
            runtimeSessionId: "runtime-child",
            runtimeState: "live" as const,
            status: "streaming" as const,
            vaultPath: "/vault-a",
        };

        useVaultStore.setState({ vaultPath: "/vault-b" });
        useChatStore.setState({
            sessionsById: {
                [parent.sessionId]: parent,
                [child.sessionId]: child,
            },
            sessionOrder: [parent.sessionId, child.sessionId],
            activeSessionId: parent.sessionId,
        });
        invokeMock.mockClear();

        useChatStore.getState().applyStatusEvent({
            session_id: child.sessionId,
            event_id: "background-status",
            kind: "item_activity",
            status: "completed",
            title: "Finished check",
            detail: "Background status persisted",
            emphasis: "neutral",
        });
        await Promise.resolve();

        expect(invokeMock).toHaveBeenCalledWith("ai_save_session_history", {
            vaultPath: "/vault-a",
            history: expect.objectContaining({
                session_id: child.sessionId,
                parent_session_id: parent.sessionId,
            }),
        });
    });

    it("preserves a known child parent when a runtime update omits it", () => {
        const parent = {
            ...createSessionWithTrackedFiles("session-parent", []),
            runtimeId: "codex-acp",
            runtimeState: "live" as const,
            status: "idle" as const,
            vaultPath: "/vault",
        };
        const child = {
            ...createSessionWithTrackedFiles("session-child", []),
            parentSessionId: parent.sessionId,
            runtimeId: "codex-acp",
            runtimeState: "live" as const,
            status: "idle" as const,
            vaultPath: "/vault",
        };

        useVaultStore.setState({ vaultPath: "/vault" });
        useChatStore.setState({
            sessionsById: {
                [parent.sessionId]: parent,
                [child.sessionId]: child,
            },
            sessionOrder: [parent.sessionId, child.sessionId],
            activeSessionId: parent.sessionId,
        });

        useChatStore.getState().upsertSession({
            ...child,
            parentSessionId: null,
            status: "streaming",
        });

        expect(
            useChatStore.getState().sessionsById[child.sessionId],
        ).toMatchObject({
            parentSessionId: parent.sessionId,
            status: "idle",
        });
    });

    it.each([null, "123"])("blocks direct Codex child prompts with closedAt=%s", async (closedAt) => {
        const parent = {
            ...createSessionWithTrackedFiles("session-parent", []),
            runtimeId: "codex-acp",
            runtimeState: "live" as const,
            status: "idle" as const,
            vaultPath: "/vault",
        };
        const child = {
            ...createSessionWithTrackedFiles("session-child", []),
            parentSessionId: parent.sessionId,
            closedAt,
            runtimeId: "codex-acp",
            runtimeSessionId: "runtime-child",
            runtimeState: "live" as const,
            status: "idle" as const,
            vaultPath: "/vault",
        };

        useVaultStore.setState({ vaultPath: "/vault" });
        useChatStore.setState({
            sessionsById: {
                [parent.sessionId]: parent,
                [child.sessionId]: child,
            },
            sessionOrder: [parent.sessionId, child.sessionId],
            activeSessionId: child.sessionId,
            composerPartsBySessionId: {
                [child.sessionId]: createTextParts("Continue"),
            },
        });
        invokeMock.mockClear();

        await useChatStore.getState().sendMessage(child.sessionId);

        expect(
            invokeMock.mock.calls.some(
                ([command]) => command === "ai_send_message",
            ),
        ).toBe(false);
    });

    it("persists closed child session state", async () => {
        const parent = {
            ...createSessionWithTrackedFiles("session-parent", []),
            runtimeId: "codex-acp",
            runtimeState: "live" as const,
            status: "idle" as const,
            vaultPath: "/vault",
        };
        const child = {
            ...createSessionWithTrackedFiles("session-child", []),
            parentSessionId: parent.sessionId,
            closedAt: "123",
            runtimeId: "codex-acp",
            runtimeSessionId: "runtime-child",
            runtimeState: "live" as const,
            status: "idle" as const,
            vaultPath: "/vault",
        };

        useVaultStore.setState({ vaultPath: "/vault" });
        useChatStore.setState({
            sessionsById: { [parent.sessionId]: parent },
            sessionOrder: [parent.sessionId],
            activeSessionId: parent.sessionId,
        });
        invokeMock.mockClear();

        useChatStore.getState().upsertSession(child);
        await Promise.resolve();

        expect(invokeMock).toHaveBeenCalledWith("ai_save_session_history", {
            vaultPath: "/vault",
            history: expect.objectContaining({
                session_id: child.sessionId,
                parent_session_id: parent.sessionId,
                closed_at: "123",
            }),
        });
    });

    it("clears queued child messages with a status note when the parent closes the subagent", async () => {
        const parent = {
            ...createSessionWithTrackedFiles("session-parent", []),
            runtimeId: "codex-acp",
            runtimeState: "live" as const,
            status: "idle" as const,
            vaultPath: "/vault",
        };
        const child = {
            ...createSessionWithTrackedFiles("session-child", []),
            parentSessionId: parent.sessionId,
            runtimeId: "codex-acp",
            runtimeSessionId: "runtime-child",
            runtimeState: "live" as const,
            status: "idle" as const,
            vaultPath: "/vault",
        };
        const activeQueuedItem = createQueuedMessage(
            "queued-active",
            "Already sending",
            { status: "sending" },
        );

        useVaultStore.setState({ vaultPath: "/vault" });
        useChatStore.setState({
            sessionsById: {
                [parent.sessionId]: parent,
                [child.sessionId]: child,
            },
            sessionOrder: [parent.sessionId, child.sessionId],
            activeSessionId: child.sessionId,
            queuedMessagesBySessionId: {
                [child.sessionId]: [
                    createQueuedMessage("queued-1", "Follow up"),
                ],
            },
            activeQueuedMessageBySessionId: {
                [child.sessionId]: {
                    item: activeQueuedItem,
                    originalIndex: 0,
                    previousItemId: null,
                    nextItemId: null,
                },
            },
        });
        invokeMock.mockClear();

        useChatStore.getState().upsertSession({
            ...child,
            closedAt: "123",
        });
        await Promise.resolve();

        const closedChild =
            useChatStore.getState().sessionsById[child.sessionId];
        expect(
            useChatStore.getState().queuedMessagesBySessionId[child.sessionId],
        ).toBeUndefined();
        expect(
            useChatStore.getState().activeQueuedMessageBySessionId[
                child.sessionId
            ],
        ).toBeUndefined();
        expect(closedChild?.messages).toEqual([
            expect.objectContaining({
                kind: "status",
                content:
                    "Queued messages were cancelled because this subagent was closed by its parent thread.",
                meta: expect.objectContaining({
                    status_event: "subagent_lifecycle",
                    status: "cancelled",
                }),
            }),
        ]);
        expect(invokeMock).toHaveBeenCalledWith("ai_save_session_history", {
            vaultPath: "/vault",
            history: expect.objectContaining({
                session_id: child.sessionId,
                closed_at: "123",
                messages: expect.arrayContaining([
                    expect.objectContaining({
                        kind: "status",
                        content:
                            "Queued messages were cancelled because this subagent was closed by its parent thread.",
                    }),
                ]),
            }),
        });
    });

    it("keeps parent and child review decisions isolated after restoring the same path and tool id", async () => {
        const sharedPath = "/vault/src/shared.md";
        const sharedToolMessage = {
            id: "tool:shared-tool-call",
            role: "assistant" as const,
            kind: "tool" as const,
            title: "Edit shared file",
            content: "Updated shared.md",
            timestamp: 10,
            meta: {
                tool: "edit",
                status: "completed",
                target: sharedPath,
            },
        };
        const parentFile = createTrackedFile(
            sharedPath,
            "base line",
            "parent line",
        );
        const childFile = createTrackedFile(
            sharedPath,
            "base line",
            "child line",
        );
        const parent = createSessionWithTrackedFiles("parent-session", [
            parentFile,
        ]);
        parent.messages = [
            {
                ...sharedToolMessage,
                diffs: [
                    {
                        path: sharedPath,
                        kind: "update",
                        old_text: "base line",
                        new_text: "parent line",
                    },
                ],
            },
        ];
        const child = createSessionWithTrackedFiles("child-session", [childFile]);
        child.parentSessionId = parent.sessionId;
        child.messages = [
            {
                ...sharedToolMessage,
                diffs: [
                    {
                        path: sharedPath,
                        kind: "update",
                        old_text: "base line",
                        new_text: "child line",
                    },
                ],
            },
        ];

        // A structured clone models the persisted/restored session boundary:
        // no object identity is shared between the parent and child snapshots.
        const restoredSessions = structuredClone({
            [parent.sessionId]: parent,
            [child.sessionId]: child,
        });
        resetChatStore();
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        useChatStore.setState({
            sessionsById: restoredSessions,
            sessionOrder: [parent.sessionId, child.sessionId],
            activeSessionId: parent.sessionId,
        });

        useChatStore
            .getState()
            .keepEditedFile(parent.sessionId, parentFile.identityKey);

        expect(getVisibleBuffer(parent.sessionId)).toHaveLength(0);
        expect(getVisibleBuffer(child.sessionId)).toEqual([
            expect.objectContaining({ currentText: "child line" }),
        ]);

        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_get_text_file_hash") {
                return hashTextContent(childFile.currentText);
            }
            if (command === "ai_restore_text_file") {
                return {
                    vault_path: "/vault",
                    kind: "upsert",
                    note: null,
                    note_id: null,
                    entry: null,
                    relative_path: "src/shared.md",
                    origin: "agent",
                    op_id: "child-review-reject",
                    revision: 2,
                    content_hash: hashTextContent(childFile.diffBase),
                    graph_revision: 1,
                };
            }
            if (
                command === "ai_save_session_history" ||
                command === "ai_prune_session_histories"
            ) {
                return undefined;
            }
            throw new Error(`Unexpected command: ${command}`);
        });

        await useChatStore
            .getState()
            .rejectEditedFile(child.sessionId, childFile.identityKey);

        expect(getVisibleBuffer(child.sessionId)).toHaveLength(0);
        expect(getVisibleBuffer(parent.sessionId)).toHaveLength(0);
        expect(
            useChatStore.getState().sessionsById[parent.sessionId]?.messages[0]
                ?.id,
        ).toBe("tool:shared-tool-call");
        expect(
            useChatStore.getState().sessionsById[child.sessionId]?.messages[0]
                ?.id,
        ).toBe("tool:shared-tool-call");
    });

    it("restores composer state when closing a subagent with an edited queued message", () => {
        const parent = {
            ...createSessionWithTrackedFiles("session-parent", []),
            runtimeId: "codex-acp",
            runtimeState: "live" as const,
            status: "idle" as const,
            vaultPath: "/vault",
        };
        const previousAttachment: AIChatAttachment = {
            id: "previous-file",
            type: "file",
            noteId: null,
            label: "Previous.txt",
            path: null,
            filePath: "/tmp/previous.txt",
            mimeType: "text/plain",
            status: "ready",
        };
        const queuedAttachment: AIChatAttachment = {
            id: "queued-file",
            type: "file",
            noteId: null,
            label: "Queued.txt",
            path: null,
            filePath: "/tmp/queued.txt",
            mimeType: "text/plain",
            status: "ready",
        };
        const child = {
            ...createSessionWithTrackedFiles("session-child", []),
            parentSessionId: parent.sessionId,
            runtimeId: "codex-acp",
            runtimeSessionId: "runtime-child",
            runtimeState: "live" as const,
            status: "idle" as const,
            vaultPath: "/vault",
            attachments: [queuedAttachment],
        };
        const editingItem = createQueuedMessage("queued-edit", "Edited queue", {
            attachments: [queuedAttachment],
        });

        useVaultStore.setState({ vaultPath: "/vault" });
        useChatStore.setState({
            sessionsById: {
                [parent.sessionId]: parent,
                [child.sessionId]: child,
            },
            sessionOrder: [parent.sessionId, child.sessionId],
            activeSessionId: child.sessionId,
            composerPartsBySessionId: {
                [child.sessionId]: createTextParts("Edited queue"),
            },
            queuedMessageEditBySessionId: {
                [child.sessionId]: {
                    item: editingItem,
                    originalIndex: 0,
                    previousItemId: null,
                    nextItemId: null,
                    previousComposerParts: createTextParts("Previous draft"),
                    previousAttachments: [previousAttachment],
                },
            },
        });

        useChatStore.getState().upsertSession({
            ...child,
            closedAt: "123",
        });

        expect(
            useChatStore.getState().queuedMessageEditBySessionId[
                child.sessionId
            ],
        ).toBeUndefined();
        expect(
            serializeComposerParts(
                useChatStore.getState().composerPartsBySessionId[
                    child.sessionId
                ] ?? [],
            ),
        ).toBe("Previous draft");
        expect(
            useChatStore.getState().sessionsById[child.sessionId]?.attachments,
        ).toEqual([previousAttachment]);
    });

    it("deletes a child session without stopping or deleting its parent", async () => {
        const parent = {
            ...createSessionWithTrackedFiles("session-parent", []),
            runtimeId: "codex-acp",
            runtimeState: "live" as const,
            status: "streaming" as const,
        };
        const child = {
            ...createSessionWithTrackedFiles("session-child", []),
            parentSessionId: parent.sessionId,
            runtimeId: "codex-acp",
            runtimeState: "live" as const,
            status: "streaming" as const,
        };

        useChatStore.setState({
            sessionsById: {
                [parent.sessionId]: parent,
                [child.sessionId]: child,
            },
            sessionOrder: [parent.sessionId, child.sessionId],
            activeSessionId: parent.sessionId,
        });

        await useChatStore.getState().deleteSession(child.sessionId);

        expect(useChatStore.getState().sessionsById[parent.sessionId]).toBe(
            parent,
        );
        expect(
            useChatStore.getState().sessionsById[child.sessionId],
        ).toBeUndefined();
        expect(
            invokeMock.mock.calls
                .filter(([command]) => command === "ai_cancel_turn")
                .map(([, args]) => (args as { sessionId?: string }).sessionId),
        ).toEqual([child.sessionId]);
        expect(
            invokeMock.mock.calls
                .filter(([command]) => command === "ai_delete_runtime_session")
                .map(([, args]) => (args as { sessionId?: string }).sessionId),
        ).toEqual([child.sessionId]);
    });

    it("deletes a parent session without deleting active child sessions", async () => {
        const parent = {
            ...createSessionWithTrackedFiles("session-parent", []),
            runtimeId: "codex-acp",
            runtimeState: "live" as const,
            status: "idle" as const,
        };
        const child = {
            ...createSessionWithTrackedFiles("session-child", []),
            parentSessionId: parent.sessionId,
            runtimeId: "codex-acp",
            runtimeState: "live" as const,
            status: "streaming" as const,
        };

        useChatStore.setState({
            sessionsById: {
                [parent.sessionId]: parent,
                [child.sessionId]: child,
            },
            sessionOrder: [parent.sessionId, child.sessionId],
            activeSessionId: parent.sessionId,
        });
        useChatTabsStore.setState({
            tabs: [
                { id: "tab-parent", sessionId: parent.sessionId },
                { id: "tab-child", sessionId: child.sessionId },
            ],
            activeTabId: "tab-parent",
        });

        await useChatStore.getState().deleteSession(parent.sessionId);

        expect(
            useChatStore.getState().sessionsById[parent.sessionId],
        ).toBeUndefined();
        expect(useChatStore.getState().sessionsById[child.sessionId]).toBe(
            child,
        );
        expect(useChatTabsStore.getState().tabs).toEqual([
            { id: "tab-child", sessionId: child.sessionId },
        ]);
        expect(
            invokeMock.mock.calls
                .filter(([command]) => command === "ai_cancel_turn")
                .map(([, args]) => (args as { sessionId?: string }).sessionId),
        ).toEqual([]);
        expect(
            invokeMock.mock.calls
                .filter(([command]) => command === "ai_delete_runtime_session")
                .map(([, args]) => (args as { sessionId?: string }).sessionId),
        ).toEqual([parent.sessionId]);
    });

    it("marks only the affected live ACP session family as errored when its runtime disconnects", () => {
        const parent = {
            ...createSessionWithTrackedFiles("session-parent", []),
            runtimeId: "codex-acp",
            runtimeState: "live" as const,
            status: "streaming" as const,
        };
        const child = {
            ...createSessionWithTrackedFiles("session-child", []),
            parentSessionId: parent.sessionId,
            runtimeId: "codex-acp",
            runtimeState: "live" as const,
            status: "waiting_user_input" as const,
        };
        const otherRuntime = {
            ...createSessionWithTrackedFiles("session-other", []),
            runtimeId: "claude-acp",
            runtimeState: "live" as const,
            status: "streaming" as const,
        };
        const otherCodexSession = {
            ...createSessionWithTrackedFiles("session-other-codex", []),
            runtimeId: "codex-acp",
            runtimeState: "live" as const,
            status: "streaming" as const,
        };

        useChatStore.setState({
            sessionsById: {
                [parent.sessionId]: parent,
                [child.sessionId]: child,
                [otherRuntime.sessionId]: otherRuntime,
                [otherCodexSession.sessionId]: otherCodexSession,
            },
            sessionOrder: [
                parent.sessionId,
                child.sessionId,
                otherRuntime.sessionId,
                otherCodexSession.sessionId,
            ],
        });

        useChatStore.getState().applyRuntimeConnection({
            runtime_id: "codex-acp",
            session_id: parent.sessionId,
            status: "error",
            message: "The ACP process exited.",
        });

        expect(
            useChatStore.getState().sessionsById[parent.sessionId],
        ).toMatchObject({
            status: "error",
            runtimeState: "detached",
            resumeContextPending: true,
        });
        expect(
            useChatStore.getState().sessionsById[child.sessionId],
        ).toMatchObject({
            status: "error",
            runtimeState: "detached",
            resumeContextPending: true,
        });
        expect(
            useChatStore
                .getState()
                .sessionsById[parent.sessionId]?.messages.some(
                    (message) =>
                        message.kind === "error" &&
                        message.content === "The ACP process exited.",
                ),
        ).toBe(true);
        expect(
            useChatStore
                .getState()
                .sessionsById[parent.sessionId]?.messages.some(
                    (message) =>
                        message.kind === "status" &&
                        message.content ===
                            "The AI runtime lost its connection. Reconnecting with saved context...",
                ),
        ).toBe(true);
        expect(
            useChatStore.getState().sessionsById[otherRuntime.sessionId],
        ).toBe(otherRuntime);
        expect(
            useChatStore.getState().sessionsById[otherCodexSession.sessionId],
        ).toBe(otherCodexSession);
    });

    it("clears virtualized row UI state when deleting a session", async () => {
        await useChatStore.getState().initialize();

        useChatStore.getState().upsertSession(
            {
                sessionId: "codex-session-2",
                historySessionId: "codex-session-2",
                runtimeId: "codex-acp",
                modelId: "test-model",
                modeId: "default",
                status: "idle",
                messages: [
                    {
                        id: "m2",
                        role: "assistant",
                        kind: "plan",
                        content: "Second chat",
                        title: "Plan",
                        timestamp: 30,
                        planEntries: [
                            {
                                content: "Second chat",
                                priority: "medium",
                                status: "pending",
                            },
                        ],
                    },
                ],
                attachments: [],
                models: acpModels.map((model) => ({
                    id: model.id,
                    runtimeId: model.runtime_id,
                    name: model.name,
                    description: model.description,
                })),
                modes: acpModes.map((mode) => ({
                    id: mode.id,
                    runtimeId: mode.runtime_id,
                    name: mode.name,
                    description: mode.description,
                    disabled: mode.disabled,
                })),
                configOptions: [],
            },
            true,
        );

        useChatRowUiStore.getState().patchRow("codex-session-2", "m2", {
            expanded: true,
        });

        await useChatStore.getState().deleteSession("codex-session-2");

        expect(
            useChatRowUiStore.getState().rowsBySessionId["codex-session-2"],
        ).toBeUndefined();
    });

    it("drops deleted persisted history metadata from the in-memory cache", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_list_runtimes") {
                return runtimePayload;
            }

            if (command === "ai_get_setup_status") {
                return readySetupStatus;
            }

            if (command === "ai_list_sessions") {
                return [];
            }

            if (command === "ai_load_session_histories") {
                return [
                    {
                        version: 1,
                        session_id: "history-deleted",
                        runtime_id: "codex-acp",
                        model_id: "test-model",
                        mode_id: "default",
                        models: acpModels,
                        modes: acpModes,
                        config_options: acpConfigOptions,
                        created_at: 10,
                        updated_at: 20,
                        message_count: 1,
                        title: "Deleted title",
                        preview: "Deleted preview",
                        messages: [],
                    },
                ];
            }

            if (command === "ai_load_session") {
                return {
                    ...sessionPayload,
                    session_id:
                        (args as { sessionId?: string } | undefined)
                            ?.sessionId ?? "replacement-session",
                    models: [],
                    modes: [],
                    config_options: [],
                };
            }

            if (command === "ai_load_session_history_page") {
                return {
                    session_id:
                        (args as { sessionId?: string } | undefined)
                            ?.sessionId ?? "history-deleted",
                    total_messages: 0,
                    start_index: 0,
                    end_index: 0,
                    messages: [],
                };
            }

            return defaultInvokeImplementation(command, args);
        });

        await useChatStore.getState().initialize();

        useChatStore.getState().upsertSession(
            {
                ...createSessionWithTrackedFiles("deleted-session", []),
                historySessionId: "history-deleted",
                runtimeId: "codex-acp",
                runtimeState: "live",
                modelId: "test-model",
                modeId: "default",
            },
            true,
        );

        await useChatStore.getState().reconcileRestoredWorkspaceTabs([
            {
                id: "tab-deleted",
                sessionId: "deleted-session",
                historySessionId: "history-deleted",
                runtimeId: "codex-acp",
            },
        ]);

        expect(
            useChatStore.getState().sessionsById["deleted-session"],
        ).toMatchObject({
            persistedTitle: "Deleted title",
            models: [
                expect.objectContaining({
                    id: "test-model",
                }),
            ],
        });

        await useChatStore.getState().deleteSession("deleted-session");

        useChatStore.getState().upsertSession(
            {
                ...createSessionWithTrackedFiles("replacement-session", []),
                historySessionId: "history-deleted",
                runtimeId: "codex-acp",
                runtimeState: "live",
                modelId: "test-model",
                modeId: "default",
            },
            true,
        );

        await useChatStore.getState().reconcileRestoredWorkspaceTabs([
            {
                id: "tab-replacement",
                sessionId: "replacement-session",
                historySessionId: "history-deleted",
                runtimeId: "codex-acp",
            },
        ]);

        expect(
            useChatStore.getState().sessionsById["replacement-session"],
        ).toMatchObject({
            persistedTitle: null,
            persistedPreview: null,
        });
    });

    it("clears persisted history metadata cache for the active vault on deleteAllSessions", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_list_runtimes") {
                return runtimePayload;
            }

            if (command === "ai_get_setup_status") {
                return readySetupStatus;
            }

            if (command === "ai_list_sessions") {
                return [];
            }

            if (command === "ai_load_session_histories") {
                return [
                    {
                        version: 1,
                        session_id: "history-cleared",
                        runtime_id: "codex-acp",
                        model_id: "test-model",
                        mode_id: "default",
                        models: acpModels,
                        modes: acpModes,
                        config_options: acpConfigOptions,
                        created_at: 10,
                        updated_at: 20,
                        message_count: 1,
                        title: "Cleared title",
                        preview: "Cleared preview",
                        messages: [],
                    },
                ];
            }

            if (command === "ai_load_session") {
                return {
                    ...sessionPayload,
                    session_id:
                        (args as { sessionId?: string } | undefined)
                            ?.sessionId ?? "after-clear-session",
                    models: [],
                    modes: [],
                    config_options: [],
                };
            }

            if (command === "ai_load_session_history_page") {
                return {
                    session_id:
                        (args as { sessionId?: string } | undefined)
                            ?.sessionId ?? "history-cleared",
                    total_messages: 0,
                    start_index: 0,
                    end_index: 0,
                    messages: [],
                };
            }

            return defaultInvokeImplementation(command, args);
        });

        await useChatStore.getState().initialize();

        useChatStore.getState().upsertSession(
            {
                ...createSessionWithTrackedFiles("before-clear-session", []),
                historySessionId: "history-cleared",
                runtimeId: "codex-acp",
                runtimeState: "live",
                modelId: "test-model",
                modeId: "default",
            },
            true,
        );

        await useChatStore.getState().reconcileRestoredWorkspaceTabs([
            {
                id: "tab-before-clear",
                sessionId: "before-clear-session",
                historySessionId: "history-cleared",
                runtimeId: "codex-acp",
            },
        ]);

        expect(
            useChatStore.getState().sessionsById["before-clear-session"],
        ).toMatchObject({
            persistedTitle: "Cleared title",
            models: [
                expect.objectContaining({
                    id: "test-model",
                }),
            ],
        });

        await useChatStore.getState().deleteAllSessions();

        useChatStore.getState().upsertSession(
            {
                ...createSessionWithTrackedFiles("after-clear-session", []),
                historySessionId: "history-cleared",
                runtimeId: "codex-acp",
                runtimeState: "live",
                modelId: "test-model",
                modeId: "default",
            },
            true,
        );

        await useChatStore.getState().reconcileRestoredWorkspaceTabs([
            {
                id: "tab-after-clear",
                sessionId: "after-clear-session",
                historySessionId: "history-cleared",
                runtimeId: "codex-acp",
            },
        ]);

        expect(
            useChatStore.getState().sessionsById["after-clear-session"],
        ).toMatchObject({
            persistedTitle: null,
            persistedPreview: null,
        });
    });

    it("applies agent changes while the session is busy", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [activeSessionId]: {
                    ...state.sessionsById[activeSessionId]!,
                    status: "streaming",
                },
            },
        }));

        await useChatStore.getState().setModel("wide-model");
        await useChatStore.getState().setMode("default");
        await useChatStore
            .getState()
            .setConfigOption("reasoning_effort", "high");

        expect(
            invokeMock.mock.calls.filter(
                ([command]) => command === "ai_set_model",
            ),
        ).toHaveLength(0);
        expect(
            invokeMock.mock.calls.filter(
                ([command]) => command === "ai_set_mode",
            ),
        ).toHaveLength(1);
        expect(
            invokeMock.mock.calls.filter(
                ([command]) => command === "ai_set_config_option",
            ),
        ).toHaveLength(2);
        expect(
            useChatStore
                .getState()
                .sessionsById[
                    activeSessionId
                ]?.configOptions.find((option) => option.id === "reasoning_effort")
                ?.value,
        ).toBe("high");
    });

    it("keeps session state aligned when the ACP model config changes", async () => {
        await useChatStore.getState().initialize();

        await useChatStore.getState().setConfigOption("model", "wide-model");

        expect(
            invokeMock.mock.calls.some(
                ([command, payload]) =>
                    command === "ai_set_config_option" &&
                    (() => {
                        if (
                            typeof payload !== "object" ||
                            payload === null ||
                            !("input" in payload)
                        ) {
                            return false;
                        }

                        const input = payload.input as
                            | { option_id?: string; value?: string }
                            | undefined;
                        return (
                            input?.option_id === "model" &&
                            input?.value === "wide-model"
                        );
                    })(),
            ),
        ).toBe(true);
        expect(
            invokeMock.mock.calls.filter(
                ([command]) => command === "ai_set_model",
            ),
        ).toHaveLength(0);
        expect(
            useChatStore.getState().sessionsById["codex-session-1"]?.modelId,
        ).toBe("wide-model");
        expect(
            useChatStore
                .getState()
                .sessionsById["codex-session-1"]?.configOptions.find(
                    (option) => option.id === "reasoning_effort",
                )
                ?.options.map((option) => option.value),
        ).toEqual(["low", "medium", "high", "xhigh"]);
    });

    it.each(["new", "saved"] as const)("does not force old Grok models into a %s chat without config options", async (kind) => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();
        const runtime = useChatStore.getState().runtimes[0]!;
        useChatStore.setState((state) => ({
            runtimes: [...state.runtimes, {
                ...runtime,
                runtime: { ...runtime.runtime, id: "grok-acp", name: "Grok" },
                models: [],
                configOptions: [],
            }],
        }));
        localStorage.setItem(AI_PREFS_KEY, JSON.stringify({
            modelId: "grok-build",
            configOptions: { model: "grok-build" },
        }));
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_get_setup_status") {
                return { ...readySetupStatus, runtime_id: "grok-acp" };
            }
            if (command === "ai_create_session") {
                return {
                    ...sessionPayload,
                    session_id: "grok-cli-default",
                    runtime_id: "grok-acp",
                    model_id: "",
                    models: [],
                    modes: [],
                    config_options: [],
                };
            }
            return defaultInvokeImplementation(command, args);
        });
        invokeMock.mockClear();

        if (kind === "saved") {
            const savedSession: AIChatSession = {
                ...createSessionWithTrackedFiles("persisted:grok-history", []),
                historySessionId: "grok-history",
                runtimeId: "grok-acp",
                modelId: "grok-build",
                modeId: "",
                runtimeState: "persisted_only",
                isPersistedSession: true,
                persistedMessageCount: 1,
                loadedPersistedMessageStart: 0,
                messages: [{ id: "old-user", role: "user", kind: "text",
                    content: "Keep this Grok transcript", timestamp: 1 }],
                configOptions: [{
                    id: "model", runtimeId: "grok-acp", category: "model",
                    label: "Model", type: "select", value: "grok-build",
                    options: [{ value: "grok-build", label: "Grok Build" }],
                }],
            };
            useChatStore.setState({
                sessionsById: { [savedSession.sessionId]: savedSession },
                sessionOrder: [savedSession.sessionId],
                activeSessionId: savedSession.sessionId,
            });
            expect(await useChatStore.getState().resumeSession(savedSession.sessionId)).toBe("grok-cli-default");
            expect(useChatStore.getState().sessionsById["grok-cli-default"]?.messages).toEqual(
                expect.arrayContaining([expect.objectContaining({ content: "Keep this Grok transcript" })]),
            );
        } else {
            expect(await useChatStore.getState().newSession("grok-acp")).toBe("grok-cli-default");
        }
        expect(invokeMock.mock.calls.filter(([command]) =>
            command === "ai_set_model" || command === "ai_set_config_option" || command === "ai_resume_runtime_session",
        )).toHaveLength(0);
        expect(useChatStore.getState().sessionsById["grok-cli-default"]?.modelId).toBe("");
    });

    it("preserves ACP model config value when modelId is empty", () => {
        const session = createSessionWithTrackedFiles("grok-session-1", [], "wc-grok");

        useChatStore.getState().upsertSession(
            {
                ...session,
                runtimeId: "grok-acp",
                modelId: "",
                configOptions: [
                    {
                        id: "model",
                        runtimeId: "grok-acp",
                        category: "model",
                        label: "Model",
                        type: "select",
                        value: "grok-build",
                        options: [
                            {
                                value: "grok-composer-2.5-fast",
                                label: "Composer 2.5",
                            },
                            {
                                value: "grok-build",
                                label: "Grok Build",
                            },
                        ],
                    },
                ],
            },
            true,
        );

        expect(
            useChatStore
                .getState()
                .sessionsById["grok-session-1"]?.configOptions.find(
                    (option) => option.id === "model",
                )?.value,
        ).toBe("grok-build");
    });

    it("blocks incompatible Grok model switches after a chat has started", async () => {
        const session = createSessionWithTrackedFiles("grok-session-1", [], "wc-grok");

        useChatStore.getState().upsertSession(
            {
                ...session,
                runtimeId: "grok-acp",
                runtimeState: "live",
                modelId: "",
                messages: [
                    {
                        id: "assistant-1",
                        role: "assistant",
                        kind: "text",
                        content: "Already started",
                        timestamp: 10,
                    },
                ],
                configOptions: [
                    {
                        id: "model",
                        runtimeId: "grok-acp",
                        category: "model",
                        label: "Model",
                        type: "select",
                        value: "grok-build",
                        options: [
                            {
                                value: "grok-composer-2.5-fast",
                                label: "Composer 2.5",
                                agentType: "cursor",
                            },
                            {
                                value: "grok-build",
                                label: "Grok Build",
                                agentType: "grok-build-plan",
                            },
                        ],
                    },
                ],
            },
            true,
        );

        await useChatStore
            .getState()
            .setConfigOption(
                "model",
                "grok-composer-2.5-fast",
                "grok-session-1",
            );

        const grokSession =
            useChatStore.getState().sessionsById["grok-session-1"]!;
        expect(grokSession.configOptions[0]?.value).toBe("grok-build");
        expect(grokSession.status).toBe("error");
        expect(
            grokSession.messages.some(
                (message) =>
                    message.kind === "error" &&
                    message.content ===
                        "Start a new Grok chat to switch to Composer 2.5.",
            ),
        ).toBe(true);
        expect(
            invokeMock.mock.calls.some(
                ([command]) => command === "ai_set_config_option",
            ),
        ).toBe(false);
    });

    it('keeps setModel observably aligned with setConfigOption("model") for live ACP sessions', async () => {
        await useChatStore.getState().initialize();

        const firstSessionId = getActiveSessionId();
        const firstSession =
            useChatStore.getState().sessionsById[firstSessionId]!;
        const secondSessionId = "codex-session-model-compare";

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_set_config_option") {
                const input =
                    typeof args === "object" && args !== null && "input" in args
                        ? (args.input as {
                              session_id?: string;
                              option_id?: string;
                              value?: string;
                          })
                        : undefined;

                if (input?.option_id === "model") {
                    return {
                        ...sessionPayload,
                        session_id:
                            input.session_id ?? sessionPayload.session_id,
                        model_id: input.value ?? "test-model",
                        config_options: [
                            {
                                ...acpConfigOptions[0],
                                value: input.value ?? "test-model",
                            },
                            {
                                ...acpConfigOptions[1],
                                value: "low",
                                options: [
                                    { value: "low", label: "Low" },
                                    { value: "medium", label: "Medium" },
                                    { value: "high", label: "High" },
                                    { value: "xhigh", label: "Extra High" },
                                ],
                            },
                        ],
                    };
                }
            }

            return defaultInvokeImplementation(command, args);
        });

        useChatStore.getState().upsertSession(
            cloneSessionForTest(firstSession, secondSessionId, {
                historySessionId: "history-model-compare",
                runtimeState: "live",
                isPersistedSession: false,
            }),
            true,
        );

        await useChatStore.getState().setModel("wide-model", firstSessionId);
        await useChatStore
            .getState()
            .setConfigOption("model", "wide-model", secondSessionId);

        const modelSession =
            useChatStore.getState().sessionsById[firstSessionId]!;
        const configSession =
            useChatStore.getState().sessionsById[secondSessionId]!;
        const prefs = JSON.parse(localStorage.getItem(AI_PREFS_KEY) ?? "{}");
        const modelSelectionCalls = invokeMock.mock.calls.filter(
            ([command, args]) =>
                command === "ai_set_config_option" &&
                typeof args === "object" &&
                args !== null &&
                "input" in args &&
                (args.input as { option_id?: string; value?: string })
                    .option_id === "model" &&
                (args.input as { option_id?: string; value?: string }).value ===
                    "wide-model",
        );

        expect(modelSession.modelId).toBe("wide-model");
        expect(configSession.modelId).toBe("wide-model");
        expect(modelSession.modeId).toBe(configSession.modeId);
        expect(modelSession.configOptions).toEqual(configSession.configOptions);
        expect(prefs).toMatchObject({
            modelId: "wide-model",
        });
        expect(
            invokeMock.mock.calls.filter(
                ([command]) => command === "ai_set_model",
            ),
        ).toHaveLength(0);
        expect(modelSelectionCalls).toHaveLength(2);
    });

    it("preserves a fresher session-updated model change when ai_set_config_option returns stale data", async () => {
        await useChatStore.getState().initialize();

        const sessionId = getActiveSessionId();
        const existing = useChatStore.getState().sessionsById[sessionId]!;
        const deferred = createDeferred<typeof sessionPayload>();

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_set_config_option") {
                const input =
                    typeof args === "object" && args !== null && "input" in args
                        ? (args.input as {
                              option_id?: string;
                              value?: string;
                          })
                        : undefined;

                expect(input?.option_id).toBe("model");
                expect(input?.value).toBe("wide-model");
                return deferred.promise;
            }

            return defaultInvokeImplementation(command, args);
        });

        const actionPromise = useChatStore
            .getState()
            .setConfigOption("model", "wide-model", sessionId);

        useChatStore.getState().upsertSession({
            ...existing,
            modelId: "wide-model",
            configOptions: existing.configOptions.map((option) =>
                option.id === "model"
                    ? { ...option, value: "wide-model" }
                    : option.id === "reasoning_effort"
                      ? {
                            ...option,
                            value: "low",
                            options: [
                                { value: "low", label: "Low" },
                                { value: "medium", label: "Medium" },
                                { value: "high", label: "High" },
                                { value: "xhigh", label: "Extra High" },
                            ],
                        }
                      : option,
            ),
        });

        deferred.resolve({
            ...sessionPayload,
            session_id: sessionId,
            model_id: existing.modelId,
            mode_id: existing.modeId,
            config_options: acpConfigOptions,
        });

        await actionPromise;

        const finalSession = useChatStore.getState().sessionsById[sessionId]!;

        expect(finalSession.modelId).toBe("wide-model");
        expect(
            finalSession.configOptions.find((option) => option.id === "model")
                ?.value,
        ).toBe("wide-model");
        expect(
            finalSession.configOptions.find(
                (option) => option.id === "reasoning_effort",
            )?.value,
        ).toBe("low");
    });

    it("accepts updates for the active workspace session even when its stored vault path is stale", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();

        const sessionId = getActiveSessionId();
        const existing = useChatStore.getState().sessionsById[sessionId]!;

        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [sessionId]: {
                    ...existing,
                    vaultPath: "/stale-vault",
                },
            },
        }));
        useChatTabsStore.setState({
            tabs: [
                {
                    id: "tab-active",
                    sessionId,
                    historySessionId: existing.historySessionId,
                    runtimeId: existing.runtimeId,
                },
            ],
            activeTabId: "tab-active",
        });

        useChatStore.getState().upsertSession({
            ...existing,
            modelId: "wide-model",
            configOptions: existing.configOptions.map((option) =>
                option.id === "model"
                    ? { ...option, value: "wide-model" }
                    : option,
            ),
        });

        const updated = useChatStore.getState().sessionsById[sessionId]!;
        expect(updated.modelId).toBe("wide-model");
        expect(updated.vaultPath).toBe("/vault");
    });

    it("continues ignoring updates for non-workspace sessions from another vault", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        const activeSession =
            useChatStore.getState().sessionsById[activeSessionId]!;
        const foreignSessionId = "codex-session-foreign";

        useChatStore.setState((state) => ({
            sessionsById: {
                ...state.sessionsById,
                [foreignSessionId]: {
                    ...cloneSessionForTest(activeSession, foreignSessionId, {
                        vaultPath: "/other-vault",
                    }),
                },
            },
            sessionOrder: [...state.sessionOrder, foreignSessionId],
        }));
        useChatTabsStore.setState({
            tabs: [
                {
                    id: "tab-active",
                    sessionId: activeSessionId,
                    historySessionId: activeSession.historySessionId,
                    runtimeId: activeSession.runtimeId,
                },
            ],
            activeTabId: "tab-active",
        });

        const before = useChatStore.getState().sessionsById[foreignSessionId]!;

        useChatStore.getState().upsertSession({
            ...before,
            modelId: "wide-model",
            configOptions: before.configOptions.map((option) =>
                option.id === "model"
                    ? { ...option, value: "wide-model" }
                    : option,
            ),
        });

        const after = useChatStore.getState().sessionsById[foreignSessionId]!;
        expect(after.modelId).toBe(before.modelId);
        expect(after.vaultPath).toBe("/other-vault");
    });

    it("preserves restored agent catalogs when a live ACP session update arrives empty", async () => {
        await useChatStore.getState().initialize();

        const sessionId = getActiveSessionId();
        const existing = useChatStore.getState().sessionsById[sessionId]!;

        useChatStore.getState().upsertSession({
            ...existing,
            models: [],
            modes: [],
            configOptions: [],
        });

        const merged = useChatStore.getState().sessionsById[sessionId]!;

        expect(merged.models).toEqual(existing.models);
        expect(merged.modes).toEqual(existing.modes);
        expect(merged.configOptions).toEqual(existing.configOptions);
    });

    it("applies ACP available commands that arrive before the session is upserted", () => {
        const sessionId = "grok-session-early-commands";
        const commands = [
            {
                id: "plan",
                label: "Plan",
                description: "Create a plan.",
                insert_text: "/plan",
            },
        ];

        useChatStore.getState().applyAvailableCommandsUpdate({
            session_id: sessionId,
            commands,
        });
        useChatStore.getState().upsertSession(
            {
                ...createSessionWithTrackedFiles(sessionId, []),
                runtimeId: "grok-acp",
                modelId: "grok-build",
            },
            true,
        );

        expect(
            useChatStore.getState().sessionsById[sessionId]?.availableCommands,
        ).toEqual(commands);
        expect(
            useChatStore.getState().pendingAvailableCommandsBySessionId[
                sessionId
            ],
        ).toBeUndefined();
    });

    it("keeps model and mode config option values aligned with incoming session updates", async () => {
        await useChatStore.getState().initialize();

        const sessionId = getActiveSessionId();
        const existing = useChatStore.getState().sessionsById[sessionId]!;

        useChatStore.getState().upsertSession({
            ...existing,
            modelId: "wide-model",
            modeId: "review-mode",
            configOptions: existing.configOptions.map((option) =>
                option.category === "model"
                    ? { ...option, value: "test-model" }
                    : option.category === "mode"
                      ? { ...option, value: "default" }
                      : option,
            ),
        });

        const merged = useChatStore.getState().sessionsById[sessionId]!;

        expect(merged.modelId).toBe("wide-model");
        expect(merged.modeId).toBe("review-mode");
        expect(
            merged.configOptions.find((option) => option.category === "model")
                ?.value,
        ).toBe("wide-model");
    });

    it("keeps the selector aligned when a runtime fallback switches to an unlisted model", async () => {
        await useChatStore.getState().initialize();

        const sessionId = getActiveSessionId();
        const existing = useChatStore.getState().sessionsById[sessionId]!;
        const fallbackModelId = "claude-opus-fallback";

        useChatStore.getState().upsertSession({
            ...existing,
            modelId: fallbackModelId,
            configOptions: existing.configOptions.map((option) =>
                option.category === "model"
                    ? { ...option, value: fallbackModelId }
                    : option,
            ),
        });

        const merged = useChatStore.getState().sessionsById[sessionId]!;

        expect(merged.modelId).toBe(fallbackModelId);
        expect(
            merged.configOptions.find((option) => option.category === "model")
                ?.value,
        ).toBe(fallbackModelId);
    });

    it("refreshes the agent catalog when loading an existing live session with empty options", async () => {
        await useChatStore.getState().initialize();

        const emptyLiveSessionId = "codex-session-empty";
        useChatStore.getState().upsertSession(
            {
                ...cloneSessionForTest(
                    useChatStore.getState().sessionsById[getActiveSessionId()]!,
                    emptyLiveSessionId,
                    {
                        historySessionId: "history-empty",
                        runtimeState: "live",
                        isPersistedSession: false,
                        models: [],
                        modes: [],
                        configOptions: [],
                    },
                ),
            },
            true,
        );

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_load_session") {
                expect(
                    (args as { sessionId?: string } | undefined)?.sessionId,
                ).toBe(emptyLiveSessionId);
                return {
                    ...sessionPayload,
                    session_id: emptyLiveSessionId,
                };
            }

            return defaultInvokeImplementation(command, args);
        });

        await useChatStore.getState().loadSession(emptyLiveSessionId);

        const session =
            useChatStore.getState().sessionsById[emptyLiveSessionId]!;
        expect(useChatStore.getState().activeSessionId).toBe(
            emptyLiveSessionId,
        );
        expect(session.models).toHaveLength(1);
        expect(session.modes).toHaveLength(1);
        expect(session.configOptions).not.toHaveLength(0);
    });

    it("supports targeting a non-active session for local draft and attachment mutations", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        const secondSessionId = "codex-session-2";
        const activeSession =
            useChatStore.getState().sessionsById[activeSessionId]!;

        useChatStore
            .getState()
            .upsertSession(
                cloneSessionForTest(activeSession, secondSessionId),
                true,
            );

        useChatStore
            .getState()
            .setComposerParts(
                createTextParts("second explicit"),
                secondSessionId,
            );
        useChatStore.getState().attachNote(
            {
                id: "notes/two",
                title: "Note Two",
                path: "/vault/Note Two.md",
            },
            secondSessionId,
        );
        useChatStore
            .getState()
            .attachFolder("/vault/folder", "Project Folder", secondSessionId);

        let state = useChatStore.getState();
        const noteAttachment = state.sessionsById[
            secondSessionId
        ]?.attachments.find((attachment) => attachment.type === "note");
        const folderAttachment = state.sessionsById[
            secondSessionId
        ]?.attachments.find((attachment) => attachment.type === "folder");

        expect(
            serializeComposerParts(
                state.composerPartsBySessionId[activeSessionId] ?? [],
            ),
        ).toBe("");
        expect(
            serializeComposerParts(
                state.composerPartsBySessionId[secondSessionId] ?? [],
            ),
        ).toBe("second explicit");
        expect(state.sessionsById[activeSessionId]?.attachments).toEqual([]);
        expect(noteAttachment?.label).toBe("Note Two");
        expect(folderAttachment?.label).toBe("Project Folder");

        expect(noteAttachment).toBeDefined();
        expect(folderAttachment).toBeDefined();

        useChatStore
            .getState()
            .updateAttachment(
                noteAttachment!.id,
                { label: "Note Two Renamed" },
                secondSessionId,
            );
        useChatStore
            .getState()
            .removeAttachment(folderAttachment!.id, secondSessionId);

        state = useChatStore.getState();
        expect(
            state.sessionsById[secondSessionId]?.attachments.map(
                (attachment) => attachment.label,
            ),
        ).toEqual(["Note Two Renamed"]);

        useChatStore.getState().clearAttachments(secondSessionId);

        expect(
            useChatStore.getState().sessionsById[secondSessionId]?.attachments,
        ).toEqual([]);
        expect(
            useChatStore.getState().sessionsById[activeSessionId]?.attachments,
        ).toEqual([]);
    });

    it("supports targeting a non-active session for local session settings", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        const secondSessionId = "codex-session-2";
        const activeSession =
            useChatStore.getState().sessionsById[activeSessionId]!;

        useChatStore.getState().upsertSession(
            cloneSessionForTest(activeSession, secondSessionId, {
                runtimeState: "persisted_only",
                modelId: "test-model",
                modeId: "draft-mode",
            }),
            true,
        );

        await useChatStore.getState().setModel("wide-model", secondSessionId);
        await useChatStore.getState().setMode("review-mode", secondSessionId);
        await useChatStore
            .getState()
            .setConfigOption("reasoning_effort", "high", secondSessionId);

        const state = useChatStore.getState();

        expect(state.sessionsById[secondSessionId]?.modelId).toBe("wide-model");
        expect(state.sessionsById[secondSessionId]?.modeId).toBe("review-mode");
        expect(
            state.sessionsById[secondSessionId]?.configOptions.find(
                (option) => option.id === "reasoning_effort",
            )?.value,
        ).toBe("high");
        expect(state.sessionsById[activeSessionId]?.modelId).toBe("test-model");
        expect(state.sessionsById[activeSessionId]?.modeId).toBe("default");
        expect(
            state.sessionsById[activeSessionId]?.configOptions.find(
                (option) => option.id === "reasoning_effort",
            )?.value,
        ).toBe("medium");
        expect(
            invokeMock.mock.calls.filter(
                ([command]) =>
                    command === "ai_set_model" ||
                    command === "ai_set_mode" ||
                    command === "ai_set_config_option",
            ),
        ).toHaveLength(0);
    });

    it("resumes a restored session before applying agent settings", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        const secondSessionId = "codex-session-restored";
        const resumedSessionId = "codex-session-restored-live";
        const activeSession =
            useChatStore.getState().sessionsById[activeSessionId]!;
        const resumeSession = vi.fn(async (sessionId: string) => {
            const persistedSession =
                useChatStore.getState().sessionsById[sessionId]!;
            useChatStore.setState((state) => {
                const resumedSession = cloneSessionForTest(
                    activeSession,
                    resumedSessionId,
                    {
                        historySessionId:
                            persistedSession.historySessionId ?? sessionId,
                        runtimeState: "live",
                        isPersistedSession: false,
                        modelId: persistedSession.modelId,
                        modeId: persistedSession.modeId,
                    },
                );
                const nextSessionsById = { ...state.sessionsById };
                delete nextSessionsById[sessionId];
                nextSessionsById[resumedSessionId] = resumedSession;

                return {
                    sessionsById: nextSessionsById,
                    sessionOrder: state.sessionOrder.map((id) =>
                        id === sessionId ? resumedSessionId : id,
                    ),
                    activeSessionId:
                        state.activeSessionId === sessionId
                            ? resumedSessionId
                            : state.activeSessionId,
                };
            });

            return resumedSessionId;
        });

        useChatStore.getState().upsertSession(
            cloneSessionForTest(activeSession, secondSessionId, {
                runtimeState: "persisted_only",
                isPersistedSession: true,
                modelId: "test-model",
                modeId: "default",
                models: [],
                modes: [],
                configOptions: [],
            }),
            true,
        );
        useChatStore.setState({ resumeSession });

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_set_mode") {
                expect(
                    (
                        args as
                            | { sessionId?: string; modeId?: string }
                            | undefined
                    )?.sessionId,
                ).toBe(resumedSessionId);
                expect(
                    (
                        args as
                            | { sessionId?: string; modeId?: string }
                            | undefined
                    )?.modeId,
                ).toBe("review-mode");
                return {
                    ...sessionPayload,
                    session_id: resumedSessionId,
                    model_id: "wide-model",
                    mode_id: "review-mode",
                    config_options: [
                        {
                            ...acpConfigOptions[0],
                            value: "wide-model",
                        },
                        {
                            ...acpConfigOptions[1],
                            value: "medium",
                        },
                    ],
                };
            }

            if (command === "ai_set_config_option") {
                const input =
                    typeof args === "object" && args !== null && "input" in args
                        ? (args.input as {
                              session_id?: string;
                              option_id?: string;
                              value?: string;
                          })
                        : undefined;

                expect(input?.session_id).toBe(resumedSessionId);

                if (input?.option_id === "model") {
                    expect(input.value).toBe("wide-model");
                    return {
                        ...sessionPayload,
                        session_id: resumedSessionId,
                        model_id: "wide-model",
                        mode_id: "default",
                        config_options: [
                            {
                                ...acpConfigOptions[0],
                                value: "wide-model",
                            },
                            {
                                ...acpConfigOptions[1],
                                value: "medium",
                            },
                        ],
                    };
                }

                expect(input?.option_id).toBe("reasoning_effort");
                expect(input?.value).toBe("high");
                return {
                    ...sessionPayload,
                    session_id: resumedSessionId,
                    model_id: "wide-model",
                    mode_id: "review-mode",
                    config_options: [
                        {
                            ...acpConfigOptions[0],
                            value: "wide-model",
                        },
                        {
                            ...acpConfigOptions[1],
                            value: "high",
                        },
                    ],
                };
            }

            return defaultInvokeImplementation(command, args);
        });

        await useChatStore.getState().setModel("wide-model", secondSessionId);

        const liveSessionId = useChatStore.getState().activeSessionId;
        expect(liveSessionId).toBe(resumedSessionId);

        await useChatStore.getState().setMode("review-mode", liveSessionId!);
        await useChatStore
            .getState()
            .setConfigOption("reasoning_effort", "high", liveSessionId!);

        const restored = useChatStore.getState().sessionsById[resumedSessionId];

        expect(resumeSession).toHaveBeenCalledWith(secondSessionId);
        expect(useChatStore.getState().sessionsById[secondSessionId]).toBe(
            undefined,
        );
        expect(restored?.modelId).toBe("wide-model");
        expect(restored?.modeId).toBe("review-mode");
        expect(
            restored?.configOptions.find((option) => option.id === "model")
                ?.value,
        ).toBe("wide-model");
        expect(
            restored?.configOptions.find(
                (option) => option.id === "reasoning_effort",
            )?.value,
        ).toBe("high");
        expect(
            invokeMock.mock.calls.filter(
                ([command]) =>
                    command === "ai_set_model" ||
                    command === "ai_set_mode" ||
                    command === "ai_set_config_option",
            ),
        ).toHaveLength(3);
    });

    it("resumes a persisted session before applying a config option mutation", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        const persistedSessionId = "codex-session-restored-option";
        const resumedSessionId = "codex-session-restored-option-live";
        const activeSession =
            useChatStore.getState().sessionsById[activeSessionId]!;
        const resumeSession = vi.fn(async (sessionId: string) => {
            const persistedSession =
                useChatStore.getState().sessionsById[sessionId]!;
            useChatStore.setState((state) => {
                const resumedSession = cloneSessionForTest(
                    activeSession,
                    resumedSessionId,
                    {
                        historySessionId:
                            persistedSession.historySessionId ?? sessionId,
                        runtimeState: "live",
                        isPersistedSession: false,
                    },
                );
                const nextSessionsById = { ...state.sessionsById };
                delete nextSessionsById[sessionId];
                nextSessionsById[resumedSessionId] = resumedSession;

                return {
                    sessionsById: nextSessionsById,
                    sessionOrder: state.sessionOrder.map((id) =>
                        id === sessionId ? resumedSessionId : id,
                    ),
                    activeSessionId:
                        state.activeSessionId === sessionId
                            ? resumedSessionId
                            : state.activeSessionId,
                };
            });

            return resumedSessionId;
        });

        useChatStore.getState().upsertSession(
            cloneSessionForTest(activeSession, persistedSessionId, {
                historySessionId: "history-restored-option",
                runtimeState: "persisted_only",
                isPersistedSession: true,
                models: [],
                modes: [],
                configOptions: [],
            }),
            true,
        );
        useChatStore.setState({ resumeSession });

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_set_config_option") {
                const input =
                    typeof args === "object" && args !== null && "input" in args
                        ? (args.input as {
                              session_id?: string;
                              option_id?: string;
                              value?: string;
                          })
                        : undefined;

                expect(input).toMatchObject({
                    session_id: resumedSessionId,
                    option_id: "reasoning_effort",
                    value: "high",
                });

                return {
                    ...sessionPayload,
                    session_id: resumedSessionId,
                    config_options: [
                        {
                            ...acpConfigOptions[0],
                            value: "test-model",
                        },
                        {
                            ...acpConfigOptions[1],
                            value: "high",
                        },
                    ],
                };
            }

            return defaultInvokeImplementation(command, args);
        });

        await useChatStore
            .getState()
            .setConfigOption("reasoning_effort", "high", persistedSessionId);

        const restored = useChatStore.getState().sessionsById[resumedSessionId];
        const prefs = JSON.parse(localStorage.getItem(AI_PREFS_KEY) ?? "{}");

        expect(resumeSession).toHaveBeenCalledWith(persistedSessionId);
        expect(useChatStore.getState().sessionsById[persistedSessionId]).toBe(
            undefined,
        );
        expect(
            restored?.configOptions.find(
                (option) => option.id === "reasoning_effort",
            )?.value,
        ).toBe("high");
        expect(prefs).toMatchObject({
            configOptions: {
                reasoning_effort: "high",
            },
        });
    });

    it("does not simulate a persisted model change when resumeSession cannot make it live", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        const persistedSessionId = "codex-session-model-resume-failure";
        const activeSession =
            useChatStore.getState().sessionsById[activeSessionId]!;
        const resumeSession = vi.fn(async () => null);

        useChatStore.getState().upsertSession(
            cloneSessionForTest(activeSession, persistedSessionId, {
                historySessionId: "history-model-resume-failure",
                runtimeState: "persisted_only",
                isPersistedSession: true,
                modelId: "test-model",
                models: [],
                modes: [],
                configOptions: [],
            }),
            true,
        );
        useChatStore.setState({ resumeSession });

        await useChatStore
            .getState()
            .setModel("wide-model", persistedSessionId);

        expect(resumeSession).toHaveBeenCalledWith(persistedSessionId);
        expect(
            useChatStore.getState().sessionsById[persistedSessionId],
        ).toMatchObject({
            sessionId: persistedSessionId,
            runtimeState: "persisted_only",
            modelId: "test-model",
        });
        expect(
            invokeMock.mock.calls.filter(
                ([command]) =>
                    command === "ai_set_model" ||
                    command === "ai_set_config_option",
            ),
        ).toHaveLength(0);
        expect(localStorage.getItem(AI_PREFS_KEY)).toBeNull();
    });

    it("does not simulate a resumed config option change when the remote mutation fails", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        const persistedSessionId = "codex-session-option-remote-failure";
        const resumedSessionId = "codex-session-option-remote-failure-live";
        const activeSession =
            useChatStore.getState().sessionsById[activeSessionId]!;
        const resumeSession = vi.fn(async (sessionId: string) => {
            const persistedSession =
                useChatStore.getState().sessionsById[sessionId]!;
            useChatStore.setState((state) => {
                const resumedSession = cloneSessionForTest(
                    activeSession,
                    resumedSessionId,
                    {
                        historySessionId:
                            persistedSession.historySessionId ?? sessionId,
                        runtimeState: "live",
                        isPersistedSession: false,
                    },
                );
                const nextSessionsById = { ...state.sessionsById };
                delete nextSessionsById[sessionId];
                nextSessionsById[resumedSessionId] = resumedSession;

                return {
                    sessionsById: nextSessionsById,
                    sessionOrder: state.sessionOrder.map((id) =>
                        id === sessionId ? resumedSessionId : id,
                    ),
                    activeSessionId:
                        state.activeSessionId === sessionId
                            ? resumedSessionId
                            : state.activeSessionId,
                };
            });

            return resumedSessionId;
        });

        useChatStore.getState().upsertSession(
            cloneSessionForTest(activeSession, persistedSessionId, {
                historySessionId: "history-option-remote-failure",
                runtimeState: "persisted_only",
                isPersistedSession: true,
                models: [],
                modes: [],
                configOptions: [],
            }),
            true,
        );
        useChatStore.setState({ resumeSession });

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_set_config_option") {
                const input =
                    typeof args === "object" && args !== null && "input" in args
                        ? (args.input as {
                              session_id?: string;
                              option_id?: string;
                              value?: string;
                          })
                        : undefined;

                expect(input).toMatchObject({
                    session_id: resumedSessionId,
                    option_id: "reasoning_effort",
                    value: "high",
                });
                throw new Error("remote option failure");
            }

            return defaultInvokeImplementation(command, args);
        });

        await useChatStore
            .getState()
            .setConfigOption("reasoning_effort", "high", persistedSessionId);

        const restored =
            useChatStore.getState().sessionsById[resumedSessionId] ?? null;
        const prefs = JSON.parse(localStorage.getItem(AI_PREFS_KEY) ?? "{}");

        expect(resumeSession).toHaveBeenCalledWith(persistedSessionId);
        expect(restored?.runtimeState).toBe("live");
        expect(
            restored?.configOptions.find(
                (option) => option.id === "reasoning_effort",
            )?.value,
        ).toBe("medium");
        expect(restored?.messages.at(-1)).toMatchObject({
            kind: "error",
            content: "remote option failure",
        });
        expect(prefs.configOptions ?? {}).toEqual({});
    });

    it("supports targeting a non-active live session for send, user input and stop actions", async () => {
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();
        const secondSessionId = "codex-session-2";
        const activeSession =
            useChatStore.getState().sessionsById[activeSessionId]!;

        useChatStore.getState().upsertSession(
            cloneSessionForTest(activeSession, secondSessionId, {
                runtimeState: "live",
            }),
            true,
        );

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_send_message") {
                expect(
                    (args as { sessionId?: string } | undefined)?.sessionId,
                ).toBe(secondSessionId);
                return {
                    ...sessionPayload,
                    session_id: secondSessionId,
                    status: "streaming" as const,
                };
            }

            if (command === "ai_respond_user_input") {
                const input =
                    typeof args === "object" && args !== null && "input" in args
                        ? (
                              args as {
                                  input?: {
                                      session_id?: string;
                                      request_id?: string;
                                      answers?: Record<string, string[]>;
                                  };
                              }
                          ).input
                        : undefined;
                expect(input?.session_id).toBe(secondSessionId);
                expect(input?.request_id).toBe("input-2");
                expect(input?.answers).toEqual({ scope: ["Safe"] });
                return {
                    ...sessionPayload,
                    session_id: secondSessionId,
                    status: "streaming" as const,
                };
            }

            if (command === "ai_cancel_turn") {
                expect(
                    (args as { sessionId?: string } | undefined)?.sessionId,
                ).toBe(secondSessionId);
                return {
                    ...sessionPayload,
                    session_id: secondSessionId,
                    status: "idle" as const,
                };
            }

            return defaultInvokeImplementation(command, args);
        });

        useChatStore
            .getState()
            .setComposerParts(
                createTextParts("Send to second"),
                secondSessionId,
            );
        await useChatStore.getState().sendMessage(secondSessionId);

        let state = useChatStore.getState();
        expect(
            serializeComposerParts(
                state.composerPartsBySessionId[secondSessionId] ?? [],
            ),
        ).toBe("");
        expect(
            state.sessionsById[secondSessionId]?.messages.some(
                (message) =>
                    message.role === "user" &&
                    message.content === "Send to second",
            ),
        ).toBe(true);
        expect(state.sessionsById[activeSessionId]?.messages).toHaveLength(0);

        useChatStore.getState().applyUserInputRequest({
            session_id: secondSessionId,
            request_id: "input-2",
            title: "Need more detail",
            questions: [
                {
                    id: "scope",
                    header: "Scope",
                    question: "Which option should I use?",
                    is_other: true,
                    is_secret: false,
                    options: [
                        {
                            label: "Safe",
                            value: "safe",
                            description: "Conservative option",
                        },
                    ],
                },
            ],
        });

        await useChatStore
            .getState()
            .respondUserInput("input-2", { scope: ["Safe"] }, secondSessionId);

        state = useChatStore.getState();
        expect(state.sessionsById[secondSessionId]?.status).toBe("streaming");
        expect(
            state.sessionsById[secondSessionId]?.messages.at(-1)?.meta,
        ).toMatchObject({
            status: "resolved",
            answered: true,
        });

        await useChatStore.getState().stopStreaming(secondSessionId);

        state = useChatStore.getState();
        expect(state.sessionsById[secondSessionId]?.status).toBe("idle");
        expect(
            invokeMock.mock.calls.filter(
                ([command]) =>
                    command === "ai_send_message" ||
                    command === "ai_respond_user_input" ||
                    command === "ai_cancel_turn",
            ),
        ).toHaveLength(3);
    });

    it("no-ops when no active session exists and no explicit sessionId is provided", async () => {
        await useChatStore.getState().initialize();

        const previousComposerPartsBySessionId = structuredClone(
            useChatStore.getState().composerPartsBySessionId,
        );

        useChatStore.setState({ activeSessionId: null });

        useChatStore.getState().setComposerParts(createTextParts("ignored"));
        useChatStore.getState().attachNote({
            id: "notes/ignored",
            title: "Ignored",
            path: "/vault/Ignored.md",
        });
        await useChatStore.getState().setModel("wide-model");
        await useChatStore.getState().setMode("review-mode");
        await useChatStore
            .getState()
            .setConfigOption("reasoning_effort", "high");
        await useChatStore.getState().sendMessage();
        await useChatStore.getState().respondUserInput("input-missing", {});
        await useChatStore.getState().stopStreaming();

        expect(
            invokeMock.mock.calls.filter(
                ([command]) =>
                    command === "ai_set_model" ||
                    command === "ai_set_mode" ||
                    command === "ai_set_config_option" ||
                    command === "ai_send_message" ||
                    command === "ai_respond_user_input" ||
                    command === "ai_cancel_turn",
            ),
        ).toHaveLength(0);
        expect(useChatStore.getState().composerPartsBySessionId).toEqual(
            previousComposerPartsBySessionId,
        );
    });

    it("attachSelectionFromEditor inserts a selection_mention composer part", async () => {
        useVaultStore.setState({
            notes: [
                {
                    id: "notes/demo",
                    title: "Demo",
                    path: "/vault/notes/demo.md",
                    modified_at: 0,
                    created_at: 0,
                },
            ],
        });

        useEditorStore.setState({
            currentSelection: {
                noteId: "notes/demo",
                path: null,
                text: "hello world",
                from: 10,
                to: 21,
                startLine: 3,
                endLine: 5,
            },
        });

        await useChatStore.getState().initialize();
        useChatStore.getState().attachSelectionFromEditor();

        const activeSessionId = getActiveSessionId();
        const parts =
            useChatStore.getState().composerPartsBySessionId[activeSessionId] ??
            [];
        const selectionParts = parts.filter(
            (p) => p.type === "selection_mention",
        );

        expect(selectionParts).toHaveLength(1);
        expect(selectionParts[0]).toMatchObject({
            type: "selection_mention",
            noteId: "notes/demo",
            label: "(3:5)  hello world",
            selectedText: "hello world",
            startLine: 3,
            endLine: 5,
        });
    });

    it("attachSelectionFromEditor shows single line label", async () => {
        useVaultStore.setState({
            notes: [
                {
                    id: "notes/demo",
                    title: "Demo",
                    path: "/vault/notes/demo.md",
                    modified_at: 0,
                    created_at: 0,
                },
            ],
        });

        useEditorStore.setState({
            currentSelection: {
                noteId: "notes/demo",
                path: null,
                text: "single line",
                from: 0,
                to: 11,
                startLine: 7,
                endLine: 7,
            },
        });

        await useChatStore.getState().initialize();
        useChatStore.getState().attachSelectionFromEditor();

        const activeSessionId = getActiveSessionId();
        const parts =
            useChatStore.getState().composerPartsBySessionId[activeSessionId] ??
            [];
        const selectionPart = parts.find((p) => p.type === "selection_mention");

        expect(selectionPart).toBeDefined();
        expect(
            selectionPart?.type === "selection_mention"
                ? selectionPart.label
                : null,
        ).toBe("(7)  single line");
    });

    it("attachSelectionFromEditor does nothing without a selection", async () => {
        await useChatStore.getState().initialize();
        useEditorStore.setState({ currentSelection: null });
        useChatStore.getState().attachSelectionFromEditor();

        const activeSessionId = getActiveSessionId();
        const parts =
            useChatStore.getState().composerPartsBySessionId[activeSessionId] ??
            [];

        expect(parts.some((p) => p.type === "selection_mention")).toBe(false);
    });

    it("attachSelectionFromEditor deduplicates identical selections", async () => {
        useVaultStore.setState({
            notes: [
                {
                    id: "notes/demo",
                    title: "Demo",
                    path: "/vault/notes/demo.md",
                    modified_at: 0,
                    created_at: 0,
                },
            ],
        });

        useEditorStore.setState({
            currentSelection: {
                noteId: "notes/demo",
                path: null,
                text: "hello",
                from: 0,
                to: 5,
                startLine: 1,
                endLine: 1,
            },
        });

        await useChatStore.getState().initialize();
        useChatStore.getState().attachSelectionFromEditor();
        useChatStore.getState().attachSelectionFromEditor();

        const activeSessionId = getActiveSessionId();
        const parts =
            useChatStore.getState().composerPartsBySessionId[activeSessionId] ??
            [];

        expect(
            parts.filter((p) => p.type === "selection_mention"),
        ).toHaveLength(1);
    });

    it("attachSelectionFromEditor inserts a file-backed selection_mention", async () => {
        useEditorStore.setState({
            currentSelection: {
                noteId: null,
                path: "/vault/src/config.toml",
                text: 'name = "NeverWrite"',
                from: 0,
                to: 16,
                startLine: 1,
                endLine: 1,
            },
        });

        await useChatStore.getState().initialize();
        useChatStore.getState().attachSelectionFromEditor();

        const activeSessionId = getActiveSessionId();
        const parts =
            useChatStore.getState().composerPartsBySessionId[activeSessionId] ??
            [];
        const selectionPart = parts.find((p) => p.type === "selection_mention");

        expect(selectionPart).toMatchObject({
            type: "selection_mention",
            noteId: null,
            path: "/vault/src/config.toml",
            label: '(1)  name = "NeverWrite"',
            selectedText: 'name = "NeverWrite"',
            startLine: 1,
            endLine: 1,
        });
    });

    it("attachSelectionFromEditor prefers the last focused visible workspace chat", async () => {
        useEditorStore.setState({
            currentSelection: {
                noteId: null,
                path: "/vault/src/config.toml",
                text: 'name = "NeverWrite"',
                from: 0,
                to: 19,
                startLine: 1,
                endLine: 1,
            },
        });

        useChatStore.setState((state) => ({
            ...state,
            sessionsById: {
                "session-fallback": createSessionWithTrackedFiles(
                    "session-fallback",
                    [],
                ),
                "session-last-focused": createSessionWithTrackedFiles(
                    "session-last-focused",
                    [],
                ),
            },
            sessionOrder: ["session-fallback", "session-last-focused"],
            activeSessionId: "session-fallback",
            lastFocusedSessionId: "session-last-focused",
        }));

        useEditorStore.getState().hydrateWorkspace(
            [
                {
                    id: "primary",
                    tabs: [
                        {
                            id: "file-tab",
                            kind: "file" as const,
                            relativePath: "src/config.toml",
                            title: "config.toml",
                            path: "/vault/src/config.toml",
                            mimeType: "application/toml",
                            viewer: "text" as const,
                            content: 'name = "NeverWrite"',
                            history: [
                                {
                                    kind: "file" as const,
                                    relativePath: "src/config.toml",
                                    title: "config.toml",
                                    path: "/vault/src/config.toml",
                                    mimeType: "application/toml",
                                    viewer: "text" as const,
                                    content: 'name = "NeverWrite"',
                                },
                            ],
                            historyIndex: 0,
                        },
                    ],
                    activeTabId: "file-tab",
                },
                {
                    id: "secondary",
                    tabs: [],
                    activeTabId: null,
                },
                {
                    id: "tertiary",
                    tabs: [],
                    activeTabId: null,
                },
            ],
            "primary",
        );
        selectChatForTest("session-fallback", {
            title: "Fallback",
            paneId: "secondary",
            background: true,
        });
        selectChatForTest("session-last-focused", {
            title: "Last focused",
            paneId: "tertiary",
            background: true,
        });

        useChatTabsStore.getState().showConversation("session-last-focused");
        useChatTabsStore.getState().setFocusedSurface("editor");
        useChatStore.getState().attachSelectionFromEditor();

        const targetParts =
            useChatStore.getState().composerPartsBySessionId[
                "session-last-focused"
            ] ?? [];
        const fallbackParts =
            useChatStore.getState().composerPartsBySessionId[
                "session-fallback"
            ] ?? [];

        expect(
            targetParts.some((part) => part.type === "selection_mention"),
        ).toBe(true);
        expect(
            fallbackParts.some((part) => part.type === "selection_mention"),
        ).toBe(false);
    });

    it("resolveReviewHunks ignores stale trackedVersion and leaves the tracked file untouched", async () => {
        const file = createTrackedFile(
            "notes/stale.md",
            "alpha\nbeta\ngamma",
            "alpha\nBETA\ngamma",
            {
                reviewState: "finalized",
            },
        );
        const session = createSessionWithTrackedFiles("session-stale", [file]);
        const projection = buildReviewProjection(file);

        useChatStore.setState({
            activeSessionId: session.sessionId,
            sessionsById: {
                [session.sessionId]: session,
            },
        });
        const [trackedBefore] = getVisibleBuffer(session.sessionId);

        await useChatStore
            .getState()
            .resolveReviewHunks(
                session.sessionId,
                file.identityKey,
                "accepted",
                file.version + 1,
                [projection.hunks[0]!.id],
            );

        const [trackedAfter] = getVisibleBuffer(session.sessionId);
        expect(trackedAfter).toEqual(trackedBefore);
    });

    it("resolveReviewHunks rejects only the selected accumulated hunk and preserves later agent hunks", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_send_message") {
                return { ...sessionPayload, status: "streaming" };
            }
            return defaultInvokeImplementation(command, args);
        });

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-accumulated-hunk-a",
            title: "Edit file",
            kind: "edit",
            status: "completed",
            diffs: [
                {
                    path: "/notes/file.md",
                    kind: "update",
                    old_text: "aaa\nbbb\nccc\nddd",
                    new_text: "aaa\nBBB\nccc\nddd",
                },
            ],
        });

        useChatStore.getState().notifyUserEditOnFile(
            "/notes/file.md",
            [
                {
                    oldFrom: 2,
                    oldTo: 2,
                    newFrom: 2,
                    newTo: 3,
                },
            ],
            "aaXa\nBBB\nccc\nddd",
        );

        useChatStore.getState().setComposerParts(createTextParts("Next turn"));
        await useChatStore.getState().sendMessage();
        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-accumulated-hunk-b",
            title: "Edit file again",
            kind: "edit",
            status: "completed",
            diffs: [
                {
                    path: "/notes/file.md",
                    kind: "update",
                    old_text: "aaXa\nBBB\nccc\nddd",
                    new_text: "aaXa\nBBB\nccc\nDDD",
                },
            ],
        });
        useChatStore.getState().applyMessageCompleted({
            session_id: activeSessionId,
            message_id: "assistant-accumulated-hunk-b",
        });

        const entry = getVisibleBuffer(activeSessionId)[0]!;
        const projection = buildReviewProjection(entry);
        expect(projection.hunks).toHaveLength(2);

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_send_message") {
                return { ...sessionPayload, status: "streaming" };
            }

            if (command === "ai_get_text_file_hash") {
                return hashTextContent(entry.currentText);
            }

            if (command === "ai_restore_text_file") {
                return undefined;
            }

            if (
                command === "ai_save_session_history" ||
                command === "ai_prune_session_histories"
            ) {
                return undefined;
            }

            return defaultInvokeImplementation(command, args);
        });

        await useChatStore
            .getState()
            .resolveReviewHunks(
                activeSessionId,
                entry.identityKey,
                "rejected",
                entry.version,
                [projection.hunks[0]!.id],
            );

        const [remaining] = getVisibleBuffer(activeSessionId);
        expect(remaining).toBeDefined();
        expectTrackedFileToMatchAccumulatedDiff(
            remaining!,
            "aaXa\nbbb\nccc\nddd",
            "aaXa\nbbb\nccc\nDDD",
        );
        expect(buildReviewProjection(remaining!).hunks).toHaveLength(1);
        expect(invokeMock).toHaveBeenCalledWith("ai_restore_text_file", {
            vaultPath: "/vault",
            path: "/notes/file.md",
            previousPath: null,
            content: "aaXa\nbbb\nccc\nDDD",
        });
    });

    it("resolveReviewHunks uses the session vault when the current vault has changed", async () => {
        useVaultStore.setState({ vaultPath: "/current-vault", notes: [] });
        const file = createTrackedFile(
            "/session-vault/notes/file.md",
            "alpha\nbeta\ngamma",
            "alpha\nBETA\ngamma",
            { reviewState: "finalized" },
        );
        const session = {
            ...createSessionWithTrackedFiles("session-vault-scoped", [file]),
            vaultPath: "/session-vault",
        };
        const projection = buildReviewProjection(file);
        const hashArgs: unknown[] = [];
        let restoreArgs: unknown = null;

        useChatStore.setState({
            activeSessionId: session.sessionId,
            sessionsById: {
                [session.sessionId]: session,
            },
        });

        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_get_text_file_hash") {
                hashArgs.push(args);
                return hashTextContent(file.currentText);
            }

            if (command === "ai_restore_text_file") {
                restoreArgs = args;
                return undefined;
            }

            if (
                command === "ai_save_session_history" ||
                command === "ai_prune_session_histories"
            ) {
                return undefined;
            }

            return defaultInvokeImplementation(command, args);
        });

        await useChatStore
            .getState()
            .resolveReviewHunks(
                session.sessionId,
                file.identityKey,
                "rejected",
                file.version,
                [projection.hunks[0]!.id],
            );

        expect(hashArgs).toContainEqual({
            vaultPath: "/session-vault",
            path: "notes/file.md",
        });
        expect(restoreArgs).toEqual({
            vaultPath: "/session-vault",
            path: "notes/file.md",
            previousPath: null,
            content: "alpha\nbeta\ngamma",
        });
    });

    it("resolveReviewHunks marks rejected hunks as conflict when the applied file changed on disk", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-hunk-conflict",
            title: "Edit file",
            kind: "edit",
            status: "completed",
            diffs: [
                {
                    path: "/notes/file.md",
                    kind: "update",
                    old_text: "aaa\nbbb\nccc",
                    new_text: "aaa\nBBB\nccc",
                },
            ],
        });
        useEditorStore.getState().openReview(activeSessionId, {
            title: "Review Codex",
        });

        const entry = getVisibleBuffer(activeSessionId)[0]!;
        const projection = buildReviewProjection(entry);

        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_get_text_file_hash") {
                return "different-hash";
            }

            if (
                command === "ai_save_session_history" ||
                command === "ai_prune_session_histories"
            ) {
                return undefined;
            }

            throw new Error(`Unexpected command: ${command}`);
        });

        await useChatStore
            .getState()
            .resolveReviewHunks(
                activeSessionId,
                entry.identityKey,
                "rejected",
                entry.version,
                [projection.hunks[0]!.id],
            );

        const [remaining] = getVisibleBuffer(activeSessionId);
        expect(remaining).toMatchObject({
            identityKey: entry.identityKey,
            conflictHash: "different-hash",
        });
        expect(
            useChatStore.getState().sessionsById[activeSessionId]?.actionLog
                ?.lastRejectUndo,
        ).toBeNull();
        expect(
            useEditorStore
                .getState()
                .tabs.find(
                    (tab) =>
                        isReviewTab(tab) && tab.sessionId === activeSessionId,
                ),
        ).toBeDefined();
        expect(invokeMock).not.toHaveBeenCalledWith(
            "ai_restore_text_file",
            expect.anything(),
        );
    });

    it("resolveReviewHunks waits for the applied file hash to settle before rejecting hunks", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-hunk-conflict-settle",
            title: "Edit file",
            kind: "edit",
            status: "completed",
            diffs: [
                {
                    path: "/notes/file.md",
                    kind: "update",
                    old_text: "aaa\nbbb\nccc",
                    new_text: "aaa\nBBB\nccc",
                },
            ],
        });
        useEditorStore.getState().openReview(activeSessionId, {
            title: "Review Codex",
        });

        const entry = getVisibleBuffer(activeSessionId)[0]!;
        const projection = buildReviewProjection(entry);
        const oldHash = hashTextContent(entry.diffBase);
        const appliedHash = hashTextContent(entry.currentText);
        let hashCalls = 0;

        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_get_text_file_hash") {
                hashCalls += 1;
                return hashCalls === 1 ? oldHash : appliedHash;
            }

            if (command === "ai_restore_text_file") {
                return undefined;
            }

            if (
                command === "ai_save_session_history" ||
                command === "ai_prune_session_histories"
            ) {
                return undefined;
            }

            throw new Error(`Unexpected command: ${command}`);
        });

        vi.useFakeTimers();
        try {
            const rejectPromise = useChatStore
                .getState()
                .resolveReviewHunks(
                    activeSessionId,
                    entry.identityKey,
                    "rejected",
                    entry.version,
                    [projection.hunks[0]!.id],
                );
            await vi.advanceTimersByTimeAsync(1000);
            await rejectPromise;
        } finally {
            vi.useRealTimers();
        }

        expect(getVisibleBuffer(activeSessionId)).toHaveLength(0);
        expect(hashCalls).toBeGreaterThan(1);
        expect(invokeMock).toHaveBeenCalledWith("ai_restore_text_file", {
            vaultPath: "/vault",
            path: "/notes/file.md",
            previousPath: null,
            content: "aaa\nbbb\nccc",
        });
    });

    it("resolveReviewHunks surfaces a conflict and preserves the pre-reject snapshot when aiRestoreTextFile fails", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-hunk-disk-fail",
            title: "Edit file",
            kind: "edit",
            status: "completed",
            diffs: [
                {
                    path: "/notes/file.md",
                    kind: "update",
                    old_text: "aaa\nbbb\nccc",
                    new_text: "aaa\nBBB\nccc",
                },
            ],
        });
        useEditorStore.getState().openReview(activeSessionId, {
            title: "Review Codex",
        });

        const entry = getVisibleBuffer(activeSessionId)[0]!;
        const projection = buildReviewProjection(entry);
        const preRejectHash = hashTextContent(entry.currentText);
        const appliedHash = hashTextContent(entry.currentText);
        let restoreCalls = 0;

        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_get_text_file_hash") {
                return appliedHash;
            }
            if (command === "ai_restore_text_file") {
                restoreCalls += 1;
                throw new Error("disk write failed (permission denied)");
            }
            if (
                command === "ai_save_session_history" ||
                command === "ai_prune_session_histories"
            ) {
                return undefined;
            }
            throw new Error(`Unexpected command: ${command}`);
        });

        await expect(
            useChatStore
                .getState()
                .resolveReviewHunks(
                    activeSessionId,
                    entry.identityKey,
                    "rejected",
                    entry.version,
                    [projection.hunks[0]!.id],
                ),
        ).rejects.toThrow("disk write failed");

        expect(restoreCalls).toBe(1);

        const [remaining] = getVisibleBuffer(activeSessionId);
        // Domain snapshot is preserved (pre-reject currentText intact) and
        // the tracked file is marked as conflict so the UI degrades the
        // selection to the conflict panel instead of silently dropping it.
        expect(remaining).toMatchObject({
            identityKey: entry.identityKey,
            currentText: entry.currentText,
            diffBase: entry.diffBase,
            conflictHash: preRejectHash,
        });
        expect(
            useChatStore.getState().sessionsById[activeSessionId]?.actionLog
                ?.lastRejectUndo,
        ).toBeNull();
    });

    it("resolveReviewHunks accepts only the selected accumulated hunk and preserves later agent hunks", async () => {
        useVaultStore.setState({ vaultPath: "/vault", notes: [] });
        await useChatStore.getState().initialize();

        // The accept branch runs a settle+reconcile conflict check so the
        // domain never diverges from disk silently. The mock returns the hash
        // of the tracked file's current text to simulate disk == applied.
        let simulatedDiskText: string | null = null;
        invokeMock.mockImplementation(async (command, args) => {
            if (command === "ai_send_message") {
                return { ...sessionPayload, status: "streaming" };
            }
            if (command === "ai_get_text_file_hash") {
                return simulatedDiskText == null
                    ? null
                    : hashTextContent(simulatedDiskText);
            }
            return defaultInvokeImplementation(command, args);
        });

        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-accept-hunk-a",
            title: "Edit file",
            kind: "edit",
            status: "completed",
            diffs: [
                {
                    path: "/notes/file.md",
                    kind: "update",
                    old_text: "aaa\nbbb\nccc\nddd",
                    new_text: "aaa\nBBB\nccc\nddd",
                },
            ],
        });

        useChatStore.getState().notifyUserEditOnFile(
            "/notes/file.md",
            [
                {
                    oldFrom: 2,
                    oldTo: 2,
                    newFrom: 2,
                    newTo: 3,
                },
            ],
            "aaXa\nBBB\nccc\nddd",
        );

        useChatStore.getState().setComposerParts(createTextParts("Next turn"));
        await useChatStore.getState().sendMessage();
        useChatStore.getState().applyToolActivity({
            session_id: activeSessionId,
            tool_call_id: "tool-accept-hunk-b",
            title: "Edit file again",
            kind: "edit",
            status: "completed",
            diffs: [
                {
                    path: "/notes/file.md",
                    kind: "update",
                    old_text: "aaXa\nBBB\nccc\nddd",
                    new_text: "aaXa\nBBB\nccc\nDDD",
                },
            ],
        });
        useChatStore.getState().applyMessageCompleted({
            session_id: activeSessionId,
            message_id: "assistant-accept-hunk-b",
        });

        const entry = getVisibleBuffer(activeSessionId)[0]!;
        const projection = buildReviewProjection(entry);
        expect(projection.hunks).toHaveLength(2);

        simulatedDiskText = entry.currentText;
        await useChatStore
            .getState()
            .resolveReviewHunks(
                activeSessionId,
                entry.identityKey,
                "accepted",
                entry.version,
                [projection.hunks[0]!.id],
            );

        const [remaining] = getVisibleBuffer(activeSessionId);
        expect(remaining).toBeDefined();
        expectTrackedFileToMatchAccumulatedDiff(
            remaining!,
            "aaXa\nBBB\nccc\nddd",
            "aaXa\nBBB\nccc\nDDD",
        );
        expect(buildReviewProjection(remaining!).hunks).toHaveLength(1);
    });

    it("resolves Grok review hunks without mutating parallel Codex or Kilo sessions", async () => {
        const codexFile = createTrackedFile(
            "/notes/codex.md",
            "codex before",
            "codex after",
        );
        const kiloFile = createTrackedFile(
            "/notes/kilo.md",
            "kilo before",
            "kilo after",
        );
        const grokAcceptFile = createTrackedFile(
            "/notes/grok-accept.md",
            "alpha\nbeta\ngamma\nomega",
            "ALPHA\nbeta\nGAMMA\nomega",
        );
        const grokRejectFile = createTrackedFile(
            "/notes/grok-reject.md",
            "red\nblue\ngreen",
            "red\nBLUE\ngreen",
        );
        const codexSession = {
            ...createSessionWithTrackedFiles("session-codex-review", [
                codexFile,
            ]),
            runtimeId: "codex-acp",
        };
        const kiloSession = {
            ...createSessionWithTrackedFiles("session-kilo-review", [
                kiloFile,
            ]),
            runtimeId: "kilo-acp",
        };
        const grokSession = {
            ...createSessionWithTrackedFiles("session-grok-review", [
                grokAcceptFile,
                grokRejectFile,
            ]),
            runtimeId: "grok-acp",
        };

        useChatStore.setState({
            activeSessionId: grokSession.sessionId,
            sessionsById: {
                [codexSession.sessionId]: codexSession,
                [kiloSession.sessionId]: kiloSession,
                [grokSession.sessionId]: grokSession,
            },
        });

        const codexBefore =
            useChatStore.getState().sessionsById[codexSession.sessionId];
        const kiloBefore =
            useChatStore.getState().sessionsById[kiloSession.sessionId];
        const acceptProjection = buildReviewProjection(grokAcceptFile);
        const rejectProjection = buildReviewProjection(grokRejectFile);
        expect(acceptProjection.hunks).toHaveLength(2);
        expect(rejectProjection.hunks).toHaveLength(1);

        await useChatStore
            .getState()
            .resolveReviewHunks(
                grokSession.sessionId,
                grokAcceptFile.identityKey,
                "accepted",
                grokAcceptFile.version,
                [acceptProjection.hunks[0]!.id],
            );
        await useChatStore
            .getState()
            .resolveReviewHunks(
                grokSession.sessionId,
                grokRejectFile.identityKey,
                "rejected",
                grokRejectFile.version,
                [rejectProjection.hunks[0]!.id],
            );

        const codexAfter =
            useChatStore.getState().sessionsById[codexSession.sessionId];
        const kiloAfter =
            useChatStore.getState().sessionsById[kiloSession.sessionId];
        const grokAfter =
            useChatStore.getState().sessionsById[grokSession.sessionId];
        const remainingGrokFiles = getVisibleBuffer(grokSession.sessionId);
        const remainingAcceptFile = remainingGrokFiles.find(
            (file) => file.identityKey === grokAcceptFile.identityKey,
        );

        expect(codexAfter).toBe(codexBefore);
        expect(kiloAfter).toBe(kiloBefore);
        expect(grokAfter?.runtimeId).toBe("grok-acp");
        expect(codexAfter?.runtimeId).toBe("codex-acp");
        expect(kiloAfter?.runtimeId).toBe("kilo-acp");
        expect(
            remainingGrokFiles.some(
                (file) => file.identityKey === grokRejectFile.identityKey,
            ),
        ).toBe(false);
        expect(remainingAcceptFile).toBeDefined();
        expectTrackedFileToMatchAccumulatedDiff(
            remainingAcceptFile!,
            "ALPHA\nbeta\ngamma\nomega",
            "ALPHA\nbeta\nGAMMA\nomega",
        );
        expect(buildReviewProjection(remainingAcceptFile!).hunks).toHaveLength(
            1,
        );
    });

    it("keeps move-only tracked files pending after accepting the last text hunk", async () => {
        const file = createTrackedFile(
            "/notes/file-renamed.md",
            "alpha\nbeta\ngamma",
            "alpha\nBETA\ngamma",
            {
                originPath: "/notes/file.md",
                previousPath: "/notes/file.md",
                reviewState: "finalized",
            },
        );
        const session = createSessionWithTrackedFiles("session-move-only", [
            file,
        ]);
        const projection = buildReviewProjection(file);

        useChatStore.setState({
            activeSessionId: session.sessionId,
            sessionsById: {
                [session.sessionId]: session,
            },
        });

        await useChatStore
            .getState()
            .resolveReviewHunks(
                session.sessionId,
                file.identityKey,
                "accepted",
                file.version,
                [projection.hunks[0]!.id],
            );

        const [remaining] = getVisibleBuffer(session.sessionId);
        expect(remaining).toMatchObject({
            path: "/notes/file-renamed.md",
            originPath: "/notes/file.md",
            previousPath: "/notes/file.md",
        });
        expect(remaining?.unreviewedEdits).toEqual(emptyPatch());
        expect(buildReviewProjection(remaining!).hunks).toHaveLength(0);
    });

    it("resolveReviewHunks does not depend on the visual projection to accept hunks", async () => {
        const file = createTrackedFile(
            "notes/visual-independence.md",
            "alpha\nbeta\ngamma",
            "alpha\nBETA\ngamma",
            {
                reviewState: "finalized",
            },
        );
        const session = createSessionWithTrackedFiles("session-visual", [file]);
        const projection = buildReviewProjection(file);

        useChatStore.setState({
            activeSessionId: session.sessionId,
            sessionsById: {
                [session.sessionId]: session,
            },
        });

        const projectionSpy = vi.spyOn(
            reviewProjectionModule,
            "buildReviewProjection",
        );
        projectionSpy.mockImplementation(() => {
            throw new Error("visual projection should not be used here");
        });

        try {
            await useChatStore
                .getState()
                .resolveReviewHunks(
                    session.sessionId,
                    file.identityKey,
                    "accepted",
                    file.version,
                    [projection.hunks[0]!.id],
                );
        } finally {
            projectionSpy.mockRestore();
        }

        expect(getVisibleBuffer(session.sessionId)).toHaveLength(0);
    });

    it("resolveReviewHunks resolves the expanded overlap closure returned by the canonical index", async () => {
        const file = createTrackedFile(
            "notes/overlap-closure.md",
            "one\ntwo\nthree\nfour",
            "ONE\ntwo\nTHREE\nfour",
            {
                reviewState: "finalized",
            },
        );
        const session = createSessionWithTrackedFiles("session-overlap", [
            file,
        ]);
        const projection = buildReviewProjection(file);

        expect(projection.hunks).toHaveLength(2);
        const closureSpy = vi.spyOn(
            reviewProjectionIndexModule,
            "expandReviewHunkIdsToOverlapClosure",
        );
        closureSpy.mockImplementation((_index, selectedHunkIds) => {
            if (selectedHunkIds.length === 1) {
                return projection.hunks.map((hunk) => hunk.id);
            }
            return [...selectedHunkIds];
        });
        try {
            useChatStore.setState({
                activeSessionId: session.sessionId,
                sessionsById: {
                    [session.sessionId]: session,
                },
            });

            await useChatStore
                .getState()
                .resolveReviewHunks(
                    session.sessionId,
                    file.identityKey,
                    "accepted",
                    file.version,
                    [projection.hunks[0]!.id],
                );

            expect(closureSpy).toHaveBeenCalledTimes(1);
            expect(getVisibleBuffer(session.sessionId)).toHaveLength(0);
        } finally {
            closureSpy.mockRestore();
        }
    });

    it("ignores session updates from another vault for an existing session", () => {
        useVaultStore.setState({ vaultPath: "/vault-a", notes: [] });

        useChatStore.getState().upsertSession(
            {
                sessionId: "shared-session",
                historySessionId: "shared-session",
                runtimeId: "codex-acp",
                modelId: "test-model",
                modeId: "default",
                status: "idle",
                messages: [
                    {
                        id: "local-message",
                        role: "assistant",
                        kind: "text",
                        content: "local",
                        timestamp: 1,
                    },
                ],
                attachments: [],
                models: [],
                modes: [],
                configOptions: [],
            },
            true,
        );

        useChatStore.getState().upsertSession({
            sessionId: "shared-session",
            historySessionId: "shared-session",
            vaultPath: "/vault-b",
            runtimeId: "codex-acp",
            modelId: "test-model",
            modeId: "default",
            status: "idle",
            messages: [
                {
                    id: "foreign-message",
                    role: "assistant",
                    kind: "text",
                    content: "foreign",
                    timestamp: 2,
                },
            ],
            attachments: [],
            models: [],
            modes: [],
            configOptions: [],
        });

        const session =
            useChatStore.getState().sessionsById["shared-session"] ?? null;

        expect(session?.vaultPath).toBe("/vault-a");
        expect(session?.messages).toEqual([
            expect.objectContaining({
                id: "local-message",
                content: "local",
            }),
        ]);
    });

    it("normalizes transcript metadata when upserting a session", () => {
        useChatStore.getState().upsertSession(
            {
                sessionId: "normalized-session",
                historySessionId: "normalized-session",
                runtimeId: "codex-acp",
                modelId: "test-model",
                modeId: "default",
                status: "idle",
                messages: [
                    {
                        id: "status:turn-a",
                        role: "system",
                        kind: "status",
                        title: "Turn started",
                        content: "Turn started",
                        timestamp: 1,
                        meta: {
                            status_event: "turn_started",
                            status: "completed",
                        },
                    },
                    {
                        id: "assistant:a",
                        role: "assistant",
                        kind: "text",
                        content: "Hello",
                        timestamp: 2,
                    },
                    {
                        id: "plan:a",
                        role: "assistant",
                        kind: "plan",
                        title: "Plan",
                        content: "Ship it",
                        timestamp: 3,
                        planEntries: [
                            {
                                content: "Ship it",
                                priority: "medium",
                                status: "in_progress",
                            },
                        ],
                    },
                ],
                attachments: [],
                models: [],
                modes: [],
                configOptions: [],
            },
            true,
        );

        const session =
            useChatStore.getState().sessionsById["normalized-session"]!;

        expect(session.messageOrder).toEqual([
            "status:turn-a",
            "assistant:a",
            "plan:a",
        ]);
        expect(session.messagesById?.["assistant:a"]).toMatchObject({
            content: "Hello",
        });
        expect(session.messageIndexById?.["plan:a"]).toBe(2);
        expect(session.lastTurnStartedMessageId).toBe("status:turn-a");
        expect(session.lastAssistantMessageId).toBe("assistant:a");
        expect(session.activePlanMessageId).toBe("plan:a");
    });

    it("keeps normalized transcript metadata in sync for hot runtime handlers", async () => {
        await useChatStore.getState().initialize();
        const activeSessionId = getActiveSessionId();

        useChatStore.getState().applyStatusEvent({
            session_id: activeSessionId,
            event_id: "turn-hot",
            kind: "turn_started",
            status: "completed",
            emphasis: "neutral",
            title: "New turn",
            detail: "New turn",
        });

        useChatStore.getState().applyMessageStarted({
            session_id: activeSessionId,
            message_id: "assistant-hot",
        });
        useChatStore.getState().applyMessageDelta({
            session_id: activeSessionId,
            message_id: "assistant-hot",
            delta: "hello world",
        });
        flushDeltasSync();

        useChatStore.getState().applyPlanUpdate({
            session_id: activeSessionId,
            plan_id: "hot-plan",
            title: "Plan",
            entries: [
                {
                    content: "Inspect",
                    priority: "medium",
                    status: "in_progress",
                },
            ],
        });

        let session = useChatStore.getState().sessionsById[activeSessionId]!;

        expect(session.lastTurnStartedMessageId).toBe("status:turn-hot");
        expect(session.lastAssistantMessageId).toBe("assistant-hot");
        expect(session.messagesById?.["assistant-hot"]).toMatchObject({
            content: "hello world",
            inProgress: true,
        });
        expect(session.messageIndexById?.["assistant-hot"]).toBe(
            session.messages.findIndex(
                (message) => message.id === "assistant-hot",
            ),
        );
        expect(session.activePlanMessageId).toBe("plan:hot-plan");

        useChatStore.getState().applyPlanUpdate({
            session_id: activeSessionId,
            plan_id: "hot-plan",
            title: "Plan",
            entries: [
                {
                    content: "Inspect",
                    priority: "medium",
                    status: "completed",
                },
            ],
        });

        session = useChatStore.getState().sessionsById[activeSessionId]!;
        expect(session.activePlanMessageId).toBeNull();
        expect(session.messagesById?.["plan:hot-plan"]?.planEntries).toEqual([
            expect.objectContaining({ status: "completed" }),
        ]);
    });
});
