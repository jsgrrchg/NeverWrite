import { openChatSessionInWorkspace } from "../chatPaneMovement";
import { announceChatSubmission } from "./chatSubmissionStore";
import { getArchiveIdentity, getArchiveRoot, useArchivedChatsStore } from "./archivedChatsStore";
import { create, type StateCreator } from "zustand";
import { confirm, openUrl } from "@neverwrite/runtime";
import {
    normalizeEditorFontFamily,
    readSettingsForVault,
    type EditorFontFamily,
    useSettingsStore,
} from "../../../app/store/settingsStore";
import {
    aiCancelTurn,
    aiContinueCustomRuntimeSession,
    aiCreateSession,
    aiDeleteRuntimeSession,
    aiDeleteRuntimeSessionsForVault,
    aiDeleteSessionHistory,
    aiDeleteAllSessionHistories,
    aiForkSessionHistory,
    aiGetTextFileHash,
    aiGetSetupStatus,
    aiListSessions,
    aiListRuntimes,
    aiResumeRuntimeSession,
    aiLoadRuntimeSession,
    aiLoadSession,
    aiLoadSessionHistoryPage,
    aiLoadSessionInventory,
    type AIHistoryLoadIssue,
    type AIHistoryInventory,
    aiPruneSessionHistories,
    aiRespondPermission,
    aiRespondUrlElicitation,
    aiRespondUserInput,
    aiRestoreTextFile,
    aiSaveSessionHistory,
    aiSendMessage,
    aiStartAuth,
    aiStartConversationTurn,
    aiSetConfigOption,
    aiSetMode,
    aiSetModel,
    aiUpdateSetup,
    aiRegisterFileBaseline,
    adoptAiHistoryStorageIdentity as adoptAiHistoryStorageIdentityApi,
    getAiHistoryStorageStatus,
    reconcileAiHistoryStorage,
    listenToAiHistoryStorageChanged,
    type AIHistoryStorageStatus,
    type AIStorageScope,
} from "../api";
import {
    isFileTab,
    isNoteTab,
    selectEditorWorkspaceTabs,
    useEditorStore,
} from "../../../app/store/editorStore";
import { getPreferredWorkspaceChatSessionIdForSession } from "../chatWorkspaceSelectors";
import {
    useVaultStore,
    type VaultNoteChange,
} from "../../../app/store/vaultStore";
import { vaultInvoke } from "../../../app/utils/vaultInvoke";
import {
    canonicalizeVaultScopedPath,
    isAbsoluteVaultPath,
    normalizeVaultPath,
    normalizeVaultRoot,
    pathsMatchVaultScoped,
} from "../../../app/utils/vaultPaths";
import {
    appendSelectionMentionPart,
    createEmptyComposerParts,
    serializeComposerParts,
    serializeComposerPartsForAI,
} from "../composerParts";
import {
    DEFAULT_SCREENSHOT_RETENTION_SECONDS,
    normalizeScreenshotPartTimestamps,
    normalizeScreenshotRetentionSeconds,
} from "../screenshotRetention";
import {
    ensureSessionWorkCycle,
    startNewWorkCycle,
} from "./editedFilesBufferModel";
import {
    applyNonConflictingEdits,
    buildPatchFromTexts,
    computeRestoreAction,
    consolidateTrackedFiles,
    emptyActionLogState,
    finalizeTrackedFiles,
    getTrackedFileReviewState,
    getTrackedFilesForSession,
    hashTextContent,
    keepExactSpans,
    patchIsEmpty,
    rejectAllEdits as actionLogRejectAll,
    rejectExactSpans,
    replaceTrackedFileCurrentText,
    setTrackedFilesForWorkCycle,
    type RestoreAction,
} from "./actionLogModel";
import type { LastRejectUndo, TrackedFile } from "../diff/actionLogTypes";
import type { ResourceReloadMetadata } from "../../../app/store/editorResourceRegistry";
import {
    buildReviewProjectionIndex,
    expandReviewHunkIdsToOverlapClosure,
    type ReviewHunkId,
    resolveReviewHunkIdsToExactSpans,
} from "../diff/reviewProjectionIndex";
import {
    type EditorTarget,
    resolveEditorTargetForTrackedPath,
    resolveFileTargetForPath,
    resolveNoteTargetForPath,
} from "../../editor/editorTargetResolver";
import { getExternalReloadBaselineCandidate } from "../../editor/externalReloadBaselineCache";
import { useUnreadChatsStore } from "./unreadChatsStore";
import { reconcileInheritedAcpOptions } from "../acpSelection";
import { usePinnedChatsStore } from "./pinnedChatsStore";
import { useChatTabsStore } from "./chatTabsStore";
import {
    clearChatRowUiSession,
    replaceChatRowUiSessionId,
    resetChatRowUiStore,
} from "./chatRowUiStore";
import {
    buildSelectionLabel,
    type AIChatAttachment,
    type AIAvailableCommandsPayload,
    type AIChatFileSummary,
    type AIChatMessage,
    type AIChatMessageKind,
    type AIFileDiff,
    type AIFileDiffHunk,
    type AIFileDiffHunkLine,
    type AIChatNoteSummary,
    type AIChatRole,
    type AIChatSession,
    type AIConversation,
    type AcpConversationBinding,
    type AcpContextHandoffMetadata,
    type AIClaudeProviderRouting,
    type AIComposerPart,
    type DraftAttachmentId,
    type AIImageGenerationPayload,
    type AIPermissionRequestPayload,
    type AIPlanUpdatePayload,
    type AIStatusEventPayload,
    type AITokenUsage,
    type AITokenUsagePayload,
    type AIToolActivityPayload,
    type AIUrlElicitationAction,
    type AIUrlElicitationRequestPayload,
    type AIUserInputAction,
    type AIUserInputRequestPayload,
    type AIRuntimeConnectionPayload,
    type AIRuntimeConnectionState,
    type AIRuntimeDescriptor,
    type AISecretPatch,
    type AIRuntimeSetupStatus,
    type AISessionErrorPayload,
    type PersistedSessionHistory,
    type PersistedSessionHistoryPage,
    type ManagedAttachmentId,
    type QueuedChatMessage,
    type QueuedChatMessageStatus,
    type ConversationSelection,
    type ConversationTurnProvenance,
} from "../types";
import {
    ACP_HANDOFF_PROMPT_HEADER,
    buildAcpContextHandoff,
    extractAcpContextHandoffUserMessage,
    isAcpContextHandoffPrompt,
} from "../contextHandoff";
import { isCancellableChatTurnStatus } from "../chatTurnStatus";
import {
    planConversationTurnRoute,
    type ConversationTurnRoute,
} from "../conversationTurnRouting";
import {
    getDefaultConversationSelection,
    getSessionCatalogKey,
    type PreparedConversationTurnCatalog,
} from "../conversationPickerModel";
import {
    deserializeConversationBindings,
    forkConversationBindings,
    getConversationSelection,
    getConversationProviderSelectionBlocker,
    hasConversationHistory,
    normalizeConversationSelectionForSession,
    serializeConversationBindings,
    updateConversationBindingsFromLegacySession,
} from "../conversationModel";
import {
    createConversationScopedValueResolver,
    hasSameCanonicalSessionTopology,
    projectCanonicalConversationContentUpdate,
    projectChatStoreToCanonical,
    projectSessionMapToConversations,
    resolveConversationId,
    resolveLegacySessionId,
} from "./chatStoreConversationProjection";
import {
    getLastTranscriptMessage,
    getSessionTranscriptLength,
    getSessionTranscriptMessages,
    isAssistantTextMessage,
    isIncompletePlanMessage,
    isTurnStartedStatusMessage,
    normalizeSessionTranscript,
    replaceSessionTranscript,
} from "../transcriptModel";
import { getSessionPreview, getSessionTitle } from "../sessionPresentation";
import {
    safeStorageGetItem,
    safeStorageRemoveItem,
    safeStorageSetItem,
    subscribeSafeStorage,
} from "../../../app/utils/safeStorage";
import { logDebug, logError, logWarn } from "../../../app/utils/runtimeLog";
import { CLAUDE_TERMINAL_RUNTIME_ID } from "../utils/runtimeMetadata";
import {
    CLAUDE_TERMINAL_DESCRIPTOR,
    buildClaudeTerminalSetupStatus,
} from "../utils/claudeTerminalRuntime";
import { checkClaudeCodeInstalled } from "../../terminal/claudeCodeTerminal";
import {
    normalizeActivityDisplayMode,
    type ActivityDisplayMode,
} from "../activityDisplayMode";

const AI_PREFS_KEY = "neverwrite.ai.preferences";
const AI_RUNTIME_CACHE_KEY = "neverwrite.ai.runtime-catalog";
type PersistedSessionHistorySummary = Omit<PersistedSessionHistory, "messages">;
type RuntimeTextMessageRole = Extract<AIChatRole, "user" | "assistant">;
let _persistedHistoryCacheVaultPath: string | null = null;
let _persistedHistoryCacheBySessionId = new Map<
    string,
    PersistedSessionHistorySummary
>();
let _defaultRuntimePreferenceVersion = 0;
const AI_AUTO_CONTEXT_KEY_PREFIX = "neverwrite.ai.auto-context:";
const AI_AUTO_CONTEXT_GLOBAL_SCOPE = "__global__";
const TRANSCRIPT_PAGE_SIZE = 60;
const TRACKED_PERSISTED_RECONCILE_DELAY_MS = 260;
const SAVED_CHAT_RECONNECTING_STATUS_EVENT_ID =
    "neverwrite:recovery:reconnecting-saved-chat";
const RUNTIME_CONTEXT_RECOVERY_STATUS_EVENT_ID =
    "neverwrite:recovery:runtime-context";
const CLOSED_SUBAGENT_QUEUE_CANCELLED_STATUS_EVENT_ID =
    "neverwrite:subagent:queue-cancelled";
const SAVED_CHAT_RECONNECTING_STATUS_TITLE = "Reconnecting saved chat...";
const RUNTIME_CONTEXT_RECOVERY_STATUS_TITLE =
    "The AI runtime lost its connection. Reconnecting with saved context...";
const CLOSED_SUBAGENT_QUEUE_CANCELLED_STATUS_TITLE =
    "Queued messages were cancelled because this subagent was closed by its parent thread.";
const SAVED_CHAT_RECONNECT_FAILED_MESSAGE =
    "Could not reconnect this chat. Start a new session with saved transcript context?";
const SAVED_CHAT_RECONNECT_FAILURE_PREFIX =
    "Could not reconnect this chat because the AI runtime ";
const RUNTIME_CONFIGURATION_INVALID_DIAGNOSTIC =
    "The AI runtime configuration is invalid.";
const CUSTOM_RUNTIME_CONTINUATION_STATUS_EVENT_ID =
    "neverwrite:recovery:custom-runtime-continuation";
const CUSTOM_RUNTIME_UNAVAILABLE_MESSAGE =
    "This custom ACP runtime is no longer available. Restore it in Settings or start a new chat with another runtime.";
const CUSTOM_RUNTIME_NO_CONTINUATION_MESSAGE =
    "This runtime cannot continue its previous ACP session. The transcript is still available; start a new chat to keep working.";
export const REMOVED_GEMINI_ACP_COMPOSER_MESSAGE =
    "Gemini ACP is no longer supported by Google.";
const _pendingTrackedPersistedReconcileByKey = new Map<
    string,
    ReturnType<typeof setTimeout>
>();

function clearTrackedPersistedReconciliationTimers() {
    for (const timeoutId of _pendingTrackedPersistedReconcileByKey.values()) {
        clearTimeout(timeoutId);
    }
    _pendingTrackedPersistedReconcileByKey.clear();
}

interface AiPreferences {
    modelId?: string;
    modeId?: string;
    configOptions?: Record<string, string>;
    autoContextEnabled?: boolean;
    requireCmdEnterToSend?: boolean;
    contextUsageBarEnabled?: boolean;
    composerFontSize?: number;
    chatFontSize?: number;
    composerFontFamily?: EditorFontFamily;
    chatFontFamily?: EditorFontFamily;
    editDiffZoom?: number;
    historyRetentionDays?: number;
    screenshotRetentionSeconds?: number;
    toolActivityDisplayMode?: ActivityDisplayMode;
    defaultRuntimeId?: string;
}

interface NormalizedAiPreferences {
    requireCmdEnterToSend: boolean;
    contextUsageBarEnabled: boolean;
    composerFontSize: number;
    chatFontSize: number;
    composerFontFamily: EditorFontFamily;
    chatFontFamily: EditorFontFamily;
    editDiffZoom: number;
    historyRetentionDays: number;
    screenshotRetentionSeconds: number;
    toolActivityDisplayMode: ActivityDisplayMode;
}

const DEFAULT_AI_PREFERENCES: NormalizedAiPreferences = {
    requireCmdEnterToSend: false,
    contextUsageBarEnabled: true,
    composerFontSize: 14,
    chatFontSize: 14,
    composerFontFamily: "system",
    chatFontFamily: "system",
    editDiffZoom: 0.72,
    historyRetentionDays: 0,
    screenshotRetentionSeconds: DEFAULT_SCREENSHOT_RETENTION_SECONDS,
    toolActivityDisplayMode: "collapsed",
};

interface AIRuntimeCatalogSnapshot {
    models: AIRuntimeDescriptor["models"];
    modes: AIRuntimeDescriptor["modes"];
    configOptions: AIRuntimeDescriptor["configOptions"];
}

const GROK_RUNTIME_ID = "grok-acp";

interface QueuedMessageEditState {
    item: QueuedChatMessage;
    originalIndex: number;
    previousItemId: string | null;
    nextItemId: string | null;
    previousComposerParts: AIComposerPart[];
    previousAttachments: AIChatAttachment[];
}

type PreflightFailureRecovery =
    | { kind: "composer" }
    | {
          kind: "queued_item";
          deferredMessage: DeferredQueuedMessage;
      }
    | {
          kind: "queued_edit";
          editState: QueuedMessageEditState;
          editedItem: QueuedChatMessage;
      };

interface DeferredQueuedMessage {
    item: QueuedChatMessage;
    originalIndex: number;
    previousItemId: string | null;
    nextItemId: string | null;
}

// Deferred queue entries are temporarily withheld while the session is busy.
// Paused queues remember which deferred items must be reinstated only after the
// next user-initiated send, so auto-resume does not reorder intent.
interface PausedQueueState {
    reinstateAfterNextManualSend: DeferredQueuedMessage[];
}

interface PendingInterruptedSend {
    item: QueuedChatMessage;
    preserveComposerState?: boolean;
    preflightFailureRecovery?: PreflightFailureRecovery;
    composerSnapshotAlreadyTaken?: boolean;
}

interface ComposerPreflightOwnership {
    token: string;
    item: QueuedChatMessage;
}

interface InterruptedTurnState {
    isStopping: boolean;
    ignoreLateActivity: boolean;
    pendingManualSend?: PendingInterruptedSend;
}

interface UpsertSessionOptions {
    allowUnknownSession?: boolean;
}

function aiPrefsEqual(
    left: Pick<
        ChatStore,
        | "requireCmdEnterToSend"
        | "contextUsageBarEnabled"
        | "composerFontSize"
        | "chatFontSize"
        | "composerFontFamily"
        | "chatFontFamily"
        | "editDiffZoom"
        | "historyRetentionDays"
        | "screenshotRetentionSeconds"
        | "toolActivityDisplayMode"
    >,
    right: NormalizedAiPreferences,
) {
    return (
        left.requireCmdEnterToSend === right.requireCmdEnterToSend &&
        left.contextUsageBarEnabled === right.contextUsageBarEnabled &&
        left.composerFontSize === right.composerFontSize &&
        left.chatFontSize === right.chatFontSize &&
        left.composerFontFamily === right.composerFontFamily &&
        left.chatFontFamily === right.chatFontFamily &&
        left.editDiffZoom === right.editDiffZoom &&
        left.historyRetentionDays === right.historyRetentionDays &&
        left.screenshotRetentionSeconds === right.screenshotRetentionSeconds &&
        left.toolActivityDisplayMode === right.toolActivityDisplayMode
    );
}

function loadAiPreferences(): AiPreferences {
    try {
        const raw = safeStorageGetItem(AI_PREFS_KEY);
        return raw ? (JSON.parse(raw) as AiPreferences) : {};
    } catch {
        return {};
    }
}

function saveAiPreferences(patch: Partial<AiPreferences>) {
    try {
        const current = loadAiPreferences();
        safeStorageSetItem(
            AI_PREFS_KEY,
            JSON.stringify({ ...current, ...patch }),
        );
    } catch {
        // Preference writes are best-effort and should never break chat flows.
    }
}

function saveConfigOptionPreference(optionId: string, value: string) {
    const prefs = loadAiPreferences();
    saveAiPreferences({
        configOptions: { ...prefs.configOptions, [optionId]: value },
    });
}

function getAutoContextStorageKey(vaultPath: string | null) {
    return `${AI_AUTO_CONTEXT_KEY_PREFIX}${vaultPath ?? AI_AUTO_CONTEXT_GLOBAL_SCOPE}`;
}

function loadAutoContextPreference(vaultPath: string | null) {
    try {
        const raw = safeStorageGetItem(getAutoContextStorageKey(vaultPath));
        if (raw === "true") return true;
        if (raw === "false") return false;
    } catch {
        return false;
    }

    const legacyPrefs = loadAiPreferences();
    return legacyPrefs.autoContextEnabled === true;
}

function saveAutoContextPreference(
    vaultPath: string | null,
    autoContextEnabled: boolean,
) {
    try {
        safeStorageSetItem(
            getAutoContextStorageKey(vaultPath),
            String(autoContextEnabled),
        );
    } catch {
        // Auto-context persistence is optional; keep the current session usable.
    }
}

function getNormalizedAiPreferences(): NormalizedAiPreferences {
    const prefs = loadAiPreferences();
    const screenshotRetentionSeconds = normalizeScreenshotRetentionSeconds(
        prefs.screenshotRetentionSeconds,
    );
    if (
        prefs.screenshotRetentionSeconds != null &&
        prefs.screenshotRetentionSeconds !== screenshotRetentionSeconds
    ) {
        saveAiPreferences({ screenshotRetentionSeconds });
    }

    return {
        requireCmdEnterToSend: prefs.requireCmdEnterToSend === true,
        contextUsageBarEnabled: prefs.contextUsageBarEnabled !== false,
        composerFontSize: prefs.composerFontSize ?? 14,
        chatFontSize: prefs.chatFontSize ?? 14,
        composerFontFamily: normalizeEditorFontFamily(prefs.composerFontFamily),
        chatFontFamily: normalizeEditorFontFamily(prefs.chatFontFamily),
        editDiffZoom: prefs.editDiffZoom ?? 0.72,
        historyRetentionDays: prefs.historyRetentionDays ?? 0,
        screenshotRetentionSeconds,
        toolActivityDisplayMode: normalizeActivityDisplayMode(
            prefs.toolActivityDisplayMode,
        ),
    };
}

function loadRuntimeCatalogCache(): Record<string, AIRuntimeCatalogSnapshot> {
    try {
        const raw = safeStorageGetItem(AI_RUNTIME_CACHE_KEY);
        return raw
            ? (JSON.parse(raw) as Record<string, AIRuntimeCatalogSnapshot>)
            : {};
    } catch {
        return {};
    }
}

function saveRuntimeCatalogCache(
    runtimeId: string,
    snapshot: AIRuntimeCatalogSnapshot,
) {
    try {
        const current = loadRuntimeCatalogCache();
        const sanitized = sanitizeRuntimeCatalogSnapshot(runtimeId, snapshot);
        if (!hasRuntimeCatalog(sanitized)) {
            const { [runtimeId]: _removed, ...rest } = current;
            safeStorageSetItem(AI_RUNTIME_CACHE_KEY, JSON.stringify(rest));
            return;
        }
        safeStorageSetItem(
            AI_RUNTIME_CACHE_KEY,
            JSON.stringify({
                ...current,
                [runtimeId]: sanitized,
            }),
        );
    } catch {
        // Cache misses are acceptable; the runtime can always refresh again.
    }
}

function setPersistedHistoryCache(
    vaultPath: string | null,
    histories: PersistedSessionHistory[],
) {
    const state = useChatStore.getState();
    const retainKnown = vaultPath != null && _persistedHistoryCacheVaultPath === vaultPath &&
        state.historyStorageVaultPath === vaultPath &&
        (state.historyLoadError != null || state.historyLoadIssues.length > 0);
    _persistedHistoryCacheVaultPath = vaultPath ?? null;
    const next = retainKnown ? new Map(_persistedHistoryCacheBySessionId) : new Map<string, PersistedSessionHistorySummary>();
    for (const history of histories) next.set(history.session_id, summarizePersistedHistory(history));
    _persistedHistoryCacheBySessionId = next;
}

function upsertPersistedHistoryCache(
    vaultPath: string | null,
    history: PersistedSessionHistory,
) {
    const summary = summarizePersistedHistory(history);
    if (_persistedHistoryCacheVaultPath !== (vaultPath ?? null)) {
        setPersistedHistoryCache(vaultPath, [history]);
        return;
    }

    _persistedHistoryCacheBySessionId.set(summary.session_id, summary);
}

function deletePersistedHistoryCacheEntry(
    vaultPath: string | null,
    historySessionId: string | null | undefined,
) {
    if (!historySessionId) {
        return;
    }

    if (_persistedHistoryCacheVaultPath !== (vaultPath ?? null)) {
        return;
    }

    _persistedHistoryCacheBySessionId.delete(historySessionId);
}

function clearPersistedHistoryCache(vaultPath: string | null) {
    if (_persistedHistoryCacheVaultPath !== (vaultPath ?? null)) {
        return;
    }

    _persistedHistoryCacheBySessionId.clear();
}

function applyAiHistoryStorageSnapshot(
    snapshot: AIHistoryStorageStatus,
    expectedVaultPath?: string,
) {
    // Generations are backend-issued per-vault ordering tokens, not timestamps.
    // They prevent delayed responses or events from restoring an older storage
    // projection after a vault switch or focus recovery.
    const activeVaultPath = useVaultStore.getState().vaultPath;
    if (
        expectedVaultPath != null &&
        (useChatStore.getState().historyStorageVaultPath !== expectedVaultPath ||
            (activeVaultPath != null && activeVaultPath !== expectedVaultPath))
    ) {
        return false;
    }
    let applied = false;
    useChatStore.setState((state) => {
        const current = state.historyStorageStatus;
        if (
            current &&
            (current.vaultKey !== snapshot.vaultKey ||
                current.generation >= snapshot.generation)
        ) {
            return state;
        }
        applied = true;
        return { historyStorageStatus: snapshot };
    });
    return applied;
}

const historyStorageRequests = new Map<string, Promise<AIHistoryStorageStatus>>();

function activateAiHistoryStorageContext(vaultPath: string) {
    const activeVaultPath = useVaultStore.getState().vaultPath;
    useChatStore.setState((state) => {
        if (state.historyStorageVaultPath === vaultPath) return state;
        const canAdoptActiveProjection =
            state.historyStorageVaultPath === null &&
            activeVaultPath === vaultPath;
        return {
            historyStorageVaultPath: vaultPath,
            historyStorageStatus: canAdoptActiveProjection
                ? state.historyStorageStatus
                : null,
        };
    });
}

function canAccessAiHistoryStorageForVault(vaultPath: string) {
    const state = useChatStore.getState();
    // Moving and recovery states block normal history I/O so a renderer cannot
    // load from or persist to a root that is not yet canonical.
    return (
        state.historyStorageVaultPath !== vaultPath ||
        state.historyStorageStatus === null ||
        state.historyStorageStatus.status === "ready"
    );
}

/**
 * `sessionInventoryLoaded` only says discovery finished. When saved chats could
 * not be read in full, a missing session is unknown rather than gone, so
 * references to it must be kept.
 */
export function isAiHistoryInventoryComplete(
    state: Pick<
        ChatStore,
        | "historyLoadError"
        | "historyStorageError"
        | "historyLoadIssues"
        | "historyStorageStatus"
    >,
) {
    return (
        !state.historyLoadError &&
        !state.historyStorageError &&
        state.historyLoadIssues.length === 0 &&
        (state.historyStorageStatus === null ||
            state.historyStorageStatus.status === "ready")
    );
}

const historyInventoryRequests = new Map<string, Promise<AIHistoryInventory>>();

async function loadAiHistoryInventory(vaultPath: string) {
    const isCurrent = () => useVaultStore.getState().vaultPath === vaultPath;
    if (isCurrent()) useChatStore.setState({ isHistoryInventoryLoading: true });
    try {
        let request = historyInventoryRequests.get(vaultPath);
        if (!request) {
            request = aiLoadSessionInventory(vaultPath).finally(() => {
                if (historyInventoryRequests.get(vaultPath) === request) historyInventoryRequests.delete(vaultPath);
            });
            historyInventoryRequests.set(vaultPath, request);
        }
        const inventory = await request;
        if (isCurrent()) useChatStore.setState({
            historyLoadIssues: inventory.issues,
            historyLoadError: null,
        });
        return inventory.histories.filter(hasPersistedHistoryContent);
    } catch (error) {
        if (isCurrent()) useChatStore.setState({
            historyLoadError: getAiErrorMessage(error, "Saved chats could not be loaded."),
        });
        throw error;
    } finally {
        if (isCurrent()) useChatStore.setState({ isHistoryInventoryLoading: false });
    }
}

async function refreshPersistedHistoryInventory(vaultPath: string) {
    if (!canAccessAiHistoryStorageForVault(vaultPath)) return;
    const histories = await loadAiHistoryInventory(vaultPath);
    applyPersistedHistoryInventory(vaultPath, histories);
}

function applyPersistedHistoryInventory(
    vaultPath: string,
    histories: PersistedSessionHistory[],
) {
    if (useVaultStore.getState().vaultPath !== vaultPath) return;
    setPersistedHistoryCache(vaultPath, histories);
    useChatStore.setState((state) => {
        const persistedIds = new Set(histories.map((history) => history.session_id));
        const nextSessionsById = Object.fromEntries(
            Object.entries(state.sessionsById).filter(([, session]) => {
                if (getSessionVaultPath(session) !== vaultPath) return true;
                if (session.runtimeState !== "persisted_only") return true;
                if (state.historyLoadIssues.length > 0 || state.historyLoadError) return true;
                return persistedIds.has(session.historySessionId);
            }),
        );
        const existingByHistoryId = new Map(
            Object.values(nextSessionsById).map((session) => [
                session.historySessionId,
                session,
            ]),
        );
        for (const history of histories) {
            const existing = existingByHistoryId.get(history.session_id);
            if (existing) {
                nextSessionsById[existing.sessionId] =
                    applyPersistedHistoryMetadata(existing, history);
                continue;
            }
            const restored = createPersistedSession(
                history,
                state.runtimes,
                vaultPath,
            );
            if (restored) {
                nextSessionsById[restored.sessionId] = restored;
            }
        }
        return {
            sessionsById: nextSessionsById,
            sessionOrder: reconcileSessionOrder(state.sessionOrder, nextSessionsById),
        };
    });
}

function getPersistedHistoryFromCache(
    vaultPath: string | null,
    historySessionId: string | null | undefined,
) {
    if (!historySessionId) {
        return null;
    }

    if (_persistedHistoryCacheVaultPath !== (vaultPath ?? null)) {
        return null;
    }

    return _persistedHistoryCacheBySessionId.get(historySessionId) ?? null;
}

function getPersistedHistorySessionId(sessionId: string) {
    if (!sessionId.startsWith("persisted:")) {
        return null;
    }

    return sessionId.slice("persisted:".length) || null;
}

function getRuntimeHistorySessionId(session: AIChatSession) {
    return (
        session.historySessionId ||
        getPersistedHistorySessionId(session.sessionId) ||
        session.sessionId
    );
}

function getLiveRuntimeSessionId(session: AIChatSession) {
    return session.runtimeSessionId?.trim() || session.sessionId;
}

function getRuntimeResumeSessionId(session: AIChatSession) {
    const bindings = session.conversationBindings;
    const activeBinding = bindings?.providerBindings.find(
        (binding) => binding.bindingId === bindings.activeBindingId,
    );
    return (
        (activeBinding?.runtimeId === session.runtimeId
            ? activeBinding.runtimeSessionId?.trim()
            : null) ||
        session.runtimeSessionId?.trim() ||
        getRuntimeHistorySessionId(session)
    );
}

function isLiveRuntimeSession(session: AIChatSession) {
    return (
        session.runtimeState === "live" &&
        getPersistedHistorySessionId(session.sessionId) === null
    );
}

function cannotPromptSession(session: AIChatSession) {
    return isClosedSubagentSession(session) ||
        (session.runtimeId === "codex-acp" && Boolean(session.parentSessionId));
}

function isClosedSubagentSession(session: AIChatSession) {
    return Boolean(session.parentSessionId && session.closedAt);
}

function getRuntimeConnectionRootSessionId(
    sessionsById: Record<string, AIChatSession>,
    sessionId: string,
) {
    let currentSessionId = sessionId;
    const visitedSessionIds = new Set<string>();
    while (!visitedSessionIds.has(currentSessionId)) {
        visitedSessionIds.add(currentSessionId);
        const parentSessionId = sessionsById[currentSessionId]?.parentSessionId;
        if (!parentSessionId || !sessionsById[parentSessionId]) {
            return currentSessionId;
        }
        currentSessionId = parentSessionId;
    }
    return sessionId;
}

function isRemovedGeminiAcpSession(session: Pick<AIChatSession, "runtimeId">) {
    return session.runtimeId === "gemini-acp";
}

function getSavedChatReconnectFailureMessage(runtimeError: string) {
    if (runtimeError.includes(RUNTIME_CONFIGURATION_INVALID_DIAGNOSTIC)) {
        return `${SAVED_CHAT_RECONNECT_FAILURE_PREFIX}configuration is invalid. Review its configuration and try again.`;
    }

    return SAVED_CHAT_RECONNECT_FAILED_MESSAGE;
}

function isSavedChatReconnectFailureMessage(message: string) {
    return (
        message === SAVED_CHAT_RECONNECT_FAILED_MESSAGE ||
        message.startsWith(SAVED_CHAT_RECONNECT_FAILURE_PREFIX)
    );
}

function getWorkspaceHistorySessionIdForSession(sessionId: string) {
    return useChatTabsStore.getState().tabs.find(
        candidate => candidate.sessionId === sessionId,
    )?.historySessionId ?? null;
}

function summarizePersistedHistory(
    history: PersistedSessionHistory,
): PersistedSessionHistorySummary {
    const { messages: _messages, ...summary } = history;
    return summary;
}

function hasRuntimeCatalog(snapshot: AIRuntimeCatalogSnapshot) {
    return (
        snapshot.models.length > 0 ||
        snapshot.modes.length > 0 ||
        snapshot.configOptions.length > 0
    );
}

function runtimeDropsSyntheticAutoModel(runtimeId: string) {
    return runtimeId === GROK_RUNTIME_ID;
}

function isSyntheticAutoModel(model: AIRuntimeDescriptor["models"][number]) {
    return model.id === "auto";
}

function isSyntheticAutoModelConfigOption(
    option: AIRuntimeDescriptor["configOptions"][number],
) {
    return (
        option.category === "model" &&
        option.value === "auto" &&
        option.options.length <= 1 &&
        option.options.every((item) => item.value === "auto")
    );
}

function sanitizeRuntimeCatalogSnapshot(
    runtimeId: string,
    snapshot: AIRuntimeCatalogSnapshot,
): AIRuntimeCatalogSnapshot {
    if (!runtimeDropsSyntheticAutoModel(runtimeId)) {
        return snapshot;
    }

    const models = snapshot.models.filter(
        (model) => !isSyntheticAutoModel(model),
    );
    const configOptions = snapshot.configOptions
        .filter((option) => !isSyntheticAutoModelConfigOption(option))
        .map((option) => {
            if (option.category !== "model") {
                return option;
            }

            const options = option.options.filter(
                (item) => item.value !== "auto",
            );
            if (options.length === option.options.length) {
                return option;
            }

            return {
                ...option,
                value:
                    option.value === "auto"
                        ? (options[0]?.value ?? "")
                        : option.value,
                options,
            };
        })
        .filter(
            (option) =>
                option.category !== "model" || option.options.length > 0,
        );

    return {
        models,
        modes: snapshot.modes,
        configOptions,
    };
}

function getRuntimeCatalogSnapshot(
    session: Pick<AIChatSession, "models" | "modes" | "configOptions">,
): AIRuntimeCatalogSnapshot {
    return {
        models: session.models,
        modes: session.modes,
        configOptions: session.configOptions,
    };
}

function selectedSessionConfigValue(
    session: Pick<AIChatSession, "modelId" | "modeId">,
    option: AIRuntimeDescriptor["configOptions"][number],
): string {
    if (option.category === "model") {
        return session.modelId.trim().length > 0
            ? session.modelId
            : option.value;
    }

    if (option.category === "mode") {
        return session.modeId;
    }

    return option.value;
}

function secretPatchChanged(patch: AISecretPatch) {
    return patch.action !== "unchanged";
}

function getPersistedHistoryCatalogSnapshot(
    history: Pick<
        PersistedSessionHistory,
        "models" | "modes" | "config_options"
    >,
): AIRuntimeCatalogSnapshot {
    return {
        models: (history.models ?? []).map((model) => ({
            id: model.id,
            runtimeId: model.runtime_id,
            name: model.name,
            description: model.description,
            agentType: model.agent_type ?? undefined,
        })),
        modes: (history.modes ?? []).map((mode) => ({
            id: mode.id,
            runtimeId: mode.runtime_id,
            name: mode.name,
            description: mode.description,
            disabled: mode.disabled,
        })),
        configOptions: (history.config_options ?? []).map((option) => ({
            id: option.id,
            runtimeId: option.runtime_id,
            category: option.category,
            label: option.label,
            description: option.description ?? undefined,
            type: option.type,
            value: option.value,
            options: option.options.map((item) => ({
                value: item.value,
                label: item.label,
                description: item.description ?? undefined,
                agentType: item.agent_type ?? undefined,
            })),
        })),
    };
}

function hydrateSessionCatalogFromSnapshot(
    session: AIChatSession,
    snapshot: AIRuntimeCatalogSnapshot,
): AIChatSession {
    const sessionCatalog = sanitizeRuntimeCatalogSnapshot(
        session.runtimeId,
        getRuntimeCatalogSnapshot(session),
    );
    session = {
        ...session,
        modelId:
            runtimeDropsSyntheticAutoModel(session.runtimeId) &&
            session.modelId === "auto"
                ? ""
                : session.modelId,
        models: sessionCatalog.models,
        modes: sessionCatalog.modes,
        configOptions: sessionCatalog.configOptions,
    };
    snapshot = sanitizeRuntimeCatalogSnapshot(session.runtimeId, snapshot);
    if (!hasRuntimeCatalog(snapshot)) {
        return session;
    }

    const optionValues = new Map(
        session.configOptions.map((option) => [option.id, option.value]),
    );
    const models = session.models.length > 0 ? session.models : snapshot.models;
    const modes = session.modes.length > 0 ? session.modes : snapshot.modes;
    const configOptions =
        session.configOptions.length > 0
            ? session.configOptions
            : snapshot.configOptions.map((option) => ({
                  ...option,
                  value:
                      optionValues.get(option.id) ??
                      selectedSessionConfigValue(session, option),
              }));

    if (
        models === session.models &&
        modes === session.modes &&
        configOptions === session.configOptions
    ) {
        return session;
    }

    return synchronizeSessionConfigSelections({
        ...session,
        models,
        modes,
        configOptions,
    });
}

function synchronizeSessionConfigSelections(
    session: AIChatSession,
): AIChatSession {
    if (session.configOptions.length === 0) {
        return session;
    }

    let changed = false;
    const configOptions = session.configOptions.map((option) => {
        const nextValue = selectedSessionConfigValue(session, option);

        if (nextValue === option.value) {
            return option;
        }

        changed = true;
        return {
            ...option,
            value: nextValue,
        };
    });

    if (!changed) {
        return session;
    }

    return {
        ...session,
        configOptions,
    };
}

function hydrateSessionCatalogFromRuntime(
    session: AIChatSession,
    runtime: AIRuntimeDescriptor | undefined,
): AIChatSession {
    if (!runtime) {
        return session;
    }

    return hydrateSessionCatalogFromSnapshot(session, {
        models: runtime.models,
        modes: runtime.modes,
        configOptions: runtime.configOptions,
    });
}

async function ensureLiveSessionForAgentConfigChange(
    sessionId: string,
): Promise<string | null> {
    const session = useChatStore.getState().sessionsById[sessionId];
    if (!session) return null;
    if (isLiveRuntimeSession(session)) return sessionId;
    if (
        !session.isPersistedSession &&
        getPersistedHistorySessionId(session.sessionId) === null
    ) {
        return sessionId;
    }

    const resumedSessionId = await useChatStore
        .getState()
        .resumeSession(sessionId);
    if (!resumedSessionId) {
        return null;
    }

    const resumedSession =
        useChatStore.getState().sessionsById[resumedSessionId] ?? null;
    return resumedSession && isLiveRuntimeSession(resumedSession)
        ? resumedSessionId
        : null;
}

function sessionHasAgentCatalog(
    session: Pick<AIChatSession, "models" | "modes" | "configOptions">,
) {
    return hasRuntimeCatalog(getRuntimeCatalogSnapshot(session));
}

async function ensureSessionAgentCatalogLoaded(
    sessionId: string,
): Promise<string | null> {
    let session = useChatStore.getState().sessionsById[sessionId] ?? null;
    if (!session) return null;

    if (!sessionHasAgentCatalog(session)) {
        const persisted = getPersistedHistoryFromCache(
            session.vaultPath ?? useVaultStore.getState().vaultPath,
            session.historySessionId,
        );
        if (persisted) {
            useChatStore
                .getState()
                .upsertSession(
                    applyPersistedHistoryMetadata(session, persisted),
                );
            session =
                useChatStore.getState().sessionsById[session.sessionId] ??
                session;
        }

        if (!isLiveRuntimeSession(session)) {
            const liveSessionId =
                await ensureLiveSessionForAgentConfigChange(sessionId);
            if (!liveSessionId) {
                return null;
            }
            session =
                useChatStore.getState().sessionsById[liveSessionId] ?? null;
            if (!session) {
                return null;
            }
        }

        if (!sessionHasAgentCatalog(session)) {
            try {
                if (getPersistedHistorySessionId(session.sessionId)) {
                    return null;
                }
                const loaded = await aiLoadSession(session.sessionId);
                const latest =
                    useChatStore.getState().sessionsById[session.sessionId] ??
                    session;
                useChatStore.getState().upsertSession({
                    ...loaded,
                    historySessionId:
                        latest.historySessionId ?? loaded.historySessionId,
                    vaultPath: latest.vaultPath ?? loaded.vaultPath ?? null,
                    persistedCreatedAt:
                        latest.persistedCreatedAt ??
                        loaded.persistedCreatedAt ??
                        null,
                    persistedUpdatedAt:
                        latest.persistedUpdatedAt ??
                        loaded.persistedUpdatedAt ??
                        null,
                    persistedTitle:
                        latest.persistedTitle ?? loaded.persistedTitle ?? null,
                    customTitle:
                        latest.customTitle ?? loaded.customTitle ?? null,
                    persistedPreview:
                        latest.persistedPreview ??
                        loaded.persistedPreview ??
                        null,
                    persistedMessageCount:
                        latest.persistedMessageCount ??
                        loaded.persistedMessageCount ??
                        loaded.messages.length,
                    loadedPersistedMessageStart:
                        latest.loadedPersistedMessageStart ??
                        loaded.loadedPersistedMessageStart ??
                        null,
                    isLoadingPersistedMessages:
                        latest.isLoadingPersistedMessages ??
                        loaded.isLoadingPersistedMessages ??
                        false,
                });
            } catch {
                // Leave the session usable even if backend catalog refresh fails.
            }
        }
    }

    const resolved =
        useChatStore.getState().sessionsById[session.sessionId] ?? null;
    return resolved ? resolved.sessionId : null;
}

type PreparedAgentConfigSession =
    | { kind: "abort" }
    | { kind: "live"; session: AIChatSession }
    | { kind: "preference-only"; session: AIChatSession };

type AgentConfigMutationArgs = {
    requestedSessionId?: string;
    change: AgentSelectionChange;
    applyLocal(session: AIChatSession): AIChatSession;
    applyRemote(session: AIChatSession): Promise<AIChatSession>;
    persistPreference(): void;
    errorMessage: string;
};

async function prepareSessionForAgentConfigMutation(
    requestedSessionId?: string,
): Promise<PreparedAgentConfigSession> {
    const resolvedSessionId =
        requestedSessionId ?? useChatStore.getState().activeSessionId;
    if (!resolvedSessionId) {
        return { kind: "abort" };
    }

    let session = useChatStore.getState().sessionsById[resolvedSessionId];
    if (!session || session.isResumingSession) {
        return { kind: "abort" };
    }

    if (!isLiveRuntimeSession(session)) {
        const liveSessionId =
            await ensureLiveSessionForAgentConfigChange(resolvedSessionId);
        if (
            liveSessionId &&
            liveSessionId !== resolvedSessionId &&
            useChatStore.getState().sessionsById[liveSessionId]
        ) {
            session = useChatStore.getState().sessionsById[liveSessionId]!;
        } else if (session.isPersistedSession) {
            return { kind: "abort" };
        }
    }

    if (isLiveRuntimeSession(session) && !sessionHasAgentCatalog(session)) {
        await ensureSessionAgentCatalogLoaded(session.sessionId);
        session =
            useChatStore.getState().sessionsById[session.sessionId] ?? session;
    }

    if (!isLiveRuntimeSession(session)) {
        return { kind: "preference-only", session };
    }

    return { kind: "live", session };
}

function getModelConfigOption(session: Pick<AIChatSession, "configOptions">) {
    return session.configOptions.find((option) => option.category === "model");
}

function getModeConfigOption(session: Pick<AIChatSession, "configOptions">) {
    return session.configOptions.find(
        (option) => option.category === "mode" || option.id === "mode",
    );
}

function getConfigOptionValue(
    session: Pick<AIChatSession, "configOptions">,
    optionId: string,
) {
    return session.configOptions.find((option) => option.id === optionId)
        ?.value;
}

function removeSessionMapEntry<T>(
    map: Record<string, T>,
    sessionId: string,
): Record<string, T> {
    if (!(sessionId in map)) {
        return map;
    }

    const next = { ...map };
    delete next[sessionId];
    return next;
}

function supportsModelSelection(
    session: Pick<AIChatSession, "models" | "configOptions">,
    modelId: string,
) {
    const modelConfig = getModelConfigOption(session);
    if (modelConfig) {
        return modelConfig.options.some((option) => option.value === modelId);
    }

    return session.models.some((model) => model.id === modelId);
}

function getSelectedSessionModelId(
    session: Pick<AIChatSession, "modelId" | "configOptions">,
) {
    return getModelConfigOption(session)?.value ?? session.modelId;
}

function getSessionModelAgentType(
    session: Pick<AIChatSession, "models" | "configOptions">,
    modelId: string,
) {
    const modelConfigOption = getModelConfigOption(session);
    const configOptionAgentType = modelConfigOption?.options.find(
        (option) => option.value === modelId,
    )?.agentType;
    if (configOptionAgentType) {
        return configOptionAgentType;
    }

    return session.models.find((model) => model.id === modelId)?.agentType;
}

function getSessionModelLabel(
    session: Pick<AIChatSession, "models" | "configOptions">,
    modelId: string,
) {
    const modelConfigOption = getModelConfigOption(session);
    return (
        modelConfigOption?.options.find((option) => option.value === modelId)
            ?.label ??
        session.models.find((model) => model.id === modelId)?.name ??
        modelId
    );
}

function sessionHasAgentTurns(session: AIChatSession) {
    return (
        session.messages.length > 0 || (session.persistedMessageCount ?? 0) > 0
    );
}

function getBlockedGrokModelSwitchMessage(
    session: AIChatSession,
    targetModelId: string,
) {
    if (
        session.runtimeId !== GROK_RUNTIME_ID ||
        !sessionHasAgentTurns(session)
    ) {
        return null;
    }

    const currentModelId = getSelectedSessionModelId(session);
    if (!currentModelId || currentModelId === targetModelId) {
        return null;
    }

    const currentAgentType = getSessionModelAgentType(session, currentModelId);
    const targetAgentType = getSessionModelAgentType(session, targetModelId);
    if (
        !currentAgentType ||
        !targetAgentType ||
        currentAgentType === targetAgentType
    ) {
        return null;
    }

    return `Start a new Grok chat to switch to ${getSessionModelLabel(session, targetModelId)}.`;
}

function applyLocalModelSelection(
    session: AIChatSession,
    modelId: string,
): AIChatSession {
    return {
        ...session,
        modelId,
        configOptions: session.configOptions.map((option) =>
            option.category === "model"
                ? { ...option, value: modelId }
                : option,
        ),
    };
}

type AgentSelectionChange =
    | { kind: "model"; value: string }
    | { kind: "mode"; value: string }
    | { kind: "config"; optionId: string; value: string };

function applyLocalModeSelection(
    session: AIChatSession,
    modeId: string,
): AIChatSession {
    return {
        ...session,
        modeId,
    };
}

function applyLocalConfigOptionSelection(
    session: AIChatSession,
    optionId: string,
    value: string,
): AIChatSession {
    if (optionId === "model") {
        return applyLocalModelSelection(session, value);
    }

    return {
        ...session,
        configOptions: session.configOptions.map((option) =>
            option.id === optionId ? { ...option, value } : option,
        ),
    };
}

function persistModelPreference(modelId: string) {
    saveAiPreferences({ modelId });
}

function persistModePreference(modeId: string) {
    saveAiPreferences({ modeId });
}

function persistConfigOptionSelectionPreference(
    optionId: string,
    value: string,
) {
    if (optionId === "model") {
        persistModelPreference(value);
        return;
    }

    saveConfigOptionPreference(optionId, value);
}

function sessionReflectsAgentSelectionChange(
    session: AIChatSession,
    change: AgentSelectionChange,
) {
    switch (change.kind) {
        case "model":
            return (
                session.modelId === change.value ||
                getModelConfigOption(session)?.value === change.value
            );
        case "mode":
            return (
                session.modeId === change.value ||
                getModeConfigOption(session)?.value === change.value
            );
        case "config":
            if (change.optionId === "model") {
                return (
                    session.modelId === change.value ||
                    getConfigOptionValue(session, "model") === change.value
                );
            }

            if (change.optionId === "mode") {
                return (
                    session.modeId === change.value ||
                    getConfigOptionValue(session, "mode") === change.value
                );
            }

            return (
                getConfigOptionValue(session, change.optionId) === change.value
            );
    }
}

function resolveAgentSelectionMutationResult(
    latestSession: AIChatSession | null | undefined,
    returnedSession: AIChatSession,
    change: AgentSelectionChange,
) {
    if (!latestSession) {
        return returnedSession;
    }

    const latestMatches = sessionReflectsAgentSelectionChange(
        latestSession,
        change,
    );
    const returnedMatches = sessionReflectsAgentSelectionChange(
        returnedSession,
        change,
    );

    if (!latestMatches || returnedMatches) {
        return returnedSession;
    }

    // The mutation response may arrive after a newer optimistic selection has
    // already updated the live session. In that race, preserve the newer local
    // choice instead of letting the stale response roll it back.
    return synchronizeSessionConfigSelections({
        ...returnedSession,
        modelId: latestSession.modelId,
        modeId: latestSession.modeId,
        configOptions: latestSession.configOptions,
        models:
            latestSession.models.length > 0
                ? latestSession.models
                : returnedSession.models,
        modes:
            latestSession.modes.length > 0
                ? latestSession.modes
                : returnedSession.modes,
        effortsByModel:
            latestSession.effortsByModel &&
            Object.keys(latestSession.effortsByModel).length > 0
                ? latestSession.effortsByModel
                : returnedSession.effortsByModel,
    });
}

async function applyAgentConfigMutation({
    requestedSessionId,
    change,
    applyLocal,
    applyRemote,
    persistPreference,
    errorMessage,
}: AgentConfigMutationArgs): Promise<void> {
    const preparedSession =
        await prepareSessionForAgentConfigMutation(requestedSessionId);
    if (preparedSession.kind === "abort") {
        return;
    }

    if (preparedSession.kind === "preference-only") {
        const { session } = preparedSession;
        useChatStore.setState((state) => {
            const currentSession = state.sessionsById[session.sessionId];
            if (!currentSession) {
                return {};
            }

            const hydratedSession = hydrateSessionCatalogFromRuntime(
                currentSession,
                state.runtimes.find(
                    (runtime) =>
                        runtime.runtime.id === currentSession.runtimeId,
                ),
            );
            const nextSession = applyLocal(hydratedSession);

            return {
                sessionsById: {
                    ...state.sessionsById,
                    [session.sessionId]: nextSession,
                },
                tokenUsageBySessionId:
                    currentSession.modelId !== nextSession.modelId
                        ? removeSessionMapEntry(
                              state.tokenUsageBySessionId,
                              session.sessionId,
                          )
                        : state.tokenUsageBySessionId,
            };
        });
        persistPreference();
        return;
    }

    const { session } = preparedSession;
    try {
        const updatedSession = await applyRemote(session);
        useChatStore
            .getState()
            .upsertSession(
                resolveAgentSelectionMutationResult(
                    useChatStore.getState().sessionsById[session.sessionId],
                    updatedSession,
                    change,
                ),
            );
        persistPreference();
    } catch (error) {
        useChatStore.getState().applySessionError({
            session_id: session.sessionId,
            message: getAiErrorMessage(error, errorMessage),
        });
    }
}

function mergeRuntimeCatalog(
    runtime: AIRuntimeDescriptor,
    snapshot: AIRuntimeCatalogSnapshot | undefined,
): AIRuntimeDescriptor {
    snapshot = snapshot
        ? sanitizeRuntimeCatalogSnapshot(runtime.runtime.id, snapshot)
        : undefined;
    if (!snapshot || !hasRuntimeCatalog(snapshot)) {
        return runtime;
    }

    return {
        ...runtime,
        models: snapshot.models,
        modes: snapshot.modes,
        configOptions: snapshot.configOptions,
    };
}

function hydrateRuntimesFromCache(runtimes: AIRuntimeDescriptor[]) {
    const cache = loadRuntimeCatalogCache();
    return runtimes.map((runtime) =>
        mergeRuntimeCatalog(runtime, cache[runtime.runtime.id]),
    );
}

function hydrateRuntimesFromSessions(
    runtimes: AIRuntimeDescriptor[],
    sessions: AIChatSession[],
) {
    return sessions.reduce((currentRuntimes, session) => {
        const snapshot = getRuntimeCatalogSnapshot(session);
        if (!hasRuntimeCatalog(snapshot)) {
            return currentRuntimes;
        }

        saveRuntimeCatalogCache(session.runtimeId, snapshot);

        return currentRuntimes.map((runtime) =>
            runtime.runtime.id === session.runtimeId
                ? mergeRuntimeCatalog(runtime, snapshot)
                : runtime,
        );
    }, runtimes);
}

interface ChatStore {
    runtimeConnectionByRuntimeId: Record<string, AIRuntimeConnectionState>;
    setupStatusByRuntimeId: Record<string, AIRuntimeSetupStatus>;
    runtimes: AIRuntimeDescriptor[];
    preparedTurnCatalogByConversationId: Record<
        string,
        PreparedConversationTurnCatalog
    >;
    /** Canonical chat authority. AIChatSession below is a compatibility view. */
    conversationsById: Record<string, AIConversation>;
    bindingsById: Record<string, AcpConversationBinding>;
    conversationOrder: string[];
    activeConversationId: string | null;
    conversationIdBySessionRef: Record<string, string>;
    sessionIdByConversationId: Record<string, string>;
    sessionsById: Record<string, AIChatSession>;
    sessionOrder: string[];
    pendingAvailableCommandsBySessionId: Record<
        string,
        AIAvailableCommandsPayload["commands"]
    >;
    activeSessionId: string | null;
    lastFocusedSessionId: string | null;
    defaultRuntimeId: string | null;
    selectedRuntimeId: string | null;
    isInitializing: boolean;
    sessionInventoryLoaded: boolean;
    historyStorageVaultPath: string | null;
    historyStorageStatus: AIHistoryStorageStatus | null;
    historyStorageError: string | null;
    historyLoadError: string | null;
    historyLoadIssues: AIHistoryLoadIssue[];
    isHistoryInventoryLoading: boolean;
    notePickerOpen: boolean;
    autoContextEnabled: boolean;
    requireCmdEnterToSend: boolean;
    contextUsageBarEnabled: boolean;
    composerFontSize: number;
    chatFontSize: number;
    composerFontFamily: EditorFontFamily;
    chatFontFamily: EditorFontFamily;
    editDiffZoom: number;
    historyRetentionDays: number;
    screenshotRetentionSeconds: number;
    toolActivityDisplayMode: ActivityDisplayMode;
    composerPartsBySessionId: Record<string, AIComposerPart[]>;
    composerPartsByConversationId: Record<string, AIComposerPart[]>;
    queuedMessagesBySessionId: Record<string, QueuedChatMessage[]>;
    queuedMessagesByConversationId: Record<string, QueuedChatMessage[]>;
    queuedMessageEditBySessionId: Record<string, QueuedMessageEditState>;
    queuedMessageEditByConversationId: Record<string, QueuedMessageEditState>;
    activeQueuedMessageBySessionId: Record<string, DeferredQueuedMessage>;
    activeQueuedMessageByConversationId: Record<
        string,
        DeferredQueuedMessage
    >;
    pausedQueueBySessionId: Record<string, PausedQueueState>;
    pausedQueueByConversationId: Record<string, PausedQueueState>;
    interruptedTurnStateBySessionId: Record<string, InterruptedTurnState>;
    interruptedTurnStateByConversationId: Record<
        string,
        InterruptedTurnState
    >;
    tokenUsageBySessionId: Record<string, AITokenUsage>;
    tokenUsageByConversationId: Record<string, AITokenUsage>;
    initialize: (options?: {
        createDefaultSession?: boolean;
    }) => Promise<ChatInitializationResult>;
    refreshAiHistoryStorageStatus: (vaultPath: string) => Promise<void>;
    retryAiHistoryLoad: (vaultPath: string) => Promise<void>;
    changeAiHistoryStorage: (
        vaultPath: string,
        targetScope: AIStorageScope,
        sourceVaultKey?: string,
    ) => Promise<boolean>;
    adoptAiHistoryStorageIdentity: (
        vaultPath: string,
        expectedPreviousFilesystemIdentity: string,
        expectedCurrentFilesystemIdentity: string,
    ) => Promise<boolean>;
    reconcileRestoredWorkspaceTabs: (
        tabs: Array<{
            id: string;
            sessionId: string;
            historySessionId?: string | null;
            runtimeId?: string | null;
        }>,
        activeTabId?: string | null,
    ) => Promise<void>;
    syncAutoContextForVault: (vaultPath: string | null) => void;
    setSelectedRuntime: (runtimeId: string | null) => void;
    setDefaultRuntime: (runtimeId: string | null) => void;
    getDefaultNewChatRuntimeId: () => string | null;
    refreshRuntimeCatalog: () => Promise<void>;
    refreshSetupStatus: (runtimeId?: string) => Promise<void>;
    saveSetup: (input: {
        runtimeId?: string;
        customBinaryPath?: string;
        claudeProviderRouting?: AIClaudeProviderRouting;
        codexApiKey: AISecretPatch;
        openaiApiKey: AISecretPatch;
        xaiApiKey?: AISecretPatch;
        kiloApiKey?: AISecretPatch;
        gatewayBaseUrl?: string;
        gatewayHeaders: AISecretPatch;
        anthropicBaseUrl?: string;
        anthropicBedrockBaseUrl?: string;
        anthropicCustomHeaders: AISecretPatch;
        anthropicAuthToken: AISecretPatch;
        anthropicApiKey?: AISecretPatch;
    }) => Promise<void>;
    startAuth: (input: {
        runtimeId?: string;
        methodId: string;
        customBinaryPath?: string;
        claudeProviderRouting?: AIClaudeProviderRouting;
        codexApiKey: AISecretPatch;
        openaiApiKey: AISecretPatch;
        xaiApiKey?: AISecretPatch;
        kiloApiKey?: AISecretPatch;
        gatewayBaseUrl?: string;
        gatewayHeaders: AISecretPatch;
        anthropicBaseUrl?: string;
        anthropicBedrockBaseUrl?: string;
        anthropicCustomHeaders: AISecretPatch;
        anthropicAuthToken: AISecretPatch;
        anthropicApiKey?: AISecretPatch;
    }) => Promise<void>;
    upsertSession: (
        session: AIChatSession,
        activate?: boolean,
        options?: UpsertSessionOptions,
    ) => void;
    dismissMessage: (sessionId: string, messageId: string) => void;
    dismissDiscardedRootsBanner: (sessionId: string) => void;
    applySessionError: (payload: AISessionErrorPayload) => void;
    applyRuntimeConnection: (payload: AIRuntimeConnectionPayload) => void;
    applyTokenUsage: (payload: AITokenUsagePayload) => void;
    applyMessageStarted: (payload: {
        session_id: string;
        message_id: string;
        role?: AIChatRole;
    }) => void;
    applyMessageDelta: (payload: {
        session_id: string;
        message_id: string;
        delta: string;
        role?: AIChatRole;
    }) => void;
    applyMessageCompleted: (payload: {
        session_id: string;
        message_id: string;
        role?: AIChatRole;
        turn_complete?: boolean;
    }) => void;
    applyThinkingStarted: (payload: {
        session_id: string;
        message_id: string;
    }) => void;
    applyThinkingDelta: (payload: {
        session_id: string;
        message_id: string;
        delta: string;
    }) => void;
    applyThinkingCompleted: (payload: {
        session_id: string;
        message_id: string;
    }) => void;
    applyToolActivity: (payload: AIToolActivityPayload) => void;
    applyStatusEvent: (payload: AIStatusEventPayload) => void;
    applyImageGeneration: (payload: AIImageGenerationPayload) => void;
    applyPlanUpdate: (payload: AIPlanUpdatePayload) => void;
    applyAvailableCommandsUpdate: (payload: AIAvailableCommandsPayload) => void;
    applyPermissionRequest: (payload: AIPermissionRequestPayload) => void;
    applyUserInputRequest: (payload: AIUserInputRequestPayload) => void;
    applyUrlElicitationRequest: (
        payload: AIUrlElicitationRequestPayload,
    ) => void;
    reconcileTrackedFilesFromVaultChange: (
        change: VaultNoteChange,
    ) => Promise<void>;
    setActiveSession: (sessionId: string) => void;
    markSessionFocused: (sessionId: string) => void;
    ensureSessionTranscriptLoaded: (
        sessionId: string,
        mode?: "latest" | "full",
    ) => Promise<boolean>;
    loadOlderMessages: (sessionId: string) => Promise<boolean>;
    resumeSession: (sessionId: string) => Promise<string | null>;
    loadSession: (sessionId: string) => Promise<void>;
    setModel: (modelId: string, sessionId?: string) => Promise<void>;
    setMode: (modeId: string, sessionId?: string) => Promise<void>;
    setConfigOption: (
        optionId: string,
        value: string,
        sessionId?: string,
    ) => Promise<void>;
    setComposerParts: (parts: AIComposerPart[], sessionId?: string) => void;
    setConversationTurnSelection: (
        conversationId: string,
        selection: ConversationSelection,
    ) => void;
    prepareConversationTurnCatalog: (
        conversationId: string,
        selection: ConversationSelection,
    ) => Promise<void>;
    startConversationTurn: (
        conversationId: string,
        selection: ConversationSelection,
    ) => Promise<void>;
    sendMessage: (sessionId?: string) => Promise<void>;
    enqueueMessage: (sessionId: string, item: QueuedChatMessage) => void;
    removeQueuedMessage: (sessionId: string, messageId: string) => void;
    markQueuedMessageStatus: (
        sessionId: string,
        messageId: string,
        status: QueuedChatMessageStatus,
    ) => void;
    clearSessionQueue: (sessionId: string) => void;
    editQueuedMessage: (sessionId: string, messageId: string) => void;
    cancelQueuedMessageEdit: (sessionId: string) => void;
    retryQueuedMessage: (sessionId: string, messageId: string) => Promise<void>;
    sendQueuedMessageNow: (
        sessionId: string,
        messageId: string,
    ) => Promise<void>;
    tryDrainQueue: (sessionId: string) => Promise<void>;
    stopStreaming: (sessionId?: string) => Promise<void>;
    respondPermission: (requestId: string, optionId?: string) => Promise<void>;
    respondPermissionForSession: (
        sessionId: string,
        requestId: string,
        optionId?: string,
    ) => Promise<void>;
    respondUserInput: (
        requestId: string,
        answers: Record<string, string[]>,
        sessionId?: string,
        action?: AIUserInputAction,
    ) => Promise<void>;
    openUrlElicitation: (
        requestId: string,
        sessionId?: string,
    ) => Promise<void>;
    respondUrlElicitation: (
        requestId: string,
        action: AIUrlElicitationAction,
        sessionId?: string,
    ) => Promise<void>;
    rejectEditedFile: (sessionId: string, identityKey: string) => Promise<void>;
    rejectAllEditedFiles: (sessionId: string) => Promise<void>;
    keepEditedFile: (sessionId: string, identityKey: string) => void;
    keepAllEditedFiles: (sessionId: string) => void;
    clearAiReviewTrackingForVault: (vaultPath: string | null) => void;
    resolveReviewHunks: (
        sessionId: string,
        identityKey: string,
        decision: "accepted" | "rejected",
        trackedVersion: number,
        hunkIds: ReviewHunkId[],
    ) => Promise<void>;
    undoLastReject: (sessionId: string) => Promise<void>;
    notifyUserEditOnFile: (
        fileId: string,
        userEdits: import("../diff/actionLogTypes").TextEdit[],
        newFullText: string,
    ) => void;
    newSession: (
        runtimeId?: string,
        provisionalSessionId?: string,
    ) => Promise<string | null>;
    deleteSession: (sessionId: string) => Promise<void>;
    deleteAllSessions: () => Promise<void>;
    renameSession: (sessionId: string, newTitle: string | null) => void;
    attachNote: (note: AIChatNoteSummary, sessionId?: string) => void;
    attachVaultFile: (file: AIChatFileSummary, sessionId?: string) => void;
    attachFolder: (
        folderPath: string,
        name: string,
        sessionId?: string,
    ) => void;
    attachCurrentNote: (note: AIChatNoteSummary | null) => void;
    attachSelectionFromEditor: () => void;
    attachAudio: (filePath: string, fileName: string) => void;
    attachFile: (filePath: string, fileName: string, mimeType: string) => void;
    updateAttachment: (
        attachmentId: string,
        patch: Partial<AIChatAttachment>,
        sessionId?: string,
    ) => void;
    removeAttachment: (attachmentId: string, sessionId?: string) => void;
    clearAttachments: (sessionId?: string) => void;
    toggleAutoContext: () => void;
    toggleRequireCmdEnterToSend: () => void;
    setContextUsageBarEnabled: (enabled: boolean) => void;
    setComposerFontSize: (size: number) => void;
    setChatFontSize: (size: number) => void;
    setComposerFontFamily: (fontFamily: EditorFontFamily) => void;
    setChatFontFamily: (fontFamily: EditorFontFamily) => void;
    setEditDiffZoom: (size: number) => void;
    setHistoryRetentionDays: (days: number) => Promise<void>;
    setScreenshotRetentionSeconds: (seconds: number) => void;
    setToolActivityDisplayMode: (mode: ActivityDisplayMode) => void;
    openNotePicker: () => void;
    closeNotePicker: () => void;
    forkSession: (sessionId: string) => Promise<void>;
}

export interface ChatInitializationResult {
    sessionInventoryLoaded: boolean;
}

const INITIAL_RUNTIME_CONNECTION: AIRuntimeConnectionState = {
    status: "idle",
    message: null,
};

function cloneInitialRuntimeConnection(): AIRuntimeConnectionState {
    return { ...INITIAL_RUNTIME_CONNECTION };
}

function setRuntimeConnectionState(
    state: Record<string, AIRuntimeConnectionState>,
    runtimeId: string,
    connection: AIRuntimeConnectionState,
) {
    return {
        ...state,
        [runtimeId]: connection,
    };
}

function buildRuntimeConnectionMap(
    runtimes: AIRuntimeDescriptor[],
    existing: Record<string, AIRuntimeConnectionState> = {},
) {
    return runtimes.reduce<Record<string, AIRuntimeConnectionState>>(
        (accumulator, runtime) => {
            accumulator[runtime.runtime.id] =
                existing[runtime.runtime.id] ?? cloneInitialRuntimeConnection();
            return accumulator;
        },
        { ...existing },
    );
}

function buildSetupStatusMap(statuses: AIRuntimeSetupStatus[]) {
    return Object.fromEntries(
        statuses.map((status) => [status.runtimeId, status]),
    ) as Record<string, AIRuntimeSetupStatus>;
}

function getRuntimeConnectionForSetup(
    setupStatus: AIRuntimeSetupStatus,
): AIRuntimeConnectionState {
    if (setupStatus.onboardingRequired || !setupStatus.authReady) {
        return cloneInitialRuntimeConnection();
    }

    return {
        status: "ready",
        message: null,
    };
}

function applyRuntimeSetupStatusPatch(
    state: Pick<
        ChatStore,
        "setupStatusByRuntimeId" | "runtimeConnectionByRuntimeId"
    >,
    setupStatus: AIRuntimeSetupStatus,
) {
    return {
        setupStatusByRuntimeId: {
            ...state.setupStatusByRuntimeId,
            [setupStatus.runtimeId]: setupStatus,
        },
        runtimeConnectionByRuntimeId: setRuntimeConnectionState(
            state.runtimeConnectionByRuntimeId,
            setupStatus.runtimeId,
            getRuntimeConnectionForSetup(setupStatus),
        ),
    };
}

function isAuthenticationErrorMessage(
    message: string,
    runtimeId?: string | null,
) {
    if (runtimeId?.startsWith("custom:")) {
        return false;
    }

    const normalized = message.trim().toLowerCase();
    const isOpenCodeRuntime = runtimeId === "opencode-acp";
    const isOpenCodeAuthGuidance =
        normalized.includes("run opencode auth login") ||
        normalized.includes("use /connect") ||
        (isOpenCodeRuntime &&
            (normalized.includes("missing api key") ||
                normalized.includes("no provider configured") ||
                normalized.includes("unauthorized") ||
                normalized.includes("401")));

    return (
        normalized.includes("auth_required") ||
        normalized.includes("authentication required") ||
        normalized.includes("auth required") ||
        isOpenCodeAuthGuidance ||
        normalized.includes("you were signed out") ||
        normalized.includes("reconnect in ai setup") ||
        normalized.includes("reconnect codex") ||
        normalized.includes("reconnect claude")
    );
}

function isContextTooLargeErrorMessage(message: string) {
    const normalized = message.trim().toLowerCase();
    return (
        normalized.includes("string_above_max_length") ||
        normalized.includes("largestringparam") ||
        (normalized.includes("invalid_request_error") &&
            normalized.includes("too long")) ||
        (normalized.includes("remote compact task") &&
            normalized.includes("too long"))
    );
}

function isProviderQuotaErrorMessage(message: string) {
    const normalized = message.trim().toLowerCase();
    return (
        normalized.includes("insufficient_quota") ||
        normalized.includes("quota") ||
        normalized.includes("rate_limit") ||
        normalized.includes("rate limit") ||
        normalized.includes("resource_exhausted") ||
        normalized.includes("usage limit") ||
        normalized.includes("limitation until") ||
        normalized.includes("limit resets") ||
        normalized.includes("billing hard limit") ||
        normalized.includes("payment required")
    );
}

function isRuntimeSessionDisconnectedErrorMessage(message: string) {
    const normalized = message.trim().toLowerCase();
    return (
        normalized.includes("runtime disconnected while sending") ||
        normalized.includes("sending on a closed channel") ||
        normalized.includes("receiving on a closed channel") ||
        normalized.includes("channel closed") ||
        normalized.includes("runtime session is not connected") ||
        normalized.includes("resource_not_found") ||
        normalized.includes("ai session not found")
    );
}

function normalizeAiErrorMessage(message: string, runtimeId?: string | null) {
    if (message.includes("No hay vault abierto")) {
        return "Open a vault before starting a chat.";
    }

    if (isContextTooLargeErrorMessage(message)) {
        return "This chat context grew too large to continue. Start a new chat and resend your last message.";
    }

    if (isProviderQuotaErrorMessage(message)) {
        return "Provider quota reached. Check your plan or wait until it resets.";
    }

    if (isAuthenticationErrorMessage(message, runtimeId)) {
        return "You were signed out. Reconnect in AI setup to continue chatting.";
    }

    return message;
}

function getAiErrorMessage(
    error: unknown,
    fallback: string,
    runtimeId?: string | null,
) {
    if (error instanceof Error && error.message.trim()) {
        return normalizeAiErrorMessage(error.message, runtimeId);
    }

    if (typeof error === "string" && error.trim()) {
        return normalizeAiErrorMessage(error, runtimeId);
    }

    if (
        typeof error === "object" &&
        error !== null &&
        "message" in error &&
        typeof error.message === "string" &&
        error.message.trim()
    ) {
        return normalizeAiErrorMessage(error.message, runtimeId);
    }

    return fallback;
}

function createTextMessage(
    role: AIChatMessage["role"],
    content: string,
    title?: string,
): AIChatMessage {
    return {
        id: crypto.randomUUID(),
        role,
        kind: "text",
        content,
        title,
        timestamp: Date.now(),
    };
}

function createErrorMessage(content: string): AIChatMessage {
    return {
        id: crypto.randomUUID(),
        role: "assistant",
        kind: "error",
        content,
        title: "Runtime error",
        timestamp: Date.now(),
    };
}

function recomputeActivePlanMessageId(session: AIChatSession) {
    const normalized = normalizeSessionTranscript(session);

    for (let i = normalized.messageOrder!.length - 1; i >= 0; i -= 1) {
        const messageId = normalized.messageOrder![i];
        const message = normalized.messagesById![messageId];
        if (message && isIncompletePlanMessage(message)) {
            return messageId;
        }
    }

    return null;
}

function replaceSessionMessage(
    session: AIChatSession,
    messageId: string,
    updater: (message: AIChatMessage) => AIChatMessage,
) {
    const normalized = normalizeSessionTranscript(session);
    const index = normalized.messageIndexById![messageId];
    if (index == null) {
        return normalized;
    }

    const currentMessage = normalized.messages[index];
    const nextMessage = updater(currentMessage);
    if (nextMessage === currentMessage) {
        return normalized;
    }

    const nextMessages = normalized.messages.slice();
    nextMessages[index] = nextMessage;
    const nextMessagesById = {
        ...normalized.messagesById!,
        [messageId]: nextMessage,
    };

    return {
        ...normalized,
        messages: nextMessages,
        messagesById: nextMessagesById,
        activePlanMessageId:
            currentMessage.kind === "plan" || nextMessage.kind === "plan"
                ? recomputeActivePlanMessageId({
                      ...normalized,
                      messages: nextMessages,
                      messagesById: nextMessagesById,
                  })
                : (normalized.activePlanMessageId ?? null),
    };
}

function removeSessionMessage(session: AIChatSession, messageId: string) {
    const normalized = normalizeSessionTranscript(session);
    const index = normalized.messageIndexById![messageId];
    if (index == null) {
        return normalized;
    }

    const nextMessages = normalized.messages.filter(
        (message) => message.id !== messageId,
    );
    const nextMessagesById = { ...normalized.messagesById! };
    delete nextMessagesById[messageId];
    const nextMessageOrder = normalized.messageOrder!.filter(
        (id) => id !== messageId,
    );
    const nextMessageIndexById = Object.fromEntries(
        nextMessages.map((message, messageIndex) => [message.id, messageIndex]),
    );

    const lastAssistantMessageId =
        normalized.lastAssistantMessageId === messageId
            ? ([...nextMessages].reverse().find(isAssistantTextMessage)?.id ??
              null)
            : (normalized.lastAssistantMessageId ?? null);
    const lastTurnStartedMessageId =
        normalized.lastTurnStartedMessageId === messageId
            ? ([...nextMessages].reverse().find(isTurnStartedStatusMessage)
                  ?.id ?? null)
            : (normalized.lastTurnStartedMessageId ?? null);

    const nextSession = {
        ...normalized,
        messages: nextMessages,
        messageOrder: nextMessageOrder,
        messagesById: nextMessagesById,
        messageIndexById: nextMessageIndexById,
        lastAssistantMessageId,
        lastTurnStartedMessageId,
    };

    return {
        ...nextSession,
        activePlanMessageId: recomputeActivePlanMessageId(nextSession),
    };
}

function appendSessionMessage(session: AIChatSession, message: AIChatMessage) {
    const normalized = ensurePersistedTranscriptWindowAnchor(
        normalizeSessionTranscript(session),
    );
    const attributedMessage =
        message.turnProvenance || !normalized.activeTurnProvenance
            ? message
            : {
                  ...message,
                  turnProvenance: normalized.activeTurnProvenance,
              };
    const nextMessages = [...normalized.messages, attributedMessage];

    return {
        ...normalized,
        messages: nextMessages,
        messageOrder: [...normalized.messageOrder!, attributedMessage.id],
        messagesById: {
            ...normalized.messagesById!,
            [attributedMessage.id]: attributedMessage,
        },
        messageIndexById: {
            ...normalized.messageIndexById!,
            [attributedMessage.id]: nextMessages.length - 1,
        },
        lastAssistantMessageId: isAssistantTextMessage(attributedMessage)
            ? attributedMessage.id
            : (normalized.lastAssistantMessageId ?? null),
        lastTurnStartedMessageId: isTurnStartedStatusMessage(
            attributedMessage,
        )
            ? attributedMessage.id
            : (normalized.lastTurnStartedMessageId ?? null),
        activePlanMessageId: isIncompletePlanMessage(attributedMessage)
            ? attributedMessage.id
            : (normalized.activePlanMessageId ?? null),
    };
}

function insertSessionMessageAfter(
    session: AIChatSession,
    message: AIChatMessage,
    afterMessageId: string | null,
) {
    const normalized = ensurePersistedTranscriptWindowAnchor(
        normalizeSessionTranscript(session),
    );
    const anchorIndex =
        afterMessageId != null
            ? normalized.messageIndexById?.[afterMessageId]
            : null;

    if (anchorIndex == null) {
        return appendSessionMessage(normalized, message);
    }

    const nextMessages = normalized.messages.slice();
    nextMessages.splice(anchorIndex + 1, 0, message);
    return replaceSessionTranscript(normalized, nextMessages);
}

function upsertSessionMessage(
    session: AIChatSession,
    message: AIChatMessage,
    options?: {
        preserveTimestamp?: boolean;
        preserveWorkCycleId?: boolean;
    },
) {
    const normalized = normalizeSessionTranscript(session);
    const index = normalized.messageIndexById![message.id];

    if (index == null) {
        return appendSessionMessage(normalized, message);
    }

    return replaceSessionMessage(normalized, message.id, (currentMessage) => ({
        ...message,
        timestamp: options?.preserveTimestamp
            ? currentMessage.timestamp
            : message.timestamp,
        workCycleId: options?.preserveWorkCycleId
            ? (currentMessage.workCycleId ?? message.workCycleId)
            : message.workCycleId,
    }));
}

function appendSessionError(session: AIChatSession, content: string) {
    const normalized = normalizeSessionTranscript(session);
    const lastMessage = normalized.messages.at(-1);
    if (lastMessage?.kind === "error" && lastMessage.content === content) {
        return normalized;
    }
    return appendSessionMessage(normalized, createErrorMessage(content));
}

function stampElapsedOnTurnStartedSession(
    session: AIChatSession,
    completedAt: number,
) {
    const normalized = normalizeSessionTranscript(session);
    const messageId = normalized.lastTurnStartedMessageId;
    if (!messageId) {
        return normalized;
    }

    return replaceSessionMessage(normalized, messageId, (message) => {
        if (message.meta?.elapsed_ms != null) {
            return message;
        }

        return {
            ...message,
            meta: {
                ...message.meta,
                elapsed_ms: completedAt - message.timestamp,
            },
        };
    });
}

function setMessageInProgressState(
    session: AIChatSession,
    messageId: string,
    inProgress: boolean,
) {
    return replaceSessionMessage(session, messageId, (message) =>
        message.inProgress === inProgress
            ? message
            : {
                  ...message,
                  inProgress,
              },
    );
}

function appendToMessageContent(
    session: AIChatSession,
    messageId: string,
    text: string,
) {
    return replaceSessionMessage(session, messageId, (message) => ({
        ...message,
        content: message.content + text,
    }));
}

function markPendingInteractionMessagesIdle(session: AIChatSession) {
    const normalized = normalizeSessionTranscript(session);
    let changed = false;
    const nextMessages = normalized.messages.slice();
    const nextMessagesById = { ...normalized.messagesById! };

    for (let index = 0; index < nextMessages.length; index += 1) {
        const message = nextMessages[index];
        let nextMessage = message;

        if (
            message.kind === "permission" &&
            message.meta?.status === "responding"
        ) {
            nextMessage = {
                ...message,
                meta: {
                    ...message.meta,
                    status: "pending",
                },
            };
        } else if (
            message.kind === "user_input_request" &&
            message.meta?.status === "responding"
        ) {
            nextMessage = {
                ...message,
                meta: {
                    ...message.meta,
                    status: "pending",
                },
            };
        } else if (
            message.kind === "url_elicitation_request" &&
            (message.meta?.status === "opening" ||
                message.meta?.status === "responding" ||
                message.meta?.status === "pending" ||
                message.meta?.status === "error")
        ) {
            nextMessage = {
                ...message,
                meta: {
                    ...message.meta,
                    status: "cancelled",
                    action: "cancel",
                },
            };
        } else if (message.inProgress) {
            nextMessage = {
                ...message,
                inProgress: false,
            };
        }

        if (nextMessage !== message) {
            nextMessages[index] = nextMessage;
            nextMessagesById[message.id] = nextMessage;
            changed = true;
        }
    }

    if (!changed) {
        return normalized;
    }

    return {
        ...normalized,
        messages: nextMessages,
        messagesById: nextMessagesById,
    };
}

function isFinalUrlElicitationStatus(status: unknown) {
    return status === "completed" || status === "cancelled";
}

function normalizeRestoredMessage(message: AIChatMessage): AIChatMessage {
    if (message.kind === "user_input_request") {
        const restoredMessage = {
            ...message,
            id: message.id.startsWith("restored:")
                ? message.id
                : `restored:${message.id}`,
            inProgress: false,
            userInputRequestId: undefined,
        };

        if (message.meta?.status === "resolved") {
            return restoredMessage;
        }

        return {
            ...restoredMessage,
            meta: {
                ...message.meta,
                status: "resolved",
                answered: false,
                action: "cancel",
                expiredAfterRestore: true,
            },
        };
    }

    if (message.kind === "url_elicitation_request") {
        const restoredMessage = {
            ...message,
            id: message.id.startsWith("restored:")
                ? message.id
                : `restored:${message.id}`,
            inProgress: false,
            urlElicitationRequestId: undefined,
        };

        if (isFinalUrlElicitationStatus(message.meta?.status)) {
            return restoredMessage;
        }

        return {
            ...restoredMessage,
            meta: {
                ...message.meta,
                status: "cancelled",
                action: "cancel",
                expiredAfterRestore: true,
            },
        };
    }

    return message;
}

function safeHttpUrl(rawUrl: string | undefined): string | null {
    const trimmed = rawUrl?.trim();
    if (!trimmed || /\s/.test(trimmed)) return null;

    try {
        const parsed = new URL(trimmed);
        if (
            (parsed.protocol === "http:" || parsed.protocol === "https:") &&
            parsed.hostname
        ) {
            return parsed.toString();
        }
    } catch {
        return null;
    }

    return null;
}

function markAllMessagesComplete(session: AIChatSession) {
    const normalized = normalizeSessionTranscript(session);
    let changed = false;
    const nextMessages = normalized.messages.slice();
    const nextMessagesById = { ...normalized.messagesById! };

    for (let index = 0; index < nextMessages.length; index += 1) {
        const message = nextMessages[index];
        if (
            message.kind === "url_elicitation_request" &&
            !isFinalUrlElicitationStatus(message.meta?.status)
        ) {
            const nextMessage = {
                ...message,
                inProgress: false,
                meta: {
                    ...message.meta,
                    status: "cancelled",
                    action: "cancel",
                },
            };
            nextMessages[index] = nextMessage;
            nextMessagesById[message.id] = nextMessage;
            changed = true;
            continue;
        }

        if (!message.inProgress) continue;

        const nextMessage = {
            ...message,
            inProgress: false,
        };
        nextMessages[index] = nextMessage;
        nextMessagesById[message.id] = nextMessage;
        changed = true;
    }

    if (!changed) {
        return normalized;
    }

    return {
        ...normalized,
        messages: nextMessages,
        messagesById: nextMessagesById,
    };
}

function createStatusMessage(payload: AIStatusEventPayload): AIChatMessage {
    const activityTimestamp = activityStartedAt(payload.started_at_ms);
    return {
        id: `status:${payload.event_id}`,
        role: "system",
        kind: "status",
        title: payload.title,
        content: payload.detail ?? payload.title,
        timestamp: activityTimestamp.timestamp,
        meta: {
            status_event: payload.kind,
            status: payload.status,
            emphasis: payload.emphasis,
            activity_timestamp_source: activityTimestamp.source,
        },
        toolAction: payload.tool_action ?? null,
    };
}

function createLocalStatusPayload(
    sessionId: string,
    payload: Omit<AIStatusEventPayload, "session_id" | "tool_action">,
): AIStatusEventPayload {
    return {
        ...payload,
        session_id: sessionId,
        tool_action: null,
    };
}

function createSavedChatReconnectingStatus(
    sessionId: string,
): AIStatusEventPayload {
    return createLocalStatusPayload(sessionId, {
        event_id: SAVED_CHAT_RECONNECTING_STATUS_EVENT_ID,
        kind: "session_recovery",
        status: "in_progress",
        title: SAVED_CHAT_RECONNECTING_STATUS_TITLE,
        detail: null,
        emphasis: "neutral",
    });
}

function createCustomRuntimeContinuationStatus(
    sessionId: string,
    message: string,
): AIStatusEventPayload {
    return createLocalStatusPayload(sessionId, {
        event_id: CUSTOM_RUNTIME_CONTINUATION_STATUS_EVENT_ID,
        kind: "session_recovery",
        status: "blocked",
        title: message,
        detail: null,
        emphasis: "warning",
    });
}

function createRuntimeContextRecoveryStatus(
    sessionId: string,
): AIStatusEventPayload {
    return createLocalStatusPayload(sessionId, {
        event_id: RUNTIME_CONTEXT_RECOVERY_STATUS_EVENT_ID,
        kind: "session_recovery",
        status: "in_progress",
        title: RUNTIME_CONTEXT_RECOVERY_STATUS_TITLE,
        detail: null,
        emphasis: "warning",
    });
}

function createClosedSubagentQueueCancelledStatus(
    sessionId: string,
): AIStatusEventPayload {
    return createLocalStatusPayload(sessionId, {
        event_id: CLOSED_SUBAGENT_QUEUE_CANCELLED_STATUS_EVENT_ID,
        kind: "subagent_lifecycle",
        status: "cancelled",
        title: CLOSED_SUBAGENT_QUEUE_CANCELLED_STATUS_TITLE,
        detail: null,
        emphasis: "warning",
    });
}

function isTransientRecoveryStatusMessage(message: AIChatMessage) {
    return (
        message.kind === "status" &&
        (message.meta?.status_event === "session_recovery" ||
            message.id ===
                `status:${SAVED_CHAT_RECONNECTING_STATUS_EVENT_ID}` ||
            message.id === `status:${RUNTIME_CONTEXT_RECOVERY_STATUS_EVENT_ID}`)
    );
}

function upsertSessionStatusMessage(
    session: AIChatSession,
    payload: AIStatusEventPayload,
) {
    const baseSession = ensureSessionWorkCycle(session);
    const nextSession = statusEventKeepsSessionStreaming(payload.status)
        ? markSessionStreamingIfLive(baseSession)
        : baseSession;
    const messageId = `status:${payload.event_id}`;
    const nextMessage = {
        ...createStatusMessage(payload),
        id: messageId,
        workCycleId: nextSession.activeWorkCycleId,
    };

    return upsertSessionActivityMessage(nextSession, nextMessage);
}

function isFailedImageGenerationStatus(status: string) {
    return status === "failed" || status === "error" || status === "cancelled";
}

function createImageGenerationMessage(
    payload: AIImageGenerationPayload,
): AIChatMessage {
    const status = payload.status || "completed";
    const failed = isFailedImageGenerationStatus(status);
    const inProgress = status === "pending" || status === "in_progress";

    return {
        id: `image:${payload.image_id}`,
        role: "assistant",
        kind: "image",
        title:
            payload.title ||
            (failed ? "Image generation failed" : "Generated image"),
        content: inProgress
            ? "Generating image..."
            : failed
              ? (payload.error ?? "Image generation failed")
              : "Generated image",
        timestamp: Date.now(),
        inProgress,
        meta: {
            image_status: status,
            image_path: payload.path ?? null,
            image_file_id: payload.file_id ?? null,
            image_mime_type: payload.mime_type ?? null,
            revised_prompt: payload.revised_prompt ?? null,
            result: payload.result ?? null,
            error: payload.error ?? null,
        },
    };
}

type ActivityTimestampSource = "backend" | "fallback";

const ACTIVITY_TIMESTAMP_SOURCE_META_KEY = "activity_timestamp_source";

function activityStartedAt(
    startedAtMs: number | null | undefined,
): { timestamp: number; source: ActivityTimestampSource } {
    if (
        typeof startedAtMs === "number" &&
        Number.isFinite(startedAtMs) &&
        startedAtMs > 0
    ) {
        return { timestamp: startedAtMs, source: "backend" };
    }

    return {
        timestamp: Date.now(),
        source: "fallback",
    };
}

function messageActivityTimestampSource(
    message: AIChatMessage,
): ActivityTimestampSource | null {
    const source = message.meta?.[ACTIVITY_TIMESTAMP_SOURCE_META_KEY];
    return source === "backend" || source === "fallback" ? source : null;
}

function upsertSessionActivityMessage(
    session: AIChatSession,
    message: AIChatMessage,
) {
    const normalized = normalizeSessionTranscript(session);
    const index = normalized.messageIndexById![message.id];

    if (index == null) {
        return appendSessionMessage(normalized, message);
    }

    return replaceSessionMessage(normalized, message.id, (currentMessage) => {
        const currentSource = messageActivityTimestampSource(currentMessage);
        const incomingSource = messageActivityTimestampSource(message);
        const useIncomingTimestamp =
            currentSource === "fallback" && incomingSource === "backend";
        const selectedSource = useIncomingTimestamp
            ? incomingSource
            : currentSource;
        const meta = { ...message.meta };
        if (selectedSource) {
            meta[ACTIVITY_TIMESTAMP_SOURCE_META_KEY] = selectedSource;
        } else {
            delete meta[ACTIVITY_TIMESTAMP_SOURCE_META_KEY];
        }

        return {
            ...message,
            timestamp: useIncomingTimestamp
                ? message.timestamp
                : currentMessage.timestamp,
            workCycleId: currentMessage.workCycleId ?? message.workCycleId,
            meta,
        };
    });
}

function createPlanMessage(payload: AIPlanUpdatePayload): AIChatMessage {
    const detail = payload.detail?.trim() || undefined;
    const stepsContent = payload.entries
        .map((entry) => entry.content)
        .join("\n");
    const content = [detail, stepsContent].filter(Boolean).join("\n\n");
    const inProgress = payload.entries.some(
        (entry) => entry.status === "in_progress",
    );
    const completedCount = payload.entries.filter(
        (entry) => entry.status === "completed",
    ).length;

    return {
        id: `plan:${payload.plan_id}`,
        role: "assistant",
        kind: "plan",
        title: payload.title?.trim() || "Plan",
        content,
        timestamp: Date.now(),
        inProgress,
        planEntries: payload.entries,
        planDetail: detail,
        meta: {
            status: inProgress ? "in_progress" : "updated",
            completed_count: completedCount,
            total_count: payload.entries.length,
        },
    };
}

function createAttachment(
    type: AIChatAttachment["type"],
    note: AIChatNoteSummary,
): AIChatAttachment {
    return {
        id: crypto.randomUUID(),
        type,
        noteId: note.id,
        label: note.title,
        path: note.path,
    };
}

function getSessionSortTimestamp(session: AIChatSession) {
    return (
        getLastTranscriptMessage(session)?.timestamp ??
        session.persistedUpdatedAt ??
        0
    );
}

function sortSessionIdsByRecency(sessionsById: Record<string, AIChatSession>) {
    return Object.values(sessionsById)
        .sort((left, right) => {
            const diff =
                getSessionSortTimestamp(right) - getSessionSortTimestamp(left);
            if (diff !== 0) return diff;
            return right.sessionId.localeCompare(left.sessionId);
        })
        .map((session) => session.sessionId);
}

function findMostRecentSessionIdForRuntime(
    sessionsById: Record<string, AIChatSession>,
    sessionOrder: string[],
    runtimeId: string,
) {
    return sessionOrder.find(
        (sessionId) => sessionsById[sessionId]?.runtimeId === runtimeId,
    );
}

const RESUME_CONTEXT_PROMPT_HEADER = ACP_HANDOFF_PROMPT_HEADER;
const ATTACHED_SELECTION_OPEN_TAG = "<attached_selection";

function isResumeContextPromptText(text: string) {
    return isAcpContextHandoffPrompt(text);
}

function isPotentialResumeContextPromptText(text: string) {
    const trimmed = text.trimStart();
    return (
        trimmed.includes(RESUME_CONTEXT_PROMPT_HEADER) ||
        isResumeContextPromptText(text)
    );
}

function extractResumeContextNewUserMessage(text: string) {
    return extractAcpContextHandoffUserMessage(text);
}

function hasAttachedSelectionMarkup(text: string) {
    return text.includes(ATTACHED_SELECTION_OPEN_TAG);
}

function isInternalRuntimeUserEchoMessage(message: AIChatMessage) {
    if (message.role !== "user" || message.kind !== "text") {
        return false;
    }

    return (
        isPotentialResumeContextPromptText(message.content) ||
        hasAttachedSelectionMarkup(message.content)
    );
}

function sanitizePersistedDisplayText(value?: string | null) {
    if (!value) return null;
    return isPotentialResumeContextPromptText(value) ||
        hasAttachedSelectionMarkup(value)
        ? null
        : value;
}

function buildPromptWithContextHandoff(
    session: AIChatSession,
    prompt: string,
    binding: AcpConversationBinding | null,
    reason: ConversationTurnRoute["startReason"],
    required: boolean,
) {
    if (!required) {
        return { prompt, contextHandoff: undefined };
    }

    const bindings = updateConversationBindingsFromLegacySession(session);
    const result = buildAcpContextHandoff({
        messages: getSessionTranscriptMessages(session),
        newUserMessage: prompt,
        bindingId: binding?.bindingId ?? null,
        contextCursor: binding?.contextCursor ?? null,
        contextSummary: bindings.contextSummary,
        reason,
    });

    return {
        prompt: result.prompt,
        contextHandoff: result.hasHandoff ? result.metadata : undefined,
    };
}

function createTurnBinding(
    conversationId: string,
    runtimeSession: AIChatSession,
    existing: AcpConversationBinding | null,
    capabilities: readonly string[],
) {
    const now = Date.now();
    const selection = getConversationSelection(runtimeSession);
    const runtimeSessionId = getLiveRuntimeSessionId(runtimeSession);
    const preservesRuntimeContext =
        existing != null &&
        existing.runtimeSessionId != null &&
        existing.runtimeSessionId === runtimeSessionId;
    return {
        bindingId:
            existing?.bindingId ??
            `binding:${encodeURIComponent(conversationId)}:${encodeURIComponent(runtimeSession.runtimeId)}:${crypto.randomUUID()}`,
        conversationId,
        runtimeId: runtimeSession.runtimeId,
        runtimeDisplayName: runtimeSession.runtimeDisplayName ?? null,
        runtimeRevision: runtimeSession.runtimeRevision ?? null,
        runtimeLaunchFingerprint:
            runtimeSession.runtimeLaunchFingerprint ?? null,
        runtimeSessionId,
        continuationStrategy: runtimeSession.continuationStrategy ?? null,
        capabilities: [...capabilities],
        modelId: selection.modelId,
        modeId: selection.modeId,
        options: { ...selection.options },
        models: runtimeSession.models,
        modes: runtimeSession.modes,
        configOptions: runtimeSession.configOptions,
        availableCommands: runtimeSession.availableCommands,
        effortsByModel: runtimeSession.effortsByModel ?? {},
        runtimeState: runtimeSession.runtimeState ?? "live",
        // A cursor is meaningful only to the runtime session that accepted the
        // corresponding handoff. A replacement runtime must receive the full
        // saved transcript even when it reuses the durable conversation binding.
        contextCursor: preservesRuntimeContext
            ? (existing.contextCursor ?? null)
            : null,
        contextGeneration: preservesRuntimeContext
            ? existing.contextGeneration
            : existing
              ? existing.contextGeneration + 1
              : 0,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
    } satisfies AcpConversationBinding;
}

function commitAcceptedConversationTurn(input: {
    sourceSession: AIChatSession;
    acceptedRuntimeSession: AIChatSession;
    route: ConversationTurnRoute;
    targetBinding: AcpConversationBinding;
    contextHandoff?: AcpContextHandoffMetadata;
    userMessageId: string;
}) {
    const bindings = updateConversationBindingsFromLegacySession(
        input.sourceSession,
    );
    const acceptedSelection = getConversationSelection(
        input.acceptedRuntimeSession,
    );
    const completedEventCursor = findCompletedConversationTurnCursor(
        input.sourceSession,
        input.userMessageId,
    );
    const contextCursor =
        completedEventCursor ??
        (input.contextHandoff?.bindingId === input.targetBinding.bindingId
            ? (input.contextHandoff.nextCursor ??
              input.targetBinding.contextCursor)
            : input.targetBinding.contextCursor);
    const targetBinding: AcpConversationBinding = {
        ...input.targetBinding,
        runtimeDisplayName:
            input.acceptedRuntimeSession.runtimeDisplayName ??
            input.targetBinding.runtimeDisplayName,
        runtimeRevision:
            input.acceptedRuntimeSession.runtimeRevision ??
            input.targetBinding.runtimeRevision,
        runtimeLaunchFingerprint:
            input.acceptedRuntimeSession.runtimeLaunchFingerprint ??
            input.targetBinding.runtimeLaunchFingerprint,
        runtimeSessionId:
            input.acceptedRuntimeSession.runtimeSessionId ??
            input.targetBinding.runtimeSessionId,
        continuationStrategy:
            input.acceptedRuntimeSession.continuationStrategy ??
            input.targetBinding.continuationStrategy,
        modelId: acceptedSelection.modelId,
        modeId: acceptedSelection.modeId,
        options: { ...acceptedSelection.options },
        models: input.acceptedRuntimeSession.models,
        modes: input.acceptedRuntimeSession.modes,
        configOptions: input.acceptedRuntimeSession.configOptions,
        availableCommands: input.acceptedRuntimeSession.availableCommands,
        effortsByModel:
            input.acceptedRuntimeSession.effortsByModel ??
            input.targetBinding.effortsByModel,
        runtimeState: "live",
        contextCursor,
        updatedAt: Date.now(),
    };
    const conversationBindings = {
        ...bindings,
        revision: bindings.revision + 1,
        preferredSelection: acceptedSelection,
        activeBindingId: targetBinding.bindingId,
        providerBindings: [targetBinding],
    };
    const provenance = createConversationTurnProvenance(
        targetBinding,
        input.route,
        input.contextHandoff,
    );
    const attributedSource = attributeConversationTurnMessages(
        input.sourceSession,
        input.userMessageId,
        provenance,
    );

    return replaceSessionTranscript(
        {
            ...attributedSource,
            ...input.acceptedRuntimeSession,
            historySessionId: attributedSource.historySessionId,
            runtimeSessionId: getLiveRuntimeSessionId(
                input.acceptedRuntimeSession,
            ),
            parentSessionId: attributedSource.parentSessionId ?? null,
            vaultPath: attributedSource.vaultPath ?? null,
            customTitle: attributedSource.customTitle ?? null,
            persistedTitle: attributedSource.persistedTitle ?? null,
            persistedPreview: attributedSource.persistedPreview ?? null,
            persistedCreatedAt: attributedSource.persistedCreatedAt ?? null,
            persistedUpdatedAt: attributedSource.persistedUpdatedAt ?? null,
            persistedMessageCount:
                attributedSource.persistedMessageCount ??
                getSessionTranscriptLength(attributedSource),
            loadedPersistedMessageStart:
                attributedSource.loadedPersistedMessageStart ?? 0,
            attachments: attributedSource.attachments,
            activeWorkCycleId: attributedSource.activeWorkCycleId ?? null,
            visibleWorkCycleId: attributedSource.visibleWorkCycleId ?? null,
            actionLog: attributedSource.actionLog,
            isPersistedSession: false,
            isResumingSession: false,
            resumeContextPending: false,
            runtimeState: "live",
            status:
                completedEventCursor != null
                    ? "idle"
                    : input.acceptedRuntimeSession.status,
            conversationBindings,
            activeTurnProvenance:
                completedEventCursor != null ? null : provenance,
        },
        getSessionTranscriptMessages(attributedSource),
    );
}

function createConversationTurnProvenance(
    binding: AcpConversationBinding,
    route: ConversationTurnRoute,
    contextHandoff?: AcpContextHandoffMetadata,
): ConversationTurnProvenance {
    return {
        bindingId: binding.bindingId,
        runtimeId: binding.runtimeId,
        runtimeSessionId: binding.runtimeSessionId,
        modelId: binding.modelId,
        modeId: binding.modeId,
        options: { ...binding.options },
        startReason: route.startReason,
        handoffTruncated: contextHandoff?.truncated ?? false,
        handoffOmittedTurnCount: contextHandoff?.omittedTurnCount ?? 0,
    };
}

function findCompletedConversationTurnCursor(
    session: AIChatSession,
    userMessageId: string,
) {
    const messages = getSessionTranscriptMessages(session);
    const turnStartIndex = messages.findIndex(
        (message) => message.id === userMessageId,
    );
    if (turnStartIndex < 0) return null;
    return (
        messages
            .slice(turnStartIndex + 1)
            .reverse()
            .find(
                (message) =>
                    message.role === "assistant" &&
                    message.kind === "text" &&
                    message.inProgress === false,
            )?.id ?? null
    );
}

function attributeConversationTurnMessages(
    session: AIChatSession,
    userMessageId: string,
    provenance: ConversationTurnProvenance,
) {
    let reachedTurn = false;
    const messages = getSessionTranscriptMessages(session).map((message) => {
        if (message.id === userMessageId) reachedTurn = true;
        return reachedTurn && !message.turnProvenance
            ? { ...message, turnProvenance: provenance }
            : message;
    });
    return replaceSessionTranscript(session, messages);
}

function removeConversationTurnMessages(
    session: AIChatSession,
    userMessageId: string,
) {
    const messages = getSessionTranscriptMessages(session);
    const turnStartIndex = messages.findIndex(
        (message) => message.id === userMessageId,
    );
    return turnStartIndex < 0
        ? session
        : replaceSessionTranscript(session, messages.slice(0, turnStartIndex));
}

function completeActiveBindingTurn(
    session: AIChatSession,
    messageId: string,
) {
    const bindings = updateConversationBindingsFromLegacySession(session);
    const activeBindingId =
        session.activeTurnProvenance?.bindingId ?? bindings.activeBindingId;
    if (!activeBindingId) {
        return { ...session, activeTurnProvenance: null };
    }
    let changed = false;
    const providerBindings = bindings.providerBindings.map((binding) => {
        if (
            binding.bindingId !== activeBindingId ||
            binding.contextCursor === messageId
        ) {
            return binding;
        }
        changed = true;
        return {
            ...binding,
            contextCursor: messageId,
            updatedAt: Date.now(),
        };
    });
    return {
        ...session,
        activeTurnProvenance: null,
        conversationBindings: changed
            ? {
                  ...bindings,
                  revision: bindings.revision + 1,
                  providerBindings,
              }
            : bindings,
    };
}

function cloneAttachment(attachment: AIChatAttachment): AIChatAttachment {
    return { ...attachment };
}

function cloneMessageAttachments(
    attachments?: AIChatAttachment[] | null,
): AIChatAttachment[] | undefined {
    if (!attachments?.length) return undefined;
    return attachments.map(cloneAttachment);
}

function cloneComposerPart(part: AIComposerPart): AIComposerPart {
    return { ...part };
}

function cloneComposerParts(parts: AIComposerPart[]): AIComposerPart[] {
    return parts.map(cloneComposerPart);
}

type ComposerFileBackedPart = Extract<
    AIComposerPart,
    { type: "screenshot" } | { type: "file_attachment" }
>;

function composerFilePartToAttachment(
    part: ComposerFileBackedPart,
): AIChatAttachment | null {
    if (part.type === "screenshot" && part.draftAttachmentId) {
        return null;
    }
    if (part.type === "screenshot" && part.managedAttachmentId) {
        return {
            id: crypto.randomUUID(),
            type: "file",
            noteId: null,
            label: part.label,
            path: null,
            managedAttachmentId: part.managedAttachmentId,
            fileName: part.fileName,
            mimeType: part.mimeType,
        };
    }
    if (typeof part.filePath !== "string") {
        return null;
    }
    return {
        id: crypto.randomUUID(),
        type: "file",
        noteId: null,
        label: part.label,
        path: null,
        filePath: part.filePath,
        mimeType: part.mimeType,
    };
}

function normalizeComparablePath(path: string) {
    return normalizeVaultPath(path).replace(/\/+$/, "");
}

function isComposerOwnedQueuedAttachment(
    attachment: AIChatAttachment,
    composerParts: AIComposerPart[],
) {
    if (attachment.type === "selection") {
        if (!attachment.path) return false;
        const attachmentPath = normalizeComparablePath(attachment.path);
        return composerParts.some(
            (part) =>
                part.type === "selection_mention" &&
                normalizeComparablePath(part.path) === attachmentPath &&
                part.startLine === attachment.startLine &&
                part.endLine === attachment.endLine,
        );
    }

    if (attachment.type !== "file" || attachment.path || !attachment.filePath) {
        if (!attachment.managedAttachmentId) return false;
        return composerParts.some(
            (part) =>
                part.type === "screenshot" &&
                part.managedAttachmentId === attachment.managedAttachmentId,
        );
    }

    const attachmentPath = normalizeComparablePath(attachment.filePath);
    return composerParts.some(
        (part) =>
            (part.type === "screenshot" || part.type === "file_attachment") &&
            typeof part.filePath === "string" &&
            normalizeComparablePath(part.filePath) === attachmentPath &&
            (!attachment.mimeType || part.mimeType === attachment.mimeType),
    );
}

function getQueuedMessageContextAttachments(
    queuedItem: QueuedChatMessage,
): AIChatAttachment[] {
    // Queue items store the final send payload. When reopening one for editing,
    // keep only session-level context here; composer-owned attachments are
    // reconstructed from composerParts on save.
    return queuedItem.attachments
        .filter(
            (attachment) =>
                !isComposerOwnedQueuedAttachment(
                    attachment,
                    queuedItem.composerParts,
                ),
        )
        .map(cloneAttachment);
}

function isPathInsideRoot(path: string, root: string) {
    const normalizedPath = normalizeComparablePath(path);
    const normalizedRoot = normalizeVaultRoot(root);
    if (!normalizedRoot) {
        return false;
    }

    return (
        normalizedPath === normalizedRoot ||
        normalizedPath.startsWith(`${normalizedRoot}/`)
    );
}

function getParentDirectory(path: string) {
    const normalizedPath = normalizeComparablePath(path);
    if (!normalizedPath) {
        return null;
    }

    const lastSlashIndex = normalizedPath.lastIndexOf("/");
    if (lastSlashIndex < 0) {
        return null;
    }

    if (lastSlashIndex === 0) {
        return "/";
    }

    return normalizedPath.slice(0, lastSlashIndex);
}

function getAdditionalRootCandidateForAttachment(
    attachment: AIChatAttachment,
): string | null {
    if (attachment.managedAttachmentId) {
        return null;
    }
    if (attachment.type === "folder") {
        const folderPath = attachment.noteId ?? attachment.path;
        if (!folderPath || !isAbsoluteVaultPath(folderPath)) {
            return null;
        }

        return normalizeComparablePath(folderPath);
    }

    const filePath = attachment.filePath ?? attachment.path;
    if (!filePath || !isAbsoluteVaultPath(filePath)) {
        return null;
    }

    return getParentDirectory(filePath);
}

function collectExternalAdditionalRoots(
    attachments: AIChatAttachment[],
    vaultPath: string | null,
) {
    const roots = new Set<string>();

    for (const attachment of attachments) {
        const candidateRoot =
            getAdditionalRootCandidateForAttachment(attachment);
        if (!candidateRoot) {
            continue;
        }

        if (vaultPath && isPathInsideRoot(candidateRoot, vaultPath)) {
            continue;
        }

        roots.add(candidateRoot);
    }

    return [...roots];
}

function canRecreateSessionForAdditionalRoots(
    session: AIChatSession,
    sessionId: string,
    state: Pick<
        ChatStore,
        | "queuedMessagesBySessionId"
        | "queuedMessageEditBySessionId"
        | "sessionsById"
    >,
) {
    if (session.runtimeId !== "claude-acp") {
        return false;
    }

    if (
        session.isResumingSession ||
        !isLiveRuntimeSession(session) ||
        session.status !== "idle" ||
        session.messages.length > 0
    ) {
        return false;
    }

    if ((state.queuedMessagesBySessionId[sessionId]?.length ?? 0) > 0) {
        return false;
    }

    return !state.queuedMessageEditBySessionId[sessionId];
}

type SessionLocalStateSnapshot = {
    composerParts: AIComposerPart[];
    queuedMessages: QueuedChatMessage[];
    queuedMessageEdit: QueuedMessageEditState | undefined;
    activeQueuedMessage: DeferredQueuedMessage | undefined;
    pausedQueue: PausedQueueState | undefined;
};

function snapshotSessionLocalState(
    state: Pick<
        ChatStore,
        | "composerPartsBySessionId"
        | "queuedMessagesBySessionId"
        | "queuedMessageEditBySessionId"
        | "activeQueuedMessageBySessionId"
        | "pausedQueueBySessionId"
    >,
    sessionId: string,
): SessionLocalStateSnapshot {
    return {
        composerParts:
            state.composerPartsBySessionId[sessionId] ??
            createEmptyComposerParts(),
        queuedMessages: state.queuedMessagesBySessionId[sessionId] ?? [],
        queuedMessageEdit: state.queuedMessageEditBySessionId[sessionId],
        activeQueuedMessage: state.activeQueuedMessageBySessionId[sessionId],
        pausedQueue: state.pausedQueueBySessionId[sessionId],
    };
}

function migrateSessionLocalState(
    fromSessionId: string,
    toSession: AIChatSession,
    shouldApply?: (state: ChatStore) => boolean,
): boolean {
    let migrated = false;

    useChatStore.setState((state) => {
        if (shouldApply && !shouldApply(state)) {
            return state;
        }

        const localState = snapshotSessionLocalState(state, fromSessionId);
        const nextSessionsById = { ...state.sessionsById };
        delete nextSessionsById[fromSessionId];

        const nextComposerParts = {
            ...state.composerPartsBySessionId,
        };
        delete nextComposerParts[fromSessionId];
        nextComposerParts[toSession.sessionId] = localState.composerParts;

        const nextQueuedMessagesBySessionId = {
            ...state.queuedMessagesBySessionId,
        };
        delete nextQueuedMessagesBySessionId[fromSessionId];
        if (localState.queuedMessages.length > 0) {
            nextQueuedMessagesBySessionId[toSession.sessionId] =
                localState.queuedMessages;
        }

        const nextQueuedMessageEditBySessionId = {
            ...state.queuedMessageEditBySessionId,
        };
        delete nextQueuedMessageEditBySessionId[fromSessionId];
        if (localState.queuedMessageEdit) {
            nextQueuedMessageEditBySessionId[toSession.sessionId] =
                localState.queuedMessageEdit;
        }

        const nextActiveQueuedMessageBySessionId = {
            ...state.activeQueuedMessageBySessionId,
        };
        delete nextActiveQueuedMessageBySessionId[fromSessionId];
        if (localState.activeQueuedMessage) {
            nextActiveQueuedMessageBySessionId[toSession.sessionId] =
                localState.activeQueuedMessage;
        }

        const nextPausedQueueBySessionId = {
            ...state.pausedQueueBySessionId,
        };
        delete nextPausedQueueBySessionId[fromSessionId];
        if (localState.pausedQueue) {
            nextPausedQueueBySessionId[toSession.sessionId] =
                localState.pausedQueue;
        }

        migrated = true;

        return {
            runtimes: hydrateRuntimesFromSessions(state.runtimes, [toSession]),
            sessionsById: {
                ...nextSessionsById,
                [toSession.sessionId]: toSession,
            },
            sessionOrder: ensureSessionInOrder(
                state.sessionOrder
                    .filter((id) => id !== toSession.sessionId || id === fromSessionId)
                    .map((id) => id === fromSessionId ? toSession.sessionId : id),
                toSession.sessionId,
            ),
            activeSessionId:
                state.activeSessionId === fromSessionId
                    ? toSession.sessionId
                    : state.activeSessionId,
            composerPartsBySessionId: nextComposerParts,
            queuedMessagesBySessionId: nextQueuedMessagesBySessionId,
            queuedMessageEditBySessionId: nextQueuedMessageEditBySessionId,
            activeQueuedMessageBySessionId: nextActiveQueuedMessageBySessionId,
            pausedQueueBySessionId: nextPausedQueueBySessionId,
        };
    });

    if (!migrated) {
        return false;
    }

    clearStaleStreamingCheck(fromSessionId);
    _queueDrainLocks.delete(fromSessionId);
    replaceChatRowUiSessionId(fromSessionId, toSession.sessionId);
    useArchivedChatsStore.getState().replaceSessionId(fromSessionId, getArchiveIdentity(toSession));
    useUnreadChatsStore.getState().replaceSessionId(fromSessionId, toSession.sessionId);
    usePinnedChatsStore
        .getState()
        .replaceSessionId(fromSessionId, toSession.sessionId);
    useChatTabsStore
        .getState()
        .replaceSessionId(
            fromSessionId,
            toSession.sessionId,
            toSession.historySessionId,
            toSession.runtimeId,
        );
    useEditorStore
        .getState()
        .replaceAiSessionId(
            fromSessionId,
            toSession.sessionId,
            toSession.historySessionId,
        );
    registerOpenEditorBaselines(toSession.sessionId);

    return true;
}

function normalizeResumedSessionWorkCycle(
    session: AIChatSession,
    visibleWorkCycleId: string | null | undefined,
): AIChatSession {
    return {
        ...session,
        activeWorkCycleId: null,
        visibleWorkCycleId: visibleWorkCycleId ?? null,
    };
}

function registerOpenEditorBaselines(sessionId: string) {
    const session = useChatStore.getState().sessionsById[sessionId];
    if (!session || !isLiveRuntimeSession(session)) {
        return;
    }

    const tabs = selectEditorWorkspaceTabs(useEditorStore.getState());
    for (const tab of tabs) {
        if (isNoteTab(tab) && tab.content != null) {
            aiRegisterFileBaseline(
                sessionId,
                `${tab.noteId}.md`,
                tab.content,
            ).catch(() => {});
            continue;
        }

        if (isFileTab(tab) && tab.content != null) {
            aiRegisterFileBaseline(sessionId, tab.path, tab.content).catch(
                () => {},
            );
        }
    }
}

function buildQueuedMessage(
    session: AIChatSession,
    composerParts: AIComposerPart[],
    selection: ConversationSelection,
): QueuedChatMessage | null {
    const composerPartsSnapshot = cloneComposerParts(composerParts);
    const content = serializeComposerParts(composerParts).trim();
    const prompt = serializeComposerPartsForAI(composerPartsSnapshot, {
        vaultPath: useVaultStore.getState().vaultPath,
    }).trim();

    const selectionAttachments: AIChatAttachment[] = composerPartsSnapshot
        .filter(
            (p): p is Extract<AIComposerPart, { type: "selection_mention" }> =>
                p.type === "selection_mention",
        )
        .map((p) => ({
            id: crypto.randomUUID(),
            type: "selection" as const,
            noteId: p.noteId,
            label: p.label,
            path: p.path,
            content: p.selectedText,
            startLine: p.startLine,
            endLine: p.endLine,
        }));

    const screenshotAttachments: AIChatAttachment[] = composerPartsSnapshot
        .filter(
            (p): p is Extract<AIComposerPart, { type: "screenshot" }> =>
                p.type === "screenshot",
        )
        .flatMap((part) => composerFilePartToAttachment(part) ?? []);

    const fileAttachments: AIChatAttachment[] = composerPartsSnapshot
        .filter(
            (p): p is Extract<AIComposerPart, { type: "file_attachment" }> =>
                p.type === "file_attachment",
        )
        .flatMap((part) => composerFilePartToAttachment(part) ?? []);

    const attachments = [
        ...session.attachments,
        ...selectionAttachments,
        ...screenshotAttachments,
        ...fileAttachments,
    ].map(cloneAttachment);

    if (!content || (!prompt && attachments.length === 0)) {
        return null;
    }

    return {
        id: crypto.randomUUID(),
        content,
        prompt,
        composerParts: composerPartsSnapshot,
        attachments,
        createdAt: Date.now(),
        status: "queued",
        runtimeId: selection.runtimeId,
        modelId: selection.modelId ?? null,
        modeId: selection.modeId ?? null,
        optionsSnapshot: { ...selection.options },
    };
}

interface PromotedDraftAttachment {
    draftAttachmentId: DraftAttachmentId;
    managedAttachmentId: ManagedAttachmentId;
    fileName: string;
    mimeType: string;
}

function applyDraftPromotionsToComposerParts(
    parts: AIComposerPart[],
    promotions: Map<DraftAttachmentId, PromotedDraftAttachment>,
): AIComposerPart[] {
    let changed = false;
    const nextParts = parts.map((part) => {
        if (part.type !== "screenshot" || !part.draftAttachmentId) {
            return part;
        }
        const promotion = promotions.get(part.draftAttachmentId);
        if (!promotion) return part;
        changed = true;
        return {
            id: part.id,
            type: "screenshot" as const,
            managedAttachmentId: promotion.managedAttachmentId,
            fileName: promotion.fileName,
            mimeType: promotion.mimeType,
            label: part.label,
            createdAt: part.createdAt,
        };
    });
    return changed ? nextParts : parts;
}

async function promoteQueuedMessageDrafts(queuedItem: QueuedChatMessage) {
    const draftParts = queuedItem.composerParts.filter(
        (
            part,
        ): part is Extract<
            AIComposerPart,
            { type: "screenshot"; draftAttachmentId: DraftAttachmentId }
        > => part.type === "screenshot" && Boolean(part.draftAttachmentId),
    );
    if (draftParts.length === 0) {
        return {
            item: queuedItem,
            promotions: new Map<DraftAttachmentId, PromotedDraftAttachment>(),
        };
    }

    const promotions = new Map<DraftAttachmentId, PromotedDraftAttachment>();
    for (const part of draftParts) {
        if (promotions.has(part.draftAttachmentId)) continue;
        const promoted = await vaultInvoke<{
            attachment_id: ManagedAttachmentId;
            file_name: string;
            mime_type: string;
        }>("ai_promote_draft_attachment", {
            draftAttachmentId: part.draftAttachmentId,
        });
        promotions.set(part.draftAttachmentId, {
            draftAttachmentId: part.draftAttachmentId,
            managedAttachmentId: promoted.attachment_id,
            fileName: promoted.file_name,
            mimeType: promoted.mime_type,
        });
    }

    const composerParts = applyDraftPromotionsToComposerParts(
        queuedItem.composerParts,
        promotions,
    );
    const existingManagedIds = new Set(
        queuedItem.attachments.flatMap((attachment) =>
            attachment.managedAttachmentId
                ? [attachment.managedAttachmentId]
                : [],
        ),
    );
    const attachments = [...queuedItem.attachments];
    for (const part of composerParts) {
        if (
            part.type !== "screenshot" ||
            !part.managedAttachmentId ||
            existingManagedIds.has(part.managedAttachmentId)
        ) {
            continue;
        }
        existingManagedIds.add(part.managedAttachmentId);
        attachments.push(composerFilePartToAttachment(part)!);
    }

    return {
        item: {
            ...queuedItem,
            composerParts,
            attachments,
        },
        promotions,
    };
}

function containsDraftAttachmentId(
    value: unknown,
    draftId: DraftAttachmentId,
): boolean {
    if (!value || typeof value !== "object") return false;
    if ("draftAttachmentId" in value && value.draftAttachmentId === draftId) {
        return true;
    }
    return Object.values(value).some((child) =>
        containsDraftAttachmentId(child, draftId),
    );
}

function cleanupPromotedDrafts(
    promotions: Map<DraftAttachmentId, PromotedDraftAttachment>,
) {
    releaseDraftAttachmentsIfUnreferenced(promotions.keys());
}

function collectDraftAttachmentIds(
    value: unknown,
    ids = new Set<DraftAttachmentId>(),
) {
    if (!value || typeof value !== "object") return ids;
    if ("draftAttachmentId" in value) {
        const draftAttachmentId = value.draftAttachmentId;
        if (typeof draftAttachmentId === "string") {
            ids.add(draftAttachmentId as DraftAttachmentId);
        }
    }
    for (const child of Object.values(value)) {
        collectDraftAttachmentIds(child, ids);
    }
    return ids;
}

function releaseDraftAttachmentsIfUnreferenced(
    candidates: Iterable<DraftAttachmentId>,
) {
    const state = useChatStore.getState();
    const retainedState = [
        state.composerPartsBySessionId,
        state.queuedMessagesBySessionId,
        state.queuedMessageEditBySessionId,
        state.activeQueuedMessageBySessionId,
        state.pausedQueueBySessionId,
        state.interruptedTurnStateBySessionId,
        Array.from(_composerPreflightOwnershipBySessionId.values()),
    ];
    for (const draftAttachmentId of new Set(candidates)) {
        if (
            retainedState.some((value) =>
                containsDraftAttachmentId(value, draftAttachmentId),
            )
        ) {
            continue;
        }
        void vaultInvoke("ai_delete_draft_attachment", {
            draftAttachmentId,
        }).catch((error) => {
            console.error("[chat] Failed to release draft attachment:", error);
        });
    }
}

function releaseDraftAttachmentsOwnedBy(value: unknown) {
    releaseDraftAttachmentsIfUnreferenced(collectDraftAttachmentIds(value));
}

function acquireComposerPreflightOwnership(
    sessionId: string,
    item: QueuedChatMessage,
    clearSnapshot: boolean,
) {
    if (_composerPreflightOwnershipBySessionId.has(sessionId)) {
        return null;
    }
    const ownership: ComposerPreflightOwnership = {
        token: crypto.randomUUID(),
        item,
    };
    let acquired = false;
    useChatStore.setState((state) => {
        const session = state.sessionsById[sessionId];
        if (!session) return state;
        acquired = true;
        if (!clearSnapshot) return state;
        return {
            sessionsById: {
                ...state.sessionsById,
                [sessionId]: { ...session, attachments: [] },
            },
            composerPartsBySessionId: {
                ...state.composerPartsBySessionId,
                [sessionId]: createEmptyComposerParts(),
            },
        };
    });
    if (!acquired) return null;
    _composerPreflightOwnershipBySessionId.set(sessionId, ownership);
    return ownership;
}

function transferComposerPreflightOwnership(
    fromSessionId: string,
    toSessionId: string,
    token: string,
) {
    if (fromSessionId === toSessionId) return true;
    const ownership = _composerPreflightOwnershipBySessionId.get(fromSessionId);
    if (!ownership || ownership.token !== token) return false;
    if (_composerPreflightOwnershipBySessionId.has(toSessionId)) return false;
    _composerPreflightOwnershipBySessionId.delete(fromSessionId);
    _composerPreflightOwnershipBySessionId.set(toSessionId, ownership);
    return true;
}

function releaseComposerPreflightOwnership(sessionId: string, token: string) {
    const direct = _composerPreflightOwnershipBySessionId.get(sessionId);
    if (direct?.token === token) {
        _composerPreflightOwnershipBySessionId.delete(sessionId);
        return direct;
    }
    for (const [ownerSessionId, ownership] of
        _composerPreflightOwnershipBySessionId) {
        if (ownership.token !== token) continue;
        _composerPreflightOwnershipBySessionId.delete(ownerSessionId);
        return ownership;
    }
    return null;
}

function mergeRecoveredComposerParts(
    original: AIComposerPart[],
    current: AIComposerPart[],
) {
    if (
        current.length === 0 ||
        current.every((part) => part.type === "text" && part.text.length === 0)
    ) {
        return cloneComposerParts(original);
    }
    return [...cloneComposerParts(original), ...cloneComposerParts(current)];
}

function mergeRecoveredAttachments(
    original: AIChatAttachment[],
    current: AIChatAttachment[],
) {
    const merged = current.map(cloneAttachment);
    const ids = new Set(merged.map((attachment) => attachment.id));
    for (const attachment of original) {
        if (ids.has(attachment.id)) continue;
        ids.add(attachment.id);
        merged.unshift(cloneAttachment(attachment));
    }
    return merged;
}

function insertQueuedMessageAtIndex(
    queue: QueuedChatMessage[],
    index: number,
    item: QueuedChatMessage,
) {
    const nextQueue = queue.filter((queuedItem) => queuedItem.id !== item.id);
    const safeIndex = Math.max(0, Math.min(index, nextQueue.length));
    nextQueue.splice(safeIndex, 0, item);
    return nextQueue;
}

function restoreQueuedMessagePosition(
    queue: QueuedChatMessage[],
    editState: Pick<
        QueuedMessageEditState,
        "originalIndex" | "previousItemId" | "nextItemId"
    >,
    item: QueuedChatMessage,
) {
    if (editState.nextItemId) {
        const nextIndex = queue.findIndex(
            (queuedItem) => queuedItem.id === editState.nextItemId,
        );
        if (nextIndex >= 0) {
            return insertQueuedMessageAtIndex(queue, nextIndex, item);
        }
    }

    if (editState.previousItemId) {
        const previousIndex = queue.findIndex(
            (queuedItem) => queuedItem.id === editState.previousItemId,
        );
        if (previousIndex >= 0) {
            return insertQueuedMessageAtIndex(queue, previousIndex + 1, item);
        }
    }

    return insertQueuedMessageAtIndex(queue, editState.originalIndex, item);
}

function finalizeQueuedMessageEditState(
    state: Pick<
        ChatStore,
        | "sessionsById"
        | "composerPartsBySessionId"
        | "queuedMessagesBySessionId"
        | "queuedMessageEditBySessionId"
    >,
    sessionId: string,
    restoredItem?: QueuedChatMessage,
) {
    const session = state.sessionsById[sessionId];
    const editState = state.queuedMessageEditBySessionId[sessionId];
    if (!session || !editState) {
        return null;
    }

    const sanitizedQueue = (
        state.queuedMessagesBySessionId[sessionId] ?? []
    ).filter((queuedItem) => queuedItem.id !== editState.item.id);

    const nextQueuedMessageEditBySessionId = {
        ...state.queuedMessageEditBySessionId,
    };
    delete nextQueuedMessageEditBySessionId[sessionId];

    const nextQueuedMessagesBySessionId = cleanupQueuedMessagesBySessionId(
        state.queuedMessagesBySessionId,
        sessionId,
        restoredItem
            ? restoreQueuedMessagePosition(
                  sanitizedQueue,
                  editState,
                  restoredItem,
              )
            : sanitizedQueue,
    );

    return {
        nextSession: {
            ...session,
            attachments: editState.previousAttachments.map(cloneAttachment),
        },
        nextComposerPartsBySessionId: {
            ...state.composerPartsBySessionId,
            [sessionId]: cloneComposerParts(editState.previousComposerParts),
        },
        nextQueuedMessagesBySessionId,
        nextQueuedMessageEditBySessionId,
    };
}

function createDeferredQueuedMessage(
    queue: QueuedChatMessage[],
    item: QueuedChatMessage,
): DeferredQueuedMessage {
    const originalIndex = queue.findIndex(
        (queuedItem) => queuedItem.id === item.id,
    );
    return {
        item,
        originalIndex: Math.max(0, originalIndex),
        previousItemId:
            originalIndex > 0 ? (queue[originalIndex - 1]?.id ?? null) : null,
        nextItemId:
            originalIndex >= 0 ? (queue[originalIndex + 1]?.id ?? null) : null,
    };
}

function restoreDeferredQueuedMessages(
    queue: QueuedChatMessage[],
    deferredMessages: DeferredQueuedMessage[],
) {
    return deferredMessages.reduce(
        (nextQueue, deferredMessage) =>
            restoreQueuedMessagePosition(nextQueue, deferredMessage, {
                ...deferredMessage.item,
                status: "queued",
            }),
        queue,
    );
}

function mergeDeferredQueuedMessage(
    deferredMessages: DeferredQueuedMessage[],
    deferredMessage: DeferredQueuedMessage,
) {
    const nextDeferredMessages = deferredMessages.filter(
        (candidate) => candidate.item.id !== deferredMessage.item.id,
    );
    nextDeferredMessages.push({
        ...deferredMessage,
        item: {
            ...deferredMessage.item,
            status: "queued",
        },
    });
    return nextDeferredMessages;
}

async function replaceEmptySessionForAdditionalRoots(
    sessionId: string,
    queuedItem: QueuedChatMessage,
) {
    const state = useChatStore.getState();
    const session = state.sessionsById[sessionId];
    if (!session) {
        return sessionId;
    }

    const vaultPath = session.vaultPath ?? useVaultStore.getState().vaultPath;
    const additionalRoots = collectExternalAdditionalRoots(
        queuedItem.attachments,
        vaultPath ?? null,
    );
    if (
        additionalRoots.length === 0 ||
        !canRecreateSessionForAdditionalRoots(session, sessionId, state)
    ) {
        return sessionId;
    }

    const replacementSession = await aiCreateSession(
        session.runtimeId,
        vaultPath ?? null,
        additionalRoots,
    );

    const latestState = useChatStore.getState();
    const latestSession = latestState.sessionsById[sessionId];
    if (
        !latestSession ||
        !canRecreateSessionForAdditionalRoots(
            latestSession,
            sessionId,
            latestState,
        )
    ) {
        await aiDeleteRuntimeSession(replacementSession.sessionId).catch(
            () => {},
        );
        if (vaultPath) {
            await aiDeleteSessionHistory(
                vaultPath,
                replacementSession.historySessionId,
            ).catch(() => {});
        }
        return sessionId;
    }

    const migratedSession: AIChatSession = {
        ...replacementSession,
        attachments: latestSession.attachments.map(cloneAttachment),
        resumeContextPending: latestSession.resumeContextPending ?? false,
    };

    const migrated = migrateSessionLocalState(
        sessionId,
        migratedSession,
        (currentState) => {
            const currentSession = currentState.sessionsById[sessionId];
            return Boolean(
                currentSession &&
                canRecreateSessionForAdditionalRoots(
                    currentSession,
                    sessionId,
                    currentState,
                ),
            );
        },
    );
    if (!migrated) {
        await aiDeleteRuntimeSession(migratedSession.sessionId).catch(() => {});
        if (vaultPath) {
            await aiDeleteSessionHistory(
                vaultPath,
                migratedSession.historySessionId,
            ).catch(() => {});
        }
        return sessionId;
    }

    await persistSessionNow(migratedSession);
    await aiDeleteRuntimeSession(sessionId).catch(() => {});
    if (vaultPath) {
        await aiDeleteSessionHistory(
            vaultPath,
            latestSession.historySessionId,
        ).catch(() => {});
    }

    return migratedSession.sessionId;
}

function isSessionBusy(session: AIChatSession) {
    return isCancellableChatTurnStatus(session.status);
}

function cleanupQueuedMessagesBySessionId(
    queuedMessagesBySessionId: Record<string, QueuedChatMessage[]>,
    sessionId: string,
    nextQueue: QueuedChatMessage[],
) {
    if (nextQueue.length > 0) {
        return {
            ...queuedMessagesBySessionId,
            [sessionId]: nextQueue,
        };
    }

    const nextQueuedMessagesBySessionId = { ...queuedMessagesBySessionId };
    delete nextQueuedMessagesBySessionId[sessionId];
    return nextQueuedMessagesBySessionId;
}

function updateQueuedMessage(
    queuedMessagesBySessionId: Record<string, QueuedChatMessage[]>,
    sessionId: string,
    messageId: string,
    updater: (item: QueuedChatMessage) => QueuedChatMessage,
) {
    const queue = queuedMessagesBySessionId[sessionId];
    if (!queue) return queuedMessagesBySessionId;

    let changed = false;
    const nextQueue = queue.map((item) => {
        if (item.id !== messageId) {
            return item;
        }

        changed = true;
        return updater(item);
    });

    return changed
        ? {
              ...queuedMessagesBySessionId,
              [sessionId]: nextQueue,
          }
        : queuedMessagesBySessionId;
}

function cleanupDeferredQueuedMessagesBySessionId(
    deferredQueuedMessagesBySessionId: Record<string, DeferredQueuedMessage>,
    sessionId: string,
    nextDeferredMessage?: DeferredQueuedMessage | null,
) {
    if (nextDeferredMessage) {
        return {
            ...deferredQueuedMessagesBySessionId,
            [sessionId]: nextDeferredMessage,
        };
    }

    if (!(sessionId in deferredQueuedMessagesBySessionId)) {
        return deferredQueuedMessagesBySessionId;
    }

    const nextDeferredQueuedMessagesBySessionId = {
        ...deferredQueuedMessagesBySessionId,
    };
    delete nextDeferredQueuedMessagesBySessionId[sessionId];
    return nextDeferredQueuedMessagesBySessionId;
}

function cleanupPausedQueueBySessionId(
    pausedQueueBySessionId: Record<string, PausedQueueState>,
    sessionId: string,
    nextPausedQueueState?: PausedQueueState | null,
) {
    if (nextPausedQueueState) {
        return {
            ...pausedQueueBySessionId,
            [sessionId]: nextPausedQueueState,
        };
    }

    if (!(sessionId in pausedQueueBySessionId)) {
        return pausedQueueBySessionId;
    }

    const nextPausedQueueBySessionId = { ...pausedQueueBySessionId };
    delete nextPausedQueueBySessionId[sessionId];
    return nextPausedQueueBySessionId;
}

function cleanupInterruptedTurnStateBySessionId(
    interruptedTurnStateBySessionId: Record<string, InterruptedTurnState>,
    sessionId: string,
    nextInterruptedTurnState?: InterruptedTurnState | null,
) {
    if (
        nextInterruptedTurnState &&
        (nextInterruptedTurnState.isStopping ||
            nextInterruptedTurnState.ignoreLateActivity ||
            nextInterruptedTurnState.pendingManualSend)
    ) {
        return {
            ...interruptedTurnStateBySessionId,
            [sessionId]: nextInterruptedTurnState,
        };
    }

    if (!(sessionId in interruptedTurnStateBySessionId)) {
        return interruptedTurnStateBySessionId;
    }

    const nextInterruptedTurnStateBySessionId = {
        ...interruptedTurnStateBySessionId,
    };
    delete nextInterruptedTurnStateBySessionId[sessionId];
    return nextInterruptedTurnStateBySessionId;
}

function restoreDeferredQueuedMessage(
    queue: QueuedChatMessage[],
    deferredMessage: DeferredQueuedMessage,
) {
    return restoreQueuedMessagePosition(queue, deferredMessage, {
        ...deferredMessage.item,
    });
}

// Idle sessions cannot legitimately keep queue entries marked as "sending".
// When that happens, the completion cleanup was missed, so heal the queue
// eagerly to avoid stale UI and blocked follow-up dispatches.
function reconcileIdleQueuedState(
    state: Pick<
        ChatStore,
        "queuedMessagesBySessionId" | "activeQueuedMessageBySessionId"
    >,
    sessionId: string,
) {
    const queue = state.queuedMessagesBySessionId[sessionId] ?? [];
    const activeQueuedMessage =
        state.activeQueuedMessageBySessionId[sessionId] ?? null;

    const sendingIds = new Set<string>();
    for (const item of queue) {
        if (item.status === "sending") {
            sendingIds.add(item.id);
        }
    }

    const activeQueuedMessageIsSending =
        activeQueuedMessage?.item.status === "sending" ||
        (activeQueuedMessage != null &&
            queue.some(
                (item) =>
                    item.id === activeQueuedMessage.item.id &&
                    item.status === "sending",
            ));

    if (activeQueuedMessageIsSending && activeQueuedMessage) {
        sendingIds.add(activeQueuedMessage.item.id);
    }

    if (sendingIds.size === 0 && !activeQueuedMessageIsSending) {
        return null;
    }

    return {
        queuedMessagesBySessionId: cleanupQueuedMessagesBySessionId(
            state.queuedMessagesBySessionId,
            sessionId,
            queue.filter((item) => !sendingIds.has(item.id)),
        ),
        activeQueuedMessageBySessionId: activeQueuedMessageIsSending
            ? cleanupDeferredQueuedMessagesBySessionId(
                  state.activeQueuedMessageBySessionId,
                  sessionId,
                  null,
              )
            : state.activeQueuedMessageBySessionId,
        };
}

function clearClosedSubagentQueueState(
    state: Pick<
        ChatStore,
        | "queuedMessagesBySessionId"
        | "activeQueuedMessageBySessionId"
        | "queuedMessageEditBySessionId"
        | "pausedQueueBySessionId"
        | "composerPartsBySessionId"
    >,
    sessionId: string,
    session: AIChatSession,
) {
    const queue = state.queuedMessagesBySessionId[sessionId] ?? [];
    const activeQueuedMessage =
        state.activeQueuedMessageBySessionId[sessionId] ?? null;
    const editState = state.queuedMessageEditBySessionId[sessionId] ?? null;
    const pausedQueue = state.pausedQueueBySessionId[sessionId] ?? null;
    const hasQueuedState =
        queue.length > 0 ||
        activeQueuedMessage != null ||
        editState != null ||
        pausedQueue != null;

    if (!hasQueuedState) {
        return null;
    }

    const nextQueuedMessageEditBySessionId = {
        ...state.queuedMessageEditBySessionId,
    };
    delete nextQueuedMessageEditBySessionId[sessionId];

    _queueDrainLocks.delete(sessionId);

    return {
        session: upsertSessionStatusMessage(
            editState
                ? {
                      ...session,
                      attachments:
                          editState.previousAttachments.map(cloneAttachment),
                  }
                : session,
            createClosedSubagentQueueCancelledStatus(sessionId),
        ),
        composerPartsBySessionId: editState
            ? {
                  ...state.composerPartsBySessionId,
                  [sessionId]: cloneComposerParts(
                      editState.previousComposerParts,
                  ),
              }
            : state.composerPartsBySessionId,
        queuedMessagesBySessionId: cleanupQueuedMessagesBySessionId(
            state.queuedMessagesBySessionId,
            sessionId,
            [],
        ),
        activeQueuedMessageBySessionId:
            cleanupDeferredQueuedMessagesBySessionId(
            state.activeQueuedMessageBySessionId,
            sessionId,
            null,
        ),
        queuedMessageEditBySessionId: nextQueuedMessageEditBySessionId,
        pausedQueueBySessionId: cleanupPausedQueueBySessionId(
            state.pausedQueueBySessionId,
            sessionId,
            null,
        ),
    };
}

function healIdleQueuedState(sessionId: string) {
    let healed = false;
    useChatStore.setState((state) => {
        const session = state.sessionsById[sessionId];
        if (!session || session.status !== "idle") {
            return state;
        }

        const reconciledQueueState = reconcileIdleQueuedState(state, sessionId);
        if (!reconciledQueueState) {
            return state;
        }

        healed = true;
        return reconciledQueueState;
    });
    return healed;
}

async function waitForPendingStop(sessionId: string) {
    const pendingStop = _pendingStopBySessionId.get(sessionId);
    if (!pendingStop) {
        return;
    }

    await pendingStop.catch(() => {});
}

async function stabilizeQueueSession(sessionId: string) {
    await waitForPendingStop(sessionId);
    healIdleQueuedState(sessionId);
}

function shouldIgnoreLateActivityForSession(
    state: Pick<ChatStore, "interruptedTurnStateBySessionId">,
    sessionId: string,
) {
    return (
        state.interruptedTurnStateBySessionId[sessionId]?.ignoreLateActivity ===
        true
    );
}

function markSessionStopping(sessionId: string) {
    useChatStore.setState((state) => {
        const current = state.interruptedTurnStateBySessionId[sessionId];
        return {
            interruptedTurnStateBySessionId:
                cleanupInterruptedTurnStateBySessionId(
                    state.interruptedTurnStateBySessionId,
                    sessionId,
                    {
                        isStopping: true,
                        ignoreLateActivity: true,
                        pendingManualSend: current?.pendingManualSend,
                    },
                ),
        };
    });
}

function finalizeSessionStopping(sessionId: string) {
    useChatStore.setState((state) => {
        const current = state.interruptedTurnStateBySessionId[sessionId];
        if (!current) {
            return state;
        }
        const currentState: InterruptedTurnState = current;

        return {
            interruptedTurnStateBySessionId:
                cleanupInterruptedTurnStateBySessionId(
                    state.interruptedTurnStateBySessionId,
                    sessionId,
                    {
                        isStopping: false,
                        ignoreLateActivity: true,
                        pendingManualSend: currentState.pendingManualSend,
                    },
                ),
        };
    });
}

function clearInterruptedTurnState(sessionId: string) {
    useChatStore.setState((state) => ({
        interruptedTurnStateBySessionId: cleanupInterruptedTurnStateBySessionId(
            state.interruptedTurnStateBySessionId,
            sessionId,
            null,
        ),
    }));
}

function queuePendingInterruptedSend(
    sessionId: string,
    pending: PendingInterruptedSend,
) {
    let queued = false;
    useChatStore.setState((state) => {
        const currentSession = state.sessionsById[sessionId];
        if (!currentSession) {
            return state;
        }

        const existing = state.interruptedTurnStateBySessionId[sessionId];
        if (existing?.pendingManualSend) {
            return state;
        }

        queued = true;

        return {
            sessionsById: {
                ...state.sessionsById,
                [sessionId]: pending.preserveComposerState
                    ? currentSession
                    : {
                          ...currentSession,
                          attachments: [],
                      },
            },
            composerPartsBySessionId: pending.preserveComposerState
                ? state.composerPartsBySessionId
                : {
                      ...state.composerPartsBySessionId,
                      [sessionId]: createEmptyComposerParts(),
                  },
            interruptedTurnStateBySessionId:
                cleanupInterruptedTurnStateBySessionId(
                    state.interruptedTurnStateBySessionId,
                    sessionId,
                    {
                        isStopping: true,
                        ignoreLateActivity: true,
                        pendingManualSend: pending,
                    },
                ),
            sessionOrder: ensureSessionInOrder(state.sessionOrder, sessionId),
        };
    });
    return queued;
}

function updatePermissionMessageState(
    session: AIChatSession,
    requestId: string,
    patch: Record<string, string | number | boolean | null>,
) {
    const messageId = `permission:${requestId}`;
    return replaceSessionMessage(session, messageId, (message) => ({
        ...message,
        meta: {
            ...message.meta,
            ...patch,
        },
    }));
}

function updateUserInputMessageState(
    session: AIChatSession,
    requestId: string,
    patch: Record<string, string | number | boolean | null>,
) {
    const messageId = `user-input:${requestId}`;
    return replaceSessionMessage(session, messageId, (message) => ({
        ...message,
        meta: {
            ...message.meta,
            ...patch,
        },
    }));
}

function updateUrlElicitationMessageState(
    session: AIChatSession,
    requestId: string,
    patch: Record<string, string | number | boolean | null>,
) {
    const messageId = `url-elicitation:${requestId}`;
    return replaceSessionMessage(session, messageId, (message) => ({
        ...message,
        meta: {
            ...message.meta,
            ...patch,
        },
    }));
}

interface RestoreConflictCheckResult {
    conflict: boolean;
    currentHash: string | null;
    reason:
        | "applied-content-mismatch"
        | "origin-path-reused"
        | "disk-write-failed"
        | null;
    conflictingPath: string | null;
    appliedHash: string;
    pathHash: string | null;
    originHash: string | null;
}

const APPLIED_CONFLICT_SETTLE_DELAYS_MS = [80, 180] as const;

async function hasConflict(
    vaultPath: string,
    tracked: TrackedFile,
): Promise<RestoreConflictCheckResult> {
    const pathHash = await aiGetTextFileHash(vaultPath, tracked.path);
    const appliedHash: string = hashTextContent(tracked.currentText) ?? "";

    if (pathHash !== appliedHash) {
        // For deleted files, the expected on-disk state is "file doesn't exist"
        // (currentHash=null) and currentText="" (appliedHash=hash of "").
        // This is not a conflict — the file was deleted as expected.
        const isExpectedDeletion =
            tracked.status.kind === "deleted" && pathHash === null;
        if (!isExpectedDeletion) {
            return {
                conflict: true,
                currentHash: pathHash,
                reason: "applied-content-mismatch",
                conflictingPath: tracked.path,
                appliedHash,
                pathHash,
                originHash: null,
            };
        }
    }

    if (tracked.originPath !== tracked.path) {
        const originHash = await aiGetTextFileHash(
            vaultPath,
            tracked.originPath,
        );
        if (originHash !== null) {
            return {
                conflict: true,
                currentHash: originHash,
                reason: "origin-path-reused",
                conflictingPath: tracked.originPath,
                appliedHash,
                pathHash,
                originHash,
            };
        }
    }

    return {
        conflict: false,
        currentHash: pathHash,
        reason: null,
        conflictingPath: null,
        appliedHash,
        pathHash,
        originHash: null,
    };
}

function waitForTrackedConflictSettle(delayMs: number) {
    return new Promise<void>((resolve) => {
        setTimeout(resolve, delayMs);
    });
}

type ReviewHunkConflictSource = "resolve-review-hunks";

/**
 * Run the settle-aware conflict check and, on applied-content mismatch, try to
 * reconcile against the persisted file content. Returns the effective tracked
 * file (reconciled when available) plus the final conflict outcome. Callers
 * decide whether to proceed, abort, or surface the conflict to the review
 * panel — this helper intentionally performs no mutations beyond reconcile.
 */
async function detectAndReconcileReviewHunkConflict(
    sessionId: string,
    identityKey: string,
    tracked: TrackedFile,
    vaultPath: string,
    source: ReviewHunkConflictSource,
): Promise<{
    tracked: TrackedFile;
    check: RestoreConflictCheckResult;
}> {
    let activeTracked = tracked;
    let restoreCheck = await hasConflictAfterSettle(vaultPath, tracked, {
        sessionId,
        identityKey,
        source,
    });

    if (
        restoreCheck.conflict &&
        restoreCheck.reason === "applied-content-mismatch"
    ) {
        const reconciled = await reconcileTrackedFileWithPersistedContentIfSafe(
            sessionId,
            identityKey,
            tracked,
            source,
            {
                expectedHash: restoreCheck.currentHash,
            },
        );
        if (reconciled) {
            activeTracked = reconciled;
            restoreCheck = await hasConflictAfterSettle(vaultPath, reconciled, {
                sessionId,
                identityKey,
                source,
            });
        }
    }

    return { tracked: activeTracked, check: restoreCheck };
}

async function hasConflictAfterSettle(
    vaultPath: string,
    tracked: TrackedFile,
    context: {
        sessionId: string;
        identityKey: string;
        source:
            | "prepare-tracked-file-mutation"
            | "reject-all-edited-files"
            | "resolve-review-hunks";
    },
): Promise<RestoreConflictCheckResult> {
    let restoreCheck = await hasConflict(vaultPath, tracked);
    if (
        !restoreCheck.conflict ||
        restoreCheck.reason !== "applied-content-mismatch"
    ) {
        return restoreCheck;
    }

    const initialHash = restoreCheck.currentHash;

    for (const delayMs of APPLIED_CONFLICT_SETTLE_DELAYS_MS) {
        await waitForTrackedConflictSettle(delayMs);
        restoreCheck = await hasConflict(vaultPath, tracked);
        if (
            !restoreCheck.conflict ||
            restoreCheck.reason !== "applied-content-mismatch"
        ) {
            logDebug(
                "tracked-review",
                "applied-content mismatch settled before restore conflict",
                {
                    sessionId: context.sessionId,
                    identityKey: context.identityKey,
                    source: context.source,
                    trackedVersion: tracked.version,
                    initialHash,
                    settledHash: restoreCheck.currentHash,
                    appliedHash: restoreCheck.appliedHash,
                    delayMs,
                },
            );
            return restoreCheck;
        }
    }

    return restoreCheck;
}

function getTrackedResourceReloadMetadata(
    tracked: TrackedFile,
): ResourceReloadMetadata | null {
    const editorState = useEditorStore.getState();
    const noteTarget = resolveNoteTargetForPath(tracked.path);
    if (noteTarget) {
        return editorState._noteReloadMetadata[noteTarget.noteId] ?? null;
    }

    const fileTarget = resolveFileTargetForPath(tracked.path);
    if (fileTarget) {
        return editorState._fileReloadMetadata[fileTarget.relativePath] ?? null;
    }

    return null;
}

async function readTrackedFilePersistedText(
    tracked: TrackedFile,
): Promise<string | null | undefined> {
    const noteTarget = resolveNoteTargetForPath(tracked.path);
    if (noteTarget) {
        try {
            const detail = await vaultInvoke<{ content: string }>("read_note", {
                noteId: noteTarget.noteId,
            });
            return detail.content;
        } catch {
            return null;
        }
    }

    const fileTarget = resolveFileTargetForPath(tracked.path);
    if (fileTarget) {
        try {
            const detail = await vaultInvoke<{ content: string }>(
                "read_vault_file",
                {
                    relativePath: fileTarget.relativePath,
                },
            );
            return detail.content;
        } catch {
            return null;
        }
    }

    return null;
}

function reconcileTrackedFileCurrentTextInSession(
    sessionId: string,
    identityKey: string,
    nextCurrentText: string,
): TrackedFile | null {
    let updatedTracked: TrackedFile | null = null;
    let updatedSession: AIChatSession | null = null;

    useChatStore.setState((state) => {
        const session = state.sessionsById[sessionId];
        if (!session?.actionLog) {
            return state;
        }

        const tracked = findTrackedFileInAccumulatedSession(
            session,
            identityKey,
        );
        if (!isTextTrackedFile(tracked)) {
            return state;
        }

        const nextTracked = replaceTrackedFileCurrentText(
            tracked,
            nextCurrentText,
            Date.now(),
        );
        updatedTracked = nextTracked;
        if (
            nextTracked === tracked &&
            nextTracked.currentText === tracked.currentText &&
            nextTracked.conflictHash === tracked.conflictHash
        ) {
            return state;
        }

        const files = {
            ...getAccumulatedTrackedFiles(session),
            [identityKey]: nextTracked,
        };
        updatedTracked = nextTracked;
        updatedSession = replaceTrackedFilesInActionLog(session, files);

        return {
            sessionsById: {
                ...state.sessionsById,
                [sessionId]: updatedSession,
            },
        };
    });

    if (updatedSession) {
        void persistSession(updatedSession);
    }

    return updatedTracked;
}

async function reconcileTrackedFileWithPersistedContentIfSafe(
    sessionId: string,
    identityKey: string,
    tracked: TrackedFile,
    source:
        | "tool-activity"
        | "prepare-tracked-file-mutation"
        | "reject-all-edited-files"
        | "resolve-review-hunks",
    options?: {
        expectedHash?: string | null;
    },
): Promise<TrackedFile | null> {
    const reloadMetadata = getTrackedResourceReloadMetadata(tracked);
    if (reloadMetadata?.origin !== "agent") {
        return null;
    }

    const persistedText = await readTrackedFilePersistedText(tracked);
    if (typeof persistedText !== "string") {
        return null;
    }

    const persistedHash = hashTextContent(persistedText);
    if (
        options?.expectedHash != null &&
        persistedHash !== options.expectedHash
    ) {
        return null;
    }
    if (
        reloadMetadata.contentHash != null &&
        persistedHash !== reloadMetadata.contentHash
    ) {
        return null;
    }
    if (persistedText === tracked.currentText && tracked.conflictHash == null) {
        return tracked;
    }

    const reconciled = reconcileTrackedFileCurrentTextInSession(
        sessionId,
        identityKey,
        persistedText,
    );
    if (!reconciled) {
        return null;
    }

    logDebug(
        "tracked-review",
        "reconciled tracked file to persisted agent content",
        {
            sessionId,
            identityKey,
            source,
            trackedVersion: tracked.version,
            reconciledVersion: reconciled.version,
            previousTrackedHash: hashTextContent(tracked.currentText),
            persistedHash,
            reloadContentHash: reloadMetadata.contentHash,
        },
    );

    return reconciled;
}

function scheduleTrackedPersistedContentReconciliation(
    sessionId: string,
    identityKey: string,
    trackedVersion: number,
) {
    const key = `${sessionId}:${identityKey}`;
    const existing = _pendingTrackedPersistedReconcileByKey.get(key);
    if (existing) {
        clearTimeout(existing);
    }

    const timeoutId = setTimeout(() => {
        _pendingTrackedPersistedReconcileByKey.delete(key);

        const session = useChatStore.getState().sessionsById[sessionId];
        if (!session) {
            return;
        }

        const tracked = findTrackedFileInAccumulatedSession(
            session,
            identityKey,
        );
        if (!isTextTrackedFile(tracked) || tracked.version !== trackedVersion) {
            return;
        }

        void reconcileTrackedFileWithPersistedContentIfSafe(
            sessionId,
            identityKey,
            tracked,
            "tool-activity",
        );
    }, TRACKED_PERSISTED_RECONCILE_DELAY_MS);

    _pendingTrackedPersistedReconcileByKey.set(key, timeoutId);
}

function getVaultChangeTrackedPathCandidates(
    change: VaultNoteChange,
): string[] {
    const candidates: string[] = [];
    const pushCandidate = (value: string | null | undefined) => {
        if (typeof value !== "string" || value.length === 0) {
            return;
        }
        if (!candidates.includes(value)) {
            candidates.push(value);
        }
    };

    pushCandidate(change.note?.path ?? null);
    pushCandidate(change.note_id);
    if (typeof change.note_id === "string" && !change.note_id.endsWith(".md")) {
        pushCandidate(`${change.note_id}.md`);
    }
    pushCandidate(change.relative_path);

    return candidates;
}

function trackedFileMatchesPersistedPathCandidate(
    file: TrackedFile,
    candidatePath: string,
    vaultPath: string | null,
) {
    return (
        pathsMatchVaultScoped(file.path, candidatePath, vaultPath, {
            includeLegacyLeadingSlashRelative: true,
        }) ||
        pathsMatchVaultScoped(file.identityKey, candidatePath, vaultPath, {
            includeLegacyLeadingSlashRelative: true,
        })
    );
}

async function readVaultChangePersistedContent(
    change: VaultNoteChange,
): Promise<string | null> {
    if (change.kind !== "upsert") {
        return null;
    }

    if (change.note_id) {
        try {
            const detail = await vaultInvoke<{ content: string }>("read_note", {
                noteId: change.note_id,
            });
            return detail.content;
        } catch {
            return null;
        }
    }

    if (change.entry?.kind === "file" && change.relative_path) {
        try {
            const detail = await vaultInvoke<{ content: string }>(
                "read_vault_file",
                {
                    relativePath: change.relative_path,
                },
            );
            return detail.content;
        } catch {
            return null;
        }
    }

    return null;
}

function logTrackedFileConflict(
    sessionId: string,
    identityKey: string,
    tracked: TrackedFile,
    restoreCheck: RestoreConflictCheckResult,
    source:
        | "prepare-tracked-file-mutation"
        | "reject-all-edited-files"
        | "resolve-review-hunks",
    extra?: {
        scope?: TrackedFileMutationScope;
    },
) {
    if (!restoreCheck.conflict || !restoreCheck.reason) {
        return;
    }

    logWarn(
        "tracked-review",
        "tracked file entered conflict state",
        {
            sessionId,
            identityKey,
            source,
            scope: extra?.scope ?? null,
            reason: restoreCheck.reason,
            conflictingPath: restoreCheck.conflictingPath,
            conflictHash: restoreCheck.currentHash,
            appliedHash: restoreCheck.appliedHash,
            pathHash: restoreCheck.pathHash,
            originHash: restoreCheck.originHash,
            tracked: summarizeTrackedFileForDebug(tracked),
        },
        {
            onceKey: [
                sessionId,
                identityKey,
                tracked.version,
                source,
                restoreCheck.reason,
                restoreCheck.currentHash ?? "null",
            ].join(":"),
        },
    );
}

/**
 * Mark a tracked file as conflicted in the ActionLog.
 */
function markTrackedConflict(
    session: AIChatSession,
    identityKey: string,
    currentHash: string | null,
): AIChatSession {
    const files = {
        ...getAccumulatedTrackedFiles(session),
    };
    const file = files[identityKey];
    if (!file) return session;
    files[identityKey] = { ...file, conflictHash: currentHash };
    return {
        ...replaceTrackedFilesInActionLog(session, files),
    };
}

function markTrackedFileConflict(
    sessionId: string,
    identityKey: string,
    currentHash: string | null,
) {
    useChatStore.setState((state) => {
        const currentSession = state.sessionsById[sessionId];
        if (!currentSession) return state;

        return {
            sessionsById: {
                ...state.sessionsById,
                [sessionId]: markTrackedConflict(
                    currentSession,
                    identityKey,
                    currentHash,
                ),
            },
        };
    });
}

function markTrackedFileConflictAndPersist(
    sessionId: string,
    identityKey: string,
    currentHash: string | null,
) {
    markTrackedFileConflict(sessionId, identityKey, currentHash);
    const updatedSession = useChatStore.getState().sessionsById[sessionId];
    if (updatedSession) {
        void persistSession(updatedSession);
    }
}

function isTextTrackedFile(
    tracked: TrackedFile | null | undefined,
): tracked is TrackedFile & { isText: true } {
    return tracked?.isText === true;
}

type ReadyTrackedFileMutation = {
    session: AIChatSession;
    tracked: TrackedFile & { isText: true };
    vaultPath: string;
};

type PreparedTrackedFileMutation =
    | { kind: "abort" }
    | { kind: "conflict" }
    | { kind: "ready"; ctx: ReadyTrackedFileMutation };

type TrackedFileMutationScope = "text" | "rejectable-text";

async function prepareTrackedFileMutation(
    sessionId: string,
    identityKey: string,
    scope: TrackedFileMutationScope,
): Promise<PreparedTrackedFileMutation> {
    const session = useChatStore.getState().sessionsById[sessionId];
    if (!session) {
        return { kind: "abort" };
    }
    const vaultPath = getSessionVaultPath(session);
    if (!vaultPath) {
        return { kind: "abort" };
    }

    const tracked = findTrackedFileInAccumulatedSession(session, identityKey);
    if (!isTextTrackedFile(tracked)) {
        return { kind: "abort" };
    }

    if (
        scope === "rejectable-text" &&
        getTrackedFileReviewState(tracked) === "pending"
    ) {
        return { kind: "abort" };
    }

    let resolvedTracked: TrackedFile & { isText: true } = tracked;
    let restoreCheck = await hasConflictAfterSettle(vaultPath, tracked, {
        sessionId,
        identityKey,
        source: "prepare-tracked-file-mutation",
    });
    if (
        restoreCheck.conflict &&
        restoreCheck.reason === "applied-content-mismatch"
    ) {
        const reconciled = await reconcileTrackedFileWithPersistedContentIfSafe(
            sessionId,
            identityKey,
            tracked,
            "prepare-tracked-file-mutation",
            {
                expectedHash: restoreCheck.currentHash,
            },
        );
        if (isTextTrackedFile(reconciled)) {
            resolvedTracked = reconciled;
            restoreCheck = await hasConflictAfterSettle(vaultPath, reconciled, {
                sessionId,
                identityKey,
                source: "prepare-tracked-file-mutation",
            });
        }
    }
    if (restoreCheck.conflict) {
        logTrackedFileConflict(
            sessionId,
            identityKey,
            tracked,
            restoreCheck,
            "prepare-tracked-file-mutation",
            {
                scope,
            },
        );
        markTrackedFileConflictAndPersist(
            sessionId,
            identityKey,
            restoreCheck.currentHash,
        );
        return { kind: "conflict" };
    }

    return {
        kind: "ready",
        ctx: {
            session,
            tracked: resolvedTracked,
            vaultPath,
        },
    };
}

// ---------------------------------------------------------------------------
// ActionLog helpers
// ---------------------------------------------------------------------------

function ensureActionLog(session: AIChatSession): AIChatSession {
    if (session.actionLog) return session;
    return { ...session, actionLog: emptyActionLogState() };
}

function diffCanBeTracked(diff: AIFileDiff) {
    return diff.is_text !== false && diff.reversible !== false;
}

function isAiReviewTrackingEnabledForSession(session: AIChatSession) {
    return readSettingsForVault(getSessionVaultPath(session)).aiReviewEnabled;
}

function replaceTextExactlyOnce(
    source: string,
    oldText: string,
    newText: string,
) {
    if (oldText.length === 0) {
        return null;
    }

    const firstIndex = source.indexOf(oldText);
    if (firstIndex === -1) {
        return null;
    }

    if (source.indexOf(oldText, firstIndex + oldText.length) !== -1) {
        return null;
    }

    return (
        source.slice(0, firstIndex) +
        newText +
        source.slice(firstIndex + oldText.length)
    );
}

function countLinesBeforeOffset(text: string, offset: number) {
    if (offset <= 0) return 0;
    let lineCount = 0;
    const boundedOffset = Math.min(offset, text.length);
    for (let index = 0; index < boundedOffset; index += 1) {
        if (text.charCodeAt(index) === 10) {
            lineCount += 1;
        }
    }
    return lineCount;
}

function getHunkSideLines(hunk: AIFileDiffHunk, side: "old" | "new"): string[] {
    return hunk.lines
        .filter((line) =>
            side === "old" ? line.type !== "add" : line.type !== "remove",
        )
        .map((line) => line.text);
}

function hunkSideMatchesText(
    text: string,
    hunk: AIFileDiffHunk,
    side: "old" | "new",
) {
    const expectedLines = getHunkSideLines(hunk, side);
    if (expectedLines.length === 0) {
        return true;
    }

    const start = side === "old" ? hunk.old_start : hunk.new_start;
    if (start <= 0) {
        return false;
    }

    const actualLines = text.split("\n").slice(start - 1);
    return expectedLines.every((line, index) => actualLines[index] === line);
}

function hunkMatchesTexts(
    hunk: AIFileDiffHunk,
    oldText: string,
    newText: string,
) {
    return (
        hunkSideMatchesText(oldText, hunk, "old") &&
        hunkSideMatchesText(newText, hunk, "new")
    );
}

function shiftHunkStarts(
    hunk: AIFileDiffHunk,
    oldLineOffset: number,
    newLineOffset: number,
): AIFileDiffHunk {
    return {
        ...hunk,
        old_start: hunk.old_start > 0 ? hunk.old_start + oldLineOffset : 0,
        new_start: hunk.new_start > 0 ? hunk.new_start + newLineOffset : 0,
    };
}

function deriveSnapshotDiffHunks(diff: AIFileDiff): AIFileDiffHunk[] {
    if (
        typeof diff.old_text !== "string" ||
        typeof diff.new_text !== "string"
    ) {
        return [];
    }

    const patch = buildPatchFromTexts(diff.old_text, diff.new_text);
    if (patchIsEmpty(patch)) {
        return [];
    }

    const oldLines = diff.old_text.split("\n");
    const newLines = diff.new_text.split("\n");
    return patch.edits.map((edit) => {
        const lines: AIFileDiffHunkLine[] = [];
        for (let index = edit.oldStart; index < edit.oldEnd; index += 1) {
            lines.push({ type: "remove", text: oldLines[index] ?? "" });
        }
        for (let index = edit.newStart; index < edit.newEnd; index += 1) {
            lines.push({ type: "add", text: newLines[index] ?? "" });
        }

        return {
            old_start: edit.oldStart + 1,
            old_count: edit.oldEnd - edit.oldStart,
            new_start: edit.newStart + 1,
            new_count: edit.newEnd - edit.newStart,
            lines,
        };
    });
}

function withDerivedSnapshotDiffHunks(diff: AIFileDiff): AIFileDiff {
    if (diff.hunks && diff.hunks.length > 0) {
        return diff;
    }

    const hunks = deriveSnapshotDiffHunks(diff);
    return hunks.length > 0 ? { ...diff, hunks } : diff;
}

function normalizeFragmentHunksToSnapshot(
    diff: AIFileDiff,
    oldFragment: string,
    newFragment: string,
    oldSnapshot: string,
    newSnapshot: string,
    fragmentOffset: number,
): AIFileDiff {
    if (!diff.hunks || diff.hunks.length === 0) {
        return withDerivedSnapshotDiffHunks(diff);
    }

    const oldLineOffset = countLinesBeforeOffset(oldSnapshot, fragmentOffset);
    if (oldLineOffset === 0) {
        return diff;
    }

    const newLineOffset = countLinesBeforeOffset(newSnapshot, fragmentOffset);
    const rebasedHunks: AIFileDiffHunk[] = [];

    for (const hunk of diff.hunks) {
        const rebased = shiftHunkStarts(hunk, oldLineOffset, newLineOffset);
        if (
            hunkMatchesTexts(hunk, oldFragment, newFragment) &&
            hunkMatchesTexts(rebased, oldSnapshot, newSnapshot)
        ) {
            rebasedHunks.push(rebased);
            continue;
        }

        if (hunkMatchesTexts(hunk, oldSnapshot, newSnapshot)) {
            rebasedHunks.push(hunk);
            continue;
        }

        // A fragment hunk that cannot be reconciled with the full snapshot is
        // less trustworthy than the snapshot itself. Re-derive display hunks
        // from the normalized snapshot so large-file previews stay anchored.
        return withDerivedSnapshotDiffHunks({
            ...diff,
            hunks: undefined,
        });
    }

    return {
        ...diff,
        old_text: oldSnapshot,
        new_text: newSnapshot,
        hunks: rebasedHunks,
    };
}

function findTrackedFileForIncomingDiff(
    files: Record<string, TrackedFile>,
    diff: AIFileDiff,
    vaultPath: string | null,
) {
    return (
        Object.values(files).find((file) =>
            matchesTrackedFileForDebug(file, diff, vaultPath),
        ) ?? null
    );
}

function getDiffNormalizationCandidates(
    diff: AIFileDiff,
    currentFiles: Record<string, TrackedFile>,
    vaultPath: string | null,
) {
    const candidates: string[] = [];
    const pushCandidate = (value: string | null | undefined) => {
        if (typeof value !== "string") {
            return;
        }
        if (!candidates.includes(value)) {
            candidates.push(value);
        }
    };

    const tracked = findTrackedFileForIncomingDiff(
        currentFiles,
        diff,
        vaultPath,
    );
    pushCandidate(tracked?.currentText);
    pushCandidate(tracked?.diffBase);

    const targetPaths =
        diff.previous_path && diff.previous_path !== diff.path
            ? [diff.path, diff.previous_path]
            : [diff.path];
    for (const path of targetPaths) {
        const target = resolveEditorTargetForTrackedPath(path);
        pushCandidate(target?.openTab?.content);

        if (
            target?.kind === "file" &&
            target.openTab &&
            typeof target.openTab.content === "string"
        ) {
            pushCandidate(
                getExternalReloadBaselineCandidate(
                    target.relativePath,
                    target.openTab.content,
                ),
            );
        }
    }

    return candidates;
}

function normalizeIncomingTrackedDiff(
    diff: AIFileDiff,
    currentFiles: Record<string, TrackedFile>,
    vaultPath: string | null,
) {
    const canonicalDiff = {
        ...diff,
        path: canonicalizeVaultScopedPath(diff.path, vaultPath),
        previous_path:
            typeof diff.previous_path === "string"
                ? canonicalizeVaultScopedPath(diff.previous_path, vaultPath)
                : (diff.previous_path ?? null),
    } satisfies AIFileDiff;

    if (
        canonicalDiff.kind === "add" ||
        canonicalDiff.kind === "move" ||
        typeof canonicalDiff.old_text !== "string"
    ) {
        return canonicalDiff;
    }

    const nextFragment =
        canonicalDiff.kind === "delete" ? "" : (canonicalDiff.new_text ?? "");
    for (const candidate of getDiffNormalizationCandidates(
        canonicalDiff,
        currentFiles,
        vaultPath,
    )) {
        if (
            candidate === canonicalDiff.old_text ||
            candidate === nextFragment
        ) {
            continue;
        }

        const fragmentOffset = candidate.indexOf(canonicalDiff.old_text);
        const reconstructed = replaceTextExactlyOnce(
            candidate,
            canonicalDiff.old_text,
            nextFragment,
        );
        if (reconstructed === null || reconstructed === nextFragment) {
            continue;
        }

        const normalizedDiff = {
            ...canonicalDiff,
            old_text: candidate,
            kind:
                canonicalDiff.kind === "delete" && reconstructed.length > 0
                    ? "update"
                    : canonicalDiff.kind,
            new_text:
                canonicalDiff.kind === "delete" && reconstructed.length > 0
                    ? reconstructed
                    : canonicalDiff.kind === "delete"
                      ? ""
                      : reconstructed,
            reversible: true,
        };

        return normalizeFragmentHunksToSnapshot(
            normalizedDiff,
            canonicalDiff.old_text,
            nextFragment,
            candidate,
            normalizedDiff.new_text ?? "",
            fragmentOffset,
        );
    }

    return canonicalDiff;
}

function normalizeIncomingTrackedDiffs(
    currentFiles: Record<string, TrackedFile>,
    diffs: AIFileDiff[],
    vaultPath: string | null,
) {
    return diffs.map((diff) =>
        normalizeIncomingTrackedDiff(diff, currentFiles, vaultPath),
    );
}

function freezeMessageReviewDiffs(messageDiffs: AIFileDiff[] | undefined) {
    if (!messageDiffs || messageDiffs.length === 0) {
        return undefined;
    }

    return messageDiffs;
}

function summarizeTrackedFileForDebug(file: TrackedFile | null | undefined) {
    if (!file) {
        return null;
    }

    return {
        identityKey: file.identityKey,
        path: file.path,
        originPath: file.originPath,
        previousPath: file.previousPath,
        reviewState: getTrackedFileReviewState(file),
        version: file.version,
        updatedAt: file.updatedAt,
        diffBaseLength: file.diffBase.length,
        currentTextLength: file.currentText.length,
        editCount: file.unreviewedEdits.edits.length,
        edits: file.unreviewedEdits.edits,
        spanCount: file.unreviewedRanges?.spans.length ?? null,
        spans: file.unreviewedRanges?.spans ?? null,
    };
}

function matchesTrackedFileForDebug(
    file: TrackedFile,
    diff: AIFileDiff,
    vaultPath: string | null,
) {
    return (
        pathsMatchVaultScoped(file.identityKey, diff.path, vaultPath, {
            includeLegacyLeadingSlashRelative: true,
        }) ||
        pathsMatchVaultScoped(file.path, diff.path, vaultPath, {
            includeLegacyLeadingSlashRelative: true,
        }) ||
        pathsMatchVaultScoped(file.originPath, diff.path, vaultPath, {
            includeLegacyLeadingSlashRelative: true,
        }) ||
        (file.previousPath != null &&
            pathsMatchVaultScoped(file.previousPath, diff.path, vaultPath, {
                includeLegacyLeadingSlashRelative: true,
            })) ||
        (diff.previous_path != null &&
            (pathsMatchVaultScoped(
                file.identityKey,
                diff.previous_path,
                vaultPath,
                {
                    includeLegacyLeadingSlashRelative: true,
                },
            ) ||
                pathsMatchVaultScoped(
                    file.path,
                    diff.previous_path,
                    vaultPath,
                    {
                        includeLegacyLeadingSlashRelative: true,
                    },
                ) ||
                pathsMatchVaultScoped(
                    file.originPath,
                    diff.previous_path,
                    vaultPath,
                    {
                        includeLegacyLeadingSlashRelative: true,
                    },
                ) ||
                (file.previousPath != null &&
                    pathsMatchVaultScoped(
                        file.previousPath,
                        diff.previous_path,
                        vaultPath,
                        {
                            includeLegacyLeadingSlashRelative: true,
                        },
                    ))))
    );
}

function consolidateActionLogDiffs(
    session: AIChatSession,
    diffs: AIFileDiff[],
    workCycleId: string | null | undefined,
    timestamp = Date.now(),
    options?: { normalized?: boolean },
): AIChatSession {
    if (!workCycleId || diffs.length === 0) return session;
    const actionLog = session.actionLog ?? emptyActionLogState();
    const currentFiles = getTrackedFilesForSession(actionLog);
    const vaultPath = session.vaultPath ?? useVaultStore.getState().vaultPath;
    const normalizedDiffs = options?.normalized
        ? diffs
        : normalizeIncomingTrackedDiffs(currentFiles, diffs, vaultPath);
    const nextFiles = consolidateTrackedFiles(
        currentFiles,
        normalizedDiffs,
        timestamp,
        {
            vaultPath,
        },
    );
    const nextActionLog = replaceTrackedFilesInActionLogState(
        actionLog,
        workCycleId,
        nextFiles,
    );
    // Clear undo when new agent edits arrive — undo is no longer valid
    return {
        ...session,
        actionLog: { ...nextActionLog, lastRejectUndo: null },
    };
}

function finalizeActionLogForWorkCycle(
    session: AIChatSession,
    workCycleId?: string | null,
): AIChatSession {
    const actionLog = session.actionLog;
    const targetWorkCycleId =
        workCycleId ?? session.activeWorkCycleId ?? session.visibleWorkCycleId;
    if (!actionLog || !targetWorkCycleId) {
        return session;
    }

    const files = getTrackedFilesForSession(actionLog);
    const finalizedFiles = finalizeTrackedFiles(files);
    if (finalizedFiles === files) {
        return session;
    }

    return {
        ...session,
        actionLog: replaceTrackedFilesInActionLogState(
            actionLog,
            targetWorkCycleId,
            finalizedFiles,
        ),
    };
}

function getAccumulatedTrackedFiles(
    session: AIChatSession,
): Record<string, TrackedFile> {
    return getTrackedFilesForSession(session.actionLog);
}

function getAccumulatedTrackedWorkCycleId(
    session: AIChatSession,
): string | null | undefined {
    return session.activeWorkCycleId ?? session.visibleWorkCycleId;
}

function replaceTrackedFilesInActionLogState(
    actionLog: ReturnType<typeof emptyActionLogState>,
    workCycleId: string,
    files: Record<string, TrackedFile>,
) {
    let nextActionLog: ReturnType<typeof emptyActionLogState> = {
        ...actionLog,
        trackedFilesByIdentityKey: {},
        trackedFileIdsByWorkCycleId: {},
        trackedFilesByWorkCycleId: {},
    };
    if (Object.keys(files).length > 0) {
        nextActionLog = setTrackedFilesForWorkCycle(
            nextActionLog,
            workCycleId,
            files,
        );
    }
    return nextActionLog;
}

function replaceTrackedFilesInActionLog(
    session: AIChatSession,
    files: Record<string, TrackedFile>,
    workCycleId: string | null | undefined = getAccumulatedTrackedWorkCycleId(
        session,
    ),
): AIChatSession {
    const actionLog = session.actionLog;
    if (!actionLog || !workCycleId) {
        return session;
    }

    return {
        ...session,
        actionLog: replaceTrackedFilesInActionLogState(
            actionLog,
            workCycleId,
            files,
        ),
    };
}

function findTrackedFileInAccumulatedSession(
    session: AIChatSession,
    identityKey: string,
): TrackedFile | null {
    return getAccumulatedTrackedFiles(session)[identityKey] ?? null;
}

function removeTrackedFileFromActionLog(
    session: AIChatSession,
    identityKey: string,
): AIChatSession {
    const files = {
        ...getAccumulatedTrackedFiles(session),
    };
    const matchingKey =
        Object.keys(files).find(
            (key) =>
                key === identityKey || files[key]?.identityKey === identityKey,
        ) ?? null;

    if (!matchingKey) {
        return session;
    }

    delete files[matchingKey];
    return replaceTrackedFilesInActionLog(session, files);
}

function setActionLogUndo(
    session: AIChatSession,
    undo: LastRejectUndo | null,
): AIChatSession {
    if (!session.actionLog) return session;
    return {
        ...session,
        actionLog: { ...session.actionLog, lastRejectUndo: undo },
    };
}

function closeReviewIfSessionHasNoPendingEdits(
    sessionId: string,
    session: AIChatSession | null | undefined,
) {
    if (!session?.actionLog) {
        return;
    }

    if (Object.keys(getTrackedFilesForSession(session.actionLog)).length > 0) {
        return;
    }

    useEditorStore.getState().closeReview(sessionId);
}

async function readTrackedFileLiveText(
    tracked: TrackedFile,
): Promise<string | null | undefined> {
    const noteTarget = resolveNoteTargetForPath(tracked.path);
    if (noteTarget) {
        if (noteTarget.openTab) {
            return noteTarget.openTab.content;
        }

        try {
            const detail = await vaultInvoke<{ content: string }>("read_note", {
                noteId: noteTarget.noteId,
            });
            return detail.content;
        } catch {
            // Fall through to the generic reader below. For newly-created files,
            // treating a failed read as "unknown" is safer than deleting.
        }
    }

    const fileTarget = resolveFileTargetForPath(tracked.path);
    if (fileTarget) {
        if (fileTarget.openTab) {
            return fileTarget.openTab.content;
        }

        try {
            const detail = await vaultInvoke<{ content: string }>(
                "read_vault_file",
                {
                    relativePath: fileTarget.relativePath,
                },
            );
            return detail.content;
        } catch {
            return null;
        }
    }

    return null;
}

/**
 * Execute a lifecycle-aware file restore action on disk.
 * For "created from nothing" → deletes the file.
 * For "modified" or "deleted" → writes diffBase back.
 */
async function executeRestoreAction(
    vaultPath: string,
    tracked: TrackedFile,
    liveText?: string | null,
) {
    const action = computeRestoreAction(tracked, liveText);
    if (action.kind === "skip") {
        return { action, change: null as VaultNoteChange | null };
    }

    let change: VaultNoteChange | null = null;
    if (action.kind === "delete") {
        change = await aiRestoreTextFile({
            vaultPath,
            path: tracked.path,
            content: null,
        });
    } else {
        change = await aiRestoreTextFile({
            vaultPath,
            path:
                tracked.originPath !== tracked.path
                    ? tracked.originPath
                    : tracked.path,
            previousPath:
                action.previousPath ??
                (tracked.originPath !== tracked.path ? tracked.path : null),
            content: action.content,
        });
    }

    return { action, change };
}

async function rejectTrackedFileAndReload(
    vaultPath: string,
    tracked: TrackedFile,
): Promise<RestoreAction> {
    const liveText = await readTrackedFileLiveText(tracked);
    const { action: restoreAction, change } = await executeRestoreAction(
        vaultPath,
        tracked,
        liveText,
    );
    reloadEditorAfterRestore(tracked, restoreAction, change);
    return restoreAction;
}

/**
 * After a reject/undo writes content to disk, force-reload the open editor tab
 * so CodeMirror reflects the new content immediately.
 */
function forceReloadResolvedEditorTarget(
    target: EditorTarget | null,
    content: string,
    change?: VaultNoteChange | null,
) {
    if (!target?.openTab) {
        return;
    }

    useEditorStore.getState().forceReloadEditorTarget(target, {
        content,
        title: target.openTab.title ?? target.absolutePath,
        origin: change?.origin ?? "agent",
        opId: change?.op_id ?? null,
        revision: change?.revision ?? 0,
        contentHash: change?.content_hash ?? null,
    });
}

function reloadOpenEditorContent(
    path: string,
    content: string,
    change?: VaultNoteChange | null,
) {
    forceReloadResolvedEditorTarget(
        resolveEditorTargetForTrackedPath(path),
        content,
        change,
    );
}

/**
 * After rejecting a tracked file, reload the editor (or close the tab if the
 * file was deleted).
 */
function reloadEditorAfterRestore(
    tracked: TrackedFile,
    action: RestoreAction,
    change?: VaultNoteChange | null,
) {
    const restoredPath =
        action.kind === "write" && tracked.originPath !== tracked.path
            ? tracked.originPath
            : tracked.path;
    const noteId = resolveNoteTargetForPath(restoredPath)?.noteId ?? null;
    const fileRelativePath =
        resolveFileTargetForPath(restoredPath)?.relativePath ?? null;
    if (action.kind === "skip") {
        return;
    }

    if (action.kind === "delete") {
        if (noteId) {
            useEditorStore.getState().handleNoteDeleted(noteId);
            return;
        }
        if (fileRelativePath) {
            useEditorStore.getState().handleFileDeleted(fileRelativePath);
        }
    } else {
        reloadOpenEditorContent(restoredPath, action.content, change);
    }
}

function canRestoreRejectUndoSnapshot(
    snapshot: TrackedFile,
    currentHash: string | null,
) {
    if (
        snapshot.status.kind === "created" &&
        snapshot.status.existingFileContent === null
    ) {
        return currentHash === null;
    }

    const expectedContent =
        snapshot.status.kind === "created"
            ? (snapshot.status.existingFileContent ?? snapshot.diffBase)
            : snapshot.diffBase;
    return currentHash === hashTextContent(expectedContent);
}

async function restoreRejectUndoSnapshotAndReload(
    vaultPath: string,
    snapshot: TrackedFile,
) {
    const change = await aiRestoreTextFile({
        vaultPath,
        path: snapshot.path,
        previousPath:
            snapshot.status.kind === "created" &&
            snapshot.status.existingFileContent === null
                ? undefined
                : snapshot.originPath !== snapshot.path
                  ? snapshot.originPath
                  : null,
        content: snapshot.currentText,
    });
    reloadOpenEditorContent(snapshot.path, snapshot.currentText, change);
}

function applyUserEditToTrackedFileInSession(
    sessionId: string,
    fileId: string,
    userEdits: import("../diff/actionLogTypes").TextEdit[],
    newFullText: string,
) {
    useChatStore.setState((state) => {
        const session = state.sessionsById[sessionId];
        if (!session?.actionLog) return state;
        const vaultPath =
            session.vaultPath ?? useVaultStore.getState().vaultPath;

        const files = {
            ...getAccumulatedTrackedFiles(session),
        };
        let trackedKey = fileId;
        let tracked = files[fileId] ?? null;

        if (!tracked) {
            for (const [key, file] of Object.entries(files)) {
                if (
                    pathsMatchVaultScoped(file.path, fileId, vaultPath, {
                        includeLegacyLeadingSlashRelative: true,
                    }) ||
                    pathsMatchVaultScoped(file.identityKey, fileId, vaultPath, {
                        includeLegacyLeadingSlashRelative: true,
                    })
                ) {
                    tracked = file;
                    trackedKey = key;
                    break;
                }
            }
        }
        if (!tracked) return state;

        const updated = applyNonConflictingEdits(
            tracked,
            userEdits,
            newFullText,
        );

        logDebug("tracked-review", "apply user edit to tracked file", {
            sessionId,
            fileId,
            trackedKey,
            userEdits,
            newFullTextLength: newFullText.length,
            before: summarizeTrackedFileForDebug(tracked),
            after: summarizeTrackedFileForDebug(updated),
            removed:
                patchIsEmpty(updated.unreviewedEdits) &&
                updated.path === updated.originPath,
        });

        const nextFiles = { ...files };
        if (
            patchIsEmpty(updated.unreviewedEdits) &&
            updated.path === updated.originPath
        ) {
            delete nextFiles[trackedKey];
        } else {
            nextFiles[trackedKey] = updated;
        }

        return {
            sessionsById: {
                ...state.sessionsById,
                [sessionId]: replaceTrackedFilesInActionLog(session, nextFiles),
            },
        };
    });
}

function getPersistedHistoryMessageCount(
    history: PersistedSessionHistory | PersistedSessionHistorySummary,
) {
    return (
        history.message_count ??
        ("messages" in history ? history.messages.length : 0)
    );
}

function getSessionPersistedMessageCount(session: AIChatSession) {
    const persistedWindowMessageCount = getSessionTranscriptMessages(
        session,
    ).filter((message) => !isTransientRecoveryStatusMessage(message)).length;
    return Math.max(
        session.persistedMessageCount ?? 0,
        (session.loadedPersistedMessageStart ?? 0) +
            persistedWindowMessageCount,
    );
}

function getSessionPersistedWindowStart(session: AIChatSession) {
    if (session.loadedPersistedMessageStart != null) {
        return session.loadedPersistedMessageStart;
    }

    if (
        (session.persistedMessageCount ?? 0) > 0 &&
        session.messages.length > 0
    ) {
        return session.persistedMessageCount ?? 0;
    }

    return 0;
}

function hasFullPersistedTranscriptLoaded(session: AIChatSession) {
    const persistedCount = session.persistedMessageCount ?? 0;
    if (persistedCount === 0) {
        return true;
    }

    if (getSessionTranscriptLength(session) < persistedCount) {
        return false;
    }

    return (
        session.loadedPersistedMessageStart === 0 ||
        session.runtimeState !== "live"
    );
}

function needsFullResumeContextTranscript(session: AIChatSession) {
    return (
        session.resumeContextPending === true &&
        !hasFullPersistedTranscriptLoaded(session)
    );
}

function isTranscriptForkSession(session: AIChatSession) {
    return (
        session.continuationStrategy === "new_session_only" &&
        !session.runtimeSessionId?.trim()
    );
}

function hasPersistedHistoryContent(history: PersistedSessionHistory) {
    return getPersistedHistoryMessageCount(history) > 0;
}

function hasOlderPersistedMessages(session: AIChatSession) {
    return (session.loadedPersistedMessageStart ?? 0) > 0;
}

function ensurePersistedTranscriptWindowAnchor(session: AIChatSession) {
    if (
        session.loadedPersistedMessageStart != null ||
        session.messages.length > 0 ||
        (session.persistedMessageCount ?? 0) === 0
    ) {
        return session;
    }

    return {
        ...session,
        loadedPersistedMessageStart: session.persistedMessageCount ?? 0,
    };
}

function resolveLoadedPersistedMessageStartForMetadata(
    session: AIChatSession,
    persistedMessageCount: number,
) {
    if (persistedMessageCount === 0) {
        return 0;
    }

    const loadedStart = session.loadedPersistedMessageStart;
    if (loadedStart == null) {
        return null;
    }
    if (loadedStart < 0 || loadedStart > persistedMessageCount) {
        return null;
    }

    // Persisted window markers are tied to the metadata count they were loaded
    // against. If the count changed, reload the latest page and preserve only
    // the live tail that sat after the old persisted window.
    if ((session.persistedMessageCount ?? 0) !== persistedMessageCount) {
        return null;
    }

    // Metadata can arrive after an earlier "empty history" pass. Keep the
    // window marker only when the transcript still proves that window exists.
    const loadedPersistedCount = persistedMessageCount - loadedStart;
    return getSessionTranscriptLength(session) >= loadedPersistedCount
        ? loadedStart
        : null;
}

function applyPersistedHistoryMetadata(
    session: AIChatSession,
    history: PersistedSessionHistorySummary,
) {
    const persistedCatalog = getPersistedHistoryCatalogSnapshot(history);
    const persistedMessageCount = getPersistedHistoryMessageCount(history);
    const loadedPersistedMessageStart =
        resolveLoadedPersistedMessageStartForMetadata(
            session,
            persistedMessageCount,
        );
    let nextSession = session;
    if (
        persistedMessageCount > 0 &&
        session.loadedPersistedMessageStart != null &&
        loadedPersistedMessageStart === null
    ) {
        // The persisted window marker no longer matches the refreshed history
        // metadata. Drop the stale persisted window, but keep any live tail
        // that was appended after it.
        const previousPersistedWindowLength = Math.max(
            0,
            (session.persistedMessageCount ?? 0) -
                session.loadedPersistedMessageStart,
        );
        const liveTail = getSessionTranscriptMessages(session).slice(
                previousPersistedWindowLength,
            );
        nextSession = replaceSessionTranscript(session, liveTail);
    }

    if (hasRuntimeCatalog(persistedCatalog)) {
        saveRuntimeCatalogCache(session.runtimeId, persistedCatalog);
    }

    return hydrateSessionCatalogFromSnapshot(
        {
            ...nextSession,
            parentSessionId:
                history.parent_session_id ??
                nextSession.parentSessionId ??
                null,
            closedAt: history.closed_at ?? nextSession.closedAt ?? null,
            runtimeDisplayName:
                history.runtime_display_name ??
                nextSession.runtimeDisplayName ??
                null,
            runtimeRevision:
                history.runtime_revision ?? nextSession.runtimeRevision ?? null,
            runtimeLaunchFingerprint:
                history.runtime_launch_fingerprint ??
                nextSession.runtimeLaunchFingerprint ??
                null,
            runtimeSessionId:
                history.runtime_session_id ??
                nextSession.runtimeSessionId ??
                null,
            continuationStrategy:
                history.continuation_strategy ??
                nextSession.continuationStrategy ??
                null,
            persistedCreatedAt: history.created_at,
            persistedUpdatedAt: history.updated_at,
            persistedTitle: sanitizePersistedDisplayText(history.title),
            customTitle: sanitizePersistedDisplayText(history.custom_title),
            additionalRoots:
                history.additional_roots ?? nextSession.additionalRoots ?? [],
            persistedPreview: sanitizePersistedDisplayText(history.preview),
            persistedMessageCount,
            loadedPersistedMessageStart,
            conversationBindings: history.conversation_bindings
                ? deserializeConversationBindings(
                      history.conversation_bindings,
                  )
                : nextSession.conversationBindings,
        },
        persistedCatalog,
    );
}

function applyPersistedHistoryPage(
    session: AIChatSession,
    page: PersistedSessionHistoryPage,
    mode: "replace" | "prepend",
) {
    const currentMessages = getSessionTranscriptMessages(session);
    const currentWindowStart = getSessionPersistedWindowStart(session);
    const currentPersistedWindowLength = Math.max(
        0,
        (session.persistedMessageCount ?? 0) - currentWindowStart,
    );
    const liveTail = currentMessages.slice(currentPersistedWindowLength);
    const pageMessages = restoreMessagesFromHistory({
        version: 1,
        session_id: page.session_id,
        parent_session_id: session.parentSessionId ?? undefined,
        closed_at: session.closedAt ?? undefined,
        runtime_id: session.runtimeId,
        model_id: session.modelId,
        mode_id: session.modeId,
        additional_roots: session.additionalRoots ?? [],
        created_at: session.persistedCreatedAt ?? 0,
        updated_at: session.persistedUpdatedAt ?? 0,
        start_index: page.start_index,
        message_count: page.total_messages,
        title: session.persistedTitle ?? undefined,
        custom_title: session.customTitle ?? undefined,
        preview: session.persistedPreview ?? undefined,
        messages: page.messages,
    });
    const pageMessageIds = new Set(pageMessages.map((message) => message.id));
    const liveTailNotInPage = liveTail.filter(
        (message) => !pageMessageIds.has(message.id),
    );

    const nextSession = {
        ...session,
        persistedMessageCount: page.total_messages,
        loadedPersistedMessageStart: page.start_index,
        isLoadingPersistedMessages: false,
    };

    return replaceSessionTranscript(
        nextSession,
        mode === "prepend"
            ? [...pageMessages, ...currentMessages]
            : [...pageMessages, ...liveTailNotInPage],
    );
}

function isPersistedHistoryPage(
    payload: unknown,
): payload is PersistedSessionHistoryPage {
    if (typeof payload !== "object" || payload === null) {
        return false;
    }

    const candidate = payload as Partial<PersistedSessionHistoryPage>;
    return (
        typeof candidate.session_id === "string" &&
        typeof candidate.total_messages === "number" &&
        typeof candidate.start_index === "number" &&
        typeof candidate.end_index === "number" &&
        Array.isArray(candidate.messages)
    );
}

function createPersistedSession(
    history: PersistedSessionHistory,
    runtimes: AIRuntimeDescriptor[],
    vaultPath: string | null,
): AIChatSession | null {
    const matchingRuntime = history.runtime_id
        ? runtimes.find(
              (candidate) => candidate.runtime.id === history.runtime_id,
          )
        : undefined;
    const runtime =
        matchingRuntime ?? (history.runtime_id ? undefined : runtimes[0]);
    if (!history.runtime_id && !runtime) return null;
    const runtimeId = history.runtime_id ?? runtime!.runtime.id;
    const persistedMessageCount = getPersistedHistoryMessageCount(history);
    const persistedCatalog = getPersistedHistoryCatalogSnapshot(history);
    const catalogSource = hasRuntimeCatalog(persistedCatalog)
        ? persistedCatalog
        : runtime
          ? {
                models: runtime.models,
                modes: runtime.modes,
                configOptions: runtime.configOptions,
            }
          : { models: [], modes: [], configOptions: [] };

    if (hasRuntimeCatalog(persistedCatalog)) {
        saveRuntimeCatalogCache(runtimeId, persistedCatalog);
    }

    const baseSession = hydrateSessionCatalogFromRuntime(
        {
            sessionId: `persisted:${history.session_id}`,
            historySessionId: history.session_id,
            parentSessionId: history.parent_session_id ?? null,
            closedAt: history.closed_at ?? null,
            vaultPath,
            runtimeId,
            runtimeDisplayName: history.runtime_display_name ?? null,
            runtimeRevision: history.runtime_revision ?? null,
            runtimeLaunchFingerprint:
                history.runtime_launch_fingerprint ?? null,
            runtimeSessionId: history.runtime_session_id ?? null,
            continuationStrategy: history.continuation_strategy ?? null,
            additionalRoots: history.additional_roots ?? [],
            modelId: history.model_id,
            modeId: history.mode_id,
            status: "idle",
            activeWorkCycleId: null,
            visibleWorkCycleId: null,
            isResumingSession: false,
            effortsByModel: {},
            models: catalogSource.models,
            modes: catalogSource.modes,
            configOptions: catalogSource.configOptions.map((option) =>
                option.category === "model"
                    ? { ...option, value: history.model_id }
                    : option.category === "mode"
                      ? { ...option, value: history.mode_id }
                      : option,
            ),
            messages: [],
            attachments: [],
            isPersistedSession: true,
            resumeContextPending: persistedMessageCount > 0,
            runtimeState:
                runtimeId.startsWith("custom:") &&
                (!matchingRuntime ||
                    (history.continuation_strategy === "new_session_only" &&
                        !!history.runtime_session_id?.trim()))
                    ? "transcript_only"
                    : "persisted_only",
            persistedCreatedAt: history.created_at,
            persistedUpdatedAt: history.updated_at,
            persistedTitle: sanitizePersistedDisplayText(history.title),
            customTitle: sanitizePersistedDisplayText(history.custom_title),
            persistedPreview: sanitizePersistedDisplayText(history.preview),
            persistedMessageCount,
            loadedPersistedMessageStart:
                persistedMessageCount === 0
                    ? 0
                    : history.messages.length > 0
                      ? Math.max(
                            0,
                            persistedMessageCount - history.messages.length,
                        )
                      : null,
            isLoadingPersistedMessages: false,
            conversationBindings: history.conversation_bindings
                ? deserializeConversationBindings(
                      history.conversation_bindings,
                  )
                : undefined,
        },
        runtime,
    );

    const restoredSession =
        history.messages.length === 0
            ? replaceSessionTranscript(baseSession, [])
            : replaceSessionTranscript(
                  baseSession,
                  restoreMessagesFromHistory(history),
              );
    if (restoredSession.runtimeState !== "transcript_only") {
        return restoredSession;
    }

    return upsertSessionStatusMessage(
        restoredSession,
        createCustomRuntimeContinuationStatus(
            restoredSession.sessionId,
            matchingRuntime
                ? CUSTOM_RUNTIME_NO_CONTINUATION_MESSAGE
                : CUSTOM_RUNTIME_UNAVAILABLE_MESSAGE,
        ),
    );
}

function stampSessionVaultPath(
    session: AIChatSession,
    vaultPath: string | null,
): AIChatSession {
    if (session.vaultPath === vaultPath) {
        return session;
    }

    return {
        ...session,
        vaultPath,
    };
}

function getSessionVaultPath(session: AIChatSession | null | undefined) {
    return session?.vaultPath ?? useVaultStore.getState().vaultPath;
}

function sessionMatchesVaultPath(
    session: AIChatSession | undefined,
    vaultPath: string | null,
) {
    if (!session) {
        return false;
    }

    return (session.vaultPath ?? null) === vaultPath;
}

function normalizeSessionRef(value: string | null | undefined) {
    const trimmed = value?.trim();
    return trimmed ? trimmed : null;
}

function sessionMatchesRef(session: AIChatSession, ref: string) {
    return (
        session.sessionId === ref ||
        session.historySessionId === ref ||
        session.runtimeSessionId === ref
    );
}

function findParentSessionForIncomingChild(
    sessionsById: Record<string, AIChatSession>,
    session: AIChatSession,
) {
    const parentRef = normalizeSessionRef(session.parentSessionId);
    if (!parentRef || parentRef === session.sessionId) {
        return null;
    }

    return (
        Object.values(sessionsById).find((candidate) =>
            sessionMatchesRef(candidate, parentRef),
        ) ?? null
    );
}

function insertSessionAfterParent(
    sessionOrder: string[],
    sessionId: string,
    parentSessionId: string | null,
) {
    if (!parentSessionId) {
        return [...sessionOrder, sessionId];
    }

    const parentIndex = sessionOrder.indexOf(parentSessionId);
    if (parentIndex < 0) {
        return [...sessionOrder, sessionId];
    }

    return [
        ...sessionOrder.slice(0, parentIndex + 1),
        sessionId,
        ...sessionOrder.slice(parentIndex + 1),
    ];
}

function withUniqueAttachment(
    attachments: AIChatAttachment[],
    next: AIChatAttachment,
) {
    if (next.noteId) {
        const duplicate = attachments.some(
            (attachment) =>
                attachment.type === next.type &&
                attachment.noteId === next.noteId,
        );
        if (duplicate) return attachments;
    }

    if (next.path) {
        const duplicate = attachments.some(
            (attachment) =>
                attachment.type === next.type && attachment.path === next.path,
        );
        if (duplicate) return attachments;
    }

    return [...attachments, next];
}

function discardedRootsEqual(
    a: AIChatSession["discardedAdditionalRoots"],
    b: AIChatSession["discardedAdditionalRoots"],
): boolean {
    const left = a ?? [];
    const right = b ?? [];
    if (left.length !== right.length) return false;
    for (let i = 0; i < left.length; i++) {
        const l = left[i];
        const r = right[i];
        if (l.raw !== r.raw) return false;
        if (l.reason.kind !== r.reason.kind) return false;
        if (
            l.reason.kind === "other" &&
            r.reason.kind === "other" &&
            l.reason.message !== r.reason.message
        ) {
            return false;
        }
    }
    return true;
}

function mergeSession(
    existing: AIChatSession | undefined,
    incoming: AIChatSession,
): AIChatSession {
    const incomingHasClosedAt = Object.prototype.hasOwnProperty.call(
        incoming,
        "closedAt",
    );
    const canAcceptBackendStreaming =
        incoming.status === "streaming" &&
        incoming.parentSessionId != null &&
        (incoming.runtimeState ?? existing?.runtimeState ?? "live") === "live";

    if (!existing) {
        return synchronizeSessionConfigSelections(
            replaceSessionTranscript(
                {
                    ...incoming,
                    historySessionId:
                        incoming.historySessionId ?? incoming.sessionId,
                    vaultPath: incoming.vaultPath ?? null,
                    isPersistedSession: incoming.isPersistedSession ?? false,
                    resumeContextPending:
                        incoming.resumeContextPending ?? false,
                    resumeReconnectFailed:
                        incoming.resumeReconnectFailed ?? false,
                    activeWorkCycleId: incoming.activeWorkCycleId ?? null,
                    visibleWorkCycleId: incoming.visibleWorkCycleId ?? null,
                    // The backend never resets session status to "idle" after streaming,
                    // so cap stale "streaming" for freshly loaded sessions.
                    status:
                        incoming.status === "streaming" &&
                        !canAcceptBackendStreaming
                            ? "idle"
                            : incoming.status,
                    messages: [],
                    attachments: incoming.attachments ?? [],
                    persistedCreatedAt: incoming.persistedCreatedAt ?? null,
                    persistedUpdatedAt: incoming.persistedUpdatedAt ?? null,
                    persistedTitle: incoming.persistedTitle ?? null,
                    customTitle: incoming.customTitle ?? null,
                    persistedPreview: incoming.persistedPreview ?? null,
                    parentSessionId: incoming.parentSessionId ?? null,
                    closedAt: incoming.closedAt ?? null,
                    persistedMessageCount:
                        incoming.persistedMessageCount ??
                        incoming.messages.length,
                    loadedPersistedMessageStart:
                        incoming.loadedPersistedMessageStart ??
                        (incoming.messages.length > 0 ? 0 : null),
                    isLoadingPersistedMessages:
                        incoming.isLoadingPersistedMessages ?? false,
                    isPendingSessionCreation:
                        incoming.isPendingSessionCreation ?? false,
                    pendingSessionError: incoming.pendingSessionError ?? null,
                    runtimeState:
                        incoming.runtimeState ??
                        (incoming.isPersistedSession
                            ? "persisted_only"
                            : "live"),
                },
                incoming.messages ?? [],
            ),
        );
    }

    const normalizedExisting = normalizeSessionTranscript(existing);
    const incomingMessages = incoming.messages ?? [];

    // Never let root upserts set status to "streaming".
    // The backend session status stays "streaming" forever after a prompt starts
    // (it's never reset to "idle"). So "streaming" from the backend is always stale.
    // All legitimate "streaming" transitions happen through direct event handlers:
    // sendMessage (optimistic), respondPermission (optimistic),
    // applyMessageStarted, applyThinkingStarted. Child sessions are different:
    // Codex ACP projects turn_started as a backend session update, and that is
    // the only reliable signal when the parent reactivates a background agent.
    const status =
        incoming.status === "streaming" && !canAcceptBackendStreaming
            ? existing.status
            : incoming.status;

    const merged = {
        ...normalizedExisting,
        ...incoming,
        models:
            incoming.models.length > 0
                ? incoming.models
                : normalizedExisting.models,
        modes:
            incoming.modes.length > 0
                ? incoming.modes
                : normalizedExisting.modes,
        configOptions:
            incoming.configOptions.length > 0
                ? incoming.configOptions
                : normalizedExisting.configOptions,
        historySessionId:
            normalizedExisting.historySessionId ?? incoming.historySessionId,
        parentSessionId:
            incoming.parentSessionId ??
            normalizedExisting.parentSessionId ??
            null,
        closedAt: incomingHasClosedAt
            ? (incoming.closedAt ?? null)
            : (normalizedExisting.closedAt ?? null),
        vaultPath: incoming.vaultPath ?? normalizedExisting.vaultPath ?? null,
        isPersistedSession:
            incoming.isPersistedSession ??
            normalizedExisting.isPersistedSession,
        resumeContextPending:
            incoming.resumeContextPending === true ||
            normalizedExisting.resumeContextPending === true,
        resumeReconnectFailed:
            incoming.resumeReconnectFailed ??
            normalizedExisting.resumeReconnectFailed ??
            false,
        activeWorkCycleId:
            incoming.activeWorkCycleId ??
            normalizedExisting.activeWorkCycleId ??
            null,
        visibleWorkCycleId:
            incoming.visibleWorkCycleId ??
            normalizedExisting.visibleWorkCycleId ??
            null,
        effortsByModel:
            incoming.effortsByModel &&
            Object.keys(incoming.effortsByModel).length > 0
                ? incoming.effortsByModel
                : (normalizedExisting.effortsByModel ??
                  incoming.effortsByModel ??
                  {}),
        availableCommands:
            incoming.availableCommands && incoming.availableCommands.length > 0
                ? incoming.availableCommands
                : (normalizedExisting.availableCommands ??
                  incoming.availableCommands),
        persistedCreatedAt:
            incoming.persistedCreatedAt ??
            normalizedExisting.persistedCreatedAt ??
            null,
        persistedUpdatedAt:
            incoming.persistedUpdatedAt ??
            normalizedExisting.persistedUpdatedAt ??
            null,
        persistedTitle:
            incoming.persistedTitle ??
            normalizedExisting.persistedTitle ??
            null,
        customTitle:
            incoming.customTitle ?? normalizedExisting.customTitle ?? null,
        persistedPreview:
            incoming.persistedPreview ??
            normalizedExisting.persistedPreview ??
            null,
        persistedMessageCount:
            incoming.persistedMessageCount ??
            normalizedExisting.persistedMessageCount ??
            incomingMessages.length,
        loadedPersistedMessageStart:
            incoming.loadedPersistedMessageStart ??
            normalizedExisting.loadedPersistedMessageStart ??
            (incomingMessages.length > 0 ? 0 : null),
        isLoadingPersistedMessages:
            incoming.isLoadingPersistedMessages ??
            normalizedExisting.isLoadingPersistedMessages ??
            false,
        isPendingSessionCreation:
            incoming.isPendingSessionCreation ??
            normalizedExisting.isPendingSessionCreation ??
            false,
        pendingSessionError:
            incoming.pendingSessionError ??
            normalizedExisting.pendingSessionError ??
            null,
        runtimeState:
            incoming.runtimeState ?? normalizedExisting.runtimeState ?? "live",
        status,
        attachments: normalizedExisting.attachments,
        discardedAdditionalRoots:
            incoming.discardedAdditionalRoots ??
            normalizedExisting.discardedAdditionalRoots ??
            [],
        // Preserve the user's dismissal unless the set of discarded roots
        // actually changed.
        discardedRootsBannerDismissed: discardedRootsEqual(
            incoming.discardedAdditionalRoots,
            normalizedExisting.discardedAdditionalRoots,
        )
            ? (normalizedExisting.discardedRootsBannerDismissed ?? false)
            : false,
    };

    return synchronizeSessionConfigSelections(
        replaceSessionTranscript(
            merged,
            normalizedExisting.messageOrder?.length
                ? normalizedExisting.messages
                : incomingMessages,
        ),
    );
}

function isRuntimeSetupReady(setupStatus?: AIRuntimeSetupStatus | null) {
    return setupStatus?.authReady === true && !setupStatus.onboardingRequired;
}

function isClaudeTerminalRuntimeId(runtimeId?: string | null) {
    return runtimeId === CLAUDE_TERMINAL_RUNTIME_ID;
}

function getDefaultRuntimeId(
    runtimes: AIRuntimeDescriptor[],
    setupStatusByRuntimeId?: Record<string, AIRuntimeSetupStatus>,
) {
    const readyRuntime = setupStatusByRuntimeId
        ? runtimes.find((runtime) =>
              isRuntimeSetupReady(setupStatusByRuntimeId[runtime.runtime.id]),
          )
        : null;

    return readyRuntime?.runtime.id ?? runtimes[0]?.runtime.id ?? null;
}

function getImplicitDefaultAcpRuntimeId(
    runtimes: AIRuntimeDescriptor[],
    setupStatusByRuntimeId?: Record<string, AIRuntimeSetupStatus>,
) {
    return getDefaultRuntimeId(
        runtimes.filter(
            (runtime) => !isClaudeTerminalRuntimeId(runtime.runtime.id),
        ),
        setupStatusByRuntimeId,
    );
}

function getSelectableDefaultRuntimeId(
    runtimeId: string | null | undefined,
    runtimes: AIRuntimeDescriptor[],
    setupStatusByRuntimeId?: Record<string, AIRuntimeSetupStatus>,
) {
    if (!runtimeId || isClaudeTerminalRuntimeId(runtimeId)) return null;
    if (!runtimes.some((runtime) => runtime.runtime.id === runtimeId)) {
        return null;
    }

    if (!setupStatusByRuntimeId) return runtimeId;
    return isRuntimeSetupReady(setupStatusByRuntimeId[runtimeId])
        ? runtimeId
        : null;
}

function runtimeSupportsCapability(
    runtimes: AIRuntimeDescriptor[],
    runtimeId: string,
    capability: string,
) {
    return runtimes
        .find((runtime) => runtime.runtime.id === runtimeId)
        ?.runtime.capabilities.includes(capability);
}

type ResumeRecoveryStrategy =
    | "custom_acp_continuation"
    | "native_load_session"
    | "transcript_prompt_injection";

function getResumeRecoveryStrategy(
    runtimes: AIRuntimeDescriptor[],
    session: AIChatSession,
): ResumeRecoveryStrategy {
    if (isTranscriptForkSession(session)) {
        return "transcript_prompt_injection";
    }
    if (session.runtimeId.startsWith("custom:")) {
        return "custom_acp_continuation";
    }
    return runtimeSupportsCapability(
        runtimes,
        session.runtimeId,
        "resume_session",
    )
        ? "native_load_session"
        : "transcript_prompt_injection";
}

function getSessionRuntimeStateForLog(session: AIChatSession) {
    return (
        session.runtimeState ??
        (session.isPersistedSession ? "detached" : "live")
    );
}

function logResumeRecovery(
    event: "started" | "succeeded" | "failed",
    payload: {
        resume_strategy: ResumeRecoveryStrategy;
        runtime_id: string;
        persisted_message_count: number;
        loaded_persisted_message_start: number | null;
        resume_context_pending: boolean;
        runtime_state_before: string;
        runtime_state_after: string;
        error_code?: CanonicalConversationErrorCode;
    },
) {
    logCanonicalConversationDiagnostic(`saved chat recovery ${event}`, payload);
}

type CanonicalConversationErrorCode =
    | "authentication_required"
    | "provider_unavailable"
    | "runtime_configuration_invalid"
    | "runtime_disconnected"
    | "transcript_unavailable"
    | "turn_rejected"
    | "unexpected";

function getCanonicalConversationErrorCode(
    message: string,
    runtimeId?: string | null,
): CanonicalConversationErrorCode {
    if (isRuntimeSessionDisconnectedErrorMessage(message)) {
        return "runtime_disconnected";
    }
    if (isAuthenticationErrorMessage(message, runtimeId)) {
        return "authentication_required";
    }
    const normalized = message.toLowerCase();
    if (normalized.includes("configuration is invalid")) {
        return "runtime_configuration_invalid";
    }
    if (
        normalized.includes("transcript") &&
        (normalized.includes("failed to load") ||
            normalized.includes("unavailable"))
    ) {
        return "transcript_unavailable";
    }
    if (
        normalized.includes("provider is unavailable") ||
        normalized.includes("runtime is no longer available")
    ) {
        return "provider_unavailable";
    }
    if (normalized.includes("rejected")) {
        return "turn_rejected";
    }
    return "unexpected";
}

function logCanonicalConversationDiagnostic(
    message: string,
    detail: Record<string, unknown>,
) {
    _canonicalConversationLogSequence += 1;
    logDebug("chat-store", message, detail, {
        onceKey: `canonical-conversation:${_canonicalConversationLogSequence}`,
    });
}

function registerPendingConversationTurnEventRoute(
    sourceSessionId: string,
    targetSessionId: string,
) {
    if (sourceSessionId === targetSessionId) return null;
    const token = crypto.randomUUID();
    _pendingConversationTurnEventRouteBySessionId.set(targetSessionId, {
        sourceSessionId,
        token,
    });
    return token;
}

function clearPendingConversationTurnEventRoute(
    targetSessionId: string,
    token: string,
) {
    if (
        _pendingConversationTurnEventRouteBySessionId.get(targetSessionId)
            ?.token === token
    ) {
        _pendingConversationTurnEventRouteBySessionId.delete(targetSessionId);
    }
}

function getRuntimeReadyButDisabledMessage(
    runtimes: AIRuntimeDescriptor[],
    runtimeId: string,
) {
    const name =
        runtimes.find((runtime) => runtime.runtime.id === runtimeId)?.runtime
            .name ?? "This runtime";
    return `${name} setup is ready, but chat sessions are not enabled yet in this build.`;
}

function getRuntimeNameForUi(
    runtimes: AIRuntimeDescriptor[],
    runtimeId?: string | null,
) {
    if (!runtimeId) return "this runtime";

    return (
        runtimes.find((runtime) => runtime.runtime.id === runtimeId)?.runtime
            .name ?? runtimeId
    ).replace(/ ACP$/, "");
}

function getAuthenticationReconnectMessage(
    runtimeId: string,
    runtimes: AIRuntimeDescriptor[],
) {
    const runtimeName = getRuntimeNameForUi(runtimes, runtimeId);
    return `You were signed out. Reconnect ${runtimeName} to continue.`;
}

function getSessionRuntimeId(
    state: Pick<ChatStore, "activeSessionId" | "sessionsById">,
) {
    const activeSessionId = state.activeSessionId;
    if (!activeSessionId) return null;
    return state.sessionsById[activeSessionId]?.runtimeId ?? null;
}

function getEffectiveRuntimeId(
    state: Pick<
        ChatStore,
        | "activeSessionId"
        | "sessionsById"
        | "selectedRuntimeId"
        | "runtimes"
        | "setupStatusByRuntimeId"
    >,
) {
    return (
        getSessionRuntimeId(state) ??
        state.selectedRuntimeId ??
        getDefaultRuntimeId(state.runtimes, state.setupStatusByRuntimeId)
    );
}

function getSetupStatusForRuntime(
    setupStatusByRuntimeId: Record<string, AIRuntimeSetupStatus>,
    runtimeId?: string | null,
) {
    if (!runtimeId) return null;
    return setupStatusByRuntimeId[runtimeId] ?? null;
}

function reconcileSessionOrder(sessionOrder: string[], sessionsById: Record<string, AIChatSession>) {
    const known = new Set(sessionOrder);
    return [
        ...sessionOrder.filter((id) => sessionsById[id]),
        ...sortSessionIdsByRecency(sessionsById).filter((id) => !known.has(id)),
    ];
}

// Opening, prompting and streaming retain the existing position. Only a new
// session needs a slot; completed turns explicitly promote their session below.
function ensureSessionInOrder(sessionOrder: string[], sessionId: string) {
    return sessionOrder.includes(sessionId)
        ? sessionOrder
        : [sessionId, ...sessionOrder];
}

function promoteCompletedSession(sessionOrder: string[], sessionId: string) {
    useUnreadChatsStore.getState().markCompleted(sessionId);
    if (sessionOrder[0] === sessionId) return sessionOrder;
    return [sessionId, ...sessionOrder.filter((id) => id !== sessionId)];
}

const _changedSessionIdsBySessionsMap = new WeakMap<
    Record<string, AIChatSession>,
    {
        base: Record<string, AIChatSession>;
        sessionIds: ReadonlySet<string>;
    }
>();

function replaceSessionById(
    sessionsById: Record<string, AIChatSession>,
    sessionId: string,
    nextSession: AIChatSession,
) {
    if (sessionsById[sessionId] === nextSession) return sessionsById;
    const nextSessionsById = {
        ...sessionsById,
        [sessionId]: nextSession,
    };
    const pendingChanges = _changedSessionIdsBySessionsMap.get(sessionsById);
    const changedSessionIds = new Set(
        pendingChanges?.sessionIds,
    );
    changedSessionIds.add(sessionId);
    _changedSessionIdsBySessionsMap.set(nextSessionsById, {
        base: pendingChanges?.base ?? sessionsById,
        sessionIds: changedSessionIds,
    });
    return nextSessionsById;
}

function updateSessionById(
    state: Pick<ChatStore, "sessionsById">,
    sessionId: string,
    updater: (session: AIChatSession) => AIChatSession,
) {
    const session = state.sessionsById[sessionId];
    if (!session) return state.sessionsById;
    return replaceSessionById(
        state.sessionsById,
        sessionId,
        updater(session),
    );
}

function toPersistedHistory(session: AIChatSession): PersistedSessionHistory {
    // The edits buffer is intentionally excluded from persisted history.
    // It represents pending local review state, not durable chat history.
    const runtimeCatalog = getRuntimeCatalogSnapshot(session);
    const hasCatalog = hasRuntimeCatalog(runtimeCatalog);
    const messages = getSessionTranscriptMessages(session)
        .filter((m) => !m.inProgress)
        .filter((m) => !isTransientRecoveryStatusMessage(m))
        .filter((m) => !isInternalRuntimeUserEchoMessage(m))
        .filter((m) => m.kind !== "permission")
        .map((m) => ({
            id: m.id,
            role: m.role,
            kind: m.kind,
            content: m.content,
            timestamp: m.timestamp,
            attachments: cloneMessageAttachments(m.attachments),
            title: m.title,
            meta: m.meta,
            permission_request_id: m.permissionRequestId,
            permission_options: m.permissionOptions,
            diffs: m.diffs,
            review_diffs: m.reviewDiffs,
            user_input_request_id: m.userInputRequestId,
            user_input_questions: m.userInputQuestions,
            url_elicitation_request_id: m.urlElicitationRequestId,
            url_elicitation_id: m.urlElicitationId,
            url_elicitation_url: m.urlElicitationUrl,
            plan_entries: m.planEntries,
            plan_detail: m.planDetail,
            tool_action: m.toolAction,
            turn_provenance: m.turnProvenance
                ? {
                      binding_id: m.turnProvenance.bindingId,
                      runtime_id: m.turnProvenance.runtimeId,
                      runtime_session_id:
                          m.turnProvenance.runtimeSessionId,
                      model_id: m.turnProvenance.modelId,
                      mode_id: m.turnProvenance.modeId,
                      options: m.turnProvenance.options,
                      start_reason: m.turnProvenance.startReason,
                      ...(m.turnProvenance.handoffTruncated !== undefined
                          ? {
                                handoff_truncated:
                                    m.turnProvenance.handoffTruncated,
                            }
                          : {}),
                      ...(m.turnProvenance.handoffOmittedTurnCount !== undefined
                          ? {
                                handoff_omitted_turn_count:
                                    m.turnProvenance
                                        .handoffOmittedTurnCount,
                            }
                          : {}),
                  }
                : undefined,
        }));

    const timestamps = messages.map((m) => m.timestamp);
    const startIndex = getSessionPersistedWindowStart(session);
    const messageCount = startIndex + messages.length;
    const createdAt =
        session.persistedCreatedAt ??
        (timestamps.length ? Math.min(...timestamps) : Date.now());
    const updatedAt =
        timestamps.length > 0
            ? Math.max(session.persistedUpdatedAt ?? 0, ...timestamps)
            : (session.persistedUpdatedAt ?? Date.now());

    const conversationBindings = updateConversationBindingsFromLegacySession({
        ...session,
        persistedMessageCount: messageCount,
        persistedUpdatedAt: updatedAt,
    });
    conversationBindings.transcriptObservation = {
        ...conversationBindings.transcriptObservation,
        messageCount,
        updatedAt,
    };

    return {
        version: 1,
        session_id: session.historySessionId || session.sessionId,
        parent_session_id: session.parentSessionId ?? undefined,
        closed_at: session.closedAt ?? undefined,
        runtime_id: session.runtimeId,
        runtime_display_name: session.runtimeDisplayName ?? undefined,
        runtime_revision: session.runtimeRevision ?? undefined,
        runtime_launch_fingerprint:
            session.runtimeLaunchFingerprint ?? undefined,
        runtime_session_id: session.runtimeSessionId ?? undefined,
        continuation_strategy: session.continuationStrategy ?? undefined,
        model_id: session.modelId,
        mode_id: session.modeId,
        additional_roots: session.additionalRoots ?? [],
        models: hasCatalog
            ? session.models.map((model) => ({
                  id: model.id,
                  runtime_id: model.runtimeId,
                  name: model.name,
                  description: model.description,
                  ...(model.agentType ? { agent_type: model.agentType } : {}),
              }))
            : undefined,
        modes: hasCatalog
            ? session.modes.map((mode) => ({
                  id: mode.id,
                  runtime_id: mode.runtimeId,
                  name: mode.name,
                  description: mode.description,
                  disabled: mode.disabled ?? false,
              }))
            : undefined,
        config_options: hasCatalog
            ? session.configOptions.map((option) => ({
                  id: option.id,
                  runtime_id: option.runtimeId,
                  category: option.category,
                  label: option.label,
                  description: option.description ?? null,
                  type: option.type,
                  value: option.value,
                  options: option.options.map((item) => ({
                      value: item.value,
                      label: item.label,
                      description: item.description ?? null,
                      ...(item.agentType ? { agent_type: item.agentType } : {}),
                  })),
              }))
            : undefined,
        created_at: createdAt,
        updated_at: updatedAt,
        start_index: startIndex,
        message_count: messageCount,
        title: getSessionTitle(session),
        custom_title: session.customTitle ?? undefined,
        preview: getSessionPreview(session),
        messages,
        conversation_bindings:
            serializeConversationBindings(conversationBindings),
    };
}

function hasPersistableSessionContent(session: AIChatSession) {
    const history = toPersistedHistory(session);
    return history.messages.length > 0 || history.parent_session_id != null;
}

const _queueDrainLocks = new Set<string>();
const _composerPreflightOwnershipBySessionId = new Map<
    string,
    ComposerPreflightOwnership
>();
const _pendingStopBySessionId = new Map<string, Promise<void>>();
const _pendingSessionPersistence = new Map<string, AIChatSession>();
const _pendingTurnSelectionByConversationId = new Map<
    string,
    ConversationSelection
>();
const _pendingTurnCatalogSelectionByConversationId = new Map<string, ConversationSelection>();
// Keep probe ids on globalThis so Vite HMR cannot forget them while an async
// ACP probe is running. Session-created/list events must never project these
// implementation-detail sessions as user-visible conversations.
const turnCatalogProbeGlobal = globalThis as typeof globalThis & {
    __neverwriteTurnCatalogProbeSessionIds?: Set<string>;
};
const _turnCatalogProbeSessionIds =
    turnCatalogProbeGlobal.__neverwriteTurnCatalogProbeSessionIds ??
    new Set<string>();
turnCatalogProbeGlobal.__neverwriteTurnCatalogProbeSessionIds =
    _turnCatalogProbeSessionIds;
type PendingConversationTurnEventRoute = {
    sourceSessionId: string;
    token: string;
};
const _pendingConversationTurnEventRouteBySessionId = new Map<
    string,
    PendingConversationTurnEventRoute
>();
let _canonicalConversationLogSequence = 0;
let _sessionPersistenceFlushScheduled = false;
let _sessionPersistenceEpoch = 0;

function getSessionPersistenceKey(session: AIChatSession) {
    return session.historySessionId || session.sessionId;
}

function getPreparedTurnCatalogKey(
    selection: Pick<ConversationSelection, "runtimeId" | "modelId">,
) {
    // ACP options can change with the model, so a runtime-only cache key would
    // incorrectly reuse reasoning or service-tier choices across models.
    return `${selection.runtimeId}\u0000${selection.modelId}`;
}

function conversationSelectionsEqual(
    left: ConversationSelection,
    right: ConversationSelection,
) {
    if (
        left.runtimeId !== right.runtimeId ||
        left.modelId !== right.modelId ||
        left.modeId !== right.modeId
    ) {
        return false;
    }

    const optionIds = new Set([
        ...Object.keys(left.options),
        ...Object.keys(right.options),
    ]);
    return [...optionIds].every(
        (optionId) => left.options[optionId] === right.options[optionId],
    );
}

async function persistSessionNow(session: AIChatSession) {
    const vaultPath = getSessionVaultPath(session);
    if (!vaultPath) return;
    if (!hasPersistableSessionContent(session)) return;

    const historyRetentionDays = useChatStore.getState().historyRetentionDays;
    try {
        const history = toPersistedHistory(session);
        await aiSaveSessionHistory(vaultPath, history);
        upsertPersistedHistoryCache(vaultPath, history);
        if (historyRetentionDays > 0) {
            await aiPruneSessionHistories(vaultPath, historyRetentionDays);
        }
    } catch (error) {
        logWarn("chat-store", "Failed to persist session history", error);
    }
}

async function flushPendingSessionPersistence(epoch: number) {
    if (epoch !== _sessionPersistenceEpoch) {
        return;
    }

    _sessionPersistenceFlushScheduled = false;
    const pendingSessions = [..._pendingSessionPersistence.values()];
    _pendingSessionPersistence.clear();

    await Promise.all(
        pendingSessions.map((session) => persistSessionNow(session)),
    );
}

function scheduleSessionPersistence(session: AIChatSession) {
    if (!hasPersistableSessionContent(session)) return;

    _pendingSessionPersistence.set(getSessionPersistenceKey(session), session);
    if (_sessionPersistenceFlushScheduled) {
        return;
    }

    _sessionPersistenceFlushScheduled = true;
    const scheduledEpoch = _sessionPersistenceEpoch;
    queueMicrotask(() => {
        void flushPendingSessionPersistence(scheduledEpoch);
    });
}

function scheduleStaleStreamingCheck(_sessionId: string) {}

function clearStaleStreamingCheck(_sessionId: string) {}

function markSessionStreamingIfLive(session: AIChatSession): AIChatSession {
    if (getPersistedHistorySessionId(session.sessionId)) {
        return session;
    }

    if (session.runtimeState != null && session.runtimeState !== "live") {
        return session;
    }

    if (
        session.status === "streaming" ||
        session.status === "waiting_permission" ||
        session.status === "waiting_user_input"
    ) {
        return session;
    }

    return {
        ...session,
        status: "streaming",
    };
}

function toolActivityKeepsSessionStreaming(status: string) {
    return status === "pending" || status === "in_progress";
}

function statusEventKeepsSessionStreaming(status: string) {
    return status === "pending" || status === "in_progress";
}

function imageGenerationKeepsSessionStreaming(status: string) {
    return status === "pending" || status === "in_progress";
}

function planUpdateKeepsSessionStreaming(payload: AIPlanUpdatePayload) {
    return payload.entries.some((entry) => entry.status === "in_progress");
}

// ---------------------------------------------------------------------------
// Delta buffering: accumulate rapid deltas and flush to Zustand on rAF
// ---------------------------------------------------------------------------
interface DeltaBuffer {
    messageDelta: Map<
        string,
        {
            session_id: string;
            message_id: string;
            role: RuntimeTextMessageRole;
            text: string;
        }
    >;
    thinkingDelta: Map<string, Map<string, string>>;
    flushTimeoutId: number | null;
}

interface SuppressedRuntimeUserEcho {
    session_id: string;
    message_id: string;
    text: string;
    local_message_id: string;
    insert_after_message_id: string | null;
    drop_on_completion?: boolean;
}

const _deltaBuffer: DeltaBuffer = {
    messageDelta: new Map(),
    thinkingDelta: new Map(),
    flushTimeoutId: null,
};
const _suppressedRuntimeUserEchoByKey = new Map<
    string,
    SuppressedRuntimeUserEcho
>();

function normalizeRuntimeTextMessageRole(
    role?: AIChatRole | null,
): RuntimeTextMessageRole {
    return role === "user" ? "user" : "assistant";
}

function runtimeTextMessageTitle(role: RuntimeTextMessageRole) {
    return role === "user" ? "User" : "Assistant";
}

function messageDeltaBufferKey(
    sessionId: string,
    role: RuntimeTextMessageRole,
    messageId: string,
) {
    return `${sessionId}:${role}:${messageId}`;
}

function normalizeRuntimeEchoText(text: string) {
    return text.replace(/\s+/g, " ").trim();
}

function isLocalUserEchoText(localText: string, runtimeText: string) {
    const local = normalizeRuntimeEchoText(localText);
    const runtime = normalizeRuntimeEchoText(runtimeText);
    if (!local || !runtime) {
        return false;
    }

    return (
        local === runtime ||
        local.startsWith(runtime) ||
        local.endsWith(runtime) ||
        local.includes(runtime)
    );
}

// Callers pass an already-normalized session so the transcript is not
// re-normalized on every runtime user delta.
function latestLocalUserEchoCandidate(
    normalizedSession: AIChatSession,
    text: string,
): AIChatMessage | null {
    const messages = normalizedSession.messages ?? [];
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index];
        if (message.role === "user" && message.kind === "text") {
            if (message.title === runtimeTextMessageTitle("user")) {
                return null;
            }
            return isLocalUserEchoText(message.content, text) ? message : null;
        }
    }
    return null;
}

// Expects an already-normalized session (see latestLocalUserEchoCandidate).
function createRuntimeUserEchoMessage(
    normalizedSession: AIChatSession,
    payload: {
        message_id: string;
        text: string;
        insert_after_message_id?: string | null;
    },
) {
    const existingMessage =
        normalizedSession.messagesById?.[payload.message_id] ?? null;
    const workCycleId =
        normalizedSession.activeWorkCycleId ??
        normalizedSession.visibleWorkCycleId ??
        null;

    const message: AIChatMessage = {
        id: existingMessage
            ? `${payload.message_id}:${Date.now()}`
            : payload.message_id,
        role: "user",
        kind: "text",
        content: payload.text,
        workCycleId,
        title: runtimeTextMessageTitle("user"),
        timestamp: Date.now(),
        inProgress: true,
    };

    if (payload.insert_after_message_id !== undefined) {
        return insertSessionMessageAfter(
            normalizedSession,
            message,
            payload.insert_after_message_id,
        );
    }

    return appendSessionMessage(normalizedSession, message);
}

function resolveSuppressedRuntimeUserEcho(
    session: AIChatSession,
    messageId: string,
) {
    const normalizedSession = normalizeSessionTranscript(session);
    const key = messageDeltaBufferKey(
        normalizedSession.sessionId,
        "user",
        messageId,
    );
    const suppressed = _suppressedRuntimeUserEchoByKey.get(key);
    if (!suppressed) {
        return normalizedSession;
    }

    _suppressedRuntimeUserEchoByKey.delete(key);
    if (
        suppressed.drop_on_completion ||
        isPotentialResumeContextPromptText(suppressed.text)
    ) {
        return normalizedSession;
    }

    const localEcho = latestLocalUserEchoCandidate(
        normalizedSession,
        suppressed.text,
    );
    if (
        localEcho?.id === suppressed.local_message_id &&
        isLocalUserEchoText(localEcho.content, suppressed.text)
    ) {
        return normalizedSession;
    }

    return createRuntimeUserEchoMessage(normalizedSession, {
        message_id: messageId,
        text: suppressed.text,
        insert_after_message_id: suppressed.insert_after_message_id,
    });
}

function appendRuntimeTextDelta(
    session: AIChatSession,
    payload: {
        message_id: string;
        role: RuntimeTextMessageRole;
        text: string;
    },
) {
    const normalizedSession = normalizeSessionTranscript(session);
    const workCycleId =
        normalizedSession.activeWorkCycleId ??
        normalizedSession.visibleWorkCycleId ??
        null;
    const title = runtimeTextMessageTitle(payload.role);
    const existingMessage =
        normalizedSession.messagesById?.[payload.message_id] ?? null;
    const bufferKey = messageDeltaBufferKey(
        normalizedSession.sessionId,
        payload.role,
        payload.message_id,
    );

    if (
        existingMessage &&
        existingMessage.role === payload.role &&
        existingMessage.kind === "text"
    ) {
        _suppressedRuntimeUserEchoByKey.delete(bufferKey);
        const nextText = existingMessage.content + payload.text;
        if (
            payload.role === "user" &&
            isPotentialResumeContextPromptText(nextText)
        ) {
            _suppressedRuntimeUserEchoByKey.set(bufferKey, {
                session_id: normalizedSession.sessionId,
                message_id: payload.message_id,
                text: nextText,
                local_message_id: "",
                insert_after_message_id:
                    normalizedSession.messageOrder?.at(-1) ?? null,
                drop_on_completion: true,
            });
            return removeSessionMessage(normalizedSession, payload.message_id);
        }

        return replaceSessionMessage(
            normalizedSession,
            payload.message_id,
            (message) => ({
                ...message,
                content: nextText,
                title: message.title ?? title,
                inProgress: true,
            }),
        );
    }

    if (payload.role === "user") {
        const suppressed = _suppressedRuntimeUserEchoByKey.get(bufferKey);
        const accumulatedText = `${suppressed?.text ?? ""}${payload.text}`;
        if (isPotentialResumeContextPromptText(accumulatedText)) {
            const newUserMessage =
                extractResumeContextNewUserMessage(accumulatedText);
            const localEcho = newUserMessage
                ? latestLocalUserEchoCandidate(
                      normalizedSession,
                      newUserMessage,
                  )
                : null;
            _suppressedRuntimeUserEchoByKey.set(bufferKey, {
                session_id: normalizedSession.sessionId,
                message_id: payload.message_id,
                text: accumulatedText,
                local_message_id: localEcho?.id ?? "",
                insert_after_message_id:
                    normalizedSession.messageOrder?.at(-1) ?? null,
                drop_on_completion: true,
            });
            return normalizedSession;
        }

        const localEcho = latestLocalUserEchoCandidate(
            normalizedSession,
            accumulatedText,
        );
        if (localEcho) {
            _suppressedRuntimeUserEchoByKey.set(bufferKey, {
                session_id: normalizedSession.sessionId,
                message_id: payload.message_id,
                text: accumulatedText,
                local_message_id: localEcho.id,
                insert_after_message_id:
                    normalizedSession.messageOrder?.at(-1) ?? null,
            });
            return normalizedSession;
        }

        if (suppressed) {
            _suppressedRuntimeUserEchoByKey.delete(bufferKey);
            return createRuntimeUserEchoMessage(normalizedSession, {
                message_id: payload.message_id,
                text: accumulatedText,
                insert_after_message_id: suppressed.insert_after_message_id,
            });
        }
    }

    const lastMessageId = normalizedSession.messageOrder?.at(-1) ?? null;
    const lastMsg = lastMessageId
        ? normalizedSession.messagesById?.[lastMessageId]
        : null;

    if (
        lastMsg &&
        lastMsg.id === payload.message_id &&
        lastMsg.role === payload.role &&
        lastMsg.kind === "text" &&
        lastMsg.inProgress
    ) {
        return appendToMessageContent(
            normalizedSession,
            lastMsg.id,
            payload.text,
        );
    }

    const idTaken = existingMessage != null;
    return appendSessionMessage(normalizedSession, {
        id: idTaken
            ? `${payload.message_id}:${Date.now()}`
            : payload.message_id,
        role: payload.role,
        kind: "text",
        content: payload.text,
        workCycleId,
        title,
        timestamp: Date.now(),
        inProgress: true,
    });
}

function flushDeltas() {
    _deltaBuffer.flushTimeoutId = null;
    const { messageDelta, thinkingDelta } = _deltaBuffer;

    if (messageDelta.size === 0 && thinkingDelta.size === 0) return;

    const msgEntries = new Map(messageDelta);
    const thinkEntries = new Map(thinkingDelta);
    messageDelta.clear();
    thinkingDelta.clear();

    useChatStore.setState((state) => {
        let sessionsById = state.sessionsById;
        let changed = false;

        // Apply message deltas
        for (const {
            session_id,
            message_id,
            role,
            text,
        } of msgEntries.values()) {
            const session = sessionsById[session_id];
            if (!session) continue;
            const nextSession = appendRuntimeTextDelta(session, {
                message_id,
                role,
                text,
            });

            if (nextSession === session) continue;

            sessionsById = replaceSessionById(
                sessionsById,
                session_id,
                nextSession,
            );
            changed = true;
        }

        // Apply thinking deltas
        for (const [sessionId, msgMap] of thinkEntries) {
            const session = sessionsById[sessionId];
            if (!session) continue;
            let nextSession = normalizeSessionTranscript(session);
            let sessionChanged = false;
            for (const [messageId, text] of msgMap) {
                if (nextSession.messageIndexById?.[messageId] != null) {
                    nextSession = replaceSessionMessage(
                        nextSession,
                        messageId,
                        (message) => ({
                            ...message,
                            content: message.content + text,
                            inProgress: true,
                        }),
                    );
                    sessionChanged = true;
                }
            }

            if (!sessionChanged) continue;

            sessionsById = replaceSessionById(
                sessionsById,
                sessionId,
                nextSession,
            );
            changed = true;
        }

        if (!changed) return state;

        return { sessionsById };
    });
}

function scheduleDeltaFlush() {
    if (_deltaBuffer.flushTimeoutId === null) {
        _deltaBuffer.flushTimeoutId = window.setTimeout(flushDeltas, 0);
    }
}

function bufferMessageDelta(
    session_id: string,
    message_id: string,
    delta: string,
    role: RuntimeTextMessageRole,
) {
    const key = messageDeltaBufferKey(session_id, role, message_id);
    const existing = _deltaBuffer.messageDelta.get(key);
    if (existing) {
        existing.text += delta;
    } else {
        _deltaBuffer.messageDelta.set(key, {
            session_id,
            message_id,
            role,
            text: delta,
        });
    }
    scheduleDeltaFlush();
}

function bufferThinkingDelta(
    session_id: string,
    message_id: string,
    delta: string,
) {
    let sessionMap = _deltaBuffer.thinkingDelta.get(session_id);
    if (!sessionMap) {
        sessionMap = new Map();
        _deltaBuffer.thinkingDelta.set(session_id, sessionMap);
    }
    const existing = sessionMap.get(message_id);
    sessionMap.set(message_id, existing ? existing + delta : delta);
    scheduleDeltaFlush();
}

function flushDeltasSync() {
    if (_deltaBuffer.flushTimeoutId !== null) {
        window.clearTimeout(_deltaBuffer.flushTimeoutId);
        _deltaBuffer.flushTimeoutId = null;
    }
    flushDeltas();
}

function flushDeltasBeforeTimelineInsert() {
    // Text/thinking deltas are buffered, while tool/status/plan-like events are
    // inserted synchronously. Flush first so messageOrder follows runtime order.
    flushDeltasSync();
}

function clearBufferedDeltasForSession(sessionId: string) {
    for (const [key, value] of _deltaBuffer.messageDelta.entries()) {
        if (value.session_id === sessionId) {
            _deltaBuffer.messageDelta.delete(key);
        }
    }
    for (const [key, value] of _suppressedRuntimeUserEchoByKey.entries()) {
        if (value.session_id === sessionId) {
            _suppressedRuntimeUserEchoByKey.delete(key);
        }
    }
    _deltaBuffer.thinkingDelta.delete(sessionId);

    if (
        _deltaBuffer.flushTimeoutId !== null &&
        _deltaBuffer.messageDelta.size === 0 &&
        _deltaBuffer.thinkingDelta.size === 0
    ) {
        window.clearTimeout(_deltaBuffer.flushTimeoutId);
        _deltaBuffer.flushTimeoutId = null;
    }
}

async function persistSession(session: AIChatSession) {
    scheduleSessionPersistence(session);
}

function persistCurrentSession(sessionId: string) {
    const session = useChatStore.getState().sessionsById[sessionId];
    if (session) {
        void persistSession(session);
    }
}

async function pruneSessionHistoriesForCurrentVault(maxAgeDays: number) {
    const vaultPath = useVaultStore.getState().vaultPath;
    if (
        !vaultPath ||
        maxAgeDays <= 0 ||
        !canAccessAiHistoryStorageForVault(vaultPath)
    ) {
        return 0;
    }
    return aiPruneSessionHistories(vaultPath, maxAgeDays);
}

async function waitForPersistedTranscriptIdle(sessionId: string) {
    while (true) {
        const session = useChatStore.getState().sessionsById[sessionId];
        if (!session || !session.isLoadingPersistedMessages) {
            return;
        }

        await new Promise((resolve) => window.setTimeout(resolve, 16));
    }
}

function restoreMessagesFromHistory(
    history: PersistedSessionHistory,
): AIChatMessage[] {
    return history.messages
        .map((m) =>
            normalizeRestoredMessage({
                id: m.id,
                role: m.role as AIChatRole,
                kind: m.kind as AIChatMessageKind,
                content: m.content,
                timestamp: m.timestamp,
                attachments: cloneMessageAttachments(m.attachments),
                title: m.title,
                meta: m.meta,
                permissionRequestId: m.permission_request_id,
                permissionOptions: m.permission_options,
                diffs: m.diffs,
                reviewDiffs: m.review_diffs,
                userInputRequestId: m.user_input_request_id,
                userInputQuestions: m.user_input_questions,
                urlElicitationRequestId: m.url_elicitation_request_id,
                urlElicitationId: m.url_elicitation_id,
                urlElicitationUrl: m.url_elicitation_url,
                planEntries: m.plan_entries,
                planDetail: m.plan_detail,
                toolAction: m.tool_action,
                turnProvenance: m.turn_provenance
                    ? {
                          bindingId: m.turn_provenance.binding_id,
                          runtimeId: m.turn_provenance.runtime_id,
                          runtimeSessionId:
                              m.turn_provenance.runtime_session_id,
                          modelId: m.turn_provenance.model_id,
                          modeId: m.turn_provenance.mode_id,
                          options: m.turn_provenance.options,
                          startReason: m.turn_provenance.start_reason,
                          handoffTruncated:
                              m.turn_provenance.handoff_truncated,
                          handoffOmittedTurnCount:
                              m.turn_provenance
                                  .handoff_omitted_turn_count,
                      }
                    : undefined,
            }),
        )
        .filter((message) => !isInternalRuntimeUserEchoMessage(message));
}

function migrateConversationScopedSessionMap<T>(
    valuesBySessionId: Record<string, T>,
    valuesByConversationId: Record<string, T>,
    previousSessionIdByConversationId: Record<string, string>,
    nextSessionIdByConversationId: Record<string, string>,
) {
    let next = valuesBySessionId;
    for (const [conversationId, nextSessionId] of Object.entries(
        nextSessionIdByConversationId,
    )) {
        const previousSessionId =
            previousSessionIdByConversationId[conversationId];
        if (!previousSessionId || previousSessionId === nextSessionId) {
            continue;
        }
        const value =
            valuesByConversationId[conversationId] ??
            valuesBySessionId[previousSessionId];
        if (value === undefined) continue;
        if (next === valuesBySessionId) next = { ...valuesBySessionId };
        delete next[previousSessionId];
        next[nextSessionId] = value;
    }
    return next;
}

function synchronizeCanonicalChatProjection(state: ChatStore): ChatStore {
    const projection = projectChatStoreToCanonical(state);
    const composerPartsBySessionId = migrateConversationScopedSessionMap(
        state.composerPartsBySessionId,
        state.composerPartsByConversationId,
        state.sessionIdByConversationId,
        projection.sessionIdByConversationId,
    );
    const queuedMessagesBySessionId = migrateConversationScopedSessionMap(
        state.queuedMessagesBySessionId,
        state.queuedMessagesByConversationId,
        state.sessionIdByConversationId,
        projection.sessionIdByConversationId,
    );
    const queuedMessageEditBySessionId = migrateConversationScopedSessionMap(
        state.queuedMessageEditBySessionId,
        state.queuedMessageEditByConversationId,
        state.sessionIdByConversationId,
        projection.sessionIdByConversationId,
    );
    const activeQueuedMessageBySessionId =
        migrateConversationScopedSessionMap(
            state.activeQueuedMessageBySessionId,
            state.activeQueuedMessageByConversationId,
            state.sessionIdByConversationId,
            projection.sessionIdByConversationId,
        );
    const pausedQueueBySessionId = migrateConversationScopedSessionMap(
        state.pausedQueueBySessionId,
        state.pausedQueueByConversationId,
        state.sessionIdByConversationId,
        projection.sessionIdByConversationId,
    );
    const interruptedTurnStateBySessionId =
        migrateConversationScopedSessionMap(
            state.interruptedTurnStateBySessionId,
            state.interruptedTurnStateByConversationId,
            state.sessionIdByConversationId,
            projection.sessionIdByConversationId,
        );
    const tokenUsageBySessionId = migrateConversationScopedSessionMap(
        state.tokenUsageBySessionId,
        state.tokenUsageByConversationId,
        state.sessionIdByConversationId,
        projection.sessionIdByConversationId,
    );
    return {
        ...state,
        ...projection,
        composerPartsBySessionId,
        queuedMessagesBySessionId,
        queuedMessageEditBySessionId,
        activeQueuedMessageBySessionId,
        pausedQueueBySessionId,
        interruptedTurnStateBySessionId,
        tokenUsageBySessionId,
        composerPartsByConversationId: projectSessionMapToConversations(
            composerPartsBySessionId,
            projection,
        ),
        queuedMessagesByConversationId: projectSessionMapToConversations(
            queuedMessagesBySessionId,
            projection,
        ),
        queuedMessageEditByConversationId: projectSessionMapToConversations(
            queuedMessageEditBySessionId,
            projection,
        ),
        activeQueuedMessageByConversationId: projectSessionMapToConversations(
            activeQueuedMessageBySessionId,
            projection,
        ),
        pausedQueueByConversationId: projectSessionMapToConversations(
            pausedQueueBySessionId,
            projection,
        ),
        interruptedTurnStateByConversationId:
            projectSessionMapToConversations(
                interruptedTurnStateBySessionId,
                projection,
            ),
        tokenUsageByConversationId: projectSessionMapToConversations(
            tokenUsageBySessionId,
            projection,
        ),
    };
}

function canonicalChatProjectionInputsEqual(
    left: ChatStore,
    right: ChatStore,
) {
    return (
        left.sessionsById === right.sessionsById &&
        left.sessionOrder === right.sessionOrder &&
        left.activeSessionId === right.activeSessionId &&
        left.composerPartsBySessionId === right.composerPartsBySessionId &&
        left.queuedMessagesBySessionId === right.queuedMessagesBySessionId &&
        left.queuedMessageEditBySessionId ===
            right.queuedMessageEditBySessionId &&
        left.activeQueuedMessageBySessionId ===
            right.activeQueuedMessageBySessionId &&
        left.pausedQueueBySessionId === right.pausedQueueBySessionId &&
        left.interruptedTurnStateBySessionId ===
            right.interruptedTurnStateBySessionId &&
        left.tokenUsageBySessionId === right.tokenUsageBySessionId
    );
}

function haveSameRecordKeys<T>(
    previous: Readonly<Record<string, T>>,
    next: Readonly<Record<string, T>>,
) {
    const previousKeys = Object.keys(previous);
    const nextKeys = Object.keys(next);
    return (
        previousKeys.length === nextKeys.length &&
        previousKeys.every((key) => Object.hasOwn(next, key))
    );
}

function projectChangedSessionMapToConversations<T>(
    previousValuesBySessionId: Readonly<Record<string, T>>,
    nextValuesBySessionId: Readonly<Record<string, T>>,
    previousValuesByConversationId: Record<string, T>,
    projection: Pick<
        ChatStore,
        | "conversationIdBySessionRef"
        | "conversationsById"
        | "sessionIdByConversationId"
    >,
) {
    if (previousValuesBySessionId === nextValuesBySessionId) {
        return previousValuesByConversationId;
    }

    const affectedConversationIds = new Set<string>();
    const sessionRefs = new Set([
        ...Object.keys(previousValuesBySessionId),
        ...Object.keys(nextValuesBySessionId),
    ]);
    for (const sessionRef of sessionRefs) {
        if (
            Object.hasOwn(previousValuesBySessionId, sessionRef) ===
                Object.hasOwn(nextValuesBySessionId, sessionRef) &&
            previousValuesBySessionId[sessionRef] ===
                nextValuesBySessionId[sessionRef]
        ) {
            continue;
        }
        const conversationId = resolveConversationId(
            projection,
            sessionRef,
        );
        if (conversationId) affectedConversationIds.add(conversationId);
    }

    let projected = previousValuesByConversationId;
    const resolveValue = createConversationScopedValueResolver(
        nextValuesBySessionId,
        projection,
    );
    for (const conversationId of affectedConversationIds) {
        const resolved = resolveValue(conversationId);
        const hadValue = Object.hasOwn(projected, conversationId);
        if (!resolved.hasValue) {
            if (!hadValue) continue;
            if (projected === previousValuesByConversationId) {
                projected = { ...previousValuesByConversationId };
            }
            delete projected[conversationId];
            continue;
        }
        if (hadValue && projected[conversationId] === resolved.value) continue;
        if (projected === previousValuesByConversationId) {
            projected = { ...previousValuesByConversationId };
        }
        projected[conversationId] = resolved.value;
    }

    return projected;
}

function synchronizeCanonicalChatProjectionIncrementally(
    previous: ChatStore,
    next: ChatStore,
): ChatStore | null {
    const pendingChanges = _changedSessionIdsBySessionsMap.get(
        next.sessionsById,
    );
    const changedSessionIds =
        previous.sessionsById === next.sessionsById
            ? new Set<string>()
            : pendingChanges?.base === previous.sessionsById
              ? pendingChanges.sessionIds
              : undefined;
    if (pendingChanges) {
        // Hints belong to this Zustand transition only. Keeping them on the
        // committed map would accumulate unrelated sessions across updates.
        _changedSessionIdsBySessionsMap.delete(next.sessionsById);
    }
    if (
        previous.sessionOrder !== next.sessionOrder ||
        previous.activeSessionId !== next.activeSessionId ||
        (!changedSessionIds &&
            !haveSameRecordKeys(previous.sessionsById, next.sessionsById))
    ) {
        return null;
    }

    let conversationsById = next.conversationsById;
    if (previous.sessionsById !== next.sessionsById) {
        for (const sessionId of
            changedSessionIds ?? Object.keys(next.sessionsById)) {
            const previousSession = previous.sessionsById[sessionId];
            const nextSession = next.sessionsById[sessionId];
            if (previousSession === nextSession) continue;
            if (
                !previousSession ||
                !nextSession ||
                !hasSameCanonicalSessionTopology(
                    previousSession,
                    nextSession,
                )
            ) {
                return null;
            }

            const conversationId = resolveConversationId(
                next,
                nextSession.sessionId,
            );
            if (!conversationId) return null;

            // A stale compatibility session may share a durable conversation
            // with the active session. Only the elected session owns content.
            if (
                next.sessionIdByConversationId[conversationId] !==
                nextSession.sessionId
            ) {
                continue;
            }

            const previousConversation = conversationsById[conversationId];
            if (!previousConversation) return null;
            const nextConversation =
                projectCanonicalConversationContentUpdate(
                    previousConversation,
                    nextSession,
                );
            if (nextConversation === previousConversation) continue;
            if (conversationsById === next.conversationsById) {
                conversationsById = { ...next.conversationsById };
            }
            conversationsById[conversationId] = nextConversation;
        }
    }

    const projection = { ...next, conversationsById };
    return {
        ...next,
        conversationsById,
        composerPartsByConversationId:
            projectChangedSessionMapToConversations(
                previous.composerPartsBySessionId,
                next.composerPartsBySessionId,
                next.composerPartsByConversationId,
                projection,
            ),
        queuedMessagesByConversationId:
            projectChangedSessionMapToConversations(
                previous.queuedMessagesBySessionId,
                next.queuedMessagesBySessionId,
                next.queuedMessagesByConversationId,
                projection,
            ),
        queuedMessageEditByConversationId:
            projectChangedSessionMapToConversations(
                previous.queuedMessageEditBySessionId,
                next.queuedMessageEditBySessionId,
                next.queuedMessageEditByConversationId,
                projection,
            ),
        activeQueuedMessageByConversationId:
            projectChangedSessionMapToConversations(
                previous.activeQueuedMessageBySessionId,
                next.activeQueuedMessageBySessionId,
                next.activeQueuedMessageByConversationId,
                projection,
            ),
        pausedQueueByConversationId:
            projectChangedSessionMapToConversations(
                previous.pausedQueueBySessionId,
                next.pausedQueueBySessionId,
                next.pausedQueueByConversationId,
                projection,
            ),
        interruptedTurnStateByConversationId:
            projectChangedSessionMapToConversations(
                previous.interruptedTurnStateBySessionId,
                next.interruptedTurnStateBySessionId,
                next.interruptedTurnStateByConversationId,
                projection,
            ),
        tokenUsageByConversationId:
            projectChangedSessionMapToConversations(
                previous.tokenUsageBySessionId,
                next.tokenUsageBySessionId,
                next.tokenUsageByConversationId,
                projection,
            ),
    };
}

function withCanonicalChatProjection(
    configure: StateCreator<ChatStore>,
): StateCreator<ChatStore> {
    return (set, get, api) => {
        const projectedSet = ((partial, replace) => {
            const update = (state: ChatStore) => {
                const patch =
                    typeof partial === "function" ? partial(state) : partial;
                if (!replace && patch === state) return state;
                const nextState = replace
                    ? (patch as ChatStore)
                    : ({ ...state, ...patch } as ChatStore);
                if (
                    !replace &&
                    canonicalChatProjectionInputsEqual(state, nextState)
                ) {
                    return nextState;
                }
                if (!replace) {
                    const incremental =
                        synchronizeCanonicalChatProjectionIncrementally(
                            state,
                            nextState,
                        );
                    if (incremental) return incremental;
                }
                return synchronizeCanonicalChatProjection(nextState);
            };

            if (replace) {
                set(update, true);
            } else {
                set(update);
            }
        }) as typeof set;

        api.setState = projectedSet;
        return synchronizeCanonicalChatProjection(
            configure(projectedSet, get, api),
        );
    };
}

export function resolveChatConversationId(
    state: Pick<
        ChatStore,
        "conversationIdBySessionRef" | "conversationsById"
    >,
    ref: string | null | undefined,
) {
    return resolveConversationId(state, ref);
}

export function resolveChatSessionId(
    state: Pick<
        ChatStore,
        | "conversationIdBySessionRef"
        | "conversationsById"
        | "sessionIdByConversationId"
        | "sessionsById"
    >,
    ref: string | null | undefined,
) {
    if (ref) {
        const pendingRoute =
            _pendingConversationTurnEventRouteBySessionId.get(ref);
        if (
            pendingRoute &&
            state.sessionsById[pendingRoute.sourceSessionId]
        ) {
            return pendingRoute.sourceSessionId;
        }
    }
    return resolveLegacySessionId(state, ref);
}

const createChatStore: StateCreator<ChatStore> = (set, get) => {
    async function loadPersistedTranscript(
        sessionId: string,
        mode: "latest" | "full" | "older",
    ): Promise<boolean> {
        const session = get().sessionsById[sessionId];
        if (!session) return false;
        const expectedHistorySessionId = getRuntimeHistorySessionId(session);

        const persistedCount = session.persistedMessageCount ?? 0;
        if (persistedCount === 0) {
            if (
                session.loadedPersistedMessageStart === 0 &&
                !session.isLoadingPersistedMessages
            ) {
                return true;
            }

            set((state) => {
                const current = state.sessionsById[sessionId];
                if (!current) {
                    return state;
                }
                const currentSession: AIChatSession = current;

                if (
                    currentSession.loadedPersistedMessageStart === 0 &&
                    !currentSession.isLoadingPersistedMessages
                ) {
                    return state;
                }

                return {
                    sessionsById: updateSessionById(
                        state,
                        sessionId,
                        (nextSession) => {
                            if (
                                nextSession.loadedPersistedMessageStart === 0 &&
                                !nextSession.isLoadingPersistedMessages
                            ) {
                                return nextSession;
                            }

                            return {
                                ...nextSession,
                                loadedPersistedMessageStart: 0,
                                isLoadingPersistedMessages: false,
                            };
                        },
                    ),
                };
            });
            return true;
        }

        if (session.isLoadingPersistedMessages) {
            await waitForPersistedTranscriptIdle(sessionId);
            return loadPersistedTranscript(sessionId, mode);
        }

        if (
            (mode === "latest" || mode === "full") &&
            hasFullPersistedTranscriptLoaded(session)
        ) {
            return true;
        }

        if (
            mode === "latest" &&
            session.loadedPersistedMessageStart != null &&
            session.loadedPersistedMessageStart < persistedCount
        ) {
            return true;
        }

        if (mode === "older" && !hasOlderPersistedMessages(session)) {
            return true;
        }

        const currentStart =
            session.loadedPersistedMessageStart ?? persistedCount;
        const startIndex =
            mode === "full"
                ? 0
                : mode === "older"
                  ? Math.max(0, currentStart - TRANSCRIPT_PAGE_SIZE)
                  : Math.max(0, persistedCount - TRANSCRIPT_PAGE_SIZE);
        const limit =
            mode === "full"
                ? persistedCount
                : mode === "older"
                  ? currentStart - startIndex
                  : persistedCount - startIndex;

        if (limit <= 0) return true;

        const vaultPath = useVaultStore.getState().vaultPath;
        if (!vaultPath || !canAccessAiHistoryStorageForVault(vaultPath)) {
            return false;
        }

        set((state) => ({
            sessionsById: updateSessionById(state, sessionId, (current) => ({
                ...current,
                isLoadingPersistedMessages: true,
            })),
        }));

        try {
            const payload: unknown = await aiLoadSessionHistoryPage(
                vaultPath,
                getRuntimeHistorySessionId(session),
                startIndex,
                limit,
            );
            if (!isPersistedHistoryPage(payload)) {
                throw new Error(
                    "Persisted transcript page payload is invalid.",
                );
            }
            const page = payload;
            if (page.session_id !== expectedHistorySessionId) {
                throw new Error("Persisted transcript page session mismatch.");
            }

            set((state) => ({
                sessionsById: updateSessionById(state, sessionId, (current) => {
                    const currentSession = normalizeSessionTranscript(current);
                    const shouldPrepend =
                        mode === "older" ||
                        (currentSession.messages.length > 0 &&
                            currentSession.loadedPersistedMessageStart !=
                                null &&
                            currentSession.loadedPersistedMessageStart >=
                                (currentSession.persistedMessageCount ?? 0));

                    return applyPersistedHistoryPage(
                        currentSession,
                        page,
                        shouldPrepend ? "prepend" : "replace",
                    );
                }),
            }));
            return true;
        } catch (error) {
            set((state) => ({
                sessionsById: updateSessionById(
                    state,
                    sessionId,
                    (current) => ({
                        ...current,
                        isLoadingPersistedMessages: false,
                    }),
                ),
            }));
            logWarn(
                "chat-store",
                "Failed to load persisted session transcript page",
                error,
            );
            return false;
        }
    }

    async function prepareSessionForPromptBuild(
        sessionId: string,
    ): Promise<string | null> {
        let activeSessionId = sessionId;
        let session = get().sessionsById[activeSessionId];
        if (!session || session.isResumingSession) {
            return null;
        }

        if (!isLiveRuntimeSession(session)) {
            const resumedSessionId = await get().resumeSession(activeSessionId);
            if (!resumedSessionId) {
                return null;
            }

            activeSessionId = resumedSessionId;
            session = get().sessionsById[activeSessionId];
            if (!session || session.isResumingSession) {
                return null;
            }
        }

        if (needsFullResumeContextTranscript(session)) {
            const loaded = await loadPersistedTranscript(
                activeSessionId,
                "full",
            );
            if (!loaded) {
                get().applySessionError({
                    session_id: activeSessionId,
                    message:
                        "Failed to load the full saved transcript before sending.",
                });
                return null;
            }
        }

        return activeSessionId;
    }

    function patchQueuedMessage(
        sessionId: string,
        messageId: string,
        patch: Partial<QueuedChatMessage>,
    ) {
        set((state) => {
            const nextQueuedMessagesBySessionId = updateQueuedMessage(
                state.queuedMessagesBySessionId,
                sessionId,
                messageId,
                (item) => ({ ...item, ...patch }),
            );
            return nextQueuedMessagesBySessionId ===
                state.queuedMessagesBySessionId
                ? state
                : {
                      queuedMessagesBySessionId: nextQueuedMessagesBySessionId,
                  };
        });
    }

    function setActiveQueuedMessage(
        sessionId: string,
        deferredMessage: DeferredQueuedMessage | null,
    ) {
        set((state) => {
            const nextActiveQueuedMessageBySessionId =
                cleanupDeferredQueuedMessagesBySessionId(
                    state.activeQueuedMessageBySessionId,
                    sessionId,
                    deferredMessage,
                );
            return nextActiveQueuedMessageBySessionId ===
                state.activeQueuedMessageBySessionId
                ? state
                : {
                      activeQueuedMessageBySessionId:
                          nextActiveQueuedMessageBySessionId,
                  };
        });
    }

    function updateActiveQueuedMessage(
        sessionId: string,
        updater: (
            deferredMessage: DeferredQueuedMessage,
        ) => DeferredQueuedMessage,
    ) {
        set((state) => {
            const deferredMessage =
                state.activeQueuedMessageBySessionId[sessionId];
            if (!deferredMessage) {
                return state;
            }

            return {
                activeQueuedMessageBySessionId: {
                    ...state.activeQueuedMessageBySessionId,
                    [sessionId]: updater(deferredMessage),
                },
            };
        });
    }

    function activateQueuedMessage(
        sessionId: string,
        messageId: string,
    ): DeferredQueuedMessage | null {
        let nextDeferredMessage: DeferredQueuedMessage | null = null;

        set((state) => {
            const queue = state.queuedMessagesBySessionId[sessionId] ?? [];
            const queuedStateItem = queue.find((item) => item.id === messageId);
            if (!queuedStateItem) {
                return state;
            }

            nextDeferredMessage = {
                ...createDeferredQueuedMessage(queue, queuedStateItem),
                item: {
                    ...queuedStateItem,
                    status: "sending",
                },
            };

            return {
                queuedMessagesBySessionId: cleanupQueuedMessagesBySessionId(
                    state.queuedMessagesBySessionId,
                    sessionId,
                    queue.filter((item) => item.id !== messageId),
                ),
                activeQueuedMessageBySessionId: {
                    ...state.activeQueuedMessageBySessionId,
                    [sessionId]: nextDeferredMessage,
                },
            };
        });

        return nextDeferredMessage;
    }

    function takeQueuedMessage(
        sessionId: string,
        messageId: string,
    ): DeferredQueuedMessage | null {
        let deferredMessage: DeferredQueuedMessage | null = null;

        set((state) => {
            const queue = state.queuedMessagesBySessionId[sessionId] ?? [];
            const queuedStateItem = queue.find((item) => item.id === messageId);
            if (!queuedStateItem) {
                return state;
            }

            deferredMessage = {
                ...createDeferredQueuedMessage(queue, queuedStateItem),
                item: {
                ...queuedStateItem,
                status: "queued",
                },
            };
            return {
                queuedMessagesBySessionId: cleanupQueuedMessagesBySessionId(
                    state.queuedMessagesBySessionId,
                    sessionId,
                    queue.filter((item) => item.id !== messageId),
                ),
            };
        });

        return deferredMessage;
    }

    function restoreActiveQueuedMessage(
        sessionId: string,
        updater: (item: QueuedChatMessage) => QueuedChatMessage,
    ) {
        set((state) => {
            const deferredMessage =
                state.activeQueuedMessageBySessionId[sessionId];
            if (!deferredMessage) {
                return state;
            }

            const currentQueue =
                state.queuedMessagesBySessionId[sessionId] ?? [];
            const restoredQueue = restoreDeferredQueuedMessage(currentQueue, {
                ...deferredMessage,
                item: updater(deferredMessage.item),
            });

            return {
                queuedMessagesBySessionId: cleanupQueuedMessagesBySessionId(
                    state.queuedMessagesBySessionId,
                    sessionId,
                    restoredQueue,
                ),
                activeQueuedMessageBySessionId:
                    cleanupDeferredQueuedMessagesBySessionId(
                        state.activeQueuedMessageBySessionId,
                        sessionId,
                        null,
                    ),
            };
        });
    }

    function pauseQueueForCancellation(
        sessionId: string,
        deferredMessage: DeferredQueuedMessage | null,
    ) {
        set((state) => {
            const currentPausedQueue = state.pausedQueueBySessionId[sessionId];
            const nextDeferredMessages = deferredMessage
                ? mergeDeferredQueuedMessage(
                      currentPausedQueue?.reinstateAfterNextManualSend ?? [],
                      deferredMessage,
                  )
                : (currentPausedQueue?.reinstateAfterNextManualSend ?? []);

            return {
                pausedQueueBySessionId: {
                    ...state.pausedQueueBySessionId,
                    [sessionId]: {
                        reinstateAfterNextManualSend: nextDeferredMessages,
                    },
                },
                activeQueuedMessageBySessionId:
                    cleanupDeferredQueuedMessagesBySessionId(
                        state.activeQueuedMessageBySessionId,
                        sessionId,
                        null,
                    ),
            };
        });
    }

    function releasePausedQueueForManualSend(sessionId: string) {
        set((state) => {
            const pausedQueue = state.pausedQueueBySessionId[sessionId];
            if (!pausedQueue) {
                return state;
            }

            const currentQueue =
                state.queuedMessagesBySessionId[sessionId] ?? [];
            const nextQueue = restoreDeferredQueuedMessages(
                currentQueue,
                pausedQueue.reinstateAfterNextManualSend,
            );

            return {
                queuedMessagesBySessionId: cleanupQueuedMessagesBySessionId(
                    state.queuedMessagesBySessionId,
                    sessionId,
                    nextQueue,
                ),
                pausedQueueBySessionId: cleanupPausedQueueBySessionId(
                    state.pausedQueueBySessionId,
                    sessionId,
                    null,
                ),
            };
        });
    }

    async function syncQueuedMessageConfig(
        sessionId: string,
        queuedItem: QueuedChatMessage,
        previousOptions: AIChatSession["configOptions"],
    ) {
        let session = get().sessionsById[sessionId];
        if (!session) return null;
        const knownOptions = [...previousOptions, ...session.configOptions];

        const selectedModelId =
            getModelConfigOption(session)?.value ?? session.modelId;
        if (
            queuedItem.modelId &&
            queuedItem.modelId !== selectedModelId &&
            supportsModelSelection(session, queuedItem.modelId)
        ) {
            const modelConfig = getModelConfigOption(session);
            session =
                modelConfig &&
                modelConfig.options.some(
                    (option) => option.value === queuedItem.modelId,
                )
                    ? await aiSetConfigOption(
                          sessionId,
                          modelConfig.id,
                          queuedItem.modelId,
                      )
                    : await aiSetModel(sessionId, queuedItem.modelId);
            get().upsertSession(session);
        }

        session = get().sessionsById[sessionId] ?? session;
        if (!session) return null;

        const modeOptionForSelection = getModeConfigOption(session);
        const normalizedModeId = normalizeConversationSelectionForSession(
            session,
            {
                runtimeId: session.runtimeId,
                modelId:
                    getModelConfigOption(session)?.value ?? session.modelId,
                modeId: queuedItem.modeId ?? session.modeId,
                options: {},
            },
        ).modeId;
        const normalizedModeIsAvailable = modeOptionForSelection
            ? modeOptionForSelection.options.some(
                  (option) => option.value === normalizedModeId,
              )
            : session.modes.some(
                  (mode) => mode.id === normalizedModeId && !mode.disabled,
              );
        if (
            normalizedModeId &&
            normalizedModeId !== session.modeId &&
            normalizedModeIsAvailable
        ) {
            knownOptions.push(...session.configOptions);
            session = await aiSetMode(sessionId, normalizedModeId);
            get().upsertSession(session);
        }

        session = get().sessionsById[sessionId] ?? session;
        if (!session) return null;

        const modeOptionId = getModeConfigOption(session)?.id ?? null;
        const modelOptionId = getModelConfigOption(session)?.id ?? null;
        let effectiveSelection = reconcileInheritedAcpOptions(
            session,
            {
                runtimeId: session.runtimeId,
                modelId: queuedItem.modelId ?? session.modelId,
                modeId: normalizedModeId,
                options: queuedItem.optionsSnapshot,
            },
            knownOptions,
        );
        for (const optionId of Object.keys(effectiveSelection.options)) {
            const option = session.configOptions.find(
                (candidate) => candidate.id === optionId,
            );
            if (
                !option ||
                option.id === modeOptionId ||
                option.id === modelOptionId ||
                !(option.id in effectiveSelection.options)
            ) {
                continue;
            }

            const nextValue = effectiveSelection.options[option.id];
            if (
                nextValue === option.value ||
                !option.options.some(
                    (candidate) => candidate.value === nextValue,
                )
            ) {
                continue;
            }

            knownOptions.push(...session.configOptions);
            session = await aiSetConfigOption(sessionId, option.id, nextValue);
            get().upsertSession(session);
            session = get().sessionsById[sessionId] ?? session;
            if (!session) return null;
            effectiveSelection = reconcileInheritedAcpOptions(
                session,
                effectiveSelection,
                knownOptions,
            );
        }

        const normalizedSelection = normalizeConversationSelectionForSession(
            session,
            {
                runtimeId: session.runtimeId,
                modelId:
                    getModelConfigOption(session)?.value ?? session.modelId,
                modeId: queuedItem.modeId ?? session.modeId,
                options: {},
            },
        );
        const modeOption = getModeConfigOption(session);
        const nextOptionsSnapshot = modeOption
            ? {
                  ...effectiveSelection.options,
                  [modeOption.id]: normalizedSelection.modeId,
              }
            : effectiveSelection.options;
        const nextQueuedItem =
            queuedItem.modeId === normalizedSelection.modeId &&
            Object.keys(queuedItem.optionsSnapshot).length ===
                Object.keys(nextOptionsSnapshot).length &&
            Object.entries(nextOptionsSnapshot).every(
                ([id, value]) => queuedItem.optionsSnapshot[id] === value,
            )
                ? queuedItem
                : {
                      ...queuedItem,
                      modeId: normalizedSelection.modeId,
                      optionsSnapshot: nextOptionsSnapshot,
                  };
        if (nextQueuedItem !== queuedItem) {
            updateActiveQueuedMessage(sessionId, (deferredMessage) =>
                deferredMessage.item.id === queuedItem.id
                    ? { ...deferredMessage, item: nextQueuedItem }
                    : deferredMessage,
            );
        }

        // Waiting messages for this same model also own saved preferences.
        // Reconcile them while the old catalog is still available, before a
        // later turn can lose the evidence that these values were inherited.
        const configuredSession = session;
        set((state) => {
            const queued = state.queuedMessagesBySessionId[sessionId];
            if (!queued?.length) return state;
            const reconciled = queued.map((item) => {
                const selection = {
                    runtimeId: item.runtimeId ?? configuredSession.runtimeId,
                    modelId: item.modelId ?? configuredSession.modelId,
                    modeId: item.modeId ?? configuredSession.modeId,
                    options: item.optionsSnapshot,
                };
                const nextSelection = reconcileInheritedAcpOptions(
                    configuredSession,
                    selection,
                    knownOptions,
                );
                return conversationSelectionsEqual(selection, nextSelection)
                    ? item
                    : { ...item, optionsSnapshot: nextSelection.options };
            });
            if (reconciled.every((item, index) => item === queued[index]))
                return state;
            return {
                queuedMessagesBySessionId: {
                    ...state.queuedMessagesBySessionId,
                    [sessionId]: reconciled,
                },
            };
        });

        return { session, queuedItem: nextQueuedItem };
    }

    function inheritedConversationOptions(
        sourceSession: AIChatSession,
        runtime: AIRuntimeDescriptor | undefined,
    ) {
        return [
            ...sourceSession.configOptions,
            ...(sourceSession.conversationBindings?.providerBindings.flatMap(
                (binding) => binding.configOptions,
            ) ?? []),
            ...(runtime?.configOptions ?? []),
        ];
    }

    async function configureConversationTurnSession(
        initialSession: AIChatSession,
        selection: ConversationSelection,
        previousOptions: AIChatSession["configOptions"],
    ) {
        let session = initialSession;
        const knownOptions = [
            ...previousOptions,
            ...initialSession.configOptions,
        ];
        if (
            selection.modelId &&
            selection.modelId !==
                (getModelConfigOption(session)?.value ?? session.modelId) &&
            supportsModelSelection(session, selection.modelId)
        ) {
            const modelConfig = getModelConfigOption(session);
            session = modelConfig
                ? await aiSetConfigOption(
                      session.sessionId,
                      modelConfig.id,
                      selection.modelId,
                  )
                : await aiSetModel(session.sessionId, selection.modelId);
        }
        const normalizedSelection = normalizeConversationSelectionForSession(
            session,
            selection,
        );
        const modeOptionForSelection = getModeConfigOption(session);
        const normalizedModeIsAvailable = modeOptionForSelection
            ? modeOptionForSelection.options.some(
                  (option) => option.value === normalizedSelection.modeId,
              )
            : session.modes.some(
                  (mode) =>
                      mode.id === normalizedSelection.modeId &&
                      !mode.disabled,
              );
        if (
            normalizedSelection.modeId &&
            normalizedSelection.modeId !== session.modeId &&
            normalizedModeIsAvailable
        ) {
            knownOptions.push(...session.configOptions);
            session = await aiSetMode(
                session.sessionId,
                normalizedSelection.modeId,
            );
        }
        const modeOption = getModeConfigOption(session);

        let effectiveSelection = reconcileInheritedAcpOptions(
            session,
            {
                ...normalizedSelection,
                options: {
                    ...normalizedSelection.options,
                    ...(modeOption
                        ? { [modeOption.id]: normalizedSelection.modeId }
                        : {}),
                },
            },
            knownOptions,
        );
        const modelOptionId = getModelConfigOption(session)?.id ?? null;
        for (const optionId of Object.keys(effectiveSelection.options)) {
            if (!(optionId in effectiveSelection.options)) continue;
            const value = effectiveSelection.options[optionId];
            const option = session.configOptions.find(
                (candidate) => candidate.id === optionId,
            );
            if (
                !option ||
                option.category === "mode" ||
                option.id === modelOptionId ||
                option.value === value ||
                !option.options.some((candidate) => candidate.value === value)
            ) {
                continue;
            }
            knownOptions.push(...session.configOptions);
            session = await aiSetConfigOption(
                session.sessionId,
                option.id,
                value,
            );
            // Each response replaces the full catalog, including dependencies
            // of options applied earlier in this loop.
            effectiveSelection = reconcileInheritedAcpOptions(
                session,
                effectiveSelection,
                knownOptions,
            );
        }

        const actualSelection = getConversationSelection(session);
        if (actualSelection.runtimeId !== effectiveSelection.runtimeId) {
            throw new Error("The selected ACP provider was not applied.");
        }
        if (actualSelection.modelId !== effectiveSelection.modelId) {
            throw new Error(
                `The selected model is unavailable: ${effectiveSelection.modelId}`,
            );
        }
        if (actualSelection.modeId !== effectiveSelection.modeId) {
            throw new Error(
                `The selected mode is unavailable: ${effectiveSelection.modeId}`,
            );
        }
        for (const [optionId, value] of Object.entries(
            effectiveSelection.options,
        )) {
            const option = session.configOptions.find(
                (candidate) => candidate.id === optionId,
            );
            if (!option) {
                throw new Error(
                    `The selected ACP option is unavailable: ${optionId}`,
                );
            }
            if (option.value !== value) {
                throw new Error(
                    `The selected ACP option was not applied: ${optionId}`,
                );
            }
        }
        return { session, selection: effectiveSelection };
    }

    function sessionCanApplyConversationSelection(
        session: AIChatSession,
        selection: ConversationSelection,
    ) {
        if (session.runtimeId !== selection.runtimeId) {
            return false;
        }
        const selectedModelId =
            getModelConfigOption(session)?.value ?? session.modelId;
        if (
            selection.modelId !== selectedModelId &&
            !supportsModelSelection(session, selection.modelId)
        ) {
            return false;
        }
        if (
            selection.modeId !== session.modeId &&
            !session.modes.some(
                (mode) => mode.id === selection.modeId && !mode.disabled,
            )
        ) {
            return false;
        }

        return Object.entries(selection.options).every(
            ([optionId, value]) => {
                const option = session.configOptions.find(
                    (candidate) => candidate.id === optionId,
                );
                return (
                    option != null &&
                    (option.value === value ||
                        option.options.some(
                            (candidate) => candidate.value === value,
                        ))
                );
            },
        );
    }

    function resolveDiscoveredConversationSelection(
        runtime: AIRuntimeDescriptor,
        session: AIChatSession,
        requestedSelection: ConversationSelection,
    ) {
        if (
            sessionCanApplyConversationSelection(
                session,
                requestedSelection,
            )
        ) {
            return requestedSelection;
        }

        const descriptorDefault = getDefaultConversationSelection({ runtime });
        if (
            conversationSelectionsEqual(
                requestedSelection,
                descriptorDefault,
            )
        ) {
            // Runtime descriptors are only bootstrap metadata. In particular,
            // most built-ins advertise a synthetic `auto` model before their
            // ACP has connected. Discovery must adopt the live session's real
            // default instead of rejecting the catalog we just loaded.
            return getConversationSelection(session);
        }

        // Explicit user selections remain strict. The normal configuration
        // path applies the model first, then reconciles options against the
        // model-specific catalog returned by the ACP.
        return requestedSelection;
    }

    async function connectCustomConversationBinding(
        binding: AcpConversationBinding,
        vaultPath: string | null,
        additionalRoots: string[],
    ) {
        const runtimeSessionId = binding.runtimeSessionId?.trim();
        const launchFingerprint = binding.runtimeLaunchFingerprint?.trim();
        const continuationStrategy = binding.continuationStrategy;
        if (
            !runtimeSessionId ||
            !launchFingerprint ||
            !continuationStrategy ||
            continuationStrategy === "new_session_only"
        ) {
            throw new Error(
                "The selected custom ACP binding cannot be continued.",
            );
        }

        let confirmedLaunchFingerprint: string | null = null;
        let result = await aiContinueCustomRuntimeSession({
            runtimeId: binding.runtimeId,
            runtimeSessionId,
            runtimeLaunchFingerprint: launchFingerprint,
            continuationStrategy,
            confirmedLaunchFingerprint,
            vaultPath,
            additionalRoots,
        });
        while (result.status === "confirmation_required") {
            const approved = await confirm(result.message, {
                title: "Custom ACP runtime changed",
                kind: "warning",
                okLabel: "Continue",
                cancelLabel: "Cancel",
            });
            if (!approved) {
                const cancelled = new Error(
                    "Custom provider continuation cancelled.",
                );
                cancelled.name = "ConversationTurnCancelledError";
                throw cancelled;
            }
            confirmedLaunchFingerprint = result.launchFingerprint;
            result = await aiContinueCustomRuntimeSession({
                runtimeId: binding.runtimeId,
                runtimeSessionId,
                runtimeLaunchFingerprint: launchFingerprint,
                continuationStrategy,
                confirmedLaunchFingerprint,
                vaultPath,
                additionalRoots,
            });
        }
        if (result.status !== "connected") {
            throw new Error(result.message);
        }
        return result.session;
    }

    async function connectConversationTurn(input: {
        sourceSession: AIChatSession;
        route: ConversationTurnRoute;
        attachments: AIChatAttachment[];
    }) {
        const runtime = get().runtimes.find(
            (candidate) =>
                candidate.runtime.id === input.route.selection.runtimeId,
        );
        if (!runtime) {
            throw new Error("The selected ACP provider is unavailable.");
        }
        const vaultPath =
            input.sourceSession.vaultPath ??
            useVaultStore.getState().vaultPath;
        const additionalRoots = Array.from(
            new Set([
                ...(input.sourceSession.additionalRoots ?? []),
                ...collectExternalAdditionalRoots(
                    input.attachments,
                    vaultPath ?? null,
                ),
            ]),
        );
        let runtimeSession: AIChatSession;
        let created = false;

        if (input.route.strategy === "continue") {
            runtimeSession = input.sourceSession;
        } else if (
            input.route.targetBinding?.runtimeId.startsWith("custom:") &&
            (input.route.strategy === "load" ||
                input.route.strategy === "resume")
        ) {
            runtimeSession = await connectCustomConversationBinding(
                input.route.targetBinding,
                vaultPath ?? null,
                additionalRoots,
            );
        } else if (
            input.route.strategy === "load" &&
            input.route.targetBinding?.runtimeSessionId
        ) {
            runtimeSession = await aiLoadRuntimeSession(
                input.route.selection.runtimeId,
                input.route.targetBinding.runtimeSessionId,
                vaultPath ?? null,
                additionalRoots,
            );
        } else if (
            input.route.strategy === "resume" &&
            input.route.targetBinding?.runtimeSessionId
        ) {
            runtimeSession = await aiResumeRuntimeSession(
                input.route.selection.runtimeId,
                input.route.targetBinding.runtimeSessionId,
                vaultPath ?? null,
                additionalRoots,
            );
        } else {
            runtimeSession = await aiCreateSession(
                input.route.selection.runtimeId,
                vaultPath ?? null,
                additionalRoots,
            );
            created = true;
        }

        let resolvedSelection = created
            ? resolveDiscoveredConversationSelection(
                  runtime,
                  runtimeSession,
                  input.route.selection,
              )
            : input.route.selection;

        try {
            const configured = await configureConversationTurnSession(
                runtimeSession,
                resolvedSelection,
                inheritedConversationOptions(input.sourceSession, runtime),
            );
            runtimeSession = configured.session;
            resolvedSelection = configured.selection;
        } catch (error) {
            if (created) {
                await aiDeleteRuntimeSession(runtimeSession.sessionId).catch(
                    () => {},
                );
            }
            throw error;
        }

        const targetBinding = createTurnBinding(
            updateConversationBindingsFromLegacySession(
                input.sourceSession,
            ).conversationId,
            runtimeSession,
            input.route.strategy === "create"
                ? null
                : input.route.targetBinding,
            runtime.runtime.capabilities,
        );
        return {
            runtimeSession,
            targetBinding,
            created,
            selection: resolvedSelection,
        };
    }

    async function ensureRuntimeVisibleAfterOnboarding(runtimeId: string) {
        const state = get();
        const activeRuntimeId = state.activeSessionId
            ? state.sessionsById[state.activeSessionId]?.runtimeId
            : null;
        if (activeRuntimeId === runtimeId) {
            return;
        }

        const existingSessionId = findMostRecentSessionIdForRuntime(
            state.sessionsById,
            state.sessionOrder,
            runtimeId,
        );
        if (existingSessionId) {
            state.setActiveSession(existingSessionId);
            return;
        }

        if (
            runtimeSupportsCapability(
                state.runtimes,
                runtimeId,
                "create_session",
            )
        ) {
            await state.newSession(runtimeId);
        }
    }

    async function dispatchMessage(
        sessionId: string,
        queuedItem: QueuedChatMessage,
        source: "immediate" | "queue",
        options?: {
            preserveComposerState?: boolean;
            preflightFailureRecovery?: PreflightFailureRecovery;
            composerSnapshotAlreadyTaken?: boolean;
            preflightOwnership?: ComposerPreflightOwnership;
        },
    ) {
        let activeSessionId = sessionId;
        let currentItem = queuedItem;
        let optimisticMessageInserted = false;
        let optimisticMessageId: string | null = null;
        let shouldRecoverPromptForRetry = false;
        let preparedTurn:
            | {
                  runtimeSession: AIChatSession;
                  targetBinding: AcpConversationBinding;
                  route: ConversationTurnRoute;
                  created: boolean;
              }
            | null = null;
        let plannedRoute: ConversationTurnRoute | null = null;
        let pendingEventRoute:
            | { targetSessionId: string; token: string }
            | null = null;
        let turnAccepted = false;
        let preflightOwnership = options?.preflightOwnership ?? null;
        let session = get().sessionsById[activeSessionId];
        try {
        if (!session || session.isResumingSession) {
            return;
        }

        const requestedRuntimeId = currentItem.runtimeId ?? session.runtimeId;
        // Capture persisted metadata before resume/model mutations replace it.
        const inheritedOptions = inheritedConversationOptions(
            session,
            get().runtimes.find(
                (runtime) => runtime.runtime.id === requestedRuntimeId,
            ),
        );
        const initialProviderChangeRequested =
            requestedRuntimeId !== session.runtimeId;
        if (
            initialProviderChangeRequested &&
            hasConversationHistory(session)
        ) {
            throw new Error(
                "This conversation is already bound to an ACP provider. Start a new chat to use another provider.",
            );
        }
        if (initialProviderChangeRequested) {
            const state = get();
            const conversationId =
                resolveConversationId(state, activeSessionId) ??
                session.historySessionId;
            const conversation = state.conversationsById[conversationId];
            const blocker = conversation
                ? getConversationProviderSelectionBlocker(conversation, {
                      hasQueuedMessages:
                          (state.queuedMessagesBySessionId[activeSessionId]
                              ?.length ?? 0) > 0 ||
                          state.activeQueuedMessageBySessionId[
                              activeSessionId
                          ] != null,
                  })
                : "session_transition_pending";
            const runtime = state.runtimes.find(
                (candidate) =>
                    candidate.runtime.id === requestedRuntimeId,
            );
            const setupStatus =
                state.setupStatusByRuntimeId[requestedRuntimeId];
            if (
                blocker ||
                !runtime ||
                isClaudeTerminalRuntimeId(requestedRuntimeId) ||
                (setupStatus != null && !isRuntimeSetupReady(setupStatus))
            ) {
                return;
            }
        }

            if (!preflightOwnership) {
                const recoveryKind = options?.preflightFailureRecovery?.kind;
                const ownsComposerSnapshot =
                    source === "immediate" &&
                    !options?.preserveComposerState &&
                    (!recoveryKind || recoveryKind === "composer");
                preflightOwnership = acquireComposerPreflightOwnership(
                    activeSessionId,
                    currentItem,
                    ownsComposerSnapshot &&
                        !options?.composerSnapshotAlreadyTaken,
                );
                if (!preflightOwnership) {
                    return;
                }
            }

        clearInterruptedTurnState(activeSessionId);

        if (!initialProviderChangeRequested && !isLiveRuntimeSession(session)) {
                const resumedSessionId =
                    await get().resumeSession(activeSessionId);
            if (!resumedSessionId) {
                if (source === "queue") {
                    patchQueuedMessage(activeSessionId, currentItem.id, {
                        status: "failed",
                    });
                }
                return;
            }

                const previousSessionId = activeSessionId;
            activeSessionId = resumedSessionId;
                if (
                    preflightOwnership &&
                    !transferComposerPreflightOwnership(
                        previousSessionId,
                        activeSessionId,
                        preflightOwnership.token,
                    )
                ) {
                    return;
                }
            session = get().sessionsById[activeSessionId];
            if (!session) {
                return;
            }
        }

        if (cannotPromptSession(session)) {
            if (source === "queue") {
                patchQueuedMessage(activeSessionId, currentItem.id, {
                    status: "failed",
                });
            }
            return;
        }

        if (source === "queue") {
            const activatedQueuedMessage = activateQueuedMessage(
                activeSessionId,
                currentItem.id,
            );
            if (!activatedQueuedMessage) {
                return;
            }

            currentItem = activatedQueuedMessage.item;
        }

        if (!session || isSessionBusy(session)) {
            if (source === "queue") {
                restoreActiveQueuedMessage(activeSessionId, (item) => ({
                    ...item,
                    status: "queued",
                }));
            }
            return;
        }

        try {
            if (!initialProviderChangeRequested && source === "immediate") {
                const replacementSessionId =
                    await replaceEmptySessionForAdditionalRoots(
                        activeSessionId,
                        currentItem,
                    );
                if (replacementSessionId !== activeSessionId) {
                        const previousSessionId = activeSessionId;
                    activeSessionId = replacementSessionId;
                        if (
                            preflightOwnership &&
                            !transferComposerPreflightOwnership(
                                previousSessionId,
                                activeSessionId,
                                preflightOwnership.token,
                            )
                        ) {
                            return;
                        }
                    session = get().sessionsById[activeSessionId];
                    if (!session || isSessionBusy(session)) {
                        return;
                    }
                }
            }

            if (!initialProviderChangeRequested) {
                const synced = await syncQueuedMessageConfig(
                    activeSessionId,
                    currentItem,
                    inheritedOptions,
                );
                if (!synced) return;
                session = synced.session;
                currentItem = synced.queuedItem;
            }

            const transcriptIsPersistedButUnloaded =
                (session.persistedMessageCount ?? 0) > 0 &&
                getSessionTranscriptMessages(session).length === 0;
            if (
                transcriptIsPersistedButUnloaded ||
                (initialProviderChangeRequested &&
                    !hasFullPersistedTranscriptLoaded(session))
            ) {
                const loaded = await loadPersistedTranscript(
                    activeSessionId,
                    "full",
                );
                if (!loaded) {
                    throw new Error(
                        "Failed to load the canonical transcript before routing the conversation turn.",
                    );
                }
                session = get().sessionsById[activeSessionId] ?? session;
            }

            const bindings =
                updateConversationBindingsFromLegacySession(session);
            const selection: ConversationSelection = {
                runtimeId: requestedRuntimeId,
                modelId: currentItem.modelId ?? session.modelId,
                modeId: currentItem.modeId ?? session.modeId,
                options: { ...currentItem.optionsSnapshot },
            };
            let route = planConversationTurnRoute({
                session,
                bindings,
                selection,
                runtimeCapabilities:
                    get().runtimes.find(
                        (runtime) =>
                            runtime.runtime.id === requestedRuntimeId,
                    )?.runtime.capabilities ?? [],
                hasTranscript:
                    getSessionTranscriptMessages(session).length > 0,
            });
            if (session.resumeContextPending && !route.initialProviderChanged) {
                route = { ...route, startReason: "transcript_handoff" };
            }
            plannedRoute = route;
            const connected = await connectConversationTurn({
                sourceSession: session,
                route,
                attachments: currentItem.attachments,
            });
            if (
                !conversationSelectionsEqual(
                    route.selection,
                    connected.selection,
                )
            ) {
                route = {
                    ...route,
                    selection: connected.selection,
                };
                get().setConversationTurnSelection(
                    bindings.conversationId,
                    connected.selection,
                );
            }
            preparedTurn = { ...connected, route };
            await aiStartConversationTurn({
                conversationId: bindings.conversationId,
                bindingId: connected.targetBinding.bindingId,
                runtimeId: connected.runtimeSession.runtimeId,
                sessionId: connected.runtimeSession.sessionId,
                selection: route.selection,
            });
            logCanonicalConversationDiagnostic(
                "canonical conversation turn connected",
                {
                    strategy: route.strategy,
                    start_reason: route.startReason,
                    source_runtime_id: session.runtimeId,
                    target_runtime_id: connected.runtimeSession.runtimeId,
                    initial_provider_changed: route.initialProviderChanged,
                    reused_binding: route.targetBinding != null,
                    created_session: connected.created,
                },
            );
            const preparedPrompt = buildPromptWithContextHandoff(
                session,
                currentItem.prompt,
                connected.targetBinding,
                route.startReason,
                session.resumeContextPending === true ||
                    route.startReason === "transcript_handoff",
            );
            currentItem = {
                ...currentItem,
                prompt: preparedPrompt.prompt,
                contextHandoff: preparedPrompt.contextHandoff,
            };

                const promotedDrafts =
                    await promoteQueuedMessageDrafts(currentItem);
                currentItem = promotedDrafts.item;
                if (source === "queue") {
                    updateActiveQueuedMessage(activeSessionId, (active) => ({
                        ...active,
                        item: currentItem,
                    }));
                }

            const userMessageId =
                currentItem.optimisticMessageId ?? crypto.randomUUID();
            optimisticMessageId = userMessageId;
            const turnProvenance = createConversationTurnProvenance(
                connected.targetBinding,
                route,
                currentItem.contextHandoff,
            );
            if (
                source === "queue" &&
                currentItem.optimisticMessageId !== userMessageId
            ) {
                updateActiveQueuedMessage(
                    activeSessionId,
                    (deferredMessage) => ({
                        ...deferredMessage,
                        item: {
                            ...deferredMessage.item,
                            optimisticMessageId: userMessageId,
                        },
                    }),
                );
                currentItem = {
                    ...currentItem,
                    optimisticMessageId: userMessageId,
                };
            }

                let didInsertOptimisticMessage = false;
            set((state) => {
                const targetSession = state.sessionsById[activeSessionId];
                if (!targetSession) return state;
                    didInsertOptimisticMessage = true;
                const nextSession = startNewWorkCycle({
                    ...targetSession,
                    activeTurnProvenance: turnProvenance,
                });
                const userMessage: AIChatMessage = {
                    ...createTextMessage("user", currentItem.content),
                    id: userMessageId,
                    workCycleId: nextSession.activeWorkCycleId,
                        attachments: cloneMessageAttachments(
                            currentItem.attachments,
                        ),
                };

                return {
                    sessionsById: {
                        ...state.sessionsById,
                        [activeSessionId]: upsertSessionMessage(
                            {
                                ...nextSession,
                                status: "streaming",
                                attachments:
                                    source === "immediate" &&
                                        !options?.preserveComposerState &&
                                        !preflightOwnership
                                        ? []
                                        : nextSession.attachments,
                            },
                            userMessage,
                            {
                                preserveTimestamp: true,
                                preserveWorkCycleId: true,
                            },
                        ),
                    },
                    sessionOrder: ensureSessionInOrder(
                        state.sessionOrder,
                        activeSessionId,
                    ),
                        ...(source === "immediate"
                        ? {
                              composerPartsBySessionId: {
                                  ...state.composerPartsBySessionId,
                                      [activeSessionId]:
                                          options?.preserveComposerState ||
                                          preflightOwnership
                                              ? applyDraftPromotionsToComposerParts(
                                                    state
                                                        .composerPartsBySessionId[
                                                        activeSessionId
                                                    ] ??
                                                        createEmptyComposerParts(),
                                                    promotedDrafts.promotions,
                                                )
                                              : createEmptyComposerParts(),
                              },
                          }
                        : {}),
                };
            });
                optimisticMessageInserted = didInsertOptimisticMessage;
                if (!optimisticMessageInserted) {
                    return;
                }
                announceChatSubmission(activeSessionId, userMessageId);

                if (preflightOwnership && !route.initialProviderChanged) {
                    const releasedOwnership =
                        releaseComposerPreflightOwnership(
                            activeSessionId,
                            preflightOwnership.token,
                        );
                    if (releasedOwnership) {
                        preflightOwnership = null;
                    }
                }

                cleanupPromotedDrafts(promotedDrafts.promotions);

            const afterSend = get().sessionsById[activeSessionId];
            if (afterSend && !route.initialProviderChanged) {
                void persistSession(afterSend);
            }

            const eventRouteToken = registerPendingConversationTurnEventRoute(
                activeSessionId,
                connected.runtimeSession.sessionId,
            );
            if (eventRouteToken) {
                pendingEventRoute = {
                    targetSessionId: connected.runtimeSession.sessionId,
                    token: eventRouteToken,
                };
            }

            const nextSession = await aiSendMessage(
                connected.runtimeSession.sessionId,
                currentItem.prompt,
                currentItem.attachments,
            );
            turnAccepted = true;
            // Runtime deltas can arrive before the send IPC resolves. Materialize
            // them on the source projection before its local session id migrates.
            flushDeltasSync();
            const sourceAfterSend =
                get().sessionsById[activeSessionId] ?? session;
            const acceptedBinding = createTurnBinding(
                bindings.conversationId,
                nextSession,
                connected.targetBinding,
                get().runtimes.find(
                    (runtime) =>
                        runtime.runtime.id === nextSession.runtimeId,
                )?.runtime.capabilities ?? [],
            );
            const committedSession = commitAcceptedConversationTurn({
                sourceSession: sourceAfterSend,
                acceptedRuntimeSession: nextSession,
                route,
                targetBinding: acceptedBinding,
                contextHandoff: currentItem.contextHandoff,
                userMessageId,
            });
            const replacedRuntimeSessionId =
                route.initialProviderChanged &&
                isLiveRuntimeSession(session) &&
                committedSession.sessionId !== activeSessionId
                    ? activeSessionId
                    : null;
            if (preflightOwnership) {
                const releasedOwnership = releaseComposerPreflightOwnership(
                    activeSessionId,
                    preflightOwnership.token,
                );
                if (releasedOwnership) {
                    preflightOwnership = null;
                }
            }
            if (committedSession.sessionId === activeSessionId) {
                set((state) => ({
                    sessionsById: {
                        ...state.sessionsById,
                        [activeSessionId]: committedSession,
                    },
                }));
            } else {
                migrateSessionLocalState(activeSessionId, committedSession);
                activeSessionId = committedSession.sessionId;
            }
            if (pendingEventRoute) {
                clearPendingConversationTurnEventRoute(
                    pendingEventRoute.targetSessionId,
                    pendingEventRoute.token,
                );
                pendingEventRoute = null;
            }
            if (replacedRuntimeSessionId) {
                await aiDeleteRuntimeSession(replacedRuntimeSessionId).catch(
                    () => {},
                );
            }
            logCanonicalConversationDiagnostic(
                "canonical conversation turn accepted",
                {
                    strategy: route.strategy,
                    start_reason: route.startReason,
                    source_runtime_id: session.runtimeId,
                    target_runtime_id: committedSession.runtimeId,
                    initial_provider_changed: route.initialProviderChanged,
                    reused_binding: route.targetBinding != null,
                    created_session: connected.created,
                    handoff_truncated:
                        currentItem.contextHandoff?.truncated ?? false,
                    handoff_omitted_turn_count:
                        currentItem.contextHandoff?.omittedTurnCount ?? 0,
                },
            );
            persistCurrentSession(activeSessionId);
        } catch (error) {
            if (pendingEventRoute) {
                clearPendingConversationTurnEventRoute(
                    pendingEventRoute.targetSessionId,
                    pendingEventRoute.token,
                );
                pendingEventRoute = null;
            }
            if (preparedTurn?.created && !turnAccepted) {
                await aiDeleteRuntimeSession(
                    preparedTurn.runtimeSession.sessionId,
                ).catch(() => {});
            }
            const cancelled =
                error instanceof Error &&
                error.name === "ConversationTurnCancelledError";
            const message = getAiErrorMessage(
                error,
                "Failed to send the message.",
                currentItem.runtimeId ?? session.runtimeId,
            );
            if (plannedRoute) {
                logCanonicalConversationDiagnostic(
                    "canonical conversation turn failed",
                    {
                        strategy: plannedRoute.strategy,
                        start_reason: plannedRoute.startReason,
                        source_runtime_id: session.runtimeId,
                        target_runtime_id:
                            plannedRoute.selection.runtimeId,
                        initial_provider_changed:
                            plannedRoute.initialProviderChanged,
                        reused_binding:
                            plannedRoute.targetBinding != null,
                        created_session: preparedTurn?.created ?? false,
                        error_code: getCanonicalConversationErrorCode(
                            message,
                            plannedRoute.selection.runtimeId,
                        ),
                    },
                );
            }
            shouldRecoverPromptForRetry =
                source === "immediate" &&
                (initialProviderChangeRequested ||
                    isRuntimeSessionDisconnectedErrorMessage(message));
            const failedOptimisticMessageId = shouldRecoverPromptForRetry
                ? optimisticMessageId
                : null;
            if (failedOptimisticMessageId || preparedTurn) {
                set((state) => {
                    const targetSession = state.sessionsById[activeSessionId];
                    if (!targetSession) return state;
                    const recoveredSession = failedOptimisticMessageId
                        ? removeConversationTurnMessages(
                              targetSession,
                              failedOptimisticMessageId,
                          )
                        : targetSession;
                    const shouldClearProvenance =
                        preparedTurn != null &&
                        recoveredSession.activeTurnProvenance?.bindingId ===
                            preparedTurn.targetBinding.bindingId;
                    return {
                        sessionsById: {
                            ...state.sessionsById,
                            [activeSessionId]: shouldClearProvenance
                                ? {
                                      ...recoveredSession,
                                      activeTurnProvenance: null,
                                  }
                                : recoveredSession,
                        },
                    };
                });
            }
            if (source === "queue") {
                restoreActiveQueuedMessage(activeSessionId, (item) => ({
                    ...item,
                    status: "failed",
                }));
            }
            if (!cancelled) {
                get().applySessionError({
                    session_id: activeSessionId,
                    message,
                });
            }
            if (shouldRecoverPromptForRetry) {
                persistCurrentSession(activeSessionId);
            }
            const failedRuntimeId = currentItem.runtimeId ?? session.runtimeId;
            if (
                !cancelled &&
                isAuthenticationErrorMessage(message, failedRuntimeId)
            ) {
                await get().refreshSetupStatus(failedRuntimeId);
            }
        }
        } finally {
            const releasedPreflightOwnership = preflightOwnership
                ? releaseComposerPreflightOwnership(
                      activeSessionId,
                      preflightOwnership.token,
                  )
                : null;
            const preflightFailureRecovery =
                (!optimisticMessageInserted || shouldRecoverPromptForRetry)
                ? (options?.preflightFailureRecovery ??
                  (releasedPreflightOwnership
                      ? ({ kind: "composer" } as const)
                      : shouldRecoverPromptForRetry
                        ? ({ kind: "composer" } as const)
                        : undefined))
                : undefined;
            if (source === "immediate" && preflightFailureRecovery) {
                set((state) => {
                    const targetSession = state.sessionsById[activeSessionId];
                    if (!targetSession) {
                        return state;
                    }
                    if (preflightFailureRecovery.kind === "queued_item") {
                        const queue =
                            state.queuedMessagesBySessionId[activeSessionId] ??
                            [];
                        return {
                            queuedMessagesBySessionId:
                                cleanupQueuedMessagesBySessionId(
                                    state.queuedMessagesBySessionId,
                                    activeSessionId,
                                    restoreQueuedMessagePosition(
                                        queue,
                                        preflightFailureRecovery.deferredMessage,
                                        {
                                            ...preflightFailureRecovery
                                                .deferredMessage.item,
                                            status: "failed",
                                        },
                                    ),
                                ),
                        };
                    }
                    const restoredItem =
                        preflightFailureRecovery.kind === "queued_edit"
                            ? preflightFailureRecovery.editedItem
                            : (releasedPreflightOwnership?.item ?? currentItem);
                    const currentComposerParts =
                        state.composerPartsBySessionId[activeSessionId] ??
                        createEmptyComposerParts();
                    return {
                        sessionsById: {
                            ...state.sessionsById,
                            [activeSessionId]: {
                                ...targetSession,
                                attachments: mergeRecoveredAttachments(
                                    getQueuedMessageContextAttachments(
                                        restoredItem,
                                    ),
                                    targetSession.attachments,
                                ),
                            },
                        },
                        composerPartsBySessionId: {
                            ...state.composerPartsBySessionId,
                            [activeSessionId]: mergeRecoveredComposerParts(
                                restoredItem.composerParts,
                                currentComposerParts,
                            ),
                        },
                        ...(preflightFailureRecovery.kind === "queued_edit"
                            ? {
                                  queuedMessageEditBySessionId: {
                                      ...state.queuedMessageEditBySessionId,
                                      [activeSessionId]: {
                                          ...preflightFailureRecovery.editState,
                                          item: restoredItem,
                                      },
                                  },
                              }
                            : {}),
                    };
                });
            }
            if (releasedPreflightOwnership) {
                releaseDraftAttachmentsOwnedBy(releasedPreflightOwnership.item);
            }
        }
    }

    async function flushPendingInterruptedSend(
        sessionId: string,
        options?: {
            waitForStop?: boolean;
        },
    ) {
        if (options?.waitForStop !== false) {
            await waitForPendingStop(sessionId);
        }
        const interruption =
            get().interruptedTurnStateBySessionId[sessionId] ?? null;
        const pending = interruption?.pendingManualSend;
        if (!pending) {
            return;
        }

        const session = get().sessionsById[sessionId];
        if (!session || session.isResumingSession || isSessionBusy(session)) {
            return;
        }

        if (get().pausedQueueBySessionId[sessionId]) {
            releasePausedQueueForManualSend(sessionId);
            const nextQueuedMessageId = (get().queuedMessagesBySessionId[
                sessionId
            ] ?? [])[0]?.id;
            if (
                nextQueuedMessageId &&
                !get().activeQueuedMessageBySessionId[sessionId]
            ) {
                activateQueuedMessage(sessionId, nextQueuedMessageId);
            }
        }

        await dispatchMessage(sessionId, pending.item, "immediate", {
            preserveComposerState: pending.preserveComposerState,
            composerSnapshotAlreadyTaken:
                pending.composerSnapshotAlreadyTaken,
            preflightFailureRecovery:
                pending.preflightFailureRecovery ??
                (!pending.preserveComposerState
                    ? { kind: "composer" }
                    : undefined),
        });
    }

    return {
        conversationsById: {},
        bindingsById: {},
        conversationOrder: [],
        activeConversationId: null,
        conversationIdBySessionRef: {},
        sessionIdByConversationId: {},
        runtimeConnectionByRuntimeId: {},
        setupStatusByRuntimeId: {},
        runtimes: [],
        preparedTurnCatalogByConversationId: {},
        sessionsById: {},
        sessionOrder: [],
        pendingAvailableCommandsBySessionId: {},
        activeSessionId: null,
        lastFocusedSessionId: null,
        defaultRuntimeId: null,
        selectedRuntimeId: null,
        isInitializing: false,
        sessionInventoryLoaded: false,
        historyStorageVaultPath: null,
        historyStorageStatus: null,
        historyStorageError: null,
        historyLoadError: null,
        historyLoadIssues: [],
        isHistoryInventoryLoading: false,
        notePickerOpen: false,
        autoContextEnabled: false,
        requireCmdEnterToSend: DEFAULT_AI_PREFERENCES.requireCmdEnterToSend,
        contextUsageBarEnabled: DEFAULT_AI_PREFERENCES.contextUsageBarEnabled,
        composerFontSize: DEFAULT_AI_PREFERENCES.composerFontSize,
        chatFontSize: DEFAULT_AI_PREFERENCES.chatFontSize,
        composerFontFamily: DEFAULT_AI_PREFERENCES.composerFontFamily,
        chatFontFamily: DEFAULT_AI_PREFERENCES.chatFontFamily,
        editDiffZoom: DEFAULT_AI_PREFERENCES.editDiffZoom,
        historyRetentionDays: DEFAULT_AI_PREFERENCES.historyRetentionDays,
        screenshotRetentionSeconds:
            DEFAULT_AI_PREFERENCES.screenshotRetentionSeconds,
        toolActivityDisplayMode: DEFAULT_AI_PREFERENCES.toolActivityDisplayMode,
        composerPartsBySessionId: {},
        composerPartsByConversationId: {},
        queuedMessagesBySessionId: {},
        queuedMessagesByConversationId: {},
        queuedMessageEditBySessionId: {},
        queuedMessageEditByConversationId: {},
        activeQueuedMessageBySessionId: {},
        activeQueuedMessageByConversationId: {},
        pausedQueueBySessionId: {},
        pausedQueueByConversationId: {},
        interruptedTurnStateBySessionId: {},
        interruptedTurnStateByConversationId: {},
        tokenUsageBySessionId: {},
        tokenUsageByConversationId: {},

        syncAutoContextForVault: (vaultPath) => {
            const next = loadAutoContextPreference(vaultPath);
            set((state) =>
                state.autoContextEnabled === next
                    ? state
                    : { autoContextEnabled: next },
            );
        },

        refreshAiHistoryStorageStatus: async (vaultPath) => {
            activateAiHistoryStorageContext(vaultPath);
            try {
                let request = historyStorageRequests.get(vaultPath);
                if (!request) {
                    request = getAiHistoryStorageStatus(vaultPath).finally(() => {
                        if (historyStorageRequests.get(vaultPath) === request) {
                            historyStorageRequests.delete(vaultPath);
                        }
                    });
                    historyStorageRequests.set(vaultPath, request);
                }
                const snapshot = await request;
                applyAiHistoryStorageSnapshot(snapshot, vaultPath);
                if (get().historyStorageVaultPath === vaultPath) set({ historyStorageError: null });
            } catch (error) {
                if (get().historyStorageVaultPath !== vaultPath) return;
                set({ historyStorageError: getAiErrorMessage(error, "Chat storage could not be checked.") });
                logWarn(
                    "chat-store",
                    "Failed to refresh AI history storage status",
                    error,
                );
            }
        },

        retryAiHistoryLoad: async (vaultPath) => {
            await get().refreshAiHistoryStorageStatus(vaultPath);
            if (get().historyStorageVaultPath !== vaultPath || get().historyStorageError ||
                get().historyStorageStatus?.status !== "ready") return;
            try {
                await refreshPersistedHistoryInventory(vaultPath);
            } catch (error) {
                logWarn("chat-store", "Saved chats remain unavailable", error);
            }
        },

        changeAiHistoryStorage: async (
            vaultPath,
            targetScope,
            sourceVaultKey,
        ) => {
            // The store never flips a local preference optimistically. The
            // backend snapshot is the sole confirmation that the canonical
            // scope changed, and inventory reload waits for completed movement.
            activateAiHistoryStorageContext(vaultPath);
            try {
                const result = await reconcileAiHistoryStorage(
                    vaultPath,
                    targetScope,
                    sourceVaultKey,
                );
                applyAiHistoryStorageSnapshot(result.status, vaultPath);
                if (!result.completed) return false;
                if (useVaultStore.getState().vaultPath === vaultPath) {
                    await refreshPersistedHistoryInventory(vaultPath);
                }
                return true;
            } catch (error) {
                await get().refreshAiHistoryStorageStatus(vaultPath);
                logWarn(
                    "chat-store",
                    "Failed to change AI history storage",
                    error,
                );
                return false;
            }
        },

        adoptAiHistoryStorageIdentity: async (
            vaultPath,
            expectedPreviousFilesystemIdentity,
            expectedCurrentFilesystemIdentity,
        ) => {
            activateAiHistoryStorageContext(vaultPath);
            try {
                const snapshot = await adoptAiHistoryStorageIdentityApi(
                    vaultPath,
                    expectedPreviousFilesystemIdentity,
                    expectedCurrentFilesystemIdentity,
                );
                applyAiHistoryStorageSnapshot(snapshot, vaultPath);
                if (
                    snapshot.status === "ready" &&
                    useVaultStore.getState().vaultPath === vaultPath
                ) {
                    await refreshPersistedHistoryInventory(vaultPath);
                }
                return true;
            } catch (error) {
                await get().refreshAiHistoryStorageStatus(vaultPath);
                logWarn(
                    "chat-store",
                    "Failed to restore AI history storage identity",
                    error,
                );
                return false;
            }
        },

        setSelectedRuntime: (runtimeId) => {
            set({ selectedRuntimeId: runtimeId });
        },

        setDefaultRuntime: (runtimeId) => {
            const nextRuntimeId = isClaudeTerminalRuntimeId(runtimeId)
                ? null
                : runtimeId;
            _defaultRuntimePreferenceVersion += 1;
            set((state) => ({
                defaultRuntimeId: nextRuntimeId,
                selectedRuntimeId: nextRuntimeId ?? state.selectedRuntimeId,
            }));
            saveAiPreferences({
                defaultRuntimeId: nextRuntimeId ?? undefined,
            });
        },

        getDefaultNewChatRuntimeId: () => {
            const state = get();
            return (
                getSelectableDefaultRuntimeId(
                    state.defaultRuntimeId,
                    state.runtimes,
                    state.setupStatusByRuntimeId,
                ) ??
                getSelectableDefaultRuntimeId(
                    state.selectedRuntimeId,
                    state.runtimes,
                    state.setupStatusByRuntimeId,
                ) ??
                getImplicitDefaultAcpRuntimeId(
                    state.runtimes,
                    state.setupStatusByRuntimeId,
                )
            );
        },

        refreshRuntimeCatalog: async () => {
            const backendRuntimes = await aiListRuntimes();
            const setupResults = await Promise.allSettled(
                backendRuntimes.map((runtime) =>
                    aiGetSetupStatus(runtime.runtime.id),
                ),
            );
            const current = get();
            const setupStatusByRuntimeId = buildSetupStatusMap(
                setupResults.flatMap((result) =>
                    result.status === "fulfilled" ? [result.value] : [],
                ),
            );
            const runtimeConnectionByRuntimeId = buildRuntimeConnectionMap(
                backendRuntimes,
                current.runtimeConnectionByRuntimeId,
            );

            for (const result of setupResults) {
                if (result.status !== "fulfilled") continue;
                runtimeConnectionByRuntimeId[result.value.runtimeId] =
                    getRuntimeConnectionForSetup(result.value);
            }

            const terminalRuntime = current.runtimes.find(
                (runtime) =>
                    runtime.runtime.id === CLAUDE_TERMINAL_RUNTIME_ID,
            );
            const terminalSetupStatus =
                current.setupStatusByRuntimeId[CLAUDE_TERMINAL_RUNTIME_ID];
            const runtimes = terminalRuntime
                ? [...backendRuntimes, terminalRuntime]
                : backendRuntimes;
            if (terminalSetupStatus) {
                setupStatusByRuntimeId[CLAUDE_TERMINAL_RUNTIME_ID] =
                    terminalSetupStatus;
                runtimeConnectionByRuntimeId[CLAUDE_TERMINAL_RUNTIME_ID] =
                    current.runtimeConnectionByRuntimeId[
                        CLAUDE_TERMINAL_RUNTIME_ID
                    ] ?? getRuntimeConnectionForSetup(terminalSetupStatus);
            }

            const currentDefaultStillSelectable =
                getSelectableDefaultRuntimeId(
                    current.defaultRuntimeId,
                    runtimes,
                    setupStatusByRuntimeId,
                );
            const defaultRuntimeId =
                currentDefaultStillSelectable ??
                (current.defaultRuntimeId?.startsWith("custom:")
                    ? getImplicitDefaultAcpRuntimeId(
                          runtimes,
                          setupStatusByRuntimeId,
                      )
                    : null);
            const selectedRuntimeId =
                getSelectableDefaultRuntimeId(
                    current.selectedRuntimeId,
                    runtimes,
                    setupStatusByRuntimeId,
                ) ??
                defaultRuntimeId ??
                getImplicitDefaultAcpRuntimeId(
                    runtimes,
                    setupStatusByRuntimeId,
                );

            set({
                runtimes,
                setupStatusByRuntimeId,
                runtimeConnectionByRuntimeId,
                defaultRuntimeId,
                selectedRuntimeId,
            });

            if (defaultRuntimeId !== current.defaultRuntimeId) {
                _defaultRuntimePreferenceVersion += 1;
                saveAiPreferences({
                    defaultRuntimeId: defaultRuntimeId ?? undefined,
                });
            }
        },

        initialize: async (options) => {
            if (get().isInitializing) {
                return { sessionInventoryLoaded: false };
            }

            const sessionOrderAtStart = get().sessionOrder;
            const shouldCreateDefaultSession =
                options?.createDefaultSession ?? true;
            const defaultRuntimePreferenceVersionAtStart =
                _defaultRuntimePreferenceVersion;

            set({ isInitializing: true, sessionInventoryLoaded: false });

            try {
                const vaultPath = useVaultStore.getState().vaultPath;
                if (vaultPath) {
                    await get().refreshAiHistoryStorageStatus(vaultPath);
                } else if (!get().historyStorageVaultPath) {
                    set({ historyStorageStatus: null });
                }
                let histories: PersistedSessionHistory[] = [];
                let persistedBySessionId = new Map<
                    string,
                    PersistedSessionHistory
                >();
                if (vaultPath && canAccessAiHistoryStorageForVault(vaultPath)) {
                    try {
                        const retentionDays = get().historyRetentionDays;
                        if (retentionDays > 0) {
                            await aiPruneSessionHistories(
                                vaultPath,
                                retentionDays,
                            );
                        }
                        histories = await loadAiHistoryInventory(vaultPath);
                        persistedBySessionId = new Map(
                            histories.map((h) => [h.session_id, h]),
                        );
                        setPersistedHistoryCache(vaultPath, histories);
                    } catch (error) {
                        // Keep known chats visible while disk access is unavailable.
                        set({ historyLoadError: getAiErrorMessage(error, "Saved chats could not be loaded.") });
                        histories = _persistedHistoryCacheVaultPath === vaultPath
                            ? [..._persistedHistoryCacheBySessionId.values()].map((history) => ({ ...history, messages: [] }))
                            : [];
                    }
                } else if (!vaultPath) {
                    setPersistedHistoryCache(null, []);
                }

                // Publish disk inventory before provider probes can occupy the
                // serial native backend. Reading saved chats needs no agent.
                if (vaultPath && canAccessAiHistoryStorageForVault(vaultPath)) {
                    applyPersistedHistoryInventory(vaultPath, histories);
                }
                if (useVaultStore.getState().vaultPath !== vaultPath) {
                    return { sessionInventoryLoaded: false };
                }
                const backendRuntimes = hydrateRuntimesFromCache(
                    await aiListRuntimes(),
                );
                const runtimeIds = backendRuntimes.map(
                    (descriptor) => descriptor.runtime.id,
                );
                const setupResults = await Promise.allSettled(
                    runtimeIds.map((runtimeId) => aiGetSetupStatus(runtimeId)),
                );
                const runtimeConnectionByRuntimeId = buildRuntimeConnectionMap(
                    backendRuntimes,
                    get().runtimeConnectionByRuntimeId,
                );
                const setupStatuses: AIRuntimeSetupStatus[] = [];
                setupResults.forEach((result, index) => {
                    const runtimeId = runtimeIds[index];
                    if (result.status === "fulfilled") {
                        setupStatuses.push(result.value);
                        runtimeConnectionByRuntimeId[runtimeId] =
                            getRuntimeConnectionForSetup(result.value);
                        return;
                    }

                    runtimeConnectionByRuntimeId[runtimeId] = {
                        status: "error",
                        message: getAiErrorMessage(
                            result.reason,
                            "Failed to check the AI setup.",
                        ),
                    };
                });
                const claudeFound = await checkClaudeCodeInstalled();
                if (useVaultStore.getState().vaultPath !== vaultPath) {
                    return { sessionInventoryLoaded: false };
                }
                const runtimes = [
                    ...backendRuntimes,
                    CLAUDE_TERMINAL_DESCRIPTOR,
                ];
                const setupStatusByRuntimeId = {
                    ...buildSetupStatusMap(setupStatuses),
                    [CLAUDE_TERMINAL_RUNTIME_ID]:
                        buildClaudeTerminalSetupStatus(claudeFound),
                };
                // Persisted explicit selection wins only while that runtime is
                // still available and ready. Otherwise stay on ACP runtimes;
                // Claude Code remains available but is not promoted to the
                // default just because the binary exists in PATH.
                const persistedDefaultRuntimeId =
                    loadAiPreferences().defaultRuntimeId;
                const persistedRuntimeId = getSelectableDefaultRuntimeId(
                    persistedDefaultRuntimeId,
                    runtimes,
                    setupStatusByRuntimeId,
                );
                if (isClaudeTerminalRuntimeId(persistedDefaultRuntimeId)) {
                    saveAiPreferences({ defaultRuntimeId: undefined });
                }

                // Prefer in-memory changes made while this initialize() was in
                // flight. "Automatic" is stored as null, so we need the version
                // guard to distinguish an explicit clear from an uninitialized
                // store value.
                const defaultChangedDuringInitialize =
                    _defaultRuntimePreferenceVersion !==
                    defaultRuntimePreferenceVersionAtStart;
                const currentStoreDefault = get().defaultRuntimeId;
                let resolvedDefault: string | null;
                if (defaultChangedDuringInitialize) {
                    resolvedDefault = getSelectableDefaultRuntimeId(
                        currentStoreDefault,
                        runtimes,
                        setupStatusByRuntimeId,
                    );
                } else if (currentStoreDefault !== null) {
                    resolvedDefault =
                        getSelectableDefaultRuntimeId(
                            currentStoreDefault,
                            runtimes,
                            setupStatusByRuntimeId,
                        ) ?? persistedRuntimeId;
                } else {
                    resolvedDefault = persistedRuntimeId;
                }

                const initialSelectedRuntimeId =
                    resolvedDefault ??
                    getImplicitDefaultAcpRuntimeId(
                        runtimes,
                        setupStatusByRuntimeId,
                    );

                set({
                    runtimes,
                    defaultRuntimeId: resolvedDefault,
                    selectedRuntimeId: initialSelectedRuntimeId,
                    setupStatusByRuntimeId,
                    runtimeConnectionByRuntimeId,
                });

                // Initialization can overlap a probe during HMR. Filter it at
                // inventory ingestion as well as at event ingestion below.
                const sessions = (await aiListSessions(vaultPath)).filter(
                    (session) =>
                        !_turnCatalogProbeSessionIds.has(session.sessionId),
                );
                const hydratedRuntimes = hydrateRuntimesFromSessions(
                    runtimes,
                    sessions,
                );

                if (sessions.length || histories.length) {
                    set((state) => {
                        const existingSessionByHistoryId = new Map(
                            Object.values(state.sessionsById).flatMap(
                                (session) =>
                                    session.historySessionId
                                        ? [
                                              [
                                                  session.historySessionId,
                                                  session,
                                              ] as const,
                                          ]
                                        : [],
                            ),
                        );
                        const nextSessionsById = sessions.reduce<
                            Record<string, AIChatSession>
                        >((accumulator, session) => {
                            const scopedSession = stampSessionVaultPath(
                                session,
                                vaultPath,
                            );
                            const existing =
                                state.sessionsById[scopedSession.sessionId] ??
                                existingSessionByHistoryId.get(
                                    scopedSession.historySessionId,
                                );
                            let merged = mergeSession(existing, scopedSession);
                            const persisted = persistedBySessionId.get(
                                merged.historySessionId,
                            );

                            if (persisted) {
                                merged = applyPersistedHistoryMetadata(
                                    merged,
                                    persisted,
                                );
                            }

                            if (
                                getSessionTranscriptLength(merged) === 0 &&
                                persisted &&
                                persisted.messages.length > 0
                            ) {
                                merged = replaceSessionTranscript(
                                    {
                                        ...merged,
                                        loadedPersistedMessageStart: Math.max(
                                            0,
                                            getPersistedHistoryMessageCount(
                                                persisted,
                                            ) - persisted.messages.length,
                                        ),
                                    },
                                    restoreMessagesFromHistory(persisted),
                                );
                            }

                            accumulator[scopedSession.sessionId] = merged;
                            return accumulator;
                        }, {});

                        if (state.historyLoadError || state.historyStorageError || state.historyLoadIssues.length > 0 ||
                            (vaultPath && !canAccessAiHistoryStorageForVault(vaultPath))) {
                            for (const [id, session] of Object.entries(state.sessionsById)) {
                                if (getSessionVaultPath(session) === vaultPath && !nextSessionsById[id]) {
                                    nextSessionsById[id] = session;
                                }
                            }
                        }
                        // The backend does not know a chat until its session is
                        // created, so a refresh must not drop one in progress.
                        for (const [id, session] of Object.entries(state.sessionsById)) {
                            if (session.isPendingSessionCreation && !nextSessionsById[id]) {
                                nextSessionsById[id] = session;
                            }
                        }
                        const liveHistoryIds = new Set(
                            Object.values(nextSessionsById).map(
                                (session) => session.historySessionId,
                            ),
                        );

                        for (const history of histories) {
                            if (liveHistoryIds.has(history.session_id))
                                continue;
                            const restored = createPersistedSession(
                                history,
                                hydratedRuntimes,
                                vaultPath,
                            );
                            if (!restored) continue;
                            const existing =
                                state.sessionsById[restored.sessionId] ??
                                existingSessionByHistoryId.get(
                                    restored.historySessionId,
                                );
                            nextSessionsById[restored.sessionId] = mergeSession(
                                existing,
                                restored,
                            );
                        }

                        const nextSessionOrder =
                            reconcileSessionOrder(
                                state.sessionOrder.filter((id) =>
                                    sessionOrderAtStart.includes(id) ||
                                    !id.startsWith("persisted:"),
                                ), nextSessionsById,
                            );
                        const nextActiveSessionId =
                            state.activeSessionId &&
                            nextSessionsById[state.activeSessionId]
                                ? state.activeSessionId
                                : (nextSessionOrder[0] ?? null);
                        const nextSelectedRuntimeId =
                            (nextActiveSessionId
                                ? nextSessionsById[nextActiveSessionId]
                                      ?.runtimeId
                                : null) ??
                            state.selectedRuntimeId ??
                            getDefaultRuntimeId(
                                hydratedRuntimes,
                                state.setupStatusByRuntimeId,
                            );

                        return {
                            runtimes: hydratedRuntimes,
                            sessionsById: nextSessionsById,
                            sessionOrder: nextSessionOrder,
                            activeSessionId: nextActiveSessionId,
                            selectedRuntimeId: nextSelectedRuntimeId,
                            composerPartsBySessionId: nextSessionOrder.reduce<
                                Record<string, AIComposerPart[]>
                            >(
                                (accumulator, sessionId) => {
                                    accumulator[sessionId] =
                                        state.composerPartsBySessionId[
                                            sessionId
                                        ] ?? createEmptyComposerParts();
                                    return accumulator;
                                },
                                { ...state.composerPartsBySessionId },
                            ),
                        };
                    });

                    const nextActiveSessionId = get().activeSessionId;
                    if (
                        nextActiveSessionId &&
                        get().sessionsById[nextActiveSessionId] &&
                        !isLiveRuntimeSession(
                            get().sessionsById[nextActiveSessionId]!,
                        ) &&
                        get().sessionsById[nextActiveSessionId]!.runtimeState !==
                            "transcript_only"
                    ) {
                        await get().resumeSession(nextActiveSessionId);
                    } else if (nextActiveSessionId) {
                        await get().ensureSessionTranscriptLoaded(
                            nextActiveSessionId,
                            "latest",
                        );
                    }

                    const hydratedActiveSessionId = get().activeSessionId;
                    if (
                        hydratedActiveSessionId &&
                        !get().sessionsById[hydratedActiveSessionId]
                            ?.isPendingSessionCreation
                    ) {
                        await ensureSessionAgentCatalogLoaded(
                            hydratedActiveSessionId,
                        );
                    }
                    set({ sessionInventoryLoaded: true });
                    return { sessionInventoryLoaded: true };
                }

                if (!get().activeSessionId && shouldCreateDefaultSession &&
                    !get().historyLoadError && !get().historyStorageError &&
                    (!vaultPath || canAccessAiHistoryStorageForVault(vaultPath))) {
                    const runtimeId = initialSelectedRuntimeId;
                    const setupStatus = getSetupStatusForRuntime(
                        setupStatusByRuntimeId,
                        runtimeId,
                    );
                    if (runtimeId) {
                        if (setupStatus?.onboardingRequired) {
                            set({ sessionInventoryLoaded: true });
                            return { sessionInventoryLoaded: true };
                        }
                        await get().newSession(runtimeId);
                    }
                }
            } catch (error) {
                const runtimeId =
                    get().selectedRuntimeId ??
                    getDefaultRuntimeId(
                        get().runtimes,
                        get().setupStatusByRuntimeId,
                    );
                if (runtimeId) {
                    set((state) => ({
                        runtimeConnectionByRuntimeId: setRuntimeConnectionState(
                            state.runtimeConnectionByRuntimeId,
                            runtimeId,
                            {
                                status: "error",
                                message: getAiErrorMessage(
                                    error,
                                    "Failed to load AI runtimes.",
                                ),
                            },
                        ),
                    }));
                }
                return { sessionInventoryLoaded: false };
            } finally {
                set({ isInitializing: false });
            }

            set({ sessionInventoryLoaded: true });
            return { sessionInventoryLoaded: true };
        },

        reconcileRestoredWorkspaceTabs: async (tabs, activeTabId = null) => {
            if (tabs.length === 0) {
                return;
            }

            const sessionIdsNeedingCatalog = new Set<string>();
            const restoredSessionIds: string[] = [];
            const restoredSessionIdSet = new Set<string>();
            const vaultPath = useVaultStore.getState().vaultPath;
            const resolvedSessionIdByTabId = new Map<string, string>();
            const rememberRestoredSessionId = (sessionId: string) => {
                if (restoredSessionIdSet.has(sessionId)) {
                    return;
                }
                restoredSessionIdSet.add(sessionId);
                restoredSessionIds.push(sessionId);
            };

            set((state) => {
                const nextSessionsById = { ...state.sessionsById };
                const changedSessions: AIChatSession[] = [];
                const sessionIdByHistoryId = new Map(
                    Object.values(nextSessionsById).flatMap((session) =>
                        session.historySessionId
                            ? [
                                  [
                                      session.historySessionId,
                                      session.sessionId,
                                  ] as const,
                              ]
                            : [],
                    ),
                );

                for (const tab of tabs) {
                    if (!tab.sessionId || !tab.historySessionId) {
                        continue;
                    }

                    const resolvedSessionId =
                        nextSessionsById[tab.sessionId]?.sessionId ??
                        sessionIdByHistoryId.get(tab.historySessionId) ??
                        tab.sessionId;
                    resolvedSessionIdByTabId.set(tab.id, resolvedSessionId);

                    const currentSession = nextSessionsById[resolvedSessionId];
                    if (!currentSession) {
                        continue;
                    }
                    rememberRestoredSessionId(resolvedSessionId);

                    let nextSession = currentSession;
                    if (
                        currentSession.historySessionId !==
                            tab.historySessionId ||
                        (!currentSession.runtimeId && tab.runtimeId)
                    ) {
                        nextSession = {
                            ...currentSession,
                            historySessionId: tab.historySessionId,
                            runtimeId:
                                currentSession.runtimeId ??
                                tab.runtimeId ??
                                currentSession.runtimeId,
                        };
                    }

                    const persisted = getPersistedHistoryFromCache(
                        currentSession.vaultPath ?? vaultPath,
                        tab.historySessionId,
                    );
                    if (persisted) {
                        nextSession = applyPersistedHistoryMetadata(
                            nextSession,
                            persisted,
                        );
                    }

                    if (!sessionHasAgentCatalog(nextSession)) {
                        sessionIdsNeedingCatalog.add(nextSession.sessionId);
                    }

                    if (nextSession === currentSession) {
                        continue;
                    }

                    nextSessionsById[nextSession.sessionId] = nextSession;
                    changedSessions.push(nextSession);
                }

                if (changedSessions.length === 0) {
                    return state;
                }

                return {
                    runtimes: hydrateRuntimesFromSessions(
                        state.runtimes,
                        changedSessions,
                    ),
                    sessionsById: nextSessionsById,
                };
            });

            for (const sessionId of sessionIdsNeedingCatalog) {
                await ensureSessionAgentCatalogLoaded(sessionId);
            }

            const activeSessionId = activeTabId
                ? (resolvedSessionIdByTabId.get(activeTabId) ??
                  tabs.find((tab) => tab.id === activeTabId)?.sessionId ??
                  null)
                : null;
            if (!activeSessionId) {
                for (const sessionId of restoredSessionIds) {
                    await get().ensureSessionTranscriptLoaded(
                        sessionId,
                        "latest",
                    );
                }
                return;
            }

            let activeSession: AIChatSession | null =
                get().sessionsById[activeSessionId] ?? null;
            if (activeSession) {
                if (
                    !isLiveRuntimeSession(activeSession) &&
                    activeSession.runtimeState !== "transcript_only" &&
                    !activeSession.isResumingSession
                ) {
                    const resumedSessionId =
                        await get().resumeSession(activeSessionId);
                    activeSession =
                        (resumedSessionId
                            ? get().sessionsById[resumedSessionId]
                            : null) ?? null;
                }

                if (activeSession) {
                    await ensureSessionAgentCatalogLoaded(
                        activeSession.sessionId,
                    );
                    if (isLiveRuntimeSession(activeSession)) {
                        await get().ensureSessionTranscriptLoaded(
                            activeSession.sessionId,
                            "latest",
                        );
                    }
                }
            }

            for (const sessionId of restoredSessionIds) {
                if (sessionId === activeSessionId) {
                    continue;
                }
                const session = get().sessionsById[sessionId];
                if (!session || session.isResumingSession) {
                    continue;
                }
                await get().ensureSessionTranscriptLoaded(sessionId, "latest");
            }
        },

        refreshSetupStatus: async (runtimeId) => {
            const nextRuntimeId = runtimeId ?? getEffectiveRuntimeId(get());
            if (!nextRuntimeId) return;
            try {
                const previousSetupStatus = getSetupStatusForRuntime(
                    get().setupStatusByRuntimeId,
                    nextRuntimeId,
                );
                const setupStatus = await aiGetSetupStatus(nextRuntimeId);
                set((state) => ({
                    selectedRuntimeId: nextRuntimeId,
                    ...applyRuntimeSetupStatusPatch(state, setupStatus),
                }));
                if (
                    previousSetupStatus?.onboardingRequired &&
                    !setupStatus.onboardingRequired
                ) {
                    await ensureRuntimeVisibleAfterOnboarding(nextRuntimeId);
                }
            } catch (error) {
                set((state) => ({
                    runtimeConnectionByRuntimeId: setRuntimeConnectionState(
                        state.runtimeConnectionByRuntimeId,
                        nextRuntimeId,
                        {
                            status: "error",
                            message: getAiErrorMessage(
                                error,
                                "Failed to check the AI setup.",
                            ),
                        },
                    ),
                }));
            }
        },

        saveSetup: async (input) => {
            const targetRuntimeId =
                input.runtimeId ?? getEffectiveRuntimeId(get());
            if (!targetRuntimeId) return;
            try {
                const previousSetupStatus = getSetupStatusForRuntime(
                    get().setupStatusByRuntimeId,
                    targetRuntimeId,
                );
                const setupStatus = await aiUpdateSetup({
                    ...input,
                    runtimeId: targetRuntimeId,
                });
                set((state) => ({
                    selectedRuntimeId: targetRuntimeId,
                    ...applyRuntimeSetupStatusPatch(state, setupStatus),
                }));

                if (!setupStatus.onboardingRequired) {
                    const state = get();
                    if (previousSetupStatus?.onboardingRequired) {
                        await ensureRuntimeVisibleAfterOnboarding(
                            setupStatus.runtimeId,
                        );
                    } else if (
                        !runtimeSupportsCapability(
                            state.runtimes,
                            setupStatus.runtimeId,
                            "create_session",
                        )
                    ) {
                        set((currentState) => ({
                            runtimeConnectionByRuntimeId:
                                setRuntimeConnectionState(
                                    currentState.runtimeConnectionByRuntimeId,
                                    setupStatus.runtimeId,
                                    {
                                        status: "ready",
                                        message:
                                            getRuntimeReadyButDisabledMessage(
                                                state.runtimes,
                                                setupStatus.runtimeId,
                                            ),
                                    },
                                ),
                        }));
                    }
                }
            } catch (error) {
                set((state) => ({
                    runtimeConnectionByRuntimeId: setRuntimeConnectionState(
                        state.runtimeConnectionByRuntimeId,
                        targetRuntimeId,
                        {
                            status: "error",
                            message: getAiErrorMessage(
                                error,
                                "Failed to save the AI setup.",
                            ),
                        },
                    ),
                }));
            }
        },

        startAuth: async (input) => {
            const targetRuntimeId =
                input.runtimeId ?? getEffectiveRuntimeId(get());
            if (!targetRuntimeId) return;
            try {
                const previousSetupStatus = getSetupStatusForRuntime(
                    get().setupStatusByRuntimeId,
                    targetRuntimeId,
                );
                if (
                    input.customBinaryPath ||
                    input.claudeProviderRouting !== undefined ||
                    secretPatchChanged(input.codexApiKey) ||
                    secretPatchChanged(input.openaiApiKey) ||
                    secretPatchChanged(
                        input.xaiApiKey ?? { action: "unchanged" },
                    ) ||
                    secretPatchChanged(
                        input.kiloApiKey ?? { action: "unchanged" },
                    ) ||
                    input.gatewayBaseUrl ||
                    secretPatchChanged(input.gatewayHeaders) ||
                    input.anthropicBaseUrl ||
                    input.anthropicBedrockBaseUrl ||
                    secretPatchChanged(input.anthropicCustomHeaders) ||
                    secretPatchChanged(input.anthropicAuthToken) ||
                    secretPatchChanged(
                        input.anthropicApiKey ?? { action: "unchanged" },
                    )
                ) {
                    const setupStatus = await aiUpdateSetup({
                        runtimeId: targetRuntimeId,
                        customBinaryPath: input.customBinaryPath,
                        claudeProviderRouting: input.claudeProviderRouting,
                        codexApiKey: input.codexApiKey,
                        openaiApiKey: input.openaiApiKey,
                        xaiApiKey: input.xaiApiKey,
                        kiloApiKey: input.kiloApiKey,
                        gatewayBaseUrl: input.gatewayBaseUrl,
                        gatewayHeaders: input.gatewayHeaders,
                        anthropicBaseUrl: input.anthropicBaseUrl,
                        anthropicBedrockBaseUrl: input.anthropicBedrockBaseUrl,
                        anthropicCustomHeaders: input.anthropicCustomHeaders,
                        anthropicAuthToken: input.anthropicAuthToken,
                        anthropicApiKey: input.anthropicApiKey,
                    });
                    set((state) => ({
                        selectedRuntimeId: targetRuntimeId,
                        ...applyRuntimeSetupStatusPatch(state, setupStatus),
                    }));
                }

                const setupStatus = await aiStartAuth(
                    {
                        methodId: input.methodId,
                        runtimeId: targetRuntimeId,
                    },
                    useVaultStore.getState().vaultPath,
                );
                set((state) => ({
                    selectedRuntimeId: targetRuntimeId,
                    ...applyRuntimeSetupStatusPatch(state, setupStatus),
                }));

                if (!setupStatus.onboardingRequired) {
                    const state = get();
                    if (previousSetupStatus?.onboardingRequired) {
                        await ensureRuntimeVisibleAfterOnboarding(
                            setupStatus.runtimeId,
                        );
                    } else if (
                        !runtimeSupportsCapability(
                            state.runtimes,
                            setupStatus.runtimeId,
                            "create_session",
                        )
                    ) {
                        set((currentState) => ({
                            runtimeConnectionByRuntimeId:
                                setRuntimeConnectionState(
                                    currentState.runtimeConnectionByRuntimeId,
                                    setupStatus.runtimeId,
                                    {
                                        status: "ready",
                                        message:
                                            getRuntimeReadyButDisabledMessage(
                                                state.runtimes,
                                                setupStatus.runtimeId,
                                            ),
                                    },
                                ),
                        }));
                    }
                }
            } catch (error) {
                set((state) => ({
                    runtimeConnectionByRuntimeId: setRuntimeConnectionState(
                        state.runtimeConnectionByRuntimeId,
                        targetRuntimeId,
                        {
                            status: "error",
                            message: getAiErrorMessage(
                                error,
                                "Failed to authenticate the AI runtime.",
                            ),
                        },
                    ),
                }));
            }
        },

        upsertSession: (session, activate = false, options = {}) => {
            // Probe sessions exist only to obtain model-dependent config and
            // must not enter the canonical conversation projection.
            if (_turnCatalogProbeSessionIds.has(session.sessionId)) {
                return;
            }
            let shouldDrainQueue = false;
            let sessionToPersist: AIChatSession | null = null;
            set((state) => {
                const allowUnknownSession =
                    options.allowUnknownSession === true;
                const currentVaultPath = useVaultStore.getState().vaultPath;
                const existing = state.sessionsById[session.sessionId];
                const sessionVaultPath =
                    session.vaultPath ??
                    existing?.vaultPath ??
                    currentVaultPath;
                const workspaceTabs = selectEditorWorkspaceTabs(
                    useEditorStore.getState(),
                );
                const stampedSession = stampSessionVaultPath(
                    session,
                    sessionVaultPath,
                );
                const scopedSession = hydrateSessionCatalogFromRuntime(
                    stampedSession,
                    state.runtimes.find(
                        (runtime) =>
                            runtime.runtime.id === stampedSession.runtimeId,
                    ),
                );
                const isKnown = state.sessionOrder.includes(
                    scopedSession.sessionId,
                );
                const parentSession = findParentSessionForIncomingChild(
                    state.sessionsById,
                    scopedSession,
                );
                const isKnownChildSession =
                    parentSession != null &&
                    sessionMatchesVaultPath(parentSession, currentVaultPath);
                const isWorkspaceSession =
                    state.activeSessionId === scopedSession.sessionId ||
                    workspaceTabs.some(
                        (tab) =>
                            "sessionId" in tab &&
                            tab.kind === "ai-chat" &&
                            tab.sessionId === scopedSession.sessionId,
                    );

                if (
                    !activate &&
                    ((existing &&
                        !sessionMatchesVaultPath(existing, currentVaultPath) &&
                        !isWorkspaceSession) ||
                        !sessionMatchesVaultPath(
                            scopedSession,
                            currentVaultPath,
                        ))
                ) {
                    return state;
                }

                // Ignore unexpected sessions unless explicitly activated by
                // this vault/window lifecycle or imported from a trusted
                // detached-window transfer payload.
                if (
                    !isKnown &&
                    !activate &&
                    !isKnownChildSession &&
                    !allowUnknownSession
                ) {
                    return state;
                }

                const nextRuntimes = scopedSession.isPersistedSession
                    ? state.runtimes
                    : hydrateRuntimesFromSessions(state.runtimes, [
                          scopedSession,
                      ]);
                let nextSession = mergeSession(existing, scopedSession);
                const closedQueueState =
                    existing &&
                    !isClosedSubagentSession(existing) &&
                    isClosedSubagentSession(nextSession)
                        ? clearClosedSubagentQueueState(
                              state,
                              scopedSession.sessionId,
                              nextSession,
                          )
                        : null;
                if (closedQueueState) {
                    nextSession = closedQueueState.session;
                }
                const pendingAvailableCommands =
                    state.pendingAvailableCommandsBySessionId[
                        scopedSession.sessionId
                    ];
                if (pendingAvailableCommands) {
                    nextSession = {
                        ...nextSession,
                        availableCommands: pendingAvailableCommands,
                    };
                }
                const nextTokenUsageBySessionId =
                    existing && existing.modelId !== nextSession.modelId
                        ? removeSessionMapEntry(
                              state.tokenUsageBySessionId,
                              scopedSession.sessionId,
                          )
                        : state.tokenUsageBySessionId;
                const reconciledQueueState =
                    existing &&
                    nextSession.status === "idle" &&
                    !nextSession.isResumingSession &&
                    !isClosedSubagentSession(nextSession)
                        ? reconcileIdleQueuedState(
                              state,
                              scopedSession.sessionId,
                          )
                        : null;
                shouldDrainQueue =
                    nextSession.status === "idle" &&
                    (existing?.status !== "idle" ||
                        Boolean(reconciledQueueState)) &&
                    !nextSession.isResumingSession &&
                    !isClosedSubagentSession(nextSession);
                sessionToPersist = nextSession;

                return {
                    runtimes: nextRuntimes,
                    sessionsById: {
                        ...state.sessionsById,
                        [scopedSession.sessionId]: nextSession,
                    },
                    pendingAvailableCommandsBySessionId:
                        pendingAvailableCommands
                            ? removeSessionMapEntry(
                                  state.pendingAvailableCommandsBySessionId,
                                  scopedSession.sessionId,
                              )
                            : state.pendingAvailableCommandsBySessionId,
                    sessionOrder: existing &&
                        isSessionBusy(existing) &&
                        nextSession.status === "idle" &&
                        !existing.isResumingSession &&
                        !nextSession.isResumingSession
                        ? promoteCompletedSession(state.sessionOrder, scopedSession.sessionId)
                        : activate
                        ? ensureSessionInOrder(
                              state.sessionOrder,
                              scopedSession.sessionId,
                          )
                        : !isKnown &&
                            (isKnownChildSession || allowUnknownSession)
                          ? insertSessionAfterParent(
                                state.sessionOrder,
                                scopedSession.sessionId,
                                parentSession?.sessionId ?? null,
                            )
                        : state.sessionOrder,
                    activeSessionId:
                        activate || !state.activeSessionId
                            ? scopedSession.sessionId
                            : state.activeSessionId,
                    selectedRuntimeId:
                        activate || !state.activeSessionId
                            ? nextSession.runtimeId
                            : state.selectedRuntimeId,
                    composerPartsBySessionId:
                        closedQueueState?.composerPartsBySessionId ??
                        (state.composerPartsBySessionId[scopedSession.sessionId]
                            ? state.composerPartsBySessionId
                            : {
                                  ...state.composerPartsBySessionId,
                                  [scopedSession.sessionId]:
                                      createEmptyComposerParts(),
                              }),
                    tokenUsageBySessionId: nextTokenUsageBySessionId,
                    ...(reconciledQueueState ?? {}),
                    ...(closedQueueState
                        ? {
                              queuedMessagesBySessionId:
                                  closedQueueState.queuedMessagesBySessionId,
                              activeQueuedMessageBySessionId:
                                  closedQueueState.activeQueuedMessageBySessionId,
                              queuedMessageEditBySessionId:
                                  closedQueueState.queuedMessageEditBySessionId,
                              pausedQueueBySessionId:
                                  closedQueueState.pausedQueueBySessionId,
                          }
                        : {}),
                };
            });

            if (shouldDrainQueue) {
                void get().tryDrainQueue(session.sessionId);
            }
            if (sessionToPersist) {
                void persistSession(sessionToPersist);
            }
        },

        dismissMessage: (sessionId, messageId) => {
            let sessionToPersist: AIChatSession | null = null;
            set((state) => {
                const session = state.sessionsById[sessionId];
                if (!session) return state;
                const message =
                    normalizeSessionTranscript(session).messagesById?.[
                    messageId
                ];
                if (!message) return state;

                const nextSession = {
                    ...removeSessionMessage(session, messageId),
                    resumeReconnectFailed:
                        message.kind === "error" &&
                        isSavedChatReconnectFailureMessage(message.content)
                            ? false
                            : session.resumeReconnectFailed,
                };
                sessionToPersist = nextSession;

                return {
                    sessionsById: {
                        ...state.sessionsById,
                        [sessionId]: nextSession,
                    },
                };
            });

            if (sessionToPersist) {
                void persistSession(sessionToPersist);
            }
        },

        dismissDiscardedRootsBanner: (sessionId) => {
            set((state) => {
                const session = state.sessionsById[sessionId];
                if (!session || session.discardedRootsBannerDismissed) {
                    return state;
                }
                return {
                    sessionsById: {
                        ...state.sessionsById,
                        [sessionId]: {
                            ...session,
                            discardedRootsBannerDismissed: true,
                        },
                    },
                };
            });
        },

        applyRuntimeConnection: ({ runtime_id, session_id, status, message }) => {
            const affectedSessionIds: string[] = [];
            set((state) => {
                const runtimeConnectionByRuntimeId = setRuntimeConnectionState(
                    state.runtimeConnectionByRuntimeId,
                    runtime_id,
                    {
                        status,
                        message: message ?? null,
                    },
                );

                if (status !== "error") {
                    return { runtimeConnectionByRuntimeId };
                }

                const nextSessionsById = { ...state.sessionsById };
                const failedAt = Date.now();
                const affectedConnectionRootSessionId =
                    session_id != null
                        ? getRuntimeConnectionRootSessionId(
                              state.sessionsById,
                              session_id,
                          )
                        : null;
                let changed = false;

                for (const [sessionId, session] of Object.entries(
                    state.sessionsById,
                )) {
                    if (
                        session.runtimeId !== runtime_id ||
                        (affectedConnectionRootSessionId != null &&
                            getRuntimeConnectionRootSessionId(
                                state.sessionsById,
                                sessionId,
                            ) !== affectedConnectionRootSessionId) ||
                        !isLiveRuntimeSession(session)
                    ) {
                        continue;
                    }

                    clearStaleStreamingCheck(sessionId);
                    affectedSessionIds.push(sessionId);
                    changed = true;
                    const detachedSession = {
                        ...markPendingInteractionMessagesIdle(session),
                        isPersistedSession: true,
                        isResumingSession: false,
                        runtimeState: "detached" as const,
                        status: "error" as const,
                        resumeContextPending: true,
                    };
                    const revertedSession = finalizeActionLogForWorkCycle(
                        stampElapsedOnTurnStartedSession(
                            appendSessionError(
                                upsertSessionStatusMessage(
                                    detachedSession,
                                    createRuntimeContextRecoveryStatus(
                                        sessionId,
                                    ),
                                ),
                                message ??
                                    "The AI runtime disconnected unexpectedly.",
                            ),
                            failedAt,
                        ),
                    );
                    nextSessionsById[sessionId] = revertedSession;
                }

                return changed
                    ? {
                          runtimeConnectionByRuntimeId,
                          sessionsById: nextSessionsById,
                          ...affectedSessionIds.reduce(
                              (nextState, sessionId) => {
                                  const activeQueuedMessage =
                                      state.activeQueuedMessageBySessionId[
                                          sessionId
                                      ];
                                  if (!activeQueuedMessage) {
                                      return nextState;
                                  }

                                  return {
                                      queuedMessagesBySessionId:
                                          cleanupQueuedMessagesBySessionId(
                                              nextState.queuedMessagesBySessionId,
                                              sessionId,
                                              restoreDeferredQueuedMessage(
                                                  nextState
                                                      .queuedMessagesBySessionId[
                                                      sessionId
                                                  ] ?? [],
                                                  {
                                                      ...activeQueuedMessage,
                                                      item: {
                                                          ...activeQueuedMessage.item,
                                                          status: "failed",
                                                      },
                                                  },
                                              ),
                                          ),
                                      activeQueuedMessageBySessionId:
                                          cleanupDeferredQueuedMessagesBySessionId(
                                              nextState.activeQueuedMessageBySessionId,
                                              sessionId,
                                              null,
                                          ),
                                      interruptedTurnStateBySessionId:
                                          cleanupInterruptedTurnStateBySessionId(
                                              nextState.interruptedTurnStateBySessionId,
                                              sessionId,
                                              null,
                                          ),
                                  };
                              },
                              {
                                  queuedMessagesBySessionId:
                                      state.queuedMessagesBySessionId,
                                  activeQueuedMessageBySessionId:
                                      state.activeQueuedMessageBySessionId,
                                  interruptedTurnStateBySessionId:
                                      state.interruptedTurnStateBySessionId,
                              },
                          ),
                      }
                    : { runtimeConnectionByRuntimeId };
            });

            for (const sessionId of affectedSessionIds) {
                const session = get().sessionsById[sessionId];
                if (session) {
                    void persistSession(session);
                }
            }
        },

        applyTokenUsage: ({ session_id: sessionRef, used, size, cost }) => {
            set((state) => {
                const session_id =
                    resolveLegacySessionId(state, sessionRef) ?? sessionRef;
                if (!state.sessionsById[session_id]) {
                    return state;
                }

                return {
                    tokenUsageBySessionId: {
                        ...state.tokenUsageBySessionId,
                        [session_id]: {
                            session_id,
                            used,
                            size,
                            cost: cost ?? null,
                            updatedAt: Date.now(),
                        },
                    },
                };
            });
        },

        applySessionError: ({ session_id, message: rawMessage }) => {
            if (session_id) clearStaleStreamingCheck(session_id);
            // The error message is appended to the timeline synchronously, so
            // flush buffered text/thinking deltas first to keep messageOrder in
            // runtime order (matches the other timeline-inserting handlers).
            flushDeltasBeforeTimelineInsert();
            set((state) => {
                const sessionRuntimeId = session_id
                    ? state.sessionsById[session_id]?.runtimeId
                    : null;
                const effectiveRuntimeId =
                    sessionRuntimeId ?? getEffectiveRuntimeId(state);
                const message = normalizeAiErrorMessage(
                    rawMessage,
                    effectiveRuntimeId,
                );
                const runtimeSetupStatus = getSetupStatusForRuntime(
                    state.setupStatusByRuntimeId,
                    effectiveRuntimeId,
                );
                const nextSetupStatusByRuntimeId =
                    runtimeSetupStatus &&
                    isAuthenticationErrorMessage(message, effectiveRuntimeId)
                        ? {
                              ...state.setupStatusByRuntimeId,
                              [runtimeSetupStatus.runtimeId]: {
                                  ...runtimeSetupStatus,
                                  authReady: false,
                                  authMethod: undefined,
                                  onboardingRequired: true,
                                  message: getAuthenticationReconnectMessage(
                                      runtimeSetupStatus.runtimeId,
                                      state.runtimes,
                                  ),
                              },
                          }
                        : state.setupStatusByRuntimeId;
                const nextRuntimeConnectionByRuntimeId =
                    effectiveRuntimeId != null
                        ? setRuntimeConnectionState(
                              state.runtimeConnectionByRuntimeId,
                              effectiveRuntimeId,
                              {
                                  status: "error",
                                  message,
                              },
                          )
                        : state.runtimeConnectionByRuntimeId;

                if (!session_id || !state.sessionsById[session_id]) {
                    return {
                        setupStatusByRuntimeId: nextSetupStatusByRuntimeId,
                        runtimeConnectionByRuntimeId:
                            nextRuntimeConnectionByRuntimeId,
                    };
                }

                const session = state.sessionsById[session_id];
                const activeQueuedMessage =
                    state.activeQueuedMessageBySessionId[session_id] ?? null;
                const failedAt = Date.now();
                const revertedSession = finalizeActionLogForWorkCycle({
                    ...markPendingInteractionMessagesIdle(session),
                    isResumingSession: false,
                });
                const shouldDetachRuntimeSession =
                    isLiveRuntimeSession(revertedSession) &&
                    isRuntimeSessionDisconnectedErrorMessage(message);
                const erroredSession = {
                    ...revertedSession,
                    status: "error" as const,
                    isPersistedSession: shouldDetachRuntimeSession
                        ? true
                        : revertedSession.isPersistedSession,
                    resumeContextPending: shouldDetachRuntimeSession
                        ? getSessionTranscriptLength(revertedSession) > 0
                        : revertedSession.resumeContextPending,
                    runtimeState: shouldDetachRuntimeSession
                        ? ("detached" as const)
                        : (revertedSession.runtimeState ?? "live"),
                };
                const sessionWithRecoveryStatus = shouldDetachRuntimeSession
                    ? upsertSessionStatusMessage(
                          erroredSession,
                          createRuntimeContextRecoveryStatus(session_id),
                      )
                    : erroredSession;
                return {
                    setupStatusByRuntimeId: nextSetupStatusByRuntimeId,
                    runtimeConnectionByRuntimeId:
                        nextRuntimeConnectionByRuntimeId,
                    sessionsById: {
                        ...state.sessionsById,
                        [session_id]: stampElapsedOnTurnStartedSession(
                            appendSessionError(
                                sessionWithRecoveryStatus,
                                message,
                            ),
                            failedAt,
                        ),
                    },
                    sessionOrder: ensureSessionInOrder(
                        state.sessionOrder,
                        session_id,
                    ),
                    queuedMessagesBySessionId: activeQueuedMessage
                        ? cleanupQueuedMessagesBySessionId(
                              state.queuedMessagesBySessionId,
                              session_id,
                              restoreDeferredQueuedMessage(
                                  state.queuedMessagesBySessionId[session_id] ??
                                      [],
                                  {
                                      ...activeQueuedMessage,
                                      item: {
                                          ...activeQueuedMessage.item,
                                          status: "failed",
                                      },
                                  },
                              ),
                          )
                        : state.queuedMessagesBySessionId,
                    activeQueuedMessageBySessionId:
                        cleanupDeferredQueuedMessagesBySessionId(
                            state.activeQueuedMessageBySessionId,
                            session_id,
                            null,
                        ),
                    interruptedTurnStateBySessionId:
                        cleanupInterruptedTurnStateBySessionId(
                            state.interruptedTurnStateBySessionId,
                            session_id,
                            null,
                        ),
                };
            });

            if (session_id) {
                const updatedSession = get().sessionsById[session_id];
                if (updatedSession) persistSession(updatedSession);
            }
        },

        applyMessageStarted: ({ session_id }) => {
            if (shouldIgnoreLateActivityForSession(get(), session_id)) {
                return;
            }
            scheduleStaleStreamingCheck(session_id);
            set((state) => {
                const session = state.sessionsById[session_id];
                if (!session) return state;
                const nextSession = ensureSessionWorkCycle(session);

                // Don't create the message yet — it will be created lazily
                // on the first delta so it appears in chronological order
                // (after thinking and tool messages).
                const streamingSession = {
                    ...nextSession,
                    status: "streaming" as const,
                };
                return {
                    sessionsById: replaceSessionById(
                        state.sessionsById,
                        session_id,
                        streamingSession,
                    ),
                    sessionOrder: ensureSessionInOrder(
                        state.sessionOrder,
                        session_id,
                    ),
                };
            });
        },

        applyMessageDelta: ({ session_id, message_id, delta, role }) => {
            if (shouldIgnoreLateActivityForSession(get(), session_id)) {
                return;
            }
            if (delta.length === 0) {
                return;
            }
            const messageRole = normalizeRuntimeTextMessageRole(role);
            scheduleStaleStreamingCheck(session_id);
            set((state) => {
                const session = state.sessionsById[session_id];
                if (!session) return state;
                const nextSession = markSessionStreamingIfLive(session);
                if (nextSession === session) return state;
                return {
                    sessionsById: replaceSessionById(
                        state.sessionsById,
                        session_id,
                        nextSession,
                    ),
                };
            });
            bufferMessageDelta(session_id, message_id, delta, messageRole);
        },

        applyMessageCompleted: ({
            session_id,
            message_id,
            role,
            turn_complete,
        }) => {
            flushDeltasSync();
            const messageRole = normalizeRuntimeTextMessageRole(role);
            if (messageRole === "user" || turn_complete === false) {
                set((state) => {
                    const session = state.sessionsById[session_id];
                    if (!session) return state;
                    const baseSession =
                        messageRole === "user"
                            ? resolveSuppressedRuntimeUserEcho(
                                  session,
                                  message_id,
                              )
                            : session;
                    const nextSession = setMessageInProgressState(
                        baseSession,
                        message_id,
                        false,
                    );
                    if (nextSession === session) return state;
                    return {
                        sessionsById: replaceSessionById(
                            state.sessionsById,
                            session_id,
                            nextSession,
                        ),
                    };
                });
                persistCurrentSession(session_id);
                return;
            }

            clearStaleStreamingCheck(session_id);
            const completedAt = Date.now();
            set((state) => {
                const session = state.sessionsById[session_id];
                if (!session) return state;
                const activeQueuedMessage =
                    state.activeQueuedMessageBySessionId[session_id] ?? null;
                const finalizedSession = finalizeActionLogForWorkCycle(
                    stampElapsedOnTurnStartedSession(
                        {
                            ...markAllMessagesComplete(session),
                            status: "idle",
                        },
                        completedAt,
                    ),
                );
                const nextSession = completeActiveBindingTurn(
                    { ...finalizedSession, activeWorkCycleId: null },
                    message_id,
                );

                return {
                    sessionsById: replaceSessionById(
                        state.sessionsById,
                        session_id,
                        nextSession,
                    ),
                    queuedMessagesBySessionId: activeQueuedMessage
                        ? cleanupQueuedMessagesBySessionId(
                              state.queuedMessagesBySessionId,
                              session_id,
                              (
                                  state.queuedMessagesBySessionId[session_id] ??
                                  []
                              ).filter(
                                  (item) =>
                                      item.id !== activeQueuedMessage.item.id,
                              ),
                          )
                        : state.queuedMessagesBySessionId,
                    activeQueuedMessageBySessionId:
                        cleanupDeferredQueuedMessagesBySessionId(
                            state.activeQueuedMessageBySessionId,
                            session_id,
                            null,
                        ),
                    sessionOrder: isSessionBusy(session) || session.activeWorkCycleId || activeQueuedMessage
                        ? promoteCompletedSession(state.sessionOrder, session_id)
                        : state.sessionOrder,
                };
            });

            persistCurrentSession(session_id);
            void get().tryDrainQueue(session_id);
        },

        applyThinkingStarted: ({ session_id, message_id }) => {
            if (shouldIgnoreLateActivityForSession(get(), session_id)) {
                return;
            }
            scheduleStaleStreamingCheck(session_id);
            flushDeltasSync();
            set((state) => {
                const session = state.sessionsById[session_id];
                if (!session) return state;
                const nextSession = normalizeSessionTranscript(
                    ensureSessionWorkCycle(session),
                );
                const exists =
                    nextSession.messageIndexById?.[message_id] != null;
                if (exists) return state;

                const thinkingSession = appendSessionMessage(
                    {
                        ...nextSession,
                        status: "streaming",
                    },
                    {
                        id: message_id,
                        role: "assistant",
                        kind: "thinking",
                        content: "",
                        workCycleId: nextSession.activeWorkCycleId,
                        title: "Thinking",
                        timestamp: Date.now(),
                        inProgress: true,
                    },
                );
                return {
                    sessionsById: replaceSessionById(
                        state.sessionsById,
                        session_id,
                        thinkingSession,
                    ),
                    sessionOrder: ensureSessionInOrder(
                        state.sessionOrder,
                        session_id,
                    ),
                };
            });
        },

        applyThinkingDelta: ({ session_id, message_id, delta }) => {
            if (shouldIgnoreLateActivityForSession(get(), session_id)) {
                return;
            }
            scheduleStaleStreamingCheck(session_id);
            set((state) => {
                const session = state.sessionsById[session_id];
                if (!session) return state;
                const nextSession = markSessionStreamingIfLive(session);
                if (nextSession === session) return state;
                return {
                    sessionsById: replaceSessionById(
                        state.sessionsById,
                        session_id,
                        nextSession,
                    ),
                };
            });
            bufferThinkingDelta(session_id, message_id, delta);
        },

        applyThinkingCompleted: ({ session_id, message_id }) => {
            if (shouldIgnoreLateActivityForSession(get(), session_id)) {
                return;
            }
            scheduleStaleStreamingCheck(session_id);
            flushDeltasSync();
            set((state) => {
                const session = state.sessionsById[session_id];
                if (!session) return state;

                const nextSession = setMessageInProgressState(
                    session,
                    message_id,
                    false,
                );
                return {
                    sessionsById: replaceSessionById(
                        state.sessionsById,
                        session_id,
                        nextSession,
                    ),
                    sessionOrder: ensureSessionInOrder(
                        state.sessionOrder,
                        session_id,
                    ),
                };
            });
            persistCurrentSession(session_id);
        },

        applyToolActivity: (payload) => {
            if (shouldIgnoreLateActivityForSession(get(), payload.session_id)) {
                return;
            }
            flushDeltasBeforeTimelineInsert();
            scheduleStaleStreamingCheck(payload.session_id);
            const activityTimestamp = activityStartedAt(payload.started_at_ms);
            const eventTimestamp = activityTimestamp.timestamp;
            let workCycleId: string | null | undefined = null;
            let didConsolidate = false;

            set((state) => {
                const session = state.sessionsById[payload.session_id];
                if (!session) return state;
                const baseSession = ensureSessionWorkCycle(session);
                const nextSession = toolActivityKeepsSessionStreaming(
                    payload.status,
                )
                    ? markSessionStreamingIfLive(baseSession)
                    : baseSession;
                workCycleId = nextSession.activeWorkCycleId;
                const shouldConsolidate =
                    payload.status === "completed" &&
                    (payload.diffs?.some(diffCanBeTracked) ?? false) &&
                    Boolean(workCycleId) &&
                    isAiReviewTrackingEnabledForSession(nextSession);

                const messageId = `tool:${payload.tool_call_id}`;

                // Consolidate diffs into ActionLog synchronously from the
                // accumulated tracked-file state. Delayed precomputed patches
                // are not allowed to rewrite the domain state.
                let consolidated = nextSession;
                let messageDiffs = payload.diffs;
                let reviewVaultPath =
                    consolidated.vaultPath ??
                    useVaultStore.getState().vaultPath;
                let reviewDiffs = freezeMessageReviewDiffs(messageDiffs);
                if (shouldConsolidate) {
                    didConsolidate = true;
                    consolidated = ensureActionLog(consolidated);
                    const currentFiles = getTrackedFilesForSession(
                        consolidated.actionLog,
                    );
                    reviewVaultPath =
                        consolidated.vaultPath ??
                        useVaultStore.getState().vaultPath;
                    messageDiffs = normalizeIncomingTrackedDiffs(
                        currentFiles,
                        payload.diffs ?? [],
                        reviewVaultPath,
                    );
                    consolidated = consolidateActionLogDiffs(
                        consolidated,
                        messageDiffs,
                        workCycleId,
                        eventTimestamp,
                        { normalized: true },
                    );
                    if (!isSessionBusy(nextSession)) {
                        consolidated = finalizeActionLogForWorkCycle(
                            consolidated,
                            workCycleId,
                        );
                    }
                    reviewDiffs = freezeMessageReviewDiffs(messageDiffs);
                }

                const nextMessage: AIChatMessage = {
                    id: messageId,
                    role: "assistant",
                    kind: "tool",
                    title: payload.title,
                    content: payload.summary ?? payload.title,
                    timestamp: eventTimestamp,
                    workCycleId: nextSession.activeWorkCycleId,
                    diffs: messageDiffs,
                    reviewDiffs,
                    toolAction: payload.action ?? null,
                    meta: {
                        tool: payload.kind,
                        status: payload.status,
                        target: payload.target ?? null,
                        activity_timestamp_source: activityTimestamp.source,
                    },
                };

                let activitySession = upsertSessionActivityMessage(
                    consolidated,
                    nextMessage,
                );
                if (payload.status === "failed" || payload.status === "completed") {
                    const messages = activitySession.messages.map((message) =>
                        message.kind === "permission" &&
                        message.meta?.status === "pending" &&
                        message.meta?.tool_call_id === payload.tool_call_id
                            ? {
                                  ...message,
                                  permissionOptions: [],
                                  meta: { ...message.meta, status: "cancelled" },
                              }
                            : message,
                    );
                    const stillWaiting = messages.some(
                        (message) =>
                            message.kind === "permission" &&
                            message.meta?.status === "pending",
                    );
                    activitySession = {
                        ...activitySession,
                        messages,
                        status:
                            activitySession.status === "waiting_permission" &&
                            !stillWaiting
                                ? "streaming"
                                : activitySession.status,
                    };
                }

                return {
                    sessionsById: replaceSessionById(
                        state.sessionsById,
                        payload.session_id,
                        activitySession,
                    ),
                    sessionOrder: ensureSessionInOrder(
                        state.sessionOrder,
                        payload.session_id,
                    ),
                };
            });

            const updatedSession = get().sessionsById[payload.session_id];
            if (updatedSession) {
                void persistSession(updatedSession);
            }
            if (
                didConsolidate &&
                updatedSession?.actionLog &&
                (payload.diffs?.some(diffCanBeTracked) ?? false)
            ) {
                const files = getAccumulatedTrackedFiles(updatedSession);
                const vaultPath =
                    updatedSession.vaultPath ??
                    useVaultStore.getState().vaultPath;
                const scheduledIdentityKeys = new Set<string>();
                for (const diff of payload.diffs ?? []) {
                    if (!diffCanBeTracked(diff)) {
                        continue;
                    }

                    const tracked = findTrackedFileForIncomingDiff(
                        files,
                        diff,
                        vaultPath,
                    );
                    if (
                        !isTextTrackedFile(tracked) ||
                        scheduledIdentityKeys.has(tracked.identityKey)
                    ) {
                        continue;
                    }

                    scheduledIdentityKeys.add(tracked.identityKey);
                    scheduleTrackedPersistedContentReconciliation(
                        payload.session_id,
                        tracked.identityKey,
                        tracked.version,
                    );
                }
            }
        },

        applyStatusEvent: (payload) => {
            if (shouldIgnoreLateActivityForSession(get(), payload.session_id)) {
                return;
            }
            flushDeltasBeforeTimelineInsert();
            scheduleStaleStreamingCheck(payload.session_id);
            set((state) => {
                const session = state.sessionsById[payload.session_id];
                if (!session) return state;

                const nextSession = upsertSessionStatusMessage(
                    session,
                    payload,
                );

                return {
                    sessionsById: replaceSessionById(
                        state.sessionsById,
                        payload.session_id,
                        nextSession,
                    ),
                    sessionOrder: ensureSessionInOrder(
                        state.sessionOrder,
                        payload.session_id,
                    ),
                };
            });
            persistCurrentSession(payload.session_id);
        },

        applyImageGeneration: (payload) => {
            if (shouldIgnoreLateActivityForSession(get(), payload.session_id)) {
                return;
            }
            flushDeltasBeforeTimelineInsert();
            scheduleStaleStreamingCheck(payload.session_id);
            set((state) => {
                const session = state.sessionsById[payload.session_id];
                if (!session) return state;
                const baseSession = ensureSessionWorkCycle(session);
                const nextSession = imageGenerationKeepsSessionStreaming(
                    payload.status,
                )
                    ? markSessionStreamingIfLive(baseSession)
                    : baseSession;
                const nextMessage = {
                    ...createImageGenerationMessage(payload),
                    workCycleId: nextSession.activeWorkCycleId,
                };
                const sessionWithImage = upsertSessionMessage(
                    nextSession,
                    nextMessage,
                    {
                        preserveTimestamp: true,
                        preserveWorkCycleId: true,
                    },
                );

                return {
                    sessionsById: replaceSessionById(
                        state.sessionsById,
                        payload.session_id,
                        sessionWithImage,
                    ),
                    sessionOrder: ensureSessionInOrder(
                        state.sessionOrder,
                        payload.session_id,
                    ),
                };
            });
            persistCurrentSession(payload.session_id);
        },

        applyPlanUpdate: (payload) => {
            if (shouldIgnoreLateActivityForSession(get(), payload.session_id)) {
                return;
            }
            flushDeltasBeforeTimelineInsert();
            scheduleStaleStreamingCheck(payload.session_id);
            set((state) => {
                const session = state.sessionsById[payload.session_id];
                if (!session) return state;
                const baseSession = ensureSessionWorkCycle(session);
                const nextSession = planUpdateKeepsSessionStreaming(payload)
                    ? markSessionStreamingIfLive(baseSession)
                    : baseSession;

                const nextMessage = {
                    ...createPlanMessage(payload),
                    workCycleId: nextSession.activeWorkCycleId,
                };
                const sessionWithPlan = upsertSessionMessage(
                    nextSession,
                    nextMessage,
                    {
                        preserveTimestamp: true,
                        preserveWorkCycleId: true,
                    },
                );

                return {
                    sessionsById: replaceSessionById(
                        state.sessionsById,
                        payload.session_id,
                        sessionWithPlan,
                    ),
                    sessionOrder: ensureSessionInOrder(
                        state.sessionOrder,
                        payload.session_id,
                    ),
                };
            });
            persistCurrentSession(payload.session_id);
        },

        applyAvailableCommandsUpdate: (payload) => {
            set((state) => {
                const session = state.sessionsById[payload.session_id];
                if (!session) {
                    // ACP runtimes may publish commands during startup, before
                    // the frontend has accepted the corresponding session.
                    return {
                        pendingAvailableCommandsBySessionId: {
                            ...state.pendingAvailableCommandsBySessionId,
                            [payload.session_id]: payload.commands,
                        },
                    };
                }

                return {
                    sessionsById: {
                        ...state.sessionsById,
                        [payload.session_id]: {
                            ...session,
                            availableCommands: payload.commands,
                        },
                    },
                };
            });
        },

        applyPermissionRequest: (payload) => {
            if (shouldIgnoreLateActivityForSession(get(), payload.session_id)) {
                return;
            }
            flushDeltasBeforeTimelineInsert();
            const eventTimestamp = Date.now();
            let workCycleId: string | null | undefined = null;

            set((state) => {
                const session = state.sessionsById[payload.session_id];
                if (!session) return state;
                const nextSession = ensureSessionWorkCycle(session);

                // Consolidate diffs into ActionLog
                workCycleId = nextSession.activeWorkCycleId;
                const hasDiffs =
                    payload.diffs.some(diffCanBeTracked) &&
                    Boolean(workCycleId) &&
                    isAiReviewTrackingEnabledForSession(nextSession);
                let sessionWithBuffer = nextSession;
                let messageDiffs = payload.diffs;
                let reviewVaultPath =
                    sessionWithBuffer.vaultPath ??
                    useVaultStore.getState().vaultPath;
                let reviewDiffs = freezeMessageReviewDiffs(messageDiffs);
                if (hasDiffs) {
                    sessionWithBuffer = ensureActionLog(sessionWithBuffer);
                    const currentFiles = getTrackedFilesForSession(
                        sessionWithBuffer.actionLog,
                    );
                    reviewVaultPath =
                        sessionWithBuffer.vaultPath ??
                        useVaultStore.getState().vaultPath;
                    messageDiffs = normalizeIncomingTrackedDiffs(
                        currentFiles,
                        payload.diffs,
                        reviewVaultPath,
                    );
                    sessionWithBuffer = consolidateActionLogDiffs(
                        sessionWithBuffer,
                        messageDiffs,
                        workCycleId,
                        eventTimestamp,
                        { normalized: true },
                    );
                    reviewDiffs = freezeMessageReviewDiffs(messageDiffs);
                }

                const messageId = `permission:${payload.request_id}`;
                const nextMessage: AIChatMessage = {
                    id: messageId,
                    role: "assistant",
                    kind: "permission",
                    title: "Permission request",
                    content: payload.title,
                    timestamp: eventTimestamp,
                    workCycleId: nextSession.activeWorkCycleId,
                    permissionRequestId: payload.request_id,
                    permissionOptions: payload.options,
                    diffs: messageDiffs.length > 0 ? messageDiffs : undefined,
                    reviewDiffs,
                    meta: {
                        status: "pending",
                        tool_call_id: payload.tool_call_id,
                        target: payload.target ?? null,
                    },
                };
                const sessionWithPermission = upsertSessionMessage(
                    {
                        ...sessionWithBuffer,
                        status: "waiting_permission",
                    },
                    nextMessage,
                    {
                        preserveWorkCycleId: true,
                    },
                );

                return {
                    sessionsById: replaceSessionById(
                        state.sessionsById,
                        payload.session_id,
                        sessionWithPermission,
                    ),
                    sessionOrder: ensureSessionInOrder(
                        state.sessionOrder,
                        payload.session_id,
                    ),
                };
            });
            persistCurrentSession(payload.session_id);
        },

        applyUserInputRequest: (payload) => {
            if (shouldIgnoreLateActivityForSession(get(), payload.session_id)) {
                return;
            }
            flushDeltasBeforeTimelineInsert();

            set((state) => {
                const session = state.sessionsById[payload.session_id];
                if (!session) return state;
                const nextSession = ensureSessionWorkCycle(session);

                const messageId = `user-input:${payload.request_id}`;
                const nextMessage: AIChatMessage = {
                    id: messageId,
                    role: "assistant",
                    kind: "user_input_request",
                    title: payload.title,
                    content: payload.questions
                        .map((question) => question.question.trim())
                        .filter(Boolean)
                        .join("\n"),
                    timestamp: Date.now(),
                    workCycleId: nextSession.activeWorkCycleId,
                    userInputRequestId: payload.request_id,
                    userInputQuestions: payload.questions,
                    meta: {
                        status: "pending",
                    },
                };
                const sessionWithUserInput = upsertSessionMessage(
                    {
                        ...nextSession,
                        status: "waiting_user_input",
                    },
                    nextMessage,
                    {
                        preserveWorkCycleId: true,
                    },
                );

                return {
                    sessionsById: replaceSessionById(
                        state.sessionsById,
                        payload.session_id,
                        sessionWithUserInput,
                    ),
                    sessionOrder: ensureSessionInOrder(
                        state.sessionOrder,
                        payload.session_id,
                    ),
                };
            });
            persistCurrentSession(payload.session_id);
        },

        applyUrlElicitationRequest: (payload) => {
            if (shouldIgnoreLateActivityForSession(get(), payload.session_id)) {
                return;
            }
            flushDeltasBeforeTimelineInsert();

            set((state) => {
                const session = state.sessionsById[payload.session_id];
                if (!session) return state;
                const nextSession = ensureSessionWorkCycle(session);
                const messageId = `url-elicitation:${payload.request_id}`;
                const status = payload.status ?? "pending";

                if (status === "completed") {
                    const completedSession =
                        updateUrlElicitationMessageState(
                            {
                                ...nextSession,
                                status:
                                    nextSession.status ===
                                    "waiting_user_input"
                                        ? "streaming"
                                        : nextSession.status,
                            },
                            payload.request_id,
                            {
                                status: "completed",
                                completedByRuntime: true,
                            },
                        );
                    return {
                        sessionsById: replaceSessionById(
                            state.sessionsById,
                            payload.session_id,
                            completedSession,
                        ),
                        sessionOrder: ensureSessionInOrder(
                            state.sessionOrder,
                            payload.session_id,
                        ),
                    };
                }

                const nextMessage: AIChatMessage = {
                    id: messageId,
                    role: "assistant",
                    kind: "url_elicitation_request",
                    title: payload.title || "Open URL",
                    content: payload.url,
                    timestamp: Date.now(),
                    workCycleId: nextSession.activeWorkCycleId,
                    urlElicitationRequestId: payload.request_id,
                    urlElicitationId: payload.elicitation_id,
                    urlElicitationUrl: payload.url,
                    meta: {
                        status,
                        scope: payload.scope ?? "session",
                        runtimeSessionId: payload.runtime_session_id ?? null,
                        toolCallId: payload.tool_call_id ?? null,
                    },
                };
                const sessionWithUrlRequest = upsertSessionMessage(
                    {
                        ...nextSession,
                        status: "waiting_user_input",
                    },
                    nextMessage,
                    {
                        preserveWorkCycleId: true,
                    },
                );

                return {
                    sessionsById: replaceSessionById(
                        state.sessionsById,
                        payload.session_id,
                        sessionWithUrlRequest,
                    ),
                    sessionOrder: ensureSessionInOrder(
                        state.sessionOrder,
                        payload.session_id,
                    ),
                };
            });
            persistCurrentSession(payload.session_id);
        },

        reconcileTrackedFilesFromVaultChange: async (change) => {
            if (change.kind !== "upsert" || change.origin !== "agent") {
                return;
            }

            const pathCandidates = getVaultChangeTrackedPathCandidates(change);
            if (pathCandidates.length === 0) {
                return;
            }

            const persistedContent =
                await readVaultChangePersistedContent(change);
            if (typeof persistedContent !== "string") {
                return;
            }

            const persistedHash = hashTextContent(persistedContent);
            if (
                change.content_hash != null &&
                persistedHash !== change.content_hash
            ) {
                return;
            }

            const updatedSessions: AIChatSession[] = [];
            useChatStore.setState((state) => {
                let changed = false;
                const nextSessionsById = {
                    ...state.sessionsById,
                };

                for (const [sessionId, session] of Object.entries(
                    state.sessionsById,
                )) {
                    if (!session.actionLog) {
                        continue;
                    }

                    const vaultPath =
                        session.vaultPath ?? useVaultStore.getState().vaultPath;
                    const currentFiles = getAccumulatedTrackedFiles(session);
                    let nextFiles: Record<string, TrackedFile> | null = null;

                    for (const [identityKey, file] of Object.entries(
                        currentFiles,
                    )) {
                        if (
                            !isTextTrackedFile(file) ||
                            !pathCandidates.some((candidatePath) =>
                                trackedFileMatchesPersistedPathCandidate(
                                    file,
                                    candidatePath,
                                    vaultPath,
                                ),
                            )
                        ) {
                            continue;
                        }

                        const nextTracked = replaceTrackedFileCurrentText(
                            file,
                            persistedContent,
                            Date.now(),
                        );
                        if (
                            nextTracked === file &&
                            nextTracked.currentText === file.currentText &&
                            nextTracked.conflictHash === file.conflictHash
                        ) {
                            continue;
                        }

                        nextFiles ??= { ...currentFiles };
                        nextFiles[identityKey] = nextTracked;
                    }

                    if (!nextFiles) {
                        continue;
                    }

                    const nextSession = replaceTrackedFilesInActionLog(
                        session,
                        nextFiles,
                    );
                    nextSessionsById[sessionId] = nextSession;
                    updatedSessions.push(nextSession);
                    changed = true;
                }

                if (!changed) {
                    return state;
                }

                return {
                    sessionsById: nextSessionsById,
                };
            });

            for (const session of updatedSessions) {
                void persistSession(session);
            }
        },

        ensureSessionTranscriptLoaded: async (sessionId, mode = "latest") => {
            return loadPersistedTranscript(
                sessionId,
                mode === "full" ? "full" : "latest",
            );
        },

        loadOlderMessages: async (sessionId) => {
            return loadPersistedTranscript(sessionId, "older");
        },

        setActiveSession: (sessionId) =>
            set((state) =>
                state.sessionsById[sessionId]
                    ? {
                          activeSessionId: sessionId,
                          lastFocusedSessionId: sessionId,
                          selectedRuntimeId:
                              state.sessionsById[sessionId]?.runtimeId ??
                              state.selectedRuntimeId,
                      }
                    : state,
            ),

        markSessionFocused: (sessionId) =>
            set((state) =>
                state.sessionsById[sessionId]
                    ? { lastFocusedSessionId: sessionId }
                    : state,
            ),

        resumeSession: async (sessionId) => {
            const state = get();
            const session = state.sessionsById[sessionId];
            if (!session) return null;
            // The claude-code-terminal pseudo-runtime has no ACP backend, so it
            // can't be resumed — attempting it errors ("AI session not found")
            // and flips the entry into a bogus reconnecting state.
            if (isClaudeTerminalRuntimeId(session.runtimeId)) return sessionId;
            if (isRemovedGeminiAcpSession(session)) {
                set((currentState) => {
                    const currentSession = currentState.sessionsById[sessionId];
                    if (!currentSession) return currentState;
                    return {
                        sessionsById: {
                            ...currentState.sessionsById,
                            [sessionId]: {
                                ...currentSession,
                                isResumingSession: false,
                                resumeReconnectFailed: true,
                            },
                        },
                    };
                });
                get().applySessionError({
                    session_id: sessionId,
                    message: REMOVED_GEMINI_ACP_COMPOSER_MESSAGE,
                });
                return null;
            }
            if (session.isPendingSessionCreation) return sessionId;
            if (isLiveRuntimeSession(session)) return sessionId;
            if (session.isResumingSession) return sessionId;
            if (session.runtimeState === "transcript_only") return null;

            set((currentState) => {
                const currentSession = currentState.sessionsById[sessionId];
                if (!currentSession || isLiveRuntimeSession(currentSession)) {
                    return currentState;
                }

                return {
                    sessionsById: {
                        ...currentState.sessionsById,
                        [sessionId]: upsertSessionStatusMessage(
                            {
                                ...currentSession,
                                isResumingSession: true,
                                resumeReconnectFailed: false,
                            },
                            createSavedChatReconnectingStatus(sessionId),
                        ),
                    },
                };
            });

            const createTranscriptResumeSession = async (
                latestSession: AIChatSession,
                vaultPath: string | null,
            ) => {
                let resumedSession = await aiCreateSession(
                    latestSession.runtimeId,
                    vaultPath,
                    latestSession.additionalRoots ?? null,
                );
                const resumedModelConfig = getModelConfigOption(resumedSession);

                if (
                    resumedSession.modelId !== latestSession.modelId &&
                    supportsModelSelection(
                        resumedSession,
                        latestSession.modelId,
                    )
                ) {
                    resumedSession = resumedModelConfig
                        ? await aiSetConfigOption(
                              resumedSession.sessionId,
                              resumedModelConfig.id,
                              latestSession.modelId,
                          )
                        : await aiSetModel(
                              resumedSession.sessionId,
                              latestSession.modelId,
                          );
                }

                if (
                    resumedSession.modeId !== latestSession.modeId &&
                    resumedSession.modes.some(
                        (mode) =>
                            mode.id === latestSession.modeId && !mode.disabled,
                    )
                ) {
                    resumedSession = await aiSetMode(
                        resumedSession.sessionId,
                        latestSession.modeId,
                    );
                }

                for (const option of latestSession.configOptions) {
                    const current = resumedSession.configOptions.find(
                        (candidate) => candidate.id === option.id,
                    );
                    if (
                        current &&
                        current.value !== option.value &&
                        current.options.some(
                            (candidate) => candidate.value === option.value,
                        )
                    ) {
                        resumedSession = await aiSetConfigOption(
                            resumedSession.sessionId,
                            option.id,
                            option.value,
                        );
                    }
                }

                return {
                    resumedSession,
                    resumeContextPending: getSessionTranscriptMessages(
                        latestSession,
                    ).some(
                        (message) => !isTransientRecoveryStatusMessage(message),
                    ),
                };
            };

            let resumeStrategy = getResumeRecoveryStrategy(
                get().runtimes,
                session,
            );
            try {
                const currentSession = get().sessionsById[sessionId];
                if (!currentSession || isLiveRuntimeSession(currentSession)) {
                    return get().activeSessionId;
                }

                const vaultPath = useVaultStore.getState().vaultPath;
                const isCustomRuntime =
                    currentSession.runtimeId.startsWith("custom:");
                const transcriptFork =
                    isTranscriptForkSession(currentSession);
                const supportsNativeResume =
                    !transcriptFork &&
                    runtimeSupportsCapability(
                        get().runtimes,
                        currentSession.runtimeId,
                        "resume_session",
                    );
                resumeStrategy = getResumeRecoveryStrategy(
                    get().runtimes,
                    currentSession,
                );
                const runtimeStateBefore =
                    getSessionRuntimeStateForLog(currentSession);
                const transcriptLoaded =
                    supportsNativeResume ||
                    (isCustomRuntime && !transcriptFork)
                        ? await loadPersistedTranscript(sessionId, "latest")
                        : await loadPersistedTranscript(sessionId, "full");
                if (!transcriptLoaded) {
                    throw new Error(
                        supportsNativeResume ||
                            (isCustomRuntime && !transcriptFork)
                            ? "Failed to load the latest saved transcript before resuming."
                            : "Failed to load the full saved transcript before resuming.",
                    );
                }

                let latestSession =
                    get().sessionsById[sessionId] ?? currentSession;
                const historySessionId =
                    getRuntimeHistorySessionId(latestSession);
                const runtimeResumeSessionId =
                    getRuntimeResumeSessionId(latestSession);
                let latestCatalog = getRuntimeCatalogSnapshot(latestSession);
                logResumeRecovery("started", {
                    resume_strategy: resumeStrategy,
                    runtime_id: latestSession.runtimeId,
                    persisted_message_count:
                        getSessionPersistedMessageCount(latestSession),
                    loaded_persisted_message_start:
                        latestSession.loadedPersistedMessageStart ?? null,
                    resume_context_pending:
                        latestSession.resumeContextPending === true,
                    runtime_state_before: runtimeStateBefore,
                    runtime_state_after:
                        getSessionRuntimeStateForLog(latestSession),
                });

                let resumedSession: AIChatSession;
                let resumeContextPending = false;

                if (isCustomRuntime && !transcriptFork) {
                    const continuationStrategy =
                        latestSession.continuationStrategy;
                    const launchFingerprint =
                        latestSession.runtimeLaunchFingerprint?.trim();
                    const runtimeSessionId = runtimeResumeSessionId;
                    if (!continuationStrategy || !launchFingerprint) {
                        set((state) => {
                            const current = state.sessionsById[sessionId];
                            if (!current) return state;
                            return {
                                sessionsById: {
                                    ...state.sessionsById,
                                    [sessionId]: upsertSessionStatusMessage(
                                        removeSessionMessage(
                                            {
                                                ...current,
                                                runtimeState: "transcript_only",
                                                isResumingSession: false,
                                                resumeReconnectFailed: false,
                                            },
                                            `status:${SAVED_CHAT_RECONNECTING_STATUS_EVENT_ID}`,
                                        ),
                                        createCustomRuntimeContinuationStatus(
                                            sessionId,
                                            CUSTOM_RUNTIME_NO_CONTINUATION_MESSAGE,
                                        ),
                                    ),
                                },
                            };
                        });
                        return null;
                    }

                    let confirmedLaunchFingerprint: string | null = null;
                    let continuationResult =
                        await aiContinueCustomRuntimeSession({
                            runtimeId: latestSession.runtimeId,
                            runtimeSessionId,
                            runtimeLaunchFingerprint: launchFingerprint,
                            continuationStrategy,
                            confirmedLaunchFingerprint,
                            vaultPath,
                            additionalRoots:
                                latestSession.additionalRoots ?? null,
                        });
                    while (
                        continuationResult.status ===
                        "confirmation_required"
                    ) {
                        const approved = await confirm(
                            continuationResult.message,
                            {
                                title: "Custom ACP runtime changed",
                                kind: "warning",
                                okLabel: "Continue",
                                cancelLabel: "Cancel",
                            },
                        );
                        if (!approved) {
                            set((state) => {
                                const current = state.sessionsById[sessionId];
                                if (!current) return state;
                                return {
                                    sessionsById: {
                                        ...state.sessionsById,
                                        [sessionId]: removeSessionMessage(
                                            {
                                                ...current,
                                                isResumingSession: false,
                                                resumeReconnectFailed: false,
                                            },
                                            `status:${SAVED_CHAT_RECONNECTING_STATUS_EVENT_ID}`,
                                        ),
                                    },
                                };
                            });
                            return null;
                        }
                        confirmedLaunchFingerprint =
                            continuationResult.launchFingerprint;
                        continuationResult =
                            await aiContinueCustomRuntimeSession({
                                runtimeId: latestSession.runtimeId,
                                runtimeSessionId,
                                runtimeLaunchFingerprint: launchFingerprint,
                                continuationStrategy,
                                confirmedLaunchFingerprint,
                                vaultPath,
                                additionalRoots:
                                    latestSession.additionalRoots ?? null,
                            });
                    }
                    if (continuationResult.status === "transcript_only") {
                        set((state) => {
                            const current = state.sessionsById[sessionId];
                            if (!current) return state;
                            return {
                                sessionsById: {
                                    ...state.sessionsById,
                                    [sessionId]: upsertSessionStatusMessage(
                                        removeSessionMessage(
                                            {
                                                ...current,
                                                runtimeState: "transcript_only",
                                                isResumingSession: false,
                                                resumeReconnectFailed: false,
                                            },
                                            `status:${SAVED_CHAT_RECONNECTING_STATUS_EVENT_ID}`,
                                        ),
                                        createCustomRuntimeContinuationStatus(
                                            sessionId,
                                            continuationResult.message,
                                        ),
                                    ),
                                },
                            };
                        });
                        return null;
                    }
                    resumedSession = continuationResult.session;
                } else if (supportsNativeResume) {
                    try {
                        resumedSession = await aiResumeRuntimeSession(
                            latestSession.runtimeId,
                            runtimeResumeSessionId,
                            vaultPath,
                            latestSession.additionalRoots ?? null,
                        );
                    } catch (nativeResumeError) {
                        const nativeResumeMessage = getAiErrorMessage(
                            nativeResumeError,
                            "Failed to reconnect the saved runtime session.",
                        );
                        logResumeRecovery("failed", {
                            resume_strategy: "native_load_session",
                            runtime_id: latestSession.runtimeId,
                            persisted_message_count:
                                getSessionPersistedMessageCount(latestSession),
                            loaded_persisted_message_start:
                                latestSession.loadedPersistedMessageStart ??
                                null,
                            resume_context_pending:
                                latestSession.resumeContextPending === true,
                            runtime_state_before: runtimeStateBefore,
                            runtime_state_after:
                                getSessionRuntimeStateForLog(latestSession),
                            error_code: getCanonicalConversationErrorCode(
                                nativeResumeMessage,
                                latestSession.runtimeId,
                            ),
                        });

                        const fullTranscriptLoaded =
                            await loadPersistedTranscript(sessionId, "full");
                        if (!fullTranscriptLoaded) {
                            throw new Error(
                                "Failed to load the full saved transcript after native resume failed.",
                            );
                        }

                        latestSession =
                            get().sessionsById[sessionId] ?? latestSession;
                        latestCatalog =
                            getRuntimeCatalogSnapshot(latestSession);
                        resumeStrategy = "transcript_prompt_injection";
                        logResumeRecovery("started", {
                            resume_strategy: resumeStrategy,
                            runtime_id: latestSession.runtimeId,
                            persisted_message_count:
                                getSessionPersistedMessageCount(latestSession),
                            loaded_persisted_message_start:
                                latestSession.loadedPersistedMessageStart ??
                                null,
                            resume_context_pending:
                                latestSession.resumeContextPending === true,
                            runtime_state_before: runtimeStateBefore,
                            runtime_state_after:
                                getSessionRuntimeStateForLog(latestSession),
                            error_code: getCanonicalConversationErrorCode(
                                nativeResumeMessage,
                                latestSession.runtimeId,
                            ),
                        });
                        const fallback = await createTranscriptResumeSession(
                                latestSession,
                                vaultPath,
                            );
                        resumedSession = fallback.resumedSession;
                        resumeContextPending = fallback.resumeContextPending;
                    }
                } else {
                    const fallback = await createTranscriptResumeSession(
                        latestSession,
                        vaultPath,
                    );
                    resumedSession = fallback.resumedSession;
                    resumeContextPending = fallback.resumeContextPending;
                }

                if (hasRuntimeCatalog(latestCatalog)) {
                    resumedSession = hydrateSessionCatalogFromSnapshot(
                        resumedSession,
                        latestCatalog,
                    );
                    saveRuntimeCatalogCache(
                        latestSession.runtimeId,
                        getRuntimeCatalogSnapshot(resumedSession),
                    );
                }

                const migratedSession = normalizeResumedSessionWorkCycle(
                    replaceSessionTranscript(
                        {
                            ...resumedSession,
                            historySessionId,
                            conversationBindings:
                                latestSession.conversationBindings,
                            parentSessionId:
                                resumedSession.parentSessionId ??
                                latestSession.parentSessionId ??
                                null,
                            messages: [],
                            attachments: latestSession.attachments,
                            additionalRoots:
                                resumedSession.additionalRoots ??
                                latestSession.additionalRoots ??
                                [],
                            // Discarded roots come fresh from the backend on
                            // each reconnect — never fall back to the previous
                            // session's stale set.
                            discardedAdditionalRoots:
                                resumedSession.discardedAdditionalRoots ?? [],
                            discardedRootsBannerDismissed: false,
                            effortsByModel:
                                resumedSession.effortsByModel ??
                                latestSession.effortsByModel ??
                                {},
                            isPersistedSession: false,
                            isResumingSession: false,
                            resumeReconnectFailed: false,
                            resumeContextPending,
                            runtimeState: "live",
                            persistedCreatedAt:
                                latestSession.persistedCreatedAt ?? null,
                            persistedUpdatedAt:
                                latestSession.persistedUpdatedAt ?? null,
                            persistedTitle:
                                latestSession.persistedTitle ?? null,
                            customTitle: latestSession.customTitle ?? null,
                            persistedPreview:
                                latestSession.persistedPreview ?? null,
                            persistedMessageCount:
                                getSessionPersistedMessageCount(latestSession),
                            loadedPersistedMessageStart:
                                latestSession.loadedPersistedMessageStart ?? 0,
                            isLoadingPersistedMessages: false,
                        },
                        getSessionTranscriptMessages(latestSession).filter(
                            (message) =>
                                !isTransientRecoveryStatusMessage(message),
                        ),
                    ),
                    latestSession.visibleWorkCycleId,
                );

                migrateSessionLocalState(sessionId, migratedSession);
                logResumeRecovery("succeeded", {
                    resume_strategy: resumeStrategy,
                    runtime_id: migratedSession.runtimeId,
                    persisted_message_count:
                        getSessionPersistedMessageCount(migratedSession),
                    loaded_persisted_message_start:
                        migratedSession.loadedPersistedMessageStart ?? null,
                    resume_context_pending:
                        migratedSession.resumeContextPending === true,
                    runtime_state_before: runtimeStateBefore,
                    runtime_state_after:
                        getSessionRuntimeStateForLog(migratedSession),
                });

                return migratedSession.sessionId;
            } catch (error) {
                const message = getAiErrorMessage(
                    error,
                    "Failed to resume the saved chat.",
                    (get().sessionsById[sessionId] ?? session).runtimeId,
                );
                const failedSession = get().sessionsById[sessionId] ?? session;
                logResumeRecovery("failed", {
                    resume_strategy: resumeStrategy,
                    runtime_id: failedSession.runtimeId,
                    persisted_message_count:
                        getSessionPersistedMessageCount(failedSession),
                    loaded_persisted_message_start:
                        failedSession.loadedPersistedMessageStart ?? null,
                    resume_context_pending:
                        failedSession.resumeContextPending === true,
                    runtime_state_before: getSessionRuntimeStateForLog(session),
                    runtime_state_after:
                        getSessionRuntimeStateForLog(failedSession),
                    error_code: getCanonicalConversationErrorCode(
                        message,
                        failedSession.runtimeId,
                    ),
                });
                set((state) => {
                    const current = state.sessionsById[sessionId];
                    if (!current) return state;
                    return {
                        sessionsById: {
                            ...state.sessionsById,
                            [sessionId]: {
                                ...current,
                                isResumingSession: false,
                                resumeReconnectFailed: true,
                            },
                        },
                    };
                });
                get().applySessionError({
                    session_id: sessionId,
                    message: getSavedChatReconnectFailureMessage(message),
                });
                if (
                    isAuthenticationErrorMessage(
                        message,
                        failedSession.runtimeId,
                    )
                ) {
                    await get().refreshSetupStatus(
                        get().sessionsById[sessionId]?.runtimeId,
                    );
                }
                return null;
            }
        },

        loadSession: async (sessionId) => {
            const existing = get().sessionsById[sessionId];
            if (existing) {
                set((state) => ({
                    activeSessionId: sessionId,
                    selectedRuntimeId:
                        state.sessionsById[sessionId]?.runtimeId ??
                        state.selectedRuntimeId,
                    sessionOrder: ensureSessionInOrder(
                        state.sessionOrder,
                        sessionId,
                    ),
                }));
                if (existing.isPendingSessionCreation) {
                    return;
                }
                if (!isLiveRuntimeSession(existing)) {
                    if (existing.runtimeState !== "transcript_only") {
                        await get().resumeSession(sessionId);
                    } else {
                        await get().ensureSessionTranscriptLoaded(
                            sessionId,
                            "latest",
                        );
                    }
                    return;
                }

                await ensureSessionAgentCatalogLoaded(sessionId);
                await get().ensureSessionTranscriptLoaded(sessionId, "latest");
                return;
            }

            const persistedHistorySessionId =
                getPersistedHistorySessionId(sessionId);
            if (persistedHistorySessionId) {
                const vaultPath = useVaultStore.getState().vaultPath;
                const persisted = getPersistedHistoryFromCache(
                    vaultPath,
                    persistedHistorySessionId,
                );
                if (persisted) {
                    const restored = createPersistedSession(
                        { ...persisted, messages: [] },
                        get().runtimes,
                        vaultPath,
                    );
                    if (restored) {
                        get().upsertSession(restored, true);
                        if (restored.runtimeState !== "transcript_only") {
                            await get().resumeSession(restored.sessionId);
                        } else {
                            await get().ensureSessionTranscriptLoaded(
                                restored.sessionId,
                                "latest",
                            );
                        }
                        return;
                    }
                }

                get().applySessionError({
                    session_id: sessionId,
                    message:
                        "Saved chat history is still loading. Try reopening the chat in a moment.",
                });
                return;
            }

            try {
                const session = await aiLoadSession(sessionId);
                get().upsertSession(session, true);
            } catch (error) {
                const fallbackHistorySessionId =
                    getWorkspaceHistorySessionIdForSession(sessionId);
                const vaultPath = useVaultStore.getState().vaultPath;
                const persisted = fallbackHistorySessionId
                    ? getPersistedHistoryFromCache(
                          vaultPath,
                          fallbackHistorySessionId,
                      )
                    : null;
                const restored = persisted
                    ? createPersistedSession(
                          { ...persisted, messages: [] },
                          get().runtimes,
                          vaultPath,
                      )
                    : null;

                if (restored) {
                    get().upsertSession(restored, true);
                    useChatTabsStore
                        .getState()
                        .replaceSessionId(
                            sessionId,
                            restored.sessionId,
                            restored.historySessionId,
                            restored.runtimeId,
                        );
                    useEditorStore
                        .getState()
                        .replaceAiSessionId(
                            sessionId,
                            restored.sessionId,
                            restored.historySessionId,
                        );
                    if (restored.runtimeState !== "transcript_only") {
                        await get().resumeSession(restored.sessionId);
                    } else {
                        await get().ensureSessionTranscriptLoaded(
                            restored.sessionId,
                            "latest",
                        );
                    }
                    return;
                }

                get().applySessionError({
                    session_id: sessionId,
                    message: getAiErrorMessage(
                        error,
                        "Failed to load the session.",
                    ),
                });
                if (
                    get().sessionInventoryLoaded &&
                    isAiHistoryInventoryComplete(get()) &&
                    !get().sessionsById[sessionId]
                ) {
                    useChatTabsStore.getState().removeTabsForSession(sessionId);
                }
            }
        },

        setModel: async (modelId, sessionId) => {
            await applyAgentConfigMutation({
                requestedSessionId: sessionId,
                change: { kind: "model", value: modelId },
                applyLocal: (session) =>
                    applyLocalModelSelection(session, modelId),
                applyRemote: async (session) => {
                    const blockedMessage = getBlockedGrokModelSwitchMessage(
                        session,
                        modelId,
                    );
                    if (blockedMessage) {
                        throw new Error(blockedMessage);
                    }

                    const modelConfig = getModelConfigOption(session);
                    return modelConfig &&
                        modelConfig.options.some(
                            (option) => option.value === modelId,
                        )
                        ? aiSetConfigOption(
                              session.sessionId,
                              modelConfig.id,
                              modelId,
                          )
                        : aiSetModel(session.sessionId, modelId);
                },
                persistPreference: () => persistModelPreference(modelId),
                errorMessage: "Failed to update the model.",
            });
        },

        setMode: async (modeId, sessionId) => {
            await applyAgentConfigMutation({
                requestedSessionId: sessionId,
                change: { kind: "mode", value: modeId },
                applyLocal: (session) =>
                    applyLocalModeSelection(session, modeId),
                applyRemote: (session) => aiSetMode(session.sessionId, modeId),
                persistPreference: () => persistModePreference(modeId),
                errorMessage: "Failed to update the mode.",
            });
        },

        setConfigOption: async (optionId, value, sessionId) => {
            await applyAgentConfigMutation({
                requestedSessionId: sessionId,
                change: { kind: "config", optionId, value },
                applyLocal: (session) =>
                    applyLocalConfigOptionSelection(session, optionId, value),
                applyRemote: (session) => {
                    const blockedMessage =
                        optionId === "model"
                            ? getBlockedGrokModelSwitchMessage(session, value)
                            : null;
                    if (blockedMessage) {
                        throw new Error(blockedMessage);
                    }

                    return aiSetConfigOption(
                        session.sessionId,
                        optionId,
                        value,
                    );
                },
                persistPreference: () =>
                    persistConfigOptionSelectionPreference(optionId, value),
                errorMessage: "Failed to update the session option.",
            });
        },

        setComposerParts: (parts, sessionId) => {
            const resolvedSessionId = sessionId ?? get().activeSessionId;
            if (!resolvedSessionId) return;
            set((state) => {
                const normalizedParts =
                    normalizeScreenshotPartTimestamps(parts);
                const session = state.sessionsById[resolvedSessionId];
                const mentionIds = new Set(
                    normalizedParts
                        .filter(
                            (
                                p,
                            ): p is Extract<
                                AIComposerPart,
                                { type: "mention" }
                            > => p.type === "mention",
                        )
                        .map((p) => p.noteId),
                );
                const folderPaths = new Set(
                    normalizedParts
                        .filter(
                            (
                                p,
                            ): p is Extract<
                                AIComposerPart,
                                { type: "folder_mention" }
                            > => p.type === "folder_mention",
                        )
                        .map((p) => p.folderPath),
                );
                const fileMentionPaths = new Set(
                    normalizedParts
                        .filter(
                            (
                                p,
                            ): p is Extract<
                                AIComposerPart,
                                { type: "file_mention" }
                            > => p.type === "file_mention",
                        )
                        .map((p) => p.path),
                );

                const prunedAttachments = session
                    ? session.attachments.filter((a) => {
                          if (a.type === "note")
                              return mentionIds.has(a.noteId!);
                          if (a.type === "file" && a.path)
                              return fileMentionPaths.has(a.path);
                          if (a.type === "folder")
                              return folderPaths.has(a.noteId!);
                          return true;
                      })
                    : [];

                return {
                    composerPartsBySessionId: {
                        ...state.composerPartsBySessionId,
                        [resolvedSessionId]: normalizedParts,
                    },
                    ...(session &&
                    prunedAttachments.length !== session.attachments.length
                        ? {
                              sessionsById: {
                                  ...state.sessionsById,
                                  [resolvedSessionId]: {
                                      ...session,
                                      attachments: prunedAttachments,
                                  },
                              },
                          }
                        : {}),
                };
            });
        },

        prepareConversationTurnCatalog: async (conversationId, selection) => {
            const requestKey = getPreparedTurnCatalogKey(selection);
            const pending =
                _pendingTurnCatalogSelectionByConversationId.get(
                    conversationId,
                );
            const prepared =
                get().preparedTurnCatalogByConversationId[conversationId];
            if (
                (prepared &&
                    getPreparedTurnCatalogKey(prepared) === requestKey) ||
                (pending && conversationSelectionsEqual(pending, selection))
            ) {
                return;
            }

            const state = get();
            const runtime = state.runtimes.find(
                (candidate) => candidate.runtime.id === selection.runtimeId,
            );
            if (
                !runtime?.runtime.capabilities.includes("create_session")
            ) {
                return;
            }
            const sessionId =
                state.sessionIdByConversationId[conversationId] ??
                resolveLegacySessionId(state, conversationId);
            const sourceSession = sessionId
                ? state.sessionsById[sessionId]
                : null;
            if (!sourceSession) {
                return;
            }
            if (
                selection.runtimeId !== sourceSession.runtimeId &&
                hasConversationHistory(sourceSession)
            ) {
                return;
            }

            // Object identity also distinguishes A -> B -> A requests. An old
            // A response must never publish over a newer request for A.
            const pendingSelection = {
                ...selection,
                options: { ...selection.options },
            };
            _pendingTurnCatalogSelectionByConversationId.set(
                conversationId,
                pendingSelection,
            );
            let probeSessionId: string | null = null;
            try {
                const vaultPath =
                    sourceSession.vaultPath ??
                    useVaultStore.getState().vaultPath ??
                    null;
                const probeSession = await aiCreateSession(
                    selection.runtimeId,
                    vaultPath,
                    sourceSession.additionalRoots ?? [],
                );
                probeSessionId = probeSession.sessionId;
                _turnCatalogProbeSessionIds.add(probeSessionId);
                const discoveredSelection =
                    resolveDiscoveredConversationSelection(
                        runtime,
                        probeSession,
                        selection,
                    );
                // Configure the probe exactly like the eventual turn. Several
                // ACPs reveal reasoning and service-tier options only after the
                // target model has been selected. Bootstrap descriptor values
                // are resolved from the live catalog first, so a synthetic
                // `auto` model cannot prevent discovery from completing.
                const configured = await configureConversationTurnSession(
                    probeSession,
                    discoveredSelection,
                    inheritedConversationOptions(sourceSession, runtime),
                );
                const configuredSession = configured.session;
                const resolvedSelection = configured.selection;

                if (
                    _pendingTurnCatalogSelectionByConversationId.get(
                        conversationId,
                    ) !== pendingSelection
                ) {
                    // A newer selection won the race; never publish stale
                    // options from the superseded probe.
                    return;
                }
                set((currentState) => ({
                    runtimes: hydrateRuntimesFromSessions(
                        currentState.runtimes,
                        [configuredSession],
                    ),
                }));

                let currentConversation =
                    get().conversationsById[conversationId];
                if (
                    !currentConversation ||
                    !conversationSelectionsEqual(
                        currentConversation.preferredSelection,
                        selection,
                    )
                ) {
                    // Provider previews still warm the shared runtime catalog,
                    // but must not change this conversation's staged choice.
                    return;
                }

                if (
                    !conversationSelectionsEqual(selection, resolvedSelection)
                ) {
                    get().setConversationTurnSelection(
                        conversationId,
                        resolvedSelection,
                    );
                    currentConversation =
                        get().conversationsById[conversationId];
                    if (
                        !currentConversation ||
                        !conversationSelectionsEqual(
                            currentConversation.preferredSelection,
                            resolvedSelection,
                        )
                    ) {
                        return;
                    }
                }

                set((currentState) => ({
                    preparedTurnCatalogByConversationId: {
                        ...currentState.preparedTurnCatalogByConversationId,
                        [conversationId]: {
                            runtimeId: resolvedSelection.runtimeId,
                            modelId: resolvedSelection.modelId,
                            sourceSessionCatalogKey:
                                getSessionCatalogKey(sourceSession),
                            models: configuredSession.models,
                            modes: configuredSession.modes,
                            configOptions: configuredSession.configOptions,
                            effortsByModel:
                                configuredSession.effortsByModel ?? {},
                        },
                    },
                }));
            } catch (error) {
                logWarn(
                    "chat-store",
                    `Failed to prepare turn catalog for ${selection.runtimeId}`,
                    error,
                );
            } finally {
                if (probeSessionId) {
                    await aiDeleteRuntimeSession(probeSessionId).catch(
                        () => {},
                    );
                    const sessionIdToRemove = probeSessionId;
                    // The event bridge normally ignores probe sessions, but a
                    // hot reload can race with creation. Remove any leaked
                    // compatibility projection defensively after cleanup.
                    set((currentState) => {
                        if (!currentState.sessionsById[sessionIdToRemove]) {
                            return currentState;
                        }
                        const sessionsById = {
                            ...currentState.sessionsById,
                        };
                        delete sessionsById[sessionIdToRemove];
                        return {
                            sessionsById,
                            sessionOrder: currentState.sessionOrder.filter(
                                (sessionId) =>
                                    sessionId !== sessionIdToRemove,
                            ),
                            activeSessionId:
                                currentState.activeSessionId ===
                                sessionIdToRemove
                                    ? sourceSession.sessionId
                                    : currentState.activeSessionId,
                            lastFocusedSessionId:
                                currentState.lastFocusedSessionId ===
                                sessionIdToRemove
                                    ? sourceSession.sessionId
                                    : currentState.lastFocusedSessionId,
                        };
                    });
                    _turnCatalogProbeSessionIds.delete(probeSessionId);
                }
                if (
                    _pendingTurnCatalogSelectionByConversationId.get(
                        conversationId,
                    ) === pendingSelection
                ) {
                    _pendingTurnCatalogSelectionByConversationId.delete(
                        conversationId,
                    );
                }
            }
        },

        setConversationTurnSelection: (conversationId, selection) => {
            const state = get();
            const sessionId =
                state.sessionIdByConversationId[conversationId] ??
                resolveLegacySessionId(state, conversationId);
            if (!sessionId) return;

            let changed = false;
            set((currentState) => {
                const session = currentState.sessionsById[sessionId];
                const conversation =
                    currentState.conversationsById[conversationId];
                const runtime = currentState.runtimes.find(
                    (candidate) =>
                        candidate.runtime.id === selection.runtimeId,
                );
                if (!session || !conversation || !runtime) {
                    return currentState;
                }

                const activeBinding = conversation.activeBindingId
                    ? currentState.bindingsById[conversation.activeBindingId]
                    : null;
                const activeRuntimeId =
                    activeBinding?.runtimeId ?? session.runtimeId;
                const initialProviderChanged =
                    activeRuntimeId !== selection.runtimeId;
                const setupStatus =
                    currentState.setupStatusByRuntimeId[selection.runtimeId];
                if (
                    isClaudeTerminalRuntimeId(selection.runtimeId) ||
                    (initialProviderChanged &&
                        (getConversationProviderSelectionBlocker(
                            conversation,
                            {
                                hasQueuedMessages:
                                    (currentState.queuedMessagesBySessionId[
                                        sessionId
                                    ]?.length ?? 0) > 0 ||
                                    currentState.activeQueuedMessageBySessionId[
                                        sessionId
                                    ] != null,
                            },
                        ) != null ||
                            (setupStatus != null &&
                                !isRuntimeSetupReady(setupStatus))))
                ) {
                    return currentState;
                }

                const bindings =
                    updateConversationBindingsFromLegacySession(session);
                const previous = bindings.preferredSelection;
                const preparedCatalog =
                    currentState.preparedTurnCatalogByConversationId[
                        conversationId
                    ];
                const clearPreparedCatalog =
                    preparedCatalog != null &&
                    getPreparedTurnCatalogKey(preparedCatalog) !==
                        getPreparedTurnCatalogKey(selection);
                // Preserve the catalog when only effort/tier values change;
                // invalidate it only when provider or model changes.
                const optionKeys = new Set([
                    ...Object.keys(previous.options),
                    ...Object.keys(selection.options),
                ]);
                if (
                    previous.runtimeId === selection.runtimeId &&
                    previous.modelId === selection.modelId &&
                    previous.modeId === selection.modeId &&
                    [...optionKeys].every(
                        (key) =>
                            previous.options[key] === selection.options[key],
                    )
                ) {
                    return currentState;
                }

                changed = true;
                return {
                    sessionsById: {
                        ...currentState.sessionsById,
                        [sessionId]: {
                            ...session,
                            conversationBindings: {
                                ...bindings,
                                revision: bindings.revision + 1,
                                preferredSelection: {
                                    ...selection,
                                    options: { ...selection.options },
                                },
                            },
                        },
                    },
                    ...(clearPreparedCatalog
                        ? {
                              preparedTurnCatalogByConversationId:
                                  removeSessionMapEntry(
                                      currentState.preparedTurnCatalogByConversationId,
                                      conversationId,
                                  ),
                          }
                        : {}),
                };
            });
            if (changed) persistCurrentSession(sessionId);
        },

        enqueueMessage: (sessionId, item) =>
            set((state) => ({
                queuedMessagesBySessionId: {
                    ...state.queuedMessagesBySessionId,
                    [sessionId]: [
                        ...(
                            state.queuedMessagesBySessionId[sessionId] ?? []
                        ).filter((queuedItem) => queuedItem.id !== item.id),
                        item,
                    ],
                },
                sessionOrder: ensureSessionInOrder(state.sessionOrder, sessionId),
            })),

        removeQueuedMessage: (sessionId, messageId) => {
            let removed = false;
            let removedItem: QueuedChatMessage | undefined;
            set((state) => {
                const queue = state.queuedMessagesBySessionId[sessionId];
                if (!queue) return state;

                const nextQueue = queue.filter((item) => item.id !== messageId);
                if (nextQueue.length === queue.length) {
                    return state;
                }
                removed = true;
                removedItem = queue.find((item) => item.id === messageId);

                return {
                    queuedMessagesBySessionId: cleanupQueuedMessagesBySessionId(
                        state.queuedMessagesBySessionId,
                        sessionId,
                        nextQueue,
                    ),
                };
            });
            releaseDraftAttachmentsOwnedBy(removedItem);

            if (
                removed &&
                get().sessionsById[sessionId]?.status === "idle" &&
                !get().queuedMessageEditBySessionId[sessionId]
            ) {
                void get().tryDrainQueue(sessionId);
            }
        },

        markQueuedMessageStatus: (sessionId, messageId, status) =>
            set((state) => {
                const nextQueuedMessagesBySessionId = updateQueuedMessage(
                    state.queuedMessagesBySessionId,
                    sessionId,
                    messageId,
                    (item) => ({ ...item, status }),
                );
                return nextQueuedMessagesBySessionId ===
                    state.queuedMessagesBySessionId
                    ? state
                    : {
                          queuedMessagesBySessionId:
                              nextQueuedMessagesBySessionId,
                      };
            }),

        clearSessionQueue: (sessionId) => {
            _queueDrainLocks.delete(sessionId);
            const previousState = get();
            const releasedOwners = [
                previousState.queuedMessagesBySessionId[sessionId],
                previousState.queuedMessageEditBySessionId[sessionId],
                previousState.activeQueuedMessageBySessionId[sessionId],
                previousState.pausedQueueBySessionId[sessionId],
            ];
            set((state) => {
                const hasQueuedState =
                    sessionId in state.queuedMessagesBySessionId ||
                    sessionId in state.queuedMessageEditBySessionId ||
                    sessionId in state.activeQueuedMessageBySessionId ||
                    sessionId in state.pausedQueueBySessionId;
                if (!hasQueuedState) {
                    return state;
                }

                const nextQueuedMessageEditBySessionId = {
                    ...state.queuedMessageEditBySessionId,
                };
                delete nextQueuedMessageEditBySessionId[sessionId];

                return {
                    queuedMessagesBySessionId: cleanupQueuedMessagesBySessionId(
                        state.queuedMessagesBySessionId,
                        sessionId,
                        [],
                    ),
                    queuedMessageEditBySessionId:
                        nextQueuedMessageEditBySessionId,
                    activeQueuedMessageBySessionId:
                        cleanupDeferredQueuedMessagesBySessionId(
                            state.activeQueuedMessageBySessionId,
                            sessionId,
                            null,
                        ),
                    pausedQueueBySessionId: cleanupPausedQueueBySessionId(
                        state.pausedQueueBySessionId,
                        sessionId,
                        null,
                    ),
                };
            });
            releaseDraftAttachmentsOwnedBy(releasedOwners);
        },

        editQueuedMessage: (sessionId, messageId) =>
            set((state) => {
                if (state.queuedMessageEditBySessionId[sessionId]) {
                    return state;
                }

                const session = state.sessionsById[sessionId];
                const queue = state.queuedMessagesBySessionId[sessionId];
                if (!session || !queue) return state;

                const originalIndex = queue.findIndex(
                    (item) => item.id === messageId,
                );
                const queuedItem =
                    originalIndex >= 0 ? queue[originalIndex] : undefined;
                if (!queuedItem || queuedItem.status === "sending") {
                    return state;
                }

                const nextQueue = queue.filter((item) => item.id !== messageId);
                return {
                    sessionsById: {
                        ...state.sessionsById,
                        [sessionId]: {
                            ...session,
                            attachments:
                                getQueuedMessageContextAttachments(queuedItem),
                        },
                    },
                    composerPartsBySessionId: {
                        ...state.composerPartsBySessionId,
                        [sessionId]: cloneComposerParts(
                            queuedItem.composerParts,
                        ),
                    },
                    queuedMessagesBySessionId: cleanupQueuedMessagesBySessionId(
                        state.queuedMessagesBySessionId,
                        sessionId,
                        nextQueue,
                    ),
                    queuedMessageEditBySessionId: {
                        ...state.queuedMessageEditBySessionId,
                        [sessionId]: {
                            item: queuedItem,
                            originalIndex,
                            previousItemId:
                                originalIndex > 0
                                    ? (queue[originalIndex - 1]?.id ?? null)
                                    : null,
                            nextItemId: queue[originalIndex + 1]?.id ?? null,
                            previousComposerParts: cloneComposerParts(
                                state.composerPartsBySessionId[sessionId] ??
                                    createEmptyComposerParts(),
                            ),
                            previousAttachments:
                                session.attachments.map(cloneAttachment),
                        },
                    },
                };
            }),

        cancelQueuedMessageEdit: (sessionId) => {
            let shouldDrainQueue = false;
            const stateBeforeCancel = get();
            const releasedOwners = [
                stateBeforeCancel.queuedMessageEditBySessionId[sessionId],
                stateBeforeCancel.composerPartsBySessionId[sessionId],
            ];
            set((state) => {
                const finalizedEdit = finalizeQueuedMessageEditState(
                    state,
                    sessionId,
                    state.queuedMessageEditBySessionId[sessionId]?.item,
                );
                if (!finalizedEdit) {
                    return state;
                }
                shouldDrainQueue = finalizedEdit.nextSession.status === "idle";

                return {
                    sessionsById: {
                        ...state.sessionsById,
                        [sessionId]: finalizedEdit.nextSession,
                    },
                    composerPartsBySessionId:
                        finalizedEdit.nextComposerPartsBySessionId,
                    queuedMessagesBySessionId:
                        finalizedEdit.nextQueuedMessagesBySessionId,
                    queuedMessageEditBySessionId:
                        finalizedEdit.nextQueuedMessageEditBySessionId,
                };
            });
            releaseDraftAttachmentsOwnedBy(releasedOwners);

            if (shouldDrainQueue) {
                void get().tryDrainQueue(sessionId);
            }
        },

        startConversationTurn: async (conversationId, selection) => {
            const state = get();
            const sessionId =
                state.sessionIdByConversationId[conversationId] ??
                resolveLegacySessionId(state, conversationId);
            const session = sessionId
                ? state.sessionsById[sessionId]
                : undefined;
            const conversation = state.conversationsById[conversationId];
            if (!sessionId || !session || !conversation) return;

            const activeBinding = conversation.activeBindingId
                ? state.bindingsById[conversation.activeBindingId]
                : null;
            const activeRuntimeId =
                activeBinding?.runtimeId ?? session.runtimeId;
            const initialProviderChanged =
                activeRuntimeId !== selection.runtimeId;
            if (initialProviderChanged) {
                const blocker = getConversationProviderSelectionBlocker(
                    conversation,
                    {
                        hasQueuedMessages:
                            (state.queuedMessagesBySessionId[sessionId]
                                ?.length ?? 0) > 0 ||
                            state.activeQueuedMessageBySessionId[sessionId] !=
                                null,
                    },
                );
                const runtime = state.runtimes.find(
                    (candidate) =>
                        candidate.runtime.id === selection.runtimeId,
                );
                const setupStatus =
                    state.setupStatusByRuntimeId[selection.runtimeId];
                if (
                    blocker ||
                    !runtime ||
                    isClaudeTerminalRuntimeId(selection.runtimeId) ||
                    (setupStatus != null &&
                        !isRuntimeSetupReady(setupStatus))
                ) {
                    return;
                }
            }

            const pendingSelection = {
                ...selection,
                options: { ...selection.options },
            };
            _pendingTurnSelectionByConversationId.set(
                conversationId,
                pendingSelection,
            );
            try {
                await get().sendMessage(sessionId);
            } finally {
                const pending =
                    _pendingTurnSelectionByConversationId.get(conversationId);
                if (pending === pendingSelection) {
                    _pendingTurnSelectionByConversationId.delete(
                        conversationId,
                    );
                }
            }
        },

        sendMessage: async (sessionId) => {
            let resolvedSessionId = sessionId ?? get().activeSessionId;
            if (!resolvedSessionId) return;

            let { sessionsById, composerPartsBySessionId } = get();
            let session = sessionsById[resolvedSessionId];
            if (!session || session.isResumingSession) {
                return;
            }

            if (cannotPromptSession(session)) {
                return;
            }

            const conversationId =
                resolveConversationId(get(), resolvedSessionId) ??
                session.historySessionId;
            const requestedSelection =
                _pendingTurnSelectionByConversationId.get(conversationId) ??
                updateConversationBindingsFromLegacySession(session)
                    .preferredSelection;
            const selection =
                requestedSelection.runtimeId !== session.runtimeId &&
                hasConversationHistory(session)
                    ? getConversationSelection(session)
                    : requestedSelection;
            const initialProviderChanged =
                selection.runtimeId !== session.runtimeId;

            if (
                (!initialProviderChanged && !isLiveRuntimeSession(session)) ||
                (!initialProviderChanged &&
                    needsFullResumeContextTranscript(session))
            ) {
                const preparedSessionId =
                    await prepareSessionForPromptBuild(resolvedSessionId);
                if (!preparedSessionId) {
                    return;
                }
                resolvedSessionId = preparedSessionId;
                ({ sessionsById, composerPartsBySessionId } = get());
                session = sessionsById[resolvedSessionId];
                if (!session || session.isResumingSession) {
                    return;
                }
            }

            const composerParts =
                composerPartsBySessionId[resolvedSessionId] ??
                createEmptyComposerParts();
            const queuedItem = buildQueuedMessage(
                session,
                composerParts,
                selection,
            );
            if (!queuedItem) return;

            // Archive is organization state: a valid new message reactivates
            // the conversation, including after a persisted session is rebound.
            const archiveRoot = getArchiveRoot(session, get().sessionsById);
            const archive = useArchivedChatsStore.getState();
            for (const identity of new Set([getArchiveIdentity(archiveRoot), archiveRoot.sessionId])) {
                if (archive.isArchived(identity)) archive.unarchive(identity);
            }

            const pendingStop = _pendingStopBySessionId.get(resolvedSessionId);

            const queuedMessageEdit =
                get().queuedMessageEditBySessionId[resolvedSessionId];
            if (queuedMessageEdit) {
                const updatedQueuedItem: QueuedChatMessage = {
                    ...queuedMessageEdit.item,
                    ...queuedItem,
                    id: queuedMessageEdit.item.id,
                    status: "queued",
                    optimisticMessageId: undefined,
                };
                const releasedEditDraftIds = collectDraftAttachmentIds(
                    queuedMessageEdit,
                );
                for (const retainedDraftId of collectDraftAttachmentIds(
                    updatedQueuedItem,
                )) {
                    releasedEditDraftIds.delete(retainedDraftId);
                }
                const shouldDeferUntilStop = Boolean(pendingStop);
                const shouldRequeueEditedMessage =
                    !shouldDeferUntilStop && isSessionBusy(session);

                set((state) => {
                    const finalizedEdit = finalizeQueuedMessageEditState(
                        state,
                        resolvedSessionId,
                        shouldRequeueEditedMessage
                            ? updatedQueuedItem
                            : undefined,
                    );
                    if (!finalizedEdit) {
                        return state;
                    }

                    return {
                        sessionsById: {
                            ...state.sessionsById,
                            [resolvedSessionId]: finalizedEdit.nextSession,
                        },
                        composerPartsBySessionId:
                            finalizedEdit.nextComposerPartsBySessionId,
                        queuedMessagesBySessionId:
                            finalizedEdit.nextQueuedMessagesBySessionId,
                        queuedMessageEditBySessionId:
                            finalizedEdit.nextQueuedMessageEditBySessionId,
                        sessionOrder: ensureSessionInOrder(
                            state.sessionOrder,
                            resolvedSessionId,
                        ),
                    };
                });
                releaseDraftAttachmentsIfUnreferenced(releasedEditDraftIds);

                if (shouldRequeueEditedMessage) {
                    return;
                }

                if (shouldDeferUntilStop && pendingStop) {
                    const queued = queuePendingInterruptedSend(
                        resolvedSessionId,
                        {
                            item: updatedQueuedItem,
                            preserveComposerState: true,
                            preflightFailureRecovery: {
                                kind: "queued_edit",
                                editState: queuedMessageEdit,
                                editedItem: updatedQueuedItem,
                            },
                        },
                    );
                    if (queued) {
                        void pendingStop.finally(() => {
                            void flushPendingInterruptedSend(resolvedSessionId);
                        });
                    }
                    return;
                }

                if (get().pausedQueueBySessionId[resolvedSessionId]) {
                    releasePausedQueueForManualSend(resolvedSessionId);
                }
                await dispatchMessage(
                    resolvedSessionId,
                    updatedQueuedItem,
                    "immediate",
                    {
                        preserveComposerState: true,
                        preflightFailureRecovery: {
                            kind: "queued_edit",
                            editState: queuedMessageEdit,
                            editedItem: updatedQueuedItem,
                        },
                    },
                );
                return;
            }

            if (pendingStop) {
                const queued = queuePendingInterruptedSend(resolvedSessionId, {
                    item: queuedItem,
                    composerSnapshotAlreadyTaken: true,
                });
                if (queued) {
                    void pendingStop.finally(() => {
                        void flushPendingInterruptedSend(resolvedSessionId);
                    });
                }
                return;
            }

            healIdleQueuedState(resolvedSessionId);
            const stabilizedSession = get().sessionsById[resolvedSessionId];
            if (!stabilizedSession || stabilizedSession.isResumingSession) {
                return;
            }

            if (isSessionBusy(stabilizedSession)) {
                get().enqueueMessage(resolvedSessionId, queuedItem);
                set((state) => {
                    const targetSession = state.sessionsById[resolvedSessionId];
                    if (!targetSession) return state;
                    return {
                        sessionsById: {
                            ...state.sessionsById,
                            [resolvedSessionId]: {
                                ...targetSession,
                                attachments: [],
                            },
                        },
                        composerPartsBySessionId: {
                            ...state.composerPartsBySessionId,
                            [resolvedSessionId]: createEmptyComposerParts(),
                        },
                    };
                });
                return;
            }

            const preflightOwnership = acquireComposerPreflightOwnership(
                resolvedSessionId,
                queuedItem,
                true,
            );
            if (!preflightOwnership) {
                return;
            }

            if (get().pausedQueueBySessionId[resolvedSessionId]) {
                releasePausedQueueForManualSend(resolvedSessionId);
            }
            await dispatchMessage(resolvedSessionId, queuedItem, "immediate", {
                preflightOwnership,
            });
        },

        retryQueuedMessage: async (sessionId, messageId) => {
            await stabilizeQueueSession(sessionId);
            if (get().queuedMessageEditBySessionId[sessionId]) {
                return;
            }

            get().markQueuedMessageStatus(sessionId, messageId, "queued");

            const session = get().sessionsById[sessionId];
            if (
                !session ||
                session.isResumingSession ||
                isSessionBusy(session)
            ) {
                return;
            }

            const nextItem = get().queuedMessagesBySessionId[sessionId]?.find(
                (item) => item.status === "queued",
            );
            if (!nextItem || nextItem.id !== messageId) {
                return;
            }

            if (session.status === "idle") {
                await get().tryDrainQueue(sessionId);
                return;
            }

            if (_queueDrainLocks.has(sessionId)) {
                return;
            }

            _queueDrainLocks.add(sessionId);
            try {
                await dispatchMessage(sessionId, nextItem, "queue");
            } finally {
                _queueDrainLocks.delete(sessionId);
            }
        },

        sendQueuedMessageNow: async (sessionId, messageId) => {
            await stabilizeQueueSession(sessionId);
            if (get().queuedMessageEditBySessionId[sessionId]) {
                return;
            }

            const currentSession = get().sessionsById[sessionId];
            const queuedItem = get().queuedMessagesBySessionId[sessionId]?.find(
                (item) => item.id === messageId,
            );
            if (
                !currentSession ||
                !queuedItem ||
                queuedItem.status === "sending" ||
                cannotPromptSession(currentSession)
            ) {
                return;
            }

            if (_queueDrainLocks.has(sessionId)) {
                return;
            }

            _queueDrainLocks.add(sessionId);
            try {
                if (isSessionBusy(currentSession)) {
                    await get().stopStreaming(sessionId);
                    await stabilizeQueueSession(sessionId);
                }

                const nextSession = get().sessionsById[sessionId];
                if (
                    !nextSession ||
                    nextSession.isResumingSession ||
                    isSessionBusy(nextSession)
                ) {
                    return;
                }

                if (get().pausedQueueBySessionId[sessionId]) {
                    releasePausedQueueForManualSend(sessionId);
                }

                const sendNow = takeQueuedMessage(sessionId, messageId);
                if (!sendNow) {
                    return;
                }
                await dispatchMessage(sessionId, sendNow.item, "immediate", {
                    preflightFailureRecovery: {
                        kind: "queued_item",
                        deferredMessage: sendNow,
                    },
                });
            } finally {
                _queueDrainLocks.delete(sessionId);
            }
        },

        tryDrainQueue: async (sessionId) => {
            await stabilizeQueueSession(sessionId);
            const session = get().sessionsById[sessionId];
            if (
                !session ||
                session.status !== "idle" ||
                session.isResumingSession ||
                cannotPromptSession(session) ||
                Boolean(get().queuedMessageEditBySessionId[sessionId]) ||
                Boolean(get().pausedQueueBySessionId[sessionId])
            ) {
                return;
            }

            if (_queueDrainLocks.has(sessionId)) {
                return;
            }

            const nextItem = get().queuedMessagesBySessionId[sessionId]?.find(
                (item) => item.status === "queued",
            );
            if (!nextItem) {
                return;
            }

            _queueDrainLocks.add(sessionId);
            try {
                await dispatchMessage(sessionId, nextItem, "queue");
            } finally {
                _queueDrainLocks.delete(sessionId);
            }
        },

        stopStreaming: async (sessionId) => {
            const resolvedSessionId = sessionId ?? get().activeSessionId;
            if (!resolvedSessionId) return;
            const targetSession = get().sessionsById[resolvedSessionId];
            if (!targetSession || !isLiveRuntimeSession(targetSession)) {
                return;
            }

            if (targetSession.runtimeId === "codex-acp" && targetSession.parentSessionId) {
                if (!targetSession.canCancelSubagent || isClosedSubagentSession(targetSession) ||
                    (targetSession.subagentState !== "running" && targetSession.subagentState !== "requires_action")) {
                    return;
                }
                // Cancellation is a notification. The child's next state update
                // determines when the foreground work has actually stopped.
                try {
                    await aiCancelTurn(resolvedSessionId);
                } catch (error) {
                    get().applySessionError({
                        session_id: resolvedSessionId,
                        message: getAiErrorMessage(error, "Failed to stop the subagent."),
                    });
                }
                return;
            }

            const existingPendingStop =
                _pendingStopBySessionId.get(resolvedSessionId);
            if (existingPendingStop) {
                await existingPendingStop;
                return;
            }

            let stopPromise: Promise<void> | null = null;
            stopPromise = (async () => {
                clearStaleStreamingCheck(resolvedSessionId);
                clearBufferedDeltasForSession(resolvedSessionId);
                markSessionStopping(resolvedSessionId);
                const activeQueuedMessage =
                    get().activeQueuedMessageBySessionId[resolvedSessionId] ??
                    null;
                const shouldPauseQueue =
                    activeQueuedMessage != null ||
                    (get().queuedMessagesBySessionId[resolvedSessionId]
                        ?.length ?? 0) > 0;

                if (shouldPauseQueue) {
                    if (activeQueuedMessage) {
                        restoreActiveQueuedMessage(
                            resolvedSessionId,
                            (item) => ({
                                ...item,
                                status: "queued",
                            }),
                        );
                    }
                    pauseQueueForCancellation(resolvedSessionId, null);
                } else {
                    setActiveQueuedMessage(resolvedSessionId, null);
                }

                try {
                    const session = await aiCancelTurn(resolvedSessionId);
                    get().upsertSession(session);
                } catch (error) {
                    get().applySessionError({
                        session_id: resolvedSessionId,
                        message: getAiErrorMessage(
                            error,
                            "Failed to stop the current turn.",
                        ),
                    });
                }

                // Explicitly transition to idle — same as applyMessageCompleted.
                const stoppedAt = Date.now();
                set((state) => {
                    const sess = state.sessionsById[resolvedSessionId];
                    if (!sess) return state;
                    return {
                        sessionsById: {
                            ...state.sessionsById,
                            [resolvedSessionId]:
                                stampElapsedOnTurnStartedSession(
                                    {
                                        ...markAllMessagesComplete(sess),
                                        status: "idle",
                                    },
                                    stoppedAt,
                                ),
                        },
                    };
                });
                finalizeSessionStopping(resolvedSessionId);
                persistCurrentSession(resolvedSessionId);
                await flushPendingInterruptedSend(resolvedSessionId, {
                    waitForStop: false,
                });
            })().finally(() => {
                if (
                    _pendingStopBySessionId.get(resolvedSessionId) ===
                    stopPromise
                ) {
                    _pendingStopBySessionId.delete(resolvedSessionId);
                }
            });

            _pendingStopBySessionId.set(resolvedSessionId, stopPromise);
            await stopPromise;
        },

        respondPermission: async (requestId, optionId) => {
            const activeSessionId = get().activeSessionId;
            if (!activeSessionId) return;
            await get().respondPermissionForSession(
                activeSessionId,
                requestId,
                optionId,
            );
        },

        respondPermissionForSession: async (sessionId, requestId, optionId) => {
            const targetSession = get().sessionsById[sessionId];
            if (!targetSession || !isLiveRuntimeSession(targetSession)) {
                return;
            }

            // Optimistically mark as streaming since the agent will resume
            set((state) => {
                const session = state.sessionsById[sessionId];
                if (!session) return state;
                return {
                    sessionsById: {
                        ...state.sessionsById,
                        [sessionId]: updatePermissionMessageState(
                            { ...session, status: "streaming" },
                            requestId,
                            {
                                status: "responding",
                                resolved_option: optionId ?? null,
                            },
                        ),
                    },
                };
            });

            try {
                const session = await aiRespondPermission(
                    sessionId,
                    requestId,
                    optionId,
                );
                get().upsertSession(session);
                set((state) => {
                    const currentSession = state.sessionsById[sessionId];
                    if (!currentSession) return state;
                    return {
                        sessionsById: {
                            ...state.sessionsById,
                            [sessionId]: updatePermissionMessageState(
                                currentSession,
                                requestId,
                                {
                                    status: "resolved",
                                    resolved_option: optionId ?? null,
                                },
                            ),
                        },
                    };
                });
            } catch (error) {
                const message = getAiErrorMessage(
                    error,
                    "Failed to resolve the permission request.",
                );
                set((state) => {
                    const currentSession = state.sessionsById[sessionId];
                    if (!currentSession) return state;
                    return {
                        sessionsById: {
                            ...state.sessionsById,
                            [sessionId]: updatePermissionMessageState(
                                {
                                    ...currentSession,
                                    status: "waiting_permission",
                                },
                                requestId,
                                {
                                    status: "pending",
                                    resolved_option: null,
                                },
                            ),
                        },
                        sessionOrder: ensureSessionInOrder(
                            state.sessionOrder,
                            sessionId,
                        ),
                    };
                });
                set((state) => {
                    const currentSession = state.sessionsById[sessionId];
                    if (!currentSession) return state;
                    return {
                        sessionsById: {
                            ...state.sessionsById,
                            [sessionId]: appendSessionError(
                                currentSession,
                                message,
                            ),
                        },
                        sessionOrder: ensureSessionInOrder(
                            state.sessionOrder,
                            sessionId,
                        ),
                    };
                });
            }
        },

        respondUserInput: async (
            requestId,
            answers,
            sessionId,
            action = "accept",
        ) => {
            const resolvedSessionId = sessionId ?? get().activeSessionId;
            if (!resolvedSessionId) return;
            const session = get().sessionsById[resolvedSessionId];
            if (!session) return;
            const answered = action === "accept";

            if (
                !runtimeSupportsCapability(
                    get().runtimes,
                    session.runtimeId,
                    "user_input",
                )
            ) {
                set((state) => {
                    const currentSession =
                        state.sessionsById[resolvedSessionId];
                    if (!currentSession) return state;
                    return {
                        sessionsById: {
                            ...state.sessionsById,
                            [resolvedSessionId]: appendSessionError(
                                updateUserInputMessageState(
                                    currentSession,
                                    requestId,
                                    {
                                        status: "error",
                                        answered: false,
                                        action,
                                    },
                                ),
                                "This runtime does not support interactive user input requests in this build.",
                            ),
                        },
                        sessionOrder: ensureSessionInOrder(
                            state.sessionOrder,
                            resolvedSessionId,
                        ),
                    };
                });
                return;
            }

            set((state) => {
                const currentSession = state.sessionsById[resolvedSessionId];
                if (!currentSession) return state;
                return {
                    sessionsById: {
                        ...state.sessionsById,
                        [resolvedSessionId]: updateUserInputMessageState(
                            { ...currentSession, status: "streaming" },
                            requestId,
                            {
                                status: "responding",
                                answered,
                                action,
                            },
                        ),
                    },
                };
            });

            try {
                const session = await aiRespondUserInput(
                    resolvedSessionId,
                    requestId,
                    answers,
                    action,
                );
                get().upsertSession(session);
                set((state) => {
                    const currentSession =
                        state.sessionsById[resolvedSessionId];
                    if (!currentSession) return state;
                    return {
                        sessionsById: {
                            ...state.sessionsById,
                            [resolvedSessionId]: updateUserInputMessageState(
                                {
                                    ...currentSession,
                                    status:
                                        currentSession.status ===
                                        "waiting_user_input"
                                            ? "streaming"
                                            : currentSession.status,
                                },
                                requestId,
                                {
                                    status: "resolved",
                                    answered,
                                    action,
                                },
                            ),
                        },
                    };
                });
            } catch (error) {
                const message = getAiErrorMessage(
                    error,
                    "Failed to respond to the input request.",
                );
                set((state) => {
                    const currentSession =
                        state.sessionsById[resolvedSessionId];
                    if (!currentSession) return state;
                    return {
                        sessionsById: {
                            ...state.sessionsById,
                            [resolvedSessionId]: updateUserInputMessageState(
                                {
                                    ...currentSession,
                                    status: "waiting_user_input",
                                },
                                requestId,
                                {
                                    status: "error",
                                    answered: false,
                                    action,
                                },
                            ),
                        },
                        sessionOrder: ensureSessionInOrder(
                            state.sessionOrder,
                            resolvedSessionId,
                        ),
                    };
                });
                set((state) => {
                    const currentSession =
                        state.sessionsById[resolvedSessionId];
                    if (!currentSession) return state;
                    return {
                        sessionsById: {
                            ...state.sessionsById,
                            [resolvedSessionId]: appendSessionError(
                                currentSession,
                                message,
                            ),
                        },
                        sessionOrder: ensureSessionInOrder(
                            state.sessionOrder,
                            resolvedSessionId,
                        ),
                    };
                });
            }
        },

        openUrlElicitation: async (requestId, sessionId) => {
            const resolvedSessionId = sessionId ?? get().activeSessionId;
            if (!resolvedSessionId) return;
            const session = get().sessionsById[resolvedSessionId];
            const message = session?.messages.find(
                (candidate) => candidate.urlElicitationRequestId === requestId,
            );
            if (!session || !message) return;
            const url = safeHttpUrl(message?.urlElicitationUrl);
            if (isFinalUrlElicitationStatus(message.meta?.status)) return;
            if (!url) {
                const errorMessage =
                    "Only http and https URLs can be opened from AI URL requests.";
                set((state) => {
                    const currentSession =
                        state.sessionsById[resolvedSessionId];
                    if (!currentSession) return state;
                    return {
                        sessionsById: {
                            ...state.sessionsById,
                            [resolvedSessionId]: appendSessionError(
                                updateUrlElicitationMessageState(
                                    currentSession,
                                    requestId,
                                    {
                                        status: "error",
                                        opened: false,
                                    },
                                ),
                                errorMessage,
                            ),
                        },
                        sessionOrder: ensureSessionInOrder(
                            state.sessionOrder,
                            resolvedSessionId,
                        ),
                    };
                });
                return;
            }

            set((state) => {
                const currentSession = state.sessionsById[resolvedSessionId];
                if (!currentSession) return state;
                const currentMessage = currentSession.messages.find(
                    (candidate) =>
                        candidate.urlElicitationRequestId === requestId,
                );
                if (isFinalUrlElicitationStatus(currentMessage?.meta?.status)) {
                    return state;
                }
                return {
                    sessionsById: {
                        ...state.sessionsById,
                        [resolvedSessionId]: updateUrlElicitationMessageState(
                            currentSession,
                            requestId,
                            {
                                status: "opening",
                                opened: true,
                            },
                        ),
                    },
                };
            });

            try {
                await openUrl(url);
                set((state) => {
                    const currentSession =
                        state.sessionsById[resolvedSessionId];
                    if (!currentSession) return state;
                    const currentMessage = currentSession.messages.find(
                        (candidate) =>
                            candidate.urlElicitationRequestId === requestId,
                    );
                    if (
                        isFinalUrlElicitationStatus(
                            currentMessage?.meta?.status,
                        )
                    ) {
                        return state;
                    }
                    return {
                        sessionsById: {
                            ...state.sessionsById,
                            [resolvedSessionId]:
                                updateUrlElicitationMessageState(
                                    currentSession,
                                    requestId,
                                    {
                                        status: "pending",
                                        opened: true,
                                    },
                                ),
                        },
                    };
                });
            } catch (error) {
                const message = getAiErrorMessage(error, "Failed to open URL.");
                set((state) => {
                    const currentSession =
                        state.sessionsById[resolvedSessionId];
                    if (!currentSession) return state;
                    const currentMessage = currentSession.messages.find(
                        (candidate) =>
                            candidate.urlElicitationRequestId === requestId,
                    );
                    if (
                        isFinalUrlElicitationStatus(
                            currentMessage?.meta?.status,
                        )
                    ) {
                        return state;
                    }
                    return {
                        sessionsById: {
                            ...state.sessionsById,
                            [resolvedSessionId]: appendSessionError(
                                updateUrlElicitationMessageState(
                                    currentSession,
                                    requestId,
                                    {
                                        status: "error",
                                        opened: false,
                                    },
                                ),
                                message,
                            ),
                        },
                        sessionOrder: ensureSessionInOrder(
                            state.sessionOrder,
                            resolvedSessionId,
                        ),
                    };
                });
            }
        },

        respondUrlElicitation: async (requestId, action, sessionId) => {
            const resolvedSessionId = sessionId ?? get().activeSessionId;
            if (!resolvedSessionId) return;
            const session = get().sessionsById[resolvedSessionId];
            if (!session) return;
            const existingMessage = session.messages.find(
                (message) => message.urlElicitationRequestId === requestId,
            );
            if (isFinalUrlElicitationStatus(existingMessage?.meta?.status)) {
                return;
            }

            if (
                !runtimeSupportsCapability(
                    get().runtimes,
                    session.runtimeId,
                    "user_input",
                )
            ) {
                set((state) => {
                    const currentSession =
                        state.sessionsById[resolvedSessionId];
                    if (!currentSession) return state;
                    return {
                        sessionsById: {
                            ...state.sessionsById,
                            [resolvedSessionId]: appendSessionError(
                                updateUrlElicitationMessageState(
                                    currentSession,
                                    requestId,
                                    {
                                        status: "error",
                                        action,
                                    },
                                ),
                                "This runtime does not support interactive URL requests in this build.",
                            ),
                        },
                        sessionOrder: ensureSessionInOrder(
                            state.sessionOrder,
                            resolvedSessionId,
                        ),
                    };
                });
                return;
            }

            set((state) => {
                const currentSession = state.sessionsById[resolvedSessionId];
                if (!currentSession) return state;
                return {
                    sessionsById: {
                        ...state.sessionsById,
                        [resolvedSessionId]: updateUrlElicitationMessageState(
                            { ...currentSession, status: "streaming" },
                            requestId,
                            {
                                status: "responding",
                                action,
                            },
                        ),
                    },
                };
            });

            try {
                const nextSession = await aiRespondUrlElicitation(
                    resolvedSessionId,
                    requestId,
                    action,
                );
                get().upsertSession(nextSession);
                set((state) => {
                    const currentSession =
                        state.sessionsById[resolvedSessionId];
                    if (!currentSession) return state;
                    return {
                        sessionsById: {
                            ...state.sessionsById,
                            [resolvedSessionId]:
                                updateUrlElicitationMessageState(
                                    {
                                        ...currentSession,
                                        status:
                                            currentSession.status ===
                                            "waiting_user_input"
                                                ? "streaming"
                                                : currentSession.status,
                                    },
                                    requestId,
                                    {
                                        status:
                                            action === "cancel"
                                                ? "cancelled"
                                                : "completed",
                                        action,
                                    },
                                ),
                        },
                    };
                });
                persistCurrentSession(resolvedSessionId);
            } catch (error) {
                const latestSession = get().sessionsById[resolvedSessionId];
                const latestMessage = latestSession?.messages.find(
                    (message) => message.urlElicitationRequestId === requestId,
                );
                if (isFinalUrlElicitationStatus(latestMessage?.meta?.status)) {
                    persistCurrentSession(resolvedSessionId);
                    return;
                }
                const errorMessage = getAiErrorMessage(
                    error,
                    "Failed to respond to the URL request.",
                );
                if (
                    errorMessage
                        .toLowerCase()
                        .includes(
                            "url elicitation request already completed by runtime",
                        )
                ) {
                    set((state) => {
                        const currentSession =
                            state.sessionsById[resolvedSessionId];
                        if (!currentSession) return state;
                        const currentMessage = currentSession.messages.find(
                            (message) =>
                                message.urlElicitationRequestId === requestId,
                        );
                        if (
                            isFinalUrlElicitationStatus(
                                currentMessage?.meta?.status,
                            )
                        ) {
                            return state;
                        }
                        return {
                            sessionsById: {
                                ...state.sessionsById,
                                [resolvedSessionId]:
                                    updateUrlElicitationMessageState(
                                        {
                                            ...currentSession,
                                            status:
                                                currentSession.status ===
                                                "waiting_user_input"
                                                    ? "streaming"
                                                    : currentSession.status,
                                        },
                                        requestId,
                                        {
                                            status: "completed",
                                            action,
                                            completedByRuntime: true,
                                        },
                                    ),
                            },
                        };
                    });
                    persistCurrentSession(resolvedSessionId);
                    return;
                }
                const message = getAiErrorMessage(
                    error,
                    "Failed to respond to the URL request.",
                );
                set((state) => {
                    const currentSession =
                        state.sessionsById[resolvedSessionId];
                    if (!currentSession) return state;
                    return {
                        sessionsById: {
                            ...state.sessionsById,
                            [resolvedSessionId]:
                                updateUrlElicitationMessageState(
                                {
                                    ...currentSession,
                                    status: "waiting_user_input",
                                },
                                requestId,
                                {
                                    status: "error",
                                    action,
                                },
                            ),
                        },
                        sessionOrder: ensureSessionInOrder(
                            state.sessionOrder,
                            resolvedSessionId,
                        ),
                    };
                });
                set((state) => {
                    const currentSession =
                        state.sessionsById[resolvedSessionId];
                    if (!currentSession) return state;
                    return {
                        sessionsById: {
                            ...state.sessionsById,
                            [resolvedSessionId]: appendSessionError(
                                currentSession,
                                message,
                            ),
                        },
                        sessionOrder: ensureSessionInOrder(
                            state.sessionOrder,
                            resolvedSessionId,
                        ),
                    };
                });
            }
        },

        rejectEditedFile: async (sessionId, identityKey) => {
            try {
                const prepared = await prepareTrackedFileMutation(
                    sessionId,
                    identityKey,
                    "rejectable-text",
                );
                if (prepared.kind !== "ready") return;

                const {
                    ctx: { tracked, vaultPath },
                } = prepared;
                const restoreAction = await rejectTrackedFileAndReload(
                    vaultPath,
                    tracked,
                );

                set((state) => {
                    const currentSession = state.sessionsById[sessionId];
                    if (!currentSession) return state;

                    // Re-read fresh tracked for the undo snapshot so we
                    // don't store a stale version if notifyUserEditOnFile
                    // ran between capture and this set().
                    const freshTracked =
                        findTrackedFileInAccumulatedSession(
                            currentSession,
                            identityKey,
                        ) ?? tracked;

                    const removed = removeTrackedFileFromActionLog(
                        currentSession,
                        identityKey,
                    );
                    const sessionAfterRemove =
                        restoreAction.kind === "skip"
                            ? setActionLogUndo(removed, null)
                            : (() => {
                                  const { undoData } =
                                      actionLogRejectAll(freshTracked);
                                  return setActionLogUndo(removed, {
                                      buffers: [undoData],
                                      snapshots: {
                                          [identityKey]: freshTracked,
                                      },
                                      timestamp: Date.now(),
                                  });
                              })();

                    return {
                        sessionsById: {
                            ...state.sessionsById,
                            [sessionId]: sessionAfterRemove,
                        },
                    };
                });

                const updatedSession = get().sessionsById[sessionId];
                if (updatedSession) {
                    void persistSession(updatedSession);
                }
            } catch (error) {
                get().applySessionError({
                    session_id: sessionId,
                    message: getAiErrorMessage(
                        error,
                        "Failed to reject the file changes.",
                    ),
                });
            }
        },

        rejectAllEditedFiles: async (sessionId) => {
            const { sessionsById } = get();
            const session = sessionsById[sessionId];
            if (!session) return;
            const vaultPath = getSessionVaultPath(session);
            if (!vaultPath) return;

            const trackedFiles = getAccumulatedTrackedFiles(session);

            // Track which files need undo snapshots (fresh data is read
            // inside set() to avoid stale references).
            const undoIdentityKeys = new Set<string>();
            const removedIdentityKeys = new Set<string>();
            let caughtError: unknown = null;

            for (const [identityKey, tracked] of Object.entries(trackedFiles)) {
                if (!isTextTrackedFile(tracked)) {
                    continue;
                }

                try {
                    let activeTracked = tracked;
                    let restoreCheck = await hasConflictAfterSettle(
                        vaultPath,
                        tracked,
                        {
                            sessionId,
                            identityKey,
                            source: "reject-all-edited-files",
                        },
                    );
                    if (
                        restoreCheck.conflict &&
                        restoreCheck.reason === "applied-content-mismatch"
                    ) {
                        const reconciled =
                            await reconcileTrackedFileWithPersistedContentIfSafe(
                                sessionId,
                                identityKey,
                                tracked,
                                "reject-all-edited-files",
                                {
                                    expectedHash: restoreCheck.currentHash,
                                },
                            );
                        if (isTextTrackedFile(reconciled)) {
                            activeTracked = reconciled;
                            restoreCheck = await hasConflictAfterSettle(
                                vaultPath,
                                reconciled,
                                {
                                    sessionId,
                                    identityKey,
                                    source: "reject-all-edited-files",
                                },
                            );
                        }
                    }

                    if (restoreCheck.conflict) {
                        logTrackedFileConflict(
                            sessionId,
                            identityKey,
                            tracked,
                            restoreCheck,
                            "reject-all-edited-files",
                        );
                        markTrackedFileConflict(
                            sessionId,
                            identityKey,
                            restoreCheck.currentHash,
                        );
                        continue;
                    }

                    const restoreAction = await rejectTrackedFileAndReload(
                        vaultPath,
                        activeTracked,
                    );

                    removedIdentityKeys.add(identityKey);
                    if (restoreAction.kind !== "skip") {
                        undoIdentityKeys.add(identityKey);
                    }
                } catch (error) {
                    caughtError = error;
                    break;
                }
            }

            // Store combined undo and remove successfully-rejected files,
            // keeping conflict files visible.
            set((state) => {
                const currentSession = state.sessionsById[sessionId];
                if (!currentSession?.actionLog) return state;

                // Keep only files that weren't rejected (i.e. conflict files)
                const current = getAccumulatedTrackedFiles(currentSession);
                const remaining: Record<string, TrackedFile> = {};
                for (const [key, file] of Object.entries(current)) {
                    if (
                        !undoIdentityKeys.has(key) &&
                        !removedIdentityKeys.has(key)
                    ) {
                        remaining[key] = file;
                    }
                }

                // Build undo data from fresh tracked files so we don't
                // store stale versions if notifyUserEditOnFile ran between
                // capture and this set().
                const freshSnapshots: Record<string, TrackedFile> = {};
                const freshUndoBuffers: import("../diff/actionLogTypes").PerFileUndo[] =
                    [];
                for (const key of undoIdentityKeys) {
                    const fresh = current[key];
                    if (!fresh) continue;
                    freshSnapshots[key] = fresh;
                    const { undoData } = actionLogRejectAll(fresh);
                    freshUndoBuffers.push(undoData);
                }

                let updated: AIChatSession = replaceTrackedFilesInActionLog(
                    currentSession,
                    remaining,
                );

                if (freshUndoBuffers.length > 0) {
                    updated = setActionLogUndo(updated, {
                        buffers: freshUndoBuffers,
                        snapshots: freshSnapshots,
                        timestamp: Date.now(),
                    });
                } else if (removedIdentityKeys.size > 0) {
                    updated = setActionLogUndo(updated, null);
                }

                return {
                    sessionsById: {
                        ...state.sessionsById,
                        [sessionId]: updated,
                    },
                };
            });

            const updatedSession = get().sessionsById[sessionId];
            if (updatedSession) {
                void persistSession(updatedSession);
            }

            if (caughtError) {
                get().applySessionError({
                    session_id: sessionId,
                    message: getAiErrorMessage(
                        caughtError,
                        "Failed to reject all file changes.",
                    ),
                });
            }
        },

        keepEditedFile: (sessionId, identityKey) => {
            set((state) => {
                const session = state.sessionsById[sessionId];
                if (!session) return state;

                const updated = removeTrackedFileFromActionLog(
                    session,
                    identityKey,
                );

                return {
                    sessionsById: {
                        ...state.sessionsById,
                        [sessionId]: updated,
                    },
                };
            });

            const updatedSession = get().sessionsById[sessionId];
            if (updatedSession) {
                void persistSession(updatedSession);
                closeReviewIfSessionHasNoPendingEdits(
                    sessionId,
                    updatedSession,
                );
            }
        },

        keepAllEditedFiles: (sessionId) => {
            set((state) => {
                const session = state.sessionsById[sessionId];
                if (!session) return state;

                let updated = session;
                if (session.actionLog) {
                    updated = replaceTrackedFilesInActionLog(session, {});
                    updated = setActionLogUndo(updated, null);
                }

                return {
                    sessionsById: {
                        ...state.sessionsById,
                        [sessionId]: updated,
                    },
                };
            });

            const updatedSession = get().sessionsById[sessionId];
            if (updatedSession) {
                void persistSession(updatedSession);
                closeReviewIfSessionHasNoPendingEdits(
                    sessionId,
                    updatedSession,
                );
            }
        },

        clearAiReviewTrackingForVault: (vaultPath) => {
            const sessionsToPersist: AIChatSession[] = [];

            set((state) => {
                let changed = false;
                const sessionsById = { ...state.sessionsById };

                for (const [sessionId, session] of Object.entries(
                    state.sessionsById,
                )) {
                    if (
                        !session.actionLog ||
                        getSessionVaultPath(session) !== vaultPath
                    ) {
                        continue;
                    }

                    // The agent's current text is already on disk. Clearing
                    // review ownership accepts it without writing the file.
                    const { actionLog: _actionLog, ...withoutActionLog } =
                        session;
                    sessionsById[sessionId] = withoutActionLog;
                    sessionsToPersist.push(withoutActionLog);
                    changed = true;
                }

                return changed ? { sessionsById } : state;
            });

            for (const session of sessionsToPersist) {
                void persistSession(session);
            }
        },

        resolveReviewHunks: async (
            sessionId,
            identityKey,
            decision,
            trackedVersion,
            hunkIds,
        ) => {
            const { sessionsById } = get();
            const session = sessionsById[sessionId];
            if (!session?.actionLog) {
                return;
            }

            let tracked = findTrackedFileInAccumulatedSession(
                session,
                identityKey,
            );
            if (!tracked) {
                return;
            }

            const reviewIndex = buildReviewProjectionIndex(tracked);
            if (reviewIndex.trackedVersion !== trackedVersion) {
                return;
            }

            const resolvedHunkIds = expandReviewHunkIdsToOverlapClosure(
                reviewIndex,
                hunkIds,
            );
            if (resolvedHunkIds.length === 0) {
                return;
            }

            const resolvedExactSpans = resolveReviewHunkIdsToExactSpans(
                reviewIndex,
                resolvedHunkIds,
            );
            if (resolvedExactSpans.length === 0) {
                return;
            }

            let updatedFile: TrackedFile;
            let hunkUndoSnapshot: {
                identityKey: string;
                snapshot: TrackedFile;
            } | null = null;

            const vaultPath = getSessionVaultPath(session);
            if (vaultPath) {
                // Run the same settle + reconcile dance for accept as for
                // reject. On accept we don't write to disk, but an external
                // edit between the agent apply and the user's accept click
                // means our in-memory currentText no longer matches disk;
                // accepting without checking would leave domain and disk
                // desynchronised on the next cycle.
                const resolution = await detectAndReconcileReviewHunkConflict(
                    sessionId,
                    identityKey,
                    tracked,
                    vaultPath,
                    "resolve-review-hunks",
                );
                if (resolution.check.conflict) {
                    logTrackedFileConflict(
                        sessionId,
                        identityKey,
                        resolution.tracked,
                        resolution.check,
                        "resolve-review-hunks",
                    );
                    markTrackedFileConflictAndPersist(
                        sessionId,
                        identityKey,
                        resolution.check.currentHash,
                    );
                    return;
                }
                if (resolution.tracked !== tracked) {
                    tracked = resolution.tracked;
                }
            }

            if (decision === "accepted") {
                updatedFile = keepExactSpans(tracked, resolvedExactSpans);
            } else {
                const preRejectTracked = tracked;
                const { file } = rejectExactSpans(tracked, resolvedExactSpans);
                updatedFile = file;
                hunkUndoSnapshot = { identityKey, snapshot: tracked };

                if (vaultPath) {
                    try {
                        const change = await aiRestoreTextFile({
                            vaultPath,
                            path: tracked.path,
                            previousPath:
                                tracked.originPath !== tracked.path
                                    ? tracked.originPath
                                    : null,
                            content: updatedFile.currentText,
                        });
                        reloadOpenEditorContent(
                            tracked.path,
                            updatedFile.currentText,
                            change,
                        );
                    } catch (error) {
                        // Disk write failed after the domain reject was
                        // computed. Degrade to the conflict panel — we never
                        // persisted `updatedFile` so the store still carries
                        // the pre-reject snapshot, but we surface the failure
                        // as a conflict so the UI does not silently drop the
                        // selection.
                        const preRejectHash = hashTextContent(
                            preRejectTracked.currentText,
                        );
                        logTrackedFileConflict(
                            sessionId,
                            identityKey,
                            preRejectTracked,
                            {
                                conflict: true,
                                currentHash: preRejectHash,
                                reason: "disk-write-failed",
                                conflictingPath: preRejectTracked.path,
                                appliedHash: preRejectHash ?? "",
                                pathHash: preRejectHash,
                                originHash: null,
                            },
                            "resolve-review-hunks",
                        );
                        markTrackedFileConflictAndPersist(
                            sessionId,
                            identityKey,
                            preRejectHash,
                        );
                        throw error;
                    }
                }
            }

            set((state) => {
                const currentSession = state.sessionsById[sessionId];
                if (!currentSession?.actionLog) return state;

                if (
                    patchIsEmpty(updatedFile.unreviewedEdits) &&
                    updatedFile.path === updatedFile.originPath
                ) {
                    let cleaned = removeTrackedFileFromActionLog(
                        currentSession,
                        identityKey,
                    );
                    if (hunkUndoSnapshot) {
                        cleaned = setActionLogUndo(cleaned, {
                            buffers: [],
                            snapshots: {
                                [hunkUndoSnapshot.identityKey]:
                                    hunkUndoSnapshot.snapshot,
                            },
                            timestamp: Date.now(),
                        });
                    }
                    return {
                        sessionsById: {
                            ...state.sessionsById,
                            [sessionId]: cleaned,
                        },
                    };
                }

                const files = {
                    ...getAccumulatedTrackedFiles(currentSession),
                };
                files[identityKey] = updatedFile;

                let updated: AIChatSession = replaceTrackedFilesInActionLog(
                    currentSession,
                    files,
                );

                if (hunkUndoSnapshot) {
                    updated = setActionLogUndo(updated, {
                        buffers: [],
                        snapshots: {
                            [hunkUndoSnapshot.identityKey]:
                                hunkUndoSnapshot.snapshot,
                        },
                        timestamp: Date.now(),
                    });
                }

                return {
                    sessionsById: {
                        ...state.sessionsById,
                        [sessionId]: updated,
                    },
                };
            });

            const updatedSession = get().sessionsById[sessionId];
            if (updatedSession) {
                void persistSession(updatedSession);
                if (decision === "accepted") {
                    closeReviewIfSessionHasNoPendingEdits(
                        sessionId,
                        updatedSession,
                    );
                }
            }
        },

        undoLastReject: async (sessionId) => {
            const { sessionsById } = get();
            const session = sessionsById[sessionId];
            if (!session?.actionLog?.lastRejectUndo) return;
            const vaultPath = getSessionVaultPath(session);
            if (!vaultPath) return;

            const { lastRejectUndo } = session.actionLog;
            const { snapshots } = lastRejectUndo;
            const restoredSnapshots: Record<string, TrackedFile> = {};
            let caughtError: unknown = null;

            // Restore each file on disk from its pre-reject snapshot
            for (const [identityKey, snapshot] of Object.entries(snapshots)) {
                try {
                    const currentHash = await aiGetTextFileHash(
                        vaultPath,
                        snapshot.path,
                    );
                    if (!canRestoreRejectUndoSnapshot(snapshot, currentHash)) {
                        continue;
                    }

                    await restoreRejectUndoSnapshotAndReload(
                        vaultPath,
                        snapshot,
                    );
                    restoredSnapshots[identityKey] = snapshot;
                } catch (error) {
                    caughtError = error;
                    break;
                }
            }

            if (Object.keys(restoredSnapshots).length > 0) {
                // Re-track successfully restored files and keep undo only for failures
                set((state) => {
                    const currentSession = state.sessionsById[sessionId];
                    if (!currentSession?.actionLog) return state;

                    // Restore tracked files
                    const existingFiles =
                        getAccumulatedTrackedFiles(currentSession);
                    const restoredFiles = {
                        ...existingFiles,
                        ...restoredSnapshots,
                    };
                    const restoredKeys = new Set(
                        Object.keys(restoredSnapshots),
                    );
                    const restoredPaths = new Set(
                        Object.values(restoredSnapshots).map(
                            (snapshot) => snapshot.path,
                        ),
                    );
                    const remainingSnapshots = Object.fromEntries(
                        Object.entries(lastRejectUndo.snapshots).filter(
                            ([identityKey]) => !restoredKeys.has(identityKey),
                        ),
                    );
                    let updated: AIChatSession = replaceTrackedFilesInActionLog(
                        currentSession,
                        restoredFiles,
                    );

                    updated = setActionLogUndo(
                        updated,
                        Object.keys(remainingSnapshots).length === 0
                            ? null
                            : {
                                  buffers: lastRejectUndo.buffers.filter(
                                      (buffer) =>
                                          !restoredPaths.has(buffer.path),
                                  ),
                                  snapshots: remainingSnapshots,
                                  timestamp: lastRejectUndo.timestamp,
                              },
                    );

                    return {
                        sessionsById: {
                            ...state.sessionsById,
                            [sessionId]: updated,
                        },
                    };
                });

                const updatedSession = get().sessionsById[sessionId];
                if (updatedSession) {
                    void persistSession(updatedSession);
                }
            }

            if (caughtError) {
                get().applySessionError({
                    session_id: sessionId,
                    message: getAiErrorMessage(
                        caughtError,
                        "Failed to undo the last reject.",
                    ),
                });
            }
        },

        notifyUserEditOnFile: (fileId, userEdits, newFullText) => {
            const sessionIds = Object.keys(get().sessionsById);

            for (const sessionId of sessionIds) {
                applyUserEditToTrackedFileInSession(
                    sessionId,
                    fileId,
                    userEdits,
                    newFullText,
                );
            }
        },

        newSession: async (runtimeId, provisionalSessionId) => {
            const runtimes = get().runtimes;
            const nextRuntimeId =
                runtimeId ??
                getSelectableDefaultRuntimeId(
                    get().defaultRuntimeId,
                    runtimes,
                    get().setupStatusByRuntimeId,
                ) ??
                getSelectableDefaultRuntimeId(
                    get().selectedRuntimeId,
                    runtimes,
                    get().setupStatusByRuntimeId,
                ) ??
                getImplicitDefaultAcpRuntimeId(
                    runtimes,
                    get().setupStatusByRuntimeId,
                );
            if (!nextRuntimeId) return null;

            const markPendingSessionError = (message: string) => {
                if (!provisionalSessionId) {
                    return;
                }

                set((state) => {
                    const provisionalSession =
                        state.sessionsById[provisionalSessionId];
                    if (!provisionalSession?.isPendingSessionCreation) {
                        return state;
                    }

                    return {
                        sessionsById: {
                            ...state.sessionsById,
                            [provisionalSessionId]: {
                                ...provisionalSession,
                                status: "error",
                                pendingSessionError: message,
                            },
                        },
                    };
                });
            };

            try {
                set({ selectedRuntimeId: nextRuntimeId });
                const setupStatus = await aiGetSetupStatus(nextRuntimeId);
                set((state) => ({
                    selectedRuntimeId: nextRuntimeId,
                    ...applyRuntimeSetupStatusPatch(state, setupStatus),
                }));
                if (setupStatus.onboardingRequired) {
                    markPendingSessionError(
                        setupStatus.message ??
                            getAuthenticationReconnectMessage(
                                nextRuntimeId,
                                runtimes,
                            ),
                    );
                    return provisionalSessionId ?? null;
                }

                if (
                    !runtimeSupportsCapability(
                        runtimes,
                        nextRuntimeId,
                        "create_session",
                    )
                ) {
                    set((state) => ({
                        runtimeConnectionByRuntimeId: setRuntimeConnectionState(
                            state.runtimeConnectionByRuntimeId,
                            nextRuntimeId,
                            {
                                status: "ready",
                                message: getRuntimeReadyButDisabledMessage(
                                    runtimes,
                                    nextRuntimeId,
                                ),
                            },
                        ),
                    }));
                    markPendingSessionError(
                        getRuntimeReadyButDisabledMessage(
                            runtimes,
                            nextRuntimeId,
                        ),
                    );
                    return provisionalSessionId ?? null;
                }

                const session = await aiCreateSession(
                    nextRuntimeId,
                    useVaultStore.getState().vaultPath,
                );
                const migrated =
                    provisionalSessionId &&
                    migrateSessionLocalState(
                        provisionalSessionId,
                        {
                            ...session,
                            isPendingSessionCreation: false,
                            pendingSessionError: null,
                        },
                        (state) =>
                            Boolean(
                                state.sessionsById[provisionalSessionId]
                                    ?.isPendingSessionCreation,
                            ),
                    );
                if (!migrated) {
                    get().upsertSession(session, true);
                }
                await persistSessionNow(session);

                registerOpenEditorBaselines(session.sessionId);

                // Restore saved preferences
                const prefs = loadAiPreferences();
                const sid = session.sessionId;
                const availableModels =
                    getModelConfigOption(session)?.options.map(
                        (option) => option.value,
                    ) ?? session.models.map((model) => model.id);
                const availableModes = session.modes
                    .filter((m) => !m.disabled)
                    .map((m) => m.id);
                const modelConfig = getModelConfigOption(session);

                if (
                    prefs.modelId &&
                    prefs.modelId !== session.modelId &&
                    availableModels.includes(prefs.modelId)
                ) {
                    const updateModel = modelConfig
                        ? aiSetConfigOption(sid, modelConfig.id, prefs.modelId)
                        : aiSetModel(sid, prefs.modelId);

                    updateModel
                        .then((s) => get().upsertSession(s))
                        .catch(() => {});
                }
                if (
                    prefs.modeId &&
                    prefs.modeId !== session.modeId &&
                    availableModes.includes(prefs.modeId)
                ) {
                    aiSetMode(sid, prefs.modeId)
                        .then((s) => get().upsertSession(s))
                        .catch(() => {});
                }
                if (prefs.configOptions) {
                    for (const [optionId, value] of Object.entries(
                        prefs.configOptions,
                    )) {
                        const option = session.configOptions.find(
                            (o) => o.id === optionId,
                        );
                        if (
                            option &&
                            option.value !== value &&
                            option.options.some((o) => o.value === value)
                        ) {
                            aiSetConfigOption(sid, optionId, value)
                                .then((s) => get().upsertSession(s))
                                .catch(() => {});
                        }
                    }
                }
                return session.sessionId;
            } catch (error) {
                const message = getAiErrorMessage(
                    error,
                    "Failed to create a new session.",
                    nextRuntimeId,
                );
                if (provisionalSessionId) {
                    markPendingSessionError(message);
                } else {
                    get().applySessionError({
                        message,
                    });
                }
                if (isAuthenticationErrorMessage(message, nextRuntimeId)) {
                    await get().refreshSetupStatus(nextRuntimeId);
                }
                return provisionalSessionId ?? null;
            }
        },

        renameSession: (sessionId, newTitle) => {
            const session = get().sessionsById[sessionId];
            if (!session) return;
            const trimmed = newTitle?.trim() || null;
            const updated = { ...session, customTitle: trimmed };
            set({
                sessionsById: { ...get().sessionsById, [sessionId]: updated },
            });
            scheduleSessionPersistence(updated);
        },

        deleteSession: async (sessionId) => {
            const vaultPath = useVaultStore.getState().vaultPath;
            const targetSession = get().sessionsById[sessionId];
            const historySessionId =
                targetSession?.historySessionId ?? sessionId;
            clearStaleStreamingCheck(sessionId);
            _pendingStopBySessionId.delete(sessionId);
            if (
                targetSession &&
                isLiveRuntimeSession(targetSession) &&
                (targetSession.status === "streaming" ||
                    targetSession.status === "waiting_permission" ||
                    targetSession.status === "waiting_user_input")
            ) {
                await aiCancelTurn(sessionId).catch(() => {});
            }
            if (targetSession && isLiveRuntimeSession(targetSession)) {
                await aiDeleteRuntimeSession(sessionId).catch(() => {});
            }
            if (vaultPath) {
                await aiDeleteSessionHistory(vaultPath, historySessionId);
            }
            deletePersistedHistoryCacheEntry(vaultPath, historySessionId);
            // A completed source-vault deletion must never clear the new vault.
            if (useVaultStore.getState().vaultPath !== vaultPath) return;
            useArchivedChatsStore.getState().unarchive(historySessionId);
            useArchivedChatsStore.getState().unarchive(sessionId);
            usePinnedChatsStore.getState().unpin(sessionId);
            useUnreadChatsStore.getState().markRead(sessionId);
            useEditorStore.getState().closeReview(sessionId);
            useEditorStore.getState().closeChat(sessionId);
            useChatTabsStore.getState().removeTabsForSession(sessionId);
            _queueDrainLocks.delete(sessionId);
            clearChatRowUiSession(sessionId);
            const state = get();
            const releasedDraftOwners = [
                state.composerPartsBySessionId[sessionId],
                state.queuedMessagesBySessionId[sessionId],
                state.queuedMessageEditBySessionId[sessionId],
                state.activeQueuedMessageBySessionId[sessionId],
                state.pausedQueueBySessionId[sessionId],
                state.interruptedTurnStateBySessionId[sessionId],
            ];
            const nextSessionsById = { ...state.sessionsById };
            delete nextSessionsById[sessionId];
            const nextComposerPartsBySessionId = {
                ...state.composerPartsBySessionId,
            };
            delete nextComposerPartsBySessionId[sessionId];
            const nextQueuedMessageEditBySessionId = {
                ...state.queuedMessageEditBySessionId,
            };
            delete nextQueuedMessageEditBySessionId[sessionId];
            const nextTokenUsageBySessionId = removeSessionMapEntry(
                state.tokenUsageBySessionId,
                sessionId,
            );
            const nextActiveQueuedMessageBySessionId =
                cleanupDeferredQueuedMessagesBySessionId(
                    state.activeQueuedMessageBySessionId,
                    sessionId,
                    null,
                );
            const nextPausedQueueBySessionId = cleanupPausedQueueBySessionId(
                state.pausedQueueBySessionId,
                sessionId,
                null,
            );
            const nextInterruptedTurnStateBySessionId =
                cleanupInterruptedTurnStateBySessionId(
                    state.interruptedTurnStateBySessionId,
                    sessionId,
                    null,
                );
            const remainingIds = reconcileSessionOrder(state.sessionOrder, nextSessionsById);
            const nextActiveId =
                state.activeSessionId === sessionId
                    ? (remainingIds[0] ?? null)
                    : state.activeSessionId;
            const nextLastFocusedSessionId =
                state.lastFocusedSessionId === sessionId
                    ? (nextActiveId ?? remainingIds[0] ?? null)
                    : state.lastFocusedSessionId;
            const nextSelectedRuntimeId =
                (nextActiveId
                    ? nextSessionsById[nextActiveId]?.runtimeId
                    : null) ?? state.selectedRuntimeId;
            set({
                sessionsById: nextSessionsById,
                sessionOrder: remainingIds,
                pendingAvailableCommandsBySessionId: removeSessionMapEntry(
                    state.pendingAvailableCommandsBySessionId,
                    sessionId,
                ),
                activeSessionId: nextActiveId,
                lastFocusedSessionId: nextLastFocusedSessionId,
                selectedRuntimeId: nextSelectedRuntimeId,
                composerPartsBySessionId: nextComposerPartsBySessionId,
                queuedMessagesBySessionId: cleanupQueuedMessagesBySessionId(
                    state.queuedMessagesBySessionId,
                    sessionId,
                    [],
                ),
                queuedMessageEditBySessionId: nextQueuedMessageEditBySessionId,
                tokenUsageBySessionId: nextTokenUsageBySessionId,
                activeQueuedMessageBySessionId:
                    nextActiveQueuedMessageBySessionId,
                pausedQueueBySessionId: nextPausedQueueBySessionId,
                interruptedTurnStateBySessionId:
                    nextInterruptedTurnStateBySessionId,
            });
            releaseDraftAttachmentsOwnedBy(releasedDraftOwners);

        },

        deleteAllSessions: async () => {
            const vaultPath = useVaultStore.getState().vaultPath;
            const snapshotSessions = Object.values(get().sessionsById);
            _pendingStopBySessionId.clear();
            await Promise.all(
                snapshotSessions.map(async (session) => {
                    clearStaleStreamingCheck(session.sessionId);
                    if (
                        isLiveRuntimeSession(session) &&
                        (session.status === "streaming" ||
                            session.status === "waiting_permission" ||
                            session.status === "waiting_user_input")
                    ) {
                        await aiCancelTurn(session.sessionId).catch(() => {});
                    }
                }),
            );
            await aiDeleteRuntimeSessionsForVault(vaultPath).catch(() => {});
            if (vaultPath) {
                await aiDeleteAllSessionHistories(vaultPath);
            }
            clearPersistedHistoryCache(vaultPath);
            if (useVaultStore.getState().vaultPath !== vaultPath) return;
            useArchivedChatsStore.getState().reconcile([], true);
            usePinnedChatsStore.getState().reconcile([]);
            useUnreadChatsStore.getState().clear();
            // Close all review and chat tabs before clearing sessions
            const editor = useEditorStore.getState();
            for (const sessionId of Object.keys(get().sessionsById)) {
                editor.closeReview(sessionId);
                editor.closeChat(sessionId);
            }
            useChatTabsStore.getState().reset();
            _queueDrainLocks.clear();
            resetChatRowUiStore();
            const state = get();
            const releasedDraftOwners = [
                state.composerPartsBySessionId,
                state.queuedMessagesBySessionId,
                state.queuedMessageEditBySessionId,
                state.activeQueuedMessageBySessionId,
                state.pausedQueueBySessionId,
                state.interruptedTurnStateBySessionId,
            ];
            const defaultRuntimeId =
                getSelectableDefaultRuntimeId(
                    state.defaultRuntimeId,
                    state.runtimes,
                    state.setupStatusByRuntimeId,
                ) ??
                getImplicitDefaultAcpRuntimeId(
                    state.runtimes,
                    state.setupStatusByRuntimeId,
                );
            set({
                sessionsById: {},
                sessionOrder: [],
                pendingAvailableCommandsBySessionId: {},
                activeSessionId: null,
                lastFocusedSessionId: null,
                selectedRuntimeId: defaultRuntimeId,
                composerPartsBySessionId: {},
                queuedMessagesBySessionId: {},
                queuedMessageEditBySessionId: {},
                activeQueuedMessageBySessionId: {},
                pausedQueueBySessionId: {},
                interruptedTurnStateBySessionId: {},
                tokenUsageBySessionId: {},
            });
            releaseDraftAttachmentsOwnedBy(releasedDraftOwners);
            await get().newSession();
        },

        attachNote: (note, sessionId) => {
            const resolvedSessionId = sessionId ?? get().activeSessionId;
            if (!resolvedSessionId) return;
            set((state) => ({
                sessionsById: updateSessionById(
                    state,
                    resolvedSessionId,
                    (session) => ({
                        ...session,
                        attachments: withUniqueAttachment(
                            session.attachments,
                            createAttachment("note", note),
                        ),
                    }),
                ),
                notePickerOpen: false,
            }));
        },

        attachVaultFile: (file, sessionId) => {
            const resolvedSessionId = sessionId ?? get().activeSessionId;
            if (!resolvedSessionId) return;
            set((state) => ({
                sessionsById: updateSessionById(
                    state,
                    resolvedSessionId,
                    (session) => ({
                        ...session,
                        attachments: withUniqueAttachment(session.attachments, {
                            id: crypto.randomUUID(),
                            type: "file",
                            noteId: null,
                            label: file.fileName,
                            path: file.path,
                            filePath: file.path,
                            mimeType: file.mimeType ?? undefined,
                            status: "ready",
                        }),
                    }),
                ),
            }));
        },

        attachFolder: (folderPath, name, sessionId) => {
            const resolvedSessionId = sessionId ?? get().activeSessionId;
            if (!resolvedSessionId) return;
            set((state) => ({
                sessionsById: updateSessionById(
                    state,
                    resolvedSessionId,
                    (session) => ({
                        ...session,
                        attachments: withUniqueAttachment(session.attachments, {
                            id: crypto.randomUUID(),
                            type: "folder",
                            noteId: folderPath,
                            label: name,
                            path: null,
                        }),
                    }),
                ),
            }));
        },

        attachCurrentNote: (note) => {
            const activeSessionId = get().activeSessionId;
            if (!activeSessionId) return;
            if (!note) return;

            set((state) => ({
                sessionsById: updateSessionById(
                    state,
                    activeSessionId,
                    (session) => ({
                        ...session,
                        attachments: withUniqueAttachment(
                            session.attachments,
                            createAttachment("current_note", note),
                        ),
                    }),
                ),
            }));
        },

        attachSelectionFromEditor: () => {
            const { currentSelection } = useEditorStore.getState();
            if (!currentSelection || !currentSelection.text.trim()) return;

            const notes = useVaultStore.getState().notes;
            const note = currentSelection.noteId
                ? (notes.find((n) => n.id === currentSelection.noteId) ?? null)
                : null;
            const selectionPath = currentSelection.path ?? note?.path ?? null;
            if (!selectionPath) return;

            const { startLine, endLine } = currentSelection;
            const appendSelectionToSession = (sessionId: string) => {
                const state = get();
                const currentParts =
                    state.composerPartsBySessionId[sessionId] ??
                    createEmptyComposerParts();

                const isDuplicate = currentParts.some(
                    (p) =>
                        p.type === "selection_mention" &&
                        p.path === selectionPath &&
                        p.startLine === startLine &&
                        p.endLine === endLine,
                );
                if (isDuplicate) return;

                const nextParts = appendSelectionMentionPart(currentParts, {
                    noteId: currentSelection.noteId,
                    label: buildSelectionLabel(
                        currentSelection.text,
                        startLine,
                        endLine,
                    ),
                    path: selectionPath,
                    selectedText: currentSelection.text,
                    startLine,
                    endLine,
                });

                set({
                    composerPartsBySessionId: {
                        ...state.composerPartsBySessionId,
                        [sessionId]: nextParts,
                    },
                });
            };

            const preferredWorkspaceSessionId =
                getPreferredWorkspaceChatSessionIdForSession(
                    get().lastFocusedSessionId,
                );
            if (preferredWorkspaceSessionId) {
                appendSelectionToSession(preferredWorkspaceSessionId);
                return;
            }

            const activeSessionId = get().activeSessionId;
            if (activeSessionId) {
                openChatSessionInWorkspace(activeSessionId);
                appendSelectionToSession(activeSessionId);
                return;
            }

            void (async () => {
                const beforeSessionIds = new Set(
                    Object.keys(get().sessionsById),
                );
                await get().newSession();
                const nextState = get();
                const createdSessionId =
                    Object.keys(nextState.sessionsById).find(
                        (sessionId) => !beforeSessionIds.has(sessionId),
                    ) ?? nextState.activeSessionId;
                if (!createdSessionId) return;

                openChatSessionInWorkspace(createdSessionId);
                appendSelectionToSession(createdSessionId);
            })();
        },

        attachAudio: (filePath, fileName) => {
            const activeSessionId = get().activeSessionId;
            if (!activeSessionId) return;
            const ext = fileName.split(".").pop()?.toLowerCase() ?? "";
            const mimeMap: Record<string, string> = {
                mp3: "audio/mpeg",
                wav: "audio/wav",
                ogg: "audio/ogg",
                flac: "audio/flac",
            };
            const mimeType = mimeMap[ext] ?? "audio/*";
            set((state) => ({
                sessionsById: updateSessionById(
                    state,
                    activeSessionId,
                    (session) => ({
                        ...session,
                        attachments: [
                            ...session.attachments,
                            {
                                id: crypto.randomUUID(),
                                type: "audio",
                                noteId: null,
                                label: fileName,
                                path: null,
                                filePath,
                                mimeType,
                                status: "pending",
                            },
                        ],
                    }),
                ),
            }));
        },

        attachFile: (filePath, fileName, mimeType) => {
            const activeSessionId = get().activeSessionId;
            if (!activeSessionId) return;
            set((state) => ({
                sessionsById: updateSessionById(
                    state,
                    activeSessionId,
                    (session) => ({
                        ...session,
                        attachments: [
                            ...session.attachments,
                            {
                                id: crypto.randomUUID(),
                                type: "file",
                                noteId: null,
                                label: fileName,
                                path: null,
                                filePath,
                                mimeType,
                                status: "ready",
                            },
                        ],
                    }),
                ),
            }));
        },

        updateAttachment: (attachmentId, patch, sessionId) => {
            const resolvedSessionId = sessionId ?? get().activeSessionId;
            if (!resolvedSessionId) return;
            set((state) => ({
                sessionsById: updateSessionById(
                    state,
                    resolvedSessionId,
                    (session) => ({
                        ...session,
                        attachments: session.attachments.map((a) =>
                            a.id === attachmentId ? { ...a, ...patch } : a,
                        ),
                    }),
                ),
            }));
        },

        removeAttachment: (attachmentId, sessionId) => {
            const resolvedSessionId = sessionId ?? get().activeSessionId;
            if (!resolvedSessionId) return;
            set((state) => ({
                sessionsById: updateSessionById(
                    state,
                    resolvedSessionId,
                    (session) => ({
                        ...session,
                        attachments: session.attachments.filter(
                            (attachment) => attachment.id !== attachmentId,
                        ),
                    }),
                ),
            }));
        },

        clearAttachments: (sessionId) => {
            const resolvedSessionId = sessionId ?? get().activeSessionId;
            if (!resolvedSessionId) return;
            set((state) => ({
                sessionsById: updateSessionById(
                    state,
                    resolvedSessionId,
                    (session) => ({
                        ...session,
                        attachments: [],
                    }),
                ),
            }));
        },

        toggleAutoContext: () => {
            const next = !get().autoContextEnabled;
            set({ autoContextEnabled: next });
            saveAutoContextPreference(useVaultStore.getState().vaultPath, next);
        },

        toggleRequireCmdEnterToSend: () => {
            const next = !get().requireCmdEnterToSend;
            set({ requireCmdEnterToSend: next });
            saveAiPreferences({ requireCmdEnterToSend: next });
        },

        setContextUsageBarEnabled: (enabled: boolean) => {
            set({ contextUsageBarEnabled: enabled });
            saveAiPreferences({ contextUsageBarEnabled: enabled });
        },

        setComposerFontSize: (size: number) => {
            set({ composerFontSize: size });
            saveAiPreferences({ composerFontSize: size });
        },

        setChatFontSize: (size: number) => {
            set({ chatFontSize: size });
            saveAiPreferences({ chatFontSize: size });
        },

        setComposerFontFamily: (fontFamily: EditorFontFamily) => {
            const next = normalizeEditorFontFamily(fontFamily);
            set({ composerFontFamily: next });
            saveAiPreferences({ composerFontFamily: next });
        },

        setChatFontFamily: (fontFamily: EditorFontFamily) => {
            const next = normalizeEditorFontFamily(fontFamily);
            set({ chatFontFamily: next });
            saveAiPreferences({ chatFontFamily: next });
        },

        setEditDiffZoom: (size: number) => {
            const next = Math.round(size * 100) / 100;
            set({ editDiffZoom: next });
            saveAiPreferences({ editDiffZoom: next });
        },

        setHistoryRetentionDays: async (days) => {
            const next = Math.max(0, Math.round(days));
            set({ historyRetentionDays: next });
            saveAiPreferences({ historyRetentionDays: next });

            if (next <= 0) return;
            try {
                await pruneSessionHistoriesForCurrentVault(next);
                await get().initialize();
            } catch (error) {
                logWarn(
                    "chat-store",
                    "Failed to prune expired session histories",
                    error,
                );
            }
        },

        setScreenshotRetentionSeconds: (seconds) => {
            const next = normalizeScreenshotRetentionSeconds(seconds);
            set({ screenshotRetentionSeconds: next });
            saveAiPreferences({ screenshotRetentionSeconds: next });
        },

        setToolActivityDisplayMode: (mode) => {
            const next = normalizeActivityDisplayMode(mode);
            set({ toolActivityDisplayMode: next });
            saveAiPreferences({ toolActivityDisplayMode: next });
        },

        openNotePicker: () => set({ notePickerOpen: true }),

        closeNotePicker: () => set({ notePickerOpen: false }),

        forkSession: async (sessionId) => {
            const state = get();
            const session = state.sessionsById[sessionId];
            if (!session) return;

            const vaultPath = useVaultStore.getState().vaultPath;
            if (!vaultPath) return;

            const sourceHistoryId =
                session.historySessionId ||
                getPersistedHistorySessionId(session.sessionId) ||
                session.sessionId;

            try {
                const newHistoryId = await aiForkSessionHistory(
                    vaultPath,
                    sourceHistoryId,
                );

                const forkedTitle = `${getSessionTitle(session)} (fork)`;
                const now = Date.now();
                const forkedSessionId = `persisted:${newHistoryId}`;
                const forkedBindings = forkConversationBindings(
                    updateConversationBindingsFromLegacySession(session),
                    newHistoryId,
                    now,
                );

                const runtime =
                    state.runtimes.find(
                        (r) => r.runtime.id === session.runtimeId,
                    ) ?? state.runtimes[0];
                if (!runtime) return;

                const forkedSession: AIChatSession = {
                    ...session,
                    sessionId: forkedSessionId,
                    historySessionId: newHistoryId,
                    runtimeSessionId: null,
                    continuationStrategy: "new_session_only",
                    status: "idle",
                    isResumingSession: false,
                    isPersistedSession: true,
                    runtimeState: "persisted_only",
                    resumeContextPending:
                        (session.persistedMessageCount ?? 0) > 0,
                    messages: [],
                    attachments: [],
                    customTitle: forkedTitle,
                    persistedCreatedAt: now,
                    persistedUpdatedAt: now,
                    persistedPreview: session.persistedPreview ?? null,
                    persistedMessageCount: session.persistedMessageCount ?? 0,
                    loadedPersistedMessageStart: null,
                    isLoadingPersistedMessages: false,
                    activeWorkCycleId: null,
                    visibleWorkCycleId: null,
                    conversationBindings: forkedBindings,
                };

                get().upsertSession(forkedSession, true);

                useChatTabsStore.getState().openSessionTab(forkedSessionId, {
                    activate: true,
                    historySessionId: newHistoryId,
                    runtimeId: session.runtimeId,
                });
                openChatSessionInWorkspace(forkedSessionId);
            } catch (error) {
                logError("chat-store", "Failed to fork session", error);
            }
        },
    };
};

export const useChatStore = create<ChatStore>()(
    withCanonicalChatProjection(createChatStore),
);

// Stop retaining agent-owned review state as soon as the current vault turns
// AI change review off. File writes and the ordinary vault watcher are not
// involved in this cleanup.
useSettingsStore.subscribe((state, previousState) => {
    if (previousState.aiReviewEnabled && !state.aiReviewEnabled) {
        useChatStore
            .getState()
            .clearAiReviewTrackingForVault(useVaultStore.getState().vaultPath);
    }
});

let chatRuntimeInitialized = false;
let stopChatStorageSync: (() => void) | null = null;
let stopChatVaultSync: (() => void) | null = null;
let stopAiHistoryStorageListener: (() => void) | null = null;
let stopAiHistoryStorageFocusSync: (() => void) | null = null;
let aiPrefsSyncTimer: number | null = null;
let autoContextSyncTimer: number | null = null;

function refreshActiveAiHistoryStorageStatus() {
    const vaultPath =
        useChatStore.getState().historyStorageVaultPath ??
        useVaultStore.getState().vaultPath;
    if (!vaultPath) return;
    const state = useChatStore.getState();
    if (!state.isHistoryInventoryLoading && (state.historyLoadError || state.historyLoadIssues.length > 0)) {
        void state.retryAiHistoryLoad(vaultPath);
    } else {
        void state.refreshAiHistoryStorageStatus(vaultPath);
    }
}

export function hydrateChatStorePreferences() {
    const prefs = getNormalizedAiPreferences();
    useChatStore.setState({
        autoContextEnabled: loadAutoContextPreference(
            useVaultStore.getState().vaultPath,
        ),
        requireCmdEnterToSend: prefs.requireCmdEnterToSend,
        contextUsageBarEnabled: prefs.contextUsageBarEnabled,
        composerFontSize: prefs.composerFontSize,
        chatFontSize: prefs.chatFontSize,
        composerFontFamily: prefs.composerFontFamily,
        chatFontFamily: prefs.chatFontFamily,
        editDiffZoom: prefs.editDiffZoom,
        historyRetentionDays: prefs.historyRetentionDays,
        screenshotRetentionSeconds: prefs.screenshotRetentionSeconds,
        toolActivityDisplayMode: prefs.toolActivityDisplayMode,
    });
}

export function initializeChatStoreRuntime() {
    if (chatRuntimeInitialized) return;
    chatRuntimeInitialized = true;

    hydrateChatStorePreferences();

    void listenToAiHistoryStorageChanged((snapshot) => {
        const current = useChatStore.getState().historyStorageStatus;
        if (!current || current.vaultKey !== snapshot.vaultKey) {
            // A detached window can receive a broadcast before its initial
            // status request completes. Re-read its active vault rather than
            // adopting a snapshot that cannot be tied to a vault path here.
            refreshActiveAiHistoryStorageStatus();
            return;
        }
        if (!applyAiHistoryStorageSnapshot(snapshot)) return;
        if (snapshot.status === "ready") {
            const vaultPath = useVaultStore.getState().vaultPath;
            if (vaultPath) {
                void refreshPersistedHistoryInventory(vaultPath).catch(
                    (error) =>
                        logWarn(
                            "chat-store",
                            "Failed to refresh AI history after a storage event",
                            error,
                        ),
                );
            }
        }
    }).then((unlisten) => {
        if (!chatRuntimeInitialized) {
            unlisten();
            return;
        }
        stopAiHistoryStorageListener = unlisten;
    });

    const refreshOnFocus = () => refreshActiveAiHistoryStorageStatus();
    window.addEventListener("focus", refreshOnFocus);
    stopAiHistoryStorageFocusSync = () =>
        window.removeEventListener("focus", refreshOnFocus);

    stopChatStorageSync = subscribeSafeStorage((event) => {
        if (event.key === AI_PREFS_KEY) {
            if (aiPrefsSyncTimer != null) {
                window.clearTimeout(aiPrefsSyncTimer);
            }
            aiPrefsSyncTimer = window.setTimeout(() => {
                aiPrefsSyncTimer = null;
                const prefs = getNormalizedAiPreferences();
                useChatStore.setState((state) =>
                    aiPrefsEqual(state, prefs)
                        ? state
                        : {
                              requireCmdEnterToSend:
                                  prefs.requireCmdEnterToSend,
                              contextUsageBarEnabled:
                                  prefs.contextUsageBarEnabled,
                              composerFontSize: prefs.composerFontSize,
                              chatFontSize: prefs.chatFontSize,
                              composerFontFamily: prefs.composerFontFamily,
                              chatFontFamily: prefs.chatFontFamily,
                              editDiffZoom: prefs.editDiffZoom,
                              historyRetentionDays: prefs.historyRetentionDays,
                              screenshotRetentionSeconds:
                                  prefs.screenshotRetentionSeconds,
                              toolActivityDisplayMode:
                                  prefs.toolActivityDisplayMode,
                          },
                );
            }, 80);
            return;
        }

        if (
            event.key ===
            getAutoContextStorageKey(useVaultStore.getState().vaultPath)
        ) {
            if (autoContextSyncTimer != null) {
                window.clearTimeout(autoContextSyncTimer);
            }
            autoContextSyncTimer = window.setTimeout(() => {
                autoContextSyncTimer = null;
                useChatStore
                    .getState()
                    .syncAutoContextForVault(
                        useVaultStore.getState().vaultPath,
                    );
            }, 80);
        }
    });
    stopChatVaultSync = useVaultStore.subscribe((state, prev) => {
        if (state.vaultPath === prev.vaultPath) {
            return;
        }

        useChatStore.getState().syncAutoContextForVault(state.vaultPath);
        useChatStore.setState({
            historyStorageVaultPath: state.vaultPath,
            historyStorageStatus: null,
        historyStorageError: null,
        historyLoadError: null,
        historyLoadIssues: [],
        isHistoryInventoryLoading: false,
        });
        if (state.vaultPath) {
            void useChatStore
                .getState()
                .refreshAiHistoryStorageStatus(state.vaultPath);
        }
    });
}

/** Flush any buffered message/thinking deltas synchronously (useful in tests). */
export { flushDeltasSync };

export function resetChatStore() {
    try {
        safeStorageRemoveItem(AI_RUNTIME_CACHE_KEY);
    } catch {
        // ignore
    }
    _persistedHistoryCacheVaultPath = null;
    _persistedHistoryCacheBySessionId.clear();
    const prefs = getNormalizedAiPreferences();
    _queueDrainLocks.clear();
    _composerPreflightOwnershipBySessionId.clear();
    _pendingStopBySessionId.clear();
    _pendingTurnCatalogSelectionByConversationId.clear();
    _turnCatalogProbeSessionIds.clear();
    _pendingConversationTurnEventRouteBySessionId.clear();
    _pendingSessionPersistence.clear();
    _deltaBuffer.messageDelta.clear();
    _deltaBuffer.thinkingDelta.clear();
    _suppressedRuntimeUserEchoByKey.clear();
    if (_deltaBuffer.flushTimeoutId !== null) {
        window.clearTimeout(_deltaBuffer.flushTimeoutId);
        _deltaBuffer.flushTimeoutId = null;
    }
    clearTrackedPersistedReconciliationTimers();
    _sessionPersistenceFlushScheduled = false;
    _sessionPersistenceEpoch += 1;
    _defaultRuntimePreferenceVersion = 0;
    resetChatRowUiStore();
    useChatStore.setState({
        runtimeConnectionByRuntimeId: {},
        setupStatusByRuntimeId: {},
        runtimes: [],
        preparedTurnCatalogByConversationId: {},
        sessionsById: {},
        sessionOrder: [],
        pendingAvailableCommandsBySessionId: {},
        activeSessionId: null,
        lastFocusedSessionId: null,
        defaultRuntimeId: null,
        selectedRuntimeId: null,
        isInitializing: false,
        sessionInventoryLoaded: false,
        historyStorageVaultPath: null,
        historyStorageStatus: null,
        historyStorageError: null,
        historyLoadError: null,
        historyLoadIssues: [],
        isHistoryInventoryLoading: false,
        notePickerOpen: false,
        autoContextEnabled: loadAutoContextPreference(
            useVaultStore.getState().vaultPath,
        ),
        requireCmdEnterToSend: prefs.requireCmdEnterToSend,
        contextUsageBarEnabled: prefs.contextUsageBarEnabled,
        composerFontSize: prefs.composerFontSize,
        chatFontSize: prefs.chatFontSize,
        composerFontFamily: prefs.composerFontFamily,
        chatFontFamily: prefs.chatFontFamily,
        editDiffZoom: prefs.editDiffZoom,
        historyRetentionDays: prefs.historyRetentionDays,
        screenshotRetentionSeconds: prefs.screenshotRetentionSeconds,
        toolActivityDisplayMode: prefs.toolActivityDisplayMode,
        composerPartsBySessionId: {},
        queuedMessagesBySessionId: {},
        queuedMessageEditBySessionId: {},
        activeQueuedMessageBySessionId: {},
        pausedQueueBySessionId: {},
        interruptedTurnStateBySessionId: {},
        tokenUsageBySessionId: {},
    });
}

export function disposeChatStoreRuntime() {
    stopChatStorageSync?.();
    stopChatVaultSync?.();
    stopAiHistoryStorageListener?.();
    stopAiHistoryStorageFocusSync?.();
    stopChatStorageSync = null;
    stopChatVaultSync = null;
    stopAiHistoryStorageListener = null;
    stopAiHistoryStorageFocusSync = null;
    if (typeof window !== "undefined" && aiPrefsSyncTimer != null) {
        window.clearTimeout(aiPrefsSyncTimer);
    }
    if (typeof window !== "undefined" && autoContextSyncTimer != null) {
        window.clearTimeout(autoContextSyncTimer);
    }
    aiPrefsSyncTimer = null;
    autoContextSyncTimer = null;
    chatRuntimeInitialized = false;
    _composerPreflightOwnershipBySessionId.clear();
    _pendingStopBySessionId.clear();
    _pendingTurnCatalogSelectionByConversationId.clear();
    _turnCatalogProbeSessionIds.clear();
    _pendingConversationTurnEventRouteBySessionId.clear();
    clearTrackedPersistedReconciliationTimers();
}
