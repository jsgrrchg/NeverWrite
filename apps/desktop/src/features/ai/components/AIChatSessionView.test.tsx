import { useArchivedChatsStore } from "../store/archivedChatsStore";
import { AIChatPane } from "./AIChatPane";
import { getDesktopPlatform } from "../../../app/utils/platform";
import { selectChatForTest } from "../../../test/test-utils";
import { useChatTabsStore } from "../store/chatTabsStore";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { invoke } from "@neverwrite/runtime";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useEditorStore } from "../../../app/store/editorStore";
import { useSettingsStore } from "../../../app/store/settingsStore";
import { useVaultStore } from "../../../app/store/vaultStore";
import { renderComponent } from "../../../test/test-utils";
import { resetChatStore, useChatStore } from "../store/chatStore";
import type {
    AIChatSession,
    DraftAttachmentId,
} from "../types";
import {
    MAX_IMAGE_ATTACHMENTS_PER_MESSAGE,
    MAX_IMAGE_ATTACHMENT_BYTES,
} from "../imageAttachments";
import { AIChatSessionView as SessionView } from "./AIChatSessionView";
import { AI_CHAT_CONTENT_MAX_WIDTH_PX } from "./chatContentLayout";

const composerMockState = vi.hoisted(() => ({
    onPasteImage: undefined as ((file: File) => void) | undefined,
    onSubmit: undefined as (() => void) | undefined,
}));
const agentControlsMockState = vi.hoisted(() => ({
    props: null as null | {
        runtimeId?: string;
        providers?: Array<{
            runtimeId: string;
            disabledReason: string | null;
        }>;
        onProviderModelChange?: (runtimeId: string, modelId: string) => void;
    },
}));
const messageListMockState = vi.hoisted(() => ({
    props: [] as Array<{
        bottomInset?: number;
        sessionId?: string | null;
    }>,
}));

const invokeMock = vi.mocked(invoke);

vi.mock("./AIChatMessageList", () => ({
    AIChatMessageList: (props: {
        bottomInset?: number;
        sessionId?: string | null;
        findOpen?: boolean;
    }) => {
        messageListMockState.props.push(props);
        return <div data-testid="chat-message-list" data-find-open={String(Boolean(props.findOpen))} />;
    },
}));

vi.mock("./AIChatComposer", () => ({
    AIChatComposer: ({
        disabled,
        parts,
        canStopWhileDisabled,
        expanded,
        contextBar,
        footer,
        onToggleExpanded,
        onPasteImage,
        onSubmit,
        placeholderText,
    }: {
        disabled?: boolean;
        parts: unknown[];
        canStopWhileDisabled?: boolean;
        expanded?: boolean;
        contextBar?: ReactNode;
        footer?: ReactNode;
        onToggleExpanded?: () => void;
        onPasteImage?: (file: File) => void;
        onSubmit?: () => void;
        placeholderText?: string;
    }) => {
        composerMockState.onSubmit = onSubmit;
        return <div>
            <button
                type="button"
                data-testid="chat-composer"
                data-disabled={String(Boolean(disabled))}
                data-parts={parts.length}
                data-can-stop={String(canStopWhileDisabled)}
                data-expanded={String(Boolean(expanded))}
                onClick={onToggleExpanded}
            >
                {placeholderText}
            </button>
            {contextBar}
            <div data-testid="chat-composer-footer">{footer}</div>
            <button
                type="button"
                data-testid="paste-image"
                onClick={() => {
                    composerMockState.onPasteImage = onPasteImage;
                }}
            />
        </div>;
    },
}));

vi.mock("./AIChatContextBar", () => ({
    AIChatContextBar: () => <div data-testid="chat-context-bar" />,
}));

vi.mock("./AIChatAgentControls", () => ({
    AIChatAgentControls: (
        props: NonNullable<typeof agentControlsMockState.props>,
    ) => {
        agentControlsMockState.props = props;
        return <div data-testid="chat-agent-controls" />;
    },
}));

vi.mock("./EditedFilesBufferPanel", () => ({
    EditedFilesBufferPanel: () => <div data-testid="edited-files-panel" />,
}));

vi.mock("./QueuedMessagesPanel", () => ({
    QueuedMessagesPanel: () => <div data-testid="queued-messages-panel" />,
}));

vi.mock("./AIChatRuntimeBanner", () => ({
    AIChatRuntimeBanner: () => <div data-testid="chat-runtime-banner" />,
}));

function createSession(sessionId: string, title: string): AIChatSession {
    return {
        sessionId,
        historySessionId: sessionId,
        status: "idle",
        runtimeId: "codex-acp",
        modelId: "test-model",
        modeId: "default",
        models: [],
        modes: [],
        configOptions: [],
        messages: [
            {
                id: `${sessionId}-message`,
                role: "user",
                kind: "text",
                content: title,
                timestamp: 10,
            },
        ],
        attachments: [],
        activeWorkCycleId: null,
        visibleWorkCycleId: null,
        runtimeState: "live",
    };
}

function AIChatSessionView(props: { paneId?: string; tabId?: string; sessionId?: string; focused?: boolean; headerActions?: ReactNode }) {
    const view = useChatTabsStore(state => state.view);
    const sessionId = props.sessionId ?? (view.mode === "conversation" ? view.sessionId : "");
    return <SessionView sessionId={sessionId} focused={props.focused} headerActions={props.headerActions} />;
}

function setupWorkspaceSession(sessionId = "session-a") {
    useChatStore.setState((state) => ({
        ...state,
        sessionsById: {
            [sessionId]: createSession(sessionId, "Workspace chat"),
        },
        activeSessionId: sessionId,
    }));
    selectChatForTest(sessionId, {
        title: "Workspace chat",
        paneId: "primary",
    });
}

function expectColumnAncestor(testId: string) {
    const element = screen.getByTestId(testId);
    const column = element.closest('[data-testid="chat-content-column"]');

    expect(column).not.toBeNull();
    expect(column).toHaveStyle({
        width: "100%",
        maxWidth: `${AI_CHAT_CONTENT_MAX_WIDTH_PX}px`,
        marginInline: "auto",
    });

    return column as HTMLElement;
}

describe("AIChatSessionView", () => {
    beforeEach(() => {
        resetChatStore();
        useArchivedChatsStore.setState({ vaultPath: "/vault", entries: {} });
        useSettingsStore.getState().reset();
        composerMockState.onPasteImage = undefined;
        composerMockState.onSubmit = undefined;
        agentControlsMockState.props = null;
        messageListMockState.props = [];
        useVaultStore.setState({
            vaultPath: "/vault",
            notes: [],
            entries: [],
        });
        useEditorStore.setState({
            tabs: [],
            activeTabId: null,
        });
    });

    it("renders an explicit conversation with no editor chat tabs", () => {
        useChatStore.setState({ sessionsById: { explicit: createSession("explicit", "Explicit conversation") } });
        useEditorStore.getState().hydrateTabs([], null);
        renderComponent(<AIChatSessionView sessionId="explicit" focused headerActions={<button type="button">New chat</button>} />);
        const header = screen.getByTestId("chat-session-header");
        expect(header).toHaveTextContent("Explicit conversation");
        expect(header).toContainElement(screen.getByRole("button", { name: "New chat" }));
        expect(useEditorStore.getState().panes.every(pane => pane.tabs.length === 0)).toBe(true);
    });

    it("shows a read-only Codex child with scoped cancellation and a link to its parent", () => {
        const parent = createSession("parent", "Parent task");
        const child = {
            ...createSession("worker", "Tests"),
            parentSessionId: parent.sessionId,
            subagentState: "running",
            canCancelSubagent: true,
        };
        useChatStore.setState({
            sessionsById: { parent, worker: child },
            sessionOrder: ["parent", "worker"],
            composerPartsBySessionId: { worker: [{ id: "draft", type: "text", text: "Old draft" }] },
        });
        renderComponent(<AIChatSessionView sessionId="worker" focused />);
        const composer = screen.getByTestId("chat-composer");
        expect(composer).toHaveTextContent("Read only");
        expect(composer).toHaveAttribute("data-disabled", "true");
        expect(composer).toHaveAttribute("data-parts", "0");
        expect(composer).toHaveAttribute("data-can-stop", "true");
        expect(screen.getByTestId("chat-agent-controls")).toBeInTheDocument();
        act(() => useChatStore.setState({
            sessionsById: { parent, worker: { ...child, canCancelSubagent: false } },
        }));
        expect(composer).toHaveAttribute("data-can-stop", "false");
        act(() => useChatStore.setState({
            sessionsById: { parent, worker: { ...child, subagentState: "idle", subagentBackgroundCount: 1 } },
        }));
        expect(composer).toHaveAttribute("data-can-stop", "false");
        expect(composer).toHaveTextContent("Read only");
        expect(screen.queryByText(/Idle ·/)).toBeNull();
        fireEvent.click(screen.getByRole("button", { name: "Open parent chat Parent task" }));
        expect(useChatTabsStore.getState().view).toMatchObject({ mode: "conversation", sessionId: parent.sessionId });
    });

    it("only makes the chat header draggable on macOS without swallowing title renames", () => {
        useChatStore.setState({
            sessionsById: {
                explicit: createSession("explicit", "Draggable conversation"),
            },
        });

        renderComponent(<AIChatSessionView sessionId="explicit" focused />);

        expect(
            screen
                .getByTestId("chat-session-header")
                .classList.contains("drag"),
        ).toBe(getDesktopPlatform() === "macos");
        expect(screen.getByText("Draggable conversation")).toHaveClass(
            "no-drag",
        );
    });

    it("keeps the composer available in an archived conversation without restoring on open", () => {
        setupWorkspaceSession();
        useArchivedChatsStore.getState().archive("session-a");
        renderComponent(<AIChatPane />);
        const composer = screen.getByTestId("chat-composer");
        expect(composer).toHaveAttribute("data-disabled", "false");
        expect(screen.getAllByText("Workspace chat")).toHaveLength(1);
        expect(screen.queryByText("Unarchive and continue")).toBeNull();
        composer.focus();
        expect(useArchivedChatsStore.getState().isArchived("session-a")).toBe(true);
    });

    it("locks provider changes after the conversation starts", () => {
        setupWorkspaceSession();
        useChatStore.setState((state) => ({
            runtimes: [
                ...state.runtimes,
                {
                    runtime: {
                        id: "provider-b",
                        name: "Provider B ACP",
                        description: "Second provider",
                        capabilities: ["create_session"],
                    },
                    models: [
                        {
                            id: "model-b",
                            runtimeId: "provider-b",
                            name: "Model B",
                            description: "Provider B model",
                        },
                    ],
                    modes: [],
                    configOptions: [],
                },
            ],
            setupStatusByRuntimeId: {
                ...state.setupStatusByRuntimeId,
                "provider-b": {
                    runtimeId: "provider-b",
                    binaryReady: true,
                    binarySource: "bundled",
                    authReady: true,
                    authMethods: [],
                    onboardingRequired: false,
                },
            },
        }));
        renderComponent(<AIChatSessionView paneId="primary" />);
        expect(
            agentControlsMockState.props?.providers?.map(
                (provider) => provider.runtimeId,
            ),
        ).toContain("provider-b");
        expect(
            agentControlsMockState.props?.providers?.find(
                (provider) => provider.runtimeId === "provider-b",
            )?.disabledReason,
        ).toBe("Start a new chat to use another provider.");

        act(() => {
            agentControlsMockState.props?.onProviderModelChange?.(
                "provider-b",
                "model-b",
            );
        });

        expect(
            useChatStore.getState().conversationsById["session-a"]
                ?.preferredSelection,
        ).toMatchObject({
            runtimeId: "codex-acp",
            modelId: "test-model",
        });
    });

    it("treats the staged provider as active while the first turn is pending", () => {
        const sessionId = "session-a";
        useChatStore.setState((state) => ({
            ...state,
            sessionsById: {
                [sessionId]: {
                    ...createSession(sessionId, "Workspace chat"),
                    messages: [],
                    persistedMessageCount: 0,
                },
            },
            activeSessionId: sessionId,
            runtimes: [
                ...state.runtimes,
                {
                    runtime: {
                        id: "provider-b",
                        name: "Provider B ACP",
                        description: "Second provider",
                        capabilities: ["create_session"],
                    },
                    models: [
                        {
                            id: "model-b",
                            runtimeId: "provider-b",
                            name: "Model B",
                            description: "Provider B model",
                        },
                    ],
                    modes: [],
                    configOptions: [],
                },
            ],
            setupStatusByRuntimeId: {
                ...state.setupStatusByRuntimeId,
                "provider-b": {
                    runtimeId: "provider-b",
                    binaryReady: true,
                    binarySource: "bundled",
                    authReady: true,
                    authMethods: [],
                    onboardingRequired: false,
                },
            },
        }));
        useChatStore.setState((state) => ({
            conversationsById: {
                ...state.conversationsById,
                [sessionId]: {
                    ...state.conversationsById[sessionId]!,
                    status: "streaming",
                    preferredSelection: {
                        ...state.conversationsById[sessionId]!.preferredSelection,
                        runtimeId: "provider-b",
                        modelId: "model-b",
                    },
                },
            },
            preparedTurnCatalogByConversationId: {
                ...state.preparedTurnCatalogByConversationId,
                [sessionId]: {
                    runtimeId: "provider-b",
                    modelId: "model-b",
                    models: [],
                    modes: [],
                    configOptions: [],
                    effortsByModel: {},
                },
            },
        }));
        selectChatForTest(sessionId, {
            title: "Workspace chat",
            paneId: "primary",
        });

        renderComponent(<AIChatSessionView paneId="primary" />);

        expect(agentControlsMockState.props?.runtimeId).toBe("provider-b");
        expect(
            agentControlsMockState.props?.providers?.find(
                (provider) => provider.runtimeId === "provider-b",
            )?.disabledReason,
        ).toBeNull();
    });

    it("renames the workspace chat from the local header title on double click", async () => {
        setupWorkspaceSession();

        renderComponent(<AIChatSessionView paneId="primary" />);

        fireEvent.doubleClick(screen.getByText("Workspace chat"));

        const input = screen.getByDisplayValue("Workspace chat");
        fireEvent.change(input, {
            target: { value: "Renamed workspace chat" },
        });
        fireEvent.keyDown(input, { key: "Enter" });

        await waitFor(() => {
            expect(
                useChatStore.getState().sessionsById["session-a"]?.customTitle,
            ).toBe("Renamed workspace chat");
        });

        expect(screen.getByText("Renamed workspace chat")).toBeInTheDocument();
    });

    it("blocks the composer for saved Gemini ACP chats", () => {
        const sessionId = "persisted:gemini-history";
        useChatStore.setState((state) => ({
            ...state,
            sessionsById: {
                [sessionId]: {
                    ...createSession(sessionId, "Gemini history"),
                    runtimeId: "gemini-acp",
                    runtimeState: "persisted_only",
                    isPersistedSession: true,
                },
            },
            activeSessionId: sessionId,
        }));
        selectChatForTest(sessionId, {
            title: "Gemini history",
            paneId: "primary",
        });

        renderComponent(<AIChatSessionView paneId="primary" />);

        expect(screen.getByTestId("chat-composer")).toHaveAttribute(
            "data-disabled",
            "true",
        );
        expect(
            screen.getByText("Gemini ACP is no longer supported by Google."),
        ).toBeInTheDocument();
    });

    it("removes expired screenshots from the composer", async () => {
        setupWorkspaceSession();
        useChatStore.setState((state) => ({
            ...state,
            sessionsById: {
                "session-a": createSession("session-a", "Workspace chat"),
            },
            activeSessionId: "session-a",
            screenshotRetentionSeconds: 60,
            composerPartsBySessionId: {
                "session-a": [
                    { id: "text-1", type: "text", text: "Review " },
                    {
                        id: "shot-1",
                        type: "screenshot",
                        draftAttachmentId:
                            "da_0123456789abcdef0123456789abcdef" as DraftAttachmentId,
                        fileName: "old.png",
                        mimeType: "image/png",
                        label: "Screenshot 10:42 hrs",
                        createdAt: Date.now() - 61_000,
                    },
                    { id: "text-2", type: "text", text: " please" },
                ],
            },
        }));

        renderComponent(<AIChatSessionView paneId="primary" />);

        await waitFor(() => {
            expect(
                useChatStore.getState().composerPartsBySessionId["session-a"],
            ).toEqual([{ id: "text-1", type: "text", text: "Review  please" }]);
        });
        expect(invokeMock).toHaveBeenCalledWith(
            "ai_delete_draft_attachment",
            expect.objectContaining({
                vaultPath: "/vault",
                draftAttachmentId:
                    "da_0123456789abcdef0123456789abcdef",
            }),
        );
    });

    it("keeps sent timeline image attachments when composer screenshots expire", async () => {
        setupWorkspaceSession();
        const sentAttachments = [
            {
                id: "sent-image",
                type: "file" as const,
                noteId: null,
                label: "old.png",
                path: null,
                filePath: "/vault/assets/chat/old.png",
                mimeType: "image/png",
            },
        ];

        useChatStore.setState((state) => ({
            ...state,
            sessionsById: {
                "session-a": {
                    ...createSession("session-a", "Workspace chat"),
                    messages: [
                        {
                            id: "sent-message",
                            role: "user",
                            kind: "text",
                            content: "See attached image",
                            timestamp: 10,
                            attachments: sentAttachments,
                        },
                    ],
                },
            },
            activeSessionId: "session-a",
            screenshotRetentionSeconds: 60,
            composerPartsBySessionId: {
                "session-a": [
                    {
                        id: "draft-shot",
                        type: "screenshot",
                        filePath: "/vault/assets/chat/draft-old.png",
                        mimeType: "image/png",
                        label: "Screenshot 10:42 hrs",
                        createdAt: Date.now() - 61_000,
                    },
                ],
            },
        }));

        renderComponent(<AIChatSessionView paneId="primary" />);

        await waitFor(() => {
            expect(
                useChatStore.getState().composerPartsBySessionId["session-a"],
            ).toHaveLength(1);
            expect(
                useChatStore.getState().composerPartsBySessionId["session-a"]?.some(
                    (part) => part.type === "screenshot",
                ),
            ).toBe(false);
        });
        expect(
            useChatStore.getState().sessionsById["session-a"]?.messages[0]
                ?.attachments,
        ).toEqual(sentAttachments);
    });

    it("aligns lower chat panels to the shared content column", () => {
        setupWorkspaceSession();

        renderComponent(<AIChatSessionView paneId="primary" />);

        expectColumnAncestor("edited-files-panel");
        expectColumnAncestor("queued-messages-panel");
        expect(
            screen
                .getByTestId("chat-composer")
                .closest('[data-testid="chat-content-column"]'),
        ).toBeNull();
    });

    it("overlays one shared bottom dock above the transcript", () => {
        setupWorkspaceSession();

        renderComponent(<AIChatSessionView paneId="primary" />);

        const dock = screen.getByTestId("chat-bottom-dock");
        expect(dock).toHaveClass(
            "nw-chat-bottom-dock",
            "absolute",
            "bottom-0",
        );
        expect(dock).toContainElement(
            screen.getByTestId("queued-messages-panel"),
        );
        expect(dock).toContainElement(
            screen.getByTestId("edited-files-panel"),
        );
        expect(dock).toContainElement(screen.getByTestId("chat-composer"));
        expect(dock).not.toContainElement(
            screen.getByTestId("chat-message-list"),
        );
        const glassSurface = screen.getByTestId("chat-glass-surface");
        expect(glassSurface).toHaveClass(
            "nw-chat-translucent-surface",
            "nw-chat-floating-surface",
        );
        expect(glassSurface).toHaveStyle({
            width: "100%",
            maxWidth: "600px",
            marginInline: "auto",
        });

        const auxiliaryRegion = screen.getByTestId(
            "chat-bottom-dock-auxiliary-region",
        );
        expect(auxiliaryRegion).toHaveClass(
            "min-h-0",
            "overflow-y-auto",
        );
        expect(auxiliaryRegion).toHaveStyle({ flexShrink: "999" });
        const composerRegion = screen.getByTestId(
            "chat-bottom-dock-composer-region",
        );
        expect(composerRegion).toHaveClass(
            "flex",
            "min-h-16",
            "shrink",
            "flex-col",
        );
        expect(composerRegion).not.toHaveClass("pt-2");
    });

    it("does not reserve an empty context strip above the composer", () => {
        setupWorkspaceSession();

        renderComponent(<AIChatSessionView paneId="primary" />);

        expect(screen.queryByTestId("chat-context-bar")).toBeNull();
    });

    it("renders the context strip when the session has attachments", () => {
        setupWorkspaceSession();
        useChatStore.setState((state) => ({
            ...state,
            sessionsById: {
                ...state.sessionsById,
                "session-a": {
                    ...state.sessionsById["session-a"]!,
                    attachments: [
                        {
                            id: "attachment-1",
                            type: "note",
                            noteId: "notes/context.md",
                            label: "Context",
                            path: "/vault/notes/context.md",
                            status: "ready",
                        },
                    ],
                },
            },
        }));

        renderComponent(<AIChatSessionView paneId="primary" />);

        expect(screen.getByTestId("chat-context-bar")).toBeInTheDocument();
    });

    it("passes the measured bottom dock height to the transcript", async () => {
        const rectSpy = vi
            .spyOn(HTMLElement.prototype, "getBoundingClientRect")
            .mockImplementation(function (this: HTMLElement) {
                const height =
                    this.dataset.testid === "chat-bottom-dock"
                        ? 184
                        : 0;
                return {
                    bottom: height,
                    height,
                    left: 0,
                    right: 600,
                    top: 0,
                    width: 600,
                    x: 0,
                    y: 0,
                    toJSON: () => ({}),
                };
            });
        setupWorkspaceSession();

        renderComponent(<AIChatSessionView paneId="primary" />);

        await waitFor(() => {
            expect(messageListMockState.props.at(-1)?.bottomInset).toBe(184);
        });
        rectSpy.mockRestore();
    });

    it("does not pass a previous session dock measurement into a new chat", async () => {
        let measuredHeight = 180;
        const rectSpy = vi
            .spyOn(HTMLElement.prototype, "getBoundingClientRect")
            .mockImplementation(function (this: HTMLElement) {
                const height =
                    this.dataset.testid === "chat-bottom-dock"
                        ? measuredHeight
                        : 0;
                return {
                    bottom: height,
                    height,
                    left: 0,
                    right: 600,
                    top: 0,
                    width: 600,
                    x: 0,
                    y: 0,
                    toJSON: () => ({}),
                };
            });
        setupWorkspaceSession("session-a");

        renderComponent(<AIChatSessionView paneId="primary" />);
        await waitFor(() => {
            expect(messageListMockState.props.at(-1)?.bottomInset).toBe(180);
        });

        act(() => {
            useChatStore.setState((state) => ({
                ...state,
                sessionsById: {
                    ...state.sessionsById,
                    "session-b": createSession("session-b", "Second chat"),
                },
            }));
        });
        const propsBeforeSwitch = messageListMockState.props.length;
        measuredHeight = 48;

        act(() => {
            selectChatForTest("session-b", {
                title: "Second chat",
                paneId: "primary",
            });
        });

        await waitFor(() => {
            expect(messageListMockState.props.at(-1)?.sessionId).toBe(
                "session-b",
            );
            expect(messageListMockState.props.at(-1)?.bottomInset).toBe(48);
        });
        const newSessionProps = messageListMockState.props
            .slice(propsBeforeSwitch)
            .filter((props) => props.sessionId === "session-b");
        expect(newSessionProps[0]?.bottomInset).toBe(0);
        rectSpy.mockRestore();
    });

    it("hides the Edited files panel when AI change review is disabled", () => {
        useSettingsStore.getState().setSetting("aiReviewEnabled", false);
        setupWorkspaceSession();

        renderComponent(<AIChatSessionView paneId="primary" />);

        expect(screen.queryByTestId("edited-files-panel")).toBeNull();
        expect(screen.getByTestId("chat-message-list")).toBeInTheDocument();
        expect(screen.getByTestId("chat-composer")).toBeInTheDocument();
    });

    it("keeps the composer flexible while it is expanded", () => {
        setupWorkspaceSession();

        renderComponent(<AIChatSessionView paneId="primary" />);

        fireEvent.click(screen.getByTestId("chat-composer"));

        expect(screen.getByTestId("chat-composer")).toHaveAttribute(
            "data-expanded",
            "true",
        );
        expect(screen.queryByTestId("chat-bottom-dock")).toBeNull();
        const expandedRegion = screen.getByTestId(
            "chat-expanded-composer-region",
        );
        expect(expandedRegion).toHaveClass(
            "absolute",
            "inset-2",
        );
        expect(expandedRegion).not.toHaveClass(
            "nw-chat-translucent-surface",
        );
        expect(screen.getByTestId("chat-glass-surface")).toHaveClass(
            "nw-chat-translucent-surface",
            "nw-chat-floating-surface",
            "flex-1",
        );
        expect(screen.getByTestId("chat-message-list")).toBeInTheDocument();
        expect(screen.getByTestId("chat-transcript-region")).toHaveAttribute(
            "aria-hidden",
            "true",
        );
        expect(screen.getByTestId("chat-transcript-region")).toHaveAttribute(
            "inert",
        );
        expect(
            screen.getByTestId("chat-bottom-dock-composer-region"),
        ).not.toHaveClass("pt-1.5");
    });

    it("closes and disables chat find while the composer is expanded", async () => {
        setupWorkspaceSession();

        renderComponent(<AIChatSessionView paneId="primary" />);

        const composer = screen.getByTestId("chat-composer");
        composer.focus();
        fireEvent.keyDown(composer, {
            key: "f",
            ...(getDesktopPlatform() === "macos" ? { metaKey: true } : { ctrlKey: true }),
        });
        const messages = screen.getByTestId("chat-message-list");
        expect(messages).toHaveAttribute("data-find-open", "true");
        expect(screen.queryByRole("button", { name: "Find in chat" })).toBeNull();

        fireEvent.click(screen.getByTestId("chat-composer"));

        await waitFor(() => {
            expect(messages).toHaveAttribute("data-find-open", "false");
        });
        expect(screen.getByTestId("chat-message-list")).toBeInTheDocument();
        expect(screen.getByTestId("chat-transcript-region")).toHaveAttribute(
            "inert",
        );

        fireEvent.keyDown(composer, {
            key: "f",
            ...(getDesktopPlatform() === "macos" ? { metaKey: true } : { ctrlKey: true }),
        });
        expect(messages).toHaveAttribute("data-find-open", "false");
    });

    it("removes the legacy user prompt menu from the local header", () => {
        setupWorkspaceSession();
        renderComponent(<AIChatSessionView paneId="primary" />);
        expect(
            screen.queryByRole("button", { name: "User prompts" }),
        ).toBeNull();
        expect(screen.queryByRole("menu", { name: "User prompts" })).toBeNull();
    });

    it("closes chat find before Escape can stop the focused agent", async () => {
        setupWorkspaceSession();

        renderComponent(<AIChatSessionView paneId="primary" />);

        const composer = screen.getByTestId("chat-composer");
        composer.focus();
        fireEvent.keyDown(composer, {
            key: "f",
            ...(getDesktopPlatform() === "macos" ? { metaKey: true } : { ctrlKey: true }),
        });
        const messages = screen.getByTestId("chat-message-list");
        expect(messages).toHaveAttribute("data-find-open", "true");
        expect(screen.queryByRole("button", { name: "Find in chat" })).toBeNull();

        const escapeEvent = new KeyboardEvent("keydown", {
            key: "Escape",
            bubbles: true,
            cancelable: true,
        });
        window.dispatchEvent(escapeEvent);

        await waitFor(() => {
            expect(messages).toHaveAttribute("data-find-open", "false");
        });
        expect(escapeEvent.defaultPrevented).toBe(true);
    });

    it("shows visible feedback when a pasted image is too large", async () => {
        setupWorkspaceSession();
        renderComponent(<AIChatSessionView paneId="primary" />);
        fireEvent.click(screen.getByTestId("paste-image"));

        const oversizedFile = {
            size: MAX_IMAGE_ATTACHMENT_BYTES + 1,
            type: "image/png",
            arrayBuffer: vi.fn(),
        } as unknown as File;

        await act(async () => {
            await (composerMockState.onPasteImage?.(oversizedFile) as unknown as
                | Promise<void>
                | void);
        });

        expect(screen.getByRole("status")).toHaveTextContent(
            "Codex supports images up to 10 MB",
        );
        expect(invokeMock).not.toHaveBeenCalledWith(
            "ai_create_draft_attachment",
            expect.anything(),
        );
    });

    it("shows visible feedback for unsupported pasted image types", async () => {
        setupWorkspaceSession();
        renderComponent(<AIChatSessionView paneId="primary" />);
        fireEvent.click(screen.getByTestId("paste-image"));

        const unsupportedFile = {
            size: 128,
            type: "image/tiff",
            arrayBuffer: vi.fn(),
        } as unknown as File;

        await act(async () => {
            await (composerMockState.onPasteImage?.(
                unsupportedFile,
            ) as unknown as Promise<void> | void);
        });

        expect(screen.getByRole("status")).toHaveTextContent(
            "Unsupported image type",
        );
    });

    it("shows visible feedback when the composer already has too many images", async () => {
        setupWorkspaceSession();
        useChatStore.setState((state) => ({
            ...state,
            composerPartsBySessionId: {
                "session-a": Array.from(
                    { length: MAX_IMAGE_ATTACHMENTS_PER_MESSAGE },
                    (_, index) => ({
                        id: `shot-${index}`,
                        type: "screenshot" as const,
                        filePath: `/vault/assets/chat/shot-${index}.png`,
                        mimeType: "image/png",
                        label: `Screenshot ${index}`,
                    }),
                ),
            },
        }));
        renderComponent(<AIChatSessionView paneId="primary" />);
        fireEvent.click(screen.getByTestId("paste-image"));

        const file = {
            size: 128,
            type: "image/png",
            arrayBuffer: vi.fn(),
        } as unknown as File;

        await act(async () => {
            await (composerMockState.onPasteImage?.(file) as unknown as
                | Promise<void>
                | void);
        });

        expect(screen.getByRole("status")).toHaveTextContent(
            "Codex supports up to 12 images per message",
        );
    });

    it("keeps draft write errors visible and retries the same image", async () => {
        setupWorkspaceSession();
        let attempts = 0;
        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_create_draft_attachment") {
                if (++attempts === 1) throw new Error("Permission denied");
                return { draft_attachment_id: "da_0123456789abcdef0123456789abcdef", file_name: "image.png", mime_type: "image/png" };
            }
            return undefined;
        });
        renderComponent(<AIChatSessionView paneId="primary" />);
        fireEvent.click(screen.getByTestId("paste-image"));
        const file = { size: 128, type: "image/png", arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(4)) } as unknown as File;
        await act(async () => { await composerMockState.onPasteImage?.(file); });
        expect(screen.getByRole("status")).toHaveTextContent("Permission denied");
        fireEvent.click(screen.getByRole("button", { name: "Retry attachment" }));
        await waitFor(() => expect(attempts).toBe(2));
        await waitFor(() => expect(screen.queryByText(/Permission denied/)).not.toBeInTheDocument());
        expect(useChatStore.getState().composerPartsBySessionId["session-a"].filter((part) => part.type === "screenshot")).toHaveLength(1);
    });

    it("stores pasted images as local drafts without physical paths", async () => {
        setupWorkspaceSession();
        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_create_draft_attachment") {
                return {
                    draft_attachment_id:
                        "da_0123456789abcdef0123456789abcdef",
                    file_name: "pasted-image.png",
                    mime_type: "image/png",
                };
            }
            return undefined;
        });
        renderComponent(<AIChatSessionView paneId="primary" />);
        fireEvent.click(screen.getByTestId("paste-image"));
        const file = {
            size: 128,
            type: "image/png",
            arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(4)),
        } as unknown as File;

        await act(async () => {
            await (composerMockState.onPasteImage?.(file) as unknown as
                | Promise<void>
                | void);
        });

        expect(
            useChatStore.getState().composerPartsBySessionId["session-a"],
        ).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    type: "screenshot",
                    draftAttachmentId:
                        "da_0123456789abcdef0123456789abcdef",
                    fileName: "pasted-image.png",
                    mimeType: "image/png",
                }),
            ]),
        );
        expect(
            useChatStore.getState().composerPartsBySessionId["session-a"],
        ).not.toEqual(
            expect.arrayContaining([
                expect.objectContaining({ filePath: expect.any(String) }),
            ]),
        );
    });

    it.each(["deleted session", "switched vault"])(
        "releases a pasted draft against its original vault after a %s race",
        async (race) => {
            setupWorkspaceSession();
            let resolveCreate!: (value: {
                draft_attachment_id: string;
                file_name: string;
                mime_type: string;
            }) => void;
            const createResult = new Promise<{
                draft_attachment_id: string;
                file_name: string;
                mime_type: string;
            }>((resolve) => {
                resolveCreate = resolve;
            });
            invokeMock.mockImplementation(async (command) => {
                if (command === "ai_create_draft_attachment") {
                    return createResult;
                }
                return undefined;
            });
            renderComponent(<AIChatSessionView paneId="primary" />);
            fireEvent.click(screen.getByTestId("paste-image"));
            const file = {
                size: 128,
                type: "image/png",
                arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(4)),
            } as unknown as File;

            const pasting = composerMockState.onPasteImage?.(file) as unknown as
                | Promise<void>
                | void;
            await waitFor(() => {
                expect(invokeMock).toHaveBeenCalledWith(
                    "ai_create_draft_attachment",
                    expect.objectContaining({ vaultPath: "/vault" }),
                );
            });
            if (race === "deleted session") {
                useChatStore.setState((state) => {
                    const sessionsById = { ...state.sessionsById };
                    delete sessionsById["session-a"];
                    return { sessionsById };
                });
            } else {
                useVaultStore.setState({ vaultPath: "/other-vault" });
            }
            resolveCreate({
                draft_attachment_id:
                    "da_0123456789abcdef0123456789abcdef",
                file_name: "pasted-image.png",
                mime_type: "image/png",
            });
            await act(async () => {
                await pasting;
            });

            expect(invokeMock).toHaveBeenCalledWith(
                "ai_delete_draft_attachment",
                expect.objectContaining({
                    vaultPath: "/vault",
                    draftAttachmentId:
                        "da_0123456789abcdef0123456789abcdef",
                }),
            );
            expect(
                useChatStore.getState().composerPartsBySessionId["session-a"],
            ).not.toEqual(
                expect.arrayContaining([
                    expect.objectContaining({
                        draftAttachmentId:
                            "da_0123456789abcdef0123456789abcdef",
                    }),
                ]),
            );
        },
    );

    it("removes a draft attachment when final validation loses a race", async () => {
        setupWorkspaceSession();
        invokeMock.mockImplementation(async (command) => {
            if (command === "ai_create_draft_attachment") {
                useChatStore.setState((state) => ({
                    ...state,
                    composerPartsBySessionId: {
                        "session-a": Array.from(
                            { length: MAX_IMAGE_ATTACHMENTS_PER_MESSAGE },
                            (_, index) => ({
                                id: `shot-${index}`,
                                type: "screenshot" as const,
                                filePath: `/vault/assets/chat/shot-${index}.png`,
                                mimeType: "image/png",
                                label: `Screenshot ${index}`,
                            }),
                        ),
                    },
                }));
                return {
                    draft_attachment_id:
                        "da_0123456789abcdef0123456789abcdef",
                    file_name: "pasted-image.png",
                    mime_type: "image/png",
                };
            }
            if (
                command === "ai_delete_draft_attachment"
            ) {
                return undefined;
            }
            if (command === "list_vault_entries") {
                return [];
            }
            return undefined;
        });
        renderComponent(<AIChatSessionView paneId="primary" />);
        fireEvent.click(screen.getByTestId("paste-image"));

        const file = {
            size: 128,
            type: "image/png",
            arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(4)),
        } as unknown as File;

        await act(async () => {
            await (composerMockState.onPasteImage?.(file) as unknown as
                | Promise<void>
                | void);
        });

        expect(invokeMock).toHaveBeenCalledWith(
            "ai_delete_draft_attachment",
            expect.objectContaining({
                draftAttachmentId:
                    "da_0123456789abcdef0123456789abcdef",
            }),
        );
        expect(screen.getByRole("status")).toHaveTextContent(
            "Codex supports up to 12 images per message",
        );
        expect(
            useChatStore.getState().composerPartsBySessionId["session-a"],
        ).toHaveLength(MAX_IMAGE_ATTACHMENTS_PER_MESSAGE);
    });

    it("does not fall back to the provider setup hint when a provider is connected or while resuming", () => {
        useChatStore.setState({
            sessionsById: {},
            isInitializing: false,
            runtimes: [
                {
                    runtime: {
                        id: "opencode-acp",
                        name: "OpenCode ACP",
                        capabilities: ["create_session"],
                    },
                    models: [{ id: "model-1", name: "Model 1" }],
                    modes: [],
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

        const view = renderComponent(
            <AIChatSessionView sessionId="ses_missing" focused />,
        );
        expect(screen.getByTestId("chat-composer")).toHaveTextContent(
            "Session unavailable — start a new chat",
        );

        useChatStore.setState({ isInitializing: true });
        view.rerender(<AIChatSessionView sessionId="ses_missing" focused />);
        expect(screen.getByTestId("chat-composer")).toHaveTextContent(
            "Loading conversation…",
        );

        useChatStore.setState({
            isInitializing: false,
            setupStatusByRuntimeId: {
                "opencode-acp": {
                    runtimeId: "opencode-acp",
                    authReady: false,
                    onboardingRequired: true,
                    authMethods: [],
                    statusMessage: null,
                    cliInstalled: true,
                    cliPath: "/usr/local/bin/opencode",
                },
            } as never,
        });
        view.rerender(<AIChatSessionView sessionId="ses_missing" focused />);
        expect(screen.getByTestId("chat-composer")).toHaveTextContent("");
    });
});
