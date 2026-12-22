import { invoke } from "@neverwrite/runtime";
import { listen, type UnlistenFn } from "@neverwrite/runtime";
import type { VaultNoteChange } from "../../app/store/vaultStore";
import { toVaultRelativePath } from "../../app/utils/vaultPaths";
import type {
    AcpContinuationStrategy,
    AIAvailableCommandsPayload,
    AIAuthTerminalErrorPayload,
    AIAuthTerminalOutputPayload,
    AIAuthTerminalSessionSnapshot,
    AIBackendRuntimeDescriptorPayload,
    AIBackendRuntimeSetupStatusPayload,
    AIBackendSessionPayload,
    AIChatAttachment,
    AIClaudeProviderRouting,
    AICustomAcpExecutableVerification,
    AICustomAcpRuntimeDefinition,
    AICustomAcpRuntimeDefinitionInput,
    AICustomAcpRuntimeId,
    AIChatSession,
    AIConfigOption,
    AIMessageCompletedPayload,
    AIMessageDeltaPayload,
    AIMessageStartedPayload,
    AIEnvironmentDiagnostics,
    AIImageGenerationPayload,
    AIPermissionRequestPayload,
    AIPlanUpdatePayload,
    AIStatusEventPayload,
    AITokenUsagePayload,
    AIUrlElicitationAction,
    AIUrlElicitationRequestPayload,
    AIUserInputAction,
    AIToolActivityPayload,
    AIUserInputRequestPayload,
    AIRuntimeDescriptor,
    AIRuntimeConnectionPayload,
    AIRuntimeSetupStatus,
    AISecretPatch,
    AISessionErrorPayload,
    PersistedSessionHistory,
    PersistedSessionHistoryPage,
    CustomRuntimeContinuationResult,
    ConversationSelection,
} from "./types";
import { buildFallbackRuntimeDescriptors } from "./utils/runtimeMetadata";

const FALLBACK_RUNTIMES: AIRuntimeDescriptor[] =
    buildFallbackRuntimeDescriptors();

export const AI_SESSION_CREATED_EVENT = "ai://session-created";
export const AI_SESSION_UPDATED_EVENT = "ai://session-updated";
export const AI_SESSION_ERROR_EVENT = "ai://session-error";
export const AI_MESSAGE_STARTED_EVENT = "ai://message-started";
export const AI_MESSAGE_DELTA_EVENT = "ai://message-delta";
export const AI_MESSAGE_COMPLETED_EVENT = "ai://message-completed";
export const AI_THINKING_STARTED_EVENT = "ai://thinking-started";
export const AI_THINKING_DELTA_EVENT = "ai://thinking-delta";
export const AI_THINKING_COMPLETED_EVENT = "ai://thinking-completed";
export const AI_TOOL_ACTIVITY_EVENT = "ai://tool-activity";
export const AI_STATUS_EVENT = "ai://status-event";
export const AI_IMAGE_GENERATION_EVENT = "ai://image-generation";
export const AI_PERMISSION_REQUEST_EVENT = "ai://permission-request";
export const AI_USER_INPUT_REQUEST_EVENT = "ai://user-input-request";
export const AI_URL_ELICITATION_REQUEST_EVENT =
    "ai://url-elicitation-request";
export const AI_PLAN_UPDATED_EVENT = "ai://plan-updated";
export const AI_AVAILABLE_COMMANDS_UPDATED_EVENT =
    "ai://available-commands-updated";
export const AI_RUNTIME_CONNECTION_EVENT = "ai://runtime-connection";
export const AI_TOKEN_USAGE_EVENT = "ai://token-usage";
export const AI_AUTH_TERMINAL_STARTED_EVENT = "ai://auth-terminal-started";
export const AI_AUTH_TERMINAL_OUTPUT_EVENT = "ai://auth-terminal-output";
export const AI_AUTH_TERMINAL_EXITED_EVENT = "ai://auth-terminal-exited";
export const AI_AUTH_TERMINAL_ERROR_EVENT = "ai://auth-terminal-error";
export const AI_HISTORY_STORAGE_CHANGED_EVENT =
    "ai_history_storage_changed";

export type AIStorageScope = "device" | "vault";
export type AIHistoryRecoveryRootId =
    | "device"
    | "vault"
    | "previous_device";

export interface AIHistoryRecoveryDetails {
    reason: string;
    message: string;
    canReconcile: boolean;
    canAdoptIdentity: boolean;
    conflictingSessionIds: string[];
    conflictingAttachmentIds: string[];
    renamedDeviceHistory: boolean;
}

export interface AIHistoryOrphanedDeviceHistory {
    vaultKey: string;
    previousVaultPath: string;
}

export interface AIHistoryRecoveryDiagnostic {
    reason: string;
    message: string;
    canReconcile: boolean;
    canAdoptIdentity: boolean;
    conflictingSessionIds: string[];
    conflictingAttachmentIds: string[];
    roots: Array<{
        id: AIHistoryRecoveryRootId;
        label: string;
        hasData: boolean;
    }>;
    identityChange: {
        previousFilesystemIdentity: string;
        currentFilesystemIdentity: string;
        scope: AIStorageScope | null;
    } | null;
}

export type AIHistoryStorageStatus =
    | {
          vaultKey: string;
          generation: number;
          status: "ready";
          scope: AIStorageScope;
    orphanedDeviceHistories: Array<{
        vaultKey: string;
        previousVaultPath: string;
    }>;
}
    | {
          vaultKey: string;
          generation: number;
          status: "moving";
          from: AIStorageScope;
          to: AIStorageScope;
          operationId: string;
      }
    | {
          vaultKey: string;
          generation: number;
          status: "recovery_required";
          details: AIHistoryRecoveryDetails;
      }
    | {
          vaultKey: string;
          generation: number;
          status: "error";
          message: string;
      };

export interface AIHistoryStorageChangeResult {
    completed: boolean;
    status: AIHistoryStorageStatus;
    historiesMoved: number;
    attachmentsMoved: number;
    conflicts: string[];
}

function normalizeConfigOption(
    option: AIBackendSessionPayload["config_options"][number],
): AIConfigOption {
    return {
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
    };
}

export function normalizeBackendSession(
    session: AIBackendSessionPayload,
): AIChatSession {
    return {
        sessionId: session.session_id,
        historySessionId: session.session_id,
        parentSessionId: session.parent_session_id ?? null,
        runtimeSessionId: session.runtime_session_id ?? session.session_id,
        closedAt: session.closed_at ?? null,
        subagentState: session.subagent_state,
        subagentStopReason: session.subagent_stop_reason,
        subagentBackgroundCount: session.subagent_background_count,
        canCancelSubagent: session.can_cancel_subagent,
        // Backend titles come from the runtime/persisted session state. Manual
        // renames live only in customTitle on the renderer side.
        customTitle: null,
        persistedTitle: session.title ?? null,
        runtimeId: session.runtime_id,
        runtimeDisplayName: session.runtime_display_name ?? null,
        runtimeRevision: session.runtime_revision ?? null,
        runtimeLaunchFingerprint: session.runtime_launch_fingerprint ?? null,
        continuationStrategy: session.continuation_strategy ?? null,
        additionalRoots: session.additional_roots ?? [],
        // Client-only flag; never spread from backend payload.
        discardedAdditionalRoots: session.discarded_additional_roots ?? [],
        modelId: session.model_id,
        modeId: session.mode_id,
        status: session.status,
        isResumingSession: false,
        effortsByModel: session.efforts_by_model ?? {},
        models: session.models.map((model) => ({
            id: model.id,
            runtimeId: model.runtime_id,
            name: model.name,
            description: model.description,
            agentType: model.agent_type ?? undefined,
        })),
        modes: session.modes.map((mode) => ({
            id: mode.id,
            runtimeId: mode.runtime_id,
            name: mode.name,
            description: mode.description,
            disabled: mode.disabled,
        })),
        configOptions: session.config_options.map(normalizeConfigOption),
        availableCommands: undefined,
        messages: [],
        attachments: [],
        isPersistedSession: false,
        isPendingSessionCreation: false,
        pendingSessionError: null,
        resumeContextPending: false,
        runtimeState: "live",
    };
}

function normalizeRuntimeDescriptor(
    descriptor: AIBackendRuntimeDescriptorPayload,
): AIRuntimeDescriptor {
    return {
        runtime: {
            id: descriptor.runtime.id,
            name: descriptor.runtime.name,
            description: descriptor.runtime.description,
            capabilities: descriptor.runtime.capabilities,
        },
        models: descriptor.models.map((model) => ({
            id: model.id,
            runtimeId: model.runtime_id,
            name: model.name,
            description: model.description,
            agentType: model.agent_type ?? undefined,
        })),
        modes: descriptor.modes.map((mode) => ({
            id: mode.id,
            runtimeId: mode.runtime_id,
            name: mode.name,
            description: mode.description,
            disabled: mode.disabled,
        })),
        configOptions: descriptor.config_options.map(normalizeConfigOption),
    };
}

function normalizeRuntimeSetupStatus(
    status: AIBackendRuntimeSetupStatusPayload,
): AIRuntimeSetupStatus {
    return {
        runtimeId: status.runtime_id,
        binaryReady: status.binary_ready,
        binaryPath: status.binary_path ?? undefined,
        binarySource: status.binary_source,
        hasCustomBinaryPath: status.has_custom_binary_path ?? false,
        authReady: status.auth_ready,
        authMethod: status.auth_method ?? undefined,
        authMethods: status.auth_methods,
        claudeProviderRouting: normalizeClaudeProviderRouting(
            status.claude_provider_routing,
        ),
        hasGatewayConfig: status.has_gateway_config ?? false,
        hasGatewayUrl: status.has_gateway_url ?? false,
        onboardingRequired: status.onboarding_required,
        message: status.message ?? undefined,
    };
}

function normalizeClaudeProviderRouting(
    routing: AIBackendRuntimeSetupStatusPayload["claude_provider_routing"],
): AIClaudeProviderRouting | undefined {
    if (!routing) return undefined;
    switch (routing.type) {
        case "default":
            return { type: "default" };
        case "anthropic":
        case "bedrock":
            return { type: routing.type, baseUrl: routing.base_url };
        case "vertex":
            return {
                type: "vertex",
                baseUrl: routing.base_url,
                projectId: routing.project_id,
                region: routing.region,
            };
    }
}

function serializeClaudeProviderRouting(routing: AIClaudeProviderRouting) {
    switch (routing.type) {
        case "default":
            return { type: "default" } as const;
        case "anthropic":
        case "bedrock":
            return {
                type: routing.type,
                base_url: routing.baseUrl,
            } as const;
        case "vertex":
            return {
                type: "vertex",
                base_url: routing.baseUrl,
                project_id: routing.projectId,
                region: routing.region,
            } as const;
    }
}

function normalizeEnvironmentDiagnostics(diagnostics: {
    inherited_path?: string | null;
    inherited_entries: string[];
    preferred_path?: string | null;
    preferred_entries: string[];
    executables: { name: string; path?: string | null }[];
    runtimes: {
        runtime_id: string;
        runtime_name: string;
        setup_status?: AIBackendRuntimeSetupStatusPayload | null;
        setup_error?: string | null;
        launch_program?: string | null;
        launch_args: string[];
        resolution_display?: string | null;
    }[];
}): AIEnvironmentDiagnostics {
    return {
        inheritedPath: diagnostics.inherited_path ?? undefined,
        inheritedEntries: diagnostics.inherited_entries,
        preferredPath: diagnostics.preferred_path ?? undefined,
        preferredEntries: diagnostics.preferred_entries,
        executables: diagnostics.executables.map((item) => ({
            name: item.name,
            path: item.path ?? undefined,
        })),
        runtimes: diagnostics.runtimes.map((runtime) => ({
            runtimeId: runtime.runtime_id,
            runtimeName: runtime.runtime_name,
            setupStatus: runtime.setup_status
                ? normalizeRuntimeSetupStatus(runtime.setup_status)
                : undefined,
            setupError: runtime.setup_error ?? undefined,
            launchProgram: runtime.launch_program ?? undefined,
            launchArgs: runtime.launch_args,
            resolutionDisplay: runtime.resolution_display ?? undefined,
        })),
    };
}

function assertRuntimeSessionId(sessionId: string, operation: string) {
    if (sessionId.startsWith("persisted:")) {
        throw new Error(
            `Cannot ${operation} before the saved chat is reconnected.`,
        );
    }
}

export async function aiListRuntimes() {
    try {
        const descriptors =
            await invoke<AIBackendRuntimeDescriptorPayload[]>(
                "ai_list_runtimes",
            );
        const normalized = descriptors.map(normalizeRuntimeDescriptor);
        return normalized.length > 0 ? normalized : FALLBACK_RUNTIMES;
    } catch (error) {
        console.warn(
            "Failed to load AI runtimes from backend; using fallback descriptors.",
            error,
        );
        return FALLBACK_RUNTIMES;
    }
}

export async function aiListCustomRuntimes() {
    return invoke<AICustomAcpRuntimeDefinition[]>("ai_list_custom_runtimes");
}

export async function aiListDeletedCustomRuntimes() {
    return invoke<AICustomAcpRuntimeDefinition[]>(
        "ai_list_deleted_custom_runtimes",
    );
}

export async function aiCreateCustomRuntime(
    definition: AICustomAcpRuntimeDefinitionInput,
) {
    return invoke<AICustomAcpRuntimeDefinition>("ai_create_custom_runtime", {
        input: definition,
    });
}

export async function aiUpdateCustomRuntime(input: {
    id: AICustomAcpRuntimeId;
    definition: AICustomAcpRuntimeDefinitionInput;
}) {
    return invoke<AICustomAcpRuntimeDefinition>("ai_update_custom_runtime", {
        input,
    });
}

export async function aiDeleteCustomRuntime(id: AICustomAcpRuntimeId) {
    return invoke<AICustomAcpRuntimeDefinition>("ai_delete_custom_runtime", {
        input: { id },
    });
}

export async function aiRestoreCustomRuntime(id: AICustomAcpRuntimeId) {
    return invoke<AICustomAcpRuntimeDefinition>("ai_restore_custom_runtime", {
        input: { id },
    });
}

export async function aiVerifyCustomRuntime(
    definition: AICustomAcpRuntimeDefinitionInput,
) {
    return invoke<AICustomAcpExecutableVerification>(
        "ai_verify_custom_runtime",
        { input: definition },
    );
}

export async function aiListSessions(vaultPath: string | null) {
    const sessions = await invoke<AIBackendSessionPayload[]>(
        "ai_list_sessions",
        {
            vaultPath: vaultPath ?? null,
        },
    );
    return sessions.map(normalizeBackendSession);
}

export async function aiGetSetupStatus(runtimeId: string) {
    const status = await invoke<AIBackendRuntimeSetupStatusPayload>(
        "ai_get_setup_status",
        {
            runtimeId,
        },
    );
    return normalizeRuntimeSetupStatus(status);
}

export async function aiGetEnvironmentDiagnostics() {
    const diagnostics = await invoke<{
        inherited_path?: string | null;
        inherited_entries: string[];
        preferred_path?: string | null;
        preferred_entries: string[];
        executables: { name: string; path?: string | null }[];
        runtimes: {
            runtime_id: string;
            runtime_name: string;
            setup_status?: AIBackendRuntimeSetupStatusPayload | null;
            setup_error?: string | null;
            launch_program?: string | null;
            launch_args: string[];
            resolution_display?: string | null;
        }[];
    }>("ai_get_environment_diagnostics");
    return normalizeEnvironmentDiagnostics(diagnostics);
}

export async function aiUpdateSetup(input: {
    runtimeId: string;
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
}) {
    const status = await invoke<AIBackendRuntimeSetupStatusPayload>(
        "ai_update_setup",
        {
            input: {
                ...(input.customBinaryPath !== undefined
                    ? { custom_binary_path: input.customBinaryPath }
                    : {}),
                ...(input.claudeProviderRouting !== undefined
                    ? {
                          claude_provider_routing:
                              serializeClaudeProviderRouting(
                                  input.claudeProviderRouting,
                              ),
                      }
                    : {}),
                codex_api_key: input.codexApiKey,
                openai_api_key: input.openaiApiKey,
                xai_api_key: input.xaiApiKey ?? { action: "unchanged" },
                kilo_api_key: input.kiloApiKey ?? { action: "unchanged" },
                gateway_base_url: input.gatewayBaseUrl ?? null,
                gateway_headers: input.gatewayHeaders,
                anthropic_base_url: input.anthropicBaseUrl ?? null,
                anthropic_bedrock_base_url:
                    input.anthropicBedrockBaseUrl ?? null,
                anthropic_custom_headers: input.anthropicCustomHeaders,
                anthropic_auth_token: input.anthropicAuthToken,
                anthropic_api_key: input.anthropicApiKey ?? { action: "unchanged" },
            },
            runtimeId: input.runtimeId,
        },
    );
    return normalizeRuntimeSetupStatus(status);
}

export async function aiStartAuth(
    input: {
        methodId: string;
        runtimeId: string;
    },
    vaultPath: string | null,
) {
    const status = await invoke<AIBackendRuntimeSetupStatusPayload>(
        "ai_start_auth",
        {
            input: {
                method_id: input.methodId,
                runtimeId: input.runtimeId,
            },
            vaultPath: vaultPath ?? null,
        },
    );
    return normalizeRuntimeSetupStatus(status);
}

export async function aiLogout(input: {
    runtimeId: string;
    vaultPath: string | null;
}) {
    const status = await invoke<AIBackendRuntimeSetupStatusPayload>(
        "ai_logout",
        {
            runtimeId: input.runtimeId,
            vaultPath: input.vaultPath ?? null,
        },
    );
    return normalizeRuntimeSetupStatus(status);
}

export async function aiStartAuthTerminalSession(input: {
    runtimeId: string;
    methodId?: string;
    vaultPath: string | null;
    customBinaryPath?: string;
    cols?: number;
    rows?: number;
}) {
    return invoke<AIAuthTerminalSessionSnapshot>(
        "ai_start_auth_terminal_session",
        {
            input: {
                runtimeId: input.runtimeId,
                methodId: input.methodId ?? null,
                vaultPath: input.vaultPath ?? null,
                customBinaryPath: input.customBinaryPath ?? null,
                cols: input.cols ?? null,
                rows: input.rows ?? null,
            },
        },
    );
}

export async function aiWriteAuthTerminalSession(input: {
    sessionId: string;
    data: string;
}) {
    await invoke("ai_write_auth_terminal_session", {
        input: {
            sessionId: input.sessionId,
            data: input.data,
        },
    });
}

export async function aiResizeAuthTerminalSession(input: {
    sessionId: string;
    cols: number;
    rows: number;
}) {
    return invoke<AIAuthTerminalSessionSnapshot>(
        "ai_resize_auth_terminal_session",
        {
            input: {
                sessionId: input.sessionId,
                cols: input.cols,
                rows: input.rows,
            },
        },
    );
}

export async function aiCloseAuthTerminalSession(sessionId: string) {
    await invoke("ai_close_auth_terminal_session", { sessionId });
}

export async function aiGetAuthTerminalSessionSnapshot(sessionId: string) {
    return invoke<AIAuthTerminalSessionSnapshot>(
        "ai_get_auth_terminal_session_snapshot",
        { sessionId },
    );
}

export async function aiLoadSession(sessionId: string) {
    assertRuntimeSessionId(sessionId, "load a runtime session");
    const session = await invoke<AIBackendSessionPayload>("ai_load_session", {
        sessionId,
    });
    return normalizeBackendSession(session);
}

export async function aiLoadRuntimeSession(
    runtimeId: string,
    sessionId: string,
    vaultPath: string | null,
    additionalRoots?: string[] | null,
) {
    const session = await invoke<AIBackendSessionPayload>(
        "ai_load_runtime_session",
        {
            input: {
                runtime_id: runtimeId,
                session_id: sessionId,
                additional_roots: additionalRoots ?? null,
            },
            vaultPath: vaultPath ?? null,
        },
    );
    return normalizeBackendSession(session);
}

export async function aiResumeRuntimeSession(
    runtimeId: string,
    sessionId: string,
    vaultPath: string | null,
    additionalRoots?: string[] | null,
) {
    const session = await invoke<AIBackendSessionPayload>(
        "ai_resume_runtime_session",
        {
            input: {
                runtime_id: runtimeId,
                session_id: sessionId,
                additional_roots: additionalRoots ?? null,
            },
            vaultPath: vaultPath ?? null,
        },
    );
    return normalizeBackendSession(session);
}

export async function aiContinueCustomRuntimeSession(input: {
    runtimeId: string;
    runtimeSessionId: string;
    runtimeLaunchFingerprint: string;
    continuationStrategy: AcpContinuationStrategy;
    confirmedLaunchFingerprint?: string | null;
    vaultPath: string | null;
    additionalRoots?: string[] | null;
}): Promise<CustomRuntimeContinuationResult> {
    const result = await invoke<
        | { status: "connected"; session: AIBackendSessionPayload }
        | Exclude<CustomRuntimeContinuationResult, { status: "connected" }>
    >("ai_continue_custom_runtime_session", {
        input: {
            runtime_id: input.runtimeId,
            runtime_session_id: input.runtimeSessionId,
            runtime_launch_fingerprint: input.runtimeLaunchFingerprint,
            continuation_strategy: input.continuationStrategy,
            confirmed_launch_fingerprint:
                input.confirmedLaunchFingerprint ?? null,
            additional_roots: input.additionalRoots ?? null,
        },
        vaultPath: input.vaultPath ?? null,
    });
    return result.status === "connected"
        ? { ...result, session: normalizeBackendSession(result.session) }
        : result;
}

export async function aiForkRuntimeSession(
    runtimeId: string,
    sessionId: string,
    vaultPath: string | null,
    additionalRoots?: string[] | null,
) {
    const session = await invoke<AIBackendSessionPayload>(
        "ai_fork_runtime_session",
        {
            input: {
                runtime_id: runtimeId,
                session_id: sessionId,
                additional_roots: additionalRoots ?? null,
            },
            vaultPath: vaultPath ?? null,
        },
    );
    return normalizeBackendSession(session);
}

export async function aiCreateSession(
    runtimeId: string,
    vaultPath: string | null,
    additionalRoots?: string[] | null,
) {
    const session = await invoke<AIBackendSessionPayload>("ai_create_session", {
        input: {
            runtime_id: runtimeId,
            additional_roots: additionalRoots ?? null,
        },
        vaultPath: vaultPath ?? null,
    });
    return normalizeBackendSession(session);
}

export async function aiSetModel(sessionId: string, modelId: string) {
    assertRuntimeSessionId(sessionId, "change the model");
    const session = await invoke<AIBackendSessionPayload>("ai_set_model", {
        sessionId,
        modelId,
    });
    return normalizeBackendSession(session);
}

export async function aiSetMode(sessionId: string, modeId: string) {
    assertRuntimeSessionId(sessionId, "change the mode");
    const session = await invoke<AIBackendSessionPayload>("ai_set_mode", {
        sessionId,
        modeId,
    });
    return normalizeBackendSession(session);
}

export async function aiSetConfigOption(
    sessionId: string,
    optionId: string,
    value: string,
) {
    assertRuntimeSessionId(sessionId, "change the agent configuration");
    const session = await invoke<AIBackendSessionPayload>(
        "ai_set_config_option",
        {
            input: {
                session_id: sessionId,
                option_id: optionId,
                value,
            },
        },
    );
    return normalizeBackendSession(session);
}

export async function aiSendMessage(
    sessionId: string,
    content: string,
    attachments: AIChatAttachment[],
) {
    assertRuntimeSessionId(sessionId, "send a message");
    const session = await invoke<AIBackendSessionPayload>("ai_send_message", {
        sessionId,
        content,
        attachments,
    });
    return normalizeBackendSession(session);
}

export async function aiStartConversationTurn(input: {
    conversationId: string;
    bindingId: string;
    runtimeId: string;
    sessionId: string;
    selection: ConversationSelection;
}) {
    assertRuntimeSessionId(input.sessionId, "start a conversation turn");
    await invoke("ai_start_conversation_turn", {
        input: {
            conversation_id: input.conversationId,
            binding_id: input.bindingId,
            runtime_id: input.runtimeId,
            session_id: input.sessionId,
            selection: {
                runtime_id: input.selection.runtimeId,
                model_id: input.selection.modelId,
                mode_id: input.selection.modeId,
                options: input.selection.options,
            },
        },
    });
}

export async function aiCancelTurn(sessionId: string) {
    assertRuntimeSessionId(sessionId, "stop the current turn");
    const session = await invoke<AIBackendSessionPayload>("ai_cancel_turn", {
        sessionId,
    });
    return normalizeBackendSession(session);
}

export async function aiRespondPermission(
    sessionId: string,
    requestId: string,
    optionId?: string,
) {
    assertRuntimeSessionId(sessionId, "respond to a permission request");
    const session = await invoke<AIBackendSessionPayload>(
        "ai_respond_permission",
        {
            input: {
                session_id: sessionId,
                request_id: requestId,
                option_id: optionId ?? null,
            },
        },
    );
    return normalizeBackendSession(session);
}

export async function aiRespondUserInput(
    sessionId: string,
    requestId: string,
    answers: Record<string, string[]>,
    action: AIUserInputAction = "accept",
) {
    assertRuntimeSessionId(sessionId, "respond to a user input request");
    const session = await invoke<AIBackendSessionPayload>(
        "ai_respond_user_input",
        {
            input: {
                session_id: sessionId,
                request_id: requestId,
                answers,
                action,
            },
        },
    );
    return normalizeBackendSession(session);
}

export async function aiRespondUrlElicitation(
    sessionId: string,
    requestId: string,
    action: AIUrlElicitationAction,
) {
    assertRuntimeSessionId(sessionId, "respond to a URL elicitation request");
    const session = await invoke<AIBackendSessionPayload>(
        "ai_respond_url_elicitation",
        {
            input: {
                session_id: sessionId,
                request_id: requestId,
                action,
            },
        },
    );
    return normalizeBackendSession(session);
}

export async function aiGetTextFileHash(
    vaultPath: string,
    path: string,
): Promise<string | null> {
    return invoke<string | null>("ai_get_text_file_hash", {
        vaultPath,
        path: toBackendVaultScopedPath(vaultPath, path),
    });
}

export async function aiRestoreTextFile(input: {
    vaultPath: string;
    path: string;
    previousPath?: string | null;
    content?: string | null;
}) {
    return (
        (await invoke<VaultNoteChange | null>("ai_restore_text_file", {
            vaultPath: input.vaultPath,
            path: toBackendVaultScopedPath(input.vaultPath, input.path),
            previousPath:
                typeof input.previousPath === "string"
                    ? toBackendVaultScopedPath(
                          input.vaultPath,
                          input.previousPath,
                      )
                    : null,
            content: input.content ?? null,
        })) ?? null
    );
}

function toBackendVaultScopedPath(vaultPath: string, path: string) {
    return toVaultRelativePath(path, vaultPath) ?? path;
}

export async function listenToAiSessionCreated(
    callback: (session: AIChatSession) => void,
): Promise<UnlistenFn> {
    return listen<AIBackendSessionPayload>(
        AI_SESSION_CREATED_EVENT,
        (event) => {
            callback(normalizeBackendSession(event.payload));
        },
    );
}

export async function listenToAiSessionUpdated(
    callback: (session: AIChatSession) => void,
): Promise<UnlistenFn> {
    return listen<AIBackendSessionPayload>(
        AI_SESSION_UPDATED_EVENT,
        (event) => {
            callback(normalizeBackendSession(event.payload));
        },
    );
}

export async function listenToAiSessionError(
    callback: (payload: AISessionErrorPayload) => void,
): Promise<UnlistenFn> {
    return listen<AISessionErrorPayload>(AI_SESSION_ERROR_EVENT, (event) => {
        callback(event.payload);
    });
}

export async function listenToAiMessageStarted(
    callback: (payload: AIMessageStartedPayload) => void,
): Promise<UnlistenFn> {
    return listen<AIMessageStartedPayload>(
        AI_MESSAGE_STARTED_EVENT,
        (event) => {
            callback(event.payload);
        },
    );
}

export async function listenToAiMessageDelta(
    callback: (payload: AIMessageDeltaPayload) => void,
): Promise<UnlistenFn> {
    return listen<AIMessageDeltaPayload>(AI_MESSAGE_DELTA_EVENT, (event) => {
        callback(event.payload);
    });
}

export async function listenToAiMessageCompleted(
    callback: (payload: AIMessageCompletedPayload) => void,
): Promise<UnlistenFn> {
    return listen<AIMessageCompletedPayload>(
        AI_MESSAGE_COMPLETED_EVENT,
        (event) => {
            callback(event.payload);
        },
    );
}

export async function listenToAiThinkingStarted(
    callback: (payload: AIMessageStartedPayload) => void,
): Promise<UnlistenFn> {
    return listen<AIMessageStartedPayload>(
        AI_THINKING_STARTED_EVENT,
        (event) => {
            callback(event.payload);
        },
    );
}

export async function listenToAiThinkingDelta(
    callback: (payload: AIMessageDeltaPayload) => void,
): Promise<UnlistenFn> {
    return listen<AIMessageDeltaPayload>(AI_THINKING_DELTA_EVENT, (event) => {
        callback(event.payload);
    });
}

export async function listenToAiThinkingCompleted(
    callback: (payload: AIMessageCompletedPayload) => void,
): Promise<UnlistenFn> {
    return listen<AIMessageCompletedPayload>(
        AI_THINKING_COMPLETED_EVENT,
        (event) => {
            callback(event.payload);
        },
    );
}

export async function listenToAiToolActivity(
    callback: (payload: AIToolActivityPayload) => void,
): Promise<UnlistenFn> {
    return listen<AIToolActivityPayload>(AI_TOOL_ACTIVITY_EVENT, (event) => {
        callback(event.payload);
    });
}

export async function listenToAiStatusEvent(
    callback: (payload: AIStatusEventPayload) => void,
): Promise<UnlistenFn> {
    return listen<AIStatusEventPayload>(AI_STATUS_EVENT, (event) => {
        callback(event.payload);
    });
}

export async function listenToAiImageGeneration(
    callback: (payload: AIImageGenerationPayload) => void,
): Promise<UnlistenFn> {
    return listen<AIImageGenerationPayload>(
        AI_IMAGE_GENERATION_EVENT,
        (event) => {
            callback(event.payload);
        },
    );
}

export async function getAiHistoryStorageStatus(
    vaultPath: string,
): Promise<AIHistoryStorageStatus> {
    return invoke<AIHistoryStorageStatus>("ai_get_history_storage_status", {
        vaultPath,
    });
}

export async function reconcileAiHistoryStorage(
    vaultPath: string,
    targetScope: AIStorageScope,
    sourceVaultKey?: string,
): Promise<AIHistoryStorageChangeResult> {
    return invoke<AIHistoryStorageChangeResult>(
        "reconcile_ai_history_storage",
        { vaultPath, targetScope, sourceVaultKey },
    );
}

export async function getAiHistoryRecoveryDiagnostic(
    vaultPath: string,
): Promise<AIHistoryRecoveryDiagnostic> {
    return invoke<AIHistoryRecoveryDiagnostic>(
        "ai_get_history_recovery_diagnostic",
        { vaultPath },
    );
}

export async function getAiHistoryRecoveryRevealPath(
    vaultPath: string,
    root: AIHistoryRecoveryRootId,
): Promise<string> {
    const result = await invoke<{ path: string }>(
        "ai_reveal_history_recovery_root",
        { vaultPath, root },
    );
    return result.path;
}

export async function retryAiHistoryRecovery(
    vaultPath: string,
): Promise<AIHistoryStorageStatus> {
    return invoke<AIHistoryStorageStatus>("ai_retry_history_recovery", {
        vaultPath,
    });
}

export async function adoptAiHistoryStorageIdentity(
    vaultPath: string,
    expectedPreviousFilesystemIdentity: string,
    expectedCurrentFilesystemIdentity: string,
): Promise<AIHistoryStorageStatus> {
    return invoke<AIHistoryStorageStatus>(
        "ai_adopt_history_storage_identity",
        {
            vaultPath,
            expectedPreviousFilesystemIdentity,
            expectedCurrentFilesystemIdentity,
        },
    );
}

export async function listenToAiHistoryStorageChanged(
    callback: (status: AIHistoryStorageStatus) => void,
): Promise<UnlistenFn> {
    return listen<AIHistoryStorageStatus>(
        AI_HISTORY_STORAGE_CHANGED_EVENT,
        (event) => callback(event.payload),
    );
}

export async function aiSaveSessionHistory(
    vaultPath: string,
    history: PersistedSessionHistory,
): Promise<void> {
    await invoke("ai_save_session_history", { vaultPath, history });
}

export interface AIHistoryLoadIssue {
    relative_path: string;
    message: string;
}

export interface AIHistoryInventory {
    histories: PersistedSessionHistory[];
    issues: AIHistoryLoadIssue[];
}

export async function aiLoadSessionInventory(vaultPath: string): Promise<AIHistoryInventory> {
    const result = await invoke<AIHistoryInventory | PersistedSessionHistory[]>("ai_load_session_histories", {
        vaultPath,
        includeMessages: false,
        includeDiagnostics: true,
    });
    // Allows renderer/backend upgrades without interpreting a legacy array as
    // an empty or damaged inventory.
    return Array.isArray(result) ? { histories: result, issues: [] } : result;
}

export async function aiLoadSessionHistories(
    vaultPath: string,
    options?: {
        includeMessages?: boolean;
    },
): Promise<PersistedSessionHistory[]> {
    return invoke<PersistedSessionHistory[]>("ai_load_session_histories", {
        vaultPath,
        includeMessages: options?.includeMessages ?? true,
    });
}

export async function aiLoadSessionHistoryPage(
    vaultPath: string,
    sessionId: string,
    startIndex: number,
    limit: number,
): Promise<PersistedSessionHistoryPage> {
    return invoke<PersistedSessionHistoryPage>("ai_load_session_history_page", {
        vaultPath,
        sessionId,
        startIndex,
        limit,
    });
}

export interface SessionSearchResult {
    session_id: string;
    title: string | null;
    custom_title: string | null;
    updated_at: number;
    matched_messages: {
        message_id: string;
        role: string;
        content_snippet: string;
    }[];
}

export async function aiSearchSessionContent(
    vaultPath: string,
    query: string,
): Promise<SessionSearchResult[]> {
    return invoke<SessionSearchResult[]>("ai_search_session_content", {
        vaultPath,
        query,
    });
}

export async function aiForkSessionHistory(
    vaultPath: string,
    sourceSessionId: string,
): Promise<string> {
    return invoke<string>("ai_fork_session_history", {
        vaultPath,
        sourceSessionId,
    });
}

export async function aiDeleteSessionHistory(
    vaultPath: string,
    sessionId: string,
): Promise<void> {
    await invoke("ai_delete_session_history", { vaultPath, sessionId });
}

export async function aiDeleteAllSessionHistories(
    vaultPath: string,
): Promise<void> {
    await invoke("ai_delete_all_session_histories", { vaultPath });
}

export async function aiDeleteRuntimeSession(sessionId: string): Promise<void> {
    assertRuntimeSessionId(sessionId, "delete a runtime session");
    await invoke("ai_delete_runtime_session", { sessionId });
}

export async function aiDeleteRuntimeSessionsForVault(
    vaultPath: string | null,
): Promise<void> {
    await invoke("ai_delete_runtime_sessions_for_vault", {
        vaultPath: vaultPath ?? null,
    });
}

export async function aiPruneSessionHistories(
    vaultPath: string,
    maxAgeDays: number,
): Promise<number> {
    return invoke<number>("ai_prune_session_histories", {
        vaultPath,
        maxAgeDays,
    });
}

export async function aiRegisterFileBaseline(
    sessionId: string,
    displayPath: string,
    content: string,
): Promise<void> {
    assertRuntimeSessionId(sessionId, "register a file baseline");
    await invoke("ai_register_file_baseline", {
        sessionId,
        displayPath,
        content,
    });
}

export async function listenToAiPermissionRequest(
    callback: (payload: AIPermissionRequestPayload) => void,
): Promise<UnlistenFn> {
    return listen<AIPermissionRequestPayload>(
        AI_PERMISSION_REQUEST_EVENT,
        (event) => {
            callback(event.payload);
        },
    );
}

export async function listenToAiUserInputRequest(
    callback: (payload: AIUserInputRequestPayload) => void,
): Promise<UnlistenFn> {
    return listen<AIUserInputRequestPayload>(
        AI_USER_INPUT_REQUEST_EVENT,
        (event) => {
            callback(event.payload);
        },
    );
}

export async function listenToAiUrlElicitationRequest(
    callback: (payload: AIUrlElicitationRequestPayload) => void,
): Promise<UnlistenFn> {
    return listen<AIUrlElicitationRequestPayload>(
        AI_URL_ELICITATION_REQUEST_EVENT,
        (event) => {
            callback(event.payload);
        },
    );
}

export async function listenToAiPlanUpdated(
    callback: (payload: AIPlanUpdatePayload) => void,
): Promise<UnlistenFn> {
    return listen<AIPlanUpdatePayload>(AI_PLAN_UPDATED_EVENT, (event) => {
        callback(event.payload);
    });
}

export async function listenToAiAvailableCommandsUpdated(
    callback: (payload: AIAvailableCommandsPayload) => void,
): Promise<UnlistenFn> {
    return listen<AIAvailableCommandsPayload>(
        AI_AVAILABLE_COMMANDS_UPDATED_EVENT,
        (event) => {
            callback(event.payload);
        },
    );
}

export async function listenToAiRuntimeConnection(
    callback: (payload: AIRuntimeConnectionPayload) => void,
): Promise<UnlistenFn> {
    return listen<AIRuntimeConnectionPayload>(
        AI_RUNTIME_CONNECTION_EVENT,
        (event) => {
            callback(event.payload);
        },
    );
}

export async function listenToAiTokenUsage(
    callback: (payload: AITokenUsagePayload) => void,
): Promise<UnlistenFn> {
    return listen<AITokenUsagePayload>(AI_TOKEN_USAGE_EVENT, (event) => {
        callback(event.payload);
    });
}

export async function listenToAiAuthTerminalStarted(
    callback: (payload: AIAuthTerminalSessionSnapshot) => void,
): Promise<UnlistenFn> {
    return listen<AIAuthTerminalSessionSnapshot>(
        AI_AUTH_TERMINAL_STARTED_EVENT,
        (event) => {
            callback(event.payload);
        },
    );
}

export async function listenToAiAuthTerminalOutput(
    callback: (payload: AIAuthTerminalOutputPayload) => void,
): Promise<UnlistenFn> {
    return listen<AIAuthTerminalOutputPayload>(
        AI_AUTH_TERMINAL_OUTPUT_EVENT,
        (event) => {
            callback(event.payload);
        },
    );
}

export async function listenToAiAuthTerminalExited(
    callback: (payload: AIAuthTerminalSessionSnapshot) => void,
): Promise<UnlistenFn> {
    return listen<AIAuthTerminalSessionSnapshot>(
        AI_AUTH_TERMINAL_EXITED_EVENT,
        (event) => {
            callback(event.payload);
        },
    );
}

export async function listenToAiAuthTerminalError(
    callback: (payload: AIAuthTerminalErrorPayload) => void,
): Promise<UnlistenFn> {
    return listen<AIAuthTerminalErrorPayload>(
        AI_AUTH_TERMINAL_ERROR_EVENT,
        (event) => {
            callback(event.payload);
        },
    );
}
