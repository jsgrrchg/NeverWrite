import { readArchivedChats } from "./archivedChatsStore";
import { create } from "zustand";
import {
    safeStorageGetItem,
    safeStorageSetItem,
} from "../../../app/utils/safeStorage";
import { useVaultStore } from "../../../app/store/vaultStore";

const CHAT_TABS_STORAGE_KEY_PREFIX = "neverwrite.chat.tabs:";
const CHAT_TABS_PERSIST_VERSION = 2;

export interface ChatWorkspaceTab {
    id: string;
    /** Stable canonical identity; optional only for persisted v1 compatibility. */
    conversationId?: string;
    sessionId: string;
    historySessionId?: string;
    runtimeId?: string;
    pinned?: boolean;
}

export interface PersistedChatWorkspace {
    version: 1 | 2;
    view?: ChatPaneView;
    historyFilter?: ChatHistoryFilter;
    tabs: ChatWorkspaceTab[];
    activeTabId: string | null;
}

export type ChatPaneView =
    | { mode: "conversation"; sessionId: string }
    | { mode: "history"; selectedHistorySessionId: string | null; returnSessionId: string | null }
    | { mode: "empty" };
export type ChatHistoryFilter = "all" | "active" | "archived";

interface ChatTabsStore {
    view: ChatPaneView;
    historyFilter: ChatHistoryFilter;
    focusedSurface: "chat" | "editor";
    chatExpanded: boolean;
    setChatExpanded: (expanded: boolean) => void;
    navigationRevision: number;
    showConversation: (sessionId: string) => void;
    showHistory: () => void;
    selectHistoryEntry: (historySessionId: string | null) => void;
    returnFromHistory: (validSessionIds: Iterable<string>) => void;
    showEmpty: () => void;
    setFocusedSurface: (surface: "chat" | "editor") => void;
    setHistoryFilter: (filter: ChatHistoryFilter) => void;
    isReady: boolean;
    tabs: ChatWorkspaceTab[];
    activeTabId: string | null;
    openSessionTab: (
        sessionId: string,
        options?: {
            activate?: boolean;
            historySessionId?: string | null;
            runtimeId?: string | null;
        },
    ) => void;
    closeTab: (tabId: string) => void;
    setActiveTab: (tabId: string) => void;
    ensureSessionTab: (
        sessionId: string,
        historySessionId?: string | null,
        runtimeId?: string | null,
    ) => string;
    reorderTabs: (fromIndex: number, toIndex: number) => void;
    removeTabsForSession: (sessionId: string) => void;
    pruneInvalidTabs: (validSessionIds: string[]) => void;
    hydrateForVault: (payload: PersistedChatWorkspace | null) => void;
    restoreWorkspace: (
        payload: PersistedChatWorkspace | null,
        validSessions: Array<{
            sessionId: string;
            historySessionId?: string | null;
            runtimeId?: string | null;
        }>,
        fallbackSessionId?: string | null,
        inventoryComplete?: boolean,
    ) => void;
    replaceSessionId: (
        oldSessionId: string,
        newSessionId: string,
        historySessionId?: string | null,
        runtimeId?: string | null,
    ) => void;
    reset: () => void;
}

function getPreferredTab(
    existing: ChatWorkspaceTab,
    incoming: ChatWorkspaceTab,
    preferredTabId: string | null,
) {
    if (incoming.id === preferredTabId && existing.id !== preferredTabId) {
        return incoming;
    }

    return existing;
}

function normalizeTabs(
    tabs: ChatWorkspaceTab[],
    preferredTabId: string | null,
): ChatWorkspaceTab[] {
    const deduped: ChatWorkspaceTab[] = [];
    const indexesByTabId = new Map<string, number>();
    const indexesByConversationId = new Map<string, number>();

    for (const tab of tabs) {
        if (!tab.id || !tab.sessionId) continue;

        const conversationId = resolveTabConversationId(tab);
        const existingIndex =
            indexesByTabId.get(tab.id) ??
            indexesByConversationId.get(conversationId);

        if (existingIndex === undefined) {
            const nextIndex = deduped.length;
            deduped.push(tab);
            indexesByTabId.set(tab.id, nextIndex);
            indexesByConversationId.set(conversationId, nextIndex);
            continue;
        }

        const existing = deduped[existingIndex];
        if (!existing) continue;

        const preferred = getPreferredTab(existing, tab, preferredTabId);
        deduped[existingIndex] = preferred;

        if (preferred.id !== existing.id) {
            indexesByTabId.delete(existing.id);
            indexesByTabId.set(preferred.id, existingIndex);
        }

        const existingConversationId = resolveTabConversationId(existing);
        const preferredConversationId = resolveTabConversationId(preferred);
        if (preferredConversationId !== existingConversationId) {
            indexesByConversationId.delete(existingConversationId);
            indexesByConversationId.set(preferredConversationId, existingIndex);
        }
    }

    return deduped;
}

function resolveActiveTabId(
    tabs: ChatWorkspaceTab[],
    activeTabId: string | null,
): string | null {
    if (activeTabId && tabs.some((tab) => tab.id === activeTabId)) {
        return activeTabId;
    }

    return tabs[0]?.id ?? null;
}

function normalizeWorkspace(
    payload: PersistedChatWorkspace | null,
): PersistedChatWorkspace | null {
    if (!payload || (payload.version !== 1 && payload.version !== CHAT_TABS_PERSIST_VERSION)) {
        return null;
    }

    const tabs = normalizeTabs(payload.tabs ?? [], payload.activeTabId);

    return {
        version: CHAT_TABS_PERSIST_VERSION,
        tabs,
        view: normalizePaneView(payload.view),
        historyFilter: normalizeHistoryFilter(payload.historyFilter),
        activeTabId: resolveActiveTabId(tabs, payload.activeTabId),
    };
}

function isPendingSessionId(sessionId: string): boolean {
    return sessionId.startsWith("pending:");
}

function normalizeHistoryFilter(value: unknown): ChatHistoryFilter {
    return value === "active" || value === "archived" ? value : "all";
}
function normalizePaneView(value: unknown): ChatPaneView {
    if (!value || typeof value !== "object") return { mode: "empty" };
    const view = value as Partial<Extract<ChatPaneView, { mode: "conversation" }>> & { selectedHistorySessionId?: unknown; mode?: string };
    if (
        view.mode === "conversation" &&
        typeof view.sessionId === "string" &&
        view.sessionId &&
        !isPendingSessionId(view.sessionId)
    ) {
        return { mode: "conversation", sessionId: view.sessionId };
    }
    if ((value as { mode?: string }).mode === "history") return { mode: "history", selectedHistorySessionId: typeof view.selectedHistorySessionId === "string" ? view.selectedHistorySessionId : null, returnSessionId: null };
    return { mode: "empty" };
}

function buildPersistedWorkspace(
    tabs: ChatWorkspaceTab[],
    activeTabId: string | null,
    view: ChatPaneView = { mode: "empty" },
    historyFilter: ChatHistoryFilter = "all",
): PersistedChatWorkspace {
    const normalizedTabs = normalizeTabs(
        tabs.filter((tab) => !isPendingSessionId(tab.sessionId)),
        activeTabId,
    );
    const persistedView: ChatPaneView =
        view.mode === "conversation"
            ? isPendingSessionId(view.sessionId)
                ? { mode: "empty" }
                : {
                      ...view,
                      sessionId:
                          normalizedTabs.find(
                              (tab) => tab.sessionId === view.sessionId,
                          )?.conversationId ?? view.sessionId,
                  }
            : view.mode === "history"
              ? { ...view, returnSessionId: null }
              : view;

    return {
        version: CHAT_TABS_PERSIST_VERSION,
        tabs: normalizedTabs,
        view: persistedView,
        historyFilter,
        activeTabId: resolveActiveTabId(normalizedTabs, activeTabId),
    };
}

function normalizeParsedWorkspace(raw: unknown, vaultPath: string): PersistedChatWorkspace | null {
    if (!raw || typeof raw !== "object") return null;

    const candidate = raw as {
        version?: unknown;
        view?: unknown;
        historyFilter?: unknown;
        tabs?: unknown;
        activeTabId?: unknown;
    };

    if (candidate.version !== 1 && candidate.version !== CHAT_TABS_PERSIST_VERSION) return null;
    if (!Array.isArray(candidate.tabs)) return null;

    const tabs = candidate.tabs
        .map((tab): ChatWorkspaceTab | null => {
            if (!tab || typeof tab !== "object") return null;
            const current = tab as {
                id?: unknown;
                conversationId?: unknown;
                sessionId?: unknown;
                historySessionId?: unknown;
                runtimeId?: unknown;
                pinned?: unknown;
            };

            if (
                typeof current.id !== "string" ||
                current.id.length === 0 ||
                typeof current.sessionId !== "string" ||
                current.sessionId.length === 0 ||
                isPendingSessionId(current.sessionId)
            ) {
                return null;
            }

            const normalizedTab: ChatWorkspaceTab = {
                id: current.id,
                sessionId: current.sessionId,
            };

            if (
                typeof current.conversationId === "string" &&
                current.conversationId.length > 0
            ) {
                normalizedTab.conversationId = current.conversationId;
            }

            if (
                typeof current.historySessionId === "string" &&
                current.historySessionId.length > 0
            ) {
                normalizedTab.historySessionId = current.historySessionId;
            }

            if (
                typeof current.runtimeId === "string" &&
                current.runtimeId.length > 0
            ) {
                normalizedTab.runtimeId = current.runtimeId;
            }

            if (current.pinned === true) {
                normalizedTab.pinned = true;
            }

            return normalizedTab;
        })
        .filter((tab): tab is ChatWorkspaceTab => tab !== null);

    return buildPersistedWorkspace(
        tabs,
        typeof candidate.activeTabId === "string"
            ? candidate.activeTabId
            : null,
        candidate.version === 1 ? (() => {
            const archived = readArchivedChats(vaultPath);
            const active = tabs.find(tab => tab.id === candidate.activeTabId);
            const recovered = [active, ...tabs].find(tab => tab && !archived[resolveTabConversationId(tab)]);
            return recovered ? { mode: "conversation", sessionId: recovered.sessionId } : { mode: "empty" };
        })() : normalizePaneView(candidate.view),
        normalizeHistoryFilter(candidate.historyFilter),
    );
}

function createTab(
    sessionId: string,
    historySessionId?: string | null,
    runtimeId?: string | null,
): ChatWorkspaceTab {
    const tab: ChatWorkspaceTab = {
        id: crypto.randomUUID(),
        conversationId:
            historySessionId ??
            (sessionId.startsWith("persisted:")
                ? sessionId.slice("persisted:".length) || sessionId
                : sessionId),
        sessionId,
    };

    if (historySessionId) {
        tab.historySessionId = historySessionId;
    }

    if (runtimeId) {
        tab.runtimeId = runtimeId;
    }

    return tab;
}

function resolveTabHistorySessionId(tab: ChatWorkspaceTab) {
    if (tab.historySessionId) return tab.historySessionId;
    if (tab.sessionId.startsWith("persisted:")) {
        return tab.sessionId.slice("persisted:".length) || null;
    }
    return null;
}

function resolveTabConversationId(tab: ChatWorkspaceTab) {
    return (
        tab.conversationId ?? resolveTabHistorySessionId(tab) ?? tab.sessionId
    );
}

function syncTabMetadata(
    tab: ChatWorkspaceTab,
    historySessionId?: string | null,
    runtimeId?: string | null,
): ChatWorkspaceTab {
    const nextHistorySessionId = historySessionId ?? tab.historySessionId;
    const nextRuntimeId = runtimeId ?? tab.runtimeId;
    const nextConversationId =
        tab.conversationId ??
        nextHistorySessionId ??
        resolveTabHistorySessionId(tab) ??
        tab.sessionId;

    if (
        nextHistorySessionId === tab.historySessionId &&
        nextRuntimeId === tab.runtimeId &&
        nextConversationId === tab.conversationId
    ) {
        return tab;
    }

    return {
        ...tab,
        conversationId: nextConversationId,
        ...(nextHistorySessionId
            ? { historySessionId: nextHistorySessionId }
            : {}),
        ...(nextRuntimeId ? { runtimeId: nextRuntimeId } : {}),
    };
}

function getNextActiveTabIdAfterRemoval(
    tabs: ChatWorkspaceTab[],
    removedTabIndex: number,
    previousActiveTabId: string | null,
): string | null {
    if (!tabs.length) return null;
    if (
        previousActiveTabId &&
        tabs.some((tab) => tab.id === previousActiveTabId)
    ) {
        return previousActiveTabId;
    }

    return tabs[Math.max(0, removedTabIndex - 1)]?.id ?? tabs[0]?.id ?? null;
}

export function getChatTabsStorageKey(vaultPath: string) {
    return `${CHAT_TABS_STORAGE_KEY_PREFIX}${vaultPath}`;
}

export function readPersistedChatWorkspace(
    vaultPath: string | null,
): PersistedChatWorkspace | null {
    if (!vaultPath) return null;

    try {
        const raw = safeStorageGetItem(getChatTabsStorageKey(vaultPath));
        if (!raw) return null;
        return normalizeParsedWorkspace(JSON.parse(raw), vaultPath);
    } catch {
        return null;
    }
}

let persistTimer: ReturnType<typeof setTimeout> | null = null;
const lastPersistedJsonByVaultPath = new Map<string, string>();
let pendingPersistVaultPath: string | null = null;
let pendingPersistJson: string | null = null;

function flushPendingPersistence() {
    if (!pendingPersistVaultPath || pendingPersistJson === null) {
        return;
    }

    if (!safeStorageSetItem(getChatTabsStorageKey(pendingPersistVaultPath), pendingPersistJson)) return;
    lastPersistedJsonByVaultPath.set(pendingPersistVaultPath, pendingPersistJson);
    pendingPersistVaultPath = null;
    pendingPersistJson = null;
}

export function markChatTabsReady() {
    useChatTabsStore.setState({ isReady: true });
}

export const useChatTabsStore = create<ChatTabsStore>((set, get) => ({
    view: { mode: "empty" },
    historyFilter: "all",
    focusedSurface: "editor",
    chatExpanded: false,
    navigationRevision: 0,
    showConversation: (sessionId) => {
        if (!sessionId) return;
        if (!get().tabs.some(tab => tab.sessionId === sessionId)) get().ensureSessionTab(sessionId);
        set(state => ({ view: { mode: "conversation", sessionId }, focusedSurface: "chat", navigationRevision: state.navigationRevision + 1 }));
    },
    showHistory: () => set(state => ({
        view: state.view.mode === "history" ? state.view : { mode: "history", selectedHistorySessionId: null, returnSessionId: state.view.mode === "conversation" ? state.view.sessionId : null },
        focusedSurface: "chat",
        navigationRevision: state.navigationRevision + 1,
    })),
    selectHistoryEntry: (selectedHistorySessionId) => set(state => state.view.mode === "history" ? { view: { ...state.view, selectedHistorySessionId } } : state),
    returnFromHistory: (validIds) => {
        const view = get().view;
        if (view.mode !== "history") return;
        if (view.returnSessionId && new Set(validIds).has(view.returnSessionId)) get().showConversation(view.returnSessionId);
        else get().showEmpty();
    },
    showEmpty: () => set(state => ({ view: { mode: "empty" }, navigationRevision: state.navigationRevision + 1 })),
    setChatExpanded: (chatExpanded) => set({ chatExpanded }),
    setFocusedSurface: (focusedSurface) => set(state => ({ focusedSurface, chatExpanded: focusedSurface === "editor" ? false : state.chatExpanded })),
    setHistoryFilter: (historyFilter) => set({ historyFilter }),
    isReady: false,
    tabs: [],
    activeTabId: null,

    openSessionTab: (sessionId, options) => {
        if (!sessionId) return;

        const activate = options?.activate !== false;
        const tabId = get().ensureSessionTab(
            sessionId,
            options?.historySessionId ?? null,
            options?.runtimeId ?? null,
        );

        if (activate) {
            get().setActiveTab(tabId);
        }
    },

    closeTab: (tabId) => {
        set((state) => {
            const removedTabIndex = state.tabs.findIndex(
                (tab) => tab.id === tabId,
            );
            if (removedTabIndex === -1) return state;

            const tabs = state.tabs.filter((tab) => tab.id !== tabId);
            const activeTabId =
                state.activeTabId === tabId
                    ? getNextActiveTabIdAfterRemoval(
                          tabs,
                          removedTabIndex,
                          null,
                      )
                    : resolveActiveTabId(tabs, state.activeTabId);

            return { tabs, activeTabId };
        });
    },

    setActiveTab: (tabId) =>
        set((state) => {
            if (state.activeTabId === tabId) {
                return state;
            }
            return state.tabs.some((tab) => tab.id === tabId)
                ? { activeTabId: tabId }
                : state;
        }),

    ensureSessionTab: (
        sessionId,
        historySessionId = null,
        runtimeId = null,
    ) => {
        let ensuredTabId = "";
        const requestedConversationId =
            historySessionId ??
            (sessionId.startsWith("persisted:")
                ? sessionId.slice("persisted:".length) || sessionId
                : sessionId);

        set((state) => {
            const existing = state.tabs.find(
                (tab) =>
                    resolveTabConversationId(tab) === requestedConversationId || (!historySessionId && tab.sessionId === sessionId),
            );
            if (existing) {
                ensuredTabId = existing.id;
                const nextTabs = state.tabs.map((tab) => {
                    if (tab.id !== existing.id) return tab;
                    const synced = syncTabMetadata(
                        tab,
                        historySessionId,
                        runtimeId,
                    );
                    return synced.sessionId === sessionId
                        ? synced
                        : { ...synced, sessionId };
                });
                const tabsChanged = nextTabs.some(
                    (tab, index) => tab !== state.tabs[index],
                );

                if (!state.activeTabId) {
                    return tabsChanged
                        ? { tabs: nextTabs, activeTabId: existing.id }
                        : { activeTabId: existing.id };
                }

                return tabsChanged ? { tabs: nextTabs } : state;
            }

            const tab = createTab(sessionId, historySessionId, runtimeId);
            ensuredTabId = tab.id;
            const tabs = [...state.tabs, tab];

            return {
                tabs,
                activeTabId: resolveActiveTabId(tabs, state.activeTabId),
            };
        });

        return ensuredTabId;
    },

    reorderTabs: (fromIndex, toIndex) => {
        set((state) => {
            if (state.tabs.length < 2) return state;

            const from = Math.max(
                0,
                Math.min(fromIndex, state.tabs.length - 1),
            );
            const to = Math.max(0, Math.min(toIndex, state.tabs.length - 1));
            if (from === to) return state;

            const tabs = [...state.tabs];
            const [moved] = tabs.splice(from, 1);
            if (!moved) return state;
            tabs.splice(to, 0, moved);

            return {
                tabs,
                activeTabId: resolveActiveTabId(tabs, state.activeTabId),
            };
        });
    },

    removeTabsForSession: (sessionId) => {
        const view = get().view;
        if (view.mode === "conversation" && view.sessionId === sessionId) get().showEmpty();
        if (view.mode === "history" && view.returnSessionId === sessionId) set({ view: { ...view, returnSessionId: null } });
        set((state) => {
            const removedTabIndexes = state.tabs.reduce<number[]>(
                (indexes, tab, index) =>
                    tab.sessionId === sessionId ||
                    resolveTabConversationId(tab) === sessionId
                        ? [...indexes, index]
                        : indexes,
                [],
            );

            if (!removedTabIndexes.length) return state;

            const tabs = state.tabs.filter(
                (tab) =>
                    tab.sessionId !== sessionId &&
                    resolveTabConversationId(tab) !== sessionId,
            );
            const activeTabId =
                state.tabs[removedTabIndexes[0]]?.id === state.activeTabId
                    ? getNextActiveTabIdAfterRemoval(
                          tabs,
                          removedTabIndexes[0],
                          null,
                      )
                    : resolveActiveTabId(tabs, state.activeTabId);

            return { tabs, activeTabId };
        });
    },

    pruneInvalidTabs: (validSessionIds) => {
        const validSessionIdSet = new Set(validSessionIds);
        const isValid = (tab: ChatWorkspaceTab) =>
            validSessionIdSet.has(tab.sessionId) ||
            validSessionIdSet.has(resolveTabConversationId(tab));

        set((state) => {
            const removedTabIndex = state.tabs.findIndex(
                (tab) => !isValid(tab),
            );
            if (removedTabIndex === -1) {
                const tabs = normalizeTabs(state.tabs, state.activeTabId);
                const activeTabId = resolveActiveTabId(tabs, state.activeTabId);
                return tabs === state.tabs && activeTabId === state.activeTabId
                    ? state
                    : { tabs, activeTabId };
            }

            const tabs = normalizeTabs(
                state.tabs.filter((tab) => isValid(tab)),
                state.activeTabId,
            );
            const activeTabId =
                state.tabs[removedTabIndex]?.id === state.activeTabId
                    ? getNextActiveTabIdAfterRemoval(
                          tabs,
                          removedTabIndex,
                          null,
                      )
                    : resolveActiveTabId(tabs, state.activeTabId);

            return { tabs, activeTabId };
        });
    },

    hydrateForVault: (payload) => {
        const workspace = normalizeWorkspace(payload);
        set({
            chatExpanded: false,
            tabs: workspace?.tabs ?? [],
            view: workspace?.view ?? { mode: "empty" },
            historyFilter: workspace?.historyFilter ?? "all",
            activeTabId: workspace?.activeTabId ?? null,
        });
    },

    restoreWorkspace: (
        payload,
        validSessions,
        fallbackSessionId = null,
        inventoryComplete = true,
    ) => {
        const validSessionIdSet = new Set(
            validSessions.map((s) => s.sessionId),
        );
        const sessionIdByHistoryId = new Map<string, string>();
        const historyIdBySessionId = new Map<string, string>();
        const sessionIdByConversationId = new Map<string, string>();
        const runtimeIdBySessionId = new Map<string, string>();
        const runtimeIdByHistoryId = new Map<string, string>();
        for (const session of validSessions) {
            const historySessionId = session.historySessionId ?? null;
            sessionIdByConversationId.set(
                historySessionId ?? session.sessionId,
                session.sessionId,
            );
            if (!historySessionId) continue;
            sessionIdByHistoryId.set(historySessionId, session.sessionId);
            historyIdBySessionId.set(session.sessionId, historySessionId);
            if (session.runtimeId) {
                runtimeIdByHistoryId.set(historySessionId, session.runtimeId);
            }
        }
        for (const session of validSessions) {
            if (session.runtimeId) {
                runtimeIdBySessionId.set(session.sessionId, session.runtimeId);
            }
        }
        const workspace = normalizeWorkspace(payload);

        let tabs = normalizeTabs(
            (workspace?.tabs ?? [])
                .map((tab): ChatWorkspaceTab | null => {
                    const conversationId = resolveTabConversationId(tab);
                    const canonicalSessionId =
                        sessionIdByConversationId.get(conversationId);
                    if (canonicalSessionId) {
                        return syncTabMetadata(
                            {
                                ...tab,
                                conversationId,
                                sessionId: canonicalSessionId,
                            },
                            historyIdBySessionId.get(canonicalSessionId) ??
                                resolveTabHistorySessionId(tab),
                            runtimeIdBySessionId.get(canonicalSessionId) ??
                                runtimeIdByHistoryId.get(conversationId) ??
                                tab.runtimeId,
                        );
                    }
                    if (validSessionIdSet.has(tab.sessionId)) {
                        return syncTabMetadata(
                            tab,
                            historyIdBySessionId.get(tab.sessionId) ??
                                resolveTabHistorySessionId(tab),
                            runtimeIdBySessionId.get(tab.sessionId) ??
                                runtimeIdByHistoryId.get(
                                    resolveTabHistorySessionId(tab) ?? "",
                                ) ??
                                tab.runtimeId,
                        );
                    }

                    if (isPendingSessionId(tab.sessionId)) {
                        return null;
                    }

                    const historySessionId = resolveTabHistorySessionId(tab);
                    if (!historySessionId) return tab;

                    const resolvedSessionId =
                        sessionIdByHistoryId.get(historySessionId);
                    if (!resolvedSessionId) return tab;

                    return {
                        ...tab,
                        conversationId: historySessionId,
                        sessionId: resolvedSessionId,
                        historySessionId,
                        runtimeId:
                            runtimeIdBySessionId.get(resolvedSessionId) ??
                            runtimeIdByHistoryId.get(historySessionId) ??
                            tab.runtimeId,
                    };
                })
                .filter((tab): tab is ChatWorkspaceTab => tab !== null),
            workspace?.activeTabId ?? null,
        );
        let activeTabId = resolveActiveTabId(
            tabs,
            workspace?.activeTabId ?? null,
        );

        if (
            tabs.length === 0 &&
            fallbackSessionId &&
            validSessionIdSet.has(fallbackSessionId)
        ) {
            const fallbackTab = createTab(
                fallbackSessionId,
                historyIdBySessionId.get(fallbackSessionId) ?? null,
                runtimeIdBySessionId.get(fallbackSessionId) ?? null,
            );
            tabs = [fallbackTab];
            activeTabId = fallbackTab.id;
        }

        const savedView = workspace?.view;
        const selectedId =
            savedView?.mode === "conversation" ? savedView.sessionId : null;
        const binding = selectedId
            ? tabs.find(
                  (tab) =>
                      tab.sessionId === selectedId ||
                      resolveTabConversationId(tab) === selectedId,
              )
            : null;
        const resolvedViewSessionId = selectedId
            ? (binding && validSessionIdSet.has(binding.sessionId)
                  ? binding.sessionId
                  : null) ??
              sessionIdByConversationId.get(selectedId) ??
              (validSessionIdSet.has(selectedId) ? selectedId : null) ??
              sessionIdByHistoryId.get(selectedId) ??
              null
            : null;
        const fallbackViewSessionId =
            fallbackSessionId && validSessionIdSet.has(fallbackSessionId)
                ? fallbackSessionId
                : null;
        const nextView: ChatPaneView =
            savedView?.mode === "history"
                ? { ...savedView, returnSessionId: null }
                : resolvedViewSessionId
                  ? { mode: "conversation", sessionId: resolvedViewSessionId }
                  : fallbackViewSessionId
                    ? { mode: "conversation", sessionId: fallbackViewSessionId }
                    : selectedId && !inventoryComplete
                      ? {
                            mode: "conversation",
                            sessionId: binding?.sessionId ?? selectedId,
                        }
                      : { mode: "empty" };
        set({
            tabs,
            activeTabId,
            view: nextView,
            historyFilter: workspace?.historyFilter ?? "all",
        });
    },

    replaceSessionId: (
        oldSessionId,
        newSessionId,
        historySessionId = null,
        runtimeId = null,
    ) => {
        if (!oldSessionId || !newSessionId || oldSessionId === newSessionId) {
            return;
        }

        set((state) => {
            const view = state.view.mode === "conversation" && state.view.sessionId === oldSessionId
                ? { ...state.view, sessionId: newSessionId }
                : state.view.mode === "history" && state.view.returnSessionId === oldSessionId
                  ? { ...state.view, returnSessionId: newSessionId } : state.view;
            const activeTabId = state.activeTabId;
            const tabs = normalizeTabs(
                state.tabs.map((tab) =>
                    tab.sessionId === oldSessionId
                        ? {
                              ...tab,
                              conversationId:
                                  historySessionId ??
                                  tab.conversationId ??
                                  resolveTabConversationId(tab),
                              sessionId: newSessionId,
                              historySessionId:
                                  historySessionId ??
                                  tab.historySessionId ??
                                  resolveTabHistorySessionId(tab) ??
                                  undefined,
                              runtimeId:
                                  runtimeId ?? tab.runtimeId ?? undefined,
                          }
                        : tab,
                ),
                activeTabId,
            );

            return {
                tabs,
                activeTabId: resolveActiveTabId(tabs, activeTabId),
                view,
            };
        });
    },

    reset: () => {
        set({
            view: { mode: "empty" },
            focusedSurface: "editor",
            chatExpanded: false,
            tabs: [],
            activeTabId: null,
        });
    },
}));

let _lastChatTabsSig = "";

useChatTabsStore.subscribe((state) => {
    if (!state.isReady) return;

    // Cheap fingerprint to skip expensive serialization when nothing relevant changed
    let sig = `${useVaultStore.getState().vaultPath}|${state.activeTabId ?? ""}|${JSON.stringify(state.view)}|${state.historyFilter}`;
    for (const t of state.tabs) {
        sig += `|${t.id}|${t.conversationId ?? ""}|${t.sessionId ?? ""}|${t.historySessionId ?? ""}|${t.runtimeId ?? ""}|${t.pinned ? "1" : "0"}`;
    }
    if (sig === _lastChatTabsSig) return;
    _lastChatTabsSig = sig;

    const vaultPath = useVaultStore.getState().vaultPath;
    if (!vaultPath) return;

    const workspace = buildPersistedWorkspace(state.tabs, state.activeTabId, state.view, state.historyFilter);
    const json = JSON.stringify(workspace);
    if (lastPersistedJsonByVaultPath.get(vaultPath) === json) return;

    if (persistTimer) {
        clearTimeout(persistTimer);
    }

    if (pendingPersistVaultPath && pendingPersistVaultPath !== vaultPath) flushPendingPersistence();
    pendingPersistVaultPath = vaultPath;
    pendingPersistJson = json;
    persistTimer = setTimeout(() => {
        flushPendingPersistence();
        persistTimer = null;
    }, 500);
});

export function flushChatTabsPersistence() {
    if (persistTimer) {
        clearTimeout(persistTimer);
        persistTimer = null;
    }
    flushPendingPersistence();
}

export function resetChatTabsStore() {
    flushChatTabsPersistence();

    lastPersistedJsonByVaultPath.clear();

    useChatTabsStore.setState({
        historyFilter: "all",
        view: { mode: "empty" },
        focusedSurface: "editor",
        chatExpanded: false,
        isReady: false,
        tabs: [],
        activeTabId: null,
    });
}

// Migration writes synchronously before removing legacy editor tabs. A failed
// write leaves the original editor snapshot available for the next startup.
export function persistChatNavigationNow() {
    const vaultPath = useVaultStore.getState().vaultPath;
    if (!vaultPath) return false;
    flushChatTabsPersistence();
    const state = useChatTabsStore.getState();
    return safeStorageSetItem(getChatTabsStorageKey(vaultPath), JSON.stringify(buildPersistedWorkspace(state.tabs, state.activeTabId, state.view, state.historyFilter)));
}
