import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { getAllWebviewWindows, listen, openUrl } from "@neverwrite/runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSettingsStore } from "../../app/store/settingsStore";
import { useChatStore } from "../ai/store/chatStore";
import { SettingsPanel } from "./SettingsPanel";
import { mockInvoke, renderComponent } from "../../test/test-utils";
import { useAppUpdateStore } from "../updates/store";
import { APP_ZOOM_STORAGE_KEY } from "../../app/utils/appZoom";
import { useVaultStore } from "../../app/store/vaultStore";
import {
    getShortcutOverride,
    setShortcutOverride,
    SHORTCUT_OVERRIDES_STORAGE_KEY,
} from "../../app/shortcuts/preferences";

const aiApiMocks = vi.hoisted(() => ({
    aiListRuntimes: vi.fn(async () => [
        {
            runtime: {
                id: "codex-acp",
                name: "Codex ACP",
                description: "",
                capabilities: [],
            },
            models: [],
            modes: [],
            configOptions: [],
        },
        {
            runtime: {
                id: "claude-acp",
                name: "Claude ACP",
                description: "",
                capabilities: [],
            },
            models: [],
            modes: [],
            configOptions: [],
        },
    ]),
    aiGetSetupStatus: vi.fn(async (runtimeId: string) =>
        runtimeId === "claude-acp"
            ? {
                  runtimeId,
                  binaryReady: true,
                  binaryPath: "/tmp/claude-agent-acp",
                  binarySource: "bundled" as const,
                  authReady: false,
                  authMethods: [
                      {
                          id: "claude-ai-login",
                          name: "Claude subscription",
                          description:
                              "Open a terminal-based Claude subscription login flow.",
                      },
                      {
                          id: "console-login",
                          name: "Anthropic Console",
                          description:
                              "Open a terminal-based Anthropic Console login flow.",
                      },
                      {
                          id: "gateway",
                          name: "Custom gateway",
                          description:
                              "Use a custom Anthropic-compatible gateway just for NeverWrite.",
                      },
                  ],
                  onboardingRequired: true,
              }
            : {
                  runtimeId,
                  binaryReady: true,
                  binaryPath: "/tmp/codex-acp",
                  binarySource: "bundled" as const,
                  authReady: true,
                  authMethod: "openai-api-key",
                  authMethods: [
                      {
                          id: "chatgpt",
                          name: "ChatGPT account",
                          description:
                              "Sign in with your paid ChatGPT account to connect Codex.",
                      },
                      {
                          id: "openai-api-key",
                          name: "API key",
                          description:
                              "Use an OpenAI API key stored locally in NeverWrite.",
                      },
                  ],
                  onboardingRequired: false,
              },
    ),
    aiUpdateSetup: vi.fn(),
    aiListCustomRuntimes: vi.fn(async () => []),
    aiListDeletedCustomRuntimes: vi.fn(async () => []),
    aiLogout: vi.fn(),
    aiStartAuth: vi.fn(),
    aiStartAuthTerminalSession: vi.fn(),
    aiCloseAuthTerminalSession: vi.fn(async () => undefined),
    aiWriteAuthTerminalSession: vi.fn(async () => undefined),
    aiResizeAuthTerminalSession: vi.fn(async () => undefined),
    listenToAiAuthTerminalStarted: vi.fn(async () => vi.fn()),
    listenToAiAuthTerminalOutput: vi.fn(async () => vi.fn()),
    listenToAiAuthTerminalExited: vi.fn(async () => vi.fn()),
    listenToAiAuthTerminalError: vi.fn(async () => vi.fn()),
    getAiHistoryStorageStatus: vi.fn(async () => ({
        vaultKey: "vault-key",
        generation: 1,
        status: "ready" as const,
        scope: "device" as const,
    })),
    reconcileAiHistoryStorage: vi.fn(),
    listenToAiHistoryStorageChanged: vi.fn(async () => vi.fn()),
}));

vi.mock("../ai/api", () => aiApiMocks);

const originalUserAgent = navigator.userAgent;
const originalPlatform = navigator.platform;

function getMockCurrentWindow() {
    return (
        globalThis as typeof globalThis & {
            __mockCurrentWindow: {
                startDragging: { mockClear: () => void };
                toggleMaximize: { mockClear: () => void };
                close: { mockClear: () => void };
            };
        }
    ).__mockCurrentWindow;
}

function getMockCurrentWebviewWindow() {
    return (
        globalThis as typeof globalThis & {
            __mockCurrentWebviewWindow: {
                startDragging: {
                    mockClear: () => void;
                    mock: { calls: unknown[][] };
                };
                toggleMaximize: {
                    mockClear: () => void;
                    mock: { calls: unknown[][] };
                };
                close: {
                    mockClear: () => void;
                    mock: { calls: unknown[][] };
                };
            };
        }
    ).__mockCurrentWebviewWindow;
}

function setNavigatorIdentity(userAgent: string, platform: string) {
    Object.defineProperty(window.navigator, "userAgent", {
        configurable: true,
        value: userAgent,
    });
    Object.defineProperty(window.navigator, "platform", {
        configurable: true,
        value: platform,
    });
}

beforeEach(() => {
    getMockCurrentWindow().startDragging.mockClear();
    getMockCurrentWindow().toggleMaximize.mockClear();
    getMockCurrentWindow().close.mockClear();
    getMockCurrentWebviewWindow().startDragging.mockClear();
    getMockCurrentWebviewWindow().toggleMaximize.mockClear();
    getMockCurrentWebviewWindow().close.mockClear();
});

afterEach(() => {
    window.history.replaceState({}, "", "/");
    setNavigatorIdentity(originalUserAgent, originalPlatform);
    localStorage.clear();
    mockInvoke().mockReset();
    vi.mocked(getAllWebviewWindows).mockResolvedValue([] as never[]);
    useAppUpdateStore.getState().reset();
    useVaultStore.setState({ vaultPath: null });
});

describe("SettingsPanel", () => {
    it("uses the standalone window vault for AI history storage", async () => {
        window.history.replaceState(
            {},
            "",
            "/?window=settings&section=ai&vault=%2Fvaults%2FProject%20Notes",
        );
        useVaultStore.setState({ vaultPath: null });
        useChatStore.setState({
            historyStorageVaultPath: null,
            historyStorageStatus: null,
        });
        aiApiMocks.getAiHistoryStorageStatus.mockClear();

        renderComponent(<SettingsPanel onClose={() => {}} standalone />);

        expect(
            await screen.findByRole("switch", {
                name: "Store AI chats inside this vault",
            }),
        ).toBeInTheDocument();
        expect(aiApiMocks.getAiHistoryStorageStatus).toHaveBeenCalledWith(
            "/vaults/Project Notes",
        );
    });

    it("renders AI providers management inside AI settings", async () => {
        renderComponent(<SettingsPanel onClose={() => {}} />);

        fireEvent.click(screen.getByRole("button", { name: "AI providers" }));

        expect(await screen.findByText("Installed")).toBeInTheDocument();
        expect(screen.getByText("All")).toBeInTheDocument();
        expect(screen.getAllByText("Codex").length).toBeGreaterThan(0);
        expect(screen.getAllByText("Claude").length).toBeGreaterThan(0);
        expect(screen.getByText("Kilo")).toBeInTheDocument();
    });

    it("lets users type a custom editor autosave delay", async () => {
        useSettingsStore.setState({ editorAutosaveDelayMs: 300 });

        renderComponent(<SettingsPanel onClose={() => {}} />);

        fireEvent.click(screen.getByRole("button", { name: "Editor" }));

        const autosaveLabel = screen.getByText("Autosave delay");
        const autosaveRow = autosaveLabel.parentElement?.parentElement;
        expect(autosaveRow).not.toBeNull();

        const input = within(autosaveRow as HTMLElement).getByDisplayValue(
            "300",
        );

        fireEvent.focus(input);
        fireEvent.change(input, { target: { value: "750" } });
        fireEvent.keyDown(input, { key: "Enter" });

        await waitFor(() => {
            expect(useSettingsStore.getState().editorAutosaveDelayMs).toBe(750);
        });

        expect(screen.getByDisplayValue("750")).toBeInTheDocument();
    });

    it("lets users edit the file tree extension filter as chips", async () => {
        renderComponent(<SettingsPanel onClose={() => {}} />);

        fireEvent.click(screen.getByRole("button", { name: "File Tree" }));

        const input = screen.getByRole("textbox", {
            name: "Add file extension",
        });
        fireEvent.change(input, { target: { value: ".MD, csv" } });
        fireEvent.keyDown(input, { key: "Enter" });

        await waitFor(() => {
            expect(useSettingsStore.getState().fileTreeExtensionFilter).toEqual(
                ["md", "csv"],
            );
        });
        expect(screen.getByText(".md")).toBeInTheDocument();
        expect(screen.getByText(".csv")).toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: "Remove .md" }));

        expect(useSettingsStore.getState().fileTreeExtensionFilter).toEqual([
            "csv",
        ]);
    });

    it("does not render obsolete developer toggles", () => {
        renderComponent(<SettingsPanel onClose={() => {}} />);

        fireEvent.click(screen.getByRole("button", { name: "File Tree" }));

        expect(
            screen.queryByText(["Enable", "Developer", "Mode"].join(" ")),
        ).not.toBeInTheDocument();
        expect(
            screen.queryByText(["Enable", "Integrated", "Terminal"].join(" ")),
        ).not.toBeInTheDocument();
        expect(
            screen.queryByText(/integrated terminal/i),
        ).not.toBeInTheDocument();
    });

    it("renders and persists app zoom as a percentage stepper", async () => {
        localStorage.setItem(APP_ZOOM_STORAGE_KEY, "1.1");

        renderComponent(<SettingsPanel onClose={() => {}} />);

        fireEvent.click(screen.getByRole("button", { name: "Appearance" }));

        const label = screen.getByText("App zoom");
        const row = label.parentElement?.parentElement;
        expect(row).not.toBeNull();

        const input = within(row as HTMLElement).getByDisplayValue("110");

        fireEvent.focus(input);
        fireEvent.change(input, { target: { value: "125" } });
        fireEvent.keyDown(input, { key: "Enter" });

        await waitFor(() => {
            expect(localStorage.getItem(APP_ZOOM_STORAGE_KEY)).toBe("1.25");
        });
        expect(screen.getByDisplayValue("125")).toBeInTheDocument();
    });

    it("sets the AI chat content width from Appearance", () => {
        renderComponent(<SettingsPanel onClose={() => {}} />);

        fireEvent.click(screen.getByRole("button", { name: "Appearance" }));

        const label = screen.getByText("Chat content width");
        const row = label.parentElement?.parentElement;
        expect(row).not.toBeNull();

        fireEvent.change(within(row as HTMLElement).getByDisplayValue("600"), {
            target: { value: "800" },
        });

        expect(useSettingsStore.getState().aiChatContentWidth).toBe(800);
    });

    it("sets glass opacity from Appearance", () => {
        renderComponent(<SettingsPanel onClose={() => {}} />);

        fireEvent.click(screen.getByRole("button", { name: "Appearance" }));

        const label = screen.getByText("Glass opacity");
        const row = label.parentElement?.parentElement;
        expect(row).not.toBeNull();

        fireEvent.change(within(row as HTMLElement).getByRole("slider"), {
            target: { value: "55" },
        });

        expect(useSettingsStore.getState().glassOpacity).toBe(55);
        expect(within(row as HTMLElement).getByText("55%")).toBeInTheDocument();
    });

    it("sets the interface font from Appearance", () => {
        renderComponent(<SettingsPanel onClose={() => {}} />);

        fireEvent.click(screen.getByRole("button", { name: "Appearance" }));

        const label = screen.getByText("Interface font");
        const row = label.parentElement?.parentElement;
        expect(row).not.toBeNull();

        fireEvent.click(
            within(row as HTMLElement).getByRole("button", {
                name: "System",
            }),
        );
        fireEvent.click(screen.getByRole("button", { name: "Geist" }));

        expect(useSettingsStore.getState().uiFontFamily).toBe("geist");

        fireEvent.click(
            within(row as HTMLElement).getByRole("button", {
                name: "Geist",
            }),
        );
        expect(
            screen.getByRole("button", { name: "Geist Mono" }),
        ).toBeInTheDocument();
        expect(
            screen.getByRole("button", { name: "JetBrains Mono" }),
        ).toBeInTheDocument();
        expect(
            screen.getByRole("button", { name: "IBM Plex Mono" }),
        ).toBeInTheDocument();
    });

    it("filters recent vaults in a scrollable list", () => {
        localStorage.setItem(
            "neverwrite:recentVaults",
            JSON.stringify([
                {
                    path: "/home/user/projects/NeverWrite",
                    name: "NeverWrite",
                },
                {
                    path: "/home/user/notes/Work 2026",
                    name: "Work 2026",
                },
            ]),
        );

        renderComponent(<SettingsPanel onClose={() => {}} />);

        fireEvent.click(screen.getByRole("button", { name: "Vault" }));

        const search = screen.getByRole("textbox", {
            name: "Search recent vaults",
        });
        const list = screen.getByRole("list", { name: "Recent vaults" });

        expect(list).toHaveStyle({
            maxHeight: "420px",
            overflowY: "auto",
        });
        expect(screen.getByText("2/2")).toBeInTheDocument();
        expect(screen.getByText("NeverWrite")).toBeInTheDocument();
        expect(screen.getByText("Work 2026")).toBeInTheDocument();

        fireEvent.change(search, { target: { value: "work" } });

        expect(screen.getByText("1/2")).toBeInTheDocument();
        expect(screen.queryByText("NeverWrite")).not.toBeInTheDocument();
        expect(screen.getByText("Work 2026")).toBeInTheDocument();

        fireEvent.change(search, { target: { value: "missing" } });

        expect(screen.getByText("0/2")).toBeInTheDocument();
        expect(
            screen.getByText("No vaults match your search."),
        ).toBeInTheDocument();
    });

    it("disables destructive Recent cleanup for the active vault", () => {
        localStorage.setItem(
            "neverwrite:recentVaults",
            JSON.stringify([{ path: "/vault", name: "Current Vault" }]),
        );
        useVaultStore.setState({ vaultPath: "/vault" });

        renderComponent(<SettingsPanel onClose={() => {}} />);
        fireEvent.click(screen.getByRole("button", { name: "Vault" }));

        const removeButton = screen.getByRole("button", {
            name: "Remove Current Vault from Recents",
        });
        expect(removeButton).toBeDisabled();
        expect(removeButton).toHaveAttribute(
            "title",
            "Switch to another vault before removing this one from Recents",
        );
    });

    it("removes an unavailable vault after device-local cleanup succeeds", async () => {
        const invoke = mockInvoke().mockResolvedValue(undefined);
        localStorage.setItem(
            "neverwrite:recentVaults",
            JSON.stringify([
                { path: "/missing-vault", name: "Missing Vault" },
            ]),
        );

        renderComponent(<SettingsPanel onClose={() => {}} />);
        fireEvent.click(screen.getByRole("button", { name: "Vault" }));
        fireEvent.click(
            screen.getByRole("button", {
                name: "Remove Missing Vault from Recents",
            }),
        );
        fireEvent.click(screen.getByRole("button", { name: "Confirm" }));

        await waitFor(() => {
            expect(screen.queryByText("Missing Vault")).not.toBeInTheDocument();
        });
        expect(screen.getByText("No recent vaults.")).toBeInTheDocument();
        expect(invoke).toHaveBeenCalledWith("forget_ai_history_device_data", {
            vaultPath: "/missing-vault",
            activeVaultPath: null,
        });
    });

    it("keeps an unavailable vault visible when device-local cleanup fails", async () => {
        mockInvoke().mockImplementation(async (command) => {
            if (command === "forget_ai_history_device_data") {
                throw new Error("cleanup blocked");
            }
            return undefined;
        });
        localStorage.setItem(
            "neverwrite:recentVaults",
            JSON.stringify([
                { path: "/missing-vault", name: "Missing Vault" },
            ]),
        );

        renderComponent(<SettingsPanel onClose={() => {}} />);
        fireEvent.click(screen.getByRole("button", { name: "Vault" }));
        fireEvent.click(
            screen.getByRole("button", {
                name: "Remove Missing Vault from Recents",
            }),
        );
        fireEvent.click(screen.getByRole("button", { name: "Confirm" }));

        expect(await screen.findByRole("alert")).toHaveTextContent(
            "Could not delete device-local data. The vault remains in Recents so you can retry.",
        );
        expect(screen.getByText("Missing Vault")).toBeInTheDocument();
        expect(screen.getByText("1/1")).toBeInTheDocument();
    });

    it("searches settings by row content and switches to the matching panel", () => {
        renderComponent(<SettingsPanel onClose={() => {}} />);

        fireEvent.change(
            screen.getByRole("textbox", { name: "Search settings" }),
            { target: { value: "autosave" } },
        );

        expect(screen.getByText("Autosave delay")).toBeInTheDocument();
        expect(screen.queryByText("Font family")).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "General" })).not.toBeInTheDocument();
    });

    it("matches settings search across multiple terms", () => {
        renderComponent(<SettingsPanel onClose={() => {}} />);

        fireEvent.change(
            screen.getByRole("textbox", { name: "Search settings" }),
            { target: { value: "inline accept" } },
        );

        expect(screen.getByText("Inline review in editor")).toBeInTheDocument();
        expect(screen.queryByText("Chat font family")).not.toBeInTheDocument();
    });

    it("finds the Antigravity custom ACP preset through settings search", async () => {
        renderComponent(<SettingsPanel onClose={() => {}} />);

        fireEvent.change(
            screen.getByRole("textbox", { name: "Search settings" }),
            { target: { value: "Antigravity" } },
        );

        expect(
            await screen.findByRole("button", {
                name: "Add Antigravity preset",
            }),
        ).toBeInTheDocument();
    });

    it("opens GitHub feedback links from the feedback settings panel", () => {
        renderComponent(<SettingsPanel onClose={() => {}} />);

        fireEvent.click(screen.getByRole("button", { name: "Feedback" }));

        fireEvent.click(screen.getByRole("button", { name: "open issues" }));
        fireEvent.click(
            screen.getByRole("button", { name: "open discussions" }),
        );
        fireEvent.click(screen.getByRole("button", { name: "new issue" }));
        fireEvent.click(
            screen.getByRole("button", { name: "new discussion" }),
        );

        expect(vi.mocked(openUrl)).toHaveBeenCalledWith(
            "https://github.com/jsgrrchg/NeverWrite/issues",
        );
        expect(vi.mocked(openUrl)).toHaveBeenCalledWith(
            "https://github.com/jsgrrchg/NeverWrite/discussions",
        );
        expect(vi.mocked(openUrl)).toHaveBeenCalledWith(
            "https://github.com/jsgrrchg/NeverWrite/issues/new",
        );
        expect(vi.mocked(openUrl)).toHaveBeenCalledWith(
            "https://github.com/jsgrrchg/NeverWrite/discussions/new/choose",
        );
    });

    it("opens sponsor links from the sponsors settings panel", () => {
        renderComponent(<SettingsPanel onClose={() => {}} />);

        fireEvent.click(screen.getByRole("button", { name: "Sponsors" }));

        fireEvent.click(screen.getByRole("button", { name: "buy coffee" }));
        fireEvent.click(screen.getByRole("button", { name: "sponsor" }));

        expect(vi.mocked(openUrl)).toHaveBeenCalledWith(
            "https://buymeacoffee.com/jsgrrchg",
        );
        expect(vi.mocked(openUrl)).toHaveBeenCalledWith(
            "https://github.com/sponsors/jsgrrchg",
        );
    });

    it("shows the whole panel when the category header matches search", () => {
        renderComponent(<SettingsPanel onClose={() => {}} />);

        fireEvent.change(
            screen.getByRole("textbox", { name: "Search settings" }),
            { target: { value: "appearance" } },
        );

        expect(screen.getByText("System theme")).toBeInTheDocument();
        expect(screen.getByText("App zoom")).toBeInTheDocument();
    });

    it("shows an empty state when no settings match search", () => {
        renderComponent(<SettingsPanel onClose={() => {}} />);

        fireEvent.change(
            screen.getByRole("textbox", { name: "Search settings" }),
            { target: { value: "definitely-not-a-setting" } },
        );

        expect(screen.getByText("No settings found.")).toBeInTheDocument();
        expect(
            screen.getByText('No settings match "definitely-not-a-setting".'),
        ).toBeInTheDocument();
    });

    it("renders the shared shortcut registry labels for Windows", () => {
        setNavigatorIdentity(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
            "Win32",
        );

        renderComponent(<SettingsPanel onClose={() => {}} />);

        fireEvent.click(screen.getByRole("button", { name: "Shortcuts" }));

        expect(screen.getByText("Quick Switcher")).toBeInTheDocument();
        expect(screen.getByText("Ctrl+O")).toBeInTheDocument();
        expect(screen.getByText("Open Settings")).toBeInTheDocument();
        expect(screen.getByText("Ctrl+,")).toBeInTheDocument();
        expect(screen.getByText("Find in Note")).toBeInTheDocument();
        expect(screen.getByText("Ctrl+F")).toBeInTheDocument();
        expect(screen.getByText("Remove Heading")).toBeInTheDocument();
        expect(screen.getByText("Ctrl+Shift+0")).toBeInTheDocument();
        expect(screen.getByText("Add Selection to Chat")).toBeInTheDocument();
        expect(screen.getByText("Ctrl+L")).toBeInTheDocument();
        expect(screen.getByText("Stop active agent")).toBeInTheDocument();
        expect(screen.getByText("Escape")).toBeInTheDocument();
    });

    it("updates shortcut references when global preferences change", () => {
        setNavigatorIdentity(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
            "Win32",
        );

        renderComponent(<SettingsPanel onClose={() => {}} />);
        fireEvent.click(screen.getByRole("button", { name: "Shortcuts" }));

        act(() => {
            setShortcutOverride("quick_switcher", "windows", {
                key: "Q",
                modifiers: ["ctrl", "alt"],
            });
        });

        expect(screen.getByText("Ctrl+Alt+Q")).toBeInTheDocument();
        expect(screen.queryByText("Ctrl+O")).not.toBeInTheDocument();
    });

    it("separates 22 customizable shortcuts from 15 fixed references", () => {
        renderComponent(<SettingsPanel onClose={() => {}} />);
        fireEvent.click(screen.getByRole("button", { name: "Shortcuts" }));

        expect(screen.getByText("Customizable shortcuts")).toBeInTheDocument();
        expect(screen.getByText("Fixed shortcuts")).toBeInTheDocument();
        const customizableSection = document.querySelector(
            "section[aria-labelledby='customizable-shortcuts-heading']",
        );
        const fixedSection = document.querySelector(
            "section[aria-labelledby='fixed-shortcuts-heading']",
        );
        expect(customizableSection).toHaveAttribute(
            "aria-describedby",
            "customizable-shortcuts-description",
        );
        expect(fixedSection).toHaveAttribute(
            "aria-describedby",
            "fixed-shortcuts-description",
        );
        expect(
            customizableSection?.querySelectorAll("[data-shortcut-action]"),
        ).toHaveLength(22);
        expect(
            fixedSection?.querySelectorAll("[data-shortcut-action]"),
        ).toHaveLength(15);

        const fixedRow = document.querySelector(
            "[data-shortcut-action='stop_active_agent']",
        );
        expect(fixedRow).not.toBeNull();
        expect(
            within(fixedRow as HTMLElement).queryByRole("button"),
        ).not.toBeInTheDocument();
        expect(fixedRow?.querySelector("kbd")).not.toHaveAttribute(
            "aria-label",
        );
    });

    it("records and persists a modified shortcut from the keyboard", () => {
        setNavigatorIdentity(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
            "Win32",
        );
        renderComponent(<SettingsPanel onClose={() => {}} />);
        fireEvent.click(screen.getByRole("button", { name: "Shortcuts" }));

        const row = document.querySelector(
            "[data-shortcut-action='quick_switcher']",
        ) as HTMLElement;
        const record = within(row).getByRole("button", {
            name: "Record shortcut for Quick Switcher",
        });
        const status = screen.getByRole("status");
        expect(status).toBeEmptyDOMElement();

        fireEvent.click(record);
        expect(record).toHaveAttribute("aria-pressed", "true");
        fireEvent.keyDown(record, {
            key: "q",
            ctrlKey: true,
            altKey: true,
        });

        expect(
            within(row).getByText("Ctrl+Alt+Q", { selector: "kbd" }),
        ).toBeInTheDocument();
        expect(status).toHaveTextContent("Quick Switcher shortcut updated.");
        expect(
            JSON.parse(
                localStorage.getItem(SHORTCUT_OVERRIDES_STORAGE_KEY) ?? "",
            ).windows.quick_switcher,
        ).toEqual({ key: "q", modifiers: ["ctrl", "alt"] });
    });

    it("suspends native macOS menu accelerators while recording", async () => {
        setNavigatorIdentity(
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0) AppleWebKit/537.36",
            "MacIntel",
        );
        const invoke = mockInvoke().mockResolvedValue(undefined);
        renderComponent(<SettingsPanel onClose={() => {}} />);
        fireEvent.click(screen.getByRole("button", { name: "Shortcuts" }));

        const row = document.querySelector(
            "[data-shortcut-action='quick_switcher']",
        ) as HTMLElement;
        const record = within(row).getByRole("button", {
            name: "Record shortcut for Quick Switcher",
        });

        fireEvent.click(record);
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith(
                "set_native_menu_shortcut_capture",
                { active: true },
            ),
        );

        fireEvent.keyDown(record, { key: "Escape" });
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith(
                "set_native_menu_shortcut_capture",
                { active: false },
            ),
        );
    });

    it("cancels recording with Escape and leaves Tab navigation uncaptured", () => {
        const onClose = vi.fn();
        renderComponent(<SettingsPanel onClose={onClose} />);
        fireEvent.click(screen.getByRole("button", { name: "Shortcuts" }));

        const row = document.querySelector(
            "[data-shortcut-action='new_note']",
        ) as HTMLElement;
        const record = within(row).getByRole("button", {
            name: "Record shortcut for New Note",
        });

        act(() => record.focus());
        fireEvent.click(record);
        fireEvent.keyDown(record, { key: "Escape" });
        expect(record).toHaveFocus();
        expect(record).toHaveAttribute("aria-pressed", "false");
        expect(localStorage.getItem(SHORTCUT_OVERRIDES_STORAGE_KEY)).toBeNull();
        expect(onClose).not.toHaveBeenCalled();

        fireEvent.click(record);
        expect(fireEvent.keyDown(record, { key: "Tab" })).toBe(true);
        expect(record).toHaveAttribute("aria-pressed", "false");
        expect(localStorage.getItem(SHORTCUT_OVERRIDES_STORAGE_KEY)).toBeNull();
    });

    it("rejects incomplete and operating-system-reserved combinations", () => {
        setNavigatorIdentity(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
            "Win32",
        );
        renderComponent(<SettingsPanel onClose={() => {}} />);
        fireEvent.click(screen.getByRole("button", { name: "Shortcuts" }));

        const row = document.querySelector(
            "[data-shortcut-action='new_note']",
        ) as HTMLElement;
        const record = within(row).getByRole("button", {
            name: "Record shortcut for New Note",
        });
        fireEvent.click(record);

        fireEvent.keyDown(record, { key: "n" });
        expect(
            screen.getByText("Include at least one modifier key."),
        ).toBeInTheDocument();

        fireEvent.keyDown(record, { key: "Control", ctrlKey: true });
        expect(
            screen.getByText(
                "Press a non-modifier key to complete the shortcut.",
            ),
        ).toBeInTheDocument();

        fireEvent.keyDown(record, { key: "CapsLock", ctrlKey: true });
        expect(
            screen.getByText(
                "Press a non-modifier key to complete the shortcut.",
            ),
        ).toBeInTheDocument();

        fireEvent.keyDown(record, { key: "c", ctrlKey: true });
        expect(
            screen.getByText(
                "This shortcut is reserved for Copy and cannot be reassigned.",
            ),
        ).toBeInTheDocument();
        expect(record).toHaveAttribute("aria-pressed", "true");

        fireEvent.keyDown(record, { key: "F4", altKey: true });
        expect(
            screen.getByText(
                "This shortcut is reserved by the operating system.",
            ),
        ).toBeInTheDocument();
        expect(localStorage.getItem(SHORTCUT_OVERRIDES_STORAGE_KEY)).toBeNull();
    });

    it("rejects AltGr while preserving physical Ctrl+Alt shortcuts", () => {
        setNavigatorIdentity(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
            "Win32",
        );
        renderComponent(<SettingsPanel onClose={() => {}} />);
        fireEvent.click(screen.getByRole("button", { name: "Shortcuts" }));

        const row = document.querySelector(
            "[data-shortcut-action='quick_switcher']",
        ) as HTMLElement;
        const record = within(row).getByRole("button", {
            name: "Record shortcut for Quick Switcher",
        });
        fireEvent.click(record);
        fireEvent.keyDown(record, {
            key: "AltGraph",
            code: "AltRight",
            ctrlKey: true,
            altKey: true,
        });
        fireEvent.keyDown(record, {
            key: "@",
            code: "KeyQ",
            ctrlKey: true,
            altKey: true,
        });

        expect(
            screen.getByText(
                "AltGr combinations cannot be used as global shortcuts.",
            ),
        ).toBeInTheDocument();
        expect(record).toHaveAttribute("aria-pressed", "true");
        expect(localStorage.getItem(SHORTCUT_OVERRIDES_STORAGE_KEY)).toBeNull();

        fireEvent.keyUp(record, {
            key: "AltGraph",
            code: "AltRight",
        });
        fireEvent.keyDown(record, {
            key: "q",
            code: "KeyQ",
            ctrlKey: true,
            altKey: true,
        });

        expect(
            JSON.parse(
                localStorage.getItem(SHORTCUT_OVERRIDES_STORAGE_KEY) ?? "",
            ).windows.quick_switcher,
        ).toEqual({ key: "q", modifiers: ["ctrl", "alt"] });
    });

    it("requires explicit replacement and swaps conflicting bindings atomically", () => {
        setNavigatorIdentity(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
            "Win32",
        );
        renderComponent(<SettingsPanel onClose={() => {}} />);
        fireEvent.click(screen.getByRole("button", { name: "Shortcuts" }));

        const newNoteRow = document.querySelector(
            "[data-shortcut-action='new_note']",
        ) as HTMLElement;
        const record = within(newNoteRow).getByRole("button", {
            name: "Record shortcut for New Note",
        });

        fireEvent.click(record);
        fireEvent.keyDown(record, { key: "o", ctrlKey: true });

        let dialog = screen.getByRole("alertdialog");
        expect(dialog).toHaveTextContent("Shortcut already in use");
        expect(dialog).toHaveTextContent("Quick Switcher will move to Ctrl+N");
        const cancel = within(dialog).getByRole("button", { name: "Cancel" });
        expect(cancel).toHaveFocus();
        fireEvent.click(cancel);
        expect(localStorage.getItem(SHORTCUT_OVERRIDES_STORAGE_KEY)).toBeNull();

        fireEvent.click(record);
        fireEvent.keyDown(record, { key: "o", ctrlKey: true });
        dialog = screen.getByRole("alertdialog");
        fireEvent.click(
            within(dialog).getByRole("button", {
                name: "Replace shortcut",
            }),
        );

        const quickSwitcherRow = document.querySelector(
            "[data-shortcut-action='quick_switcher']",
        ) as HTMLElement;
        expect(
            within(newNoteRow).getByText("Ctrl+O", { selector: "kbd" }),
        ).toBeInTheDocument();
        expect(
            within(quickSwitcherRow).getByText("Ctrl+N", {
                selector: "kbd",
            }),
        ).toBeInTheDocument();

        const stored = JSON.parse(
            localStorage.getItem(SHORTCUT_OVERRIDES_STORAGE_KEY) ?? "",
        );
        expect(stored.windows).toMatchObject({
            new_note: { key: "o", modifiers: ["ctrl"] },
            quick_switcher: { key: "n", modifiers: ["ctrl"] },
        });
    });

    it("rejects fixed editor bindings while recording", () => {
        setNavigatorIdentity(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
            "Win32",
        );
        renderComponent(<SettingsPanel onClose={() => {}} />);
        fireEvent.click(screen.getByRole("button", { name: "Shortcuts" }));

        const newNoteRow = document.querySelector(
            "[data-shortcut-action='new_note']",
        ) as HTMLElement;
        const record = within(newNoteRow).getByRole("button", {
            name: "Record shortcut for New Note",
        });

        const cases = [
            ["f", { ctrlKey: true }, "Find in Note"],
            ["s", { ctrlKey: true, shiftKey: true }, "Save Note"],
            ["1", { ctrlKey: true }, "Heading 1"],
            ["b", { ctrlKey: true }, "Bold Selection"],
            ["h", { ctrlKey: true, shiftKey: true }, "Highlight Selection"],
        ] as const;

        fireEvent.click(record);
        for (const [key, modifiers, label] of cases) {
            fireEvent.keyDown(record, { key, ...modifiers });
            expect(
                screen.getByText(
                    `This shortcut is reserved for ${label} and cannot be reassigned.`,
                ),
            ).toBeInTheDocument();
        }

        expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
        expect(localStorage.getItem(SHORTCUT_OVERRIDES_STORAGE_KEY)).toBeNull();
    });

    it("blocks a conflict swap when a third action owns the moved binding", () => {
        setNavigatorIdentity(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
            "Win32",
        );
        renderComponent(<SettingsPanel onClose={() => {}} />);
        fireEvent.click(screen.getByRole("button", { name: "Shortcuts" }));

        const newNoteRow = document.querySelector(
            "[data-shortcut-action='new_note']",
        ) as HTMLElement;
        const record = within(newNoteRow).getByRole("button", {
            name: "Record shortcut for New Note",
        });
        fireEvent.click(record);
        fireEvent.keyDown(record, { key: "o", ctrlKey: true });

        act(() => {
            setShortcutOverride("new_tab", "windows", {
                key: "n",
                modifiers: ["ctrl"],
            });
        });
        const dialog = screen.getByRole("alertdialog");
        fireEvent.click(
            within(dialog).getByRole("button", {
                name: "Replace shortcut",
            }),
        );

        expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
        expect(screen.getByRole("status")).toHaveTextContent(
            "The shortcut swap was not applied because New Tab already uses one of the resulting bindings.",
        );
        const stored = JSON.parse(
            localStorage.getItem(SHORTCUT_OVERRIDES_STORAGE_KEY) ?? "",
        );
        expect(stored.windows).toEqual({
            new_tab: { key: "n", modifiers: ["ctrl"] },
        });
    });

    it("resets individual shortcuts and confirms reset all", () => {
        setNavigatorIdentity(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
            "Win32",
        );
        setShortcutOverride("quick_switcher", "windows", {
            key: "q",
            modifiers: ["ctrl", "alt"],
        });
        setShortcutOverride("new_note", "windows", {
            key: "d",
            modifiers: ["ctrl", "alt"],
        });

        renderComponent(<SettingsPanel onClose={() => {}} />);
        fireEvent.click(screen.getByRole("button", { name: "Shortcuts" }));

        const quickSwitcherRow = document.querySelector(
            "[data-shortcut-action='quick_switcher']",
        ) as HTMLElement;
        fireEvent.click(
            within(quickSwitcherRow).getByRole("button", {
                name: "Reset shortcut for Quick Switcher",
            }),
        );
        expect(
            within(quickSwitcherRow).getByText("Ctrl+O", {
                selector: "kbd",
            }),
        ).toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: "Reset all" }));
        const dialog = screen.getByRole("alertdialog");
        expect(dialog).toHaveTextContent("Reset all shortcuts?");
        fireEvent.click(
            within(dialog).getByRole("button", { name: "Reset all" }),
        );

        expect(localStorage.getItem(SHORTCUT_OVERRIDES_STORAGE_KEY)).toBeNull();
        expect(screen.getByText("All shortcuts restored to their defaults.")).toBeInTheDocument();
    });

    it("does not restore aliases that are assigned to another shortcut", () => {
        setNavigatorIdentity(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
            "Win32",
        );
        act(() => {
            setShortcutOverride("zoom_in", "windows", {
                key: "i",
                modifiers: ["ctrl", "alt"],
            });
            setShortcutOverride("new_note", "windows", {
                key: "+",
                modifiers: ["ctrl", "shift"],
            });
        });

        renderComponent(<SettingsPanel onClose={() => {}} />);
        fireEvent.click(screen.getByRole("button", { name: "Shortcuts" }));

        const zoomInRow = document.querySelector(
            "[data-shortcut-action='zoom_in']",
        ) as HTMLElement;
        fireEvent.click(
            within(zoomInRow).getByRole("button", {
                name: "Reset shortcut for Zoom In",
            }),
        );

        expect(screen.getByRole("status")).toHaveTextContent(
            "Zoom In cannot be restored because Ctrl+Shift++ is assigned to New Note. Reassign New Note first.",
        );
        expect(
            within(zoomInRow).getByText("Ctrl+Alt+I", {
                selector: "kbd",
            }),
        ).toBeInTheDocument();
        expect(getShortcutOverride("zoom_in", "windows")).toEqual({
            key: "i",
            modifiers: ["ctrl", "alt"],
        });
    });

    it("filters customizable and fixed shortcut search results", () => {
        renderComponent(<SettingsPanel onClose={() => {}} />);
        fireEvent.click(screen.getByRole("button", { name: "Shortcuts" }));

        fireEvent.change(
            screen.getByRole("textbox", { name: "Search settings" }),
            { target: { value: "stop active agent" } },
        );

        expect(screen.getByText("Fixed shortcuts")).toBeInTheDocument();
        expect(screen.getByText("Stop active agent")).toBeInTheDocument();
        expect(screen.queryByText("Quick Switcher")).not.toBeInTheDocument();

        fireEvent.change(
            screen.getByRole("textbox", { name: "Search settings" }),
            { target: { value: "record shortcut" } },
        );
        expect(screen.getByText("Customizable shortcuts")).toBeInTheDocument();
        expect(screen.getAllByText("Record shortcut")).toHaveLength(22);
        expect(screen.queryByText("Fixed shortcuts")).not.toBeInTheDocument();
    });

    it("hides the inline close button in standalone Windows settings", () => {
        // Standalone Windows settings rely on Electron's native
        // titleBarOverlay for min/max/close, so the React-level "Close
        // settings (Esc)" affordance must not appear — it would double up
        // with the OS-drawn buttons on the right.
        setNavigatorIdentity(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
            "Win32",
        );
        vi.mocked(listen).mockResolvedValue(vi.fn());

        renderComponent(<SettingsPanel onClose={() => {}} standalone />);

        expect(
            screen.queryByTitle("Close settings (Esc)"),
        ).not.toBeInTheDocument();
        // The native caption buttons are painted by Electron, not React, so
        // nothing about them should appear in the DOM either.
        expect(
            screen.queryByLabelText("Close window"),
        ).not.toBeInTheDocument();
    });

    it("routes standalone Windows drag from the chrome root through the current webview window", () => {
        setNavigatorIdentity(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
            "Win32",
        );
        vi.mocked(listen).mockResolvedValue(vi.fn());

        const mockWindow = getMockCurrentWindow();
        const mockWebviewWindow = getMockCurrentWebviewWindow();

        renderComponent(<SettingsPanel onClose={() => {}} standalone />);

        const chromeRoot = screen
            .getByText("Settings")
            .closest("[data-window-platform]");

        expect(chromeRoot).not.toBeNull();

        fireEvent.mouseDown(chromeRoot!, { button: 0 });
        fireEvent.doubleClick(chromeRoot!);

        expect(mockWebviewWindow.startDragging.mock.calls).toHaveLength(1);
        expect(mockWebviewWindow.toggleMaximize.mock.calls).toHaveLength(1);
        expect(mockWindow.startDragging).not.toHaveBeenCalled();
        expect(mockWindow.toggleMaximize).not.toHaveBeenCalled();
    });

    it("keeps the settings window title centered in the shared chrome", () => {
        renderComponent(<SettingsPanel onClose={() => {}} />);

        expect(screen.getByText("Settings")).toHaveStyle({
            position: "absolute",
            left: "50%",
            transform: "translateX(-50%)",
        });
    });

    it("renders AI send hints with the platform primary modifier", async () => {
        useChatStore.setState({
            requireCmdEnterToSend: true,
        });

        setNavigatorIdentity(
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0) AppleWebKit/605.1.15",
            "MacIntel",
        );

        const { unmount } = renderComponent(
            <SettingsPanel onClose={() => {}} />,
        );

        fireEvent.click(screen.getByRole("button", { name: "AI" }));

        expect(screen.getByText("Require ⌘Enter to send")).toBeInTheDocument();
        expect(
            screen.getByText(/Press ⌘Enter to send messages\./),
        ).toBeInTheDocument();

        unmount();

        setNavigatorIdentity(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
            "Win32",
        );

        renderComponent(<SettingsPanel onClose={() => {}} />);

        fireEvent.click(screen.getByRole("button", { name: "AI" }));

        expect(
            screen.getByText("Require Ctrl+Enter to send"),
        ).toBeInTheDocument();
        expect(
            screen.getByText(/Press Ctrl\+Enter to send messages\./),
        ).toBeInTheDocument();
    });

    it("renders the screenshot retention control in AI settings", async () => {
        useChatStore.setState({
            screenshotRetentionSeconds: 300,
        });

        renderComponent(<SettingsPanel onClose={() => {}} />);

        fireEvent.click(screen.getByRole("button", { name: "AI" }));

        expect(screen.getByText("Screenshot retention")).toBeInTheDocument();
        expect(screen.getByText("5 minutes")).toBeInTheDocument();
        expect(
            screen.getByText(
                "How long pasted screenshots stay in the AI composer before they are removed automatically.",
            ),
        ).toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: /5 minutes/ }));

        expect(
            screen.getByRole("button", { name: "1 minute" }),
        ).toBeInTheDocument();
        expect(
            screen.getByRole("button", { name: "30 minutes" }),
        ).toBeInTheDocument();
        expect(
            screen.getByRole("button", { name: "1 hour" }),
        ).toBeInTheDocument();
        expect(
            screen.getByRole("button", { name: "24 hours" }),
        ).toBeInTheDocument();
        expect(
            screen.getByRole("button", { name: "7 days" }),
        ).toBeInTheDocument();
        expect(
            screen.getAllByRole("button", { name: "Forever" }).length,
        ).toBeGreaterThan(0);
        expect(
            screen.queryByRole("button", { name: "30 seconds" }),
        ).not.toBeInTheDocument();
        expect(
            screen.queryByRole("button", { name: "15 minutes" }),
        ).not.toBeInTheDocument();
    });

    it("renders and persists the context usage bar toggle in AI settings", () => {
        useChatStore.setState({
            contextUsageBarEnabled: true,
        });

        renderComponent(<SettingsPanel onClose={() => {}} />);

        fireEvent.click(screen.getByRole("button", { name: "AI" }));

        const label = screen.getByText("Show context usage bar");
        const row = label.parentElement?.parentElement;
        expect(row).not.toBeNull();

        const toggle = within(row as HTMLElement).getByRole("switch");
        expect(toggle).toHaveAttribute("aria-checked", "true");

        fireEvent.click(toggle);

        expect(useChatStore.getState().contextUsageBarEnabled).toBe(false);
        expect(toggle).toHaveAttribute("aria-checked", "false");
    });

    it("renders, persists, and searches the global tool activity display setting", () => {
        useChatStore.setState({ toolActivityDisplayMode: "collapsed" });
        renderComponent(<SettingsPanel onClose={() => {}} />);

        fireEvent.click(screen.getByRole("button", { name: "AI" }));

        const label = screen.getByText("Tool activity display");
        const row = label.parentElement?.parentElement;
        expect(row).not.toBeNull();

        fireEvent.click(
            within(row as HTMLElement).getByRole("button", {
                name: "Collapsed",
            }),
        );
        fireEvent.click(screen.getByRole("button", { name: "Expanded" }));

        expect(useChatStore.getState().toolActivityDisplayMode).toBe(
            "expanded",
        );

        fireEvent.change(
            screen.getByRole("textbox", { name: "Search settings" }),
            { target: { value: "hide routine activity" } },
        );

        expect(screen.getByText("Tool activity display")).toBeInTheDocument();
    });

    it("groups the font family selector and persists new bundled font options", () => {
        renderComponent(<SettingsPanel onClose={() => {}} />);

        fireEvent.click(screen.getByRole("button", { name: "Editor" }));

        const label = screen.getByText("Font family");
        const row = label.parentElement?.parentElement;
        expect(row).not.toBeNull();

        fireEvent.click(
            within(row as HTMLElement).getByRole("button", {
                name: "System",
            }),
        );

        expect(screen.getByText("Sans")).toBeInTheDocument();
        expect(screen.getByText("Serif")).toBeInTheDocument();
        expect(screen.getByText("Mono")).toBeInTheDocument();
        expect(
            screen.getByRole("button", { name: "Inter" }),
        ).toBeInTheDocument();
        expect(
            screen.getByRole("button", { name: "Literata" }),
        ).toBeInTheDocument();
        expect(
            screen.getByRole("button", { name: "JetBrains Mono" }),
        ).toBeInTheDocument();
        expect(
            screen.getByRole("button", { name: "Fliege Mono" }),
        ).toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: "Fliege Mono" }));

        expect(useSettingsStore.getState().editorFontFamily).toBe(
            "fliege-mono",
        );
    });

    it("renders and persists the inline review toggle in AI settings", () => {
        renderComponent(<SettingsPanel onClose={() => {}} />);

        fireEvent.click(screen.getByRole("button", { name: "AI" }));

        const reviewLabel = screen.getByText("AI change review");
        const reviewRow = reviewLabel.parentElement?.parentElement;
        expect(reviewRow).not.toBeNull();

        const reviewToggle = within(reviewRow as HTMLElement).getByRole(
            "switch",
        );
        expect(reviewToggle).toHaveAttribute("aria-checked", "true");

        const label = screen.getByText("Inline review in editor");
        const row = label.parentElement?.parentElement;
        expect(row).not.toBeNull();

        const toggle = within(row as HTMLElement).getByRole("switch");
        expect(toggle).toHaveAttribute("aria-checked", "true");

        fireEvent.click(toggle);

        expect(useSettingsStore.getState().inlineReviewEnabled).toBe(false);
        expect(toggle).toHaveAttribute("aria-checked", "false");

        fireEvent.click(reviewToggle);

        expect(useSettingsStore.getState().aiReviewEnabled).toBe(false);
        expect(reviewToggle).toHaveAttribute("aria-checked", "false");
        expect(toggle).toBeDisabled();
        expect(useSettingsStore.getState().inlineReviewEnabled).toBe(false);
    });

    it("renders and persists the wikilink hover preview toggle in editor settings", () => {
        renderComponent(<SettingsPanel onClose={() => {}} />);

        fireEvent.click(screen.getByRole("button", { name: "Editor" }));

        const label = screen.getByText("Note preview on hover");
        const row = label.parentElement?.parentElement;
        expect(row).not.toBeNull();

        const toggle = within(row as HTMLElement).getByRole("switch");
        expect(toggle).toHaveAttribute("aria-checked", "true");

        fireEvent.click(toggle);

        expect(useSettingsStore.getState().hoverPreviewEnabled).toBe(false);
        expect(toggle).toHaveAttribute("aria-checked", "false");
    });

    it("renders and persists terminal and Claude Code settings", async () => {
        mockInvoke().mockImplementation(async (command) => {
            if (command === "devtools_check_binary") {
                return { found: true };
            }
            return undefined;
        });

        renderComponent(<SettingsPanel onClose={() => {}} />);

        fireEvent.click(screen.getByRole("button", { name: "Terminal" }));

        fireEvent.change(
            screen.getByPlaceholderText("e.g. FiraCode Nerd Font"),
            {
                target: { value: "FiraCode Nerd Font" },
            },
        );
        expect(useSettingsStore.getState().terminalFontFamily).toBe(
            "FiraCode Nerd Font",
        );

        const fullscreenRow =
            screen.getByText("Fullscreen rendering (experimental)")
                .parentElement?.parentElement;
        expect(fullscreenRow).not.toBeNull();
        fireEvent.click(within(fullscreenRow as HTMLElement).getByRole("switch"));
        expect(useSettingsStore.getState().claudeCodeOptimized).toBe(true);

        expect(await screen.findByText("Skip permissions")).toBeInTheDocument();
        const skipPermissionsRow =
            screen.getByText("Skip permissions").parentElement?.parentElement;
        expect(skipPermissionsRow).not.toBeNull();
        fireEvent.click(
            within(skipPermissionsRow as HTMLElement).getByRole("switch"),
        );
        expect(useSettingsStore.getState().claudeCodeSkipPermissions).toBe(
            true,
        );

        const modelRow = screen.getByText("Model").parentElement?.parentElement;
        expect(modelRow).not.toBeNull();
        fireEvent.change(within(modelRow as HTMLElement).getByRole("combobox"), {
            target: { value: "claude-sonnet-4-6" },
        });
        expect(useSettingsStore.getState().claudeCodeModel).toBe(
            "claude-sonnet-4-6",
        );

        const continueRow =
            screen.getByText("Continue last session").parentElement
                ?.parentElement;
        expect(continueRow).not.toBeNull();
        fireEvent.click(within(continueRow as HTMLElement).getByRole("switch"));
        expect(useSettingsStore.getState().claudeCodeContinueSession).toBe(
            true,
        );

        expect(screen.queryByText("Max turns")).not.toBeInTheDocument();
    });

    it("checks updater metadata manually without starting an install", async () => {
        mockInvoke().mockImplementation(async (command) => {
            if (command === "get_app_update_configuration") {
                return {
                    enabled: true,
                    currentVersion: "0.1.0",
                    channel: "stable",
                    endpoint:
                        "https://updates.example.com/stable/darwin-universal/latest-mac.yml",
                    message: null,
                    update: null,
                };
            }

            if (command === "check_for_app_update") {
                return {
                    enabled: true,
                    currentVersion: "0.1.0",
                    channel: "stable",
                    endpoint:
                        "https://updates.example.com/stable/darwin-universal/latest-mac.yml",
                    message: null,
                    update: {
                        currentVersion: "0.1.0",
                        version: "0.2.0",
                        date: "2026-04-04T12:00:00Z",
                        body: "## Improvements\n- Added multi-target updater metadata.",
                        rawJson: {},
                        target: "darwin-universal",
                        downloadUrl:
                            "https://github.com/example/neverwrite/releases/download/v0.2.0/NeverWrite_0.2.0_macOS_Universal.zip",
                    },
                };
            }

            return undefined;
        });

        renderComponent(<SettingsPanel onClose={() => {}} />);

        fireEvent.click(screen.getByRole("button", { name: "Updates" }));

        expect(
            await screen.findByRole("button", {
                name: "download and install",
            }),
        ).toBeInTheDocument();
        expect(await screen.findByText("v0.2.0")).toBeInTheDocument();
        expect(
            screen.getByText(/Added multi-target updater metadata\./),
        ).toBeInTheDocument();
        expect(mockInvoke()).not.toHaveBeenCalledWith(
            "download_and_install_app_update",
            expect.anything(),
        );
    });

    it("requires explicit confirmation before install when sensitive state exists", async () => {
        vi.mocked(getAllWebviewWindows).mockResolvedValue([
            { label: "main" },
            { label: "note-1" },
        ] as Awaited<ReturnType<typeof getAllWebviewWindows>>);
        localStorage.setItem(
            "neverwrite:window-operational-state:main",
            JSON.stringify({
                label: "main",
                windowMode: "main",
                windowRole: "main",
                windowTitle: "NeverWrite",
                dirtyTabs: ["Draft note"],
                pendingReviewSessions: ["Refactor updater"],
                activeAgentSessions: ["Release cleanup · Streaming response"],
            }),
        );
        localStorage.setItem(
            "neverwrite:window-operational-state:note-1",
            JSON.stringify({
                label: "note-1",
                windowMode: "note",
                windowRole: "detached-note",
                windowTitle: "Detached note",
                dirtyTabs: [],
                pendingReviewSessions: [],
                activeAgentSessions: [],
            }),
        );
        mockInvoke().mockImplementation(async (command) => {
            if (command === "get_app_update_configuration") {
                return {
                    enabled: true,
                    currentVersion: "0.1.0",
                    channel: "stable",
                    endpoint:
                        "https://updates.example.com/stable/darwin-universal/latest-mac.yml",
                    message: null,
                    update: null,
                };
            }

            if (command === "check_for_app_update") {
                return {
                    enabled: true,
                    currentVersion: "0.1.0",
                    channel: "stable",
                    endpoint:
                        "https://updates.example.com/stable/darwin-universal/latest-mac.yml",
                    message: null,
                    update: {
                        currentVersion: "0.1.0",
                        version: "0.2.0",
                        date: "2026-04-04T12:00:00Z",
                        body: "## Added\n\n- In-app install flow.",
                        rawJson: {},
                        target: "darwin-universal",
                        downloadUrl:
                            "https://github.com/example/neverwrite/releases/download/v0.2.0/NeverWrite_0.2.0_macOS_Universal.zip",
                    },
                };
            }

            if (command === "download_and_install_app_update") {
                return undefined;
            }

            return undefined;
        });

        renderComponent(<SettingsPanel onClose={() => {}} />);

        fireEvent.click(screen.getByRole("button", { name: "Updates" }));

        expect(await screen.findByText("v0.2.0")).toBeInTheDocument();

        fireEvent.click(
            screen.getByRole("button", { name: "download and install" }),
        );

        expect(
            await screen.findByText("This update may interrupt active work."),
        ).toBeInTheDocument();
        expect(screen.getByText(/Unsaved editor tabs/)).toBeInTheDocument();
        expect(
            screen.getByText(/Pending inline review or agent changes/),
        ).toBeInTheDocument();
        expect(screen.getByText(/Active agent sessions/)).toBeInTheDocument();
        expect(
            screen.getByText(/Separate operational windows are open/),
        ).toBeInTheDocument();

        fireEvent.click(
            screen.getByRole("button", {
                name: "install anyway",
            }),
        );

        await waitFor(() => {
            expect(mockInvoke()).toHaveBeenCalledWith(
                "download_and_install_app_update",
                {
                    version: "0.2.0",
                    target: "darwin-universal",
                },
            );
        });
    });

    it("revalidates sensitive state before starting install", async () => {
        vi.mocked(getAllWebviewWindows).mockResolvedValue([
            { label: "main" },
        ] as Awaited<ReturnType<typeof getAllWebviewWindows>>);
        mockInvoke().mockImplementation(async (command) => {
            if (command === "get_app_update_configuration") {
                return {
                    enabled: true,
                    currentVersion: "0.1.0",
                    channel: "stable",
                    endpoint:
                        "https://updates.example.com/stable/darwin-universal/latest-mac.yml",
                    message: null,
                    update: null,
                };
            }

            if (command === "check_for_app_update") {
                return {
                    enabled: true,
                    currentVersion: "0.1.0",
                    channel: "stable",
                    endpoint:
                        "https://updates.example.com/stable/darwin-universal/latest-mac.yml",
                    message: null,
                    update: {
                        currentVersion: "0.1.0",
                        version: "0.2.0",
                        date: "2026-04-04T12:00:00Z",
                        body: "## Added\n\n- In-app install flow.",
                        rawJson: {},
                        target: "darwin-universal",
                        downloadUrl:
                            "https://github.com/example/neverwrite/releases/download/v0.2.0/NeverWrite_0.2.0_macOS_Universal.zip",
                    },
                };
            }

            if (command === "download_and_install_app_update") {
                return undefined;
            }

            return undefined;
        });

        renderComponent(<SettingsPanel onClose={() => {}} />);

        fireEvent.click(screen.getByRole("button", { name: "Updates" }));

        expect(await screen.findByText("v0.2.0")).toBeInTheDocument();

        localStorage.setItem(
            "neverwrite:window-operational-state:main",
            JSON.stringify({
                label: "main",
                windowMode: "main",
                windowRole: "main",
                windowTitle: "NeverWrite",
                dirtyTabs: ["Draft note"],
                pendingReviewSessions: [],
                activeAgentSessions: [],
            }),
        );

        fireEvent.click(
            screen.getByRole("button", { name: "download and install" }),
        );

        expect(
            await screen.findByText("This update may interrupt active work."),
        ).toBeInTheDocument();
        expect(mockInvoke()).not.toHaveBeenCalledWith(
            "download_and_install_app_update",
            expect.anything(),
        );
    });
});
