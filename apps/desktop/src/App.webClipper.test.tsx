import { act, screen, waitFor } from "@testing-library/react";
import {
    getCurrentWindow,
    invoke,
    listen,
    type UnlistenFn,
} from "@neverwrite/runtime";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import { openVaultWindow } from "./app/detachedWindows";
import { useEditorStore } from "./app/store/editorStore";
import { getEditorSessionKey } from "./app/store/editorSession";
import { useLayoutStore } from "./app/store/layoutStore";
import { useVaultStore } from "./app/store/vaultStore";
import { readWindowSessionSnapshot } from "./app/windowSession";
import { useCommandStore } from "./features/command-palette/store/commandStore";
import {
    getChatTabsStorageKey,
    useChatTabsStore,
} from "./features/ai/store/chatTabsStore";
import { useChatStore } from "./features/ai/store/chatStore";
import { useClipImportStore } from "./features/clip/clipImportStore";
import { flushPromises, renderComponent, setEditorTabs } from "./test/test-utils";

const MENU_ACTION_EVENT = "menu-action";
const DOCK_OPEN_VAULT_EVENT = "dock-open-vault";
const WEB_CLIPPER_CLIP_SAVED_EVENT = "neverwrite:web-clipper/clip-saved";
const WEB_CLIPPER_ROUTE_CLIP_EVENT = "neverwrite:web-clipper/route-clip";

vi.mock("./components/layout/AppLayout", () => ({
    AppLayout: ({
        left,
        center,
        right,
    }: {
        left: ReactNode;
        center: ReactNode;
        right: ReactNode;
    }) => (
        <div data-testid="app-layout">
            <div>{left}</div>
            <div>{center}</div>
            <div>{right}</div>
        </div>
    ),
}));

vi.mock("./components/layout/SidebarShell", () => ({
    SidebarShell: () => <div data-testid="sidebar-shell" />,
}));

vi.mock("./components/layout/RightSidebarShell", () => ({
    RightSidebarShell: () => <div data-testid="right-sidebar-shell" />,
}));

vi.mock("./features/notes/LinksPanel", () => ({
    LinksPanel: () => <div data-testid="links-panel" />,
}));

vi.mock("./features/notes/OutlinePanel", () => ({
    OutlinePanel: () => <div data-testid="outline-panel" />,
}));

vi.mock("./features/ai/AgentsSidebarPanel", () => ({
    AgentsSidebarPanel: () => <div data-testid="agents-sidebar-panel" />,
}));

vi.mock("./features/editor/UnifiedBar", () => ({
    UnifiedBar: ({ windowMode }: { windowMode: string }) => (
        <div data-testid="unified-bar" data-window-mode={windowMode} />
    ),
}));

vi.mock("./features/editor/EditorChromeBar", () => ({
    EditorChromeBar: () => <div data-testid="editor-chrome-bar" />,
}));

vi.mock("./features/editor/MultiPaneWorkspace", () => ({
    MultiPaneWorkspace: () => <div data-testid="multi-pane-workspace" />,
}));

vi.mock("./features/editor/EditorPaneContent", () => ({
    EditorPaneContent: () => <div data-testid="editor-pane-content" />,
}));

vi.mock("./features/editor/Editor", () => ({
    Editor: () => <div data-testid="editor-view">Editor view</div>,
    REQUEST_CLOSE_ACTIVE_TAB_EVENT: "editor:request-close-active-tab",
}));

vi.mock("./features/editor/FileTabView", () => ({
    FileTabView: () => <div data-testid="file-tab-view">File view</div>,
}));

vi.mock("./features/ai/components/AIReviewView", () => ({
    AIReviewView: () => <div data-testid="review-view">Review view</div>,
}));

vi.mock("./features/search/SearchView", () => ({
    SearchView: () => <div data-testid="search-view">Search view</div>,
}));

vi.mock("./features/pdf/PdfTabView", () => ({
    PdfTabView: () => <div data-testid="pdf-tab-view">PDF view</div>,
}));

vi.mock("./features/maps/MapsPanel", () => ({
    MapsPanel: () => <div data-testid="maps-panel" />,
}));

vi.mock("./features/bookmarks/BookmarksPanel", () => ({
    BookmarksPanel: () => <div data-testid="bookmarks-panel" />,
}));

vi.mock("./features/command-palette/CommandPalette", () => ({
    CommandPalette: () => <div data-testid="command-palette" />,
}));

vi.mock("./features/quick-switcher/QuickSwitcher", () => ({
    QuickSwitcher: () => <div data-testid="quick-switcher" />,
}));

vi.mock("./features/settings", () => ({
    SettingsPanel: () => <div data-testid="settings-panel" />,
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

describe("App web clipper routing", () => {
    const eventHandlers = new Map<
        string,
        (event: { payload: unknown }) => void
    >();
    const windowEventHandlers = new Map<
        string,
        (event: { payload: unknown }) => void
    >();

    beforeEach(() => {
        window.history.replaceState({}, "", "/?vault=%2Fvaults%2Fa");
        eventHandlers.clear();
        windowEventHandlers.clear();
        localStorage.clear();
        vi.clearAllMocks();

        vi.mocked(listen).mockImplementation(async (eventName, handler) => {
            eventHandlers.set(
                eventName as string,
                handler as (event: { payload: unknown }) => void,
            );
            const unlisten: UnlistenFn = () => {};
            return unlisten;
        });
        vi.mocked(getCurrentWindow().listen).mockImplementation(
            async (eventName, handler) => {
                windowEventHandlers.set(
                    eventName as string,
                    handler as (event: { payload: unknown }) => void,
                );
                const unlisten: UnlistenFn = () => {};
                return unlisten;
            },
        );

        vi.mocked(readWindowSessionSnapshot).mockReturnValue([]);
        useClipImportStore.setState({ notice: null });

        useVaultStore.setState({
            vaultPath: "/vaults/a",
            openVault: vi.fn(async () => {}),
            restoreVault: vi.fn(async () => {}),
            isLoading: false,
            error: null,
        });
        useLayoutStore.setState({
            editorPaneSizes: [1],
        });

        useEditorStore.setState({
            tabs: [],
            activeTabId: null,
            openNote: vi.fn(),
        });

        useChatStore.setState({
            initialize: vi.fn(async () => ({ sessionInventoryLoaded: true })),
            sessionsById: {},
            activeSessionId: null,
            reconcileRestoredWorkspaceTabs: vi.fn(async () => {}),
        });

        useChatTabsStore.setState({
            restoreWorkspace: vi.fn(),
            hydrateForVault: vi.fn(),
            isReady: false,
            tabs: [],
            activeTabId: null,
        });
    });

    it("registers conditional sidebar movement commands", async () => {
        renderComponent(<App />);
        await waitFor(() => {
            expect(
                useCommandStore.getState().commands.has(
                    "layout:move-files-left",
                ),
            ).toBe(true);
        });

        expect(
            useCommandStore
                .getState()
                .search("")
                .map((command) => command.label),
        ).toContain("Move Files to Left Sidebar");
        useCommandStore.getState().execute("layout:move-files-left");
        expect(
            useCommandStore
                .getState()
                .search("")
                .map((command) => command.label),
        ).toContain("Move Files to Right Sidebar");
    });

    it("keeps the persisted chat workspace when chat initialization fails during cold start", async () => {
        const persistedWorkspace = {
            version: 1 as const,
            tabs: [
                {
                    id: "chat-tab-1",
                    sessionId: "persisted:history-1",
                    historySessionId: "history-1",
                    runtimeId: "codex-acp",
                },
            ],
            activeTabId: "chat-tab-1",
        };
        localStorage.setItem(
            getChatTabsStorageKey("/vaults/a"),
            JSON.stringify(persistedWorkspace),
        );

        const initialize = vi.fn(async () => ({
            sessionInventoryLoaded: false,
        }));
        const reconcileRestoredWorkspaceTabs = vi.fn(async () => {});
        const restoreWorkspace = vi.fn();
        const hydrateForVault = vi.fn();

        useChatStore.setState({
            initialize,
            sessionsById: {},
            activeSessionId: null,
            reconcileRestoredWorkspaceTabs,
        });
        useChatTabsStore.setState({
            restoreWorkspace,
            hydrateForVault,
            isReady: false,
            tabs: [],
            activeTabId: null,
        });

        renderComponent(<App />);
        await flushPromises();

        expect(initialize).toHaveBeenCalled();
        expect(restoreWorkspace).not.toHaveBeenCalled();
        expect(reconcileRestoredWorkspaceTabs).not.toHaveBeenCalled();
        expect(hydrateForVault).toHaveBeenCalledWith({
            version: 2,
            view: {
                mode: "conversation",
                sessionId: "persisted:history-1",
            },
            historyFilter: "all",
            tabs: persistedWorkspace.tabs,
            activeTabId: "chat-tab-1",
        });
        expect(useChatTabsStore.getState().isReady).toBe(true);
    });

    it("drops stale pending tabs and degrades an unresumable persisted conversation to a fresh chat on startup", async () => {
        localStorage.setItem(
            getChatTabsStorageKey("/vaults/a"),
            JSON.stringify({
                version: 2,
                tabs: [
                    {
                        id: "stale-pending",
                        sessionId: "pending:3ca63a9d-bd1a-4d18-aa31-2cd79eb62336",
                        runtimeId: "codex-acp",
                    },
                ],
                view: {
                    mode: "conversation",
                    sessionId: "ses_eb257f0abffenQ1j4IpH6SHc6y",
                },
                activeTabId: "stale-pending",
            }),
        );

        const newSession = vi.fn(async () => "fresh-session-1");
        useChatStore.setState({
            initialize: vi.fn(async () => {
                useChatStore.setState({
                    runtimes: [
                        {
                            runtime: {
                                id: "opencode-acp",
                                name: "OpenCode ACP",
                                capabilities: ["create_session"],
                            },
                            models: [{ id: "model-1", name: "Model 1" }],
                            modes: [
                                {
                                    id: "default",
                                    name: "Default",
                                    disabled: false,
                                },
                            ],
                            configOptions: [],
                        },
                    ] as never,
                    setupStatusByRuntimeId: {
                        "opencode-acp": {
                            runtimeId: "opencode-acp",
                            authReady: true,
                            onboardingRequired: false,
                            authMethods: [],
                            statusMessage: null,
                            cliInstalled: true,
                            cliPath: "/usr/local/bin/opencode",
                        },
                    } as never,
                });
                return { sessionInventoryLoaded: true };
            }),
            sessionsById: {},
            activeSessionId: null,
            reconcileRestoredWorkspaceTabs: vi.fn(async () => {}),
            getDefaultNewChatRuntimeId: vi.fn(() => "opencode-acp"),
            newSession,
        });
        useChatTabsStore.setState({
            restoreWorkspace: vi.fn(() => {
                useChatTabsStore.setState({
                    tabs: [],
                    activeTabId: null,
                    view: { mode: "empty" },
                });
            }),
            hydrateForVault: vi.fn(),
            isReady: false,
            tabs: [],
            activeTabId: null,
            view: { mode: "empty" },
        });

        renderComponent(<App />);
        await waitFor(() => {
            expect(newSession).toHaveBeenCalledWith(
                "opencode-acp",
                expect.stringMatching(/^pending:/),
            );
        });
        expect(useChatTabsStore.getState().view.mode).toBe("conversation");
        expect(useChatTabsStore.getState().tabs).toHaveLength(1);
        expect(useChatTabsStore.getState().tabs[0]?.id).not.toBe("stale-pending");
    });

    it("registers and unregisters the current main window route", async () => {
        const view = renderComponent(<App />);
        await flushPromises();

        expect(invoke).toHaveBeenCalledWith("register_window_vault_route", {
            label: "main",
            windowMode: "main",
            vaultPath: "/vaults/a",
        });

        view.unmount();
        await flushPromises();

        expect(invoke).toHaveBeenCalledWith("unregister_window_vault_route", {
            label: "main",
        });
    });

    it("re-attaches an external tab into the focused pane when split view is active", async () => {
        useEditorStore.getState().hydrateWorkspace(
            [
                {
                    id: "primary",
                    tabs: [
                        {
                            id: "tab-a",
                            kind: "note",
                            noteId: "notes/a",
                            title: "Alpha",
                            content: "Alpha",
                        },
                    ],
                    activeTabId: "tab-a",
                },
                {
                    id: "secondary",
                    tabs: [
                        {
                            id: "tab-b",
                            kind: "note",
                            noteId: "notes/b",
                            title: "Beta",
                            content: "Beta",
                        },
                    ],
                    activeTabId: "tab-b",
                },
            ],
            "secondary",
        );

        renderComponent(<App />);
        await flushPromises();

        const handler = windowEventHandlers.get(
            "neverwrite:attach-external-tab",
        );
        expect(handler).toBeDefined();

        await act(async () => {
            handler?.({
                payload: {
                    tab: {
                        id: "tab-c",
                        kind: "note",
                        noteId: "notes/c",
                        title: "Gamma",
                        content: "Gamma",
                    },
                },
            });
            await Promise.resolve();
        });

        const state = useEditorStore.getState();
        expect(state.focusedPaneId).toBe("secondary");
        expect(state.panes[0]?.tabs.map((tab) => tab.id)).toEqual(["tab-a"]);
        expect(state.panes[1]?.tabs.map((tab) => tab.id)).toEqual([
            "tab-b",
            "tab-c",
        ]);
        expect(state.panes[1]?.activeTabId).toBe("tab-c");
    });

    it("restores a persisted multipane workspace and reapplies pane sizes", async () => {
        localStorage.setItem(
            getEditorSessionKey("/vaults/a"),
            JSON.stringify({
                panes: [
                    {
                        id: "primary",
                        tabs: [
                            {
                                id: "tab-a",
                                kind: "note",
                                noteId: "notes/a",
                                title: "A",
                                content: "Alpha",
                                history: [],
                                historyIndex: 0,
                            },
                        ],
                        activeTabId: "tab-a",
                    },
                    {
                        id: "secondary",
                        tabs: [
                            {
                                id: "tab-b",
                                kind: "note",
                                noteId: "notes/b",
                                title: "B",
                                content: "Beta",
                                history: [],
                                historyIndex: 0,
                            },
                        ],
                        activeTabId: "tab-b",
                    },
                ],
                focusedPaneId: "secondary",
                paneSizes: [0.4, 0.6],
                noteIds: [],
                activeNoteId: null,
            }),
        );

        renderComponent(<App />);
        await flushPromises();

        expect(useEditorStore.getState().panes).toHaveLength(2);
        expect(useEditorStore.getState().focusedPaneId).toBe("secondary");
        expect(screen.getByTestId("editor-chrome-bar")).toBeInTheDocument();
        expect(screen.getByTestId("multi-pane-workspace")).toBeInTheDocument();
        expect(useLayoutStore.getState().editorPaneSizes).toEqual([0.4, 0.6]);
    });

    it("dispatches native menu actions into the command store", async () => {
        renderComponent(<App />);
        await flushPromises();

        await act(async () => {
            eventHandlers.get(MENU_ACTION_EVENT)?.({
                payload: "nav:command-palette",
            });
            await Promise.resolve();
        });

        expect(useCommandStore.getState().activeModal).toBe("command-palette");
    });

    it("closes an active agent tab from the global close-tab command", async () => {
        renderComponent(<App />);
        await flushPromises();
        await waitFor(() => {
            expect(
                useCommandStore.getState().commands.has("editor:close-tab"),
            ).toBe(true);
        });
        setEditorTabs(
            [
                {
                    id: "tab-chat",
                    kind: "ai-chat",
                    sessionId: "session-busy",
                    title: "Busy chat",
                },
                {
                    id: "tab-note",
                    kind: "note",
                    noteId: "notes/a",
                    title: "A",
                    content: "Alpha",
                },
            ],
            "tab-chat",
        );
        useChatStore.setState({
            sessionsById: {
                "session-busy": {
                    sessionId: "session-busy",
                    historySessionId: "session-busy",
                    status: "streaming",
                    runtimeId: "codex-acp",
                    modelId: "test-model",
                    modeId: "default",
                    models: [],
                    modes: [],
                    configOptions: [],
                    messages: [],
                    attachments: [],
                },
            },
            activeSessionId: "session-busy",
        });
        expect(
            useCommandStore
                .getState()
                .commands.get("editor:close-tab")
                ?.when?.(),
        ).toBe(true);

        act(() => {
            useCommandStore.getState().execute("editor:close-tab");
        });
        await flushPromises();

        expect(useEditorStore.getState().tabs.map((tab) => tab.id)).toEqual([
            "tab-note",
        ]);
    });

    it("creates a markdown note from the native New Note command", async () => {
        const createNote = vi.fn(async () => ({
            id: "Untitled",
            path: "/vaults/a/Untitled.md",
            title: "Untitled",
            modified_at: 1,
            created_at: 1,
        }));
        useVaultStore.setState({ createNote, notes: [], entries: [] });

        renderComponent(<App />);
        await flushPromises();

        await act(async () => {
            eventHandlers.get(MENU_ACTION_EVENT)?.({
                payload: "vault:new-note",
            });
            await Promise.resolve();
        });

        await waitFor(() => {
            expect(createNote).toHaveBeenCalledWith("Untitled.md");
        });
        await waitFor(() => {
            expect(
                useEditorStore
                    .getState()
                    .panes.some((pane) =>
                        pane.tabs.some(
                            (tab) =>
                                tab.kind === "note" &&
                                tab.noteId === "Untitled",
                        ),
                    ),
            ).toBe(true);
        });
    });

    it("opens a new vault window when the dock menu requests it", async () => {
        renderComponent(<App />);
        await flushPromises();
        vi.mocked(openVaultWindow).mockClear();
        vi.mocked(useVaultStore.getState().openVault).mockClear();

        await act(async () => {
            eventHandlers.get(DOCK_OPEN_VAULT_EVENT)?.({
                payload: "/vaults/dock",
            });
            await Promise.resolve();
        });

        expect(openVaultWindow).toHaveBeenCalledWith("/vaults/dock");
        expect(useVaultStore.getState().openVault).not.toHaveBeenCalled();
    });

    it("shows a saved notice for clip-saved payloads without opening the note", async () => {
        const openVault = vi.fn(async () => {});
        const openNote = vi.fn();

        useVaultStore.setState({ openVault });
        useEditorStore.setState({ openNote });

        renderComponent(<App />);
        await flushPromises();
        openVault.mockClear();

        const payload = {
            requestId: "req-1",
            vaultPath: "/vaults/a",
            targetWindowLabel: "main",
            noteId: "notes/test",
            title: "Test clip",
            relativePath: "Clips/Test clip.md",
            content: "# Test clip",
        };

        await act(async () => {
            eventHandlers.get(WEB_CLIPPER_CLIP_SAVED_EVENT)?.({ payload });
            await Promise.resolve();
        });

        expect(openVault).not.toHaveBeenCalled();
        expect(openNote).not.toHaveBeenCalled();
        expect(screen.getByText("Web clip saved")).toBeInTheDocument();
        expect(screen.getByText(payload.title)).toBeInTheDocument();
        expect(screen.getByText(payload.relativePath)).toBeInTheDocument();
    });

    it("ignores clip-saved payloads targeted to another window or vault", async () => {
        const openNote = vi.fn();

        useEditorStore.setState({ openNote });

        renderComponent(<App />);
        await flushPromises();

        await act(async () => {
            eventHandlers.get(WEB_CLIPPER_CLIP_SAVED_EVENT)?.({
                payload: {
                    requestId: "req-ignore-window",
                    vaultPath: "/vaults/a",
                    targetWindowLabel: "vault-b",
                    noteId: "notes/other-window",
                    title: "Other window",
                    relativePath: "Clips/Other window.md",
                    content: "# Other window",
                },
            });
            await Promise.resolve();
        });

        await act(async () => {
            eventHandlers.get(WEB_CLIPPER_CLIP_SAVED_EVENT)?.({
                payload: {
                    requestId: "req-ignore-vault",
                    vaultPath: "/vaults/b",
                    targetWindowLabel: "main",
                    noteId: "notes/other-vault",
                    title: "Other vault",
                    relativePath: "Clips/Other vault.md",
                    content: "# Other vault",
                },
            });
            await Promise.resolve();
        });

        expect(openNote).not.toHaveBeenCalled();
        expect(screen.queryByText("Other window")).not.toBeInTheDocument();
        expect(screen.queryByText("Other vault")).not.toBeInTheDocument();
    });

    it("does not read text files from disk when no matching text tab is open", async () => {
        vi.useFakeTimers();

        renderComponent(<App />);
        await flushPromises();
        vi.mocked(invoke).mockClear();

        await act(async () => {
            eventHandlers.get("vault://note-changed")?.({
                payload: {
                    vault_path: "/vaults/a",
                    kind: "upsert",
                    entry: {
                        id: "src/ghost.ts",
                        kind: "file",
                        relative_path: "src/ghost.ts",
                        mime_type: "text/plain",
                    },
                    relative_path: "src/ghost.ts",
                    origin: "external",
                    op_id: null,
                    revision: 1,
                    content_hash: null,
                },
            });
            vi.advanceTimersByTime(250);
            await Promise.resolve();
        });

        const readCalls = vi
            .mocked(invoke)
            .mock.calls.filter(([command]) => command === "read_vault_file");
        expect(readCalls).toHaveLength(0);
        vi.useRealTimers();
    });

    it("refreshes the full vault structure for external note-looking delete events", async () => {
        const applyVaultNoteChange = vi.fn();
        const refreshEntries = vi.fn(async () => {});
        const refreshStructure = vi.fn(async () => {});
        useVaultStore.setState({
            applyVaultNoteChange,
            refreshEntries,
            refreshStructure,
        });

        renderComponent(<App />);
        await flushPromises();

        await act(async () => {
            eventHandlers.get("vault://note-changed")?.({
                payload: {
                    vault_path: "/vaults/a",
                    kind: "delete",
                    note: null,
                    note_id: "Archive",
                    entry: null,
                    relative_path: "Archive.md",
                    origin: "external",
                    op_id: null,
                    revision: 1,
                    content_hash: null,
                    graph_revision: 1,
                },
            });
            await Promise.resolve();
        });

        expect(applyVaultNoteChange).not.toHaveBeenCalled();
        expect(refreshEntries).not.toHaveBeenCalled();
        expect(refreshStructure).toHaveBeenCalledTimes(1);
    });

    it("does not open a vault window for routed clip saves", async () => {
        renderComponent(<App />);
        await flushPromises();
        expect(eventHandlers.has(WEB_CLIPPER_ROUTE_CLIP_EVENT)).toBe(true);

        const payload = {
            requestId: "req-2",
            vaultPath: "/vaults/a",
            targetWindowLabel: null,
            noteId: "notes/clip",
            title: "Clip A",
            relativePath: "Clips/Clip A.md",
            content: "# Clip A",
        };

        await act(async () => {
            eventHandlers.get(WEB_CLIPPER_ROUTE_CLIP_EVENT)?.({ payload });
            await Promise.resolve();
            await Promise.resolve();
        });
        await flushPromises();

        expect(openVaultWindow).not.toHaveBeenCalled();
        expect(getCurrentWindow().emitTo).not.toHaveBeenCalledWith(
            expect.any(String),
            WEB_CLIPPER_CLIP_SAVED_EVENT,
            expect.anything(),
        );
        expect(screen.getByText("Clip A")).toBeInTheDocument();
    });
});
