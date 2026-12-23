import { describe, expect, it, beforeEach } from "vitest";
import {
    markChatTabsReady,
    readPersistedChatWorkspace,
    resetChatTabsStore,
    useChatTabsStore,
} from "./chatTabsStore";
import { useVaultStore } from "../../../app/store/vaultStore";

describe("chatTabsStore", () => {
    beforeEach(() => {
        resetChatTabsStore();
        useVaultStore.setState({ vaultPath: "/vaults/work" });
        localStorage.clear();
    });

    it("opens and deduplicates session metadata tabs", () => {
        useChatTabsStore.getState().openSessionTab("session-a", {
            historySessionId: "history-a",
            runtimeId: "runtime-a",
        });
        const firstTabId = useChatTabsStore.getState().tabs[0]?.id ?? null;

        useChatTabsStore.getState().openSessionTab("session-a", {
            historySessionId: "history-a",
            runtimeId: "runtime-a",
        });

        expect(useChatTabsStore.getState().tabs).toHaveLength(1);
        expect(useChatTabsStore.getState().tabs[0]).toMatchObject({
            id: firstTabId,
            sessionId: "session-a",
            historySessionId: "history-a",
            runtimeId: "runtime-a",
        });
        expect(useChatTabsStore.getState().activeTabId).toBe(firstTabId);
    });

    it("keeps one tab when a conversation receives a new local session id", () => {
        useChatTabsStore.getState().openSessionTab("persisted:history-a", {
            historySessionId: "history-a",
            runtimeId: "runtime-a",
        });
        const tabId = useChatTabsStore.getState().tabs[0]?.id;

        useChatTabsStore.getState().openSessionTab("live-session-a", {
            historySessionId: "history-a",
            runtimeId: "runtime-a",
        });

        expect(useChatTabsStore.getState().tabs).toEqual([
            expect.objectContaining({
                id: tabId,
                conversationId: "history-a",
                sessionId: "live-session-a",
                historySessionId: "history-a",
            }),
        ]);
    });

    it("reorders tabs without changing the active tab id", () => {
        useChatTabsStore.getState().openSessionTab("session-a");
        useChatTabsStore.getState().openSessionTab("session-b");
        useChatTabsStore.getState().openSessionTab("session-c");
        const activeTabId = useChatTabsStore.getState().activeTabId;

        useChatTabsStore.getState().reorderTabs(2, 0);

        expect(
            useChatTabsStore.getState().tabs.map((tab) => tab.sessionId),
        ).toEqual(["session-c", "session-a", "session-b"]);
        expect(useChatTabsStore.getState().activeTabId).toBe(activeTabId);
    });

    it("persists and restores metadata for the current vault", async () => {
        markChatTabsReady();
        useChatTabsStore.getState().openSessionTab("session-a", {
            historySessionId: "history-a",
            runtimeId: "runtime-a",
        });
        useChatTabsStore.getState().openSessionTab("session-b", {
            historySessionId: "history-b",
            runtimeId: "runtime-b",
        });

        await new Promise((resolve) => setTimeout(resolve, 550));

        const persisted = readPersistedChatWorkspace("/vaults/work");
        expect(persisted?.tabs).toMatchObject([
            {
                sessionId: "session-a",
                historySessionId: "history-a",
                runtimeId: "runtime-a",
            },
            {
                sessionId: "session-b",
                historySessionId: "history-b",
                runtimeId: "runtime-b",
            },
        ]);

        resetChatTabsStore();
        useChatTabsStore.getState().hydrateForVault(persisted ?? null);

        expect(
            useChatTabsStore.getState().tabs.map((tab) => tab.sessionId),
        ).toEqual(["session-a", "session-b"]);
    });

    it("replaces persisted session ids while preserving history metadata", () => {
        useChatTabsStore.getState().openSessionTab("persisted:history-1", {
            historySessionId: "history-1",
            runtimeId: "runtime-a",
        });

        useChatTabsStore.getState().replaceSessionId(
            "persisted:history-1",
            "session-live-1",
            "history-1",
            "runtime-a",
        );

        expect(useChatTabsStore.getState().tabs).toEqual([
            expect.objectContaining({
                sessionId: "session-live-1",
                historySessionId: "history-1",
                runtimeId: "runtime-a",
            }),
        ]);
    });

    it("closes only the selected session tab when parent and child are open", () => {
        useChatTabsStore.setState({
            tabs: [
                { id: "tab-parent", sessionId: "session-parent" },
                { id: "tab-child", sessionId: "session-child" },
            ],
            activeTabId: "tab-parent",
        });

        useChatTabsStore.getState().closeTab("tab-parent");

        expect(useChatTabsStore.getState().tabs).toEqual([
            { id: "tab-child", sessionId: "session-child" },
        ]);
        expect(useChatTabsStore.getState().activeTabId).toBe("tab-child");
    });

    it("restores valid metadata tabs against the available sessions", () => {
        useChatTabsStore.getState().restoreWorkspace(
            {
                version: 1,
                tabs: [
                    {
                        id: "tab-a",
                        sessionId: "persisted:history-a",
                        historySessionId: "history-a",
                        runtimeId: "runtime-a",
                    },
                    {
                        id: "tab-b",
                        sessionId: "session-b",
                        historySessionId: "history-b",
                        runtimeId: "runtime-b",
                    },
                ],
                activeTabId: "tab-a",
            },
            [
                {
                    sessionId: "session-a",
                    historySessionId: "history-a",
                    runtimeId: "runtime-a",
                },
                {
                    sessionId: "session-b",
                    historySessionId: "history-b",
                    runtimeId: "runtime-b",
                },
            ],
            null,
        );

        expect(useChatTabsStore.getState().tabs).toEqual([
            expect.objectContaining({
                id: "tab-a",
                sessionId: "session-a",
                historySessionId: "history-a",
                runtimeId: "runtime-a",
            }),
            expect.objectContaining({
                id: "tab-b",
                sessionId: "session-b",
                historySessionId: "history-b",
                runtimeId: "runtime-b",
            }),
        ]);
        expect(useChatTabsStore.getState().activeTabId).toBe("tab-a");
    });

    it("drops stale pending tabs on read, persistence, and workspace restoration", async () => {
        localStorage.setItem(
            "neverwrite.chat.tabs:/vaults/work",
            JSON.stringify({
                version: 2,
                tabs: [
                    {
                        id: "pending-tab",
                        sessionId: "pending:3ca63a9d-bd1a-4d18-aa31-2cd79eb62336",
                        runtimeId: "codex-acp",
                    },
                    {
                        id: "durable-tab",
                        sessionId: "session-a",
                        historySessionId: "history-a",
                        runtimeId: "opencode-acp",
                    },
                ],
                view: {
                    mode: "conversation",
                    sessionId: "pending:3ca63a9d-bd1a-4d18-aa31-2cd79eb62336",
                },
                activeTabId: "pending-tab",
            }),
        );

        const parsed = readPersistedChatWorkspace("/vaults/work");
        expect(parsed?.tabs).toEqual([
            expect.objectContaining({
                id: "durable-tab",
                sessionId: "session-a",
            }),
        ]);
        expect(parsed?.view).toEqual({ mode: "empty" });
        expect(parsed?.activeTabId).toBe("durable-tab");

        useChatTabsStore.getState().restoreWorkspace(
            {
                version: 2,
                tabs: [
                    {
                        id: "pending-tab",
                        sessionId: "pending:orphan",
                        runtimeId: "codex-acp",
                    },
                ],
                view: {
                    mode: "conversation",
                    sessionId: "ses_unresumable",
                },
                activeTabId: "pending-tab",
            },
            [],
            null,
        );

        expect(useChatTabsStore.getState().tabs).toEqual([]);
        expect(useChatTabsStore.getState().activeTabId).toBeNull();
        expect(useChatTabsStore.getState().view).toEqual({ mode: "empty" });

        markChatTabsReady();
        useChatTabsStore.getState().openSessionTab("pending:transient", {
            runtimeId: "opencode-acp",
        });
        await new Promise((resolve) => setTimeout(resolve, 550));
        const persisted = readPersistedChatWorkspace("/vaults/work");
        expect(persisted?.tabs).toEqual([]);
    });

    it("clears an unresumable persisted conversation view when it is absent from valid sessions", () => {
        useChatTabsStore.getState().restoreWorkspace(
            {
                version: 2,
                tabs: [],
                view: {
                    mode: "conversation",
                    sessionId: "ses_eb257f0abffenQ1j4IpH6SHc6y",
                },
                activeTabId: null,
            },
            [
                {
                    sessionId: "session-other",
                    historySessionId: "history-other",
                    runtimeId: "opencode-acp",
                },
            ],
            null,
        );

        expect(useChatTabsStore.getState().view).toEqual({ mode: "empty" });
    });

    it("keeps an unresolved conversation while the session inventory is incomplete", () => {
        useChatTabsStore.getState().restoreWorkspace(
            {
                version: 2,
                tabs: [
                    {
                        id: "tab-a",
                        conversationId: "history-a",
                        sessionId: "persisted:history-a",
                        historySessionId: "history-a",
                        runtimeId: "opencode-acp",
                    },
                ],
                view: { mode: "conversation", sessionId: "history-a" },
                activeTabId: "tab-a",
            },
            [],
            null,
            false,
        );

        expect(useChatTabsStore.getState().view).toEqual({
            mode: "conversation",
            sessionId: "persisted:history-a",
        });
        expect(useChatTabsStore.getState().tabs).toHaveLength(1);
    });
});
