import { cleanup, waitFor } from "@testing-library/react";
import { invoke } from "@neverwrite/runtime";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import { useEditorStore } from "./app/store/editorStore";
import { useLayoutStore } from "./app/store/layoutStore";
import { useVaultStore } from "./app/store/vaultStore";
import { useChatStore } from "./features/ai/store/chatStore";
import {
    flushChatTabsPersistence,
    getChatTabsStorageKey,
    readPersistedChatWorkspace,
    useChatTabsStore,
} from "./features/ai/store/chatTabsStore";
import { flushPromises, renderComponent } from "./test/test-utils";

vi.mock("./components/layout/AppLayout", () => ({
    AppLayout: ({ center }: { center: ReactNode }) => <div>{center}</div>,
}));

vi.mock("./features/editor/UnifiedBar", () => ({
    UnifiedBar: () => <div />,
}));

vi.mock("./features/editor/MultiPaneWorkspace", () => ({
    MultiPaneWorkspace: () => <div />,
}));

vi.mock("./app/detachedWindows", () => ({
    ATTACH_EXTERNAL_TAB_EVENT: "neverwrite:attach-external-tab",
    getCurrentWindowLabel: () => "main",
    getWindowMode: () => "main",
    openDetachedNoteWindow: vi.fn(),
    openSettingsWindow: vi.fn(),
    openVaultWindow: vi.fn(async () => {}),
    readDetachedWindowPayload: vi.fn(() => null),
}));

vi.mock("./app/detachedWindowBootstrap", () => ({
    bootstrapDetachedWindow: vi.fn(async () => {}),
}));

vi.mock("./app/windowSession", () => ({
    buildWindowSessionEntry: vi.fn(() => ({
        label: "main",
        kind: "vault",
        vaultPath: "/vaults/a",
    })),
    readWindowSessionSnapshot: vi.fn(() => []),
    refreshWindowSessionSnapshot: vi.fn(async () => {}),
    restoreWindowSession: vi.fn(async () => false),
    writeWindowSessionEntry: vi.fn(),
}));

const VAULT = "/vaults/a";
const RUNTIME = "opencode-acp";

type HistoryState = "ready" | "read-error" | "recovery" | "damaged";

const defaultInvoke = vi.mocked(invoke).getMockImplementation();

let historyState: HistoryState;
let savedHistoryIds: string[];
let backendSessions: Array<{ session_id: string }>;
let inventoryReads: number;
let nextSessionNumber: number;
let generation: number;
let beforeCreate: () => Promise<void>;

function selectedSessionId() {
    const { view } = useChatTabsStore.getState();
    return view.mode === "conversation" ? view.sessionId : null;
}

function createSessionCalls() {
    return vi
        .mocked(invoke)
        .mock.calls.filter(([command]) => command === "ai_create_session");
}

async function handleInvoke(command: string, args?: unknown) {
    switch (command) {
        case "ai_get_history_storage_status":
            generation += 1;
            return historyState === "recovery"
                ? {
                      vaultKey: "a",
                      generation,
                      status: "recovery_required",
                      details: {},
                  }
                : {
                      vaultKey: "a",
                      generation,
                      status: "ready",
                      scope: "device",
                      orphanedDeviceHistories: [],
                  };
        case "ai_load_session_histories":
            if (historyState === "read-error") {
                throw new Error("Saved chats are unavailable");
            }
            if (historyState === "damaged") {
                return {
                    histories: [],
                    issues: [
                        { relativePath: "sessions/a", message: "Invalid JSON" },
                    ],
                };
            }
            return {
                histories: savedHistoryIds.map((id) => ({
                    version: 1,
                    session_id: id,
                    runtime_id: RUNTIME,
                    model_id: "model",
                    mode_id: "default",
                    created_at: 1,
                    updated_at: 2,
                    start_index: 0,
                    message_count: 1,
                    title: "Saved chat",
                    messages: [],
                })),
                issues: [],
            };
        case "ai_list_runtimes":
            return [
                {
                    runtime: {
                        id: RUNTIME,
                        name: "OpenCode",
                        description: "",
                        capabilities: ["create_session"],
                    },
                    models: [],
                    modes: [],
                    config_options: [],
                },
            ];
        case "ai_get_setup_status":
            return {
                runtime_id: RUNTIME,
                binary_ready: true,
                binary_source: "env",
                auth_ready: true,
                auth_methods: [],
                onboarding_required: false,
            };
        case "ai_list_sessions":
            inventoryReads += 1;
            return [...backendSessions];
        case "ai_load_session":
            throw new Error("AI session not found");
        case "ai_create_session": {
            nextSessionNumber += 1;
            const session = {
                session_id: `created-${nextSessionNumber}`,
                runtime_id: RUNTIME,
                model_id: "model",
                mode_id: "default",
                status: "idle",
                models: [],
                modes: [],
                config_options: [],
            };
            await beforeCreate();
            backendSessions.push(session);
            return session;
        }
        default:
            return defaultInvoke?.(command, args as never);
    }
}

async function launch() {
    flushChatTabsPersistence();
    cleanup();
    backendSessions = [];
    inventoryReads = 0;
    vi.mocked(invoke).mockClear();
    useChatStore.setState(useChatStore.getInitialState(), true);
    useChatTabsStore.setState(useChatTabsStore.getInitialState(), true);
    renderComponent(<App />);
    await waitFor(() =>
        expect(useChatTabsStore.getState().isReady).toBe(true),
    );
}

async function waitForFreshChat() {
    await waitFor(() => {
        expect(selectedSessionId()).toMatch(/^created-/);
        expect(
            useChatStore.getState().sessionsById[selectedSessionId()!],
        ).toBeDefined();
    });
}

function saveSelectedChat(sessionId: string, conversationId: string) {
    localStorage.setItem(
        getChatTabsStorageKey(VAULT),
        JSON.stringify({
            version: 2,
            tabs: [
                {
                    id: "saved-tab",
                    conversationId,
                    sessionId,
                    historySessionId: conversationId,
                    runtimeId: RUNTIME,
                },
            ],
            view: { mode: "conversation", sessionId: conversationId },
            activeTabId: "saved-tab",
        }),
    );
}

describe("App chat restoration", () => {
    beforeEach(() => {
        window.history.replaceState({}, "", "/?vault=%2Fvaults%2Fa");
        localStorage.clear();
        historyState = "ready";
        savedHistoryIds = [];
        nextSessionNumber = 0;
        generation = 0;
        beforeCreate = async () => {};
        vi.mocked(invoke).mockImplementation(handleInvoke as never);
        useVaultStore.setState({
            vaultPath: VAULT,
            openVault: vi.fn(async () => {}),
            restoreVault: vi.fn(async () => {}),
            isLoading: false,
            error: null,
        });
        useLayoutStore.setState({ chatPaneVisible: true });
        useEditorStore.setState({ tabs: [], activeTabId: null });
    });

    it("opens a fresh chat for a lost one when its creation outlasts the inventory refresh", async () => {
        savedHistoryIds = ["other-chat"];
        saveSelectedChat("lost-chat", "lost-chat");
        beforeCreate = async () => {
            if (!selectedSessionId()?.startsWith("pending:")) return;
            await waitFor(() => expect(inventoryReads).toBeGreaterThan(1));
            await flushPromises();
        };

        await launch();
        await waitForFreshChat();
        await flushPromises();

        expect(selectedSessionId()).toMatch(/^created-/);
        expect(document.body).not.toHaveTextContent("Set up a provider");
    });

    it("does not accumulate tabs when unused chats are replaced on every launch", async () => {
        saveSelectedChat("lost-chat", "lost-chat");

        for (let launchCount = 0; launchCount < 3; launchCount += 1) {
            await launch();
            await waitForFreshChat();
        }

        expect(
            useChatTabsStore.getState().tabs.map((tab) => tab.sessionId),
        ).toEqual([selectedSessionId()]);
    });

    it.each([
        ["read-error", "saved-chat"],
        ["read-error", "persisted:saved-chat"],
        ["recovery", "saved-chat"],
        ["recovery", "persisted:saved-chat"],
        ["damaged", "saved-chat"],
        ["damaged", "persisted:saved-chat"],
    ] as const)(
        "keeps the selected chat for the next launch when history is unavailable (%s, %s)",
        async (state, sessionId) => {
            savedHistoryIds = ["saved-chat"];
            saveSelectedChat(sessionId, "saved-chat");
            historyState = state;

            await launch();
            // The workspace host refreshes the inventory and then tries to load
            // the selected chat, which must not discard it either.
            await waitFor(() => expect(inventoryReads).toBeGreaterThan(1));
            await waitFor(() =>
                expect(useChatStore.getState().isInitializing).toBe(false),
            );
            await flushPromises();
            await flushPromises();

            expect(createSessionCalls()).toHaveLength(0);
            expect(selectedSessionId()).toBe(sessionId);
            flushChatTabsPersistence();
            expect(readPersistedChatWorkspace(VAULT)?.view).toEqual({
                mode: "conversation",
                sessionId: "saved-chat",
            });

            historyState = "ready";
            await launch();
            await waitFor(() => {
                const session =
                    useChatStore.getState().sessionsById[
                        selectedSessionId() ?? ""
                    ];
                expect(session?.historySessionId).toBe("saved-chat");
            });
        },
    );
});
