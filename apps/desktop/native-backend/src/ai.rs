mod codex_prompts;
mod codex_v2;
mod turns;
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    mpsc::{self, Sender},
    Arc, Mutex, OnceLock,
};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use agent_client_protocol::schema::ProtocolVersion;
use agent_client_protocol::v1::schema::{
    AuthenticateRequest, AvailableCommand, AvailableCommandInput, AvailableCommandsUpdate,
    CancelNotification, ClientCapabilities, CompleteElicitationNotification, ContentBlock,
    ContentChunk, CreateElicitationRequest, CreateElicitationResponse, ElicitationAcceptAction,
    ElicitationAction, ElicitationCapabilities, ElicitationContentValue,
    ElicitationFormCapabilities, ElicitationMode, ElicitationPropertySchema, ElicitationSchema,
    ElicitationScope, ElicitationUrlCapabilities, EmbeddedResource, EmbeddedResourceResource,
    FileSystemCapabilities, ImageContent, Implementation, InitializeRequest, InitializeResponse,
    LoadSessionRequest, LogoutRequest, Meta, MultiSelectItems, NewSessionRequest, PermissionOption,
    PermissionOptionKind, Plan, PlanEntryPriority, PlanEntryStatus, PromptRequest,
    RequestPermissionOutcome, RequestPermissionRequest, RequestPermissionResponse,
    ResumeSessionRequest, SelectedPermissionOutcome, SessionConfigKind, SessionConfigOption,
    SessionConfigOptionCategory, SessionConfigSelectOptions, SessionId, SessionInfoUpdate,
    SessionModeState, SessionNotification, SessionUpdate, SetSessionConfigOptionRequest,
    SetSessionModeRequest, TextResourceContents, ToolCall, ToolCallContent, ToolCallStatus,
    ToolCallUpdate, ToolKind,
};
use agent_client_protocol::{v1::ConnectionTo, Agent, ByteStreams, Client};
use agent_client_protocol_schema::v1::LlmProtocol;
use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use neverwrite_ai::{
    custom_runtimes::{is_custom_acp_runtime_id, CustomAcpRuntimeDefinitionInput},
    AcpContinuationStrategy, AiAuthMethod, AiClaudeProviderRouting, AiConfigOption,
    AiConfigOptionCategory, AiConfigSelectOption, AiFileDiffPayload, AiImageGenerationPayload,
    AiMessageCompletedPayload, AiMessageDeltaPayload, AiMessageStartedPayload, AiModeOption,
    AiModelOption, AiPermissionOptionPayload, AiPermissionRequestPayload, AiPlanEntryPayload,
    AiPlanUpdatePayload, AiRuntimeBinarySource, AiRuntimeConnectionPayload, AiRuntimeDescriptor,
    AiRuntimeOption, AiRuntimeSetupStatus, AiSession, AiSessionErrorPayload, AiSessionStatus,
    AiStatusEventPayload, AiTokenUsageCostPayload, AiTokenUsagePayload,
    AiToolActivityActionPayload, AiToolActivityPayload, AiUrlElicitationRequestPayload,
    AiUserInputQuestionOptionPayload, AiUserInputQuestionPayload, AiUserInputRequestPayload,
    DiscardedAdditionalRoot, DiscardedAdditionalRootReason, ToolDiffState,
    AI_AUTH_TERMINAL_ERROR_EVENT, AI_AUTH_TERMINAL_EXITED_EVENT, AI_AUTH_TERMINAL_OUTPUT_EVENT,
    AI_AUTH_TERMINAL_STARTED_EVENT, AI_AVAILABLE_COMMANDS_UPDATED_EVENT, AI_IMAGE_GENERATION_EVENT,
    AI_MESSAGE_COMPLETED_EVENT, AI_MESSAGE_DELTA_EVENT, AI_MESSAGE_STARTED_EVENT,
    AI_PERMISSION_REQUEST_EVENT, AI_PLAN_UPDATED_EVENT, AI_RUNTIME_CONNECTION_EVENT,
    AI_SESSION_CREATED_EVENT, AI_SESSION_ERROR_EVENT, AI_SESSION_UPDATED_EVENT, AI_STATUS_EVENT,
    AI_THINKING_COMPLETED_EVENT, AI_THINKING_DELTA_EVENT, AI_THINKING_STARTED_EVENT,
    AI_TOKEN_USAGE_EVENT, AI_TOOL_ACTIVITY_EVENT, AI_URL_ELICITATION_REQUEST_EVENT,
    AI_USER_INPUT_REQUEST_EVENT, CLAUDE_RUNTIME_ID, CODEX_RUNTIME_ID, GROK_RUNTIME_ID,
    KILO_RUNTIME_ID, OPENCODE_RUNTIME_ID, PI_RUNTIME_ID,
};
use portable_pty::{
    native_pty_system, Child as PtyChild, ChildKiller, CommandBuilder, MasterPty, PtySize,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::AsyncReadExt as TokioAsyncReadExt;
use tokio::{process::Command, runtime::Builder, sync::oneshot};
use tokio_util::compat::{TokioAsyncReadCompatExt, TokioAsyncWriteCompatExt};

use crate::{
    acp_providers,
    custom_acp::{revalidate_custom_acp_launch, CustomAcpLaunchSnapshot, CustomAcpRuntimeManager},
    runtime_catalog::{
        ProcessEnvironmentPolicy, RuntimeDefinition, RuntimeProductProfile, RUNTIME_CATALOG,
    },
    RpcOutput,
};

static SESSION_COUNTER: AtomicU64 = AtomicU64::new(1);
static ACP_PROCESS_COUNTER: AtomicU64 = AtomicU64::new(1);
const ELECTRON_AI_INTERACTIVE_AUTH_UNAVAILABLE: &str = "Interactive AI authentication is not available in Electron yet. Use an existing CLI login, an environment/API key, or a custom gateway.";
const GROK_LOGIN_INVALIDATED_MESSAGE: &str =
    "Grok login looks invalid or expired. Run Grok login again to reconnect.";
const CLAUDE_LOGIN_INVALIDATED_MESSAGE: &str =
    "Claude login looks invalid or expired. Run Claude subscription login again to reconnect.";
const CLAUDE_AUTH_STATUS_TIMEOUT: Duration = Duration::from_secs(3);
const CLAUDE_AUTH_STATUS_CACHE_TTL: Duration = Duration::from_secs(5);
const CLAUDE_AUTH_STATUS_POLL_INTERVAL: Duration = Duration::from_millis(10);
const CLAUDE_AUTH_STATUS_MAX_OUTPUT_BYTES: u64 = 64 * 1024;
const GROK_STORED_XAI_API_KEY_INVALID_MESSAGE: &str =
    "Stored xAI API key looks invalid. Add a new xAI API key to reconnect Grok.";
const GROK_INHERITED_XAI_API_KEY_INVALID_MESSAGE: &str =
    "Inherited XAI_API_KEY looks invalid. Update the environment variable to reconnect Grok.";
const AGENT_WRITE_ORIGIN_WINDOW: Duration = Duration::from_secs(15);
const MAX_TERMINAL_SUMMARY_CHARS: usize = 8_000;
const MAX_NATIVE_IMAGE_ATTACHMENT_BYTES: u64 = 10 * 1024 * 1024;
const CONSERVATIVE_NATIVE_BASE64_IMAGE_ATTACHMENT_BYTES: u64 = 5 * 1024 * 1024;
const CONSERVATIVE_NATIVE_BASE64_RAW_IMAGE_ATTACHMENT_BYTES: u64 =
    (CONSERVATIVE_NATIVE_BASE64_IMAGE_ATTACHMENT_BYTES / 4) * 3;
const GROK_NATIVE_IMAGE_ATTACHMENT_BYTES: u64 = 20 * 1024 * 1024;
const MAX_NATIVE_IMAGE_ATTACHMENTS_PER_MESSAGE: usize = 12;
const ACP_STATUS_EVENT_TYPE_KEY: &str = "neverwriteEventType";
const ACP_STATUS_KIND_KEY: &str = "neverwriteStatusKind";
const ACP_STATUS_EMPHASIS_KEY: &str = "neverwriteStatusEmphasis";
const ACP_IMAGE_GENERATION_EVENT_TYPE: &str = "image_generation";
const NEVERWRITE_ACTIVITY_STARTED_AT_MS_KEY: &str = "neverwriteActivityStartedAtMs";
const NEVERWRITE_STATUS_EVENT_ID_PREFIX: &str = "neverwrite:status:";
const NEVERWRITE_STATUS_TURN_EVENT_ID_PREFIX: &str = "neverwrite:status:turn:";
const CODEX_ACP_EVENT_TYPE_KEY: &str = "codexAcpEventType";
const CODEX_ACP_PARENT_SESSION_ID_KEY: &str = "codexAcpParentSessionId";
const CODEX_ACP_PARENT_THREAD_ID_KEY: &str = "codexAcpParentThreadId";
const CODEX_ACP_CHILD_SESSION_ID_KEY: &str = "codexAcpChildSessionId";
const CODEX_ACP_CHILD_THREAD_ID_KEY: &str = "codexAcpChildThreadId";
const CODEX_ACP_AGENT_NICKNAME_KEY: &str = "codexAcpAgentNickname";
const MAX_COMPLETED_URL_ELICITATION_IDS: usize = 256;
const CODEX_ACP_AGENT_STATUS_KEY: &str = "codexAcpAgentStatus";
const CODEX_ACP_AGENT_STATUSES_KEY: &str = "codexAcpAgentStatuses";
const CODEX_ACP_MODEL_KEY: &str = "codexAcpModel";
const CODEX_ACP_REASONING_EFFORT_KEY: &str = "codexAcpReasoningEffort";
const CODEX_ACP_CWD_KEY: &str = "codexAcpCwd";
const CODEX_ACP_SUBAGENT_CREATED_EVENT_TYPE: &str = "subagent_session_created";
const CODEX_ACP_SUBAGENT_BREADCRUMB_EVENT_TYPE: &str = "subagent_breadcrumb";
const CODEX_ACP_SUBAGENT_EVENT_TYPE_KEY: &str = "codexAcpSubagentEventType";
const CODEX_ACP_TURN_LIFECYCLE_EVENT_TYPE: &str = "turn_lifecycle";
const CODEX_ACP_TURN_EVENT_TYPE_KEY: &str = "codexAcpTurnEventType";
const CODEX_ACP_TURN_ID_KEY: &str = "codexAcpTurnId";
const CODEX_ACP_TURN_STARTED_EVENT_TYPE: &str = "turn_started";
const CODEX_ACP_TURN_COMPLETE_EVENT_TYPE: &str = "turn_complete";
const CODEX_ACP_TURN_ABORTED_EVENT_TYPE: &str = "turn_aborted";
const CODEX_ACP_SHUTDOWN_COMPLETE_EVENT_TYPE: &str = "shutdown_complete";

fn neverwrite_acp_client_capabilities(runtime_id: &str) -> ClientCapabilities {
    let capabilities = ClientCapabilities::new().fs(FileSystemCapabilities::new());
    let capabilities = if runtime_id == CODEX_RUNTIME_ID {
        capabilities.subagents(agent_client_protocol::v1::schema::SubagentCapabilities::new())
    } else {
        capabilities
    };
    // Keep Grok's advertised surface unchanged when moving to the shared actor.
    if runtime_id == GROK_RUNTIME_ID {
        return capabilities;
    }
    // Capability matrix for this integration stage:
    // - fs: supported and advertised.
    // - elicitation.form: supported by NeverWrite's user-input bridge.
    // - elicitation.url: supported by NeverWrite's URL completion bridge.
    capabilities.elicitation(
        ElicitationCapabilities::new()
            .form(ElicitationFormCapabilities::new())
            .url(ElicitationUrlCapabilities::new()),
    )
}
const CODEX_ACP_SUBAGENT_CLOSE_END_EVENT_TYPE: &str = "close_end";
const CODEX_ACP_SUBAGENT_INTERACTION_END_EVENT_TYPE: &str = "interaction_end";
const CODEX_ACP_SUBAGENT_RESUME_END_EVENT_TYPE: &str = "resume_end";
const CODEX_ACP_SUBAGENT_WAITING_END_EVENT_TYPE: &str = "waiting_end";
const AUTH_TERMINAL_DEFAULT_COLS: u16 = 100;
const AUTH_TERMINAL_DEFAULT_ROWS: u16 = 28;
const AUTH_TERMINAL_MONITOR_INTERVAL: Duration = Duration::from_millis(120);
const AUTH_TERMINAL_OUTPUT_CHUNK_SIZE: usize = 4096;
const ACP_SESSION_START_TIMEOUT: Duration = Duration::from_secs(15);
const DISCARDED_START_MESSAGE: &str = "The chat was closed before its AI runtime was ready.";
/// The app terminates the backend 1.5 seconds after asking it to close.
const DISCARDED_START_TIMEOUT: Duration = Duration::from_secs(1);
const ACP_STDERR_DRAIN_TIMEOUT: Duration = Duration::from_millis(250);
const ACP_RUNTIME_CONFIGURATION_ERROR_MARKER: &[u8] = b"error loading config:";
const ACP_RUNTIME_CONFIGURATION_INVALID_DIAGNOSTIC: &str =
    "The AI runtime configuration is invalid.";
const RUNTIME_SETUP_STORE_VERSION: u32 = 2;
const RUNTIME_SECRET_SERVICE: &str = "NeverWrite AI Provider Secrets";
const RUNTIME_SECRET_SERVICE_ENV: &str = "NEVERWRITE_AI_SECRET_SERVICE";
const RUNTIME_SECRET_STORE_MODE_ENV: &str = "NEVERWRITE_AI_SECRET_STORE";
const LEGACY_GEMINI_RUNTIME_ID: &str = "gemini-acp";
const LEGACY_GEMINI_SECRET_ENV_KEYS: &[&str] = &["GEMINI_API_KEY", "GOOGLE_API_KEY"];
const RUNTIME_SETUP_LOAD_ERROR_MESSAGE: &str = "Secure credential storage is unavailable. Reconnect this AI provider or configure an environment variable before starting a session.";
const OPENCODE_AUTH_UNVERIFIED_MESSAGE: &str = "OpenCode auth is managed by the OpenCode CLI. NeverWrite could not verify local OpenCode credentials, but OpenCode may still use /connect, environment variables, or a project .env.";
const CLAUDE_PROVIDER_ROUTING_ENV_KEYS: &[&str] = &[
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_BEDROCK_BASE_URL",
    "ANTHROPIC_VERTEX_BASE_URL",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "ANTHROPIC_VERTEX_PROJECT_ID",
    "CLOUD_ML_REGION",
    "ANTHROPIC_CUSTOM_HEADERS",
    "AWS_BEARER_TOKEN_BEDROCK",
];

#[derive(Debug, Clone)]
struct TerminalExitMeta {
    exit_code: Option<i64>,
    signal: Option<String>,
}

#[derive(Debug, Clone, Default)]
struct AgentWriteTracker {
    paths: Arc<Mutex<HashMap<PathBuf, Instant>>>,
}

impl AgentWriteTracker {
    fn mark_path(&self, path: PathBuf) {
        if let Ok(mut guard) = self.paths.lock() {
            Self::prune_expired(&mut guard);
            guard.insert(path, Instant::now());
        }
    }

    fn has_recent_match(&self, path: &Path) -> bool {
        self.paths
            .lock()
            .map(|mut guard| {
                Self::prune_expired(&mut guard);
                guard.contains_key(path)
            })
            .unwrap_or(false)
    }

    fn prune_expired(paths: &mut HashMap<PathBuf, Instant>) {
        paths.retain(|_, marked_at| marked_at.elapsed() <= AGENT_WRITE_ORIGIN_WINDOW);
    }
}

#[derive(Debug, Clone, Deserialize)]
struct AiSecretPatch {
    action: String,
    value: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct AiRuntimeSetupPayload {
    custom_binary_path: Option<String>,
    #[serde(default)]
    claude_provider_routing: Option<ClaudeProviderRouting>,
    #[serde(default)]
    codex_api_key: Option<AiSecretPatch>,
    #[serde(default)]
    openai_api_key: Option<AiSecretPatch>,
    #[serde(default)]
    xai_api_key: Option<AiSecretPatch>,
    #[serde(default)]
    kilo_api_key: Option<AiSecretPatch>,
    gateway_base_url: Option<String>,
    #[serde(default)]
    gateway_headers: Option<AiSecretPatch>,
    anthropic_base_url: Option<String>,
    anthropic_bedrock_base_url: Option<String>,
    #[serde(default)]
    anthropic_custom_headers: Option<AiSecretPatch>,
    #[serde(default)]
    anthropic_auth_token: Option<AiSecretPatch>,
    #[serde(default)]
    anthropic_api_key: Option<AiSecretPatch>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ClaudeProviderRouting {
    Default,
    Anthropic {
        base_url: String,
    },
    Bedrock {
        base_url: String,
    },
    Vertex {
        base_url: String,
        project_id: String,
        region: String,
    },
}

impl From<&ClaudeProviderRouting> for AiClaudeProviderRouting {
    fn from(routing: &ClaudeProviderRouting) -> Self {
        match routing {
            ClaudeProviderRouting::Default => Self::Default,
            ClaudeProviderRouting::Anthropic { base_url } => Self::Anthropic {
                base_url: base_url.clone(),
            },
            ClaudeProviderRouting::Bedrock { base_url } => Self::Bedrock {
                base_url: base_url.clone(),
            },
            ClaudeProviderRouting::Vertex {
                base_url,
                project_id,
                region,
            } => Self::Vertex {
                base_url: base_url.clone(),
                project_id: project_id.clone(),
                region: region.clone(),
            },
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AiAuthTerminalStartInput {
    runtime_id: String,
    method_id: Option<String>,
    vault_path: Option<String>,
    custom_binary_path: Option<String>,
    cols: Option<u16>,
    rows: Option<u16>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AiAuthTerminalWriteInput {
    session_id: String,
    data: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AiAuthTerminalResizeInput {
    session_id: String,
    cols: u16,
    rows: u16,
}

#[derive(Debug, Clone, Deserialize)]
struct AiRuntimeSessionInput {
    runtime_id: String,
    session_id: String,
    additional_roots: Option<Vec<String>>,
}

#[derive(Debug, Clone, Deserialize)]
struct AiCreateSessionInput {
    runtime_id: String,
    additional_roots: Option<Vec<String>>,
}

#[derive(Debug, Clone, Deserialize)]
struct AiConversationTurnSelectionInput {
    runtime_id: String,
    model_id: String,
    mode_id: String,
    #[serde(default)]
    options: HashMap<String, String>,
}

#[derive(Debug, Clone, Deserialize)]
struct AiStartConversationTurnInput {
    conversation_id: String,
    binding_id: String,
    runtime_id: String,
    session_id: String,
    selection: AiConversationTurnSelectionInput,
}

#[derive(Debug, Clone, Deserialize)]
struct AiCustomRuntimeContinuationInput {
    runtime_id: String,
    runtime_session_id: String,
    runtime_launch_fingerprint: String,
    continuation_strategy: AcpContinuationStrategy,
    confirmed_launch_fingerprint: Option<String>,
    additional_roots: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
enum CustomRuntimeContinuationResult {
    Connected {
        session: Box<AiSession>,
    },
    ConfirmationRequired {
        #[serde(rename = "runtimeId")]
        runtime_id: String,
        #[serde(rename = "displayName")]
        display_name: String,
        #[serde(rename = "launchFingerprint")]
        launch_fingerprint: String,
        message: String,
    },
    TranscriptOnly {
        message: String,
    },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AiUpdateCustomRuntimeInput {
    id: String,
    definition: CustomAcpRuntimeDefinitionInput,
}

#[derive(Debug, Clone, Deserialize)]
struct AiCustomRuntimeIdInput {
    id: String,
}

#[derive(Debug, Clone, Deserialize)]
struct AiSetConfigOptionInput {
    session_id: String,
    option_id: String,
    value: String,
}

#[derive(Debug, Clone, Deserialize)]
struct AiRespondPermissionInput {
    session_id: String,
    request_id: String,
    option_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct AiRespondUserInputInput {
    session_id: String,
    request_id: String,
    answers: HashMap<String, Vec<String>>,
    action: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct AiRespondUrlElicitationInput {
    session_id: String,
    request_id: String,
    action: String,
}

#[derive(Debug, Clone, Deserialize)]
struct AiAttachmentInput {
    label: String,
    path: Option<String>,
    content: Option<String>,
    #[serde(rename = "type")]
    attachment_type: Option<String>,
    #[serde(rename = "noteId")]
    note_id: Option<String>,
    #[serde(rename = "filePath")]
    file_path: Option<String>,
    #[serde(rename = "mimeType")]
    mime_type: Option<String>,
    #[serde(rename = "managedAttachmentId")]
    managed_attachment_id: Option<String>,
    #[serde(rename = "fileName")]
    file_name: Option<String>,
    #[serde(skip)]
    managed_bytes: Option<Vec<u8>>,
    transcription: Option<String>,
    #[serde(rename = "startLine")]
    start_line: Option<u32>,
    #[serde(rename = "endLine")]
    end_line: Option<u32>,
}

#[derive(Debug, Clone, Default)]
struct RuntimeSetupState {
    custom_binary_path: Option<String>,
    claude_provider_routing: Option<ClaudeProviderRouting>,
    auth_ready: bool,
    auth_method: Option<String>,
    suppress_persisted_auth: bool,
    auth_invalidated_at_ms: Option<u64>,
    has_gateway_config: bool,
    has_gateway_url: bool,
    message: Option<String>,
    env: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedRuntimeSetupFile {
    version: u32,
    runtimes: HashMap<String, PersistedRuntimeSetupState>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedRuntimeSetupState {
    custom_binary_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    claude_provider_routing: Option<ClaudeProviderRouting>,
    auth_method: Option<String>,
    #[serde(default)]
    auth_invalidated_at_ms: Option<u64>,
    #[serde(default)]
    env: HashMap<String, String>,
    #[serde(default)]
    secret_env_keys: Vec<String>,
}

trait RuntimeSecretStore: Send + Sync {
    fn get_secret(&self, runtime_id: &str, env_key: &str) -> Result<Option<String>, String>;
    fn set_secret(&self, runtime_id: &str, env_key: &str, value: &str) -> Result<(), String>;
    fn delete_secret(&self, runtime_id: &str, env_key: &str) -> Result<(), String>;
}

#[derive(Debug)]
struct OsRuntimeSecretStore {
    service_name: String,
}

impl OsRuntimeSecretStore {
    fn from_env() -> Self {
        Self {
            service_name: runtime_secret_service_name(
                std::env::var(RUNTIME_SECRET_SERVICE_ENV).ok().as_deref(),
            ),
        }
    }

    fn entry(&self, runtime_id: &str, env_key: &str) -> Result<keyring::Entry, String> {
        keyring::Entry::new(
            &self.service_name,
            &runtime_secret_account(runtime_id, env_key),
        )
        .map_err(|error| format!("Secure credential storage is unavailable: {error}"))
    }
}

impl RuntimeSecretStore for OsRuntimeSecretStore {
    fn get_secret(&self, runtime_id: &str, env_key: &str) -> Result<Option<String>, String> {
        match self.entry(runtime_id, env_key)?.get_password() {
            Ok(value) => Ok(normalize_optional_string(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(format!(
                "Failed to read AI provider secret from secure storage: {error}"
            )),
        }
    }

    fn set_secret(&self, runtime_id: &str, env_key: &str, value: &str) -> Result<(), String> {
        self.entry(runtime_id, env_key)?
            .set_password(value)
            .map_err(|error| {
                format!("Failed to save AI provider secret to secure storage: {error}")
            })
    }

    fn delete_secret(&self, runtime_id: &str, env_key: &str) -> Result<(), String> {
        match self.entry(runtime_id, env_key)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(error) => Err(format!(
                "Failed to remove AI provider secret from secure storage: {error}"
            )),
        }
    }
}

#[derive(Default)]
struct InMemoryRuntimeSecretStore {
    values: Mutex<HashMap<(String, String), String>>,
}

impl RuntimeSecretStore for InMemoryRuntimeSecretStore {
    fn get_secret(&self, runtime_id: &str, env_key: &str) -> Result<Option<String>, String> {
        Ok(self
            .values
            .lock()
            .map_err(|error| format!("Test secret store lock error: {error}"))?
            .get(&(runtime_id.to_string(), env_key.to_string()))
            .cloned())
    }

    fn set_secret(&self, runtime_id: &str, env_key: &str, value: &str) -> Result<(), String> {
        self.values
            .lock()
            .map_err(|error| format!("Test secret store lock error: {error}"))?
            .insert(
                (runtime_id.to_string(), env_key.to_string()),
                value.to_string(),
            );
        Ok(())
    }

    fn delete_secret(&self, runtime_id: &str, env_key: &str) -> Result<(), String> {
        self.values
            .lock()
            .map_err(|error| format!("Test secret store lock error: {error}"))?
            .remove(&(runtime_id.to_string(), env_key.to_string()));
        Ok(())
    }
}

#[derive(Clone)]
struct RuntimeSetupStore {
    path: PathBuf,
    secrets: Arc<dyn RuntimeSecretStore>,
    updating: Arc<Mutex<()>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RuntimeSecretStoreMode {
    OsKeyring,
    InMemory,
}

impl RuntimeSetupStore {
    fn new(path: PathBuf) -> Self {
        Self::with_secret_store(path, Self::default_secret_store())
    }

    fn with_secret_store(path: PathBuf, secrets: Arc<dyn RuntimeSecretStore>) -> Self {
        Self {
            path,
            secrets,
            updating: Arc::default(),
        }
    }

    /// Held from reading the setup to storing it. Requests that change it can
    /// overlap, and the last one must not undo the others.
    fn begin_update(&self) -> std::sync::MutexGuard<'_, ()> {
        self.updating
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn default_secret_store() -> Arc<dyn RuntimeSecretStore> {
        match runtime_secret_store_mode_from_env(
            std::env::var(RUNTIME_SECRET_STORE_MODE_ENV).ok().as_deref(),
        ) {
            RuntimeSecretStoreMode::OsKeyring => Arc::new(OsRuntimeSecretStore::from_env()),
            // This is intentionally opt-in for CI/smoke tests that run without a
            // desktop keyring service. Production keeps using OS secure storage.
            RuntimeSecretStoreMode::InMemory => Arc::new(InMemoryRuntimeSecretStore::default()),
        }
    }

    fn load(&self) -> Result<HashMap<String, RuntimeSetupState>, String> {
        self.cleanup_removed_runtime_secrets_best_effort();
        let raw = match std::fs::read_to_string(&self.path) {
            Ok(raw) => raw,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(HashMap::new()),
            Err(error) => {
                return Err(format!("Failed to read AI runtime setup store: {error}"));
            }
        };
        let persisted: PersistedRuntimeSetupFile = serde_json::from_str(&raw)
            .map_err(|error| format!("Failed to parse AI runtime setup store: {error}"))?;
        if !matches!(persisted.version, 1 | RUNTIME_SETUP_STORE_VERSION) {
            return Ok(HashMap::new());
        }

        let mut setup = HashMap::new();
        let mut should_rewrite_store = false;
        for (runtime_id, persisted_setup) in persisted.runtimes {
            if validate_runtime_id(&runtime_id).is_err() {
                should_rewrite_store = true;
                continue;
            }
            let mut env = HashMap::new();
            for (key, value) in persisted_setup.env {
                let Some(value) = normalize_optional_string(value) else {
                    continue;
                };
                if is_secret_runtime_env_key(&key) {
                    should_rewrite_store = true;
                    if is_secret_env_key_for_runtime(&runtime_id, &key) {
                        self.secrets.set_secret(&runtime_id, &key, &value)?;
                        env.insert(key, value);
                    }
                    // Cross-runtime secrets are intentionally dropped instead of being
                    // written to this runtime's credential namespace.
                    continue;
                } else {
                    env.insert(key, value);
                }
            }
            let mut secret_env_keys = persisted_setup
                .secret_env_keys
                .into_iter()
                .filter(|key| {
                    let allowed = is_secret_env_key_for_runtime(&runtime_id, key);
                    if !allowed && is_secret_runtime_env_key(key) {
                        should_rewrite_store = true;
                    }
                    allowed
                })
                .collect::<HashSet<_>>();
            for key in env
                .keys()
                .filter(|key| is_secret_env_key_for_runtime(&runtime_id, key))
            {
                secret_env_keys.insert(key.clone());
            }
            for key in secret_env_keys {
                if env.contains_key(&key) {
                    continue;
                }
                if let Some(value) = self.secrets.get_secret(&runtime_id, &key)? {
                    env.insert(key, value);
                }
            }
            let mut runtime_setup = RuntimeSetupState {
                custom_binary_path: persisted_setup
                    .custom_binary_path
                    .and_then(normalize_optional_string),
                claude_provider_routing: if runtime_id == CLAUDE_RUNTIME_ID {
                    persisted_setup.claude_provider_routing
                } else {
                    None
                },
                auth_method: persisted_setup
                    .auth_method
                    .and_then(normalize_optional_string),
                auth_invalidated_at_ms: persisted_setup.auth_invalidated_at_ms,
                env,
                ..RuntimeSetupState::default()
            };
            refresh_runtime_setup_flags(&runtime_id, &mut runtime_setup);
            if !runtime_setup.auth_method.as_deref().is_some_and(|method| {
                should_persist_auth_method(&runtime_id, &runtime_setup, method)
            }) {
                runtime_setup.auth_method =
                    local_auth_method_for_runtime(&runtime_id, &runtime_setup);
            }
            runtime_setup.auth_ready = has_local_auth_config(&runtime_id, &runtime_setup);
            setup.insert(runtime_id, runtime_setup);
        }
        if should_rewrite_store {
            self.save(&setup)?;
        }
        Ok(setup)
    }

    fn cleanup_removed_runtime_secrets_best_effort(&self) {
        for env_key in LEGACY_GEMINI_SECRET_ENV_KEYS {
            let _ = self
                .secrets
                .delete_secret(LEGACY_GEMINI_RUNTIME_ID, env_key);
        }
    }

    fn save(&self, setup: &HashMap<String, RuntimeSetupState>) -> Result<(), String> {
        let runtimes = setup
            .iter()
            .filter_map(
                |(runtime_id, setup)| match PersistedRuntimeSetupState::from_runtime_setup(
                    runtime_id,
                    setup,
                    self.secrets.as_ref(),
                ) {
                    Ok(Some(persisted_setup)) => Some(Ok((runtime_id.clone(), persisted_setup))),
                    Ok(None) => None,
                    Err(error) => Some(Err(error)),
                },
            )
            .collect::<Result<HashMap<_, _>, _>>()?;

        if runtimes.is_empty() {
            match std::fs::remove_file(&self.path) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => {
                    return Err(format!("Failed to remove AI runtime setup store: {error}"));
                }
            }
            return Ok(());
        }

        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|error| format!("Failed to create AI runtime setup directory: {error}"))?;
        }

        let persisted = PersistedRuntimeSetupFile {
            version: RUNTIME_SETUP_STORE_VERSION,
            runtimes,
        };
        let encoded = serde_json::to_vec_pretty(&persisted)
            .map_err(|error| format!("Failed to encode AI runtime setup store: {error}"))?;
        let temp_path = self.path.with_extension(format!(
            "json.tmp-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|duration| duration.as_nanos())
                .unwrap_or_default()
        ));
        write_secret_file(&temp_path, &encoded)?;
        replace_secret_file(&temp_path, &self.path).map_err(|error| {
            let _ = std::fs::remove_file(&temp_path);
            format!("Failed to replace AI runtime setup store: {error}")
        })
    }
}

fn runtime_secret_store_mode_from_env(value: Option<&str>) -> RuntimeSecretStoreMode {
    match value.map(str::trim) {
        Some("memory") => RuntimeSecretStoreMode::InMemory,
        _ => RuntimeSecretStoreMode::OsKeyring,
    }
}

fn runtime_secret_service_name(value: Option<&str>) -> String {
    value
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(RUNTIME_SECRET_SERVICE)
        .to_string()
}

impl Default for RuntimeSetupStore {
    fn default() -> Self {
        Self::new(app_data_dir().join("ai").join("runtime-setup.json"))
    }
}

#[cfg(test)]
impl RuntimeSetupStore {
    fn in_memory_for_tests() -> Self {
        let path = std::env::temp_dir()
            .join(format!(
                "neverwrite-ai-runtime-test-{}",
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|duration| duration.as_nanos())
                    .unwrap_or_default()
            ))
            .join("runtime-setup.json");
        Self::with_secret_store(path, Arc::new(InMemoryRuntimeSecretStore::default()))
    }
}

impl PersistedRuntimeSetupState {
    fn from_runtime_setup(
        runtime_id: &str,
        setup: &RuntimeSetupState,
        secrets: &dyn RuntimeSecretStore,
    ) -> Result<Option<Self>, String> {
        reconcile_runtime_secrets(runtime_id, setup, secrets)?;
        let env = setup
            .env
            .iter()
            .filter(|(key, _)| !is_secret_runtime_env_key(key))
            .filter(|(_, value)| !value.trim().is_empty())
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect::<HashMap<_, _>>();
        let mut secret_env_keys = setup
            .env
            .iter()
            .filter(|(key, value)| {
                is_secret_env_key_for_runtime(runtime_id, key) && !value.trim().is_empty()
            })
            .map(|(key, _)| key.clone())
            .collect::<Vec<_>>();
        secret_env_keys.sort();
        let custom_binary_path = setup
            .custom_binary_path
            .clone()
            .and_then(normalize_optional_string);
        let auth_method = setup
            .auth_method
            .clone()
            .and_then(normalize_optional_string)
            .filter(|method| should_persist_auth_method(runtime_id, setup, method));
        let auth_invalidated_at_ms = setup.auth_invalidated_at_ms;
        let claude_provider_routing = if runtime_id == CLAUDE_RUNTIME_ID {
            setup.claude_provider_routing.clone()
        } else {
            None
        };

        if custom_binary_path.is_none()
            && claude_provider_routing.is_none()
            && auth_method.is_none()
            && auth_invalidated_at_ms.is_none()
            && env.is_empty()
            && secret_env_keys.is_empty()
        {
            return Ok(None);
        }

        Ok(Some(Self {
            custom_binary_path,
            claude_provider_routing,
            auth_method,
            auth_invalidated_at_ms,
            env,
            secret_env_keys,
        }))
    }
}

fn runtime_secret_account(runtime_id: &str, env_key: &str) -> String {
    format!("{runtime_id}:{env_key}")
}

fn is_secret_runtime_env_key(key: &str) -> bool {
    matches!(
        key,
        "CODEX_API_KEY"
            | "OPENAI_API_KEY"
            | "ANTHROPIC_AUTH_TOKEN"
            | "ANTHROPIC_API_KEY"
            | "ANTHROPIC_CUSTOM_HEADERS"
            | "GEMINI_API_KEY"
            | "GOOGLE_API_KEY"
            | "XAI_API_KEY"
            | "OPENCODE_API_KEY"
            | "KILO_API_KEY"
    )
}

fn secret_env_keys_for_runtime(runtime_id: &str) -> &'static [&'static str] {
    match runtime_id {
        CODEX_RUNTIME_ID => &["CODEX_API_KEY", "OPENAI_API_KEY"],
        CLAUDE_RUNTIME_ID => &[
            "ANTHROPIC_AUTH_TOKEN",
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_CUSTOM_HEADERS",
        ],
        GROK_RUNTIME_ID => &["XAI_API_KEY"],
        KILO_RUNTIME_ID => &["KILO_API_KEY"],
        _ => &[],
    }
}

fn is_secret_env_key_for_runtime(runtime_id: &str, env_key: &str) -> bool {
    secret_env_keys_for_runtime(runtime_id).contains(&env_key)
}

fn reconcile_runtime_secrets(
    runtime_id: &str,
    setup: &RuntimeSetupState,
    secrets: &dyn RuntimeSecretStore,
) -> Result<(), String> {
    for env_key in secret_env_keys_for_runtime(runtime_id) {
        match setup
            .env
            .get(*env_key)
            .and_then(|value| normalize_optional_string(value.clone()))
        {
            Some(value) => secrets.set_secret(runtime_id, env_key, &value)?,
            None => secrets.delete_secret(runtime_id, env_key)?,
        }
    }
    Ok(())
}

fn write_secret_file(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut options = std::fs::OpenOptions::new();
    options.create(true).truncate(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(path)
        .map_err(|error| format!("Failed to open AI runtime setup store: {error}"))?;
    file.write_all(bytes)
        .map_err(|error| format!("Failed to write AI runtime setup store: {error}"))?;
    file.flush()
        .map_err(|error| format!("Failed to flush AI runtime setup store: {error}"))
}

#[cfg(windows)]
fn replace_secret_file(temp_path: &Path, target_path: &Path) -> std::io::Result<()> {
    match std::fs::remove_file(target_path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    std::fs::rename(temp_path, target_path)
}

#[cfg(not(windows))]
fn replace_secret_file(temp_path: &Path, target_path: &Path) -> std::io::Result<()> {
    std::fs::rename(temp_path, target_path)
}

#[derive(Debug, Clone)]
struct ManagedAiSession {
    session: AiSession,
    vault_root: Option<PathBuf>,
    additional_roots: Vec<PathBuf>,
    runtime_handle: Option<AcpSessionHandle>,
    active_turn_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ConversationTurnBindingOwner {
    conversation_id: String,
    runtime_id: String,
    session_id: String,
}

#[derive(Default)]
struct NativeAiInner {
    sessions: HashMap<String, ManagedAiSession>,
    session_order: Vec<String>,
    conversation_turn_bindings: HashMap<String, ConversationTurnBindingOwner>,
    setup: HashMap<String, RuntimeSetupState>,
    setup_load_error: Option<String>,
    starting: HashMap<u64, StartingSession>,
}

struct StartingSession {
    vault_root: Option<PathBuf>,
    discarded: Arc<tokio::sync::watch::Sender<bool>>,
}

/// A session being started. Closing its vault while the runtime is getting
/// ready discards it and stops the process.
pub(crate) struct SessionStart {
    inner: Arc<Mutex<NativeAiInner>>,
    id: u64,
    vault_root: Option<PathBuf>,
    discarded: Arc<tokio::sync::watch::Sender<bool>>,
}

impl SessionStart {
    fn is_discarded(&self) -> bool {
        *self.discarded.borrow()
    }

    fn discard(&self) {
        self.discarded.send_replace(true);
    }
}

impl Drop for SessionStart {
    fn drop(&mut self) {
        if let Ok(mut state) = self.inner.lock() {
            state.starting.remove(&self.id);
        }
    }
}

/// Runtime processes whose sessions were already removed.
pub(crate) struct StoppingRuntimes(Vec<AcpSessionHandle>);

impl StoppingRuntimes {
    pub(crate) fn finish(self) -> Result<Value, String> {
        for handle in self.0 {
            handle.shutdown()?;
        }
        Ok(json!(null))
    }
}

/// The ACP version a runtime is driven with, decided when its command is resolved.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
enum AcpProtocol {
    #[default]
    V1,
    /// Only the bundled Codex adapter. Custom Codex executables may predate v2.
    V2,
}

#[derive(Clone)]
struct AcpProcessSpec {
    program: PathBuf,
    args: Vec<String>,
    protocol: AcpProtocol,
    cwd: PathBuf,
    env: HashMap<String, String>,
    runtime_id: String,
    environment_policy: ProcessEnvironmentPolicy,
    product_profile: RuntimeProductProfile,
    custom_launch: Option<CustomAcpLaunchSnapshot>,
    auth_method: Option<String>,
    auth_handshake: Option<AcpAuthHandshake>,
    claude_provider_routing: ClaudeProviderProcessRouting,
}

#[derive(Clone, Default)]
enum ClaudeProviderProcessRouting {
    #[default]
    Inherit,
    Default,
    Configure(ClaudeProviderSnapshot),
}

#[derive(Clone)]
struct ClaudeProviderSnapshot {
    routing: ClaudeProviderRouting,
    headers: HashMap<String, String>,
}

#[derive(Debug, Clone)]
struct AcpAuthHandshake {
    env_method_id: &'static str,
    external_method_id: &'static str,
    meta: Option<Meta>,
}

#[derive(Debug, Clone)]
struct AcpAuthHandshakeRequest {
    method_id: &'static str,
    meta: Option<Meta>,
}

#[derive(Debug, Clone)]
struct AcpSessionHandle {
    process_id: u64,
    protocol: AcpProtocol,
    command_tx: tokio::sync::mpsc::UnboundedSender<AcpCommand>,
    prompt_capabilities: Arc<Mutex<AcpPromptCapabilities>>,
}

#[derive(Debug, Clone, Copy, Default)]
struct AcpPromptCapabilities {
    image: bool,
    embedded_context: bool,
}

#[derive(Clone)]
struct AcpActorSharedState {
    event_tx: Sender<RpcOutput>,
    session_state: Arc<Mutex<NativeAiInner>>,
    tool_diffs: ToolDiffState,
    agent_writes: AgentWriteTracker,
}

#[derive(Clone)]
struct AcpElicitationState {
    user_input_waiters: Arc<Mutex<HashMap<String, ElicitationWaiter>>>,
    url_elicitation_waiters: Arc<Mutex<HashMap<String, UrlElicitationWaiter>>>,
    completed_url_elicitations: Arc<Mutex<VecDeque<String>>>,
}

#[derive(Clone)]
struct AcpActorContext {
    shared: AcpActorSharedState,
    elicitations: AcpElicitationState,
    prompt_capabilities: Arc<Mutex<AcpPromptCapabilities>>,
}

struct ElicitationWaiter {
    session_id: String,
    fields: HashMap<String, ElicitationFieldSpec>,
    response_tx: oneshot::Sender<CreateElicitationResponse>,
}

struct UrlElicitationWaiter {
    session_id: String,
    elicitation_id: String,
    title: String,
    url: String,
    scope: String,
    runtime_session_id: Option<String>,
    tool_call_id: Option<String>,
    response_tx: oneshot::Sender<CreateElicitationResponse>,
}

#[derive(Debug, Clone)]
struct ElicitationFieldSpec {
    kind: ElicitationFieldKind,
    option_values_by_label: HashMap<String, String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ElicitationFieldKind {
    String,
    Integer,
    Number,
    Boolean,
    StringArray,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum AiAuthTerminalStatus {
    Starting,
    Running,
    Exited,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AiAuthTerminalSessionSnapshot {
    session_id: String,
    runtime_id: String,
    program: String,
    display_name: String,
    cwd: String,
    cols: u16,
    rows: u16,
    buffer: String,
    status: AiAuthTerminalStatus,
    exit_code: Option<i32>,
    error_message: Option<String>,
}

#[derive(Debug, Clone)]
struct AuthTerminalLaunchConfig {
    program: PathBuf,
    args: Vec<String>,
    display_name: String,
    cwd: PathBuf,
    env: HashMap<String, String>,
    runtime_id: String,
    method_id: String,
}

#[derive(Clone)]
struct AuthTerminalContext {
    snapshot: Arc<Mutex<AiAuthTerminalSessionSnapshot>>,
    closed: Arc<AtomicBool>,
    session_state: Arc<Mutex<NativeAiInner>>,
    setup_store: RuntimeSetupStore,
    runtime_id: String,
    method_id: String,
    event_tx: Sender<RpcOutput>,
}

#[derive(Clone)]
struct AuthTerminalProcessHandles {
    master: Arc<Mutex<Option<Box<dyn MasterPty + Send>>>>,
    writer: Arc<Mutex<Option<Box<dyn Write + Send>>>>,
    child: Arc<Mutex<Option<Box<dyn PtyChild + Send + Sync>>>>,
    killer: Arc<Mutex<Option<Box<dyn ChildKiller + Send + Sync>>>>,
}

struct AuthTerminalHandle {
    snapshot: Arc<Mutex<AiAuthTerminalSessionSnapshot>>,
    master: Arc<Mutex<Option<Box<dyn MasterPty + Send>>>>,
    writer: Arc<Mutex<Option<Box<dyn Write + Send>>>>,
    child: Arc<Mutex<Option<Box<dyn PtyChild + Send + Sync>>>>,
    killer: Arc<Mutex<Option<Box<dyn ChildKiller + Send + Sync>>>>,
    closed: Arc<AtomicBool>,
}

impl AuthTerminalHandle {
    fn snapshot(&self) -> Result<AiAuthTerminalSessionSnapshot, String> {
        self.snapshot
            .lock()
            .map_err(|error| format!("Internal auth terminal state error: {error}"))
            .map(|snapshot| snapshot.clone())
    }

    fn release_runtime_resources(&self, terminate_process: bool) {
        release_auth_terminal_runtime_resources(
            &self.master,
            &self.writer,
            &self.child,
            &self.killer,
            terminate_process,
        );
    }
}

#[derive(Debug)]
enum AcpCommand {
    Prompt {
        session_id: String,
        prompt: Vec<ContentBlock>,
        response_tx: mpsc::Sender<Result<(), String>>,
    },
    SetMode {
        session_id: String,
        mode_id: String,
        response_tx: mpsc::Sender<Result<(), String>>,
    },
    SetConfigOption {
        session_id: String,
        option_id: String,
        value: String,
        response_tx: mpsc::Sender<Result<Vec<SessionConfigOption>, String>>,
    },
    Cancel {
        session_id: String,
        response_tx: mpsc::Sender<Result<(), String>>,
    },
    RespondPermission {
        request_id: String,
        option_id: Option<String>,
        response_tx: mpsc::Sender<Result<(), String>>,
    },
    /// The session is in the shared state and the UI has been told about it.
    Registered,
    Shutdown {
        response_tx: mpsc::Sender<Result<(), String>>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AcpConfigOptionRemoteCommand {
    SetConfigOption,
    LocalOnly,
}

#[derive(Clone)]
pub(crate) struct NativeAi {
    inner: Arc<Mutex<NativeAiInner>>,
    event_tx: Sender<RpcOutput>,
    setup_store: RuntimeSetupStore,
    custom_runtimes: CustomAcpRuntimeManager,
    tool_diffs: ToolDiffState,
    agent_writes: AgentWriteTracker,
    user_input_waiters: Arc<Mutex<HashMap<String, ElicitationWaiter>>>,
    url_elicitation_waiters: Arc<Mutex<HashMap<String, UrlElicitationWaiter>>>,
    completed_url_elicitations: Arc<Mutex<VecDeque<String>>>,
    auth_terminal_sessions: Arc<Mutex<HashMap<String, AuthTerminalHandle>>>,
    auth_terminal_counter: Arc<AtomicU64>,
}

impl NativeAi {
    pub(crate) fn new(event_tx: Sender<RpcOutput>) -> Self {
        #[cfg(test)]
        {
            Self::with_setup_store(event_tx, RuntimeSetupStore::in_memory_for_tests())
        }
        #[cfg(not(test))]
        Self::with_setup_store(event_tx, RuntimeSetupStore::default())
    }

    fn with_setup_store(event_tx: Sender<RpcOutput>, setup_store: RuntimeSetupStore) -> Self {
        let custom_runtime_store_path = setup_store.path.with_file_name("custom-acp-runtimes.json");
        let (setup, setup_load_error) = match setup_store.load() {
            Ok(setup) => (setup, None),
            Err(error) => (HashMap::new(), Some(runtime_setup_load_error(error))),
        };
        Self {
            inner: Arc::new(Mutex::new(NativeAiInner {
                setup,
                setup_load_error,
                ..NativeAiInner::default()
            })),
            event_tx,
            setup_store,
            custom_runtimes: CustomAcpRuntimeManager::new(custom_runtime_store_path),
            tool_diffs: ToolDiffState::default(),
            agent_writes: AgentWriteTracker::default(),
            user_input_waiters: Arc::new(Mutex::new(HashMap::new())),
            url_elicitation_waiters: Arc::new(Mutex::new(HashMap::new())),
            completed_url_elicitations: Arc::new(Mutex::new(VecDeque::new())),
            auth_terminal_sessions: Arc::new(Mutex::new(HashMap::new())),
            auth_terminal_counter: Arc::new(AtomicU64::new(1)),
        }
    }

    fn acp_actor_context(&self) -> AcpActorContext {
        AcpActorContext {
            shared: AcpActorSharedState {
                event_tx: self.event_tx.clone(),
                session_state: Arc::clone(&self.inner),
                tool_diffs: self.tool_diffs.clone(),
                agent_writes: self.agent_writes.clone(),
            },
            elicitations: AcpElicitationState {
                user_input_waiters: Arc::clone(&self.user_input_waiters),
                url_elicitation_waiters: Arc::clone(&self.url_elicitation_waiters),
                completed_url_elicitations: Arc::clone(&self.completed_url_elicitations),
            },
            prompt_capabilities: Arc::new(Mutex::new(AcpPromptCapabilities::default())),
        }
    }

    pub(crate) fn shutdown(&self) -> Result<(), String> {
        let (session_ids, runtime_handles) = {
            let mut state = self
                .inner
                .lock()
                .map_err(|error| format!("Internal AI state error: {error}"))?;
            for starting in state.starting.values() {
                starting.discarded.send_replace(true);
            }
            let session_ids = state.sessions.keys().cloned().collect::<Vec<_>>();
            let mut runtime_handles = HashMap::new();
            for managed in state.sessions.drain().map(|(_, managed)| managed) {
                if let Some(handle) = managed.runtime_handle {
                    runtime_handles.entry(handle.process_id).or_insert(handle);
                }
            }
            state.session_order.clear();
            state.conversation_turn_bindings.clear();
            (session_ids, runtime_handles)
        };

        if let Ok(mut waiters) = self.user_input_waiters.lock() {
            waiters.clear();
        }
        if let Ok(mut waiters) = self.url_elicitation_waiters.lock() {
            waiters.clear();
        }
        if let Ok(mut completed) = self.completed_url_elicitations.lock() {
            completed.clear();
        }
        if let Ok(mut terminal_sessions) = self.auth_terminal_sessions.lock() {
            for (_, handle) in terminal_sessions.drain() {
                handle.closed.store(true, Ordering::Relaxed);
                handle.release_runtime_resources(true);
            }
        }
        for session_id in session_ids {
            self.tool_diffs.clear_session(&session_id);
        }

        let errors = runtime_handles
            .into_values()
            .filter_map(|handle| handle.shutdown().err())
            .collect::<Vec<_>>();
        self.wait_for_discarded_starts();
        if errors.is_empty() {
            Ok(())
        } else {
            Err(format!(
                "Failed to stop one or more AI runtime processes: {}",
                errors.join("; ")
            ))
        }
    }

    /// Lets the runtimes that were still starting stop before the backend exits.
    fn wait_for_discarded_starts(&self) {
        let deadline = Instant::now() + DISCARDED_START_TIMEOUT;
        while Instant::now() < deadline
            && self
                .inner
                .lock()
                .is_ok_and(|state| !state.starting.is_empty())
        {
            thread::sleep(Duration::from_millis(10));
        }
    }

    pub(crate) fn list_runtimes(&self) -> Value {
        let custom_runtimes = self.custom_runtimes.list().unwrap_or_else(|error| {
            eprintln!("Failed to load custom ACP runtimes for the runtime catalog: {error}");
            Vec::new()
        });
        json!(runtime_descriptors_with_custom(&custom_runtimes))
    }

    pub(crate) fn list_custom_runtimes(&self) -> Result<Value, String> {
        Ok(json!(self.custom_runtimes.list()?))
    }

    pub(crate) fn list_deleted_custom_runtimes(&self) -> Result<Value, String> {
        Ok(json!(self.custom_runtimes.list_deleted()?))
    }

    pub(crate) fn create_custom_runtime(&self, args: &Value) -> Result<Value, String> {
        let input: CustomAcpRuntimeDefinitionInput = input_from_args(args)?;
        Ok(json!(self.custom_runtimes.create(input)?))
    }

    pub(crate) fn update_custom_runtime(&self, args: &Value) -> Result<Value, String> {
        let input: AiUpdateCustomRuntimeInput = input_from_args(args)?;
        Ok(json!(self
            .custom_runtimes
            .update(&input.id, input.definition)?))
    }

    pub(crate) fn delete_custom_runtime(&self, args: &Value) -> Result<Value, String> {
        let input: AiCustomRuntimeIdInput = input_from_args(args)?;
        Ok(json!(self.custom_runtimes.delete(&input.id)?))
    }

    pub(crate) fn restore_custom_runtime(&self, args: &Value) -> Result<Value, String> {
        let input: AiCustomRuntimeIdInput = input_from_args(args)?;
        Ok(json!(self.custom_runtimes.restore(&input.id)?))
    }

    pub(crate) fn verify_custom_runtime(&self, args: &Value) -> Result<Value, String> {
        let input: CustomAcpRuntimeDefinitionInput = input_from_args(args)?;
        Ok(json!(self.custom_runtimes.verify(input)?))
    }

    pub(crate) fn get_setup_status(&self, args: &Value) -> Result<Value, String> {
        let runtime_id = required_runtime_id(args)?;
        if is_custom_acp_runtime_id(&runtime_id) {
            return Ok(json!(self.custom_runtimes.setup_status(&runtime_id)?));
        }
        let (setup, setup_load_error) = {
            let state = self
                .inner
                .lock()
                .map_err(|error| format!("Internal AI state error: {error}"))?;
            (
                state.setup.get(&runtime_id).cloned().unwrap_or_default(),
                state.setup_load_error.clone(),
            )
        };
        if let Some(message) = setup_load_error {
            return Ok(json!(setup_load_error_status_for(&runtime_id, message)?));
        }
        // Checking a login can run the provider's CLI, so the state is not held.
        Ok(json!(setup_status_for(&runtime_id, setup)?))
    }

    pub(crate) fn get_environment_diagnostics(&self) -> Value {
        let inherited_path: Option<String> =
            std::env::var_os("PATH").map(|value| value.to_string_lossy().into_owned());
        let inherited_entries = inherited_path
            .as_deref()
            .map(|raw| {
                std::env::split_paths(raw)
                    .map(|path| path.display().to_string())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let executables = diagnostic_executable_names()
            .into_iter()
            .map(|name| {
                json!({
                    "name": name,
                    "path": find_program_on_path(name).map(|path| path.display().to_string()),
                })
            })
            .collect::<Vec<_>>();
        let custom_runtimes = self.custom_runtimes.list().unwrap_or_default();
        let runtime_catalog = RUNTIME_CATALOG.with_custom(&custom_runtimes);
        let runtimes = runtime_descriptors_with_custom(&custom_runtimes)
            .into_iter()
            .map(|descriptor| {
                let runtime_id = descriptor.runtime.id.clone();
                let runtime_name = descriptor.runtime.name.clone();
                let (setup_status, setup_load_error) = self
                    .inner
                    .lock()
                    .ok()
                    .map(|state| {
                        (
                            state.setup.get(&runtime_id).cloned().unwrap_or_default(),
                            state.setup_load_error.clone(),
                        )
                    })
                    .unwrap_or_default();
                let status = if is_custom_acp_runtime_id(&runtime_id) {
                    self.custom_runtimes.setup_status(&runtime_id)
                } else {
                    match setup_load_error {
                        Some(message) => setup_load_error_status_for(&runtime_id, message),
                        None => setup_status_for(&runtime_id, setup_status),
                    }
                };
                let (setup_status, setup_error, resolution_display) = match status {
                    Ok(status) => {
                        let resolution_display = if status.binary_ready {
                            status.binary_path.clone()
                        } else {
                            None
                        };
                        (Some(status), None, resolution_display)
                    }
                    Err(error) => (None, Some(error), None),
                };
                json!({
                    "runtime_id": runtime_id,
                    "runtime_name": runtime_name,
                    "setup_status": setup_status,
                    "setup_error": setup_error,
                    "launch_program": runtime_catalog
                        .definition(&runtime_id)
                        .map(|definition| definition.default_executable()),
                    "launch_args": runtime_catalog
                        .definition(&runtime_id)
                        .map(|definition| definition.acp_args())
                        .unwrap_or_default(),
                    "resolution_display": resolution_display,
                    "auth": runtime_auth_diagnostics(&runtime_id),
                })
            })
            .collect::<Vec<_>>();

        json!({
            "inherited_path": inherited_path,
            "inherited_entries": inherited_entries,
            "preferred_path": inherited_path,
            "preferred_entries": inherited_entries,
            "executables": executables,
            "runtimes": runtimes,
        })
    }

    pub(crate) fn update_setup(&self, args: &Value) -> Result<Value, String> {
        let runtime_id = required_runtime_id(args)?;
        validate_runtime_id(&runtime_id)?;
        let input: AiRuntimeSetupPayload = serde_json::from_value(
            args.get("input")
                .cloned()
                .ok_or_else(|| "Missing argument: input".to_string())?,
        )
        .map_err(|error| error.to_string())?;
        let _updating = self.setup_store.begin_update();
        let mut pending_setup = self.stored_setup()?;
        let setup = pending_setup.entry(runtime_id.clone()).or_default();

        if let Some(custom_binary_path) = input.custom_binary_path.clone() {
            setup.custom_binary_path = normalize_optional_string(custom_binary_path);
        }
        update_auth_state(setup, &runtime_id, input)?;
        let status = setup_status_for(&runtime_id, setup.clone())?;
        self.setup_store.save(&pending_setup)?;

        let mut state = self
            .inner
            .lock()
            .map_err(|error| format!("Internal AI state error: {error}"))?;
        state.setup = pending_setup;
        state.setup_load_error = None;
        Ok(json!(status))
    }

    pub(crate) fn start_auth(&self, args: &Value) -> Result<Value, String> {
        let input = args
            .get("input")
            .cloned()
            .ok_or_else(|| "Missing argument: input".to_string())?;
        let runtime_id = input
            .get("runtimeId")
            .and_then(Value::as_str)
            .or_else(|| input.get("runtime_id").and_then(Value::as_str))
            .ok_or_else(|| "Missing argument: runtimeId".to_string())?
            .to_string();
        let method_id = input
            .get("method_id")
            .and_then(Value::as_str)
            .or_else(|| input.get("methodId").and_then(Value::as_str))
            .ok_or_else(|| "Missing argument: methodId".to_string())?
            .to_string();

        validate_runtime_id(&runtime_id)?;
        let cwd = resolve_auth_terminal_cwd(args.get("vaultPath").and_then(Value::as_str))?;

        if runtime_id == CODEX_RUNTIME_ID && method_id == "chatgpt" {
            let setup = self
                .inner
                .lock()
                .map_err(|error| format!("Internal AI state error: {error}"))?
                .setup
                .get(&runtime_id)
                .cloned()
                .unwrap_or_default();
            let spec = acp_process_spec(&runtime_id, &setup, cwd)?;
            run_acp_auth(spec, method_id.clone())?;

            let _updating = self.setup_store.begin_update();
            let setup = {
                let mut state = self
                    .inner
                    .lock()
                    .map_err(|error| format!("Internal AI state error: {error}"))?;
                let setup = state.setup.entry(runtime_id.clone()).or_default();
                setup.auth_method = Some(method_id.clone());
                setup.auth_ready = true;
                setup.message = None;
                setup.clone()
            };
            return Ok(json!(setup_status_for(&runtime_id, setup)?));
        }

        let _updating = self.setup_store.begin_update();
        let mut state = self
            .inner
            .lock()
            .map_err(|error| format!("Internal AI state error: {error}"))?;
        let setup = state.setup.entry(runtime_id.clone()).or_default();
        setup.auth_method = Some(method_id.clone());
        setup.auth_ready = auth_method_has_local_config(setup, &method_id);
        setup.message = if setup.auth_ready {
            None
        } else {
            Some(ELECTRON_AI_INTERACTIVE_AUTH_UNAVAILABLE.to_string())
        };
        let setup = setup.clone();
        drop(state);
        Ok(json!(setup_status_for(&runtime_id, setup)?))
    }

    fn stored_setup(&self) -> Result<HashMap<String, RuntimeSetupState>, String> {
        {
            let state = self
                .inner
                .lock()
                .map_err(|error| format!("Internal AI state error: {error}"))?;
            if state.setup_load_error.is_none() {
                return Ok(state.setup.clone());
            }
        }
        self.setup_store.load().map_err(runtime_setup_load_error)
    }

    pub(crate) fn logout(&self, args: &Value) -> Result<Value, String> {
        let runtime_id = required_runtime_id(args)?;
        validate_runtime_id(&runtime_id)?;
        let cwd = resolve_auth_terminal_cwd(args.get("vaultPath").and_then(Value::as_str))?;

        let setup = self.stored_setup()?.remove(&runtime_id).unwrap_or_default();
        if should_run_acp_logout(&runtime_id, &setup) {
            let spec = acp_process_spec(&runtime_id, &setup, cwd)?;
            run_acp_logout(spec)?;
        }

        // Signing out takes a while. Start again from the setup of this moment.
        let _updating = self.setup_store.begin_update();
        let mut pending_setup = self.stored_setup()?;
        let setup = pending_setup.entry(runtime_id.clone()).or_default();
        clear_runtime_auth_state(&runtime_id, setup);
        let status = setup_status_for(&runtime_id, setup.clone())?;
        self.setup_store.save(&pending_setup)?;

        let mut state = self
            .inner
            .lock()
            .map_err(|error| format!("Internal AI state error: {error}"))?;
        state.setup = pending_setup;
        state.setup_load_error = None;
        Ok(json!(status))
    }

    pub(crate) fn list_sessions(&self, vault_root: Option<PathBuf>) -> Result<Value, String> {
        let state = self
            .inner
            .lock()
            .map_err(|error| format!("Internal AI state error: {error}"))?;
        let sessions = state
            .session_order
            .iter()
            .filter_map(|session_id| state.sessions.get(session_id))
            .filter(|managed| managed.vault_root == vault_root)
            .map(|managed| managed.session.clone())
            .collect::<Vec<_>>();
        Ok(json!(sessions))
    }

    pub(crate) fn load_session(&self, args: &Value) -> Result<Value, String> {
        let session_id = required_string(args, &["sessionId", "session_id"])?;
        let mut state = self
            .inner
            .lock()
            .map_err(|error| format!("Internal AI state error: {error}"))?;
        let session = state
            .sessions
            .get(&session_id)
            .map(|managed| managed.session.clone())
            .ok_or_else(|| format!("AI session not found: {session_id}"))?;
        touch_session(&mut state, &session_id);
        drop(state);
        self.emit_session("ai://session-updated", &session);
        Ok(json!(session))
    }

    pub(crate) fn start_conversation_turn(&self, args: &Value) -> Result<Value, String> {
        let input: AiStartConversationTurnInput = input_from_args(args)?;
        if input.conversation_id.trim().is_empty() || input.binding_id.trim().is_empty() {
            return Err("Conversation and binding ids are required to start a turn.".to_string());
        }
        if input.selection.runtime_id != input.runtime_id {
            return Err(
                "Conversation turn selection does not match the target runtime.".to_string(),
            );
        }

        let mut state = self
            .inner
            .lock()
            .map_err(|error| format!("Internal AI state error: {error}"))?;
        {
            let session = state
                .sessions
                .get(&input.session_id)
                .map(|managed| &managed.session)
                .ok_or_else(|| format!("AI session not found: {}", input.session_id))?;
            if session.runtime_id != input.runtime_id {
                return Err(
                    "Refusing to start a conversation turn on another provider's session."
                        .to_string(),
                );
            }
            if session.model_id != input.selection.model_id
                || session.mode_id != input.selection.mode_id
            {
                return Err(
                    "Conversation turn selection was not applied to the target session."
                        .to_string(),
                );
            }
            for (option_id, expected_value) in &input.selection.options {
                let option = session
                    .config_options
                    .iter()
                    .find(|option| option.id == *option_id)
                    .ok_or_else(|| {
                        format!("Conversation turn option is unavailable: {option_id}")
                    })?;
                if option.value != *expected_value {
                    return Err(format!(
                        "Conversation turn option was not applied: {option_id}"
                    ));
                }
            }
        }

        if let Some(owner) = state.conversation_turn_bindings.get(&input.binding_id) {
            if owner.conversation_id != input.conversation_id
                || owner.runtime_id != input.runtime_id
                || owner.session_id != input.session_id
            {
                return Err(
                    "Conversation binding is already associated with another conversation or session."
                        .to_string(),
                );
            }
            return Ok(json!(null));
        }
        if state
            .conversation_turn_bindings
            .iter()
            .any(|(binding_id, owner)| {
                binding_id != &input.binding_id && owner.conversation_id == input.conversation_id
            })
        {
            return Err("Conversation is already associated with another binding.".to_string());
        }
        if state
            .conversation_turn_bindings
            .iter()
            .any(|(binding_id, owner)| {
                binding_id != &input.binding_id && owner.session_id == input.session_id
            })
        {
            return Err("Runtime session is already associated with another binding.".to_string());
        }
        state.conversation_turn_bindings.insert(
            input.binding_id,
            ConversationTurnBindingOwner {
                conversation_id: input.conversation_id,
                runtime_id: input.runtime_id,
                session_id: input.session_id,
            },
        );
        Ok(json!(null))
    }

    /// Call it in RPC order, so that closing the vault later discards the session.
    pub(crate) fn begin_session_start(
        &self,
        vault_root: Option<PathBuf>,
    ) -> Result<SessionStart, String> {
        let id = SESSION_COUNTER.fetch_add(1, Ordering::Relaxed);
        let discarded = Arc::new(tokio::sync::watch::Sender::new(false));
        self.inner
            .lock()
            .map_err(|error| format!("Internal AI state error: {error}"))?
            .starting
            .insert(
                id,
                StartingSession {
                    vault_root: vault_root.clone(),
                    discarded: Arc::clone(&discarded),
                },
            );
        Ok(SessionStart {
            inner: Arc::clone(&self.inner),
            id,
            vault_root,
            discarded,
        })
    }

    fn register_session(
        &self,
        start: SessionStart,
        session: &mut AiSession,
        additional_roots: Vec<PathBuf>,
        handle: Option<AcpSessionHandle>,
    ) -> Result<(), String> {
        session.status = AiSessionStatus::Idle;
        let discarded = {
            let mut state = self
                .inner
                .lock()
                .map_err(|error| format!("Internal AI state error: {error}"))?;
            // Vaults are closed under the same lock, so this cannot change here.
            let discarded = start.is_discarded();
            if !discarded {
                state.sessions.insert(
                    session.session_id.clone(),
                    ManagedAiSession {
                        session: session.clone(),
                        vault_root: start.vault_root.clone(),
                        additional_roots,
                        runtime_handle: handle.clone(),
                        active_turn_id: None,
                    },
                );
                touch_session(&mut state, &session.session_id);
            }
            discarded
        };
        if discarded {
            if let Some(handle) = handle {
                // The process may already be gone.
                let _ = handle.shutdown();
            }
            return Err(DISCARDED_START_MESSAGE.to_string());
        }
        self.emit_session(AI_SESSION_CREATED_EVENT, session);
        if let Some(handle) = handle {
            handle.announce_registered();
        }
        Ok(())
    }

    pub(crate) fn create_session(
        &self,
        args: &Value,
        start: SessionStart,
    ) -> Result<Value, String> {
        let input: AiCreateSessionInput = input_from_args(args)?;
        let normalized = normalize_additional_roots(input.additional_roots);
        let vault_root = start.vault_root.clone().ok_or_else(|| {
            "An open vault is required to start an AI runtime session.".to_string()
        })?;
        let (spec, setup, custom_identity) = if is_custom_acp_runtime_id(&input.runtime_id) {
            let launch = self.custom_runtimes.resolve_launch(&input.runtime_id)?;
            let identity = (
                launch.display_name.clone(),
                launch.revision,
                launch.launch_fingerprint.clone(),
            );
            (
                custom_acp_process_spec(launch, vault_root),
                RuntimeSetupState::default(),
                Some(identity),
            )
        } else {
            let setup = {
                let state = self
                    .inner
                    .lock()
                    .map_err(|error| format!("Internal AI state error: {error}"))?;
                state
                    .setup
                    .get(&input.runtime_id)
                    .cloned()
                    .unwrap_or_default()
            };
            let spec = acp_process_spec(&input.runtime_id, &setup, vault_root)?;
            (spec, setup, None)
        };
        let created = match start_acp_session(
            spec,
            AcpSessionStartMode::New {
                additional_directories: normalized.kept.clone(),
            },
            self.acp_actor_context(),
            &start,
        ) {
            Ok(created) => created,
            Err(error) => {
                if let Err(update_error) = self.invalidate_auth_after_session_start_error(
                    &input.runtime_id,
                    &setup,
                    error.message(),
                ) {
                    return Err(format!(
                        "{error}\n\nFailed to update runtime auth state: {update_error}"
                    ));
                }
                return Err(error.to_string());
            }
        };
        let mut session = created.session;
        let handle = created.handle;
        session.discarded_additional_roots = normalized.discarded.clone();
        if let Some((display_name, revision, launch_fingerprint)) = custom_identity {
            session.runtime_session_id = Some(session.session_id.clone());
            session.runtime_display_name = Some(display_name);
            session.runtime_revision = Some(revision);
            session.runtime_launch_fingerprint = Some(launch_fingerprint);
        }

        self.register_session(start, &mut session, normalized.kept, Some(handle))?;
        Ok(json!(session))
    }

    pub(crate) fn load_runtime_session(
        &self,
        args: &Value,
        start: SessionStart,
    ) -> Result<Value, String> {
        let input: AiRuntimeSessionInput = input_from_args(args)?;
        let normalized = normalize_additional_roots(input.additional_roots);
        let mut session = new_session_with_id(&input.runtime_id, input.session_id)?;
        session.additional_roots = additional_roots_to_strings(&normalized.kept);
        session.discarded_additional_roots = normalized.discarded.clone();
        self.register_session(start, &mut session, normalized.kept, None)?;
        Ok(json!(session))
    }

    pub(crate) fn resume_runtime_session(
        &self,
        args: &Value,
        start: SessionStart,
    ) -> Result<Value, String> {
        self.restore_runtime_session(args, start, false)
    }

    fn restore_runtime_session(
        &self,
        args: &Value,
        start: SessionStart,
        fork: bool,
    ) -> Result<Value, String> {
        let input: AiRuntimeSessionInput = input_from_args(args)?;
        let normalized = normalize_additional_roots(input.additional_roots);
        if !runtime_supports_native_resume(&input.runtime_id) {
            return Err(format!(
                "AI runtime '{}' does not support native session resume.",
                input.runtime_id
            ));
        }

        let vault_root = start.vault_root.clone().ok_or_else(|| {
            "An open vault is required to resume an AI runtime session.".to_string()
        })?;
        let setup = {
            let state = self
                .inner
                .lock()
                .map_err(|error| format!("Internal AI state error: {error}"))?;
            state
                .setup
                .get(&input.runtime_id)
                .cloned()
                .unwrap_or_default()
        };
        let spec = acp_process_spec(&input.runtime_id, &setup, vault_root)?;
        let start_mode = if fork {
            AcpSessionStartMode::Fork {
                session_id: input.session_id,
                additional_directories: normalized.kept.clone(),
            }
        } else if input.runtime_id == PI_RUNTIME_ID {
            AcpSessionStartMode::Load {
                session_id: input.session_id,
                additional_directories: normalized.kept.clone(),
            }
        } else {
            AcpSessionStartMode::Resume {
                session_id: input.session_id,
                additional_directories: normalized.kept.clone(),
            }
        };
        let created = match start_acp_session(spec, start_mode, self.acp_actor_context(), &start) {
            Ok(created) => created,
            Err(error) => {
                if let Err(update_error) = self.invalidate_auth_after_session_start_error(
                    &input.runtime_id,
                    &setup,
                    error.message(),
                ) {
                    return Err(format!(
                        "{error}\n\nFailed to update runtime auth state: {update_error}"
                    ));
                }
                return Err(error.to_string());
            }
        };
        let mut session = created.session;
        let handle = created.handle;
        session.discarded_additional_roots = normalized.discarded.clone();

        self.register_session(start, &mut session, normalized.kept, Some(handle))?;
        Ok(json!(session))
    }

    pub(crate) fn continue_custom_runtime_session(
        &self,
        args: &Value,
        start: SessionStart,
    ) -> Result<Value, String> {
        const CHANGED_MESSAGE: &str = "This custom runtime definition changed since the chat was created. Continue with the modified configuration?";
        const MISSING_MESSAGE: &str = "This custom ACP runtime is no longer available. Restore it in Settings or start a new chat with another runtime.";
        const UNSUPPORTED_MESSAGE: &str = "This runtime cannot continue its previous ACP session. The transcript is still available; start a new chat to keep working.";

        let input: AiCustomRuntimeContinuationInput = input_from_args(args)?;
        if !is_custom_acp_runtime_id(&input.runtime_id) {
            return Err(format!(
                "AI runtime '{}' is not a custom ACP runtime.",
                input.runtime_id
            ));
        }
        if input.runtime_session_id.trim().is_empty()
            || input.runtime_launch_fingerprint.trim().is_empty()
        {
            return Ok(json!(CustomRuntimeContinuationResult::TranscriptOnly {
                message: UNSUPPORTED_MESSAGE.to_string(),
            }));
        }
        if input.continuation_strategy == AcpContinuationStrategy::NewSessionOnly {
            return Ok(json!(CustomRuntimeContinuationResult::TranscriptOnly {
                message: UNSUPPORTED_MESSAGE.to_string(),
            }));
        }

        let Some(definition) = self.custom_runtimes.definition(&input.runtime_id)? else {
            return Ok(json!(CustomRuntimeContinuationResult::TranscriptOnly {
                message: MISSING_MESSAGE.to_string(),
            }));
        };
        if custom_runtime_requires_confirmation(
            &input.runtime_launch_fingerprint,
            input.confirmed_launch_fingerprint.as_deref(),
            &definition.launch_fingerprint,
        ) {
            return Ok(json!(
                CustomRuntimeContinuationResult::ConfirmationRequired {
                    runtime_id: definition.id,
                    display_name: definition.display_name,
                    launch_fingerprint: definition.launch_fingerprint,
                    message: CHANGED_MESSAGE.to_string(),
                }
            ));
        }

        let vault_root = start.vault_root.clone().ok_or_else(|| {
            "An open vault is required to continue an AI runtime session.".to_string()
        })?;
        let launch = self.custom_runtimes.resolve_launch(&input.runtime_id)?;
        if custom_runtime_requires_confirmation(
            &input.runtime_launch_fingerprint,
            input.confirmed_launch_fingerprint.as_deref(),
            &launch.launch_fingerprint,
        ) {
            return Ok(json!(
                CustomRuntimeContinuationResult::ConfirmationRequired {
                    runtime_id: launch.runtime_id,
                    display_name: launch.display_name,
                    launch_fingerprint: launch.launch_fingerprint,
                    message: CHANGED_MESSAGE.to_string(),
                }
            ));
        }

        let normalized = normalize_additional_roots(input.additional_roots);
        let identity = (
            launch.display_name.clone(),
            launch.revision,
            launch.launch_fingerprint.clone(),
        );
        let start_mode = match input.continuation_strategy {
            AcpContinuationStrategy::Resume => AcpSessionStartMode::Resume {
                session_id: input.runtime_session_id,
                additional_directories: normalized.kept.clone(),
            },
            AcpContinuationStrategy::Load => AcpSessionStartMode::Load {
                session_id: input.runtime_session_id,
                additional_directories: normalized.kept.clone(),
            },
            AcpContinuationStrategy::NewSessionOnly => unreachable!(),
        };
        let created = match start_acp_session(
            custom_acp_process_spec(launch, vault_root),
            start_mode,
            self.acp_actor_context(),
            &start,
        ) {
            Ok(created) => created,
            Err(AcpSessionStartError::ContinuationUnavailable(_)) => {
                return Ok(json!(CustomRuntimeContinuationResult::TranscriptOnly {
                    message: UNSUPPORTED_MESSAGE.to_string(),
                }));
            }
            Err(error) => return Err(error.to_string()),
        };
        let mut session = created.session;
        session.discarded_additional_roots = normalized.discarded;
        session.runtime_display_name = Some(identity.0);
        session.runtime_revision = Some(identity.1);
        session.runtime_launch_fingerprint = Some(identity.2);
        self.register_session(start, &mut session, normalized.kept, Some(created.handle))?;
        Ok(json!(CustomRuntimeContinuationResult::Connected {
            session: Box::new(session),
        }))
    }

    pub(crate) fn fork_runtime_session(
        &self,
        args: &Value,
        start: SessionStart,
    ) -> Result<Value, String> {
        let input: AiRuntimeSessionInput = input_from_args(args)?;
        if input.runtime_id == CODEX_RUNTIME_ID && start.vault_root.is_some() {
            let setup = self
                .inner
                .lock()
                .map_err(|e| e.to_string())?
                .setup
                .get(CODEX_RUNTIME_ID)
                .cloned()
                .unwrap_or_default();
            let resolved = resolve_acp_command(CODEX_RUNTIME_ID, &setup);
            if resolved.protocol == AcpProtocol::V2 {
                return self.restore_runtime_session(args, start, true);
            }
        }
        let normalized = normalize_additional_roots(input.additional_roots);
        let mut session = new_session(&input.runtime_id)?;
        session.additional_roots = additional_roots_to_strings(&normalized.kept);
        session.discarded_additional_roots = normalized.discarded.clone();
        self.register_session(start, &mut session, normalized.kept, None)?;
        Ok(json!(session))
    }

    pub(crate) fn set_model(&self, args: &Value) -> Result<Value, String> {
        let session_id = required_string(args, &["sessionId", "session_id"])?;
        let model_id = required_string(args, &["modelId", "model_id"])?;
        let model_config_option_id = self.session_model_config_option_id(&session_id)?;
        if self.session_runtime_id(&session_id)? == GROK_RUNTIME_ID
            && model_config_option_id.is_none()
        {
            return Err(
                "The model is managed by Grok CLI; this session exposes no model config option."
                    .to_string(),
            );
        }
        let config_options = match (self.session_handle(&session_id)?, model_config_option_id) {
            (Some(handle), Some(option_id)) => {
                match self.session_config_option_remote_command(&session_id, &option_id)? {
                    AcpConfigOptionRemoteCommand::SetConfigOption => {
                        Some(handle.set_config_option(&session_id, &option_id, &model_id)?)
                    }
                    AcpConfigOptionRemoteCommand::LocalOnly => None,
                }
            }
            _ => None,
        };
        self.update_session(&session_id, |session| {
            if let Some(config_options) = config_options {
                let mapped_options =
                    map_session_config_options(&session.runtime_id, config_options);
                apply_config_options_to_session(session, mapped_options);
            } else {
                apply_model_update_to_session(session, &model_id);
            }
            Ok(())
        })
    }

    pub(crate) fn set_mode(&self, args: &Value) -> Result<Value, String> {
        let session_id = required_string(args, &["sessionId", "session_id"])?;
        let mode_id = required_string(args, &["modeId", "mode_id"])?;
        let runtime_id = self.session_runtime_id(&session_id)?;
        if runtime_supports_remote_mode_change(&runtime_id) {
            if let Some(handle) = self.session_handle(&session_id)? {
                handle.set_mode(&session_id, &mode_id)?;
            }
        }
        self.update_session(&session_id, |session| {
            session.mode_id = mode_id;
            Ok(())
        })
    }

    pub(crate) fn set_config_option(&self, args: &Value) -> Result<Value, String> {
        let input: AiSetConfigOptionInput = input_from_args(args)?;
        let remote_command =
            self.session_config_option_remote_command(&input.session_id, &input.option_id)?;
        let config_options = match (self.session_handle(&input.session_id)?, remote_command) {
            (Some(handle), AcpConfigOptionRemoteCommand::SetConfigOption) => {
                Some(handle.set_config_option(&input.session_id, &input.option_id, &input.value)?)
            }
            (_, AcpConfigOptionRemoteCommand::LocalOnly) | (None, _) => None,
        };
        self.update_session(&input.session_id, |session| {
            if let Some(config_options) = config_options {
                let mapped_options =
                    map_session_config_options(&session.runtime_id, config_options);
                apply_config_options_to_session(session, mapped_options);
                return Ok(());
            }

            apply_local_config_option_selection(session, &input.option_id, input.value)
        })
    }

    pub(crate) fn send_message(
        &self,
        args: &Value,
        history_storage: &Mutex<crate::ai_history::AiHistoryStorageService>,
    ) -> Result<Value, String> {
        let session_id = required_string(args, &["sessionId", "session_id"])?;
        let content = required_string(args, &["content"])?;
        let attachments = args
            .get("attachments")
            .cloned()
            .unwrap_or_else(|| Value::Array(vec![]));
        let mut attachments: Vec<AiAttachmentInput> =
            serde_json::from_value(attachments).map_err(|error| error.to_string())?;

        let (prompt, handle) = {
            let mut state = self
                .inner
                .lock()
                .map_err(|error| format!("Internal AI state error: {error}"))?;
            let managed = state
                .sessions
                .get_mut(&session_id)
                .ok_or_else(|| format!("AI session not found: {session_id}"))?;
            if managed.session.runtime_id == PI_RUNTIME_ID
                && managed.session.status == AiSessionStatus::Streaming
            {
                return Err(
                    "Pi is still processing the previous prompt. Wait for it to finish or cancel the turn."
                        .to_string(),
                );
            }
            if managed.session.parent_session_id.is_some() && managed.session.closed_at.is_some() {
                return Err(
                    "This subagent was closed by its parent thread and can't receive new messages."
                        .to_string(),
                );
            }
            if managed.session.runtime_id == CODEX_RUNTIME_ID
                && managed.session.parent_session_id.is_some()
            {
                return Err("Send instructions to the parent Codex session.".into());
            }
            let handle = managed
                .runtime_handle
                .clone()
                .ok_or_else(|| "AI runtime session is not connected.".to_string())?;
            resolve_managed_attachment_inputs(
                &mut attachments,
                managed.vault_root.as_deref(),
                history_storage,
            )?;
            let prompt = build_prompt_blocks_with_attachments(
                &content,
                &attachments,
                managed.vault_root.as_deref(),
                &managed.additional_roots,
                handle.prompt_capabilities(),
                Some(managed.session.runtime_id.as_str()),
            )?;
            managed.session.status = AiSessionStatus::Streaming;
            touch_session(&mut state, &session_id);
            (prompt, handle)
        };

        if let Err(error) = handle.prompt(&session_id, prompt) {
            if error.is_transport_disconnected() {
                self.disconnect_runtime_session_after_send_failure(&session_id, handle.process_id)?;
                return Err("The AI runtime disconnected while sending. Reconnect the chat and retry the message.".to_string());
            }
            return Err(error.into_message());
        }
        self.load_session(&json!({ "sessionId": session_id }))
    }

    /// Sends the cancellation in RPC order. Codex acknowledges it once the turn
    /// has stopped, so the caller must be able to wait without blocking other RPCs.
    pub(crate) fn start_cancel_turn(&self, args: &Value) -> Result<TurnCancellation, String> {
        let session_id = required_string(args, &["sessionId", "session_id"])?;
        let child_handle = {
            let state = self.inner.lock().map_err(|e| e.to_string())?;
            let managed = state
                .sessions
                .get(&session_id)
                .ok_or("AI session not found")?;
            if managed.session.runtime_id == CODEX_RUNTIME_ID
                && managed.session.parent_session_id.is_some()
            {
                if !managed.session.can_cancel_subagent
                    || !matches!(
                        managed.session.subagent_state.as_deref(),
                        Some("running" | "requires_action")
                    )
                {
                    return Err("Codex has not enabled cancellation for this subagent.".into());
                }
                Some((
                    managed
                        .runtime_handle
                        .clone()
                        .ok_or("Subagent disconnected")?,
                    managed.session.clone(),
                ))
            } else {
                None
            }
        };
        if let Some((handle, session)) = child_handle {
            let response = handle
                .start_cancel(session.runtime_session_id.as_deref().unwrap_or(&session_id))?;
            return Ok(TurnCancellation {
                ai: self.clone(),
                session_id,
                child: Some(session),
                handle: Some(handle),
                response: Some(response),
            });
        }
        self.cancel_user_input_waiters_for_session(&session_id);
        self.cancel_url_elicitation_waiters_for_session(&session_id);
        let handle = self.session_handle(&session_id)?;
        let response = handle
            .as_ref()
            .map(|handle| handle.start_cancel(&session_id))
            .transpose()?;
        Ok(TurnCancellation {
            ai: self.clone(),
            session_id,
            child: None,
            handle,
            response,
        })
    }

    fn finish_cancel_turn(&self, cancellation: TurnCancellation) -> Result<Value, String> {
        let TurnCancellation {
            session_id,
            child,
            handle,
            response,
            ..
        } = cancellation;
        // The actor needs the session lock to process the idle notification
        // that acknowledges a Codex cancellation.
        if let Some(response) = response {
            AcpSessionHandle::wait(response).map_err(AcpRequestError::into_message)?;
        }
        if let Some(session) = child {
            self.cancel_user_input_waiters_for_session(&session_id);
            self.cancel_url_elicitation_waiters_for_session(&session_id);
            return Ok(json!(session));
        }
        let session = {
            let mut state = self.inner.lock().map_err(|error| error.to_string())?;
            let managed = state
                .sessions
                .get_mut(&session_id)
                .ok_or_else(|| format!("AI session not found: {session_id}"))?;
            if managed.runtime_handle.as_ref().map(|h| h.process_id)
                != handle.as_ref().map(|h| h.process_id)
            {
                return Err("The AI session was replaced during cancellation.".into());
            }
            if handle.is_some_and(|handle| handle.tracks_turns()) {
                // The actor already recorded the end of the turn. Another one may
                // have started since, so do not report this session as idle.
                return Ok(json!(managed.session));
            }
            managed.session.status = AiSessionStatus::Idle;
            managed.session.clone()
        };
        self.emit_session(AI_SESSION_UPDATED_EVENT, &session);
        Ok(json!(session))
    }

    pub(crate) fn respond_permission(&self, args: &Value) -> Result<Value, String> {
        let input: AiRespondPermissionInput = input_from_args(args)?;
        let handle = self
            .session_handle(&input.session_id)?
            .ok_or_else(|| "AI runtime session is not connected.".to_string())?;
        handle.respond_permission(&input.request_id, input.option_id.as_deref())?;
        self.load_session(&json!({ "sessionId": input.session_id }))
    }

    pub(crate) fn respond_user_input(&self, args: &Value) -> Result<Value, String> {
        let input: AiRespondUserInputInput = input_from_args(args)?;
        let request_id = input.request_id;
        let session_id = input.session_id;
        let action = input.action;
        let answers = input.answers;
        let (waiter, response) = {
            let mut waiters = self
                .user_input_waiters
                .lock()
                .map_err(|error| format!("Internal AI user input state error: {error}"))?;
            let waiter = waiters
                .get(&request_id)
                .ok_or_else(|| format!("AI user input request not found: {request_id}"))?;
            if waiter.session_id != session_id {
                return Err(format!(
                    "AI user input request {request_id} belongs to a different session."
                ));
            }
            let response = create_elicitation_response_from_user_input(
                action.as_deref(),
                answers,
                &waiter.fields,
            )?;
            let waiter = waiters
                .remove(&request_id)
                .expect("validated user input waiter should still exist");
            (waiter, response)
        };
        waiter
            .response_tx
            .send(response)
            .map_err(|_| "AI user input request was closed.".to_string())?;
        self.load_session(&json!({ "sessionId": session_id }))
    }

    pub(crate) fn respond_url_elicitation(&self, args: &Value) -> Result<Value, String> {
        let input: AiRespondUrlElicitationInput = input_from_args(args)?;
        let response = create_url_elicitation_response(&input.action)?;
        let waiter = {
            let mut waiters = self
                .url_elicitation_waiters
                .lock()
                .map_err(|error| format!("Internal AI URL elicitation state error: {error}"))?;
            if let Some(waiter) = waiters.get(&input.request_id) {
                if waiter.session_id != input.session_id {
                    return Err(format!(
                        "AI URL elicitation request {} belongs to a different session.",
                        input.request_id
                    ));
                }
            }
            waiters.remove(&input.request_id)
        };
        let Some(waiter) = waiter else {
            let completed_by_runtime = self
                .completed_url_elicitations
                .lock()
                .map_err(|error| {
                    format!("Internal AI URL elicitation completion state error: {error}")
                })?
                .contains(&input.request_id);
            if completed_by_runtime {
                return Err(format!(
                    "AI URL elicitation request already completed by runtime: {}",
                    input.request_id
                ));
            }
            return Err(format!(
                "AI URL elicitation request not found: {}",
                input.request_id
            ));
        };
        waiter
            .response_tx
            .send(response)
            .map_err(|_| "AI URL elicitation request was closed.".to_string())?;
        self.load_session(&json!({ "sessionId": input.session_id }))
    }

    pub(crate) fn delete_runtime_session(&self, args: &Value) -> Result<Value, String> {
        let session_id = required_string(args, &["sessionId", "session_id"])?;
        self.cancel_user_input_waiters_for_session(&session_id);
        self.cancel_url_elicitation_waiters_for_session(&session_id);
        let mut state = self
            .inner
            .lock()
            .map_err(|error| format!("Internal AI state error: {error}"))?;
        let removed = state
            .sessions
            .remove(&session_id)
            .ok_or_else(|| format!("AI session not found: {session_id}"))?;
        state.session_order.retain(|id| id != &session_id);
        state
            .conversation_turn_bindings
            .retain(|_, owner| owner.session_id != session_id);
        let shutdown_handle = removed.runtime_handle.filter(|handle| {
            !state.sessions.values().any(|managed| {
                managed
                    .runtime_handle
                    .as_ref()
                    .is_some_and(|candidate| candidate.process_id == handle.process_id)
            })
        });
        drop(state);
        self.tool_diffs.clear_session(&session_id);
        if let Some(handle) = shutdown_handle {
            handle.shutdown()?;
        }
        Ok(json!(null))
    }

    /// Removes the sessions at once. Only stopping their processes is left to wait for.
    pub(crate) fn remove_runtime_sessions_for_vault(
        &self,
        vault_root: Option<PathBuf>,
    ) -> Result<StoppingRuntimes, String> {
        let mut state = self
            .inner
            .lock()
            .map_err(|error| format!("Internal AI state error: {error}"))?;
        for starting in state.starting.values() {
            if starting.vault_root == vault_root {
                starting.discarded.send_replace(true);
            }
        }
        let session_ids = state
            .sessions
            .iter()
            .filter(|(_, managed)| managed.vault_root == vault_root)
            .map(|(session_id, _)| session_id.clone())
            .collect::<Vec<_>>();
        let mut shutdown_handles = HashMap::new();
        for session_id in session_ids {
            self.cancel_user_input_waiters_for_session(&session_id);
            self.cancel_url_elicitation_waiters_for_session(&session_id);
            if let Some(removed) = state.sessions.remove(&session_id) {
                if let Some(handle) = removed.runtime_handle {
                    shutdown_handles.entry(handle.process_id).or_insert(handle);
                }
            }
            state.session_order.retain(|id| id != &session_id);
            state
                .conversation_turn_bindings
                .retain(|_, owner| owner.session_id != session_id);
            self.tool_diffs.clear_session(&session_id);
        }
        drop(state);
        Ok(StoppingRuntimes(shutdown_handles.into_values().collect()))
    }

    pub(crate) fn register_file_baseline(&self, args: &Value) -> Result<Value, String> {
        let session_id = required_string(args, &["sessionId", "session_id"])?;
        let display_path = required_string(args, &["displayPath", "display_path"])?;
        let content = required_string(args, &["content"])?;
        let state = self
            .inner
            .lock()
            .map_err(|error| format!("Internal AI state error: {error}"))?;
        state
            .sessions
            .get(&session_id)
            .ok_or_else(|| format!("AI session not found: {session_id}"))?;
        self.tool_diffs
            .register_file_baseline(&session_id, &display_path, content);
        Ok(json!(null))
    }

    pub(crate) fn has_recent_agent_write(&self, path: &Path) -> bool {
        self.agent_writes.has_recent_match(path)
    }

    pub(crate) fn start_auth_terminal_session(&self, args: &Value) -> Result<Value, String> {
        let input: AiAuthTerminalStartInput = input_from_args(args)?;
        validate_runtime_id(&input.runtime_id)?;

        let mut setup = self
            .inner
            .lock()
            .map_err(|error| format!("Internal AI state error: {error}"))?
            .setup
            .get(&input.runtime_id)
            .cloned()
            .unwrap_or_default();
        if let Some(custom_binary_path) =
            input.custom_binary_path.and_then(normalize_optional_string)
        {
            setup.custom_binary_path = Some(custom_binary_path);
        }

        let session_id = format!(
            "authterm-{}",
            self.auth_terminal_counter.fetch_add(1, Ordering::Relaxed)
        );
        let method_id = input
            .method_id
            .and_then(normalize_optional_string)
            .unwrap_or_else(|| default_terminal_auth_method(&input.runtime_id).to_string());
        let cwd = resolve_auth_terminal_cwd(input.vault_path.as_deref())?;
        let launch_config =
            auth_terminal_launch_config(&input.runtime_id, &method_id, &setup, cwd)?;
        self.persist_auth_terminal_pending_setup(&input.runtime_id, &method_id, setup)?;
        let snapshot = self.spawn_auth_terminal_session(
            session_id,
            launch_config,
            input.cols.unwrap_or(AUTH_TERMINAL_DEFAULT_COLS),
            input.rows.unwrap_or(AUTH_TERMINAL_DEFAULT_ROWS),
        )?;
        Ok(json!(snapshot))
    }

    fn persist_auth_terminal_pending_setup(
        &self,
        runtime_id: &str,
        method_id: &str,
        setup: RuntimeSetupState,
    ) -> Result<(), String> {
        let _updating = self.setup_store.begin_update();
        let mut pending_setup = self.stored_setup()?;

        let pending = pending_setup.entry(runtime_id.to_string()).or_default();
        *pending = setup;
        pending.auth_method = Some(method_id.to_string());
        pending.auth_ready = false;
        pending.suppress_persisted_auth = false;
        if !is_invalidation_tracked_external_auth_runtime(runtime_id) {
            pending.auth_invalidated_at_ms = None;
        }
        pending.message = None;
        self.setup_store.save(&pending_setup)?;

        let mut state = self
            .inner
            .lock()
            .map_err(|error| format!("Internal AI state error: {error}"))?;
        state.setup = pending_setup;
        state.setup_load_error = None;
        Ok(())
    }

    fn invalidate_auth_after_session_start_error(
        &self,
        runtime_id: &str,
        setup_at_start: &RuntimeSetupState,
        error: &str,
    ) -> Result<(), String> {
        let claude_method = (runtime_id == CLAUDE_RUNTIME_ID && is_claude_auth_error(error))
            .then(|| effective_auth_method_for_acp_process_spec(runtime_id, setup_at_start))
            .flatten()
            .filter(|method| matches!(method.as_str(), "claude-ai-login" | "claude-login"));
        let grok_source = (runtime_id == GROK_RUNTIME_ID && is_grok_auth_error(error))
            .then(|| grok_auth_failure_source(setup_at_start))
            .flatten();
        if claude_method.is_none() && grok_source.is_none() {
            return Ok(());
        }

        let _updating = self.setup_store.begin_update();
        let mut pending_setup = self.stored_setup()?;

        let setup = pending_setup.entry(runtime_id.to_string()).or_default();
        if let Some(method) = claude_method {
            apply_claude_auth_failure(setup, method);
        } else if let Some(source) = grok_source {
            apply_grok_auth_failure(setup, source);
        }
        self.setup_store.save(&pending_setup)?;

        let mut state = self
            .inner
            .lock()
            .map_err(|error| format!("Internal AI state error: {error}"))?;
        state.setup = pending_setup;
        state.setup_load_error = None;
        Ok(())
    }

    pub(crate) fn write_auth_terminal_session(&self, args: &Value) -> Result<Value, String> {
        let input: AiAuthTerminalWriteInput = input_from_args(args)?;
        let (writer, snapshot) = {
            let sessions = self
                .auth_terminal_sessions
                .lock()
                .map_err(|error| format!("Internal auth terminal state error: {error}"))?;
            let session = sessions
                .get(&input.session_id)
                .ok_or_else(|| format!("Auth terminal session not found: {}", input.session_id))?;
            (Arc::clone(&session.writer), Arc::clone(&session.snapshot))
        };

        let mut writer_guard = writer
            .lock()
            .map_err(|error| format!("Internal auth terminal state error: {error}"))?;
        let writer = if let Some(writer) = writer_guard.as_mut() {
            writer
        } else {
            let status = snapshot
                .lock()
                .map(|snapshot| snapshot.status.clone())
                .unwrap_or(AiAuthTerminalStatus::Error);
            return Err(match status {
                AiAuthTerminalStatus::Exited => {
                    "Auth terminal session has already exited".to_string()
                }
                AiAuthTerminalStatus::Error => {
                    "Auth terminal session is no longer available".to_string()
                }
                _ => "Auth terminal writer is not available".to_string(),
            });
        };
        writer
            .write_all(input.data.as_bytes())
            .map_err(|error| format!("Failed to write to auth terminal: {error}"))?;
        writer
            .flush()
            .map_err(|error| format!("Failed to flush auth terminal input: {error}"))?;
        Ok(json!(null))
    }

    pub(crate) fn resize_auth_terminal_session(&self, args: &Value) -> Result<Value, String> {
        let input: AiAuthTerminalResizeInput = input_from_args(args)?;
        let (snapshot, master) = {
            let sessions = self
                .auth_terminal_sessions
                .lock()
                .map_err(|error| format!("Internal auth terminal state error: {error}"))?;
            let session = sessions
                .get(&input.session_id)
                .ok_or_else(|| format!("Auth terminal session not found: {}", input.session_id))?;
            (Arc::clone(&session.snapshot), Arc::clone(&session.master))
        };

        let cols = input.cols.max(1);
        let rows = input.rows.max(1);
        let master_guard = master
            .lock()
            .map_err(|error| format!("Internal auth terminal state error: {error}"))?;
        if let Some(master) = master_guard.as_ref() {
            master
                .resize(PtySize {
                    cols,
                    rows,
                    pixel_width: 0,
                    pixel_height: 0,
                })
                .map_err(|error| format!("Failed to resize auth terminal PTY: {error}"))?;
        }

        let mut snapshot = snapshot
            .lock()
            .map_err(|error| format!("Internal auth terminal state error: {error}"))?;
        snapshot.cols = cols;
        snapshot.rows = rows;
        Ok(json!(snapshot.clone()))
    }

    pub(crate) fn close_auth_terminal_session(&self, args: &Value) -> Result<Value, String> {
        let session_id = required_string(args, &["sessionId", "session_id"])?;
        let handle = self
            .auth_terminal_sessions
            .lock()
            .map_err(|error| format!("Internal auth terminal state error: {error}"))?
            .remove(&session_id);
        if let Some(handle) = handle {
            handle.closed.store(true, Ordering::Relaxed);
            handle.release_runtime_resources(true);
        }
        Ok(json!(null))
    }

    pub(crate) fn get_auth_terminal_session_snapshot(&self, args: &Value) -> Result<Value, String> {
        let session_id = required_string(args, &["sessionId", "session_id"])?;
        let sessions = self
            .auth_terminal_sessions
            .lock()
            .map_err(|error| format!("Internal auth terminal state error: {error}"))?;
        Ok(json!(sessions
            .get(&session_id)
            .ok_or_else(|| format!("Auth terminal session not found: {session_id}"))?
            .snapshot()?))
    }

    fn spawn_auth_terminal_session(
        &self,
        session_id: String,
        launch_config: AuthTerminalLaunchConfig,
        cols: u16,
        rows: u16,
    ) -> Result<AiAuthTerminalSessionSnapshot, String> {
        let cols = cols.max(1);
        let rows = rows.max(1);
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                cols,
                rows,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|error| format!("Failed to create auth terminal PTY: {error}"))?;

        let master = Arc::new(Mutex::new(Some(pair.master)));
        let mut command = CommandBuilder::new(&launch_config.program);
        command.args(&launch_config.args);
        command.cwd(&launch_config.cwd);
        command.env("TERM", "xterm-256color");
        command.env("COLUMNS", cols.to_string());
        command.env("LINES", rows.to_string());
        for (key, value) in &launch_config.env {
            command.env(key, value);
        }

        let child = pair.slave.spawn_command(command).map_err(|error| {
            format!(
                "Failed to start {} sign-in terminal: {error}",
                launch_config.display_name
            )
        })?;
        let killer = child.clone_killer();
        let writer = master
            .lock()
            .map_err(|error| format!("Internal auth terminal state error: {error}"))?
            .as_ref()
            .ok_or_else(|| "Auth terminal PTY is not available".to_string())?
            .take_writer()
            .map_err(|error| format!("Failed to open auth terminal writer: {error}"))?;
        let reader = master
            .lock()
            .map_err(|error| format!("Internal auth terminal state error: {error}"))?
            .as_ref()
            .ok_or_else(|| "Auth terminal PTY is not available".to_string())?
            .try_clone_reader()
            .map_err(|error| format!("Failed to open auth terminal reader: {error}"))?;

        let snapshot = Arc::new(Mutex::new(AiAuthTerminalSessionSnapshot {
            session_id: session_id.clone(),
            runtime_id: launch_config.runtime_id.clone(),
            program: launch_config.program.display().to_string(),
            display_name: launch_config.display_name,
            cwd: launch_config.cwd.to_string_lossy().into_owned(),
            cols,
            rows,
            buffer: String::new(),
            status: AiAuthTerminalStatus::Running,
            exit_code: None,
            error_message: None,
        }));

        let handle = AuthTerminalHandle {
            snapshot: Arc::clone(&snapshot),
            master: Arc::clone(&master),
            writer: Arc::new(Mutex::new(Some(writer))),
            child: Arc::new(Mutex::new(Some(child))),
            killer: Arc::new(Mutex::new(Some(killer))),
            closed: Arc::new(AtomicBool::new(false)),
        };

        let terminal_context = AuthTerminalContext {
            snapshot: Arc::clone(&handle.snapshot),
            closed: Arc::clone(&handle.closed),
            session_state: Arc::clone(&self.inner),
            setup_store: self.setup_store.clone(),
            runtime_id: launch_config.runtime_id.clone(),
            method_id: launch_config.method_id.clone(),
            event_tx: self.event_tx.clone(),
        };
        let process_handles = AuthTerminalProcessHandles {
            master: Arc::clone(&handle.master),
            writer: Arc::clone(&handle.writer),
            child: Arc::clone(&handle.child),
            killer: Arc::clone(&handle.killer),
        };

        spawn_auth_terminal_output_reader(reader, terminal_context.clone());
        spawn_auth_terminal_exit_monitor(process_handles, terminal_context);

        let created_snapshot = handle.snapshot()?;
        emit_auth_terminal_started(&self.event_tx, &created_snapshot);

        self.auth_terminal_sessions
            .lock()
            .map_err(|error| format!("Internal auth terminal state error: {error}"))?
            .insert(session_id, handle);

        Ok(created_snapshot)
    }

    fn update_session<F>(&self, session_id: &str, update: F) -> Result<Value, String>
    where
        F: FnOnce(&mut AiSession) -> Result<(), String>,
    {
        let session = {
            let mut state = self
                .inner
                .lock()
                .map_err(|error| format!("Internal AI state error: {error}"))?;
            let managed = state
                .sessions
                .get_mut(session_id)
                .ok_or_else(|| format!("AI session not found: {session_id}"))?;
            update(&mut managed.session)?;
            let session = managed.session.clone();
            touch_session(&mut state, session_id);
            session
        };
        self.emit_session("ai://session-updated", &session);
        Ok(json!(session))
    }

    fn session_runtime_id(&self, session_id: &str) -> Result<String, String> {
        let state = self
            .inner
            .lock()
            .map_err(|error| format!("Internal AI state error: {error}"))?;
        state
            .sessions
            .get(session_id)
            .map(|managed| managed.session.runtime_id.clone())
            .ok_or_else(|| format!("AI session not found: {session_id}"))
    }

    fn session_config_option_remote_command(
        &self,
        session_id: &str,
        option_id: &str,
    ) -> Result<AcpConfigOptionRemoteCommand, String> {
        let state = self
            .inner
            .lock()
            .map_err(|error| format!("Internal AI state error: {error}"))?;
        let managed = state
            .sessions
            .get(session_id)
            .ok_or_else(|| format!("AI session not found: {session_id}"))?;
        Ok(acp_config_option_remote_command(
            &managed.session.runtime_id,
            &managed.session.config_options,
            option_id,
        ))
    }

    fn session_model_config_option_id(&self, session_id: &str) -> Result<Option<String>, String> {
        let state = self
            .inner
            .lock()
            .map_err(|error| format!("Internal AI state error: {error}"))?;
        let managed = state
            .sessions
            .get(session_id)
            .ok_or_else(|| format!("AI session not found: {session_id}"))?;
        Ok(managed
            .session
            .config_options
            .iter()
            .find(|option| matches!(option.category, AiConfigOptionCategory::Model))
            .map(|option| option.id.clone()))
    }

    fn session_handle(&self, session_id: &str) -> Result<Option<AcpSessionHandle>, String> {
        let state = self
            .inner
            .lock()
            .map_err(|error| format!("Internal AI state error: {error}"))?;
        state
            .sessions
            .get(session_id)
            .map(|managed| managed.runtime_handle.clone())
            .ok_or_else(|| format!("AI session not found: {session_id}"))
    }

    fn disconnect_runtime_session_after_send_failure(
        &self,
        session_id: &str,
        process_id: u64,
    ) -> Result<(), String> {
        let runtime_id = {
            let mut state = self
                .inner
                .lock()
                .map_err(|error| format!("Internal AI state error: {error}"))?;
            let managed = state
                .sessions
                .get(session_id)
                .ok_or_else(|| format!("AI session not found: {session_id}"))?;
            if managed
                .runtime_handle
                .as_ref()
                .map(|handle| handle.process_id != process_id)
                .unwrap_or(true)
            {
                return Ok(());
            }
            let runtime_id = managed.session.runtime_id.clone();
            for managed in state.sessions.values_mut() {
                if managed
                    .runtime_handle
                    .as_ref()
                    .is_some_and(|handle| handle.process_id == process_id)
                {
                    managed.runtime_handle = None;
                    managed.session.status = AiSessionStatus::Idle;
                }
            }
            runtime_id
        };

        eprintln!(
            "ACP runtime transport disconnected phase=send runtime_id={runtime_id} process_id={process_id}"
        );
        emit_event(
            &self.event_tx,
            AI_RUNTIME_CONNECTION_EVENT,
            json!(AiRuntimeConnectionPayload {
                runtime_id,
                session_id: Some(session_id.to_string()),
                status: "error".to_string(),
                message: Some("The AI runtime disconnected while sending. Reconnect the chat and retry the message.".to_string()),
            }),
        );
        Ok(())
    }

    fn cancel_user_input_waiters_for_session(&self, session_id: &str) {
        cancel_user_input_waiters_matching(&self.user_input_waiters, |waiter| {
            waiter.session_id == session_id
        });
    }

    fn cancel_url_elicitation_waiters_for_session(&self, session_id: &str) {
        cancel_url_elicitation_waiters_matching(&self.url_elicitation_waiters, |waiter| {
            waiter.session_id == session_id
        });
    }

    fn emit_session(&self, event_name: &str, session: &AiSession) {
        self.emit_json(event_name, json!(session));
    }

    fn emit_json(&self, event_name: &str, payload: Value) {
        emit_event(&self.event_tx, event_name, payload);
    }
}

fn resolve_managed_attachment_inputs(
    attachments: &mut [AiAttachmentInput],
    vault_root: Option<&Path>,
    history_storage: &Mutex<crate::ai_history::AiHistoryStorageService>,
) -> Result<(), String> {
    for attachment in attachments {
        let Some(attachment_id) = attachment.managed_attachment_id.as_deref() else {
            continue;
        };
        if attachment.attachment_type.as_deref() != Some("file") {
            return Err("Managed attachments must use the file attachment type.".to_string());
        }
        if attachment.file_path.is_some()
            || attachment.path.is_some()
            || attachment.content.is_some()
        {
            return Err(
                "Managed attachments cannot include a physical path or inline content.".to_string(),
            );
        }
        let vault_root = vault_root
            .ok_or_else(|| "Managed attachments require an open vault session.".to_string())?;
        let (bytes, file_name, mime_type) = history_storage
            .lock()
            .map_err(|error| format!("Internal AI history state error: {error}"))?
            .resolve_managed_attachment_for_runtime(vault_root, attachment_id)?;
        if let Some(declared_file_name) = attachment.file_name.as_deref() {
            if declared_file_name != file_name {
                return Err("Managed attachment file name does not match its blob.".to_string());
            }
        }
        if let Some(declared_mime_type) = attachment.mime_type.as_deref() {
            if declared_mime_type != mime_type {
                return Err("Managed attachment MIME type does not match its blob.".to_string());
            }
        }
        attachment.file_name = Some(file_name);
        attachment.mime_type = Some(mime_type);
        attachment.managed_bytes = Some(bytes);
    }
    Ok(())
}

/// A cancellation already sent to the runtime but not yet acknowledged.
pub(crate) struct TurnCancellation {
    ai: NativeAi,
    session_id: String,
    child: Option<AiSession>,
    handle: Option<AcpSessionHandle>,
    response: Option<mpsc::Receiver<Result<(), String>>>,
}

impl TurnCancellation {
    pub(crate) fn waits_for_turn(&self) -> bool {
        self.handle
            .as_ref()
            .is_some_and(|handle| handle.tracks_turns())
    }

    pub(crate) fn finish(self) -> Result<Value, String> {
        self.ai.clone().finish_cancel_turn(self)
    }
}

struct CreatedAcpSession {
    session: AiSession,
    handle: AcpSessionHandle,
}

#[derive(Debug, Clone)]
enum AcpSessionStartMode {
    Fork {
        session_id: String,
        additional_directories: Vec<PathBuf>,
    },
    New {
        additional_directories: Vec<PathBuf>,
    },
    Resume {
        session_id: String,
        additional_directories: Vec<PathBuf>,
    },
    Load {
        session_id: String,
        additional_directories: Vec<PathBuf>,
    },
}

impl AcpSessionStartMode {
    fn additional_directories(&self) -> &[PathBuf] {
        match self {
            AcpSessionStartMode::New {
                additional_directories,
            }
            | AcpSessionStartMode::Fork {
                additional_directories,
                ..
            }
            | AcpSessionStartMode::Resume {
                additional_directories,
                ..
            }
            | AcpSessionStartMode::Load {
                additional_directories,
                ..
            } => additional_directories,
        }
    }

    fn continuation_strategy(&self) -> Option<AcpContinuationStrategy> {
        match self {
            Self::New { .. } | Self::Fork { .. } => None,
            Self::Resume { .. } => Some(AcpContinuationStrategy::Resume),
            Self::Load { .. } => Some(AcpContinuationStrategy::Load),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum AcpSessionStartError {
    ContinuationUnavailable(String),
    Other(String),
}

impl AcpSessionStartError {
    fn message(&self) -> &str {
        match self {
            Self::ContinuationUnavailable(message) | Self::Other(message) => message,
        }
    }
}

impl std::fmt::Display for AcpSessionStartError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.message())
    }
}

struct AcpSessionStartResponse {
    session_id: String,
    modes: Option<SessionModeState>,
    config_options: Option<Vec<SessionConfigOption>>,
    continuation_strategy: Option<AcpContinuationStrategy>,
}

#[derive(Debug)]
enum AcpRequestError {
    CommandChannelClosed,
    ResponseChannelClosed,
    Remote(String),
}

impl AcpRequestError {
    fn is_transport_disconnected(&self) -> bool {
        matches!(
            self,
            Self::CommandChannelClosed | Self::ResponseChannelClosed
        )
    }

    fn into_message(self) -> String {
        match self {
            Self::CommandChannelClosed => "The AI runtime command channel is closed.".to_string(),
            Self::ResponseChannelClosed => "The AI runtime response channel is closed.".to_string(),
            Self::Remote(message) => message,
        }
    }
}

impl AcpSessionHandle {
    /// With v2 the actor ends turns from the agent's own state, and only
    /// acknowledges a cancellation once the turn has stopped.
    fn tracks_turns(&self) -> bool {
        self.protocol == AcpProtocol::V2
    }

    fn request<T>(
        &self,
        build: impl FnOnce(mpsc::Sender<Result<T, String>>) -> AcpCommand,
    ) -> Result<T, AcpRequestError> {
        Self::wait(self.send(build)?)
    }

    fn send<T>(
        &self,
        build: impl FnOnce(mpsc::Sender<Result<T, String>>) -> AcpCommand,
    ) -> Result<mpsc::Receiver<Result<T, String>>, AcpRequestError> {
        let (response_tx, response_rx) = mpsc::channel();
        self.command_tx
            .send(build(response_tx))
            .map_err(|_| AcpRequestError::CommandChannelClosed)?;
        Ok(response_rx)
    }

    fn wait<T>(response: mpsc::Receiver<Result<T, String>>) -> Result<T, AcpRequestError> {
        response
            .recv()
            .map_err(|_| AcpRequestError::ResponseChannelClosed)?
            .map_err(AcpRequestError::Remote)
    }

    fn announce_registered(&self) {
        // A closed actor already reported its own disconnection.
        let _ = self.command_tx.send(AcpCommand::Registered);
    }

    fn prompt_capabilities(&self) -> AcpPromptCapabilities {
        self.prompt_capabilities
            .lock()
            .map(|capabilities| *capabilities)
            .unwrap_or_default()
    }

    fn prompt(&self, session_id: &str, prompt: Vec<ContentBlock>) -> Result<(), AcpRequestError> {
        self.request(|response_tx| AcpCommand::Prompt {
            session_id: session_id.to_string(),
            prompt,
            response_tx,
        })
    }

    fn set_mode(&self, session_id: &str, mode_id: &str) -> Result<(), String> {
        self.request(|response_tx| AcpCommand::SetMode {
            session_id: session_id.to_string(),
            mode_id: mode_id.to_string(),
            response_tx,
        })
        .map_err(AcpRequestError::into_message)
    }

    fn set_config_option(
        &self,
        session_id: &str,
        option_id: &str,
        value: &str,
    ) -> Result<Vec<SessionConfigOption>, String> {
        self.request(|response_tx| AcpCommand::SetConfigOption {
            session_id: session_id.to_string(),
            option_id: option_id.to_string(),
            value: value.to_string(),
            response_tx,
        })
        .map_err(AcpRequestError::into_message)
    }

    fn start_cancel(&self, session_id: &str) -> Result<mpsc::Receiver<Result<(), String>>, String> {
        self.send(|response_tx| AcpCommand::Cancel {
            session_id: session_id.to_string(),
            response_tx,
        })
        .map_err(AcpRequestError::into_message)
    }

    fn respond_permission(&self, request_id: &str, option_id: Option<&str>) -> Result<(), String> {
        self.request(|response_tx| AcpCommand::RespondPermission {
            request_id: request_id.to_string(),
            option_id: option_id.map(ToString::to_string),
            response_tx,
        })
        .map_err(AcpRequestError::into_message)
    }

    fn shutdown(&self) -> Result<(), String> {
        self.request(|response_tx| AcpCommand::Shutdown { response_tx })
            .map_err(AcpRequestError::into_message)
    }
}

#[derive(Clone)]
struct NativeAcpClient {
    event_tx: Sender<RpcOutput>,
    session_state: Arc<Mutex<NativeAiInner>>,
    message_ids: Arc<Mutex<HashMap<MessageStreamKey, String>>>,
    thinking_ids: Arc<Mutex<HashMap<String, String>>>,
    permission_waiters: Arc<Mutex<HashMap<String, oneshot::Sender<RequestPermissionOutcome>>>>,
    permission_request_tools: Arc<Mutex<PermissionRequestTools>>,
    user_input_waiters: Arc<Mutex<HashMap<String, ElicitationWaiter>>>,
    url_elicitation_waiters: Arc<Mutex<HashMap<String, UrlElicitationWaiter>>>,
    completed_url_elicitations: Arc<Mutex<VecDeque<String>>>,
    directed_messages: Arc<Mutex<HashSet<(String, String)>>>,
    turns: Arc<Mutex<HashMap<String, turns::TurnState>>>,
    suppressed_status_tool_calls: Arc<Mutex<HashSet<String>>>,
    tool_diffs: ToolDiffState,
    agent_writes: AgentWriteTracker,
    terminal_output: Arc<Mutex<HashMap<String, String>>>,
    terminal_exit: Arc<Mutex<HashMap<String, TerminalExitMeta>>>,
    suppress_replayed_session_events: Arc<AtomicBool>,
    product_profile: RuntimeProductProfile,
}

#[derive(Default)]
struct PermissionRequestTools {
    by_request: HashMap<String, (String, String)>,
    abandoned_tools: HashSet<(String, String)>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct MessageStreamKey {
    session_id: String,
    role: MessageRole,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum MessageRole {
    User,
    Assistant,
}

impl MessageRole {
    fn as_str(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Assistant => "assistant",
        }
    }

    fn id_kind(self) -> &'static str {
        match self {
            Self::User => "user-message",
            Self::Assistant => "message",
        }
    }
}

impl NativeAcpClient {
    fn allows_proprietary_actions(&self) -> bool {
        self.product_profile == RuntimeProductProfile::BuiltIn
    }

    fn emit<T: serde::Serialize>(&self, event_name: &str, payload: T) {
        if let Ok(value) = serde_json::to_value(payload) {
            emit_event(&self.event_tx, event_name, value);
        }
    }

    fn emit_session_update_from_result(&self, result: Result<Option<AiSession>, String>) {
        match result {
            Ok(Some(session)) => self.emit(AI_SESSION_UPDATED_EVENT, session),
            Ok(None) => {}
            Err(message) => self.emit(
                AI_SESSION_ERROR_EVENT,
                AiSessionErrorPayload {
                    session_id: None,
                    message,
                },
            ),
        }
    }

    fn cancel_abandoned_permission(&self, session_id: &str, update: &ToolCallUpdate) {
        if update.fields.status != Some(ToolCallStatus::Failed)
            || update
                .fields
                .raw_output
                .as_ref()
                .and_then(|raw| raw.get("reason"))
                .and_then(Value::as_str)
                .is_none_or(|reason| {
                    !matches!(
                        reason,
                        "elicitation_abandoned" | "network_approval_resolved"
                    )
                })
        {
            return;
        }
        let ids = {
            let Ok(mut tools) = self.permission_request_tools.lock() else {
                return;
            };
            tools
                .abandoned_tools
                .insert((session_id.to_string(), update.tool_call_id.0.to_string()));
            let ids: Vec<_> = tools
                .by_request
                .iter()
                .filter(|(_, (session, tool))| {
                    session == session_id && tool == update.tool_call_id.0.as_ref()
                })
                .map(|(id, _)| id.clone())
                .collect();
            for id in &ids {
                tools.by_request.remove(id);
            }
            ids
        };
        if let Ok(mut waiters) = self.permission_waiters.lock() {
            for id in ids {
                if let Some(waiter) = waiters.remove(&id) {
                    let _ = waiter.send(RequestPermissionOutcome::Cancelled);
                }
            }
        }
    }

    fn cancel_all_user_input_waiters(&self) {
        cancel_user_input_waiters_matching(&self.user_input_waiters, |_| true);
        cancel_url_elicitation_waiters_matching(&self.url_elicitation_waiters, |_| true);
    }

    fn apply_config_options_update(
        &self,
        session_id: &str,
        config_options: Vec<SessionConfigOption>,
    ) -> Result<Option<AiSession>, String> {
        let mut state = self
            .session_state
            .lock()
            .map_err(|error| format!("Internal AI state error: {error}"))?;
        let Some(managed) = state.sessions.get_mut(session_id) else {
            return Ok(None);
        };
        let mapped_options =
            map_session_config_options(&managed.session.runtime_id, config_options);
        apply_config_options_to_session(&mut managed.session, mapped_options);
        let session = managed.session.clone();
        touch_session(&mut state, session_id);
        Ok(Some(session))
    }

    fn apply_current_mode_update(
        &self,
        session_id: &str,
        mode_id: String,
    ) -> Result<Option<AiSession>, String> {
        let mut state = self
            .session_state
            .lock()
            .map_err(|error| format!("Internal AI state error: {error}"))?;
        let Some(managed) = state.sessions.get_mut(session_id) else {
            return Ok(None);
        };
        apply_mode_update_to_session(&mut managed.session, &mode_id);
        let session = managed.session.clone();
        touch_session(&mut state, session_id);
        Ok(Some(session))
    }

    fn emit_tool_activity(&self, session_id: &str, tool_call: &ToolCall) {
        if let Some(payload) = map_image_generation_event(session_id, tool_call) {
            self.emit(AI_IMAGE_GENERATION_EVENT, payload);
            return;
        }

        if let Some(payload) = map_legacy_image_generation_status_event(session_id, tool_call) {
            self.emit(AI_IMAGE_GENERATION_EVENT, payload);
            return;
        }

        let action = self.subagent_open_session_action(session_id, tool_call);

        if let Some(payload) = map_status_event(session_id, tool_call, action.clone()) {
            self.emit(AI_STATUS_EVENT, payload);
            return;
        }

        let diffs = self
            .tool_diffs
            .normalized_diffs_for_tool_call(session_id, tool_call);
        if tool_call.status != ToolCallStatus::Failed {
            self.mark_agent_write_paths(session_id, &diffs);
        }
        let summary = if tool_call.status == ToolCallStatus::Failed {
            summarize_tool_content(tool_call)
                .or_else(|| self.terminal_summary(session_id, &tool_call.tool_call_id.0))
        } else {
            self.terminal_summary(session_id, &tool_call.tool_call_id.0)
        };
        self.emit(
            AI_TOOL_ACTIVITY_EVENT,
            map_tool_call(session_id, tool_call, action, summary, diffs),
        );
    }

    fn subagent_open_session_action(
        &self,
        session_id: &str,
        tool_call: &ToolCall,
    ) -> Option<AiToolActivityActionPayload> {
        if !self.allows_proprietary_actions() {
            return None;
        }
        for content in &tool_call.content {
            if let ToolCallContent::Session(reference) = content {
                if let Some(id) = self.find_app_session_id(&reference.session_id.0) {
                    if id != session_id {
                        return Some(AiToolActivityActionPayload {
                            kind: "open_session".into(),
                            session_id: id,
                            label: None,
                        });
                    }
                }
            }
        }
        let meta = tool_call.meta.as_ref()?;
        let event_type = meta_string(meta, CODEX_ACP_EVENT_TYPE_KEY)?;
        if event_type != CODEX_ACP_SUBAGENT_BREADCRUMB_EVENT_TYPE {
            return None;
        }

        let runtime_child_session_id = meta_thread_identity(
            meta,
            CODEX_ACP_CHILD_THREAD_ID_KEY,
            CODEX_ACP_CHILD_SESSION_ID_KEY,
        )?;
        let child_session_id = self
            .find_app_session_id(&runtime_child_session_id)
            .or_else(|| {
                self.create_subagent_session_from_meta(&runtime_child_session_id, Some(meta))
                    .map(|session| session.session_id)
            })
            .unwrap_or(runtime_child_session_id);
        if child_session_id == session_id {
            return None;
        }

        Some(AiToolActivityActionPayload {
            kind: "open_session".to_string(),
            session_id: child_session_id,
            label: None,
        })
    }

    fn record_terminal_meta(&self, session_id: &str, tool_call_id: &str, meta: Option<&Meta>) {
        let Some(meta) = meta else {
            return;
        };
        let key = call_state_key(session_id, tool_call_id);

        if let Some(delta) = terminal_output_from_meta(meta) {
            if let Ok(mut guard) = self.terminal_output.lock() {
                let buffer = guard.entry(key.clone()).or_default();
                buffer.push_str(&delta);
                trim_terminal_buffer(buffer);
            }
        }

        if let Some(exit) = terminal_exit_from_meta(meta) {
            if let Ok(mut guard) = self.terminal_exit.lock() {
                guard.insert(key, exit);
            }
        }
    }

    fn terminal_summary(&self, session_id: &str, tool_call_id: &str) -> Option<String> {
        let key = call_state_key(session_id, tool_call_id);
        let output = self
            .terminal_output
            .lock()
            .ok()
            .and_then(|guard| guard.get(&key).cloned());
        let exit = self
            .terminal_exit
            .lock()
            .ok()
            .and_then(|guard| guard.get(&key).cloned());

        match (output, exit) {
            (Some(output), Some(exit)) => Some(format_terminal_summary(&output, Some(&exit))),
            (Some(output), None) => Some(format_terminal_summary(&output, None)),
            (None, Some(exit)) => Some(format_terminal_exit_only(&exit)),
            (None, None) => None,
        }
    }

    fn mark_agent_write_paths(&self, session_id: &str, diffs: &[AiFileDiffPayload]) {
        for diff in diffs {
            self.agent_writes.mark_path(
                self.tool_diffs
                    .absolute_path_for_display_path(session_id, &diff.path),
            );
            if let Some(previous_path) = diff.previous_path.as_deref() {
                self.agent_writes.mark_path(
                    self.tool_diffs
                        .absolute_path_for_display_path(session_id, previous_path),
                );
            }
        }
    }

    fn next_message_id(&self, session_id: &str, kind: &str) -> String {
        format!(
            "{session_id}:{kind}:{}",
            SESSION_COUNTER.fetch_add(1, Ordering::Relaxed)
        )
    }

    fn message_stream_key(session_id: &str, role: MessageRole) -> MessageStreamKey {
        MessageStreamKey {
            session_id: session_id.to_string(),
            role,
        }
    }

    fn begin_text_message(&self, session_id: &str, role: MessageRole) -> String {
        let message_id = self.next_message_id(session_id, role.id_kind());
        if let Ok(mut ids) = self.message_ids.lock() {
            ids.insert(
                Self::message_stream_key(session_id, role),
                message_id.clone(),
            );
        }
        self.emit(
            AI_MESSAGE_STARTED_EVENT,
            AiMessageStartedPayload {
                session_id: session_id.to_string(),
                message_id: message_id.clone(),
                role: role.as_str().to_string(),
            },
        );
        message_id
    }

    fn current_text_message_id(&self, session_id: &str, role: MessageRole) -> Option<String> {
        self.message_ids.lock().ok().and_then(|ids| {
            ids.get(&Self::message_stream_key(session_id, role))
                .cloned()
        })
    }

    fn end_text_message(&self, session_id: &str, role: MessageRole, turn_complete: bool) {
        let message_id = self
            .message_ids
            .lock()
            .ok()
            .and_then(|mut ids| ids.remove(&Self::message_stream_key(session_id, role)));
        if let Some(message_id) = message_id {
            self.emit_text_message_completed(session_id, &message_id, role, turn_complete);
        }
    }

    fn emit_text_message_completed(
        &self,
        session_id: &str,
        message_id: &str,
        role: MessageRole,
        turn_complete: bool,
    ) {
        self.emit(
            AI_MESSAGE_COMPLETED_EVENT,
            AiMessageCompletedPayload {
                session_id: session_id.to_string(),
                message_id: message_id.to_string(),
                role: role.as_str().to_string(),
                turn_complete,
            },
        );
    }

    fn begin_message(&self, session_id: &str) -> String {
        self.begin_text_message(session_id, MessageRole::Assistant)
    }

    fn current_message_id(&self, session_id: &str) -> Option<String> {
        self.current_text_message_id(session_id, MessageRole::Assistant)
    }

    fn end_message(&self, session_id: &str) {
        self.end_text_message(session_id, MessageRole::Assistant, true);
    }

    fn complete_assistant_turn(&self, session_id: &str, fallback_message_id: &str) {
        if self.current_message_id(session_id).is_some() {
            self.end_message(session_id);
        } else {
            self.emit_text_message_completed(
                session_id,
                fallback_message_id,
                MessageRole::Assistant,
                true,
            );
        }
    }

    fn mark_pi_prompt_complete(&self, session_id: &str) {
        let is_pi = self
            .session_state
            .lock()
            .ok()
            .and_then(|state| {
                state
                    .sessions
                    .get(session_id)
                    .map(|managed| managed.session.runtime_id == PI_RUNTIME_ID)
            })
            .unwrap_or(false);
        if is_pi {
            self.mark_session_idle(session_id);
        }
    }

    fn end_message_segment(&self, session_id: &str) {
        self.end_text_message(session_id, MessageRole::Assistant, false);
    }

    fn begin_user_message(&self, session_id: &str) -> String {
        self.begin_text_message(session_id, MessageRole::User)
    }

    fn current_user_message_id(&self, session_id: &str) -> Option<String> {
        self.current_text_message_id(session_id, MessageRole::User)
    }

    fn end_user_message(&self, session_id: &str) {
        self.end_text_message(session_id, MessageRole::User, false);
    }

    fn end_text_streams_before_activity(&self, session_id: &str) {
        self.end_thinking(session_id);
        self.end_user_message(session_id);
        self.end_message_segment(session_id);
    }

    fn remember_suppressed_status_tool_call(&self, session_id: &str, tool_call_id: &str) {
        if let Ok(mut ids) = self.suppressed_status_tool_calls.lock() {
            ids.insert(call_state_key(session_id, tool_call_id));
        }
    }

    fn forget_suppressed_status_tool_call(&self, session_id: &str, tool_call_id: &str) {
        if let Ok(mut ids) = self.suppressed_status_tool_calls.lock() {
            ids.remove(&call_state_key(session_id, tool_call_id));
        }
    }

    fn has_suppressed_status_tool_call(&self, session_id: &str, tool_call_id: &str) -> bool {
        self.suppressed_status_tool_calls
            .lock()
            .ok()
            .map(|ids| ids.contains(&call_state_key(session_id, tool_call_id)))
            .unwrap_or(false)
    }

    fn should_suppress_tool_call_update(&self, session_id: &str, update: &ToolCallUpdate) -> bool {
        let tool_call_id = &update.tool_call_id.0;
        if self.has_suppressed_status_tool_call(session_id, tool_call_id) {
            if tool_call_update_is_terminal(update) {
                self.forget_suppressed_status_tool_call(session_id, tool_call_id);
            }
            return true;
        }

        if should_suppress_status_tool_call_update(update) {
            if !tool_call_update_is_terminal(update) {
                self.remember_suppressed_status_tool_call(session_id, tool_call_id);
            }
            return true;
        }

        false
    }

    #[cfg(test)]
    fn has_active_text_message(&self, session_id: &str, role: MessageRole) -> bool {
        self.current_text_message_id(session_id, role).is_some()
    }

    fn begin_thinking(&self, session_id: &str) -> String {
        let thinking_id = self.next_message_id(session_id, "thinking");
        if let Ok(mut ids) = self.thinking_ids.lock() {
            ids.insert(session_id.to_string(), thinking_id.clone());
        }
        emit_event(
            &self.event_tx,
            AI_THINKING_STARTED_EVENT,
            json!({ "session_id": session_id, "message_id": thinking_id }),
        );
        thinking_id
    }

    fn current_thinking_id(&self, session_id: &str) -> Option<String> {
        self.thinking_ids
            .lock()
            .ok()
            .and_then(|ids| ids.get(session_id).cloned())
    }

    fn end_thinking(&self, session_id: &str) {
        let thinking_id = self
            .thinking_ids
            .lock()
            .ok()
            .and_then(|mut ids| ids.remove(session_id));
        if let Some(thinking_id) = thinking_id {
            emit_event(
                &self.event_tx,
                AI_THINKING_COMPLETED_EVENT,
                json!({ "session_id": session_id, "message_id": thinking_id }),
            );
        }
    }

    fn mark_session_idle(&self, session_id: &str) {
        self.end_thinking(session_id);
        self.end_user_message(session_id);
        self.end_message(session_id);

        let session = self.session_state.lock().ok().and_then(|mut state| {
            let managed = state.sessions.get_mut(session_id)?;
            managed.active_turn_id = None;
            managed.session.status = AiSessionStatus::Idle;
            Some(managed.session.clone())
        });
        if let Some(session) = session {
            self.emit(AI_SESSION_UPDATED_EVENT, session);
        }
    }

    fn mark_subagent_closed_by_parent(&self, session_id: &str) {
        self.end_thinking(session_id);
        self.end_user_message(session_id);
        self.end_message(session_id);

        let session = self.session_state.lock().ok().and_then(|mut state| {
            let managed = state.sessions.get_mut(session_id)?;
            managed.session.parent_session_id.as_ref()?;
            managed.active_turn_id = None;
            managed.session.status = AiSessionStatus::Idle;
            managed.session.closed_at = Some(epoch_millis_string());
            Some(managed.session.clone())
        });
        if let Some(session) = session {
            self.emit(AI_SESSION_UPDATED_EVENT, session);
        }
    }

    fn begin_session_turn(&self, session_id: &str, turn_id: Option<String>) {
        let session = self.session_state.lock().ok().and_then(|mut state| {
            let managed = state.sessions.get_mut(session_id)?;
            managed.active_turn_id = turn_id;
            managed.session.closed_at = None;
            if managed.session.status == AiSessionStatus::Streaming {
                return None;
            }
            managed.session.status = AiSessionStatus::Streaming;
            let session = managed.session.clone();
            touch_session(&mut state, session_id);
            Some(session)
        });
        if let Some(session) = session {
            self.emit(AI_SESSION_UPDATED_EVENT, session);
        }
    }

    fn end_session_turn(&self, session_id: &str, turn_id: Option<&str>) {
        let should_mark_idle = match self.session_state.lock().ok() {
            Some(mut state) => {
                let Some(managed) = state.sessions.get_mut(session_id) else {
                    return;
                };
                if let Some(active_turn_id) = managed.active_turn_id.as_deref() {
                    if turn_id.is_some_and(|turn_id| turn_id != active_turn_id) {
                        return;
                    }
                }
                managed.active_turn_id = None;
                true
            }
            None => false,
        };
        if should_mark_idle {
            self.mark_session_idle(session_id);
        }
    }

    fn is_child_session(&self, session_id: &str) -> bool {
        self.session_state
            .lock()
            .ok()
            .and_then(|state| {
                state
                    .sessions
                    .get(session_id)
                    .map(|managed| managed.session.parent_session_id.is_some())
            })
            .unwrap_or(false)
    }

    fn is_root_session(&self, session_id: &str) -> bool {
        self.session_state
            .lock()
            .ok()
            .and_then(|state| {
                state
                    .sessions
                    .get(session_id)
                    .map(|managed| managed.session.parent_session_id.is_none())
            })
            .unwrap_or(false)
    }

    fn resolve_app_session_id(&self, runtime_session_id: &str, meta: Option<&Meta>) -> String {
        if let Some(session_id) = self.find_app_session_id(runtime_session_id) {
            return session_id;
        }

        self.create_subagent_session_from_meta(runtime_session_id, meta)
            .map(|session| session.session_id)
            .unwrap_or_else(|| runtime_session_id.to_string())
    }

    fn find_app_session_id(&self, runtime_session_id: &str) -> Option<String> {
        self.session_state
            .lock()
            .ok()?
            .sessions
            .values()
            .find(|managed| {
                managed.session.session_id == runtime_session_id
                    || managed.session.runtime_session_id.as_deref() == Some(runtime_session_id)
            })
            .map(|managed| managed.session.session_id.clone())
    }

    fn create_subagent_session_from_meta(
        &self,
        runtime_session_id: &str,
        meta: Option<&Meta>,
    ) -> Option<AiSession> {
        if !self.allows_proprietary_actions() {
            return None;
        }
        let meta = meta?;
        let event_type = meta_string(meta, CODEX_ACP_EVENT_TYPE_KEY)?;
        if event_type != CODEX_ACP_SUBAGENT_CREATED_EVENT_TYPE {
            return None;
        }

        let runtime_child_session_id = meta_thread_identity(
            meta,
            CODEX_ACP_CHILD_THREAD_ID_KEY,
            CODEX_ACP_CHILD_SESSION_ID_KEY,
        )
        .unwrap_or_else(|| runtime_session_id.to_string());
        let runtime_parent_session_id = meta_thread_identity(
            meta,
            CODEX_ACP_PARENT_THREAD_ID_KEY,
            CODEX_ACP_PARENT_SESSION_ID_KEY,
        )?;
        let cwd = meta_string(meta, CODEX_ACP_CWD_KEY).map(PathBuf::from);
        let model_id = meta_string(meta, CODEX_ACP_MODEL_KEY);
        let reasoning_effort = meta_string(meta, CODEX_ACP_REASONING_EFFORT_KEY);
        let title =
            meta_string(meta, CODEX_ACP_AGENT_NICKNAME_KEY).or_else(|| meta_string(meta, "title"));

        self.register_child(
            runtime_parent_session_id,
            runtime_child_session_id,
            title,
            cwd,
            model_id,
            reasoning_effort,
        )
    }

    fn register_child(
        &self,
        runtime_parent_session_id: String,
        runtime_child_session_id: String,
        title: Option<String>,
        cwd: Option<PathBuf>,
        model_id: Option<String>,
        reasoning_effort: Option<String>,
    ) -> Option<AiSession> {
        if runtime_parent_session_id == runtime_child_session_id {
            return None;
        }
        let mut state = self.session_state.lock().ok()?;
        let parent = state
            .sessions
            .values()
            .find(|managed| {
                managed.session.session_id == runtime_parent_session_id
                    || managed.session.runtime_session_id.as_deref()
                        == Some(runtime_parent_session_id.as_str())
            })?
            .clone();

        if let Some(existing) = state.sessions.values_mut().find(|managed| {
            managed.session.session_id == runtime_child_session_id
                || managed.session.runtime_session_id.as_deref()
                    == Some(runtime_child_session_id.as_str())
        }) {
            if existing.session.parent_session_id.as_deref() != Some(&parent.session.session_id) {
                return None;
            }
            existing.runtime_handle = parent.runtime_handle;
            return Some(existing.session.clone());
        }

        let mut session = parent.session.clone();
        session.session_id = runtime_child_session_id.clone();
        session.parent_session_id = Some(parent.session.session_id.clone());
        session.runtime_session_id = Some(runtime_child_session_id.clone());
        session.subagent_state = None;
        session.subagent_stop_reason = None;
        session.subagent_background_count = None;
        session.can_cancel_subagent = false;
        session.closed_at = None;
        session.title = title;
        session.status = AiSessionStatus::Idle;

        if let Some(model_id) = model_id.as_deref() {
            let base_model_id = strip_effort_suffix(model_id).to_string();
            session.model_id = base_model_id.clone();
            if let Some(option) = session
                .config_options
                .iter_mut()
                .find(|option| option.id == "model")
            {
                option.value = base_model_id;
            }
        }

        if let Some(reasoning_effort) = reasoning_effort {
            if let Some(option) = session
                .config_options
                .iter_mut()
                .find(|option| option.id == "reasoning_effort")
            {
                option.value = reasoning_effort;
            }
        }

        let register_cwd = cwd
            .or_else(|| self.tool_diffs.session_cwd(&parent.session.session_id))
            .or_else(|| parent.vault_root.clone());
        state.sessions.insert(
            session.session_id.clone(),
            ManagedAiSession {
                session: session.clone(),
                vault_root: parent.vault_root,
                additional_roots: parent.additional_roots,
                runtime_handle: parent.runtime_handle,
                active_turn_id: None,
            },
        );
        touch_session(&mut state, &session.session_id);
        drop(state);

        if let Some(cwd) = register_cwd {
            self.tool_diffs
                .register_session_cwd(&session.session_id, cwd);
        }
        self.emit(AI_SESSION_CREATED_EVENT, &session);
        Some(session)
    }

    fn handle_turn_lifecycle_update(&self, session_id: &str, meta: Option<&Meta>) -> bool {
        if !self.allows_proprietary_actions() {
            return false;
        }
        let Some(meta) = meta else {
            return false;
        };
        if meta_string(meta, CODEX_ACP_EVENT_TYPE_KEY).as_deref()
            != Some(CODEX_ACP_TURN_LIFECYCLE_EVENT_TYPE)
        {
            return false;
        }

        let Some(turn_event_type) = meta_string(meta, CODEX_ACP_TURN_EVENT_TYPE_KEY) else {
            return true;
        };

        // Root sessions already close through the blocking ACP PromptRequest path.
        // Applying lifecycle only to children prevents duplicate main-thread turn closure.
        if !self.is_child_session(session_id) {
            return true;
        }

        let turn_id = meta_string(meta, CODEX_ACP_TURN_ID_KEY);
        match turn_event_type.as_str() {
            CODEX_ACP_TURN_STARTED_EVENT_TYPE => self.begin_session_turn(session_id, turn_id),
            CODEX_ACP_TURN_COMPLETE_EVENT_TYPE
            | CODEX_ACP_TURN_ABORTED_EVENT_TYPE
            | CODEX_ACP_SHUTDOWN_COMPLETE_EVENT_TYPE => {
                self.end_session_turn(session_id, turn_id.as_deref());
            }
            _ => {}
        }
        true
    }

    fn handle_subagent_lifecycle_breadcrumb(&self, parent_session_id: &str, meta: Option<&Meta>) {
        if !self.allows_proprietary_actions() {
            return;
        }
        let Some(meta) = meta else {
            return;
        };
        if meta_string(meta, CODEX_ACP_EVENT_TYPE_KEY).as_deref()
            != Some(CODEX_ACP_SUBAGENT_BREADCRUMB_EVENT_TYPE)
        {
            return;
        }

        let child_session_ids =
            self.child_session_ids_for_terminal_subagent_breadcrumb(parent_session_id, meta);
        for child_session_id in child_session_ids {
            if child_session_id != parent_session_id {
                self.mark_subagent_closed_by_parent(&child_session_id);
            }
        }
    }

    fn child_session_ids_for_terminal_subagent_breadcrumb(
        &self,
        parent_session_id: &str,
        meta: &Meta,
    ) -> Vec<String> {
        let Some(subagent_event_type) = meta_string(meta, CODEX_ACP_SUBAGENT_EVENT_TYPE_KEY) else {
            return vec![];
        };

        if subagent_event_type == CODEX_ACP_SUBAGENT_CLOSE_END_EVENT_TYPE {
            return self
                .child_session_id_from_breadcrumb_meta(parent_session_id, meta)
                .into_iter()
                .collect();
        }

        if matches!(
            subagent_event_type.as_str(),
            CODEX_ACP_SUBAGENT_INTERACTION_END_EVENT_TYPE
                | CODEX_ACP_SUBAGENT_RESUME_END_EVENT_TYPE
        ) {
            if codex_acp_agent_status_is_terminal(meta).unwrap_or(false) {
                return self
                    .child_session_id_from_breadcrumb_meta(parent_session_id, meta)
                    .into_iter()
                    .collect();
            }
            return vec![];
        }

        if subagent_event_type != CODEX_ACP_SUBAGENT_WAITING_END_EVENT_TYPE {
            return vec![];
        }

        if let Some(runtime_child_session_id) = meta_thread_identity(
            meta,
            CODEX_ACP_CHILD_THREAD_ID_KEY,
            CODEX_ACP_CHILD_SESSION_ID_KEY,
        ) {
            if codex_acp_agent_status_is_terminal(meta).unwrap_or(false) {
                return self
                    .child_session_id_for_parent(parent_session_id, &runtime_child_session_id)
                    .into_iter()
                    .collect();
            }
            return vec![];
        }

        self.terminal_child_session_ids_from_agent_statuses(parent_session_id, meta)
    }

    fn child_session_id_from_breadcrumb_meta(
        &self,
        parent_session_id: &str,
        meta: &Meta,
    ) -> Option<String> {
        meta_thread_identity(
            meta,
            CODEX_ACP_CHILD_THREAD_ID_KEY,
            CODEX_ACP_CHILD_SESSION_ID_KEY,
        )
        .and_then(|runtime_child_session_id| {
            self.child_session_id_for_parent(parent_session_id, &runtime_child_session_id)
        })
    }

    fn child_session_id_for_parent(
        &self,
        parent_session_id: &str,
        runtime_child_session_id: &str,
    ) -> Option<String> {
        let state = self.session_state.lock().ok()?;
        state.sessions.values().find_map(|managed| {
            let matches_child = managed.session.session_id == runtime_child_session_id
                || managed.session.runtime_session_id.as_deref() == Some(runtime_child_session_id);
            (matches_child
                && managed.session.parent_session_id.as_deref() == Some(parent_session_id))
            .then(|| managed.session.session_id.clone())
        })
    }

    fn terminal_child_session_ids_from_agent_statuses(
        &self,
        parent_session_id: &str,
        meta: &Meta,
    ) -> Vec<String> {
        meta.get(CODEX_ACP_AGENT_STATUSES_KEY)
            .and_then(Value::as_array)
            .map(|statuses| {
                statuses
                    .iter()
                    .filter(|status| {
                        status
                            .get(CODEX_ACP_AGENT_STATUS_KEY)
                            .and_then(codex_acp_agent_status_value_is_terminal)
                            .unwrap_or(false)
                    })
                    .filter_map(|status| {
                        status
                            .get(CODEX_ACP_CHILD_THREAD_ID_KEY)
                            .or_else(|| status.get(CODEX_ACP_CHILD_SESSION_ID_KEY))
                            .and_then(Value::as_str)
                            .and_then(|runtime_child_session_id| {
                                self.child_session_id_for_parent(
                                    parent_session_id,
                                    runtime_child_session_id,
                                )
                            })
                    })
                    .collect()
            })
            .unwrap_or_default()
    }

    async fn request_permission(
        &self,
        args: RequestPermissionRequest,
    ) -> agent_client_protocol::Result<RequestPermissionResponse> {
        if self
            .suppress_replayed_session_events
            .load(Ordering::Relaxed)
        {
            return Ok(RequestPermissionResponse::new(
                RequestPermissionOutcome::Cancelled,
            ));
        }
        let runtime_session_id = args.session_id.0.to_string();
        let session_id =
            self.resolve_app_session_id(&runtime_session_id, args.tool_call.meta.as_ref());
        let request_id = format!(
            "permission-{}",
            SESSION_COUNTER.fetch_add(1, Ordering::Relaxed)
        );
        let title = args
            .tool_call
            .fields
            .title
            .clone()
            .unwrap_or_else(|| "Permission required".to_string());
        let tool_call_id = args.tool_call.tool_call_id.0.to_string();
        let rx = {
            let (tx, rx) = oneshot::channel();
            let mut tools = self.permission_request_tools.lock().map_err(|error| {
                agent_client_protocol::Error::internal_error().data(error.to_string())
            })?;
            if tools
                .abandoned_tools
                .contains(&(session_id.clone(), tool_call_id.clone()))
            {
                return Ok(RequestPermissionResponse::new(
                    RequestPermissionOutcome::Cancelled,
                ));
            }
            tools.by_request.insert(
                request_id.clone(),
                (session_id.clone(), tool_call_id.clone()),
            );
            if let Ok(mut waiters) = self.permission_waiters.lock() {
                waiters.insert(request_id.clone(), tx);
            }
            let target = args
                .tool_call
                .fields
                .locations
                .as_ref()
                .and_then(|locations| locations.first())
                .map(|location| location.path.display().to_string());
            let pending_tool_call =
                ToolCall::try_from(args.tool_call.clone()).unwrap_or_else(|_| {
                    ToolCall::new(args.tool_call.tool_call_id.clone(), title.clone())
                });
            self.record_terminal_meta(
                &session_id,
                &pending_tool_call.tool_call_id.0,
                args.tool_call.meta.as_ref(),
            );
            let registered = self
                .tool_diffs
                .upsert_tool_call(&session_id, pending_tool_call);
            let diffs = self
                .tool_diffs
                .normalized_diffs_for_tool_call(&session_id, &registered);
            self.end_text_streams_before_activity(&session_id);
            self.emit(
                AI_TOOL_ACTIVITY_EVENT,
                map_tool_call(
                    &session_id,
                    &registered,
                    self.subagent_open_session_action(&session_id, &registered),
                    self.terminal_summary(&session_id, &registered.tool_call_id.0),
                    diffs.clone(),
                ),
            );
            let options = args
                .options
                .into_iter()
                .map(map_permission_option)
                .collect();
            self.emit(
                AI_PERMISSION_REQUEST_EVENT,
                AiPermissionRequestPayload {
                    session_id,
                    request_id: request_id.clone(),
                    tool_call_id,
                    title,
                    target,
                    options,
                    diffs,
                },
            );
            rx
        };
        let outcome = rx.await.unwrap_or(RequestPermissionOutcome::Cancelled);
        if let Ok(mut tools) = self.permission_request_tools.lock() {
            tools.by_request.remove(&request_id);
        }
        Ok(RequestPermissionResponse::new(outcome))
    }

    async fn create_elicitation(
        &self,
        request: CreateElicitationRequest,
    ) -> agent_client_protocol::Result<CreateElicitationResponse> {
        if self
            .suppress_replayed_session_events
            .load(Ordering::Relaxed)
        {
            return Ok(CreateElicitationResponse::new(ElicitationAction::Cancel));
        }
        match request.mode {
            ElicitationMode::Form(form) => {
                let ElicitationScope::Session(scope) = form.scope else {
                    return Ok(CreateElicitationResponse::new(ElicitationAction::Cancel));
                };
                let runtime_session_id = scope.session_id.0.to_string();
                let session_id =
                    self.resolve_app_session_id(&runtime_session_id, request.meta.as_ref());
                let request_id = format!(
                    "user-input-{}",
                    SESSION_COUNTER.fetch_add(1, Ordering::Relaxed)
                );
                let (questions, fields) = map_elicitation_form_questions(&form.requested_schema);
                let (response_tx, response_rx) = oneshot::channel();
                self.user_input_waiters
                    .lock()
                    .map_err(|error| {
                        agent_client_protocol::Error::internal_error()
                            .data(format!("Internal AI user input state error: {error}"))
                    })?
                    .insert(
                        request_id.clone(),
                        ElicitationWaiter {
                            session_id: session_id.clone(),
                            fields,
                            response_tx,
                        },
                    );
                self.emit(
                    AI_USER_INPUT_REQUEST_EVENT,
                    AiUserInputRequestPayload {
                        session_id: session_id.clone(),
                        request_id,
                        title: request.message,
                        questions,
                    },
                );
                Ok(response_rx
                    .await
                    .unwrap_or_else(|_| CreateElicitationResponse::new(ElicitationAction::Cancel)))
            }
            ElicitationMode::Url(url_mode) => {
                let Some(url) = safe_http_url(&url_mode.url) else {
                    return Ok(CreateElicitationResponse::new(ElicitationAction::Cancel));
                };
                let ElicitationScope::Session(scope) = url_mode.scope else {
                    return Ok(CreateElicitationResponse::new(ElicitationAction::Cancel));
                };
                let runtime_session_id = scope.session_id.0.to_string();
                let session_id =
                    self.resolve_app_session_id(&runtime_session_id, request.meta.as_ref());
                let request_id = format!(
                    "url-elicitation-{}",
                    SESSION_COUNTER.fetch_add(1, Ordering::Relaxed)
                );
                let elicitation_id = url_mode.elicitation_id.0.to_string();
                let tool_call_id = scope.tool_call_id.map(|id| id.0.to_string());
                let title = request.message;
                let (response_tx, response_rx) = oneshot::channel();
                self.url_elicitation_waiters
                    .lock()
                    .map_err(|error| {
                        agent_client_protocol::Error::internal_error()
                            .data(format!("Internal AI URL elicitation state error: {error}"))
                    })?
                    .insert(
                        request_id.clone(),
                        UrlElicitationWaiter {
                            session_id: session_id.clone(),
                            elicitation_id: elicitation_id.clone(),
                            title: title.clone(),
                            url: url.clone(),
                            scope: "session".to_string(),
                            runtime_session_id: Some(runtime_session_id.clone()),
                            tool_call_id: tool_call_id.clone(),
                            response_tx,
                        },
                    );
                self.emit(
                    AI_URL_ELICITATION_REQUEST_EVENT,
                    AiUrlElicitationRequestPayload {
                        session_id: session_id.clone(),
                        request_id,
                        elicitation_id,
                        title,
                        url,
                        status: "pending".to_string(),
                        scope: "session".to_string(),
                        runtime_session_id: Some(runtime_session_id),
                        tool_call_id,
                    },
                );
                Ok(response_rx
                    .await
                    .unwrap_or_else(|_| CreateElicitationResponse::new(ElicitationAction::Cancel)))
            }
            _ => Ok(CreateElicitationResponse::new(ElicitationAction::Cancel)),
        }
    }

    async fn complete_elicitation(
        &self,
        notification: CompleteElicitationNotification,
    ) -> agent_client_protocol::Result<()> {
        let elicitation_id = notification.elicitation_id.0.to_string();
        let completed = self
            .url_elicitation_waiters
            .lock()
            .map(|mut waiters| {
                let request_id = waiters.iter().find_map(|(request_id, waiter)| {
                    (waiter.elicitation_id == elicitation_id).then(|| request_id.clone())
                })?;
                waiters
                    .remove(&request_id)
                    .map(|waiter| (request_id, waiter))
            })
            .map_err(|error| {
                agent_client_protocol::Error::internal_error()
                    .data(format!("Internal AI URL elicitation state error: {error}"))
            })?;

        if let Some((request_id, waiter)) = completed {
            remember_completed_url_elicitation(
                &self.completed_url_elicitations,
                request_id.clone(),
            );
            let _ =
                waiter
                    .response_tx
                    .send(CreateElicitationResponse::new(ElicitationAction::Accept(
                        ElicitationAcceptAction::new(),
                    )));
            self.emit(
                AI_URL_ELICITATION_REQUEST_EVENT,
                AiUrlElicitationRequestPayload {
                    session_id: waiter.session_id,
                    request_id,
                    elicitation_id,
                    title: waiter.title,
                    url: waiter.url,
                    status: "completed".to_string(),
                    scope: waiter.scope,
                    runtime_session_id: waiter.runtime_session_id,
                    tool_call_id: waiter.tool_call_id,
                },
            );
        }
        Ok(())
    }

    fn directed_message(
        &self,
        session_id: &str,
        message: agent_client_protocol::v1::schema::SessionMessage,
    ) {
        let sender = message.sender_session_id.as_opt_ref().flatten();
        let recipient = message.recipient_session_id.as_opt_ref().flatten();
        if sender.is_none() && recipient.is_none() && message.content.as_opt_ref().is_none() {
            // A link to the other transcript may arrive after the message.
            return;
        }
        let text = message
            .content
            .as_opt_ref()
            .flatten()
            .into_iter()
            .flatten()
            .filter_map(|block| match block {
                ContentBlock::Text(value) => Some(value.text.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("\n");
        let key = (session_id.to_owned(), message.message_id.0.to_string());
        if !self
            .directed_messages
            .lock()
            .is_ok_and(|mut seen| seen.insert(key))
        {
            return;
        }
        let outgoing = sender.is_some_and(|id| id.0.as_ref() == session_id)
            || (sender.is_none() && recipient.is_some_and(|id| id.0.as_ref() != session_id));
        let other = if outgoing { recipient } else { sender };
        let peer = other
            .and_then(|id| {
                self.session_state
                    .lock()
                    .ok()?
                    .sessions
                    .get(id.0.as_ref())?
                    .session
                    .title
                    .clone()
            })
            .unwrap_or_else(|| "agent".into());
        let role = if outgoing {
            MessageRole::Assistant
        } else {
            MessageRole::User
        };
        self.end_text_streams_before_activity(session_id);
        let message_id = self.begin_text_message(session_id, role);
        self.emit(
            AI_MESSAGE_DELTA_EVENT,
            AiMessageDeltaPayload {
                session_id: session_id.into(),
                message_id,
                delta: format!("{} {peer}\n{text}", if outgoing { "→" } else { "←" })
                    .trim_end()
                    .to_string(),
                role: role.as_str().into(),
            },
        );
        self.end_text_message(session_id, role, false);
    }

    async fn session_notification(
        &self,
        args: SessionNotification,
    ) -> agent_client_protocol::Result<()> {
        if self
            .suppress_replayed_session_events
            .load(Ordering::Relaxed)
        {
            return Ok(());
        }
        let runtime_session_id = args.session_id.0.to_string();
        let meta = merged_session_notification_meta(&args);
        let session_id = self.resolve_app_session_id(&runtime_session_id, meta.as_ref());
        if self.handle_turn_lifecycle_update(&session_id, meta.as_ref()) {
            return Ok(());
        }
        match args.update {
            SessionUpdate::SubagentUpdate(update) => {
                self.child_update(&session_id, codex_v2::decode(json!(update))?);
            }
            SessionUpdate::SessionMessage(message) => self.directed_message(&session_id, message),
            SessionUpdate::UserMessageChunk(ContentChunk {
                content: ContentBlock::Text(text),
                ..
            }) => {
                // The composer owns user messages in root sessions. Some runtimes echo the
                // expanded prompt here, which can contain internal attachment context and local
                // paths. User chunks remain meaningful for subagents, whose prompts are not
                // created by the local composer.
                if self.is_root_session(&session_id) {
                    return Ok(());
                }
                if self.should_suppress_internal_text_chunk_for_session(&session_id, &text.text) {
                    return Ok(());
                }
                // User chunks come from the runtime, not the local composer, so they need
                // their own stream state.
                let message_id = self
                    .current_user_message_id(&session_id)
                    .unwrap_or_else(|| self.begin_user_message(&session_id));
                self.emit(
                    AI_MESSAGE_DELTA_EVENT,
                    AiMessageDeltaPayload {
                        session_id,
                        message_id,
                        delta: text.text,
                        role: MessageRole::User.as_str().to_string(),
                    },
                );
            }
            SessionUpdate::AgentMessageChunk(ContentChunk {
                content: ContentBlock::Text(text),
                ..
            }) => {
                if self.should_suppress_internal_text_chunk_for_session(&session_id, &text.text) {
                    return Ok(());
                }
                self.end_thinking(&session_id);
                self.end_user_message(&session_id);
                let message_id = self
                    .current_message_id(&session_id)
                    .unwrap_or_else(|| self.begin_message(&session_id));
                self.emit(
                    AI_MESSAGE_DELTA_EVENT,
                    AiMessageDeltaPayload {
                        session_id,
                        message_id,
                        delta: text.text,
                        role: MessageRole::Assistant.as_str().to_string(),
                    },
                );
            }
            SessionUpdate::AgentThoughtChunk(ContentChunk {
                content: ContentBlock::Text(text),
                ..
            }) => {
                if self.should_suppress_internal_text_chunk_for_session(&session_id, &text.text) {
                    return Ok(());
                }
                self.end_user_message(&session_id);
                let thinking_id = self
                    .current_thinking_id(&session_id)
                    .unwrap_or_else(|| self.begin_thinking(&session_id));
                emit_event(
                    &self.event_tx,
                    AI_THINKING_DELTA_EVENT,
                    json!({ "session_id": session_id, "message_id": thinking_id, "delta": text.text }),
                );
            }
            SessionUpdate::ToolCall(tool_call) => {
                let tool_call = tool_call_with_merged_meta(tool_call, meta.as_ref());
                if should_suppress_status_tool_call(&tool_call) {
                    self.remember_suppressed_status_tool_call(
                        &session_id,
                        &tool_call.tool_call_id.0,
                    );
                    return Ok(());
                }
                self.end_text_streams_before_activity(&session_id);
                self.record_terminal_meta(
                    &session_id,
                    &tool_call.tool_call_id.0,
                    tool_call.meta.as_ref(),
                );
                let tool_call = self.tool_diffs.upsert_tool_call(&session_id, tool_call);
                self.emit_tool_activity(&session_id, &tool_call);
                self.handle_subagent_lifecycle_breadcrumb(&session_id, meta.as_ref());
            }
            SessionUpdate::ToolCallUpdate(update) => {
                let update = tool_call_update_with_merged_meta(update, meta.as_ref());
                self.cancel_abandoned_permission(&session_id, &update);
                if self.should_suppress_tool_call_update(&session_id, &update) {
                    return Ok(());
                }
                self.end_text_streams_before_activity(&session_id);
                self.record_terminal_meta(
                    &session_id,
                    &update.tool_call_id.0,
                    update.meta.as_ref(),
                );
                if let Some(tool_call) = self.tool_diffs.apply_tool_update(&session_id, update) {
                    self.emit_tool_activity(&session_id, &tool_call);
                }
                self.handle_subagent_lifecycle_breadcrumb(&session_id, meta.as_ref());
            }
            SessionUpdate::Plan(plan) => {
                self.end_text_streams_before_activity(&session_id);
                self.emit(
                    AI_PLAN_UPDATED_EVENT,
                    map_plan_update(&session_id, plan, meta.as_ref()),
                );
            }
            SessionUpdate::UsageUpdate(update) => {
                self.emit(
                    AI_TOKEN_USAGE_EVENT,
                    AiTokenUsagePayload {
                        session_id,
                        used: update.used,
                        size: update.size,
                        cost: update.cost.map(|cost| AiTokenUsageCostPayload {
                            amount: cost.amount,
                            currency: cost.currency,
                        }),
                    },
                );
            }
            SessionUpdate::ConfigOptionUpdate(update) => {
                let result = self.apply_config_options_update(&session_id, update.config_options);
                self.emit_session_update_from_result(result);
            }
            SessionUpdate::CurrentModeUpdate(update) => {
                let result = self
                    .apply_current_mode_update(&session_id, update.current_mode_id.0.to_string());
                self.emit_session_update_from_result(result);
            }
            SessionUpdate::AvailableCommandsUpdate(update) => {
                self.emit(
                    AI_AVAILABLE_COMMANDS_UPDATED_EVENT,
                    map_available_commands_update(&session_id, update),
                );
            }
            SessionUpdate::SessionInfoUpdate(update) => {
                self.apply_session_info_update(&session_id, update);
            }
            _ => {}
        }
        Ok(())
    }

    fn apply_session_info_update(&self, session_id: &str, update: SessionInfoUpdate) {
        let Some(next_title) = update.title.as_opt_ref().map(|title| title.cloned()) else {
            return;
        };
        let session = self.session_state.lock().ok().and_then(|mut state| {
            let managed = state.sessions.get_mut(session_id)?;
            if managed.session.title == next_title {
                return None;
            }
            managed.session.title = next_title;
            Some(managed.session.clone())
        });
        if let Some(session) = session {
            self.emit(AI_SESSION_UPDATED_EVENT, session);
        }
    }

    fn should_suppress_internal_text_chunk_for_session(
        &self,
        session_id: &str,
        text: &str,
    ) -> bool {
        self.session_state
            .lock()
            .ok()
            .and_then(|state| {
                state
                    .sessions
                    .get(session_id)
                    .map(|metadata| metadata.session.runtime_id.clone())
            })
            .is_some_and(|runtime_id| should_suppress_internal_text_chunk(&runtime_id, text))
    }
}

fn prompt_capabilities_from_initialize_response(
    initialize_response: &InitializeResponse,
) -> AcpPromptCapabilities {
    AcpPromptCapabilities {
        image: initialize_response
            .agent_capabilities
            .prompt_capabilities
            .image,
        embedded_context: initialize_response
            .agent_capabilities
            .prompt_capabilities
            .embedded_context,
    }
}

fn remember_prompt_capabilities(
    target: &Arc<Mutex<AcpPromptCapabilities>>,
    capabilities: AcpPromptCapabilities,
) {
    if let Ok(mut target) = target.lock() {
        *target = capabilities;
    }
}

/// Never resolves for a session that got to be registered.
async fn session_start_discarded(mut discarded: tokio::sync::watch::Receiver<bool>) {
    if discarded.wait_for(|discarded| *discarded).await.is_err() {
        std::future::pending::<()>().await;
    }
}

fn start_acp_session(
    spec: AcpProcessSpec,
    start_mode: AcpSessionStartMode,
    context: AcpActorContext,
    start: &SessionStart,
) -> Result<CreatedAcpSession, AcpSessionStartError> {
    validate_acp_process_spec(&spec).map_err(AcpSessionStartError::Other)?;
    let (command_tx, command_rx) = tokio::sync::mpsc::unbounded_channel::<AcpCommand>();
    let (created_tx, created_rx) = mpsc::channel();
    let handle = AcpSessionHandle {
        process_id: ACP_PROCESS_COUNTER.fetch_add(1, Ordering::Relaxed),
        protocol: spec.protocol,
        command_tx: command_tx.clone(),
        prompt_capabilities: Arc::clone(&context.prompt_capabilities),
    };
    let discarded = start.discarded.subscribe();
    thread::spawn(move || {
        let runtime = match Builder::new_current_thread().enable_all().build() {
            Ok(runtime) => runtime,
            Err(error) => {
                let _ = created_tx.send(Err(AcpSessionStartError::Other(format!(
                    "Failed to start ACP runtime: {error}"
                ))));
                return;
            }
        };
        runtime.block_on(async move {
            tokio::select! {
                _ = run_acp_actor(spec, start_mode, context, command_rx, created_tx) => {}
                // Dropping the actor kills its process.
                _ = session_start_discarded(discarded) => {}
            }
        });
    });
    let session = created_rx
        .recv_timeout(ACP_SESSION_START_TIMEOUT)
        .map_err(|error| {
            AcpSessionStartError::Other(match error {
                _ if start.is_discarded() => DISCARDED_START_MESSAGE.to_string(),
                mpsc::RecvTimeoutError::Timeout => {
                    start.discard();
                    format!(
                        "Timed out waiting for the AI runtime to create a session after {} seconds.",
                        ACP_SESSION_START_TIMEOUT.as_secs()
                    )
                }
                mpsc::RecvTimeoutError::Disconnected => {
                    "AI runtime session startup disconnected before responding.".to_string()
                }
            })
        })??;
    Ok(CreatedAcpSession { session, handle })
}

fn validate_acp_process_spec(spec: &AcpProcessSpec) -> Result<(), String> {
    let Some(launch) = spec.custom_launch.as_ref() else {
        return Ok(());
    };
    revalidate_custom_acp_launch(launch)?;
    let env_matches = spec.env.len() == launch.env.len()
        && launch
            .env
            .iter()
            .all(|(key, value)| spec.env.get(key) == Some(value));
    if spec.runtime_id != launch.runtime_id
        || spec.program != launch.program
        || spec.args != launch.args
        || !env_matches
        || spec.environment_policy != ProcessEnvironmentPolicy::Isolated
        || spec.product_profile != RuntimeProductProfile::Conservative
        || spec.auth_method.is_some()
        || spec.auth_handshake.is_some()
        || !matches!(
            spec.claude_provider_routing,
            ClaudeProviderProcessRouting::Inherit
        )
    {
        return Err(format!(
            "Custom ACP runtime process snapshot is invalid: {}",
            spec.runtime_id
        ));
    }
    Ok(())
}

fn run_acp_auth(spec: AcpProcessSpec, method_id: String) -> Result<(), String> {
    run_acp_auth_command(spec, AcpAuthCommand::Authenticate(method_id))
}

fn run_acp_logout(spec: AcpProcessSpec) -> Result<(), String> {
    run_acp_auth_command(spec, AcpAuthCommand::Logout)
}

#[derive(Debug, Clone)]
enum AcpAuthCommand {
    Authenticate(String),
    Logout,
}

fn run_acp_auth_command(spec: AcpProcessSpec, auth_command: AcpAuthCommand) -> Result<(), String> {
    let (result_tx, result_rx) = mpsc::channel();
    thread::spawn(move || {
        let runtime = match Builder::new_current_thread().enable_all().build() {
            Ok(runtime) => runtime,
            Err(error) => {
                let _ = result_tx.send(Err(format!("Failed to start ACP runtime: {error}")));
                return;
            }
        };
        let result = runtime.block_on(run_acp_auth_inner(spec, auth_command));
        let _ = result_tx.send(result);
    });

    result_rx
        .recv()
        .map_err(|_| "AI runtime authentication disconnected before responding.".to_string())?
}

async fn send_acp_authenticate_request(
    connection: &ConnectionTo<Agent>,
    method_id: impl Into<String>,
    meta: Option<Meta>,
) -> Result<(), agent_client_protocol::Error> {
    let mut request = AuthenticateRequest::new(method_id.into());
    if let Some(meta) = meta {
        request = request.meta(meta);
    }
    connection.send_request(request).block_task().await?;
    Ok(())
}

// Keep persisted method names stable and accept custom adapters with the legacy IDs.
fn codex_auth_id<'a>(method: &'a str, response: &InitializeResponse) -> &'a str {
    let upstream = match method {
        "chatgpt" => "chat-gpt",
        "codex-api-key" | "openai-api-key" => "api-key",
        _ => return method,
    };
    if acp_initialize_response_has_auth_method(response, upstream) {
        upstream
    } else {
        method
    }
}

async fn run_acp_auth_handshake(
    connection: &ConnectionTo<Agent>,
    spec: &AcpProcessSpec,
    initialize_response: &InitializeResponse,
) -> Result<(), agent_client_protocol::Error> {
    if spec.runtime_id == CODEX_RUNTIME_ID {
        if let Some(method @ ("openai-api-key" | "codex-api-key")) = spec.auth_method.as_deref() {
            if codex_auth_id(method, initialize_response) == "api-key" {
                return send_acp_authenticate_request(connection, "api-key", None).await;
            }
        }
    }
    let Some(request) = validate_acp_auth_handshake_request(spec, initialize_response)
        .map_err(|message| agent_client_protocol::Error::internal_error().data(message))?
    else {
        return Ok(());
    };

    send_acp_authenticate_request(connection, request.method_id, request.meta).await
}

fn validate_acp_auth_handshake_request(
    spec: &AcpProcessSpec,
    initialize_response: &InitializeResponse,
) -> Result<Option<AcpAuthHandshakeRequest>, String> {
    let Some(request) = acp_auth_handshake_request(spec)? else {
        return Ok(None);
    };

    if !acp_initialize_response_has_auth_method(initialize_response, request.method_id) {
        return Err(format!(
            "{} ACP runtime did not advertise required auth method '{}'.",
            runtime_name(&spec.runtime_id),
            request.method_id
        ));
    }

    Ok(Some(request))
}

fn acp_auth_handshake_request(
    spec: &AcpProcessSpec,
) -> Result<Option<AcpAuthHandshakeRequest>, String> {
    let Some(handshake) = spec.auth_handshake.as_ref() else {
        return Ok(None);
    };
    let Some(auth_method) = spec.auth_method.as_deref() else {
        return Ok(None);
    };

    let method_id = match auth_method {
        "xai-api-key" => handshake.env_method_id,
        "grok-login" => handshake.external_method_id,
        unsupported => {
            return Err(format!(
                "{} auth method '{}' cannot be used for the ACP auth handshake.",
                runtime_name(&spec.runtime_id),
                unsupported
            ));
        }
    };

    Ok(Some(AcpAuthHandshakeRequest {
        method_id,
        meta: handshake.meta.clone(),
    }))
}

fn acp_initialize_response_has_auth_method(
    initialize_response: &InitializeResponse,
    method_id: &str,
) -> bool {
    initialize_response
        .auth_methods
        .iter()
        .any(|method| method.id().0.as_ref() == method_id)
}

fn apply_acp_process_environment(command: &mut Command, spec: &AcpProcessSpec) {
    if spec.environment_policy == ProcessEnvironmentPolicy::Isolated {
        command.env_clear();
    }
    for (key, value) in &spec.env {
        command.env(key, value);
    }
    if spec.runtime_id == CODEX_RUNTIME_ID {
        if spec.protocol == AcpProtocol::V2 {
            // The upstream protocol trace includes login request payloads.
            command
                .env_remove("APP_SERVER_LOGS")
                .env_remove("DEFAULT_AUTH_REQUEST");
        }
        match spec.auth_method.as_deref() {
            Some("openai-api-key") => {
                command.env_remove("CODEX_API_KEY");
            }
            Some("codex-api-key") => {
                command.env_remove("OPENAI_API_KEY");
            }
            Some("chatgpt") => {
                command
                    .env_remove("CODEX_API_KEY")
                    .env_remove("OPENAI_API_KEY");
            }
            _ => {}
        }
    }
    if !matches!(
        &spec.claude_provider_routing,
        ClaudeProviderProcessRouting::Inherit
    ) {
        for key in CLAUDE_PROVIDER_ROUTING_ENV_KEYS {
            command.env_remove(key);
        }
    }
}

async fn run_acp_auth_inner(
    spec: AcpProcessSpec,
    auth_command: AcpAuthCommand,
) -> Result<(), String> {
    let mut command = Command::new(&spec.program);
    command.args(&spec.args);
    command.current_dir(acp_process_launch_cwd(&spec.runtime_id, &spec.cwd));
    command.stdin(std::process::Stdio::piped());
    command.stdout(std::process::Stdio::piped());
    command.stderr(std::process::Stdio::null());
    command.kill_on_drop(true);
    apply_acp_process_environment(&mut command, &spec);
    #[cfg(unix)]
    {
        command.process_group(0);
    }

    let mut child = command.spawn().map_err(|error| error.to_string())?;
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| "Failed to acquire ACP stdin".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Failed to acquire ACP stdout".to_string())?;
    let transport = ByteStreams::new(stdin.compat_write(), stdout.compat());

    let result = Client
        .v1()
        .name("neverwrite")
        .connect_with(transport, async move |connection: ConnectionTo<Agent>| {
            let auth_result = tokio::select! {
                response = async {
                    let initialized = connection
                        .send_request(
                            InitializeRequest::new(ProtocolVersion::V1)
                                .client_capabilities(neverwrite_acp_client_capabilities(
                                    &spec.runtime_id,
                                ))
                                .client_info(
                                    Implementation::new("neverwrite", env!("CARGO_PKG_VERSION"))
                                        .title("NeverWrite"),
                                ),
                        )
                        .block_task()
                        .await?;
                    match auth_command {
                        AcpAuthCommand::Authenticate(method_id) => {
                            let method = if spec.runtime_id == CODEX_RUNTIME_ID {
                                codex_auth_id(&method_id, &initialized)
                            } else { &method_id };
                            send_acp_authenticate_request(&connection, method, None).await?;
                        }
                        AcpAuthCommand::Logout => {
                            connection
                                .send_request(LogoutRequest::new())
                                .block_task()
                                .await?;
                        }
                    }
                    Ok::<(), agent_client_protocol::Error>(())
                } => response,
                wait_result = child.wait() => {
                    let message = wait_result
                        .map(acp_child_exit_message)
                        .unwrap_or_else(|error| {
                            format!("Failed to wait for AI runtime process: {error}")
                        });
                    return Err(agent_client_protocol::Error::internal_error().data(message));
                }
            };

            let _ = child.start_kill();
            let _ = child.wait().await;
            auth_result
        })
        .await;

    result.map_err(|error| error.to_string())
}

async fn run_acp_actor(
    spec: AcpProcessSpec,
    start_mode: AcpSessionStartMode,
    context: AcpActorContext,
    mut command_rx: tokio::sync::mpsc::UnboundedReceiver<AcpCommand>,
    created_tx: mpsc::Sender<Result<AiSession, AcpSessionStartError>>,
) {
    let result = run_acp_actor_inner(
        spec,
        start_mode,
        context,
        &mut command_rx,
        created_tx.clone(),
    )
    .await;
    if let Err(error) = result {
        let _ = created_tx.send(Err(AcpSessionStartError::Other(error)));
    }
}

async fn shutdown_acp_child(child: &mut tokio::process::Child) -> Result<(), String> {
    #[cfg(unix)]
    {
        if let Some(process_id) = child.id() {
            let result = unsafe { libc::kill(-(process_id as i32), libc::SIGKILL) };
            if result != 0 {
                let error = std::io::Error::last_os_error();
                if error.raw_os_error() != Some(libc::ESRCH) {
                    return Err(format!("Failed to stop AI runtime process group: {error}"));
                }
            }
        }
    }
    #[cfg(not(unix))]
    child
        .start_kill()
        .map_err(|error| format!("Failed to stop AI runtime process: {error}"))?;
    child
        .wait()
        .await
        .map_err(|error| format!("Failed to wait for AI runtime process shutdown: {error}"))?;
    Ok(())
}

fn observe_acp_stderr_chunk(
    config_invalid: &AtomicBool,
    matched_marker_bytes: &mut usize,
    chunk: &[u8],
) {
    if config_invalid.load(Ordering::Relaxed) {
        return;
    }

    for byte in chunk {
        let byte = byte.to_ascii_lowercase();
        if byte == ACP_RUNTIME_CONFIGURATION_ERROR_MARKER[*matched_marker_bytes] {
            *matched_marker_bytes += 1;
            if *matched_marker_bytes == ACP_RUNTIME_CONFIGURATION_ERROR_MARKER.len() {
                config_invalid.store(true, Ordering::Relaxed);
                return;
            }
        } else {
            *matched_marker_bytes = usize::from(byte == ACP_RUNTIME_CONFIGURATION_ERROR_MARKER[0]);
        }
    }
}

async fn capture_acp_stderr(
    mut stderr: tokio::process::ChildStderr,
    config_invalid: Arc<AtomicBool>,
) {
    let mut matched_marker_bytes = 0;
    let mut chunk = [0_u8; 4096];
    loop {
        let read = match stderr.read(&mut chunk).await {
            Ok(0) => break,
            Ok(read) => read,
            Err(_) => break,
        };
        observe_acp_stderr_chunk(&config_invalid, &mut matched_marker_bytes, &chunk[..read]);
    }
}

fn append_acp_stderr_diagnostic(message: String, config_invalid: bool) -> String {
    // ACP stderr can contain arbitrary runtime output, including credentials. Only expose a
    // fixed diagnostic that NeverWrite recognizes; never propagate the original text.
    if config_invalid {
        format!("{message} {ACP_RUNTIME_CONFIGURATION_INVALID_DIAGNOSTIC}")
    } else {
        message
    }
}

async fn acp_child_exit_message_with_stderr(
    status: std::process::ExitStatus,
    stderr_task: &mut Option<tokio::task::JoinHandle<()>>,
    config_invalid: &AtomicBool,
) -> String {
    let message = acp_child_exit_message(status);
    if let Some(mut task) = stderr_task.take() {
        match tokio::time::timeout(ACP_STDERR_DRAIN_TIMEOUT, &mut task).await {
            Ok(_) => {}
            Err(_) => {
                task.abort();
                let _ = task.await;
            }
        }
    }
    append_acp_stderr_diagnostic(message, config_invalid.load(Ordering::Relaxed))
}

async fn acp_child_wait_message(
    wait_result: std::io::Result<std::process::ExitStatus>,
    stderr_task: &mut Option<tokio::task::JoinHandle<()>>,
    config_invalid: &AtomicBool,
) -> String {
    match wait_result {
        Ok(status) => acp_child_exit_message_with_stderr(status, stderr_task, config_invalid).await,
        Err(error) => format!("Failed to wait for AI runtime process: {error}"),
    }
}

async fn acp_startup_exit_message(
    child: &mut tokio::process::Child,
    stderr_task: &mut Option<tokio::task::JoinHandle<()>>,
    config_invalid: &AtomicBool,
) -> Option<String> {
    let wait_result = match child.try_wait() {
        Ok(Some(status)) => Ok(status),
        Ok(None) => match tokio::time::timeout(ACP_STDERR_DRAIN_TIMEOUT, child.wait()).await {
            Ok(wait_result) => wait_result,
            Err(_) => return None,
        },
        Err(_) => return None,
    };
    Some(acp_child_wait_message(wait_result, stderr_task, config_invalid).await)
}

async fn run_acp_actor_inner(
    spec: AcpProcessSpec,
    start_mode: AcpSessionStartMode,
    context: AcpActorContext,
    command_rx: &mut tokio::sync::mpsc::UnboundedReceiver<AcpCommand>,
    created_tx: mpsc::Sender<Result<AiSession, AcpSessionStartError>>,
) -> Result<(), String> {
    let mut command = Command::new(&spec.program);
    command.args(&spec.args);
    command.current_dir(acp_process_launch_cwd(&spec.runtime_id, &spec.cwd));
    command.stdin(std::process::Stdio::piped());
    command.stdout(std::process::Stdio::piped());
    command.stderr(std::process::Stdio::piped());
    command.kill_on_drop(true);
    apply_acp_process_environment(&mut command, &spec);
    if spec.protocol == AcpProtocol::V2
        && matches!(
            spec.auth_method.as_deref(),
            Some("openai-api-key" | "codex-api-key")
        )
    {
        crate::codex_launch::configure(
            &mut command,
            &spec.program,
            Path::new(&spec.args[0]),
            spec.env.get("CODEX_PATH").map(String::as_str),
        )
        .map_err(|error| error.to_string())?;
    }
    #[cfg(unix)]
    {
        command.process_group(0);
    }
    let mut child = command.spawn().map_err(|error| error.to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "Failed to acquire ACP stderr".to_string())?;
    let config_invalid = Arc::new(AtomicBool::new(false));
    let mut stderr_task = Some(tokio::spawn(capture_acp_stderr(
        stderr,
        Arc::clone(&config_invalid),
    )));
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| "Failed to acquire ACP stdin".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Failed to acquire ACP stdout".to_string())?;
    let event_tx = context.shared.event_tx.clone();
    let suppress_replayed_session_events = Arc::new(AtomicBool::new(matches!(
        &start_mode,
        AcpSessionStartMode::Load { .. }
    )));
    let client = NativeAcpClient {
        event_tx: event_tx.clone(),
        session_state: Arc::clone(&context.shared.session_state),
        message_ids: Arc::new(Mutex::new(HashMap::new())),
        thinking_ids: Arc::new(Mutex::new(HashMap::new())),
        permission_waiters: Arc::new(Mutex::new(HashMap::new())),
        permission_request_tools: Arc::default(),
        user_input_waiters: Arc::clone(&context.elicitations.user_input_waiters),
        url_elicitation_waiters: Arc::clone(&context.elicitations.url_elicitation_waiters),
        completed_url_elicitations: Arc::clone(&context.elicitations.completed_url_elicitations),
        directed_messages: Default::default(),
        turns: Default::default(),
        suppressed_status_tool_calls: Arc::new(Mutex::new(HashSet::new())),
        tool_diffs: context.shared.tool_diffs.clone(),
        agent_writes: context.shared.agent_writes.clone(),
        terminal_output: Arc::new(Mutex::new(HashMap::new())),
        terminal_exit: Arc::new(Mutex::new(HashMap::new())),
        suppress_replayed_session_events: Arc::clone(&suppress_replayed_session_events),
        product_profile: spec.product_profile,
    };
    let permission_waiters = client.permission_waiters.clone();
    let transport = ByteStreams::new(stdin.compat_write(), stdout.compat());
    let session_created = Arc::new(AtomicBool::new(false));
    let session_created_for_connection = Arc::clone(&session_created);
    let connected_session_id = Arc::new(Mutex::new(None::<String>));
    let connected_session_id_for_connection = Arc::clone(&connected_session_id);
    let disconnect_runtime_id = spec.runtime_id.clone();
    let event_tx_for_connection = event_tx.clone();
    let prompt_capabilities = Arc::clone(&context.prompt_capabilities);
    let client_for_shutdown = client.clone();
    let created_tx_for_capability_error = created_tx.clone();

    // Custom executables can still implement the original v1 protocol.
    let result = if spec.protocol == AcpProtocol::V2 {
        codex_v2::run(
            transport,
            spec,
            start_mode,
            client,
            command_rx,
            created_tx,
            prompt_capabilities,
            session_created_for_connection,
            connected_session_id_for_connection,
            child,
        )
        .await
    } else {
        Client
        .v1()
        .name("neverwrite")
        .on_receive_request(
            {
                let client = client.clone();
                async move |request: RequestPermissionRequest,
                            responder,
                            cx: ConnectionTo<Agent>| {
                    let client = client.clone();
                    cx.spawn(async move {
                        let result = client.request_permission(request).await;
                        responder.respond_with_result(result)?;
                        Ok(())
                    })?;
                    Ok(())
                }
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            {
                let client = client.clone();
                async move |request: CreateElicitationRequest,
                            responder,
                            cx: ConnectionTo<Agent>| {
                    let client = client.clone();
                    cx.spawn(async move {
                        let result = client.create_elicitation(request).await;
                        responder.respond_with_result(result)?;
                        Ok(())
                    })?;
                    Ok(())
                }
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_notification(
            {
                let client = client.clone();
                async move |notification: SessionNotification, _cx: ConnectionTo<Agent>| {
                    client.session_notification(notification).await
                }
            },
            agent_client_protocol::on_receive_notification!(),
        )
        .on_receive_notification(
            {
                let client = client.clone();
                async move |notification: CompleteElicitationNotification,
                            _cx: ConnectionTo<Agent>| {
                    client.complete_elicitation(notification).await
                }
            },
            agent_client_protocol::on_receive_notification!(),
        )
        .connect_with(transport, async move |connection: ConnectionTo<Agent>| {
            let response = tokio::select! {
                response = async {
                    let initialize_response = connection
                        .send_request(
                            InitializeRequest::new(ProtocolVersion::V1)
                                .client_capabilities(neverwrite_acp_client_capabilities(
                                    &spec.runtime_id,
                                ))
                                .client_info(
                                    Implementation::new("neverwrite", env!("CARGO_PKG_VERSION"))
                                        .title("NeverWrite"),
                                ),
                        )
                        .block_task()
                        .await?;
                    remember_prompt_capabilities(
                        &prompt_capabilities,
                        prompt_capabilities_from_initialize_response(&initialize_response),
                    );
                    if is_custom_acp_runtime_id(&spec.runtime_id) {
                        if let Err(message) = validate_custom_continuation_capability(
                            &start_mode,
                            &initialize_response,
                        ) {
                            let _ = created_tx_for_capability_error.send(Err(
                                AcpSessionStartError::ContinuationUnavailable(message.clone()),
                            ));
                            return Err(
                                agent_client_protocol::Error::internal_error().data(message)
                            );
                        }
                    }
                    run_acp_auth_handshake(&connection, &spec, &initialize_response).await?;
                    let provider_fallback_env = configure_claude_provider_for_session(
                        &connection,
                        &spec,
                        &initialize_response,
                    )
                    .await?;
                    emit_event(
                        &event_tx_for_connection,
                        AI_RUNTIME_CONNECTION_EVENT,
                        json!(AiRuntimeConnectionPayload {
                            runtime_id: spec.runtime_id.clone(),
                            session_id: None,
                            status: "ready".to_string(),
                            message: None,
                        }),
                    );
                    start_acp_runtime_session(
                        &connection,
                        &spec,
                        &start_mode,
                        &initialize_response,
                        provider_fallback_env.as_ref(),
                        &suppress_replayed_session_events,
                    )
                    .await
                } => match response {
                    Ok(response) => response,
                    Err(error) => {
                        if let Some(message) = acp_startup_exit_message(
                            &mut child,
                            &mut stderr_task,
                            &config_invalid,
                        )
                        .await
                        {
                            return Err(agent_client_protocol::Error::internal_error().data(message));
                        }
                        return Err(error);
                    }
                },
                wait_result = child.wait() => {
                    let message = acp_child_wait_message(
                        wait_result,
                        &mut stderr_task,
                        &config_invalid,
                    )
                    .await;
                    return Err(agent_client_protocol::Error::internal_error().data(message));
                }
            };
            let mut session = session_from_acp_response(
                &spec.runtime_id,
                response.session_id,
                response.modes,
                response.config_options,
            );
            session.additional_roots =
                additional_roots_to_strings(start_mode.additional_directories());
            if is_custom_acp_runtime_id(&spec.runtime_id) {
                session.runtime_session_id = Some(session.session_id.clone());
                session.continuation_strategy = response.continuation_strategy;
            }
            client
                .tool_diffs
                .register_session_cwd(&session.session_id, spec.cwd.clone());
            if let Ok(mut session_id) = connected_session_id_for_connection.lock() {
                *session_id = Some(session.session_id.clone());
            }
            session_created_for_connection.store(true, Ordering::Relaxed);
            let _ = created_tx.send(Ok(session));
            loop {
                tokio::select! {
                    maybe_command = command_rx.recv() => {
                        let Some(command) = maybe_command else {
                            let _ = shutdown_acp_child(&mut child).await;
                            return Ok(());
                        };
                        if let AcpCommand::Shutdown { response_tx } = command {
                            let result = shutdown_acp_child(&mut child).await;
                            let _ = response_tx.send(result);
                            return Ok(());
                        }
                        handle_acp_command(command, &connection, &client, &permission_waiters).await;
                    }
                    wait_result = child.wait() => {
                        let message = acp_child_wait_message(
                            wait_result,
                            &mut stderr_task,
                            &config_invalid,
                        )
                        .await;
                        return Err(agent_client_protocol::Error::internal_error().data(message));
                    }
                }
            }
        })
        .await
    };

    client_for_shutdown.cancel_all_user_input_waiters();

    match result {
        Ok(()) => Ok(()),
        Err(error) if session_created.load(Ordering::Relaxed) => {
            emit_event(
                &event_tx,
                AI_RUNTIME_CONNECTION_EVENT,
                json!(AiRuntimeConnectionPayload {
                    runtime_id: disconnect_runtime_id,
                    session_id: connected_session_id
                        .lock()
                        .ok()
                        .and_then(|session_id| session_id.clone()),
                    status: "error".to_string(),
                    message: Some(format!(
                        "The AI runtime process disconnected unexpectedly: {error}"
                    )),
                }),
            );
            Ok(())
        }
        Err(error) => Err(error.to_string()),
    }
}

async fn configure_claude_provider_for_session(
    connection: &ConnectionTo<Agent>,
    spec: &AcpProcessSpec,
    initialize_response: &InitializeResponse,
) -> Result<Option<HashMap<String, String>>, agent_client_protocol::Error> {
    let ClaudeProviderProcessRouting::Configure(snapshot) = &spec.claude_provider_routing else {
        return Ok(None);
    };

    if !acp_providers::supports_providers(initialize_response) {
        return claude_provider_legacy_fallback_env(snapshot).map(Some);
    }

    let (api_type, base_url, vertex) = match &snapshot.routing {
        ClaudeProviderRouting::Anthropic { base_url } => {
            (LlmProtocol::Anthropic, base_url.clone(), None)
        }
        ClaudeProviderRouting::Bedrock { base_url } => {
            (LlmProtocol::Bedrock, base_url.clone(), None)
        }
        ClaudeProviderRouting::Vertex {
            base_url,
            project_id,
            region,
        } => (
            LlmProtocol::Vertex,
            base_url.clone(),
            Some(acp_providers::VertexProviderMeta::new(
                project_id.clone(),
                region.clone(),
            )),
        ),
        ClaudeProviderRouting::Default => return Ok(None),
    };
    let protocol_name = claude_provider_protocol_name(&api_type);
    acp_providers::configure_main_provider(
        connection,
        api_type,
        base_url,
        snapshot.headers.clone(),
        vertex,
    )
    .await
    .map_err(|_| {
        sanitized_provider_error(&format!(
            "Claude ACP could not apply the requested {protocol_name} provider configuration before starting the session."
        ))
    })?;
    Ok(None)
}

fn claude_provider_legacy_fallback_env(
    snapshot: &ClaudeProviderSnapshot,
) -> Result<HashMap<String, String>, agent_client_protocol::Error> {
    match &snapshot.routing {
        ClaudeProviderRouting::Anthropic { base_url } => Ok(HashMap::from([
            ("ANTHROPIC_BASE_URL".to_string(), base_url.clone()),
            (
                "ANTHROPIC_CUSTOM_HEADERS".to_string(),
                serialize_claude_provider_headers(&snapshot.headers),
            ),
            ("ANTHROPIC_AUTH_TOKEN".to_string(), " ".to_string()),
        ])),
        ClaudeProviderRouting::Bedrock { base_url } => Ok(HashMap::from([
            ("CLAUDE_CODE_USE_BEDROCK".to_string(), "1".to_string()),
            (
                "AWS_BEARER_TOKEN_BEDROCK".to_string(),
                " ".to_string(),
            ),
            (
                "ANTHROPIC_BEDROCK_BASE_URL".to_string(),
                base_url.clone(),
            ),
            (
                "ANTHROPIC_CUSTOM_HEADERS".to_string(),
                serialize_claude_provider_headers(&snapshot.headers),
            ),
        ])),
        ClaudeProviderRouting::Vertex { .. } => Err(sanitized_provider_error(
            "Claude is configured for Google Vertex AI, but this ACP runtime does not support provider configuration. Update claude-agent-acp to version 0.60.0 or newer.",
        )),
        ClaudeProviderRouting::Default => Ok(HashMap::new()),
    }
}

fn claude_provider_protocol_name(protocol: &LlmProtocol) -> &'static str {
    match protocol {
        LlmProtocol::Anthropic => "Anthropic",
        LlmProtocol::Bedrock => "Bedrock",
        LlmProtocol::Vertex => "Vertex",
        _ => "unknown",
    }
}

fn serialize_claude_provider_headers(headers: &HashMap<String, String>) -> String {
    headers
        .iter()
        .collect::<BTreeMap<_, _>>()
        .into_iter()
        .map(|(name, value)| format!("{name}: {value}"))
        .collect::<Vec<_>>()
        .join("\n")
}

fn sanitized_provider_error(message: &str) -> agent_client_protocol::Error {
    agent_client_protocol::Error::internal_error().data(message.to_string())
}

fn claude_provider_fallback_meta(env: Option<&HashMap<String, String>>) -> Option<Meta> {
    env.map(|env| {
        Meta::from_iter([(
            "claudeCode".to_string(),
            json!({
                "options": {
                    "env": env,
                }
            }),
        )])
    })
}

async fn start_acp_runtime_session(
    connection: &ConnectionTo<Agent>,
    spec: &AcpProcessSpec,
    start_mode: &AcpSessionStartMode,
    initialize_response: &InitializeResponse,
    provider_fallback_env: Option<&HashMap<String, String>>,
    suppress_replayed_session_events: &AtomicBool,
) -> Result<AcpSessionStartResponse, agent_client_protocol::Error> {
    let cwd = acp_session_wire_cwd(&spec.runtime_id, &spec.cwd);
    let provider_meta = claude_provider_fallback_meta(provider_fallback_env);
    let continuation_strategy = if is_custom_acp_runtime_id(&spec.runtime_id) {
        Some(
            validate_custom_continuation_capability(start_mode, initialize_response)
                .map_err(|message| agent_client_protocol::Error::internal_error().data(message))?,
        )
    } else {
        None
    };
    match start_mode {
        AcpSessionStartMode::Fork { .. } => Err(agent_client_protocol::Error::method_not_found()),
        AcpSessionStartMode::New {
            additional_directories,
        } => {
            let response = connection
                .send_request(new_session_request(
                    &spec.runtime_id,
                    cwd,
                    additional_directories,
                    provider_meta,
                ))
                .block_task()
                .await?;
            Ok(AcpSessionStartResponse {
                session_id: response.session_id.0.to_string(),
                modes: response.modes,
                config_options: response.config_options,
                continuation_strategy,
            })
        }
        AcpSessionStartMode::Resume {
            session_id,
            additional_directories,
        } => {
            let response = connection
                .send_request(resume_session_request(
                    &spec.runtime_id,
                    session_id,
                    cwd,
                    additional_directories,
                    provider_meta,
                ))
                .block_task()
                .await?;
            Ok(AcpSessionStartResponse {
                session_id: session_id.clone(),
                modes: None,
                config_options: response.config_options,
                continuation_strategy,
            })
        }
        AcpSessionStartMode::Load {
            session_id,
            additional_directories,
        } => {
            let response = connection
                .send_request(load_session_request(
                    &spec.runtime_id,
                    session_id,
                    cwd,
                    additional_directories,
                    provider_meta,
                ))
                .block_task()
                .await?;
            suppress_replayed_session_events.store(false, Ordering::Relaxed);
            Ok(AcpSessionStartResponse {
                session_id: session_id.clone(),
                modes: response.modes,
                config_options: response.config_options,
                continuation_strategy,
            })
        }
    }
}

fn custom_continuation_strategy(
    initialize_response: &InitializeResponse,
) -> AcpContinuationStrategy {
    if initialize_response
        .agent_capabilities
        .session_capabilities
        .resume
        .is_some()
    {
        AcpContinuationStrategy::Resume
    } else if initialize_response.agent_capabilities.load_session {
        AcpContinuationStrategy::Load
    } else {
        AcpContinuationStrategy::NewSessionOnly
    }
}

fn validate_custom_continuation_capability(
    start_mode: &AcpSessionStartMode,
    initialize_response: &InitializeResponse,
) -> Result<AcpContinuationStrategy, String> {
    let observed = custom_continuation_strategy(initialize_response);
    match start_mode.continuation_strategy() {
        None => Ok(observed),
        Some(AcpContinuationStrategy::Resume)
            if initialize_response
                .agent_capabilities
                .session_capabilities
                .resume
                .is_some() =>
        {
            Ok(AcpContinuationStrategy::Resume)
        }
        Some(AcpContinuationStrategy::Load)
            if initialize_response.agent_capabilities.load_session =>
        {
            Ok(AcpContinuationStrategy::Load)
        }
        Some(strategy) => Err(format!(
            "Custom ACP runtime no longer advertises the persisted '{}' continuation strategy.",
            continuation_strategy_name(strategy)
        )),
    }
}

fn custom_runtime_requires_confirmation(
    historical_fingerprint: &str,
    confirmed_fingerprint: Option<&str>,
    current_fingerprint: &str,
) -> bool {
    historical_fingerprint != current_fingerprint
        && confirmed_fingerprint != Some(current_fingerprint)
}

fn continuation_strategy_name(strategy: AcpContinuationStrategy) -> &'static str {
    match strategy {
        AcpContinuationStrategy::Resume => "resume",
        AcpContinuationStrategy::Load => "load",
        AcpContinuationStrategy::NewSessionOnly => "new-session-only",
    }
}

fn config_select_option_agent_type(meta: Option<&Meta>) -> Option<String> {
    meta.and_then(|meta| meta.get("agentType"))
        .and_then(|value| value.as_str())
        .filter(|value| !value.trim().is_empty())
        .map(ToString::to_string)
}

fn normalize_grok_model_switch_error(error: &str) -> String {
    if error.contains("MODEL_SWITCH_INCOMPATIBLE_AGENT") {
        return "Start a new Grok chat to switch models.".to_string();
    }

    error.to_string()
}

fn new_session_request(
    runtime_id: &str,
    cwd: PathBuf,
    additional_directories: &[PathBuf],
    meta: Option<Meta>,
) -> NewSessionRequest {
    NewSessionRequest::new(cwd)
        .additional_directories(additional_wire_paths(runtime_id, additional_directories))
        .meta(meta)
}

fn load_session_request(
    runtime_id: &str,
    session_id: &str,
    cwd: PathBuf,
    additional_directories: &[PathBuf],
    meta: Option<Meta>,
) -> LoadSessionRequest {
    LoadSessionRequest::new(SessionId::new(session_id.to_string()), cwd)
        .additional_directories(additional_wire_paths(runtime_id, additional_directories))
        .meta(meta)
}

fn resume_session_request(
    runtime_id: &str,
    session_id: &str,
    cwd: PathBuf,
    additional_directories: &[PathBuf],
    meta: Option<Meta>,
) -> ResumeSessionRequest {
    ResumeSessionRequest::new(SessionId::new(session_id.to_string()), cwd)
        .additional_directories(additional_wire_paths(runtime_id, additional_directories))
        .meta(meta)
}

fn additional_wire_paths(runtime_id: &str, additional_directories: &[PathBuf]) -> Vec<PathBuf> {
    additional_directories
        .iter()
        .map(|path| acp_session_wire_path(runtime_id, path))
        .collect()
}

fn resolve_permission_waiter(
    permission_waiters: &Arc<Mutex<HashMap<String, oneshot::Sender<RequestPermissionOutcome>>>>,
    request_id: &str,
    option_id: Option<String>,
) -> Result<(), String> {
    let outcome = option_id
        .map(|value| RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new(value)))
        .unwrap_or(RequestPermissionOutcome::Cancelled);
    permission_waiters
        .lock()
        .map_err(|error| error.to_string())?
        .remove(request_id)
        .ok_or_else(|| format!("Permission request not found: {request_id}"))?
        .send(outcome)
        .map_err(|_| "Permission request was closed.".to_string())
}

async fn handle_acp_command(
    command: AcpCommand,
    connection: &ConnectionTo<Agent>,
    client: &NativeAcpClient,
    permission_waiters: &Arc<Mutex<HashMap<String, oneshot::Sender<RequestPermissionOutcome>>>>,
) {
    match command {
        AcpCommand::Prompt {
            session_id,
            prompt,
            response_tx,
        } => {
            let connection = connection.clone();
            let client = client.clone();
            tokio::spawn(async move {
                let message_id = client.begin_message(&session_id);
                let result = connection
                    .send_request(PromptRequest::new(
                        SessionId::new(session_id.clone()),
                        prompt,
                    ))
                    .block_task()
                    .await
                    .map(|_| ())
                    .map_err(|error| error.to_string());
                client.end_thinking(&session_id);
                client.end_user_message(&session_id);
                client.complete_assistant_turn(&session_id, &message_id);
                client.mark_pi_prompt_complete(&session_id);
                if let Err(error) = &result {
                    client.emit(
                        AI_SESSION_ERROR_EVENT,
                        AiSessionErrorPayload {
                            session_id: Some(session_id),
                            message: error.clone(),
                        },
                    );
                }
            });
            let _ = response_tx.send(Ok(()));
        }
        AcpCommand::SetMode {
            session_id,
            mode_id,
            response_tx,
        } => {
            let result = connection
                .send_request(SetSessionModeRequest::new(
                    SessionId::new(session_id),
                    mode_id,
                ))
                .block_task()
                .await
                .map(|_| ())
                .map_err(|error| normalize_grok_model_switch_error(&error.to_string()));
            let _ = response_tx.send(result);
        }
        AcpCommand::SetConfigOption {
            session_id,
            option_id,
            value,
            response_tx,
        } => {
            let result = connection
                .send_request(SetSessionConfigOptionRequest::new(
                    SessionId::new(session_id),
                    option_id,
                    value.as_str(),
                ))
                .block_task()
                .await
                .map(|response| response.config_options)
                .map_err(|error| error.to_string());
            let _ = response_tx.send(result);
        }
        AcpCommand::Cancel {
            session_id,
            response_tx,
        } => {
            let result = connection
                .send_notification(CancelNotification::new(SessionId::new(session_id)))
                .map_err(|error| error.to_string());
            let _ = response_tx.send(result);
        }
        AcpCommand::RespondPermission {
            request_id,
            option_id,
            response_tx,
        } => {
            let result = resolve_permission_waiter(permission_waiters, &request_id, option_id);
            let _ = response_tx.send(result);
        }
        // Only the Codex v2 actor holds updates back until registration.
        AcpCommand::Registered => {}
        AcpCommand::Shutdown { response_tx } => {
            let _ = response_tx.send(Err(
                "ACP shutdown must be handled by the runtime actor.".to_string()
            ));
        }
    }
}

fn session_from_acp_response(
    runtime_id: &str,
    session_id: String,
    modes_state: Option<SessionModeState>,
    config_options: Option<Vec<SessionConfigOption>>,
) -> AiSession {
    let mut config_options =
        config_options.map(|options| map_session_config_options(runtime_id, options));
    let modes = modes_state
        .as_ref()
        .map(|state| map_session_modes(runtime_id, state))
        .or_else(|| {
            config_options
                .as_ref()
                .map(|options| map_session_modes_from_config_options(runtime_id, options))
                .filter(|modes| !modes.is_empty())
        })
        .unwrap_or_else(|| default_modes_for_acp_session(runtime_id));
    let mut config_options = match config_options.take() {
        Some(options) => options,
        None => {
            let models = default_models(runtime_id);
            let mut options = default_config_options(runtime_id, &models, &modes);
            align_synthesized_config_options_to_acp_state(&mut options, modes_state.as_ref());
            options
        }
    };
    let mapped_models = map_session_models_from_config_options(runtime_id, &config_options);
    let models = if mapped_models.models.is_empty() {
        default_models(runtime_id)
    } else {
        mapped_models.models
    };
    config_options =
        ensure_reasoning_config_option(runtime_id, config_options, &mapped_models.efforts_by_model);
    let model_id = selected_model_id(&config_options)
        .or_else(|| models.first().map(|model| model.id.clone()))
        .unwrap_or_default();
    let mode_id = selected_mode_id(modes_state.as_ref(), &config_options)
        .or_else(|| modes.first().map(|mode| mode.id.clone()))
        .or_else(|| default_mode_id_for_runtime(runtime_id))
        .unwrap_or_default();

    AiSession {
        session_id,
        parent_session_id: None,
        runtime_session_id: None,
        closed_at: None,
        subagent_state: None,
        subagent_stop_reason: None,
        subagent_background_count: None,
        can_cancel_subagent: false,
        title: None,
        runtime_id: runtime_id.to_string(),
        runtime_display_name: None,
        runtime_revision: None,
        runtime_launch_fingerprint: None,
        continuation_strategy: None,
        model_id,
        mode_id,
        status: AiSessionStatus::Idle,
        efforts_by_model: mapped_models.efforts_by_model,
        models,
        modes,
        config_options,
        additional_roots: vec![],
        discarded_additional_roots: vec![],
    }
}

fn acp_child_exit_message(status: std::process::ExitStatus) -> String {
    if status.success() {
        "The AI runtime process exited.".to_string()
    } else {
        format!("The AI runtime process exited with status {status}.")
    }
}

fn should_suppress_internal_text_chunk(runtime_id: &str, text: &str) -> bool {
    if runtime_id != GROK_RUNTIME_ID {
        return false;
    }

    let trimmed = text.trim();
    let Some(mode_id) = trimmed.strip_prefix("[MODE_UPDATE]") else {
        return false;
    };
    let mode_id = mode_id.trim();
    !mode_id.is_empty()
        && mode_id
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '_' | '-'))
}

#[derive(Default)]
struct MappedSessionModels {
    models: Vec<AiModelOption>,
    efforts_by_model: HashMap<String, Vec<String>>,
}

fn map_session_models_from_config_options(
    runtime_id: &str,
    config_options: &[AiConfigOption],
) -> MappedSessionModels {
    let mut mapped = MappedSessionModels::default();
    let Some(model_option) = config_options
        .iter()
        .find(|option| matches!(option.category, AiConfigOptionCategory::Model))
    else {
        return mapped;
    };

    for model in &model_option.options {
        let model_id = model.value.as_str();
        let base_model_id = strip_effort_suffix(model_id).to_string();
        if let Some(effort) = extract_effort(model_id) {
            let efforts = mapped
                .efforts_by_model
                .entry(base_model_id.clone())
                .or_default();
            if !efforts.iter().any(|item| item == effort) {
                efforts.push(effort.to_string());
            }
        }

        if mapped.models.iter().any(|item| item.id == base_model_id) {
            continue;
        }

        mapped.models.push(AiModelOption {
            id: base_model_id,
            runtime_id: runtime_id.to_string(),
            name: strip_effort_suffix(&model.label).to_string(),
            description: model.description.clone().unwrap_or_default(),
            agent_type: model.agent_type.clone(),
        });
    }

    mapped
}

fn map_session_modes(runtime_id: &str, state: &SessionModeState) -> Vec<AiModeOption> {
    state
        .available_modes
        .iter()
        .map(|mode| AiModeOption {
            id: mode.id.0.to_string(),
            runtime_id: runtime_id.to_string(),
            name: mode.name.clone(),
            description: mode.description.clone().unwrap_or_default(),
            disabled: false,
        })
        .collect()
}

fn map_session_modes_from_config_options(
    runtime_id: &str,
    config_options: &[AiConfigOption],
) -> Vec<AiModeOption> {
    let Some(mode_option) = config_options
        .iter()
        .find(|option| matches!(option.category, AiConfigOptionCategory::Mode))
    else {
        return Vec::new();
    };

    mode_option
        .options
        .iter()
        .map(|option| AiModeOption {
            id: option.value.clone(),
            runtime_id: runtime_id.to_string(),
            name: option.label.clone(),
            description: option.description.clone().unwrap_or_default(),
            disabled: false,
        })
        .collect()
}

fn map_session_config_options(
    runtime_id: &str,
    options: Vec<SessionConfigOption>,
) -> Vec<AiConfigOption> {
    options
        .into_iter()
        .filter_map(|option| {
            let select = match option.kind {
                SessionConfigKind::Select(select) => select,
                _ => return None,
            };
            let select_options = match select.options {
                SessionConfigSelectOptions::Ungrouped(options) => options,
                SessionConfigSelectOptions::Grouped(groups) => {
                    groups.into_iter().flat_map(|group| group.options).collect()
                }
                _ => Vec::new(),
            };

            Some(AiConfigOption {
                id: option.id.0.to_string(),
                runtime_id: runtime_id.to_string(),
                category: map_config_option_category(
                    runtime_id,
                    &option.id.0,
                    option.category.as_ref(),
                ),
                label: option.name,
                description: option.description,
                kind: "select".to_string(),
                value: select.current_value.0.to_string(),
                options: select_options
                    .into_iter()
                    .map(|item| AiConfigSelectOption {
                        value: item.value.0.to_string(),
                        label: item.name,
                        description: item.description,
                        agent_type: config_select_option_agent_type(item.meta.as_ref()),
                    })
                    .collect(),
            })
        })
        .collect()
}

fn align_synthesized_config_options_to_acp_state(
    config_options: &mut [AiConfigOption],
    modes_state: Option<&SessionModeState>,
) {
    if let Some(mode_id) = modes_state
        .map(|state| state.current_mode_id.0.to_string())
        .filter(|value| !value.trim().is_empty())
    {
        if let Some(option) = config_options
            .iter_mut()
            .find(|option| matches!(option.category, AiConfigOptionCategory::Mode))
        {
            option.value = mode_id;
        }
    }
}

fn map_config_option_category(
    runtime_id: &str,
    option_id: &str,
    category: Option<&SessionConfigOptionCategory>,
) -> AiConfigOptionCategory {
    let normalized_id = normalize_config_option_key(option_id);
    if normalized_id == "model" {
        return AiConfigOptionCategory::Model;
    }
    if normalized_id == "mode"
        || normalized_id == "permissionmode"
        || normalized_id == "approvalmode"
    {
        return AiConfigOptionCategory::Mode;
    }
    if matches!(
        normalized_id.as_str(),
        "reasoningeffort" | "thoughtlevel" | "effort" | "reasoning"
    ) {
        return AiConfigOptionCategory::Reasoning;
    }
    if matches!(normalized_id.as_str(), "servicetier" | "fastmode")
        || (runtime_id == CLAUDE_RUNTIME_ID && normalized_id == "fast")
    {
        return AiConfigOptionCategory::ServiceTier;
    }

    match category {
        Some(SessionConfigOptionCategory::Mode) => AiConfigOptionCategory::Mode,
        Some(SessionConfigOptionCategory::Model) => AiConfigOptionCategory::Model,
        Some(SessionConfigOptionCategory::ThoughtLevel) => AiConfigOptionCategory::Reasoning,
        Some(SessionConfigOptionCategory::Other(value))
            if matches!(
                value.as_str(),
                "thought_level" | "effort" | "reasoning" | "reasoning_effort"
            ) =>
        {
            AiConfigOptionCategory::Reasoning
        }
        Some(SessionConfigOptionCategory::Other(value))
            if matches!(
                normalize_config_option_key(value).as_str(),
                "servicetier" | "fastmode"
            ) =>
        {
            AiConfigOptionCategory::ServiceTier
        }
        _ => AiConfigOptionCategory::Other,
    }
}

fn normalize_config_option_key(value: &str) -> String {
    value
        .chars()
        .filter(|character| *character != '_' && *character != '-')
        .flat_map(char::to_lowercase)
        .collect()
}

fn ensure_reasoning_config_option(
    runtime_id: &str,
    mut config_options: Vec<AiConfigOption>,
    efforts_by_model: &HashMap<String, Vec<String>>,
) -> Vec<AiConfigOption> {
    if config_options
        .iter()
        .any(|option| matches!(option.category, AiConfigOptionCategory::Reasoning))
    {
        return config_options;
    }

    let Some(model_id) = selected_model_id(&config_options) else {
        return config_options;
    };
    let Some(efforts) = efforts_by_model.get(&model_id) else {
        return config_options;
    };
    if efforts.len() <= 1 {
        return config_options;
    }

    let current_effort = selected_model_value(&config_options)
        .and_then(extract_effort)
        .filter(|effort| efforts.iter().any(|item| item == effort))
        .or_else(|| {
            efforts
                .iter()
                .find(|effort| effort.as_str() == "medium")
                .map(String::as_str)
        })
        .unwrap_or_else(|| efforts[0].as_str())
        .to_string();
    let reasoning_option = AiConfigOption {
        id: "reasoning_effort".to_string(),
        runtime_id: runtime_id.to_string(),
        category: AiConfigOptionCategory::Reasoning,
        label: "Reasoning Effort".to_string(),
        description: Some("Choose how much reasoning effort the model should use.".to_string()),
        kind: "select".to_string(),
        value: current_effort,
        options: efforts
            .iter()
            .map(|effort| AiConfigSelectOption {
                value: effort.clone(),
                label: reasoning_effort_label(effort),
                description: None,
                agent_type: None,
            })
            .collect(),
    };
    let insert_at = config_options
        .iter()
        .position(|option| matches!(option.category, AiConfigOptionCategory::Model))
        .map(|index| index + 1)
        .unwrap_or(config_options.len());
    config_options.insert(insert_at, reasoning_option);
    config_options
}

fn selected_model_id(config_options: &[AiConfigOption]) -> Option<String> {
    config_options
        .iter()
        .find(|option| matches!(option.category, AiConfigOptionCategory::Model))
        .map(|option| strip_effort_suffix(&option.value).to_string())
        .filter(|value| !value.trim().is_empty())
}

fn selected_model_value(config_options: &[AiConfigOption]) -> Option<&str> {
    config_options
        .iter()
        .find(|option| matches!(option.category, AiConfigOptionCategory::Model))
        .map(|option| option.value.as_str())
        .filter(|value| !value.trim().is_empty())
}

fn selected_mode_id(
    modes_state: Option<&SessionModeState>,
    config_options: &[AiConfigOption],
) -> Option<String> {
    config_options
        .iter()
        .find(|option| matches!(option.category, AiConfigOptionCategory::Mode))
        .map(|option| option.value.clone())
        .filter(|value| !value.trim().is_empty())
        .or_else(|| {
            modes_state
                .map(|state| state.current_mode_id.0.to_string())
                .filter(|value| !value.trim().is_empty())
        })
}

fn apply_config_options_to_session(session: &mut AiSession, config_options: Vec<AiConfigOption>) {
    let has_mode_config_option = config_options
        .iter()
        .any(|option| matches!(option.category, AiConfigOptionCategory::Mode));
    if let Some(model_id) = config_options
        .iter()
        .find(|option| matches!(option.category, AiConfigOptionCategory::Model))
        .map(|option| strip_effort_suffix(&option.value).to_string())
        .filter(|value| !value.trim().is_empty())
    {
        session.model_id = model_id;
    }
    if let Some(mode_id) = config_options
        .iter()
        .find(|option| matches!(option.category, AiConfigOptionCategory::Mode))
        .map(|option| option.value.clone())
        .filter(|value| !value.trim().is_empty())
    {
        session.mode_id = mode_id;
    }
    if has_mode_config_option {
        // A config option update is the ACP's authoritative model-specific mode catalog.
        // Keep the legacy modes field aligned so the renderer cannot retain modes removed
        // after a model switch.
        session.modes = map_session_modes_from_config_options(&session.runtime_id, &config_options);
    }
    session.config_options = config_options;
}

fn apply_model_update_to_session(session: &mut AiSession, model_id: &str) {
    session.model_id = strip_effort_suffix(model_id).to_string();
    if let Some(option) = session
        .config_options
        .iter_mut()
        .find(|option| matches!(option.category, AiConfigOptionCategory::Model))
    {
        option.value = model_id.to_string();
    }
}

fn apply_mode_update_to_session(session: &mut AiSession, mode_id: &str) {
    session.mode_id = mode_id.to_string();
    if let Some(option) = session
        .config_options
        .iter_mut()
        .find(|option| matches!(option.category, AiConfigOptionCategory::Mode))
    {
        option.value = mode_id.to_string();
    }
}

fn apply_local_config_option_selection(
    session: &mut AiSession,
    option_id: &str,
    value: String,
) -> Result<(), String> {
    if option_id == "model" {
        session.model_id = strip_effort_suffix(&value).to_string();
    }
    if option_id == "mode" {
        session.mode_id = value.clone();
    }
    let option = session
        .config_options
        .iter_mut()
        .find(|option| option.id == option_id)
        .ok_or_else(|| format!("AI config option not found: {option_id}"))?;
    option.value = value;
    Ok(())
}

fn acp_config_option_remote_command(
    runtime_id: &str,
    config_options: &[AiConfigOption],
    option_id: &str,
) -> AcpConfigOptionRemoteCommand {
    if runtime_id == GROK_RUNTIME_ID {
        let advertised = config_options.iter().any(|option| option.id == option_id);
        return if advertised {
            AcpConfigOptionRemoteCommand::SetConfigOption
        } else {
            AcpConfigOptionRemoteCommand::LocalOnly
        };
    }

    AcpConfigOptionRemoteCommand::SetConfigOption
}
fn map_permission_option(option: PermissionOption) -> AiPermissionOptionPayload {
    let permission_scope = permission_scope_descriptions(option.meta.as_ref());
    AiPermissionOptionPayload {
        option_id: option.option_id.0.to_string(),
        name: option.name,
        kind: match option.kind {
            PermissionOptionKind::AllowOnce => "allow_once".to_string(),
            PermissionOptionKind::AllowAlways => "allow_always".to_string(),
            PermissionOptionKind::RejectOnce => "reject_once".to_string(),
            PermissionOptionKind::RejectAlways => "reject_always".to_string(),
            _ => "other".to_string(),
        },
        permission_scope,
    }
}

/// Extract the stable v1 permission scope supplied by agents that support it.
/// Unknown versions and malformed extension metadata intentionally remain opaque.
fn permission_scope_descriptions(meta: Option<&Meta>) -> Vec<String> {
    let Some(permission) = meta
        .and_then(|meta| meta.get("permission"))
        .and_then(Value::as_object)
    else {
        return Vec::new();
    };

    if permission.get("version").and_then(Value::as_u64) != Some(1) {
        return Vec::new();
    }

    permission
        .get("changes")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_object)
        .filter_map(|change| change.get("description").and_then(Value::as_str))
        .map(str::trim)
        .filter(|description| !description.is_empty())
        .map(ToString::to_string)
        .collect()
}

fn map_tool_call(
    session_id: &str,
    tool_call: &ToolCall,
    action: Option<AiToolActivityActionPayload>,
    summary: Option<String>,
    diffs: Vec<AiFileDiffPayload>,
) -> AiToolActivityPayload {
    AiToolActivityPayload {
        session_id: session_id.to_string(),
        tool_call_id: tool_call.tool_call_id.0.to_string(),
        title: tool_call.title.clone(),
        kind: tool_kind_label(&tool_call.kind),
        status: tool_status_label(&tool_call.status),
        started_at_ms: activity_started_at_ms(tool_call.meta.as_ref()),
        action,
        target: tool_call
            .locations
            .first()
            .map(|location| location.path.display().to_string()),
        summary: summary.or_else(|| summarize_tool_content(tool_call)),
        diffs: (!diffs.is_empty()).then_some(diffs),
    }
}

fn map_plan_update(session_id: &str, plan: Plan, meta: Option<&Meta>) -> AiPlanUpdatePayload {
    AiPlanUpdatePayload {
        session_id: session_id.to_string(),
        // ACP plans do not carry IDs; use the stable app session ID so streamed updates replace
        // the active plan instead of creating a new plan message for each notification.
        plan_id: session_id.to_string(),
        title: meta.and_then(|meta| meta_string(meta, "title")),
        detail: meta.and_then(|meta| {
            meta_string(meta, "detail").or_else(|| meta_string(meta, "explanation"))
        }),
        entries: plan
            .entries
            .into_iter()
            .map(|entry| AiPlanEntryPayload {
                content: entry.content,
                priority: plan_entry_priority_label(&entry.priority).to_string(),
                status: plan_entry_status_label(&entry.status).to_string(),
            })
            .collect(),
    }
}

fn map_elicitation_form_questions(
    schema: &ElicitationSchema,
) -> (
    Vec<AiUserInputQuestionPayload>,
    HashMap<String, ElicitationFieldSpec>,
) {
    let mapped_fields = schema
        .properties
        .iter()
        .map(|(id, property)| {
            let (header, question, kind, options) = elicitation_question_parts(id, property);
            let option_values_by_label = options
                .as_ref()
                .map(|items| {
                    items
                        .iter()
                        .flat_map(|option| {
                            let mut values = vec![(option.label.clone(), option.value.clone())];
                            if option.label != option.value {
                                values.push((option.value.clone(), option.value.clone()));
                            }
                            values
                        })
                        .collect::<HashMap<_, _>>()
                })
                .unwrap_or_default();
            (
                AiUserInputQuestionPayload {
                    id: id.to_string(),
                    custom_answer_id: None,
                    header,
                    question,
                    is_other: false,
                    is_secret: false,
                    allows_multiple: matches!(kind, ElicitationFieldKind::StringArray),
                    options,
                },
                (
                    id.clone(),
                    ElicitationFieldSpec {
                        kind,
                        option_values_by_label,
                    },
                ),
            )
        })
        .collect::<Vec<_>>();
    let field_ids = mapped_fields
        .iter()
        .map(|(question, _)| question.id.clone())
        .collect::<HashSet<_>>();
    let custom_answer_ids_by_parent = mapped_fields
        .iter()
        .filter_map(|(question, _)| {
            let parent_id = elicitation_custom_answer_parent_id(&question.id)?;
            field_ids
                .contains(&parent_id)
                .then(|| (parent_id, question.id.clone()))
        })
        .collect::<HashMap<_, _>>();

    mapped_fields.into_iter().fold(
        (Vec::new(), HashMap::new()),
        |(mut questions, mut fields), (mut question, (id, field))| {
            fields.insert(id.clone(), field);
            if elicitation_custom_answer_parent_id(&id)
                .is_some_and(|parent_id| field_ids.contains(&parent_id))
            {
                return (questions, fields);
            }
            if let Some(custom_answer_id) = custom_answer_ids_by_parent.get(&id) {
                question.custom_answer_id = Some(custom_answer_id.clone());
                question.is_other = true;
            }
            questions.push(question);
            (questions, fields)
        },
    )
}

fn elicitation_custom_answer_parent_id(id: &str) -> Option<String> {
    let index = id
        .strip_prefix("question_")?
        .strip_suffix("_custom")?
        .parse::<usize>()
        .ok()?;
    Some(format!("question_{index}"))
}

fn elicitation_question_parts(
    id: &str,
    property: &ElicitationPropertySchema,
) -> (
    String,
    String,
    ElicitationFieldKind,
    Option<Vec<AiUserInputQuestionOptionPayload>>,
) {
    match property {
        ElicitationPropertySchema::String(schema) => {
            let options = schema
                .one_of
                .as_ref()
                .map(|items| {
                    items
                        .iter()
                        .map(|item| {
                            elicitation_described_option(
                                &item.value,
                                &item.title,
                                item.description.as_deref(),
                            )
                        })
                        .collect::<Vec<_>>()
                })
                .or_else(|| {
                    schema.enum_values.as_ref().map(|values| {
                        values
                            .iter()
                            .map(|value| elicitation_plain_option(value))
                            .collect::<Vec<_>>()
                    })
                });
            (
                schema
                    .title
                    .clone()
                    .unwrap_or_else(|| humanize_field_id(id)),
                schema.description.clone().unwrap_or_else(|| {
                    schema
                        .title
                        .clone()
                        .unwrap_or_else(|| format!("Provide {}", humanize_field_id(id)))
                }),
                ElicitationFieldKind::String,
                options,
            )
        }
        ElicitationPropertySchema::Number(schema) => (
            schema
                .title
                .clone()
                .unwrap_or_else(|| humanize_field_id(id)),
            schema
                .description
                .clone()
                .unwrap_or_else(|| format!("Provide {}", humanize_field_id(id))),
            ElicitationFieldKind::Number,
            None,
        ),
        ElicitationPropertySchema::Integer(schema) => (
            schema
                .title
                .clone()
                .unwrap_or_else(|| humanize_field_id(id)),
            schema
                .description
                .clone()
                .unwrap_or_else(|| format!("Provide {}", humanize_field_id(id))),
            ElicitationFieldKind::Integer,
            None,
        ),
        ElicitationPropertySchema::Boolean(schema) => (
            schema
                .title
                .clone()
                .unwrap_or_else(|| humanize_field_id(id)),
            schema
                .description
                .clone()
                .unwrap_or_else(|| format!("Choose {}", humanize_field_id(id))),
            ElicitationFieldKind::Boolean,
            Some(vec![
                AiUserInputQuestionOptionPayload {
                    label: "Yes".to_string(),
                    value: "true".to_string(),
                    description: None,
                    preview: None,
                },
                AiUserInputQuestionOptionPayload {
                    label: "No".to_string(),
                    value: "false".to_string(),
                    description: None,
                    preview: None,
                },
            ]),
        ),
        ElicitationPropertySchema::Array(schema) => {
            let options = match &schema.items {
                MultiSelectItems::String(items) => items
                    .values
                    .iter()
                    .map(|value| elicitation_plain_option(value))
                    .collect(),
                MultiSelectItems::Titled(items) => items
                    .options
                    .iter()
                    .map(|item| {
                        elicitation_described_option(
                            &item.value,
                            &item.title,
                            item.description.as_deref(),
                        )
                    })
                    .collect(),
                _ => Vec::new(),
            };
            (
                schema
                    .title
                    .clone()
                    .unwrap_or_else(|| humanize_field_id(id)),
                schema
                    .description
                    .clone()
                    .unwrap_or_else(|| format!("Choose {}", humanize_field_id(id))),
                ElicitationFieldKind::StringArray,
                Some(options),
            )
        }
        _ => (
            humanize_field_id(id),
            format!("Provide {}", humanize_field_id(id)),
            ElicitationFieldKind::String,
            None,
        ),
    }
}

fn elicitation_plain_option(value: &str) -> AiUserInputQuestionOptionPayload {
    AiUserInputQuestionOptionPayload {
        label: value.to_string(),
        value: value.to_string(),
        description: None,
        preview: None,
    }
}

fn elicitation_described_option(
    value: &str,
    title: &str,
    description: Option<&str>,
) -> AiUserInputQuestionOptionPayload {
    let (label, fallback_description) = elicitation_option_label_and_description(value, title)
        .unwrap_or_else(|| (title.to_string(), None));
    let description = description.map(str::to_string).or(fallback_description);

    AiUserInputQuestionOptionPayload {
        label,
        value: value.to_string(),
        description,
        preview: None,
    }
}

fn elicitation_option_label_and_description(
    value: &str,
    title: &str,
) -> Option<(String, Option<String>)> {
    for separator in [" \u{2014} ", " - "] {
        let Some(description) = title.strip_prefix(value)?.strip_prefix(separator) else {
            continue;
        };
        return Some((value.to_string(), Some(description.to_string())));
    }
    None
}

fn create_elicitation_response_from_user_input(
    action: Option<&str>,
    answers: HashMap<String, Vec<String>>,
    fields: &HashMap<String, ElicitationFieldSpec>,
) -> Result<CreateElicitationResponse, String> {
    match action.unwrap_or(if answers.is_empty() {
        "cancel"
    } else {
        "accept"
    }) {
        "cancel" => return Ok(CreateElicitationResponse::new(ElicitationAction::Cancel)),
        "decline" | "skip" => {
            return Ok(CreateElicitationResponse::new(ElicitationAction::Decline));
        }
        "accept" => {}
        other => return Err(format!("Unsupported user input action: {other}")),
    }

    let mut content = BTreeMap::new();
    for (id, values) in answers {
        let Some(field) = fields.get(&id) else {
            continue;
        };
        if let Some(value) = elicitation_content_value_from_answers(&values, field) {
            content.insert(id, value);
        }
    }
    Ok(CreateElicitationResponse::new(ElicitationAction::Accept(
        ElicitationAcceptAction::new().content(content),
    )))
}

fn cancel_user_input_waiters_matching(
    waiters: &Arc<Mutex<HashMap<String, ElicitationWaiter>>>,
    matches_waiter: impl Fn(&ElicitationWaiter) -> bool,
) {
    let waiters_to_cancel = waiters
        .lock()
        .map(|mut waiters| {
            let request_ids = waiters
                .iter()
                .filter(|(_, waiter)| matches_waiter(waiter))
                .map(|(request_id, _)| request_id.clone())
                .collect::<Vec<_>>();
            request_ids
                .into_iter()
                .filter_map(|request_id| waiters.remove(&request_id))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    for waiter in waiters_to_cancel {
        let _ = waiter
            .response_tx
            .send(CreateElicitationResponse::new(ElicitationAction::Cancel));
    }
}

fn cancel_url_elicitation_waiters_matching(
    waiters: &Arc<Mutex<HashMap<String, UrlElicitationWaiter>>>,
    matches_waiter: impl Fn(&UrlElicitationWaiter) -> bool,
) {
    let waiters_to_cancel = waiters
        .lock()
        .map(|mut waiters| {
            let request_ids = waiters
                .iter()
                .filter(|(_, waiter)| matches_waiter(waiter))
                .map(|(request_id, _)| request_id.clone())
                .collect::<Vec<_>>();
            request_ids
                .into_iter()
                .filter_map(|request_id| waiters.remove(&request_id))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    for waiter in waiters_to_cancel {
        let _ = waiter
            .response_tx
            .send(CreateElicitationResponse::new(ElicitationAction::Cancel));
    }
}

fn create_url_elicitation_response(action: &str) -> Result<CreateElicitationResponse, String> {
    match action {
        "complete" | "done" | "accept" => Ok(CreateElicitationResponse::new(
            ElicitationAction::Accept(ElicitationAcceptAction::new()),
        )),
        "cancel" => Ok(CreateElicitationResponse::new(ElicitationAction::Cancel)),
        other => Err(format!("Unsupported URL elicitation action: {other}")),
    }
}

fn remember_completed_url_elicitation(
    completed_url_elicitations: &Arc<Mutex<VecDeque<String>>>,
    request_id: String,
) {
    if let Ok(mut completed_requests) = completed_url_elicitations.lock() {
        completed_requests.retain(|known_request_id| known_request_id != &request_id);
        if completed_requests.len() >= MAX_COMPLETED_URL_ELICITATION_IDS {
            completed_requests.pop_front();
        }
        completed_requests.push_back(request_id);
    }
}

fn safe_http_url(raw_url: &str) -> Option<String> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_whitespace) {
        return None;
    }
    let Ok(parsed) = reqwest::Url::parse(trimmed) else {
        return None;
    };
    (matches!(parsed.scheme(), "http" | "https") && parsed.host_str().is_some())
        .then(|| parsed.to_string())
}

fn elicitation_content_value_from_answers(
    values: &[String],
    field: &ElicitationFieldSpec,
) -> Option<ElicitationContentValue> {
    match field.kind {
        ElicitationFieldKind::StringArray => {
            let mapped = values
                .iter()
                .map(|value| elicitation_answer_value(value, field))
                .filter(|value| !value.trim().is_empty())
                .collect::<Vec<_>>();
            Some(ElicitationContentValue::StringArray(mapped))
        }
        ElicitationFieldKind::Boolean => values.first().map(|value| {
            let mapped = elicitation_answer_value(value, field);
            match mapped.to_ascii_lowercase().as_str() {
                "true" | "yes" | "1" => ElicitationContentValue::Boolean(true),
                "false" | "no" | "0" => ElicitationContentValue::Boolean(false),
                _ => ElicitationContentValue::String(mapped),
            }
        }),
        ElicitationFieldKind::Integer => values.first().map(|value| {
            let mapped = elicitation_answer_value(value, field);
            mapped
                .parse::<i64>()
                .map(ElicitationContentValue::Integer)
                .unwrap_or(ElicitationContentValue::String(mapped))
        }),
        ElicitationFieldKind::Number => values.first().map(|value| {
            let mapped = elicitation_answer_value(value, field);
            mapped
                .parse::<f64>()
                .map(ElicitationContentValue::Number)
                .unwrap_or(ElicitationContentValue::String(mapped))
        }),
        ElicitationFieldKind::String => values
            .first()
            .map(|value| ElicitationContentValue::String(elicitation_answer_value(value, field))),
    }
}

fn elicitation_answer_value(value: &str, field: &ElicitationFieldSpec) -> String {
    field
        .option_values_by_label
        .get(value)
        .cloned()
        .unwrap_or_else(|| value.to_string())
}

fn humanize_field_id(id: &str) -> String {
    let mut result = String::new();
    for (index, word) in id
        .split(['_', '-', '.'])
        .filter(|part| !part.is_empty())
        .enumerate()
    {
        if index > 0 {
            result.push(' ');
        }
        let mut chars = word.chars();
        if let Some(first) = chars.next() {
            result.extend(first.to_uppercase());
            result.push_str(chars.as_str());
        }
    }
    if result.is_empty() {
        id.to_string()
    } else {
        result
    }
}

fn map_available_commands_update(
    session_id: &str,
    update: AvailableCommandsUpdate,
) -> neverwrite_ai::AiAvailableCommandsPayload {
    neverwrite_ai::AiAvailableCommandsPayload {
        session_id: session_id.to_string(),
        commands: update
            .available_commands
            .into_iter()
            .map(map_available_command)
            .collect(),
    }
}

fn map_available_command(command: AvailableCommand) -> neverwrite_ai::AiAvailableCommandPayload {
    let name = command.name.trim_start_matches('/').to_string();
    let label = format!("/{name}");
    let has_input = matches!(command.input, Some(AvailableCommandInput::Unstructured(_)));
    neverwrite_ai::AiAvailableCommandPayload {
        id: name.clone(),
        label: label.clone(),
        description: command.description,
        insert_text: if has_input {
            format!("{label} ")
        } else {
            label
        },
    }
}

fn plan_entry_priority_label(priority: &PlanEntryPriority) -> &'static str {
    match priority {
        PlanEntryPriority::High => "high",
        PlanEntryPriority::Medium => "medium",
        PlanEntryPriority::Low => "low",
        _ => "medium",
    }
}

fn plan_entry_status_label(status: &PlanEntryStatus) -> &'static str {
    match status {
        PlanEntryStatus::Pending => "pending",
        PlanEntryStatus::InProgress => "in_progress",
        PlanEntryStatus::Completed => "completed",
        _ => "pending",
    }
}

fn merged_session_notification_meta(args: &SessionNotification) -> Option<Meta> {
    let mut merged = args.meta.clone().unwrap_or_default();
    if let Some(update_meta) = session_update_meta(&args.update) {
        for (key, value) in update_meta {
            merged.insert(key.clone(), value.clone());
        }
    }

    (!merged.is_empty()).then_some(merged)
}

fn session_update_meta(update: &SessionUpdate) -> Option<&Meta> {
    match update {
        SessionUpdate::UserMessageChunk(chunk)
        | SessionUpdate::AgentMessageChunk(chunk)
        | SessionUpdate::AgentThoughtChunk(chunk) => chunk.meta.as_ref(),
        SessionUpdate::ToolCall(tool_call) => tool_call.meta.as_ref(),
        SessionUpdate::ToolCallUpdate(update) => update.meta.as_ref(),
        SessionUpdate::Plan(plan) => plan.meta.as_ref(),
        SessionUpdate::CurrentModeUpdate(update) => update.meta.as_ref(),
        SessionUpdate::ConfigOptionUpdate(update) => update.meta.as_ref(),
        SessionUpdate::SessionInfoUpdate(update) => update.meta.as_ref(),
        _ => None,
    }
}

fn tool_call_with_merged_meta(mut tool_call: ToolCall, meta: Option<&Meta>) -> ToolCall {
    if let Some(meta) = meta {
        tool_call.meta = Some(meta.clone());
    }
    tool_call
}

fn tool_call_update_with_merged_meta(
    mut update: ToolCallUpdate,
    meta: Option<&Meta>,
) -> ToolCallUpdate {
    if let Some(meta) = meta {
        update.meta = Some(meta.clone());
    }
    update
}

fn meta_string(meta: &Meta, key: &str) -> Option<String> {
    meta.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToString::to_string)
}

fn meta_thread_identity(meta: &Meta, thread_key: &str, session_key: &str) -> Option<String> {
    meta_string(meta, thread_key).or_else(|| meta_string(meta, session_key))
}

fn codex_acp_agent_status_is_terminal(meta: &Meta) -> Option<bool> {
    meta.get(CODEX_ACP_AGENT_STATUS_KEY)
        .and_then(codex_acp_agent_status_value_is_terminal)
}

fn codex_acp_agent_status_value_is_terminal(value: &Value) -> Option<bool> {
    if let Some(status) = value.as_str() {
        return Some(matches!(
            status,
            "completed" | "failed" | "errored" | "shutdown" | "cancelled" | "not_found"
        ));
    }

    let object = value.as_object()?;
    if object.keys().any(|key| {
        matches!(
            key.as_str(),
            "completed" | "failed" | "errored" | "shutdown" | "cancelled" | "not_found"
        )
    }) {
        return Some(true);
    }
    if object.keys().any(|key| {
        matches!(
            key.as_str(),
            "starting" | "pending_init" | "running" | "waiting" | "interrupted"
        )
    }) {
        return Some(false);
    }
    None
}

fn acp_event_type(meta: &Meta) -> Option<&str> {
    meta.get(ACP_STATUS_EVENT_TYPE_KEY)
        .or_else(|| meta.get(CODEX_ACP_EVENT_TYPE_KEY))
        .and_then(Value::as_str)
}

fn map_image_generation_event(
    session_id: &str,
    tool_call: &ToolCall,
) -> Option<AiImageGenerationPayload> {
    let meta = tool_call.meta.as_ref()?;
    let event_type = acp_event_type(meta)?;
    if event_type != ACP_IMAGE_GENERATION_EVENT_TYPE {
        return None;
    }

    let raw = tool_call.raw_input.as_ref();
    let status =
        raw_string_field(raw, &["status"]).unwrap_or_else(|| tool_status_label(&tool_call.status));
    let path = raw_string_field(raw, &["path", "saved_path"]);
    let result = raw_string_field(raw, &["result"]);
    let revised_prompt = raw_string_field(raw, &["revised_prompt"]);
    let explicit_error = raw_string_field(raw, &["error"]);
    let error = explicit_error.or_else(|| {
        if status == "failed" || tool_call.status == ToolCallStatus::Failed {
            result.clone()
        } else {
            None
        }
    });

    Some(AiImageGenerationPayload {
        session_id: session_id.to_string(),
        image_id: tool_call.tool_call_id.0.to_string(),
        status,
        title: tool_call.title.clone(),
        mime_type: path.as_deref().and_then(image_mime_type_from_path),
        path,
        revised_prompt,
        result,
        file_id: raw_string_field(raw, &["fileId"]),
        error,
    })
}

fn map_legacy_image_generation_status_event(
    session_id: &str,
    tool_call: &ToolCall,
) -> Option<AiImageGenerationPayload> {
    let meta = tool_call.meta.as_ref()?;
    let event_type = acp_event_type(meta)?;
    if event_type != "status" || tool_call.title != "Generating image" {
        return None;
    }

    let detail = summarize_tool_content(tool_call);
    let path = detail
        .as_deref()
        .filter(|value| is_generated_image_artifact_path(value))
        .map(ToString::to_string);
    let status = tool_status_label(&tool_call.status);
    let failed = status == "failed" || tool_call.status == ToolCallStatus::Failed;

    Some(AiImageGenerationPayload {
        session_id: session_id.to_string(),
        image_id: tool_call.tool_call_id.0.to_string(),
        status: status.clone(),
        title: if failed {
            "Image generation failed".to_string()
        } else if status == "completed" {
            "Generated image".to_string()
        } else {
            tool_call.title.clone()
        },
        mime_type: path.as_deref().and_then(image_mime_type_from_path),
        path,
        revised_prompt: None,
        file_id: None,
        result: detail.filter(|_| failed),
        error: failed.then(|| "Image generation failed".to_string()),
    })
}

fn map_status_event(
    session_id: &str,
    tool_call: &ToolCall,
    tool_action: Option<AiToolActivityActionPayload>,
) -> Option<AiStatusEventPayload> {
    let meta = tool_call.meta.as_ref()?;
    let event_type = acp_event_type(meta)?;
    if event_type != "status" {
        return None;
    }

    Some(AiStatusEventPayload {
        session_id: session_id.to_string(),
        event_id: tool_call.tool_call_id.0.to_string(),
        kind: meta
            .get(ACP_STATUS_KIND_KEY)
            .and_then(|value| value.as_str())
            .unwrap_or("status")
            .to_string(),
        status: tool_status_label(&tool_call.status),
        title: tool_call.title.clone(),
        started_at_ms: activity_started_at_ms(Some(meta)),
        detail: summarize_tool_content(tool_call),
        emphasis: meta
            .get(ACP_STATUS_EMPHASIS_KEY)
            .and_then(|value| value.as_str())
            .unwrap_or("info")
            .to_string(),
        tool_action,
    })
}

fn activity_started_at_ms(meta: Option<&Meta>) -> Option<i64> {
    meta.and_then(|meta| meta.get(NEVERWRITE_ACTIVITY_STARTED_AT_MS_KEY))
        .and_then(Value::as_i64)
        .filter(|value| *value > 0)
}

fn is_suppressed_status_title(title: &str) -> bool {
    matches!(title.trim(), "Preparing input" | "Drafting response")
}

fn is_internal_status_activity_id(tool_call_id: &str) -> bool {
    tool_call_id.starts_with(NEVERWRITE_STATUS_EVENT_ID_PREFIX)
        && !tool_call_id.starts_with(NEVERWRITE_STATUS_TURN_EVENT_ID_PREFIX)
}

fn should_suppress_status_tool_call(tool_call: &ToolCall) -> bool {
    if !is_suppressed_status_title(&tool_call.title) {
        return false;
    }

    is_internal_status_activity_id(&tool_call.tool_call_id.0)
        || tool_call
            .meta
            .as_ref()
            .and_then(acp_event_type)
            .is_some_and(|event_type| event_type == "status")
}

fn should_suppress_status_tool_call_update(update: &ToolCallUpdate) -> bool {
    let Some(title) = update.fields.title.as_deref() else {
        return false;
    };
    if !is_suppressed_status_title(title) {
        return false;
    }

    is_internal_status_activity_id(&update.tool_call_id.0)
        || update
            .meta
            .as_ref()
            .and_then(acp_event_type)
            .is_some_and(|event_type| event_type == "status")
}

fn tool_call_update_is_terminal(update: &ToolCallUpdate) -> bool {
    matches!(
        update.fields.status.as_ref(),
        Some(ToolCallStatus::Completed | ToolCallStatus::Failed)
    )
}

fn raw_string_field(raw: Option<&Value>, keys: &[&str]) -> Option<String> {
    let raw = raw?;
    keys.iter()
        .find_map(|key| raw.get(*key).and_then(Value::as_str))
        .map(ToString::to_string)
}

fn image_mime_type_from_path(path: &str) -> Option<String> {
    match Path::new(path)
        .extension()?
        .to_string_lossy()
        .to_ascii_lowercase()
        .as_str()
    {
        "png" => Some("image/png".to_string()),
        "jpg" | "jpeg" | "jpe" | "jfif" => Some("image/jpeg".to_string()),
        "gif" => Some("image/gif".to_string()),
        "webp" => Some("image/webp".to_string()),
        "avif" => Some("image/avif".to_string()),
        "bmp" => Some("image/bmp".to_string()),
        _ => None,
    }
}

fn normalize_path_for_generated_image_check(path: &str) -> String {
    path.strip_prefix("file://")
        .unwrap_or(path)
        .replace('\\', "/")
}

fn is_generated_image_artifact_path(path: &str) -> bool {
    if image_mime_type_from_path(path).is_none() {
        return false;
    }

    let normalized = normalize_path_for_generated_image_check(path);
    if normalized.contains("/.codex/generated_images/") {
        return true;
    }

    if let Ok(codex_home) = std::env::var("CODEX_HOME") {
        let codex_generated_images = Path::new(&codex_home).join("generated_images");
        let normalized_root =
            normalize_path_for_generated_image_check(&codex_generated_images.display().to_string());
        return normalized.starts_with(&format!("{normalized_root}/"));
    }

    false
}

fn summarize_tool_content(tool_call: &ToolCall) -> Option<String> {
    tool_call
        .content
        .iter()
        .find_map(|item| match item {
            ToolCallContent::Content(content) => match &content.content {
                ContentBlock::Text(text) => Some(text.text.clone()),
                _ => None,
            },
            _ => None,
        })
        .or_else(|| {
            tool_call.content.iter().find_map(|item| match item {
                ToolCallContent::Diff(diff) => Some(format!("Updated {}", diff.path.display())),
                _ => None,
            })
        })
        .or_else(|| {
            tool_call
                .content
                .iter()
                .any(|item| matches!(item, ToolCallContent::Terminal(_)))
                .then(|| "Terminal output available.".to_string())
        })
}

fn terminal_output_from_meta(meta: &Meta) -> Option<String> {
    meta.get("terminal_output")
        .and_then(|value| value.as_object())
        .and_then(|object| object.get("data"))
        .and_then(|value| value.as_str())
        .map(ToString::to_string)
}

fn terminal_exit_from_meta(meta: &Meta) -> Option<TerminalExitMeta> {
    let object = meta.get("terminal_exit")?.as_object()?;
    let exit_code = object.get("exit_code").and_then(|value| value.as_i64());
    let signal = object
        .get("signal")
        .and_then(|value| value.as_str())
        .map(ToString::to_string);
    Some(TerminalExitMeta { exit_code, signal })
}

fn trim_terminal_buffer(buffer: &mut String) {
    if buffer.len() <= MAX_TERMINAL_SUMMARY_CHARS {
        return;
    }

    let keep_from = buffer.len().saturating_sub(MAX_TERMINAL_SUMMARY_CHARS);
    let trimmed = buffer
        .get(keep_from..)
        .unwrap_or(buffer.as_str())
        .to_string();
    *buffer = format!("...[truncated]\n{trimmed}");
}

fn format_terminal_summary(output: &str, exit: Option<&TerminalExitMeta>) -> String {
    let mut summary = output.trim_end_matches('\0').to_string();
    if let Some(exit) = exit {
        let suffix = format_terminal_exit_only(exit);
        if !summary.is_empty() {
            summary.push_str("\n\n");
        }
        summary.push_str(&suffix);
    }
    summary
}

fn format_terminal_exit_only(exit: &TerminalExitMeta) -> String {
    match (exit.exit_code, exit.signal.as_deref()) {
        (Some(code), Some(signal)) => format!("[process exited: code {code}, signal {signal}]"),
        (Some(code), None) => format!("[process exited: code {code}]"),
        (None, Some(signal)) => format!("[process exited: signal {signal}]"),
        (None, None) => "[process exited]".to_string(),
    }
}

fn call_state_key(session_id: &str, tool_call_id: &str) -> String {
    format!("{session_id}::{tool_call_id}")
}

fn tool_kind_label(kind: &ToolKind) -> String {
    match kind {
        ToolKind::Read => "read",
        ToolKind::Edit => "edit",
        ToolKind::Delete => "delete",
        ToolKind::Move => "move",
        ToolKind::Search => "search",
        ToolKind::Execute => "execute",
        ToolKind::Think => "think",
        ToolKind::Fetch => "fetch",
        ToolKind::SwitchMode => "switch_mode",
        ToolKind::Other => "other",
        _ => "other",
    }
    .to_string()
}

fn tool_status_label(status: &ToolCallStatus) -> String {
    match status {
        ToolCallStatus::Pending => "pending",
        ToolCallStatus::InProgress => "in_progress",
        ToolCallStatus::Completed => "completed",
        ToolCallStatus::Failed => "failed",
        _ => "other",
    }
    .to_string()
}

fn strip_effort_suffix(value: &str) -> &str {
    for effort in EFFORT_LEVELS {
        if let Some(base) = value.strip_suffix(&format!("/{effort}")) {
            return base;
        }
        if let Some(base) = value.strip_suffix(&format!(" ({effort})")) {
            return base;
        }
        if let Some(base) = value.strip_suffix(&format!("-{effort}")) {
            return base;
        }
    }
    value
}

const EFFORT_LEVELS: &[&str] = &["minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

fn extract_effort(value: &str) -> Option<&str> {
    let suffix = value.rsplit('/').next()?;
    EFFORT_LEVELS
        .iter()
        .find(|effort| **effort == suffix)
        .copied()
}

fn reasoning_effort_label(effort: &str) -> String {
    match effort {
        "xhigh" => "Extra High".to_string(),
        "max" => "Maximum".to_string(),
        "ultra" => "Ultra".to_string(),
        _ => {
            let mut chars = effort.chars();
            match chars.next() {
                Some(first) => format!("{}{}", first.to_ascii_uppercase(), chars.as_str()),
                None => String::new(),
            }
        }
    }
}

#[cfg(test)]
fn runtime_descriptors() -> Vec<AiRuntimeDescriptor> {
    RUNTIME_CATALOG
        .definitions()
        .map(runtime_descriptor)
        .collect()
}

fn runtime_descriptors_with_custom(
    custom_runtimes: &[neverwrite_ai::custom_runtimes::CustomAcpRuntimeDefinition],
) -> Vec<AiRuntimeDescriptor> {
    RUNTIME_CATALOG
        .with_custom(custom_runtimes)
        .definitions()
        .map(runtime_descriptor)
        .collect()
}

fn runtime_descriptor(definition: RuntimeDefinition<'_>) -> AiRuntimeDescriptor {
    let runtime_id = definition.id();
    let models = default_models(runtime_id);
    let modes = default_modes_for_runtime_descriptor(runtime_id);
    let mut capabilities = vec!["create_session".to_string()];
    if !definition.is_custom() {
        capabilities.extend(["prompt_queueing".to_string(), "user_input".to_string()]);
    }
    if definition.supports_native_resume() {
        capabilities.push("resume_session".to_string());
    }
    let descriptor = AiRuntimeDescriptor {
        runtime: AiRuntimeOption {
            id: runtime_id.to_string(),
            name: definition.name().to_string(),
            description: definition.description().to_string(),
            capabilities,
        },
        config_options: default_config_options(runtime_id, &models, &modes),
        models,
        modes,
    };
    if definition.is_custom() {
        descriptor
    } else {
        descriptor.with_auth_capabilities(auth_method_ids(runtime_id))
    }
}

fn runtime_supports_native_resume(runtime_id: &str) -> bool {
    RUNTIME_CATALOG
        .definition(runtime_id)
        .map(|definition| definition.supports_native_resume())
        .unwrap_or(false)
}

fn runtime_supports_remote_mode_change(runtime_id: &str) -> bool {
    runtime_id != GROK_RUNTIME_ID
}

trait RuntimeDescriptorAuthTags {
    fn with_auth_capabilities(self, auth_methods: Vec<&str>) -> Self;
}

impl RuntimeDescriptorAuthTags for AiRuntimeDescriptor {
    fn with_auth_capabilities(mut self, auth_methods: Vec<&str>) -> Self {
        self.runtime
            .capabilities
            .extend(auth_methods.into_iter().map(ToString::to_string));
        self
    }
}

fn default_models(runtime_id: &str) -> Vec<AiModelOption> {
    if runtime_id == GROK_RUNTIME_ID {
        return Vec::new();
    }

    vec![AiModelOption {
        id: "auto".to_string(),
        runtime_id: runtime_id.to_string(),
        name: "Auto".to_string(),
        description: "Use the runtime default model.".to_string(),
        agent_type: None,
    }]
}

fn default_modes(runtime_id: &str) -> Vec<AiModeOption> {
    vec![
        AiModeOption {
            id: "default".to_string(),
            runtime_id: runtime_id.to_string(),
            name: "Default".to_string(),
            description: "Balanced assistance with normal approval behavior.".to_string(),
            disabled: false,
        },
        AiModeOption {
            id: "review".to_string(),
            runtime_id: runtime_id.to_string(),
            name: "Review".to_string(),
            description: "Focus on inspecting proposed changes before editing.".to_string(),
            disabled: false,
        },
    ]
}

fn default_modes_for_acp_session(runtime_id: &str) -> Vec<AiModeOption> {
    if runtime_id == GROK_RUNTIME_ID {
        Vec::new()
    } else {
        default_modes(runtime_id)
    }
}

fn default_modes_for_runtime_descriptor(runtime_id: &str) -> Vec<AiModeOption> {
    if runtime_id == GROK_RUNTIME_ID {
        Vec::new()
    } else {
        default_modes(runtime_id)
    }
}

fn default_mode_id_for_runtime(runtime_id: &str) -> Option<String> {
    (runtime_id != GROK_RUNTIME_ID).then(|| "default".to_string())
}

fn default_config_options(
    runtime_id: &str,
    models: &[AiModelOption],
    modes: &[AiModeOption],
) -> Vec<AiConfigOption> {
    let mut options = Vec::new();

    if !models.is_empty() {
        options.push(AiConfigOption {
            id: "model".to_string(),
            runtime_id: runtime_id.to_string(),
            category: AiConfigOptionCategory::Model,
            label: "Model".to_string(),
            description: Some("Runtime model selection.".to_string()),
            kind: "select".to_string(),
            value: models
                .first()
                .map(|model| model.id.clone())
                .unwrap_or_else(|| "auto".to_string()),
            options: models
                .iter()
                .map(|model| AiConfigSelectOption {
                    value: model.id.clone(),
                    label: model.name.clone(),
                    description: Some(model.description.clone()),
                    agent_type: model.agent_type.clone(),
                })
                .collect(),
        });
    }

    if !modes.is_empty() {
        options.push(AiConfigOption {
            id: "mode".to_string(),
            runtime_id: runtime_id.to_string(),
            category: AiConfigOptionCategory::Mode,
            label: "Mode".to_string(),
            description: Some("Agent behavior preset.".to_string()),
            kind: "select".to_string(),
            value: modes
                .first()
                .map(|mode| mode.id.clone())
                .unwrap_or_else(|| "default".to_string()),
            options: modes
                .iter()
                .map(|mode| AiConfigSelectOption {
                    value: mode.id.clone(),
                    label: mode.name.clone(),
                    description: Some(mode.description.clone()),
                    agent_type: None,
                })
                .collect(),
        });
    }

    options
}

fn new_session(runtime_id: &str) -> Result<AiSession, String> {
    let session_id = format!(
        "electron-session-{}-{}",
        now_ms(),
        SESSION_COUNTER.fetch_add(1, Ordering::Relaxed)
    );
    new_session_with_id(runtime_id, session_id)
}

fn new_session_with_id(runtime_id: &str, session_id: String) -> Result<AiSession, String> {
    validate_runtime_id(runtime_id)?;
    let models = default_models(runtime_id);
    let modes = default_modes_for_acp_session(runtime_id);
    let config_options = default_config_options(runtime_id, &models, &modes);
    Ok(AiSession {
        session_id,
        parent_session_id: None,
        runtime_session_id: None,
        closed_at: None,
        subagent_state: None,
        subagent_stop_reason: None,
        subagent_background_count: None,
        can_cancel_subagent: false,
        title: None,
        runtime_id: runtime_id.to_string(),
        runtime_display_name: None,
        runtime_revision: None,
        runtime_launch_fingerprint: None,
        continuation_strategy: None,
        model_id: models
            .first()
            .map(|model| model.id.clone())
            .unwrap_or_else(|| "auto".to_string()),
        mode_id: modes
            .first()
            .map(|mode| mode.id.clone())
            .or_else(|| default_mode_id_for_runtime(runtime_id))
            .unwrap_or_default(),
        status: AiSessionStatus::Idle,
        efforts_by_model: HashMap::new(),
        models,
        modes,
        config_options,
        additional_roots: vec![],
        discarded_additional_roots: vec![],
    })
}

fn setup_status_for(
    runtime_id: &str,
    setup: RuntimeSetupState,
) -> Result<AiRuntimeSetupStatus, String> {
    let inherited_auth_method = inherited_auth_method_for_setup(runtime_id, &setup);
    setup_status_for_with_inherited_auth(runtime_id, setup, inherited_auth_method)
}

fn setup_status_for_with_inherited_auth(
    runtime_id: &str,
    setup: RuntimeSetupState,
    inherited_auth_method: Option<String>,
) -> Result<AiRuntimeSetupStatus, String> {
    validate_runtime_id(runtime_id)?;
    let custom_path = setup
        .custom_binary_path
        .clone()
        .and_then(normalize_optional_string);
    let resolved = resolve_acp_command(runtime_id, &setup);
    let binary_path = resolved.display;
    let adapter_ready = resolved.program.is_some();
    let pi_ready = runtime_id != PI_RUNTIME_ID || resolve_pi_cli_command().is_some();
    let binary_ready = adapter_ready && pi_ready;
    let binary_source = if binary_ready {
        resolved.source
    } else {
        AiRuntimeBinarySource::Missing
    };
    let inherited_auth_method = inherited_auth_method
        .filter(|method| inherited_auth_method_applies_to_setup(&setup, method));
    let provider_auth_ready = runtime_id == CLAUDE_RUNTIME_ID
        && matches!(
            setup.claude_provider_routing,
            Some(ClaudeProviderRouting::Vertex { .. })
        );
    let auth_ready = binary_ready
        && (setup.auth_ready || inherited_auth_method.is_some() || provider_auth_ready);
    let auth_method = setup.auth_method.or(inherited_auth_method);
    let message = if runtime_id == PI_RUNTIME_ID && adapter_ready && !pi_ready {
        Some("Install Pi with `npm install -g --ignore-scripts @earendil-works/pi-coding-agent` and ensure `pi` is available on PATH. NeverWrite bundles pi-acp, but Pi itself is user-managed.".to_string())
    } else if !binary_ready {
        setup.message
    } else if auth_ready {
        None
    } else if runtime_id == OPENCODE_RUNTIME_ID && auth_method.as_deref() == Some("opencode-login")
    {
        Some(OPENCODE_AUTH_UNVERIFIED_MESSAGE.to_string())
    } else {
        setup.message
    };

    Ok(AiRuntimeSetupStatus {
        runtime_id: runtime_id.to_string(),
        binary_ready,
        binary_path,
        binary_source,
        has_custom_binary_path: custom_path.is_some(),
        auth_ready,
        auth_method,
        auth_methods: auth_methods(runtime_id),
        claude_provider_routing: setup
            .claude_provider_routing
            .as_ref()
            .map(AiClaudeProviderRouting::from),
        has_gateway_config: setup.has_gateway_config,
        has_gateway_url: setup.has_gateway_url,
        onboarding_required: !binary_ready || !auth_ready,
        message,
    })
}

fn inherited_auth_method_applies_to_setup(
    setup: &RuntimeSetupState,
    inherited_method: &str,
) -> bool {
    if inherited_method == "xai-api-key" && grok_inherited_xai_api_key_marked_invalid(setup) {
        return false;
    }

    !matches!(
        setup.auth_method.as_deref(),
        Some(selected_method)
            if is_local_auth_method(selected_method)
                && selected_method != inherited_method
                && !auth_method_has_local_config(setup, selected_method)
    )
}

fn runtime_setup_load_error(error: String) -> String {
    format!("{RUNTIME_SETUP_LOAD_ERROR_MESSAGE} Details: {error}")
}

fn setup_load_error_status_for(
    runtime_id: &str,
    message: String,
) -> Result<AiRuntimeSetupStatus, String> {
    let visible_message = message.clone();
    let mut setup = RuntimeSetupState {
        suppress_persisted_auth: true,
        message: Some(message),
        ..RuntimeSetupState::default()
    };
    refresh_runtime_setup_flags(runtime_id, &mut setup);
    let mut status = setup_status_for(runtime_id, setup)?;
    status.auth_ready = false;
    status.auth_method = None;
    status.onboarding_required = true;
    status.message = Some(visible_message);
    Ok(status)
}

fn runtime_auth_diagnostics(runtime_id: &str) -> Value {
    if runtime_id != OPENCODE_RUNTIME_ID {
        return Value::Null;
    }

    let env = opencode_env_auth_keys()
        .iter()
        .map(|key| ((*key).to_string(), json!(env_secret_present(key))))
        .collect::<serde_json::Map<_, _>>();
    let auth_store = home_dir()
        .map(|home| {
            opencode_auth_file_candidates(&home)
                .into_iter()
                .map(|path| {
                    json!({
                        "path": path.display().to_string(),
                        "status": opencode_auth_file_status(&path),
                    })
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();

    json!({
        "environment": env,
        "auth_store": auth_store,
    })
}

fn custom_acp_process_spec(launch: CustomAcpLaunchSnapshot, cwd: PathBuf) -> AcpProcessSpec {
    AcpProcessSpec {
        program: launch.program.clone(),
        args: launch.args.clone(),
        protocol: AcpProtocol::V1,
        cwd,
        env: launch.env.clone().into_iter().collect(),
        runtime_id: launch.runtime_id.clone(),
        environment_policy: ProcessEnvironmentPolicy::Isolated,
        product_profile: RuntimeProductProfile::Conservative,
        custom_launch: Some(launch),
        auth_method: None,
        auth_handshake: None,
        claude_provider_routing: ClaudeProviderProcessRouting::Inherit,
    }
}

fn acp_process_spec(
    runtime_id: &str,
    setup: &RuntimeSetupState,
    cwd: PathBuf,
) -> Result<AcpProcessSpec, String> {
    let definition = RUNTIME_CATALOG
        .definition(runtime_id)
        .ok_or_else(|| format!("Unsupported AI runtime: {runtime_id}"))?;
    let resolved = resolve_acp_command(runtime_id, setup);
    let program = resolved.program.ok_or_else(|| {
        format!(
            "No {} runtime binary is configured.",
            runtime_name(runtime_id)
        )
    })?;
    let claude_provider_routing = claude_provider_process_routing(runtime_id, setup)?;
    let mut env = setup.env.clone();
    if runtime_id == PI_RUNTIME_ID && !env.contains_key("PI_ACP_PI_COMMAND") {
        let pi = resolve_pi_cli_command().ok_or_else(|| {
            "Pi is not installed. Run `npm install -g --ignore-scripts @earendil-works/pi-coding-agent` and ensure `pi` is available on PATH."
                .to_string()
        })?;
        env.insert("PI_ACP_PI_COMMAND".to_string(), pi.display().to_string());
    }
    for key in secret_env_keys_for_runtime(runtime_id) {
        let inherited_secret_should_win = env_secret_present(key)
            && !setup_secret_env_overrides_inherited(runtime_id, setup, key);
        if inherited_secret_should_win {
            env.remove(*key);
        }
    }
    if runtime_id == GROK_RUNTIME_ID && grok_inherited_xai_api_key_marked_invalid(setup) {
        env.insert("XAI_API_KEY".to_string(), String::new());
    }
    let auth_method = effective_auth_method_for_acp_process_spec(runtime_id, setup);
    if runtime_id == CLAUDE_RUNTIME_ID
        && matches!(
            &claude_provider_routing,
            ClaudeProviderProcessRouting::Inherit
        )
        && matches!(
            effective_claude_provider_routing(setup),
            ClaudeProviderRouting::Bedrock { .. }
        )
    {
        env.insert("CLAUDE_CODE_USE_BEDROCK".to_string(), "1".to_string());
        env.entry("AWS_BEARER_TOKEN_BEDROCK".to_string())
            .or_default();
    }
    if !matches!(
        &claude_provider_routing,
        ClaudeProviderProcessRouting::Inherit
    ) {
        for key in CLAUDE_PROVIDER_ROUTING_ENV_KEYS {
            env.remove(*key);
        }
    }
    Ok(AcpProcessSpec {
        program,
        args: resolved.args,
        protocol: resolved.protocol,
        cwd,
        env,
        runtime_id: runtime_id.to_string(),
        environment_policy: definition.process_environment_policy(),
        product_profile: definition.product_profile(),
        custom_launch: None,
        auth_method,
        auth_handshake: acp_auth_handshake_for_runtime(runtime_id),
        claude_provider_routing,
    })
}

fn setup_secret_env_overrides_inherited(
    runtime_id: &str,
    setup: &RuntimeSetupState,
    env_key: &str,
) -> bool {
    runtime_id == GROK_RUNTIME_ID
        && env_key == "XAI_API_KEY"
        && setup.auth_method.as_deref() == Some("xai-api-key")
        && setup.auth_ready
        && auth_method_has_local_config(setup, "xai-api-key")
}

fn effective_auth_method_for_acp_process_spec(
    runtime_id: &str,
    setup: &RuntimeSetupState,
) -> Option<String> {
    if runtime_id == GROK_RUNTIME_ID && grok_inherited_xai_api_key_marked_invalid(setup) {
        return None;
    }

    let inherited_auth_method = inherited_auth_method_for_setup(runtime_id, setup)
        .filter(|method| inherited_auth_method_applies_to_setup(setup, method));
    if let Some(selected_method) = setup.auth_method.as_deref() {
        if is_persistable_external_auth_method(runtime_id, selected_method) && !setup.auth_ready {
            return inherited_auth_method.or_else(|| setup.auth_method.clone());
        }
    }
    setup.auth_method.clone().or(inherited_auth_method)
}

fn acp_auth_handshake_for_runtime(runtime_id: &str) -> Option<AcpAuthHandshake> {
    if runtime_id == GROK_RUNTIME_ID {
        return Some(AcpAuthHandshake {
            env_method_id: "xai.api_key",
            external_method_id: "cached_token",
            meta: Some(grok_acp_auth_meta()),
        });
    }
    None
}

fn grok_acp_auth_meta() -> Meta {
    Meta::from_iter([("headless".to_string(), json!(true))])
}

#[derive(Debug)]
struct ResolvedAcpCommand {
    program: Option<PathBuf>,
    args: Vec<String>,
    protocol: AcpProtocol,
    display: Option<String>,
    source: AiRuntimeBinarySource,
}

fn resolve_acp_command(runtime_id: &str, setup: &RuntimeSetupState) -> ResolvedAcpCommand {
    with_runtime_args(runtime_id, resolve_base_acp_command(runtime_id, setup))
}

fn resolve_base_acp_command(runtime_id: &str, setup: &RuntimeSetupState) -> ResolvedAcpCommand {
    if let Some(raw) = std::env::var_os(runtime_bin_env_var(runtime_id)) {
        let resolved =
            resolve_command_candidate(&raw.to_string_lossy(), AiRuntimeBinarySource::Env);
        if resolved.display.is_some() {
            return resolved;
        }
    }

    if let Some(raw) = setup.custom_binary_path.as_deref() {
        let resolved = resolve_command_candidate(raw, AiRuntimeBinarySource::Custom);
        if resolved.display.is_some() {
            return resolved;
        }
    }

    if let Some(resolved) = resolve_packaged_acp_command(runtime_id) {
        return resolved;
    }

    if runtime_id == CODEX_RUNTIME_ID {
        if let Some(entry) = claude_dependency_target(std::env::consts::OS, std::env::consts::ARCH)
            .map(|target| {
                PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                    .join("../.cache/codex-runtime")
                    .join(target)
                    .join("dist/index.js")
            })
            .filter(|entry| entry.is_file())
        {
            return codex_node_command(PathBuf::from("node"), entry, AiRuntimeBinarySource::Vendor);
        }
    }

    if runtime_id == CLAUDE_RUNTIME_ID {
        if let Some(entry) = claude_dependency_entry_path()
            .filter(|entry| entry.is_file() && claude_runtime_dependencies_ready(entry))
        {
            return ResolvedAcpCommand {
                display: Some(entry.display().to_string()),
                program: Some(PathBuf::from("node")),
                args: vec![entry.display().to_string()],
                // Keep the serialized local-runtime source compatible with saved UI state.
                protocol: AcpProtocol::V1,
                source: AiRuntimeBinarySource::Vendor,
            };
        }
    }

    if runtime_id == PI_RUNTIME_ID {
        if let Some(entry) = pi_dependency_entry_path()
            .filter(|entry| entry.is_file() && pi_runtime_dependencies_ready(entry))
        {
            return ResolvedAcpCommand {
                display: Some(entry.display().to_string()),
                program: Some(PathBuf::from("node")),
                args: vec![entry.display().to_string()],
                protocol: AcpProtocol::V1,
                source: AiRuntimeBinarySource::Vendor,
            };
        }
    }

    if let Some(path) = find_program_on_path(default_executable_name(runtime_id)) {
        return ResolvedAcpCommand {
            display: Some(path.display().to_string()),
            program: Some(path),
            args: Vec::new(),
            protocol: AcpProtocol::V1,
            source: AiRuntimeBinarySource::Env,
        };
    }

    if let Some(path) = resolve_known_runtime_fallback(runtime_id) {
        return ResolvedAcpCommand {
            display: Some(path.display().to_string()),
            program: Some(path),
            args: Vec::new(),
            protocol: AcpProtocol::V1,
            source: AiRuntimeBinarySource::Env,
        };
    }

    ResolvedAcpCommand {
        program: None,
        args: Vec::new(),
        display: setup
            .custom_binary_path
            .clone()
            .or_else(|| Some(default_executable_name(runtime_id).to_string())),
        protocol: AcpProtocol::V1,
        source: AiRuntimeBinarySource::Missing,
    }
}

fn codex_node_command(
    node: PathBuf,
    entry: PathBuf,
    source: AiRuntimeBinarySource,
) -> ResolvedAcpCommand {
    ResolvedAcpCommand {
        display: Some(entry.display().to_string()),
        program: Some(node),
        args: vec![entry.display().to_string()],
        protocol: AcpProtocol::V2,
        source,
    }
}

fn resolve_packaged_acp_command(runtime_id: &str) -> Option<ResolvedAcpCommand> {
    let resource_dir = acp_resource_dir()?;
    match runtime_id {
        CODEX_RUNTIME_ID => {
            let entry = resource_dir.join("embedded/codex-acp/dist/index.js");
            let node = resource_dir
                .join("embedded/node/bin")
                .join(runtime_binary_name("node"));
            if entry.is_file() && node.is_file() {
                return Some(codex_node_command(
                    node,
                    entry,
                    AiRuntimeBinarySource::Bundled,
                ));
            }
            None
        }
        CLAUDE_RUNTIME_ID => {
            let node = resource_dir
                .join("embedded")
                .join("node")
                .join("bin")
                .join(runtime_binary_name("node"));
            let entry = resource_dir
                .join("embedded")
                .join("claude-agent-acp")
                .join("dist")
                .join("index.js");
            if node.is_file() && entry.is_file() && claude_runtime_dependencies_ready(&entry) {
                return Some(ResolvedAcpCommand {
                    display: Some(entry.display().to_string()),
                    program: Some(node),
                    args: vec![entry.display().to_string()],
                    protocol: AcpProtocol::V1,
                    source: AiRuntimeBinarySource::Bundled,
                });
            }

            let binary = resource_dir
                .join("binaries")
                .join(runtime_binary_name("claude-agent-acp"));
            binary.is_file().then(|| ResolvedAcpCommand {
                display: Some(binary.display().to_string()),
                program: Some(binary),
                args: Vec::new(),
                protocol: AcpProtocol::V1,
                source: AiRuntimeBinarySource::Bundled,
            })
        }
        PI_RUNTIME_ID => {
            let node = resource_dir
                .join("embedded")
                .join("node")
                .join("bin")
                .join(runtime_binary_name("node"));
            let entry = resource_dir
                .join("embedded")
                .join("pi-acp")
                .join("dist")
                .join("index.js");
            (node.is_file() && entry.is_file() && pi_runtime_dependencies_ready(&entry)).then(
                || ResolvedAcpCommand {
                    display: Some(entry.display().to_string()),
                    program: Some(node),
                    args: vec![entry.display().to_string()],
                    protocol: AcpProtocol::V1,
                    source: AiRuntimeBinarySource::Bundled,
                },
            )
        }
        _ => None,
    }
}

fn acp_resource_dir() -> Option<PathBuf> {
    std::env::var_os("NEVERWRITE_ELECTRON_ACP_RESOURCE_DIR")
        .map(PathBuf::from)
        .filter(|path| path.is_dir())
}

fn runtime_binary_name(base: &str) -> String {
    if cfg!(target_os = "windows") {
        format!("{base}.exe")
    } else {
        base.to_string()
    }
}

fn resolve_known_runtime_fallback(runtime_id: &str) -> Option<PathBuf> {
    resolve_grok_official_runtime_fallback(runtime_id)
        .or_else(|| resolve_macos_homebrew_runtime_fallback(runtime_id))
}

fn resolve_pi_cli_command() -> Option<PathBuf> {
    std::env::var_os("PI_ACP_PI_COMMAND")
        .and_then(|value| find_program_on_path(&value.to_string_lossy()))
        .or_else(|| find_program_on_path("pi"))
        .or_else(|| {
            let home = home_dir()?;
            [
                home.join(".local/bin/pi"),
                home.join(".npm-global/bin/pi"),
                home.join(".volta/bin/pi"),
                home.join(".bun/bin/pi"),
            ]
            .into_iter()
            .find_map(|candidate| {
                find_executable_candidate(candidate, &executable_extensions_for_path_lookup())
            })
        })
}

fn resolve_grok_official_runtime_fallback(runtime_id: &str) -> Option<PathBuf> {
    if runtime_id != GROK_RUNTIME_ID {
        return None;
    }
    let home = home_dir()?;
    let candidate = home
        .join(".grok")
        .join("bin")
        .join(runtime_binary_name(default_executable_name(runtime_id)));
    find_executable_candidate(candidate, &executable_extensions_for_path_lookup())
}

#[cfg(target_os = "macos")]
fn resolve_macos_homebrew_runtime_fallback(runtime_id: &str) -> Option<PathBuf> {
    if !matches!(runtime_id, GROK_RUNTIME_ID | OPENCODE_RUNTIME_ID) {
        return None;
    }
    ["/opt/homebrew/bin", "/usr/local/bin"]
        .into_iter()
        .map(|entry| PathBuf::from(entry).join(default_executable_name(runtime_id)))
        .find(|candidate| is_executable_file(candidate))
}

#[cfg(not(target_os = "macos"))]
fn resolve_macos_homebrew_runtime_fallback(_runtime_id: &str) -> Option<PathBuf> {
    None
}

fn default_terminal_auth_method(runtime_id: &str) -> &'static str {
    match runtime_id {
        CLAUDE_RUNTIME_ID => default_claude_terminal_auth_method(),
        GROK_RUNTIME_ID => "grok-login",
        KILO_RUNTIME_ID => "kilo-login",
        OPENCODE_RUNTIME_ID => "opencode-login",
        _ => "terminal-login",
    }
}

fn auth_terminal_launch_config(
    runtime_id: &str,
    method_id: &str,
    setup: &RuntimeSetupState,
    cwd: PathBuf,
) -> Result<AuthTerminalLaunchConfig, String> {
    validate_runtime_id(runtime_id)?;
    let mut resolved = resolve_base_acp_command(runtime_id, setup);
    let program = resolved.program.take().ok_or_else(|| {
        format!(
            "No {} runtime binary is configured.",
            runtime_name(runtime_id)
        )
    })?;
    let mut args = resolved.args;
    let env = setup.env.clone();
    let display_name = match (runtime_id, method_id) {
        (CLAUDE_RUNTIME_ID, "claude-ai-login") => {
            args.extend([
                "--cli".to_string(),
                "auth".to_string(),
                "login".to_string(),
                "--claudeai".to_string(),
            ]);
            "Claude Login".to_string()
        }
        (CLAUDE_RUNTIME_ID, "console-login") => {
            args.extend([
                "--cli".to_string(),
                "auth".to_string(),
                "login".to_string(),
                "--console".to_string(),
            ]);
            "Anthropic Console Login".to_string()
        }
        (CLAUDE_RUNTIME_ID, "claude-login") => {
            args.push("--cli".to_string());
            "Claude Login".to_string()
        }
        (GROK_RUNTIME_ID, "grok-login") => {
            args.push("login".to_string());
            "Grok Login".to_string()
        }
        (KILO_RUNTIME_ID, "kilo-login") => {
            args.extend(["auth".to_string(), "login".to_string()]);
            "Kilo Login".to_string()
        }
        (OPENCODE_RUNTIME_ID, "opencode-login") => {
            args.extend(["auth".to_string(), "login".to_string()]);
            "OpenCode Login".to_string()
        }
        _ => {
            return Err(format!(
                "Unsupported terminal auth method for {}: {}",
                runtime_name(runtime_id),
                method_id
            ));
        }
    };

    Ok(AuthTerminalLaunchConfig {
        program,
        args,
        display_name,
        cwd,
        env,
        runtime_id: runtime_id.to_string(),
        method_id: method_id.to_string(),
    })
}

fn resolve_auth_terminal_cwd(requested_cwd: Option<&str>) -> Result<PathBuf, String> {
    if let Some(path) = requested_cwd
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
    {
        if path.is_dir() {
            return Ok(path);
        }
        return Err(format!(
            "The auth terminal working directory does not exist: {}",
            path.to_string_lossy()
        ));
    }

    if let Some(home) = home_dir() {
        return Ok(home);
    }

    std::env::current_dir()
        .map_err(|error| format!("Failed to resolve auth terminal working directory: {error}"))
}

fn home_dir() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        std::env::var_os("USERPROFILE")
            .map(PathBuf::from)
            .or_else(|| {
                let drive = std::env::var_os("HOMEDRIVE")?;
                let path = std::env::var_os("HOMEPATH")?;
                Some(PathBuf::from(format!(
                    "{}{}",
                    PathBuf::from(drive).to_string_lossy(),
                    PathBuf::from(path).to_string_lossy()
                )))
            })
    }

    #[cfg(not(target_os = "windows"))]
    {
        std::env::var_os("HOME").map(PathBuf::from)
    }
}

pub(crate) fn app_data_dir() -> PathBuf {
    if let Ok(path) = std::env::var("NEVERWRITE_APP_DATA_DIR") {
        let trimmed = path.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }

    #[cfg(target_os = "macos")]
    {
        if let Some(home) = std::env::var_os("HOME") {
            return PathBuf::from(home)
                .join("Library")
                .join("Application Support")
                .join("NeverWrite");
        }
    }

    #[cfg(target_os = "windows")]
    {
        if let Some(appdata) = std::env::var_os("APPDATA") {
            return PathBuf::from(appdata).join("NeverWrite");
        }
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        if let Some(xdg_data_home) = std::env::var_os("XDG_DATA_HOME") {
            return PathBuf::from(xdg_data_home).join("NeverWrite");
        }
        if let Some(home) = std::env::var_os("HOME") {
            return PathBuf::from(home)
                .join(".local")
                .join("share")
                .join("NeverWrite");
        }
    }

    std::env::temp_dir().join("NeverWrite")
}

fn resolve_command_candidate(raw: &str, source: AiRuntimeBinarySource) -> ResolvedAcpCommand {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return ResolvedAcpCommand {
            program: None,
            args: Vec::new(),
            display: None,
            protocol: AcpProtocol::V1,
            source,
        };
    }
    let path = PathBuf::from(trimmed);
    if path.components().count() > 1 {
        let executable_extensions = executable_extensions_for_path_lookup();
        let program = find_executable_candidate(path.clone(), &executable_extensions);
        return ResolvedAcpCommand {
            program,
            args: Vec::new(),
            display: Some(path.display().to_string()),
            protocol: AcpProtocol::V1,
            source,
        };
    }
    if let Some(path) = find_program_on_path(trimmed) {
        return ResolvedAcpCommand {
            program: Some(path.clone()),
            args: Vec::new(),
            display: Some(path.display().to_string()),
            protocol: AcpProtocol::V1,
            source,
        };
    }
    ResolvedAcpCommand {
        program: None,
        args: Vec::new(),
        display: Some(trimmed.to_string()),
        protocol: AcpProtocol::V1,
        source,
    }
}

fn with_runtime_args(runtime_id: &str, mut resolved: ResolvedAcpCommand) -> ResolvedAcpCommand {
    if resolved.program.is_none() {
        return resolved;
    }
    if let Some(definition) = RUNTIME_CATALOG.definition(runtime_id) {
        for arg in definition.acp_args() {
            if !resolved.args.contains(&arg) {
                resolved.args.push(arg);
            }
        }
    }
    resolved
}

fn runtime_bin_env_var(runtime_id: &str) -> &str {
    RUNTIME_CATALOG
        .definition(runtime_id)
        .and_then(|definition| definition.bin_env_var())
        .unwrap_or("NEVERWRITE_AI_ACP_BIN")
}

fn inherited_auth_method_for_setup(runtime_id: &str, setup: &RuntimeSetupState) -> Option<String> {
    inherited_auth_method(
        runtime_id,
        !setup.suppress_persisted_auth,
        setup.auth_invalidated_at_ms,
        setup,
    )
}

fn inherited_auth_method(
    runtime_id: &str,
    include_persisted: bool,
    auth_invalidated_at_ms: Option<u64>,
    setup: &RuntimeSetupState,
) -> Option<String> {
    match runtime_id {
        CODEX_RUNTIME_ID => env_secret_present("CODEX_API_KEY")
            .then(|| "codex-api-key".to_string())
            .or_else(|| env_secret_present("OPENAI_API_KEY").then(|| "openai-api-key".to_string()))
            .or_else(|| {
                inherited_persisted_auth_method(
                    runtime_id,
                    include_persisted,
                    auth_invalidated_at_ms,
                    setup,
                )
            }),
        CLAUDE_RUNTIME_ID => env_secret_present("ANTHROPIC_AUTH_TOKEN")
            .then(|| "console-login".to_string())
            .or_else(|| {
                env_secret_present("ANTHROPIC_API_KEY").then(|| "anthropic-api-key".to_string())
            })
            .or_else(|| {
                env_secret_present("ANTHROPIC_BEDROCK_BASE_URL")
                    .then(|| "gateway-bedrock".to_string())
            })
            .or_else(|| env_secret_present("ANTHROPIC_BASE_URL").then(|| "gateway".to_string()))
            .or_else(|| {
                inherited_persisted_auth_method(
                    runtime_id,
                    include_persisted,
                    auth_invalidated_at_ms,
                    setup,
                )
            }),
        GROK_RUNTIME_ID => env_secret_present("XAI_API_KEY")
            .then(|| "xai-api-key".to_string())
            .or_else(|| {
                inherited_persisted_auth_method(
                    runtime_id,
                    include_persisted,
                    auth_invalidated_at_ms,
                    setup,
                )
            }),
        KILO_RUNTIME_ID => env_secret_present("KILO_API_KEY")
            .then(|| "kilo-api-key".to_string())
            .or_else(|| {
                inherited_persisted_auth_method(
                    runtime_id,
                    include_persisted,
                    auth_invalidated_at_ms,
                    setup,
                )
            }),
        OPENCODE_RUNTIME_ID => opencode_env_auth_present()
            .then(|| "opencode-login".to_string())
            .or_else(|| {
                inherited_persisted_auth_method(
                    runtime_id,
                    include_persisted,
                    auth_invalidated_at_ms,
                    setup,
                )
            }),
        PI_RUNTIME_ID => resolve_pi_cli_command().map(|_| "pi-cli".to_string()),
        _ => None,
    }
}

fn inherited_persisted_auth_method(
    runtime_id: &str,
    include_persisted: bool,
    auth_invalidated_at_ms: Option<u64>,
    setup: &RuntimeSetupState,
) -> Option<String> {
    include_persisted
        .then(|| {
            persisted_cli_auth_method_with_invalidated_at(runtime_id, auth_invalidated_at_ms, setup)
        })
        .flatten()
}

fn persisted_cli_auth_method_with_invalidated_at(
    runtime_id: &str,
    auth_invalidated_at_ms: Option<u64>,
    setup: &RuntimeSetupState,
) -> Option<String> {
    let home = home_dir()?;
    let method = persisted_cli_auth_method_for_home_with_invalidated_at(
        runtime_id,
        &home,
        is_claude_remote_environment(),
        auth_invalidated_at_ms,
    );
    if runtime_id != CLAUDE_RUNTIME_ID || method.is_none() {
        return method;
    }

    match claude_cli_auth_ready(setup) {
        Some(true) => method,
        Some(false) => None,
        None if auth_invalidated_at_ms.is_some() => None,
        None => method,
    }
}

fn parse_claude_auth_status(raw: &[u8]) -> Option<bool> {
    serde_json::from_slice::<Value>(raw)
        .ok()?
        .get("loggedIn")?
        .as_bool()
}

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
struct ClaudeAuthProbeKey {
    program: PathBuf,
    args: Vec<String>,
    env: Vec<(String, String)>,
    auth_invalidated_at_ms: Option<u64>,
}

#[derive(Clone, Debug)]
struct ClaudeAuthProbe {
    key: ClaudeAuthProbeKey,
}

#[derive(Clone, Copy, Debug)]
struct ClaudeAuthProbeCacheEntry {
    checked_at: Instant,
    result: Option<bool>,
}

#[derive(Default)]
struct ClaudeAuthProbeCache {
    entries: HashMap<ClaudeAuthProbeKey, ClaudeAuthProbeCacheEntry>,
}

impl ClaudeAuthProbeCache {
    fn get(&mut self, key: &ClaudeAuthProbeKey, ttl: Duration) -> Option<Option<bool>> {
        self.entries
            .retain(|_, entry| entry.checked_at.elapsed() < ttl);
        self.entries.get(key).map(|entry| entry.result)
    }

    fn insert(&mut self, key: ClaudeAuthProbeKey, result: Option<bool>) {
        self.entries.insert(
            key,
            ClaudeAuthProbeCacheEntry {
                checked_at: Instant::now(),
                result,
            },
        );
    }
}

fn claude_auth_probe_cache() -> &'static Mutex<ClaudeAuthProbeCache> {
    static CACHE: OnceLock<Mutex<ClaudeAuthProbeCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(ClaudeAuthProbeCache::default()))
}

fn resolve_claude_auth_probe(setup: &RuntimeSetupState) -> Option<ClaudeAuthProbe> {
    let mut resolved = resolve_base_acp_command(CLAUDE_RUNTIME_ID, setup);
    let program = resolved.program.take()?;
    resolved.args.extend([
        "--cli".to_string(),
        "auth".to_string(),
        "status".to_string(),
    ]);
    let mut env = setup
        .env
        .iter()
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect::<Vec<_>>();
    env.sort_unstable();
    Some(ClaudeAuthProbe {
        key: ClaudeAuthProbeKey {
            program,
            args: resolved.args,
            env,
            auth_invalidated_at_ms: setup.auth_invalidated_at_ms,
        },
    })
}

fn capture_child_output<R: Read + Send + 'static>(mut reader: R) -> thread::JoinHandle<Vec<u8>> {
    thread::spawn(move || {
        let mut output = Vec::new();
        let _ = reader
            .by_ref()
            .take(CLAUDE_AUTH_STATUS_MAX_OUTPUT_BYTES)
            .read_to_end(&mut output);
        output
    })
}

fn terminate_auth_probe(child: &mut std::process::Child) {
    #[cfg(unix)]
    {
        let process_group = -(child.id() as i32);
        // The child starts in its own process group, so the negative PID cannot
        // target NeverWrite or another unrelated group.
        unsafe {
            libc::kill(process_group, libc::SIGKILL);
        }
        let _ = child.kill();
    }
    #[cfg(not(unix))]
    {
        let _ = child.kill();
    }
    let _ = child.wait();
}

fn execute_claude_auth_probe(probe: &ClaudeAuthProbe, timeout: Duration) -> Option<bool> {
    let mut command = std::process::Command::new(&probe.key.program);
    command
        .args(&probe.key.args)
        .envs(probe.key.env.iter().map(|(key, value)| (key, value)))
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }

    let mut child = command.spawn().ok()?;
    let stdout = child.stdout.take().map(capture_child_output);
    let stderr = child.stderr.take().map(capture_child_output);
    let started_at = Instant::now();

    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if started_at.elapsed() < timeout => {
                let remaining = timeout.saturating_sub(started_at.elapsed());
                thread::sleep(CLAUDE_AUTH_STATUS_POLL_INTERVAL.min(remaining));
            }
            Ok(None) | Err(_) => {
                terminate_auth_probe(&mut child);
                // Dropping the handles detaches the readers so an inherited
                // pipe held by a misbehaving descendant cannot extend the
                // synchronous timeout seen by the caller.
                drop(stdout);
                drop(stderr);
                return None;
            }
        }
    }

    let stdout = stdout
        .and_then(|reader| reader.join().ok())
        .unwrap_or_default();
    let stderr = stderr
        .and_then(|reader| reader.join().ok())
        .unwrap_or_default();
    parse_claude_auth_status(&stdout).or_else(|| parse_claude_auth_status(&stderr))
}

fn claude_cli_auth_ready(setup: &RuntimeSetupState) -> Option<bool> {
    let probe = resolve_claude_auth_probe(setup)?;
    if let Ok(mut cache) = claude_auth_probe_cache().lock() {
        if let Some(result) = cache.get(&probe.key, CLAUDE_AUTH_STATUS_CACHE_TTL) {
            return result;
        }
    }

    let result = execute_claude_auth_probe(&probe, CLAUDE_AUTH_STATUS_TIMEOUT);
    if let Ok(mut cache) = claude_auth_probe_cache().lock() {
        cache.insert(probe.key, result);
    }
    result
}

#[cfg(test)]
fn persisted_cli_auth_method_for_home(
    runtime_id: &str,
    home: &Path,
    is_claude_remote: bool,
) -> Option<String> {
    persisted_cli_auth_method_for_home_with_invalidated_at(runtime_id, home, is_claude_remote, None)
}

fn persisted_cli_auth_method_for_home_with_invalidated_at(
    runtime_id: &str,
    home: &Path,
    is_claude_remote: bool,
    auth_invalidated_at_ms: Option<u64>,
) -> Option<String> {
    match runtime_id {
        CODEX_RUNTIME_ID if non_empty_file_exists(&home.join(".codex").join("auth.json")) => {
            Some("chatgpt".to_string())
        }
        CLAUDE_RUNTIME_ID if non_empty_file_exists(&home.join(".claude.json")) => {
            let method_id = if is_claude_remote {
                "claude-login"
            } else {
                "claude-ai-login"
            };
            Some(method_id.to_string())
        }
        KILO_RUNTIME_ID if non_empty_file_exists_any(kilo_auth_file_candidates(home)) => {
            Some("kilo-login".to_string())
        }
        GROK_RUNTIME_ID if active_grok_auth_file_exists(home, auth_invalidated_at_ms) => {
            Some("grok-login".to_string())
        }
        OPENCODE_RUNTIME_ID if active_opencode_auth_file_exists(home, auth_invalidated_at_ms) => {
            Some("opencode-login".to_string())
        }
        _ => None,
    }
}

fn kilo_auth_file_candidates(home: &Path) -> Vec<PathBuf> {
    let user_data_auth_file = home
        .join(".local")
        .join("share")
        .join("kilo")
        .join("auth.json");

    #[cfg(target_os = "windows")]
    {
        vec![
            user_data_auth_file,
            std::env::var_os("APPDATA")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join("AppData").join("Roaming"))
                .join("kilo")
                .join("auth.json"),
            std::env::var_os("LOCALAPPDATA")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join("AppData").join("Local"))
                .join("kilo")
                .join("auth.json"),
        ]
    }

    #[cfg(not(target_os = "windows"))]
    {
        vec![user_data_auth_file]
    }
}

fn opencode_env_auth_keys() -> &'static [&'static str] {
    &[
        "OPENCODE_API_KEY",
        "OPENAI_API_KEY",
        "ANTHROPIC_API_KEY",
        "GEMINI_API_KEY",
        "GOOGLE_API_KEY",
        "CODEX_API_KEY",
    ]
}

fn opencode_env_auth_present() -> bool {
    opencode_env_auth_keys()
        .iter()
        .any(|key| env_secret_present(key))
}

fn grok_auth_file_path(home: &Path) -> PathBuf {
    home.join(".grok").join("auth.json")
}

fn active_grok_auth_file_exists(home: &Path, auth_invalidated_at_ms: Option<u64>) -> bool {
    timestamped_non_empty_file_is_active(&grok_auth_file_path(home), auth_invalidated_at_ms)
}

fn opencode_auth_file_candidates(home: &Path) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(xdg_data_home) = std::env::var_os("XDG_DATA_HOME") {
        candidates.push(
            PathBuf::from(xdg_data_home)
                .join("opencode")
                .join("auth.json"),
        );
    }

    #[cfg(target_os = "windows")]
    {
        candidates.push(
            std::env::var_os("LOCALAPPDATA")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join("AppData").join("Local"))
                .join("opencode")
                .join("auth.json"),
        );
    }

    candidates.push(
        home.join(".local")
            .join("share")
            .join("opencode")
            .join("auth.json"),
    );
    candidates
}

fn active_opencode_auth_file_exists(home: &Path, auth_invalidated_at_ms: Option<u64>) -> bool {
    opencode_auth_file_candidates(home)
        .into_iter()
        .any(|path| opencode_auth_file_is_active(&path, auth_invalidated_at_ms))
}

fn timestamped_non_empty_file_is_active(path: &Path, auth_invalidated_at_ms: Option<u64>) -> bool {
    let metadata = match std::fs::metadata(path) {
        Ok(metadata) if metadata.is_file() && metadata.len() > 0 => metadata,
        _ => return false,
    };
    if let Some(invalidated_at_ms) = auth_invalidated_at_ms {
        let Some(modified_at_ms) = metadata.modified().ok().and_then(system_time_epoch_ms) else {
            return false;
        };
        if modified_at_ms <= invalidated_at_ms {
            return false;
        }
    }
    true
}

fn opencode_auth_file_status(path: &Path) -> &'static str {
    let metadata = match std::fs::metadata(path) {
        Ok(metadata) if metadata.is_file() => metadata,
        _ => return "missing",
    };
    if metadata.len() == 0 {
        return "empty";
    }
    match std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
    {
        Some(Value::Object(object)) if !object.is_empty() => "active",
        Some(Value::Array(array)) if !array.is_empty() => "active",
        Some(_) => "inactive",
        None => "invalid",
    }
}

fn opencode_auth_file_is_active(path: &Path, auth_invalidated_at_ms: Option<u64>) -> bool {
    if !timestamped_non_empty_file_is_active(path, auth_invalidated_at_ms) {
        return false;
    }

    match std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
    {
        Some(Value::Object(object)) => !object.is_empty(),
        Some(Value::Array(array)) => !array.is_empty(),
        _ => false,
    }
}

fn non_empty_file_exists_any(paths: impl IntoIterator<Item = PathBuf>) -> bool {
    paths.into_iter().any(|path| non_empty_file_exists(&path))
}

fn non_empty_file_exists(path: &Path) -> bool {
    match std::fs::metadata(path) {
        Ok(metadata) => metadata.is_file() && metadata.len() > 0,
        Err(_) => false,
    }
}

fn auth_method_has_local_config(setup: &RuntimeSetupState, method_id: &str) -> bool {
    match method_id {
        "codex-api-key" => setup
            .env
            .get("CODEX_API_KEY")
            .is_some_and(|value| !value.is_empty()),
        "openai-api-key" => setup
            .env
            .get("OPENAI_API_KEY")
            .is_some_and(|value| !value.is_empty()),
        "anthropic-api-key" => setup
            .env
            .get("ANTHROPIC_API_KEY")
            .is_some_and(|value| !value.is_empty()),
        "kilo-api-key" => setup
            .env
            .get("KILO_API_KEY")
            .is_some_and(|value| !value.is_empty()),
        "xai-api-key" => setup
            .env
            .get("XAI_API_KEY")
            .is_some_and(|value| !value.is_empty()),
        "gateway" => {
            setup.has_gateway_config
                && setup
                    .env
                    .get("ANTHROPIC_BEDROCK_BASE_URL")
                    .is_none_or(|value| value.is_empty())
        }
        "gateway-bedrock" => setup
            .env
            .get("ANTHROPIC_BEDROCK_BASE_URL")
            .is_some_and(|value| !value.is_empty()),
        _ => false,
    }
}

fn should_persist_auth_method(
    runtime_id: &str,
    setup: &RuntimeSetupState,
    method_id: &str,
) -> bool {
    auth_method_has_local_config(setup, method_id)
        || is_persistable_external_auth_method(runtime_id, method_id)
}

fn is_persistable_external_auth_method(runtime_id: &str, method_id: &str) -> bool {
    matches!(
        (runtime_id, method_id),
        (CLAUDE_RUNTIME_ID, "claude-ai-login" | "claude-login")
            | (GROK_RUNTIME_ID, "grok-login")
            | (OPENCODE_RUNTIME_ID, "opencode-login")
    )
}

fn is_invalidation_tracked_external_auth_runtime(runtime_id: &str) -> bool {
    matches!(
        runtime_id,
        CLAUDE_RUNTIME_ID | GROK_RUNTIME_ID | OPENCODE_RUNTIME_ID
    )
}

fn is_local_auth_method(method_id: &str) -> bool {
    matches!(
        method_id,
        "codex-api-key"
            | "openai-api-key"
            | "anthropic-api-key"
            | "kilo-api-key"
            | "xai-api-key"
            | "gateway"
            | "gateway-bedrock"
    )
}

fn local_auth_method_for_runtime(runtime_id: &str, setup: &RuntimeSetupState) -> Option<String> {
    match runtime_id {
        CODEX_RUNTIME_ID => setup
            .env
            .get("CODEX_API_KEY")
            .is_some_and(|value| !value.is_empty())
            .then(|| "codex-api-key".to_string())
            .or_else(|| {
                setup
                    .env
                    .get("OPENAI_API_KEY")
                    .is_some_and(|value| !value.is_empty())
                    .then(|| "openai-api-key".to_string())
            }),
        CLAUDE_RUNTIME_ID => setup
            .env
            .get("ANTHROPIC_BEDROCK_BASE_URL")
            .is_some_and(|value| !value.is_empty())
            .then(|| "gateway-bedrock".to_string())
            .or_else(|| setup.has_gateway_config.then(|| "gateway".to_string()))
            .or_else(|| {
                setup
                    .env
                    .get("ANTHROPIC_API_KEY")
                    .is_some_and(|value| !value.is_empty())
                    .then(|| "anthropic-api-key".to_string())
            })
            .or_else(|| {
                setup
                    .env
                    .get("ANTHROPIC_AUTH_TOKEN")
                    .is_some_and(|value| !value.is_empty())
                    .then(|| "console-login".to_string())
            }),
        KILO_RUNTIME_ID => setup
            .env
            .get("KILO_API_KEY")
            .is_some_and(|value| !value.is_empty())
            .then(|| "kilo-api-key".to_string()),
        GROK_RUNTIME_ID => setup
            .env
            .get("XAI_API_KEY")
            .is_some_and(|value| !value.is_empty())
            .then(|| "xai-api-key".to_string()),
        _ => None,
    }
}

fn has_local_auth_config(runtime_id: &str, setup: &RuntimeSetupState) -> bool {
    if runtime_id == CLAUDE_RUNTIME_ID {
        return setup.has_gateway_config
            || ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"]
                .into_iter()
                .any(|key| setup.env.get(key).is_some_and(|value| !value.is_empty()));
    }

    secret_env_keys_for_runtime(runtime_id)
        .iter()
        .any(|key| setup.env.get(*key).is_some_and(|value| !value.is_empty()))
}

fn refresh_runtime_setup_flags(runtime_id: &str, setup: &mut RuntimeSetupState) {
    setup.has_gateway_url = ["ANTHROPIC_BASE_URL", "ANTHROPIC_BEDROCK_BASE_URL"]
        .into_iter()
        .any(|key| setup.env.get(key).is_some_and(|value| !value.is_empty()));
    setup.has_gateway_config = runtime_id == CLAUDE_RUNTIME_ID
        && (setup.has_gateway_url
            || (setup.claude_provider_routing.is_none()
                && setup
                    .env
                    .get("ANTHROPIC_CUSTOM_HEADERS")
                    .is_some_and(|value| !value.is_empty())));
}

fn clear_runtime_auth_state(runtime_id: &str, setup: &mut RuntimeSetupState) {
    setup.auth_ready = false;
    setup.auth_method = None;
    setup.suppress_persisted_auth = true;
    setup.auth_invalidated_at_ms =
        is_invalidation_tracked_external_auth_runtime(runtime_id).then(current_epoch_ms);
    setup.has_gateway_config = false;
    setup.has_gateway_url = false;
    setup.message = None;
    for key in [
        "CODEX_API_KEY",
        "OPENAI_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_CUSTOM_HEADERS",
        "ANTHROPIC_BASE_URL",
        "ANTHROPIC_BEDROCK_BASE_URL",
        "CLAUDE_CODE_USE_BEDROCK",
        "AWS_BEARER_TOKEN_BEDROCK",
        "XAI_API_KEY",
        "OPENCODE_API_KEY",
        "KILO_API_KEY",
    ] {
        setup.env.remove(key);
    }
}

fn should_run_acp_logout(runtime_id: &str, setup: &RuntimeSetupState) -> bool {
    match (runtime_id, setup.auth_method.as_deref()) {
        (CODEX_RUNTIME_ID, Some("chatgpt")) => true,
        (CLAUDE_RUNTIME_ID, Some("claude-ai-login" | "claude-login")) => true,
        (CLAUDE_RUNTIME_ID, Some("console-login")) => setup
            .env
            .get("ANTHROPIC_AUTH_TOKEN")
            .is_none_or(|value| value.trim().is_empty()),
        _ => false,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GrokAuthFailureSource {
    Login,
    StoredXaiApiKey,
    InheritedXaiApiKey,
}

fn is_claude_auth_error(error: &str) -> bool {
    let normalized = error.to_lowercase();
    [
        "oauth session expired",
        "failed to authenticate",
        "authentication_failed",
        "authentication required",
        "auth_required",
        "not logged in",
    ]
    .into_iter()
    .any(|needle| normalized.contains(needle))
}

fn apply_claude_auth_failure(setup: &mut RuntimeSetupState, method: String) {
    setup.auth_method = Some(method);
    setup.auth_ready = false;
    setup.suppress_persisted_auth = false;
    setup.auth_invalidated_at_ms = Some(current_epoch_ms());
    setup.message = Some(CLAUDE_LOGIN_INVALIDATED_MESSAGE.to_string());
    refresh_runtime_setup_flags(CLAUDE_RUNTIME_ID, setup);
}

fn is_grok_auth_error(error: &str) -> bool {
    let normalized = error.to_lowercase();
    [
        "run grok login",
        "set xai_api_key",
        "authentication required",
        "auth_required",
        "unauthorized",
        "401",
        "invalid api key",
        "cached_token",
    ]
    .into_iter()
    .any(|needle| normalized.contains(needle))
}

fn grok_auth_failure_source(setup: &RuntimeSetupState) -> Option<GrokAuthFailureSource> {
    match effective_auth_method_for_acp_process_spec(GROK_RUNTIME_ID, setup).as_deref() {
        Some("grok-login") => Some(GrokAuthFailureSource::Login),
        Some("xai-api-key") if env_secret_present("XAI_API_KEY") => {
            Some(GrokAuthFailureSource::InheritedXaiApiKey)
        }
        Some("xai-api-key") => Some(GrokAuthFailureSource::StoredXaiApiKey),
        _ if env_secret_present("XAI_API_KEY") => Some(GrokAuthFailureSource::InheritedXaiApiKey),
        _ if setup
            .env
            .get("XAI_API_KEY")
            .is_some_and(|value| !value.trim().is_empty()) =>
        {
            Some(GrokAuthFailureSource::StoredXaiApiKey)
        }
        _ => None,
    }
}

fn apply_grok_auth_failure(setup: &mut RuntimeSetupState, source: GrokAuthFailureSource) {
    match source {
        GrokAuthFailureSource::Login => {
            setup.auth_method = Some("grok-login".to_string());
            setup.auth_ready = false;
            setup.suppress_persisted_auth = false;
            setup.auth_invalidated_at_ms = Some(current_epoch_ms());
            setup.message = Some(GROK_LOGIN_INVALIDATED_MESSAGE.to_string());
        }
        GrokAuthFailureSource::StoredXaiApiKey => {
            setup.env.remove("XAI_API_KEY");
            setup.auth_method = None;
            setup.auth_ready = false;
            setup.suppress_persisted_auth = true;
            setup.auth_invalidated_at_ms = None;
            setup.message = Some(GROK_STORED_XAI_API_KEY_INVALID_MESSAGE.to_string());
        }
        GrokAuthFailureSource::InheritedXaiApiKey => {
            setup.auth_method = Some("xai-api-key".to_string());
            setup.auth_ready = false;
            setup.suppress_persisted_auth = false;
            setup.auth_invalidated_at_ms = None;
            setup.message = Some(GROK_INHERITED_XAI_API_KEY_INVALID_MESSAGE.to_string());
        }
    }
    refresh_runtime_setup_flags(GROK_RUNTIME_ID, setup);
}

fn grok_inherited_xai_api_key_marked_invalid(setup: &RuntimeSetupState) -> bool {
    setup.auth_method.as_deref() == Some("xai-api-key")
        && !setup.auth_ready
        && setup.message.as_deref() == Some(GROK_INHERITED_XAI_API_KEY_INVALID_MESSAGE)
}

fn env_secret_present(key: &str) -> bool {
    std::env::var_os(key)
        .map(|value| !value.to_string_lossy().trim().is_empty())
        .unwrap_or(false)
}

fn current_epoch_ms() -> u64 {
    system_time_epoch_ms(SystemTime::now()).unwrap_or_default()
}

fn system_time_epoch_ms(time: SystemTime) -> Option<u64> {
    time.duration_since(UNIX_EPOCH)
        .ok()
        .map(|duration| duration.as_millis().min(u128::from(u64::MAX)) as u64)
}

fn runtime_name(runtime_id: &str) -> &str {
    RUNTIME_CATALOG
        .definition(runtime_id)
        .map(|definition| definition.name())
        .unwrap_or("AI")
}

fn claude_dependency_target(os: &str, arch: &str) -> Option<&'static str> {
    match (os, arch) {
        ("macos", "aarch64") => Some("aarch64-apple-darwin"),
        ("macos", "x86_64") => Some("x86_64-apple-darwin"),
        ("windows", "aarch64") => Some("aarch64-pc-windows-msvc"),
        ("windows", "x86_64") => Some("x86_64-pc-windows-msvc"),
        ("linux", "aarch64") => Some("aarch64-unknown-linux-gnu"),
        ("linux", "x86_64") => Some("x86_64-unknown-linux-gnu"),
        _ => None,
    }
}

fn claude_dependency_entry_path() -> Option<PathBuf> {
    let target = claude_dependency_target(std::env::consts::OS, std::env::consts::ARCH)?;
    Some(
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../.cache/claude-runtime")
            .join(target)
            .join("dist/index.js"),
    )
}

fn claude_runtime_dependencies_ready(entry: &Path) -> bool {
    let Some(runtime_root) = entry.parent().and_then(Path::parent) else {
        return false;
    };
    [
        ["@agentclientprotocol", "sdk"],
        ["@anthropic-ai", "claude-agent-sdk"],
        ["zod", ""],
    ]
    .iter()
    .all(|components| {
        let mut package = runtime_root.join("node_modules").join(components[0]);
        if !components[1].is_empty() {
            package = package.join(components[1]);
        }
        package.join("package.json").is_file()
    })
}

fn pi_dependency_entry_path() -> Option<PathBuf> {
    Some(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../.cache/pi-runtime/dist/index.js"))
}

fn pi_runtime_dependencies_ready(entry: &Path) -> bool {
    let Some(runtime_root) = entry.parent().and_then(Path::parent) else {
        return false;
    };
    ["@agentclientprotocol/sdk", "zod"]
        .iter()
        .all(|dependency| {
            runtime_root
                .join("node_modules")
                .join(dependency)
                .join("package.json")
                .is_file()
        })
}

fn auth_methods(runtime_id: &str) -> Vec<AiAuthMethod> {
    match runtime_id {
        CODEX_RUNTIME_ID => vec![
            AiAuthMethod {
                id: "chatgpt".to_string(),
                name: "ChatGPT account".to_string(),
                description: "Sign in with your ChatGPT account.".to_string(),
            },
            AiAuthMethod {
                id: "openai-api-key".to_string(),
                name: "API key".to_string(),
                description: "Use an OpenAI API key stored locally.".to_string(),
            },
            AiAuthMethod {
                id: "codex-api-key".to_string(),
                name: "Codex API key".to_string(),
                description: "Use a Codex API key stored locally.".to_string(),
            },
        ],
        CLAUDE_RUNTIME_ID => claude_auth_methods_for_environment(is_claude_remote_environment()),
        GROK_RUNTIME_ID => vec![
            AiAuthMethod {
                id: "grok-login".to_string(),
                name: "Grok login".to_string(),
                description: "Open the Grok CLI sign-in flow in an integrated terminal."
                    .to_string(),
            },
            AiAuthMethod {
                id: "xai-api-key".to_string(),
                name: "xAI API key".to_string(),
                description: "Use an xAI API key stored locally.".to_string(),
            },
        ],
        KILO_RUNTIME_ID => vec![
            AiAuthMethod {
                id: "kilo-login".to_string(),
                name: "Kilo login".to_string(),
                description: "Open the Kilo CLI sign-in flow in an integrated terminal."
                    .to_string(),
            },
            AiAuthMethod {
                id: "kilo-api-key".to_string(),
                name: "Kilo API key".to_string(),
                description: "Use a Kilo API key stored locally.".to_string(),
            },
        ],
        OPENCODE_RUNTIME_ID => vec![AiAuthMethod {
            id: "opencode-login".to_string(),
            name: "OpenCode login".to_string(),
            description: "Open the OpenCode CLI sign-in flow in an integrated terminal."
                .to_string(),
        }],
        // Authentication and provider configuration stay owned by the user's Pi CLI.
        PI_RUNTIME_ID => vec![],
        _ => vec![],
    }
}

fn auth_method_ids(runtime_id: &str) -> Vec<&'static str> {
    match runtime_id {
        CODEX_RUNTIME_ID => vec!["chatgpt", "openai-api-key", "codex-api-key"],
        CLAUDE_RUNTIME_ID => claude_auth_method_ids_for_environment(is_claude_remote_environment()),
        GROK_RUNTIME_ID => vec!["grok-login", "xai-api-key"],
        KILO_RUNTIME_ID => vec!["kilo-login", "kilo-api-key"],
        OPENCODE_RUNTIME_ID => vec!["opencode-login"],
        PI_RUNTIME_ID => vec![],
        _ => vec![],
    }
}

fn is_claude_remote_environment() -> bool {
    [
        "NO_BROWSER",
        "SSH_CONNECTION",
        "SSH_CLIENT",
        "SSH_TTY",
        "CLAUDE_CODE_REMOTE",
    ]
    .into_iter()
    .any(|key| std::env::var_os(key).is_some())
}

fn default_claude_terminal_auth_method() -> &'static str {
    if is_claude_remote_environment() {
        "claude-login"
    } else {
        "claude-ai-login"
    }
}

fn claude_auth_method_ids_for_environment(is_remote: bool) -> Vec<&'static str> {
    if is_remote {
        vec![
            "claude-login",
            "anthropic-api-key",
            "gateway",
            "gateway-bedrock",
        ]
    } else {
        vec![
            "claude-ai-login",
            "console-login",
            "anthropic-api-key",
            "gateway",
            "gateway-bedrock",
        ]
    }
}

fn claude_auth_methods_for_environment(is_remote: bool) -> Vec<AiAuthMethod> {
    let gateway = AiAuthMethod {
        id: "gateway".to_string(),
        name: "Custom gateway".to_string(),
        description: "Use a custom Anthropic-compatible gateway.".to_string(),
    };
    let bedrock_gateway = AiAuthMethod {
        id: "gateway-bedrock".to_string(),
        name: "Bedrock gateway".to_string(),
        description: "Use a custom Bedrock-compatible Claude gateway.".to_string(),
    };

    if is_remote {
        return vec![
            AiAuthMethod {
                id: "claude-login".to_string(),
                name: "Log in with Claude".to_string(),
                description:
                    "Open Claude's terminal login flow for remote or no-browser environments."
                        .to_string(),
            },
            AiAuthMethod {
                id: "anthropic-api-key".to_string(),
                name: "Anthropic API key".to_string(),
                description: "Use an Anthropic API key stored locally.".to_string(),
            },
            gateway,
            bedrock_gateway,
        ];
    }

    vec![
        AiAuthMethod {
            id: "claude-ai-login".to_string(),
            name: "Claude subscription".to_string(),
            description: "Open a terminal-based Claude subscription login flow.".to_string(),
        },
        AiAuthMethod {
            id: "console-login".to_string(),
            name: "Anthropic Console".to_string(),
            description: "Open a terminal-based Anthropic Console login flow.".to_string(),
        },
        AiAuthMethod {
            id: "anthropic-api-key".to_string(),
            name: "Anthropic API key".to_string(),
            description: "Use an Anthropic API key stored locally.".to_string(),
        },
        gateway,
        bedrock_gateway,
    ]
}

fn validate_claude_gateway_url(raw: &str) -> Result<(), String> {
    let parsed =
        reqwest::Url::parse(raw.trim()).map_err(|_| "Enter a valid gateway URL.".to_string())?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Gateway URL must not include embedded credentials.".to_string());
    }
    let host = parsed
        .host_str()
        .filter(|host| !host.trim().is_empty())
        .ok_or_else(|| "Enter a valid gateway URL.".to_string())?;

    match parsed.scheme() {
        "https" => Ok(()),
        "http" if is_loopback_gateway_hostname(host) => Ok(()),
        "http" => Err("HTTP gateways are only allowed for localhost.".to_string()),
        _ => Err("Gateway URL must use HTTPS.".to_string()),
    }
}

fn is_loopback_gateway_hostname(hostname: &str) -> bool {
    let normalized = hostname
        .trim_matches(|ch| ch == '[' || ch == ']')
        .trim_end_matches('.')
        .to_ascii_lowercase();

    if normalized == "localhost" || normalized.ends_with(".localhost") || normalized == "::1" {
        return true;
    }

    normalized
        .parse::<std::net::Ipv4Addr>()
        .map(|addr| addr.octets()[0] == 127)
        .unwrap_or(false)
}

impl ClaudeProviderRouting {
    fn normalized(self) -> Result<Self, String> {
        match self {
            Self::Default => Ok(Self::Default),
            Self::Anthropic { base_url } => Ok(Self::Anthropic {
                base_url: normalize_claude_provider_url(base_url)?,
            }),
            Self::Bedrock { base_url } => Ok(Self::Bedrock {
                base_url: normalize_claude_provider_url(base_url)?,
            }),
            Self::Vertex {
                base_url,
                project_id,
                region,
            } => Ok(Self::Vertex {
                base_url: normalize_claude_provider_url(base_url)?,
                project_id: normalize_required_provider_value(project_id, "Project ID")?,
                region: normalize_required_provider_value(region, "Region")?,
            }),
        }
    }
}

fn normalize_claude_provider_url(value: String) -> Result<String, String> {
    let value = value.trim().to_string();
    validate_claude_gateway_url(&value)?;
    Ok(value)
}

fn normalize_required_provider_value(value: String, label: &str) -> Result<String, String> {
    normalize_optional_string(value).ok_or_else(|| format!("{label} is required."))
}

fn effective_claude_provider_routing(setup: &RuntimeSetupState) -> ClaudeProviderRouting {
    if let Some(routing) = setup.claude_provider_routing.clone() {
        return routing
            .normalized()
            .unwrap_or(ClaudeProviderRouting::Default);
    }

    claude_provider_routing_from_lookup(|key| setup.env.get(key).cloned())
        .or_else(|| claude_provider_routing_from_lookup(|key| std::env::var(key).ok()))
        .unwrap_or(ClaudeProviderRouting::Default)
}

fn claude_provider_process_routing(
    runtime_id: &str,
    setup: &RuntimeSetupState,
) -> Result<ClaudeProviderProcessRouting, String> {
    if runtime_id != CLAUDE_RUNTIME_ID {
        return Ok(ClaudeProviderProcessRouting::Inherit);
    }
    let Some(routing) = setup.claude_provider_routing.clone() else {
        // Existing gateway and inherited environment configurations keep their
        // established launch path. Only the new typed setting owns ACP provider calls.
        return Ok(ClaudeProviderProcessRouting::Inherit);
    };
    let routing = routing.normalized()?;
    if routing == ClaudeProviderRouting::Default {
        return Ok(ClaudeProviderProcessRouting::Default);
    }
    Ok(ClaudeProviderProcessRouting::Configure(
        ClaudeProviderSnapshot {
            routing,
            headers: effective_claude_provider_headers(setup)?,
        },
    ))
}

fn effective_claude_provider_headers(
    setup: &RuntimeSetupState,
) -> Result<HashMap<String, String>, String> {
    let raw = std::env::var("ANTHROPIC_CUSTOM_HEADERS")
        .ok()
        .and_then(normalize_optional_string)
        .or_else(|| {
            setup
                .env
                .get("ANTHROPIC_CUSTOM_HEADERS")
                .cloned()
                .and_then(normalize_optional_string)
        });
    raw.map(|value| parse_claude_provider_headers(&value))
        .transpose()
        .map(Option::unwrap_or_default)
}

fn parse_claude_provider_headers(value: &str) -> Result<HashMap<String, String>, String> {
    let mut headers = HashMap::new();
    for line in value.lines().map(str::trim).filter(|line| !line.is_empty()) {
        let Some((name, value)) = line.split_once(':') else {
            return Err(
                "Custom provider headers must use one 'Name: value' header per line.".to_string(),
            );
        };
        let name = name.trim();
        if name.is_empty() {
            return Err(
                "Custom provider headers must use one 'Name: value' header per line.".to_string(),
            );
        }
        headers.insert(name.to_string(), value.trim().to_string());
    }
    Ok(headers)
}

fn claude_provider_routing_from_lookup(
    mut value_for: impl FnMut(&str) -> Option<String>,
) -> Option<ClaudeProviderRouting> {
    let vertex_base_url =
        value_for("ANTHROPIC_VERTEX_BASE_URL").and_then(normalize_optional_string);
    let vertex_project_id =
        value_for("ANTHROPIC_VERTEX_PROJECT_ID").and_then(normalize_optional_string);
    let vertex_region = value_for("CLOUD_ML_REGION").and_then(normalize_optional_string);
    if let (Some(base_url), Some(project_id), Some(region)) =
        (vertex_base_url, vertex_project_id, vertex_region)
    {
        if let Ok(routing) = (ClaudeProviderRouting::Vertex {
            base_url,
            project_id,
            region,
        })
        .normalized()
        {
            return Some(routing);
        }
    }
    if let Some(routing) = value_for("ANTHROPIC_BEDROCK_BASE_URL")
        .and_then(normalize_optional_string)
        .and_then(|base_url| {
            ClaudeProviderRouting::Bedrock { base_url }
                .normalized()
                .ok()
        })
    {
        return Some(routing);
    }
    if let Some(base_url) = value_for("ANTHROPIC_BASE_URL").and_then(normalize_optional_string) {
        return ClaudeProviderRouting::Anthropic { base_url }
            .normalized()
            .ok();
    }
    None
}

fn update_auth_state(
    setup: &mut RuntimeSetupState,
    runtime_id: &str,
    input: AiRuntimeSetupPayload,
) -> Result<(), String> {
    let explicit_provider_routing = match input.claude_provider_routing.clone() {
        Some(_) if runtime_id != CLAUDE_RUNTIME_ID => {
            return Err("Provider routing is only supported for Claude.".to_string());
        }
        Some(routing) => Some(routing.normalized()?),
        None => None,
    };
    let anthropic_gateway_url_touched =
        input.gateway_base_url.is_some() || input.anthropic_base_url.is_some();
    let bedrock_gateway_url_touched = input.anthropic_bedrock_base_url.is_some();
    let gateway_url_touched = anthropic_gateway_url_touched || bedrock_gateway_url_touched;
    let gateway_auth_method = if bedrock_gateway_url_touched
        || (!anthropic_gateway_url_touched
            && setup
                .env
                .get("ANTHROPIC_BEDROCK_BASE_URL")
                .is_some_and(|value| !value.is_empty()))
    {
        "gateway-bedrock"
    } else {
        "gateway"
    };
    let gateway_headers_patch = input
        .anthropic_custom_headers
        .clone()
        .or_else(|| input.gateway_headers.clone());
    let provider_headers_touched = explicit_provider_routing.is_some();
    let gateway_config_touched = runtime_id == CLAUDE_RUNTIME_ID
        && (gateway_url_touched || (gateway_headers_patch.is_some() && !provider_headers_touched));
    let gateway_base_url = input
        .gateway_base_url
        .as_ref()
        .or(input.anthropic_base_url.as_ref())
        .and_then(|value| normalize_optional_string(value.clone()));
    let bedrock_gateway_base_url = input
        .anthropic_bedrock_base_url
        .as_ref()
        .and_then(|value| normalize_optional_string(value.clone()));
    if let Some(value) = gateway_base_url.as_deref() {
        validate_claude_gateway_url(value)?;
    }
    if let Some(value) = bedrock_gateway_base_url.as_deref() {
        validate_claude_gateway_url(value)?;
    }

    let mut touched_auth = false;
    if runtime_id == CODEX_RUNTIME_ID {
        if let Some(patch) = input.openai_api_key.clone() {
            touched_auth |= apply_secret_patch(setup, "OPENAI_API_KEY", patch, "openai-api-key");
        }
        if let Some(patch) = input.codex_api_key.clone() {
            touched_auth |= apply_secret_patch(setup, "CODEX_API_KEY", patch, "codex-api-key");
        }
    }
    if runtime_id == CLAUDE_RUNTIME_ID {
        if let Some(patch) = input.anthropic_api_key.clone() {
            touched_auth |=
                apply_secret_patch(setup, "ANTHROPIC_API_KEY", patch, "anthropic-api-key");
        }
        if let Some(patch) = input.anthropic_auth_token.clone() {
            let auth_method = if gateway_url_touched || gateway_headers_patch.is_some() {
                gateway_auth_method
            } else {
                "console-login"
            };
            touched_auth |= apply_secret_patch(setup, "ANTHROPIC_AUTH_TOKEN", patch, auth_method);
        }
        if let Some(patch) = gateway_headers_patch {
            if provider_headers_touched {
                apply_provider_secret_patch(setup, "ANTHROPIC_CUSTOM_HEADERS", patch);
            } else {
                touched_auth |= apply_secret_patch(
                    setup,
                    "ANTHROPIC_CUSTOM_HEADERS",
                    patch,
                    gateway_auth_method,
                );
            }
        }
        if anthropic_gateway_url_touched {
            if let Some(value) = gateway_base_url {
                setup.env.insert("ANTHROPIC_BASE_URL".to_string(), value);
                setup.env.remove("ANTHROPIC_BEDROCK_BASE_URL");
                setup.env.remove("CLAUDE_CODE_USE_BEDROCK");
                setup.env.remove("AWS_BEARER_TOKEN_BEDROCK");
            } else {
                setup.env.remove("ANTHROPIC_BASE_URL");
            }
            touched_auth = true;
        }
        if bedrock_gateway_url_touched {
            if let Some(value) = bedrock_gateway_base_url {
                setup
                    .env
                    .insert("ANTHROPIC_BEDROCK_BASE_URL".to_string(), value);
                setup
                    .env
                    .insert("CLAUDE_CODE_USE_BEDROCK".to_string(), "1".to_string());
                setup.env.remove("ANTHROPIC_BASE_URL");
                setup.env.remove("ANTHROPIC_AUTH_TOKEN");
            } else {
                setup.env.remove("ANTHROPIC_BEDROCK_BASE_URL");
                setup.env.remove("CLAUDE_CODE_USE_BEDROCK");
                setup.env.remove("AWS_BEARER_TOKEN_BEDROCK");
            }
            touched_auth = true;
        }
        if let Some(routing) = explicit_provider_routing {
            setup.claude_provider_routing = Some(routing);
        } else if gateway_url_touched {
            // Existing gateway updates remain authoritative and are projected
            // through the resolver without rewriting their persisted shape.
            setup.claude_provider_routing = None;
        }
    }
    if runtime_id == GROK_RUNTIME_ID {
        if let Some(patch) = input.xai_api_key.clone() {
            touched_auth |= apply_secret_patch(setup, "XAI_API_KEY", patch, "xai-api-key");
        }
    }
    if runtime_id == KILO_RUNTIME_ID {
        if let Some(patch) = input.kilo_api_key.clone() {
            touched_auth |= apply_secret_patch(setup, "KILO_API_KEY", patch, "kilo-api-key");
        }
    }

    refresh_runtime_setup_flags(runtime_id, setup);
    if setup.has_gateway_config && gateway_config_touched {
        setup.auth_method = Some(gateway_auth_method.to_string());
        touched_auth = true;
    }
    if touched_auth {
        setup.auth_ready = has_local_auth_config(runtime_id, setup);
        if setup.auth_ready
            && !setup
                .auth_method
                .as_deref()
                .is_some_and(|method| auth_method_has_local_config(setup, method))
        {
            setup.auth_method = local_auth_method_for_runtime(runtime_id, setup);
        }
        setup.suppress_persisted_auth = false;
        setup.auth_invalidated_at_ms = None;
        setup.message = None;
    }
    Ok(())
}

fn apply_secret_patch(
    setup: &mut RuntimeSetupState,
    env_key: &str,
    patch: AiSecretPatch,
    auth_method: &str,
) -> bool {
    match patch.action.as_str() {
        "set" => {
            if let Some(value) = patch.value.and_then(normalize_optional_string) {
                setup.env.insert(env_key.to_string(), value);
                setup.auth_method = Some(auth_method.to_string());
                setup.auth_ready = true;
                setup.message = None;
                return true;
            }
        }
        "clear" => {
            setup.env.remove(env_key);
            setup.auth_ready = false;
            setup.auth_method = None;
            setup.message = None;
            return true;
        }
        _ => {}
    }
    false
}

fn apply_provider_secret_patch(setup: &mut RuntimeSetupState, env_key: &str, patch: AiSecretPatch) {
    match patch.action.as_str() {
        "set" => {
            if let Some(value) = patch.value.and_then(normalize_optional_string) {
                setup.env.insert(env_key.to_string(), value);
            }
        }
        "clear" => {
            setup.env.remove(env_key);
        }
        _ => {}
    }
}

fn build_prompt_with_attachments(
    content: &str,
    attachments: &[AiAttachmentInput],
    vault_root: Option<&Path>,
    additional_roots: &[PathBuf],
    runtime_id: Option<&str>,
) -> Result<String, String> {
    let image_limits = native_image_attachment_limits_for_runtime(runtime_id);
    validate_image_attachment_policy(attachments, &image_limits)?;

    let mut context_parts = Vec::new();
    for attachment in attachments {
        if let Some(content) = attachment.content.as_deref() {
            let tag = if attachment.attachment_type.as_deref() == Some("selection") {
                "attached_selection"
            } else {
                "attached_note"
            };
            context_parts.push(format!(
                "<{tag} name=\"{}\">\n{}\n</{tag}>",
                attachment.label, content
            ));
            continue;
        }

        match attachment.attachment_type.as_deref() {
            Some("folder") => {
                if let Some(folder_rel) = attachment.note_id.as_deref() {
                    context_parts.push(format!(
                        "<attached_folder name=\"{}\" path=\"{}\" />",
                        attachment.label.trim_start_matches("Folder "),
                        folder_rel
                    ));
                }
            }
            Some("audio") => {
                if let Some(transcription) = attachment.transcription.as_deref() {
                    let source = attachment.file_path.as_deref().unwrap_or("audio");
                    context_parts.push(format!(
                        "<attached_audio name=\"{}\" source=\"{}\">\n[Transcription]\n{}\n</attached_audio>",
                        attachment.label, source, transcription
                    ));
                }
            }
            Some("file") => {
                if let Some(bytes) = attachment.managed_bytes.as_deref() {
                    context_parts.push(format!(
                        "<attached_image name=\"{}\" type=\"{}\" size=\"{}\" />",
                        attachment.label,
                        attachment
                            .mime_type
                            .as_deref()
                            .unwrap_or("application/octet-stream"),
                        bytes.len()
                    ));
                    continue;
                }
                if let Some(file_path) = attachment
                    .file_path
                    .as_deref()
                    .or(attachment.path.as_deref())
                {
                    append_file_attachment(
                        &mut context_parts,
                        attachment,
                        file_path,
                        vault_root,
                        additional_roots,
                    )?;
                }
            }
            _ => {
                if let Some(path) = attachment.path.as_deref() {
                    let path = allowed_attachment_path(path, vault_root, additional_roots)?;
                    match std::fs::read_to_string(&path) {
                        Ok(file_content) => context_parts.push(format!(
                            "<attached_note name=\"{}\">\n{}\n</attached_note>",
                            attachment.label, file_content
                        )),
                        Err(error) => context_parts.push(format!(
                            "<attached_note name=\"{}\">\n[Error reading note: {}]\n</attached_note>",
                            attachment.label, error
                        )),
                    }
                }
            }
        }
    }

    if context_parts.is_empty() {
        return Ok(content.to_string());
    }
    Ok(format!("{}\n\n{}", context_parts.join("\n\n"), content))
}

fn build_prompt_blocks_with_attachments(
    content: &str,
    attachments: &[AiAttachmentInput],
    vault_root: Option<&Path>,
    additional_roots: &[PathBuf],
    capabilities: AcpPromptCapabilities,
    runtime_id: Option<&str>,
) -> Result<Vec<ContentBlock>, String> {
    if !capabilities.embedded_context && !capabilities.image {
        return build_prompt_with_attachments(
            content,
            attachments,
            vault_root,
            additional_roots,
            runtime_id,
        )
        .map(|content| vec![ContentBlock::from(content)]);
    }

    let image_limits = native_image_attachment_limits_for_runtime(runtime_id);
    validate_image_attachment_policy(attachments, &image_limits)?;

    let mut blocks = Vec::new();
    let mut text_context_parts = Vec::new();

    for attachment in attachments {
        if let Some(content) = attachment.content.as_deref() {
            if capabilities.embedded_context {
                blocks.push(embedded_text_resource_block(
                    content,
                    attachment_resource_uri(attachment, "selection"),
                    text_attachment_mime(attachment),
                ));
            } else {
                let tag = if attachment.attachment_type.as_deref() == Some("selection") {
                    "attached_selection"
                } else {
                    "attached_note"
                };
                text_context_parts.push(format!(
                    "<{tag} name=\"{}\">\n{}\n</{tag}>",
                    attachment.label, content
                ));
            }
            continue;
        }

        match attachment.attachment_type.as_deref() {
            Some("folder") => {
                if let Some(folder_rel) = attachment.note_id.as_deref() {
                    text_context_parts.push(format!(
                        "<attached_folder name=\"{}\" path=\"{}\" />",
                        attachment.label.trim_start_matches("Folder "),
                        folder_rel
                    ));
                }
            }
            Some("audio") => {
                if let Some(transcription) = attachment.transcription.as_deref() {
                    if capabilities.embedded_context {
                        blocks.push(embedded_text_resource_block(
                            transcription,
                            attachment_resource_uri(attachment, "audio"),
                            Some("text/plain".to_string()),
                        ));
                    } else {
                        let source = attachment.file_path.as_deref().unwrap_or("audio");
                        text_context_parts.push(format!(
                            "<attached_audio name=\"{}\" source=\"{}\">\n[Transcription]\n{}\n</attached_audio>",
                            attachment.label, source, transcription
                        ));
                    }
                }
            }
            Some("file") => {
                if let Some(bytes) = attachment.managed_bytes.as_deref() {
                    let mime = attachment
                        .mime_type
                        .as_deref()
                        .unwrap_or("application/octet-stream");
                    if bytes.len() as u64 > image_limits.max_bytes {
                        return Err(format!(
                            "Image attachment is too large for {}: {} exceeds the {} byte limit.",
                            image_limits.runtime_label,
                            bytes.len(),
                            image_limits.max_bytes
                        ));
                    }
                    if capabilities.image {
                        blocks.push(ContentBlock::Image(
                            ImageContent::new(BASE64_STANDARD.encode(bytes), mime.to_string())
                                .uri(attachment_resource_uri(attachment, "attachment")),
                        ));
                    } else {
                        text_context_parts.push(format!(
                            "<attached_image name=\"{}\" type=\"{}\" size=\"{}\" />",
                            attachment.label,
                            mime,
                            bytes.len()
                        ));
                    }
                    continue;
                }
                if let Some(file_path) = attachment
                    .file_path
                    .as_deref()
                    .or(attachment.path.as_deref())
                {
                    append_file_attachment_blocks(
                        &mut blocks,
                        &mut text_context_parts,
                        attachment,
                        file_path,
                        FileAttachmentBuildContext {
                            vault_root,
                            additional_roots,
                            capabilities,
                            image_limits: &image_limits,
                        },
                    )?;
                }
            }
            _ => {
                if let Some(path) = attachment.path.as_deref() {
                    let path = allowed_attachment_path(path, vault_root, additional_roots)?;
                    if capabilities.embedded_context {
                        match std::fs::read_to_string(&path) {
                            Ok(file_content) => blocks.push(embedded_text_resource_block(
                                &file_content,
                                path_resource_uri(&path, attachment),
                                text_attachment_mime(attachment),
                            )),
                            Err(error) => text_context_parts.push(format!(
                                "<attached_note name=\"{}\">\n[Error reading note: {}]\n</attached_note>",
                                attachment.label, error
                            )),
                        }
                    } else {
                        match std::fs::read_to_string(&path) {
                            Ok(file_content) => text_context_parts.push(format!(
                                "<attached_note name=\"{}\">\n{}\n</attached_note>",
                                attachment.label, file_content
                            )),
                            Err(error) => text_context_parts.push(format!(
                                "<attached_note name=\"{}\">\n[Error reading note: {}]\n</attached_note>",
                                attachment.label, error
                            )),
                        }
                    }
                }
            }
        }
    }

    let prompt_text = if capabilities.embedded_context {
        prompt_without_embedded_attachment_references(content, attachments)
    } else {
        content.to_string()
    };
    let prompt_text = if text_context_parts.is_empty() {
        prompt_text
    } else if prompt_text.is_empty() {
        text_context_parts.join("\n\n")
    } else {
        format!("{}\n\n{}", text_context_parts.join("\n\n"), prompt_text)
    };
    if !prompt_text.trim().is_empty() {
        blocks.push(ContentBlock::from(prompt_text));
    }
    if blocks.is_empty() {
        blocks.push(ContentBlock::from(content.to_string()));
    }
    Ok(blocks)
}

fn embedded_text_resource_block(
    text: &str,
    uri: String,
    mime_type: Option<String>,
) -> ContentBlock {
    ContentBlock::Resource(EmbeddedResource::new(
        EmbeddedResourceResource::TextResourceContents(
            TextResourceContents::new(text.to_string(), uri).mime_type(mime_type),
        ),
    ))
}

#[derive(Debug, Clone, Copy)]
struct NativeImageAttachmentLimits {
    runtime_label: &'static str,
    max_bytes: u64,
    max_images_per_message: usize,
    allowed_mime_types: &'static [&'static str],
}

struct FileAttachmentBuildContext<'a> {
    vault_root: Option<&'a Path>,
    additional_roots: &'a [PathBuf],
    capabilities: AcpPromptCapabilities,
    image_limits: &'a NativeImageAttachmentLimits,
}

const DEFAULT_NATIVE_IMAGE_MIME_TYPES: &[&str] =
    &["image/png", "image/jpeg", "image/gif", "image/webp"];
const CONSERVATIVE_NATIVE_IMAGE_MIME_TYPES: &[&str] = &["image/png", "image/jpeg", "image/webp"];
const GROK_NATIVE_IMAGE_MIME_TYPES: &[&str] = &["image/png", "image/jpeg"];

fn native_image_attachment_limits_for_runtime(
    runtime_id: Option<&str>,
) -> NativeImageAttachmentLimits {
    match runtime_id {
        Some(CODEX_RUNTIME_ID) => NativeImageAttachmentLimits {
            runtime_label: "Codex",
            max_bytes: MAX_NATIVE_IMAGE_ATTACHMENT_BYTES,
            max_images_per_message: MAX_NATIVE_IMAGE_ATTACHMENTS_PER_MESSAGE,
            allowed_mime_types: DEFAULT_NATIVE_IMAGE_MIME_TYPES,
        },
        Some(CLAUDE_RUNTIME_ID) => NativeImageAttachmentLimits {
            runtime_label: "Claude",
            max_bytes: CONSERVATIVE_NATIVE_BASE64_RAW_IMAGE_ATTACHMENT_BYTES,
            max_images_per_message: MAX_NATIVE_IMAGE_ATTACHMENTS_PER_MESSAGE,
            allowed_mime_types: DEFAULT_NATIVE_IMAGE_MIME_TYPES,
        },
        Some(GROK_RUNTIME_ID) => NativeImageAttachmentLimits {
            runtime_label: "Grok",
            max_bytes: GROK_NATIVE_IMAGE_ATTACHMENT_BYTES,
            max_images_per_message: MAX_NATIVE_IMAGE_ATTACHMENTS_PER_MESSAGE,
            allowed_mime_types: GROK_NATIVE_IMAGE_MIME_TYPES,
        },
        Some(KILO_RUNTIME_ID) => NativeImageAttachmentLimits {
            runtime_label: "Kilo",
            max_bytes: CONSERVATIVE_NATIVE_BASE64_RAW_IMAGE_ATTACHMENT_BYTES,
            max_images_per_message: MAX_NATIVE_IMAGE_ATTACHMENTS_PER_MESSAGE,
            allowed_mime_types: CONSERVATIVE_NATIVE_IMAGE_MIME_TYPES,
        },
        Some(OPENCODE_RUNTIME_ID) => NativeImageAttachmentLimits {
            runtime_label: "OpenCode",
            max_bytes: CONSERVATIVE_NATIVE_BASE64_RAW_IMAGE_ATTACHMENT_BYTES,
            max_images_per_message: MAX_NATIVE_IMAGE_ATTACHMENTS_PER_MESSAGE,
            allowed_mime_types: CONSERVATIVE_NATIVE_IMAGE_MIME_TYPES,
        },
        Some(runtime_id) if is_custom_acp_runtime_id(runtime_id) => NativeImageAttachmentLimits {
            runtime_label: "this custom ACP runtime",
            max_bytes: CONSERVATIVE_NATIVE_BASE64_RAW_IMAGE_ATTACHMENT_BYTES,
            max_images_per_message: MAX_NATIVE_IMAGE_ATTACHMENTS_PER_MESSAGE,
            allowed_mime_types: CONSERVATIVE_NATIVE_IMAGE_MIME_TYPES,
        },
        _ => NativeImageAttachmentLimits {
            runtime_label: "this provider",
            max_bytes: MAX_NATIVE_IMAGE_ATTACHMENT_BYTES,
            max_images_per_message: MAX_NATIVE_IMAGE_ATTACHMENTS_PER_MESSAGE,
            allowed_mime_types: DEFAULT_NATIVE_IMAGE_MIME_TYPES,
        },
    }
}

fn is_supported_native_image_mime(mime: &str, limits: &NativeImageAttachmentLimits) -> bool {
    limits.allowed_mime_types.contains(&mime)
}

fn validate_image_attachment_policy(
    attachments: &[AiAttachmentInput],
    limits: &NativeImageAttachmentLimits,
) -> Result<(), String> {
    let mut image_count = 0;

    for attachment in attachments {
        if attachment.attachment_type.as_deref() != Some("file") {
            continue;
        }

        let Some(mime) = attachment.mime_type.as_deref() else {
            continue;
        };
        if !mime.starts_with("image/") {
            continue;
        }

        image_count += 1;
        if !is_supported_native_image_mime(mime, limits) {
            return Err(format!(
                "Unsupported image attachment type for {}: {}.",
                limits.runtime_label, mime
            ));
        }
    }

    if image_count > limits.max_images_per_message {
        return Err(format!(
            "Too many image attachments for {}: {} exceeds the {} image limit.",
            limits.runtime_label, image_count, limits.max_images_per_message
        ));
    }

    Ok(())
}

fn append_file_attachment_blocks(
    blocks: &mut Vec<ContentBlock>,
    text_context_parts: &mut Vec<String>,
    attachment: &AiAttachmentInput,
    file_path: &str,
    context: FileAttachmentBuildContext<'_>,
) -> Result<(), String> {
    let path = allowed_attachment_path(file_path, context.vault_root, context.additional_roots)?;
    let mime = attachment
        .mime_type
        .as_deref()
        .unwrap_or("application/octet-stream");
    let rel_path = display_attachment_path(&path, context.vault_root);

    if mime == "application/pdf" {
        text_context_parts.push(format!(
            "<attached_pdf name=\"{}\" path=\"{}\" />",
            attachment.label, rel_path
        ));
    } else if mime.starts_with("text/") || mime == "application/json" {
        if context.capabilities.embedded_context {
            match std::fs::read_to_string(&path) {
                Ok(text) => blocks.push(embedded_text_resource_block(
                    &text,
                    path_resource_uri(&path, attachment),
                    Some(mime.to_string()),
                )),
                Err(error) => text_context_parts.push(format!(
                    "<attached_file name=\"{}\" type=\"{}\">\n[Error reading file: {}]\n</attached_file>",
                    attachment.label, mime, error
                )),
            }
        } else {
            match std::fs::read_to_string(&path) {
                Ok(text) => text_context_parts.push(format!(
                    "<attached_file name=\"{}\" type=\"{}\">\n{}\n</attached_file>",
                    attachment.label, mime, text
                )),
                Err(error) => text_context_parts.push(format!(
                    "<attached_file name=\"{}\" type=\"{}\">\n[Error reading file: {}]\n</attached_file>",
                    attachment.label, mime, error
                )),
            }
        }
    } else if mime.starts_with("image/") {
        let size = std::fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0);
        if context.capabilities.image {
            if size > context.image_limits.max_bytes {
                return Err(format!(
                    "Image attachment is too large for {}: {} exceeds the {} byte limit.",
                    context.image_limits.runtime_label, rel_path, context.image_limits.max_bytes
                ));
            }
            match std::fs::read(&path) {
                Ok(bytes) => blocks.push(ContentBlock::Image(
                    ImageContent::new(BASE64_STANDARD.encode(bytes), mime.to_string())
                        .uri(path_resource_uri(&path, attachment)),
                )),
                Err(error) => text_context_parts.push(format!(
                    "<attached_image name=\"{}\" type=\"{}\" path=\"{}\" size=\"{}\">\n[Error reading image: {}]\n</attached_image>",
                    attachment.label, mime, rel_path, size, error
                )),
            }
        } else {
            text_context_parts.push(format!(
                "<attached_image name=\"{}\" type=\"{}\" path=\"{}\" size=\"{}\" />",
                attachment.label, mime, rel_path, size
            ));
        }
    } else {
        let size = std::fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0);
        text_context_parts.push(format!(
            "<attached_file name=\"{}\" type=\"{}\">\n[Binary file: {} bytes]\n</attached_file>",
            attachment.label, mime, size
        ));
    }

    Ok(())
}

fn prompt_without_embedded_attachment_references(
    content: &str,
    attachments: &[AiAttachmentInput],
) -> String {
    let mut prompt = content.to_string();
    for attachment in attachments {
        if attachment.attachment_type.as_deref() != Some("selection") {
            continue;
        }
        let (Some(path), Some(start_line), Some(end_line)) = (
            attachment.path.as_deref(),
            attachment.start_line,
            attachment.end_line,
        ) else {
            continue;
        };
        prompt = prompt.replace(&format!("{path}:{start_line}-{end_line}"), "");
    }
    prompt.trim().to_string()
}

fn text_attachment_mime(attachment: &AiAttachmentInput) -> Option<String> {
    attachment.mime_type.clone().or_else(|| {
        attachment
            .path
            .as_deref()
            .or(attachment.file_path.as_deref())
            .and_then(|path| {
                if path.ends_with(".md") || path.ends_with(".markdown") {
                    Some("text/markdown".to_string())
                } else if path.ends_with(".json") {
                    Some("application/json".to_string())
                } else if path.ends_with(".txt") {
                    Some("text/plain".to_string())
                } else {
                    None
                }
            })
    })
}

fn attachment_resource_uri(attachment: &AiAttachmentInput, fallback_kind: &str) -> String {
    if let Some(attachment_id) = attachment.managed_attachment_id.as_deref() {
        return format!("neverwrite://ai-attachment/{attachment_id}");
    }
    let source = attachment
        .file_path
        .as_deref()
        .or(attachment.path.as_deref())
        .or(attachment.note_id.as_deref())
        .unwrap_or(&attachment.label);
    let mut uri = if source.contains("://") {
        source.to_string()
    } else if Path::new(source).is_absolute() {
        format!("file://{source}")
    } else {
        format!(
            "neverwrite://{fallback_kind}/{}",
            source.replace(' ', "%20")
        )
    };
    if let (Some(start_line), Some(end_line)) = (attachment.start_line, attachment.end_line) {
        if start_line == end_line {
            uri.push_str(&format!("#L{start_line}"));
        } else {
            uri.push_str(&format!("#L{start_line}-L{end_line}"));
        }
    }
    uri
}

fn path_resource_uri(path: &Path, attachment: &AiAttachmentInput) -> String {
    let mut uri = format!("file://{}", path.display());
    if let (Some(start_line), Some(end_line)) = (attachment.start_line, attachment.end_line) {
        if start_line == end_line {
            uri.push_str(&format!("#L{start_line}"));
        } else {
            uri.push_str(&format!("#L{start_line}-L{end_line}"));
        }
    }
    uri
}

fn append_file_attachment(
    context_parts: &mut Vec<String>,
    attachment: &AiAttachmentInput,
    file_path: &str,
    vault_root: Option<&Path>,
    additional_roots: &[PathBuf],
) -> Result<(), String> {
    let path = allowed_attachment_path(file_path, vault_root, additional_roots)?;
    let mime = attachment
        .mime_type
        .as_deref()
        .unwrap_or("application/octet-stream");
    let rel_path = display_attachment_path(&path, vault_root);

    if mime == "application/pdf" {
        context_parts.push(format!(
            "<attached_pdf name=\"{}\" path=\"{}\" />",
            attachment.label, rel_path
        ));
    } else if mime.starts_with("text/") || mime == "application/json" {
        match std::fs::read_to_string(&path) {
            Ok(text) => context_parts.push(format!(
                "<attached_file name=\"{}\" type=\"{}\">\n{}\n</attached_file>",
                attachment.label, mime, text
            )),
            Err(error) => context_parts.push(format!(
                "<attached_file name=\"{}\" type=\"{}\">\n[Error reading file: {}]\n</attached_file>",
                attachment.label, mime, error
            )),
        }
    } else if mime.starts_with("image/") {
        let size = std::fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0);
        context_parts.push(format!(
            "<attached_image name=\"{}\" type=\"{}\" path=\"{}\" size=\"{}\" />",
            attachment.label, mime, rel_path, size
        ));
    } else {
        let size = std::fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0);
        context_parts.push(format!(
            "<attached_file name=\"{}\" type=\"{}\">\n[Binary file: {} bytes]\n</attached_file>",
            attachment.label, mime, size
        ));
    }

    Ok(())
}

fn allowed_attachment_path(
    raw_path: &str,
    vault_root: Option<&Path>,
    additional_roots: &[PathBuf],
) -> Result<PathBuf, String> {
    let path = PathBuf::from(raw_path)
        .canonicalize()
        .map_err(|error| error.to_string())?;
    if vault_root
        .and_then(|root| path.strip_prefix(root).ok())
        .is_some()
        || additional_roots
            .iter()
            .any(|root| path.strip_prefix(root).is_ok())
    {
        return Ok(path);
    }
    Err("Attachment path is outside the vault and approved additional roots.".to_string())
}

fn display_attachment_path(path: &Path, vault_root: Option<&Path>) -> String {
    vault_root
        .and_then(|root| path.strip_prefix(root).ok())
        .unwrap_or(path)
        .display()
        .to_string()
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
struct NormalizedAdditionalRoots {
    kept: Vec<PathBuf>,
    discarded: Vec<DiscardedAdditionalRoot>,
}

// Canonicalize each raw root. A path that no longer resolves on disk is
// dropped from `kept` and reported in `discarded` instead of failing the
// whole call, so a single broken root cannot make a persisted session
// unloadable. Empty/whitespace entries are filtered silently (input-side
// noise, not a disk-side problem worth surfacing).
fn normalize_additional_roots(raw_roots: Option<Vec<String>>) -> NormalizedAdditionalRoots {
    let mut result = NormalizedAdditionalRoots::default();
    for raw in raw_roots
        .unwrap_or_default()
        .into_iter()
        .filter_map(normalize_optional_string)
    {
        match PathBuf::from(&raw).canonicalize() {
            Ok(canonical) => {
                if canonical.is_dir() {
                    result.kept.push(canonical);
                } else {
                    result.discarded.push(DiscardedAdditionalRoot {
                        raw,
                        reason: DiscardedAdditionalRootReason::NotADirectory,
                    });
                }
            }
            Err(error) => {
                result.discarded.push(DiscardedAdditionalRoot {
                    raw,
                    reason: classify_canonicalize_error(&error),
                });
            }
        }
    }
    result
}

fn classify_canonicalize_error(error: &std::io::Error) -> DiscardedAdditionalRootReason {
    match error.kind() {
        std::io::ErrorKind::NotFound => DiscardedAdditionalRootReason::NotFound,
        std::io::ErrorKind::PermissionDenied => DiscardedAdditionalRootReason::PermissionDenied,
        _ => DiscardedAdditionalRootReason::Other {
            message: error.to_string(),
        },
    }
}

fn additional_roots_to_strings(additional_roots: &[PathBuf]) -> Vec<String> {
    additional_roots
        .iter()
        .map(|path| path.display().to_string())
        .collect()
}

fn input_from_args<T: for<'de> Deserialize<'de>>(args: &Value) -> Result<T, String> {
    serde_json::from_value(args.get("input").cloned().unwrap_or_else(|| args.clone()))
        .map_err(|error| error.to_string())
}

fn required_runtime_id(args: &Value) -> Result<String, String> {
    required_string(args, &["runtimeId", "runtime_id"])
}

fn required_string(args: &Value, names: &[&str]) -> Result<String, String> {
    names
        .iter()
        .find_map(|name| {
            args.get(*name)
                .and_then(Value::as_str)
                .map(ToString::to_string)
                .filter(|value| !value.is_empty())
        })
        .ok_or_else(|| format!("Missing argument: {}", names[0]))
}

fn validate_runtime_id(runtime_id: &str) -> Result<(), String> {
    RUNTIME_CATALOG.validate_id(runtime_id)
}

fn normalize_optional_string(value: String) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn default_executable_name(runtime_id: &str) -> &str {
    RUNTIME_CATALOG
        .definition(runtime_id)
        .map(|definition| definition.default_executable())
        .unwrap_or("unknown")
}

fn diagnostic_executable_names() -> Vec<&'static str> {
    RUNTIME_CATALOG
        .definitions()
        .map(|definition| definition.default_executable())
        .collect()
}

fn find_program_on_path(name: &str) -> Option<PathBuf> {
    if name.is_empty() {
        return None;
    }
    let executable_extensions = executable_extensions_for_path_lookup();
    let candidate = PathBuf::from(name);
    if candidate.components().count() > 1 {
        return find_executable_candidate(candidate, &executable_extensions);
    }
    let path_value = std::env::var_os("PATH")?;
    find_program_in_path_entries(
        name,
        std::env::split_paths(&path_value),
        &executable_extensions,
    )
}

fn find_program_in_path_entries<I>(
    name: &str,
    entries: I,
    executable_extensions: &[String],
) -> Option<PathBuf>
where
    I: IntoIterator<Item = PathBuf>,
{
    for entry in entries {
        if let Some(candidate) = find_executable_candidate(entry.join(name), executable_extensions)
        {
            return Some(candidate);
        }
    }
    None
}

fn find_executable_candidate(
    candidate: PathBuf,
    executable_extensions: &[String],
) -> Option<PathBuf> {
    if candidate.extension().is_some() {
        return is_executable_file(&candidate).then_some(candidate);
    }
    for extension in executable_extensions {
        let mut with_extension = candidate.as_os_str().to_os_string();
        with_extension.push(extension);
        let with_extension = PathBuf::from(with_extension);
        if is_executable_file(&with_extension) {
            return Some(with_extension);
        }
    }
    if is_executable_file(&candidate) {
        return Some(candidate);
    }
    None
}

#[cfg(target_os = "windows")]
fn executable_extensions_for_path_lookup() -> Vec<String> {
    parse_windows_pathext(
        std::env::var_os("PATHEXT")
            .map(|value| value.to_string_lossy().into_owned())
            .as_deref(),
    )
}

#[cfg(not(target_os = "windows"))]
fn executable_extensions_for_path_lookup() -> Vec<String> {
    Vec::new()
}

#[cfg(any(target_os = "windows", test))]
fn parse_windows_pathext(raw: Option<&str>) -> Vec<String> {
    let mut extensions = raw
        .unwrap_or("")
        .split(';')
        .filter_map(|extension| {
            let extension = extension.trim();
            if extension.is_empty() {
                return None;
            }
            let extension = if extension.starts_with('.') {
                extension.to_string()
            } else {
                format!(".{extension}")
            };
            Some(extension.to_ascii_lowercase())
        })
        .collect::<Vec<_>>();

    if extensions.is_empty() {
        extensions = [".exe", ".cmd", ".bat", ".com"]
            .into_iter()
            .map(ToString::to_string)
            .collect();
    }

    extensions
}

fn is_executable_file(path: &Path) -> bool {
    path.is_file()
}

fn release_auth_terminal_runtime_resources(
    master: &Arc<Mutex<Option<Box<dyn MasterPty + Send>>>>,
    writer: &Arc<Mutex<Option<Box<dyn Write + Send>>>>,
    child: &Arc<Mutex<Option<Box<dyn PtyChild + Send + Sync>>>>,
    killer: &Arc<Mutex<Option<Box<dyn ChildKiller + Send + Sync>>>>,
    terminate_process: bool,
) {
    if terminate_process {
        if let Ok(mut killer_guard) = killer.lock() {
            if let Some(killer) = killer_guard.as_mut() {
                let _ = killer.kill();
            }
        }
    }

    if let Ok(mut writer_guard) = writer.lock() {
        writer_guard.take();
    }
    if let Ok(mut child_guard) = child.lock() {
        child_guard.take();
    }
    if let Ok(mut killer_guard) = killer.lock() {
        killer_guard.take();
    }
    if let Ok(mut master_guard) = master.lock() {
        master_guard.take();
    }
}

fn spawn_auth_terminal_output_reader(
    mut reader: Box<dyn Read + Send>,
    context: AuthTerminalContext,
) {
    thread::spawn(move || {
        let mut buffer = [0_u8; AUTH_TERMINAL_OUTPUT_CHUNK_SIZE];
        let mut verified_auth = false;
        loop {
            if context.closed.load(Ordering::Relaxed) {
                break;
            }
            match reader.read(&mut buffer) {
                Ok(0) => break,
                Ok(read) => {
                    if context.closed.load(Ordering::Relaxed) {
                        break;
                    }
                    let chunk = String::from_utf8_lossy(&buffer[..read]).into_owned();
                    let session_id = match context.snapshot.lock() {
                        Ok(mut snapshot) => {
                            append_auth_terminal_buffer(&mut snapshot.buffer, &chunk);
                            if !verified_auth
                                && auth_terminal_output_indicates_success(
                                    &context.runtime_id,
                                    &snapshot.buffer,
                                )
                            {
                                mark_runtime_auth_verified(
                                    &context.session_state,
                                    Some(&context.setup_store),
                                    &context.runtime_id,
                                    &context.method_id,
                                );
                                verified_auth = true;
                            }
                            snapshot.session_id.clone()
                        }
                        Err(_) => break,
                    };
                    emit_auth_terminal_output(&context.event_tx, &session_id, chunk);
                }
                Err(error) => {
                    if !context.closed.load(Ordering::Relaxed) {
                        let (session_id, message) = match context.snapshot.lock() {
                            Ok(mut snapshot) => {
                                snapshot.status = AiAuthTerminalStatus::Error;
                                snapshot.error_message =
                                    Some(format!("Failed to read auth terminal output: {error}"));
                                (
                                    snapshot.session_id.clone(),
                                    snapshot.error_message.clone().unwrap_or_default(),
                                )
                            }
                            Err(_) => break,
                        };
                        emit_auth_terminal_error(&context.event_tx, &session_id, message);
                    }
                    break;
                }
            }
        }
    });
}

fn auth_terminal_output_indicates_success(runtime_id: &str, buffer: &str) -> bool {
    match runtime_id {
        OPENCODE_RUNTIME_ID => {
            let lower = buffer.to_ascii_lowercase();
            lower.contains("authentication successful")
                || lower.contains("login successful")
                || lower.contains("successfully authenticated")
                || lower.contains("successfully logged in")
        }
        GROK_RUNTIME_ID => {
            let lower = buffer.to_ascii_lowercase();
            lower.contains("authentication successful")
                || lower.contains("login successful")
                || lower.contains("logged in successfully")
                || lower.contains("successfully authenticated")
                || lower.contains("successfully logged in")
                || lower.contains("successfully signed in")
        }
        _ => false,
    }
}

fn acp_session_wire_cwd(_runtime_id: &str, cwd: &Path) -> PathBuf {
    cwd.to_path_buf()
}

fn acp_session_wire_path(_runtime_id: &str, path: &Path) -> PathBuf {
    path.to_path_buf()
}

fn acp_process_launch_cwd(_runtime_id: &str, cwd: &Path) -> PathBuf {
    cwd.to_path_buf()
}

fn spawn_auth_terminal_exit_monitor(
    handles: AuthTerminalProcessHandles,
    context: AuthTerminalContext,
) {
    thread::spawn(move || loop {
        if context.closed.load(Ordering::Relaxed) {
            break;
        }

        let exit_status = {
            let mut child_guard = match handles.child.lock() {
                Ok(child_guard) => child_guard,
                Err(_) => break,
            };
            let Some(process) = child_guard.as_mut() else {
                break;
            };

            match process.try_wait() {
                Ok(status) => status,
                Err(error) => {
                    let (session_id, message) = {
                        let mut snapshot_guard = match context.snapshot.lock() {
                            Ok(snapshot_guard) => snapshot_guard,
                            Err(_) => break,
                        };
                        snapshot_guard.status = AiAuthTerminalStatus::Error;
                        snapshot_guard.exit_code = None;
                        snapshot_guard.error_message =
                            Some(format!("Failed to monitor auth terminal process: {error}"));
                        (
                            snapshot_guard.session_id.clone(),
                            snapshot_guard.error_message.clone().unwrap_or_else(|| {
                                "Failed to monitor auth terminal process".to_string()
                            }),
                        )
                    };
                    release_auth_terminal_runtime_resources(
                        &handles.master,
                        &handles.writer,
                        &handles.child,
                        &handles.killer,
                        false,
                    );
                    emit_auth_terminal_error(&context.event_tx, &session_id, message);
                    break;
                }
            }
        };

        if let Some(exit_status) = exit_status {
            let exit_code = i32::try_from(exit_status.exit_code()).ok();
            if exit_code == Some(0) {
                mark_runtime_auth_verified(
                    &context.session_state,
                    Some(&context.setup_store),
                    &context.runtime_id,
                    &context.method_id,
                );
            }
            let snapshot = {
                let mut snapshot_guard = match context.snapshot.lock() {
                    Ok(snapshot_guard) => snapshot_guard,
                    Err(_) => break,
                };
                snapshot_guard.status = AiAuthTerminalStatus::Exited;
                snapshot_guard.exit_code = exit_code;
                snapshot_guard.error_message = None;
                snapshot_guard.clone()
            };
            release_auth_terminal_runtime_resources(
                &handles.master,
                &handles.writer,
                &handles.child,
                &handles.killer,
                false,
            );
            emit_auth_terminal_exited(&context.event_tx, &snapshot);
            break;
        }

        thread::sleep(AUTH_TERMINAL_MONITOR_INTERVAL);
    });
}

fn append_auth_terminal_buffer(buffer: &mut String, chunk: &str) {
    buffer.push_str(chunk);
    if buffer.len() <= MAX_TERMINAL_SUMMARY_CHARS {
        return;
    }
    let excess = buffer.len() - MAX_TERMINAL_SUMMARY_CHARS;
    let trim_to = buffer
        .char_indices()
        .map(|(index, _)| index)
        .find(|index| *index >= excess)
        .unwrap_or(excess);
    buffer.drain(..trim_to);
}

#[cfg(test)]
fn mark_runtime_auth_pending(
    session_state: &Arc<Mutex<NativeAiInner>>,
    runtime_id: &str,
    method_id: &str,
) {
    if let Ok(mut state) = session_state.lock() {
        let setup = state.setup.entry(runtime_id.to_string()).or_default();
        setup.auth_method = Some(method_id.to_string());
        setup.auth_ready = false;
        setup.suppress_persisted_auth = false;
        setup.auth_invalidated_at_ms = None;
        setup.message = None;
    }
}

fn mark_runtime_auth_verified(
    session_state: &Arc<Mutex<NativeAiInner>>,
    setup_store: Option<&RuntimeSetupStore>,
    runtime_id: &str,
    method_id: &str,
) {
    let _updating = setup_store.map(RuntimeSetupStore::begin_update);
    let setup_to_save = session_state.lock().ok().map(|mut state| {
        let setup = state.setup.entry(runtime_id.to_string()).or_default();
        setup.auth_method = Some(method_id.to_string());
        setup.auth_ready = true;
        setup.suppress_persisted_auth = false;
        setup.auth_invalidated_at_ms = None;
        setup.message = None;
        state.setup.clone()
    });

    if let (Some(setup_store), Some(setup)) = (setup_store, setup_to_save) {
        let _ = setup_store.save(&setup);
    }
}

fn emit_auth_terminal_started(
    event_tx: &Sender<RpcOutput>,
    snapshot: &AiAuthTerminalSessionSnapshot,
) {
    emit_event(event_tx, AI_AUTH_TERMINAL_STARTED_EVENT, json!(snapshot));
}

fn emit_auth_terminal_output(event_tx: &Sender<RpcOutput>, session_id: &str, chunk: String) {
    emit_event(
        event_tx,
        AI_AUTH_TERMINAL_OUTPUT_EVENT,
        json!({
            "sessionId": session_id,
            "chunk": chunk,
        }),
    );
}

fn emit_auth_terminal_exited(
    event_tx: &Sender<RpcOutput>,
    snapshot: &AiAuthTerminalSessionSnapshot,
) {
    emit_event(event_tx, AI_AUTH_TERMINAL_EXITED_EVENT, json!(snapshot));
}

fn emit_auth_terminal_error(event_tx: &Sender<RpcOutput>, session_id: &str, message: String) {
    emit_event(
        event_tx,
        AI_AUTH_TERMINAL_ERROR_EVENT,
        json!({
            "sessionId": session_id,
            "message": message,
        }),
    );
}

fn touch_session(state: &mut NativeAiInner, session_id: &str) {
    state.session_order.retain(|id| id != session_id);
    state.session_order.insert(0, session_id.to_string());
}

fn epoch_millis_string() -> String {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis().to_string())
        .unwrap_or_else(|_| "0".to_string())
}

fn emit_event(event_tx: &Sender<RpcOutput>, event_name: &str, payload: Value) {
    let _ = event_tx.send(RpcOutput::Event {
        event_name: event_name.to_string(),
        payload,
    });
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use agent_client_protocol::v1::schema::{
        AgentCapabilities, AuthMethod, AuthMethodAgent, AvailableCommandInput,
        AvailableCommandsUpdate, BooleanPropertySchema, CompleteElicitationNotification,
        ConfigOptionUpdate, Content, ElicitationFormMode, ElicitationSchema,
        ElicitationSessionScope, ElicitationUrlMode, EnumOption, Meta, MultiSelectPropertySchema,
        PermissionOptionKind, PlanEntry, PromptCapabilities, SessionCapabilities,
        SessionConfigOption, SessionConfigOptionCategory, SessionConfigSelectOption,
        SessionInfoUpdate, SessionNotification, SessionResumeCapabilities, SessionUpdate,
        StringPropertySchema, Terminal, ToolCallContent, ToolCallId, ToolCallUpdate,
        ToolCallUpdateFields, ToolKind, UnstructuredCommandInput, UsageUpdate,
    };
    use std::fs;
    use std::sync::mpsc;
    use std::sync::Mutex as StdMutex;
    use std::time::Duration as StdDuration;

    static ENV_TEST_LOCK: StdMutex<()> = StdMutex::new(());

    struct TestEnvVar {
        key: &'static str,
        previous: Option<std::ffi::OsString>,
    }

    impl TestEnvVar {
        fn set(key: &'static str, value: &str) -> Self {
            let previous = std::env::var_os(key);
            std::env::set_var(key, value);
            Self { key, previous }
        }

        fn unset(key: &'static str) -> Self {
            let previous = std::env::var_os(key);
            std::env::remove_var(key);
            Self { key, previous }
        }
    }

    impl Drop for TestEnvVar {
        fn drop(&mut self) {
            match self.previous.take() {
                Some(value) => std::env::set_var(self.key, value),
                None => std::env::remove_var(self.key),
            }
        }
    }

    fn test_client(event_tx: mpsc::Sender<RpcOutput>) -> NativeAcpClient {
        test_client_with_state(event_tx, Arc::new(Mutex::new(NativeAiInner::default())))
    }

    fn test_client_with_state(
        event_tx: mpsc::Sender<RpcOutput>,
        session_state: Arc<Mutex<NativeAiInner>>,
    ) -> NativeAcpClient {
        NativeAcpClient {
            event_tx,
            session_state,
            message_ids: Arc::new(Mutex::new(HashMap::new())),
            thinking_ids: Arc::new(Mutex::new(HashMap::new())),
            permission_waiters: Arc::new(Mutex::new(HashMap::new())),
            permission_request_tools: Arc::default(),
            user_input_waiters: Arc::new(Mutex::new(HashMap::new())),
            url_elicitation_waiters: Arc::new(Mutex::new(HashMap::new())),
            completed_url_elicitations: Arc::new(Mutex::new(VecDeque::new())),
            directed_messages: Default::default(),
            turns: Default::default(),
            suppressed_status_tool_calls: Arc::new(Mutex::new(HashSet::new())),
            tool_diffs: ToolDiffState::default(),
            agent_writes: AgentWriteTracker::default(),
            terminal_output: Arc::new(Mutex::new(HashMap::new())),
            terminal_exit: Arc::new(Mutex::new(HashMap::new())),
            suppress_replayed_session_events: Arc::new(AtomicBool::new(false)),
            product_profile: RuntimeProductProfile::BuiltIn,
        }
    }

    fn run_client_future<F>(future: F) -> F::Output
    where
        F: std::future::Future,
    {
        Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(future)
    }

    #[test]
    fn normalize_additional_roots_returns_default_for_empty_input() {
        let none = normalize_additional_roots(None);
        assert!(none.kept.is_empty());
        assert!(none.discarded.is_empty());

        let empty = normalize_additional_roots(Some(vec![]));
        assert!(empty.kept.is_empty());
        assert!(empty.discarded.is_empty());
    }

    #[test]
    fn claude_dependency_paths_match_prepared_host_targets() {
        for (os, arch, target) in [
            ("macos", "aarch64", "aarch64-apple-darwin"),
            ("macos", "x86_64", "x86_64-apple-darwin"),
            ("windows", "aarch64", "aarch64-pc-windows-msvc"),
            ("windows", "x86_64", "x86_64-pc-windows-msvc"),
            ("linux", "aarch64", "aarch64-unknown-linux-gnu"),
            ("linux", "x86_64", "x86_64-unknown-linux-gnu"),
        ] {
            assert_eq!(claude_dependency_target(os, arch), Some(target));
        }
        assert_eq!(claude_dependency_target("linux", "unknown"), None);
        let entry = claude_dependency_entry_path().unwrap();
        let target =
            claude_dependency_target(std::env::consts::OS, std::env::consts::ARCH).unwrap();
        assert!(entry.ends_with(
            Path::new(".cache/claude-runtime")
                .join(target)
                .join("dist/index.js")
        ));
    }

    #[test]
    fn claude_runtime_requires_its_production_dependencies() {
        let temp = tempfile::tempdir().unwrap();
        let entry = temp.path().join("dist/index.js");
        fs::create_dir_all(entry.parent().unwrap()).unwrap();
        fs::write(&entry, b"").unwrap();

        assert!(!claude_runtime_dependencies_ready(&entry));
    }

    #[test]
    fn claude_runtime_accepts_a_complete_production_install() {
        let temp = tempfile::tempdir().unwrap();
        let entry = temp.path().join("dist/index.js");
        fs::create_dir_all(entry.parent().unwrap()).unwrap();
        fs::write(&entry, b"").unwrap();
        for package in [
            "@agentclientprotocol/sdk",
            "@anthropic-ai/claude-agent-sdk",
            "zod",
        ] {
            let package_json = temp
                .path()
                .join("node_modules")
                .join(package)
                .join("package.json");
            fs::create_dir_all(package_json.parent().unwrap()).unwrap();
            fs::write(package_json, b"{}").unwrap();
        }

        assert!(claude_runtime_dependencies_ready(&entry));
    }

    #[test]
    fn conversation_turn_rejects_a_selection_for_another_runtime() {
        let (event_tx, _event_rx) = mpsc::channel();
        let ai = NativeAi::new(event_tx);
        let error = ai
            .start_conversation_turn(&json!({
                "input": {
                    "conversation_id": "conversation-1",
                    "binding_id": "binding-b",
                    "runtime_id": "provider-b",
                    "session_id": "local-b",
                    "selection": {
                        "runtime_id": "provider-a",
                        "model_id": "model-a",
                        "mode_id": "default",
                        "options": {}
                    }
                }
            }))
            .expect_err("cross-runtime selections must be rejected");

        assert!(error.contains("does not match the target runtime"));
    }

    #[test]
    fn conversation_turn_rejects_unknown_requested_options() {
        let (event_tx, _event_rx) = mpsc::channel();
        let ai = NativeAi::new(event_tx);
        insert_test_managed_session(&ai.inner, CODEX_RUNTIME_ID, "session-1");
        let mut input =
            test_conversation_turn_input(&ai, "conversation-1", "binding-1", "session-1");
        input["input"]["selection"]["options"]["unknown-option"] = json!("value");

        let error = ai
            .start_conversation_turn(&input)
            .expect_err("unknown requested options must be rejected");

        assert!(error.contains("option is unavailable: unknown-option"));
    }

    #[test]
    fn conversation_turn_binds_canonical_identity_to_one_runtime_session() {
        let (event_tx, _event_rx) = mpsc::channel();
        let ai = NativeAi::new(event_tx);
        insert_test_managed_session(&ai.inner, CODEX_RUNTIME_ID, "session-1");
        let input = test_conversation_turn_input(&ai, "conversation-1", "binding-1", "session-1");

        ai.start_conversation_turn(&input)
            .expect("the initial canonical association should succeed");
        ai.start_conversation_turn(&input)
            .expect("reusing the same canonical association should succeed");

        let conflicting =
            test_conversation_turn_input(&ai, "conversation-2", "binding-1", "session-1");
        let error = ai
            .start_conversation_turn(&conflicting)
            .expect_err("a binding cannot move to another conversation");
        assert!(error.contains("already associated with another conversation or session"));

        let conflicting =
            test_conversation_turn_input(&ai, "conversation-2", "binding-2", "session-1");
        let error = ai
            .start_conversation_turn(&conflicting)
            .expect_err("a runtime session cannot belong to another binding");
        assert!(error.contains("Runtime session is already associated"));
    }

    #[test]
    fn normalize_additional_roots_keeps_existing_directory() {
        let temp = tempfile::tempdir().unwrap();
        let raw = temp.path().to_string_lossy().to_string();
        let normalized = normalize_additional_roots(Some(vec![raw]));
        assert_eq!(normalized.kept.len(), 1);
        assert_eq!(normalized.kept[0], temp.path().canonicalize().unwrap());
        assert!(normalized.discarded.is_empty());
    }

    #[test]
    fn normalize_additional_roots_discards_missing_path_as_not_found() {
        let temp = tempfile::tempdir().unwrap();
        let missing = temp.path().join("does-not-exist");
        let raw = missing.to_string_lossy().to_string();
        let normalized = normalize_additional_roots(Some(vec![raw.clone()]));
        assert!(normalized.kept.is_empty());
        assert_eq!(normalized.discarded.len(), 1);
        assert_eq!(normalized.discarded[0].raw, raw);
        assert!(matches!(
            normalized.discarded[0].reason,
            DiscardedAdditionalRootReason::NotFound
        ));
    }

    #[test]
    fn normalize_additional_roots_discards_file_as_not_a_directory() {
        let temp = tempfile::tempdir().unwrap();
        let file_path = temp.path().join("file.txt");
        fs::write(&file_path, b"hi").unwrap();
        let raw = file_path.to_string_lossy().to_string();
        let normalized = normalize_additional_roots(Some(vec![raw.clone()]));
        assert!(normalized.kept.is_empty());
        assert_eq!(normalized.discarded.len(), 1);
        assert_eq!(normalized.discarded[0].raw, raw);
        assert!(matches!(
            normalized.discarded[0].reason,
            DiscardedAdditionalRootReason::NotADirectory
        ));
    }

    #[test]
    fn normalize_additional_roots_partitions_valid_and_invalid() {
        let temp = tempfile::tempdir().unwrap();
        let good = temp.path().to_string_lossy().to_string();
        let missing = temp.path().join("missing").to_string_lossy().to_string();
        let normalized = normalize_additional_roots(Some(vec![
            good.clone(),
            missing.clone(),
            "   ".to_string(), // whitespace-only: filtered input-side, not reported
            "".to_string(),
        ]));
        assert_eq!(normalized.kept.len(), 1);
        assert_eq!(normalized.kept[0], temp.path().canonicalize().unwrap());
        assert_eq!(normalized.discarded.len(), 1);
        assert_eq!(normalized.discarded[0].raw, missing);
        assert!(matches!(
            normalized.discarded[0].reason,
            DiscardedAdditionalRootReason::NotFound
        ));
    }

    #[test]
    fn normalize_additional_roots_treats_relative_missing_path_as_not_found() {
        let normalized = normalize_additional_roots(Some(vec![
            "./this/relative/path/does/not/exist".to_string(),
        ]));
        assert!(normalized.kept.is_empty());
        assert_eq!(normalized.discarded.len(), 1);
        assert!(matches!(
            normalized.discarded[0].reason,
            DiscardedAdditionalRootReason::NotFound
        ));
    }

    #[cfg(unix)]
    #[test]
    fn normalize_additional_roots_discards_broken_symlink_as_not_found() {
        use std::os::unix::fs::symlink;

        let temp = tempfile::tempdir().unwrap();
        let link = temp.path().join("dangling");
        let target = temp.path().join("ghost");
        symlink(&target, &link).unwrap();
        let raw = link.to_string_lossy().to_string();
        let normalized = normalize_additional_roots(Some(vec![raw.clone()]));
        assert!(normalized.kept.is_empty());
        assert_eq!(normalized.discarded.len(), 1);
        assert_eq!(normalized.discarded[0].raw, raw);
        assert!(matches!(
            normalized.discarded[0].reason,
            DiscardedAdditionalRootReason::NotFound
        ));
    }

    #[test]
    fn normalize_additional_roots_reports_all_when_every_root_is_broken() {
        let temp = tempfile::tempdir().unwrap();
        let a = temp.path().join("a").to_string_lossy().to_string();
        let b = temp.path().join("b").to_string_lossy().to_string();
        let normalized = normalize_additional_roots(Some(vec![a.clone(), b.clone()]));
        assert!(normalized.kept.is_empty());
        assert_eq!(normalized.discarded.len(), 2);
    }

    #[test]
    fn client_capabilities_advertise_form_and_url_elicitation() {
        let capabilities = neverwrite_acp_client_capabilities(CLAUDE_RUNTIME_ID);
        let elicitation = capabilities
            .elicitation
            .expect("elicitation capabilities should be advertised");

        assert!(
            elicitation.form.is_some(),
            "form elicitation should be advertised"
        );
        assert!(
            elicitation.url.is_some(),
            "url elicitation should be advertised with the completion UX"
        );
    }

    #[test]
    fn client_capabilities_do_not_enable_claude_subagent_extensions() {
        let capabilities =
            serde_json::to_value(neverwrite_acp_client_capabilities(CLAUDE_RUNTIME_ID)).unwrap();
        let air_capabilities = capabilities
            .pointer("/_meta/jetbrains/air/capabilities")
            .and_then(Value::as_array);

        assert!(capabilities.get("subagents").is_none());
        assert!(capabilities.pointer("/_meta/subagent-transcript").is_none());
        assert!(!air_capabilities.is_some_and(|items| {
            items
                .iter()
                .any(|item| matches!(item.as_str(), Some("nativeSubagentSessions" | "asyncTasks")))
        }));
    }

    #[test]
    fn new_session_request_serializes_additional_directories() {
        let request = new_session_request(
            CLAUDE_RUNTIME_ID,
            PathBuf::from("/vault"),
            &[
                PathBuf::from("/external/project"),
                PathBuf::from("/external/notes"),
            ],
            None,
        );

        assert_eq!(
            serde_json::to_value(request).unwrap(),
            json!({
                "cwd": "/vault",
                "additionalDirectories": ["/external/project", "/external/notes"],
                "mcpServers": [],
            })
        );
    }

    #[test]
    fn load_session_request_serializes_additional_directories() {
        let request = load_session_request(
            CLAUDE_RUNTIME_ID,
            "claude-session-1",
            PathBuf::from("/vault"),
            &[PathBuf::from("/external/project")],
            None,
        );

        assert_eq!(
            serde_json::to_value(request).unwrap(),
            json!({
                "cwd": "/vault",
                "additionalDirectories": ["/external/project"],
                "mcpServers": [],
                "sessionId": "claude-session-1",
            })
        );
    }

    #[test]
    fn resume_session_request_serializes_additional_directories() {
        let request = resume_session_request(
            CLAUDE_RUNTIME_ID,
            "claude-session-1",
            PathBuf::from("/vault"),
            &[
                PathBuf::from("/external/project"),
                PathBuf::from("/external/notes"),
            ],
            None,
        );

        assert_eq!(
            serde_json::to_value(request).unwrap(),
            json!({
                "cwd": "/vault",
                "additionalDirectories": ["/external/project", "/external/notes"],
                "sessionId": "claude-session-1",
            })
        );
    }

    #[test]
    fn custom_continuation_prefers_resume_then_load_then_new_session_only() {
        let resume = InitializeResponse::new(ProtocolVersion::V1).agent_capabilities(
            AgentCapabilities::new()
                .load_session(true)
                .session_capabilities(
                    SessionCapabilities::new().resume(SessionResumeCapabilities::new()),
                ),
        );
        let load = InitializeResponse::new(ProtocolVersion::V1)
            .agent_capabilities(AgentCapabilities::new().load_session(true));
        let new_only = InitializeResponse::new(ProtocolVersion::V1);

        assert_eq!(
            custom_continuation_strategy(&resume),
            AcpContinuationStrategy::Resume
        );
        assert_eq!(
            custom_continuation_strategy(&load),
            AcpContinuationStrategy::Load
        );
        assert_eq!(
            custom_continuation_strategy(&new_only),
            AcpContinuationStrategy::NewSessionOnly
        );
    }

    #[test]
    fn custom_continuation_revalidates_the_persisted_capability() {
        let load_only = InitializeResponse::new(ProtocolVersion::V1)
            .agent_capabilities(AgentCapabilities::new().load_session(true));
        let resume_mode = AcpSessionStartMode::Resume {
            session_id: "runtime-session".to_string(),
            additional_directories: Vec::new(),
        };
        let load_mode = AcpSessionStartMode::Load {
            session_id: "runtime-session".to_string(),
            additional_directories: Vec::new(),
        };

        assert!(validate_custom_continuation_capability(&resume_mode, &load_only).is_err());
        assert_eq!(
            validate_custom_continuation_capability(&load_mode, &load_only),
            Ok(AcpContinuationStrategy::Load)
        );
    }

    #[test]
    fn custom_continuation_confirmation_is_bound_to_the_current_fingerprint() {
        assert!(!custom_runtime_requires_confirmation(
            "launch-a", None, "launch-a"
        ));
        assert!(custom_runtime_requires_confirmation(
            "launch-a", None, "launch-b"
        ));
        assert!(!custom_runtime_requires_confirmation(
            "launch-a",
            Some("launch-b"),
            "launch-b"
        ));
        assert!(custom_runtime_requires_confirmation(
            "launch-a",
            Some("launch-b"),
            "launch-c"
        ));
    }

    #[test]
    fn load_replay_notifications_are_suppressed() {
        let (event_tx, event_rx) = mpsc::channel();
        let client = test_client(event_tx);
        client
            .suppress_replayed_session_events
            .store(true, Ordering::Relaxed);

        run_client_future(client.session_notification(SessionNotification::new(
            "runtime-session-1",
            SessionUpdate::AgentMessageChunk(ContentChunk::new(ContentBlock::from("replayed"))),
        )))
        .unwrap();

        assert!(event_rx.recv_timeout(StdDuration::from_millis(25)).is_err());
    }

    const CODEX_ACP_EVENT_TYPE_KEY: &str = "codexAcpEventType";
    const CODEX_ACP_PARENT_SESSION_ID_KEY: &str = "codexAcpParentSessionId";
    const CODEX_ACP_PARENT_THREAD_ID_KEY: &str = "codexAcpParentThreadId";
    const CODEX_ACP_CHILD_SESSION_ID_KEY: &str = "codexAcpChildSessionId";
    const CODEX_ACP_CHILD_THREAD_ID_KEY: &str = "codexAcpChildThreadId";
    const CODEX_ACP_AGENT_NICKNAME_KEY: &str = "codexAcpAgentNickname";
    const CODEX_ACP_AGENT_ROLE_KEY: &str = "codexAcpAgentRole";
    const CODEX_ACP_AGENT_STATUS_KEY: &str = "codexAcpAgentStatus";
    const CODEX_ACP_AGENT_STATUSES_KEY: &str = "codexAcpAgentStatuses";
    const CODEX_ACP_SUBAGENT_CREATED_EVENT: &str = "subagent_session_created";
    const CODEX_ACP_SUBAGENT_BREADCRUMB_EVENT: &str = "subagent_breadcrumb";
    const CODEX_ACP_SUBAGENT_EVENT_TYPE_KEY: &str = "codexAcpSubagentEventType";
    const CODEX_ACP_TURN_LIFECYCLE_EVENT: &str = "turn_lifecycle";
    const CODEX_ACP_TURN_EVENT_TYPE_KEY: &str = "codexAcpTurnEventType";
    const CODEX_ACP_TURN_STARTED_EVENT: &str = "turn_started";
    const CODEX_ACP_TURN_COMPLETE_EVENT: &str = "turn_complete";
    const CODEX_ACP_SUBAGENT_CLOSE_END_EVENT: &str = "close_end";
    const CODEX_ACP_SUBAGENT_INTERACTION_END_EVENT: &str = "interaction_end";
    const CODEX_ACP_SUBAGENT_RESUME_END_EVENT: &str = "resume_end";
    const CODEX_ACP_SUBAGENT_WAITING_END_EVENT: &str = "waiting_end";
    const PARENT_RUNTIME_SESSION_ID: &str = "parent-runtime-session-id";
    const CHILD_RUNTIME_SESSION_ID: &str = "child-runtime-session-id";

    #[test]
    fn permission_option_preserves_v1_permission_scope_descriptions() {
        let option = PermissionOption::new(
            "always-allow-bash",
            "Always Allow",
            PermissionOptionKind::AllowAlways,
        )
        .meta(Meta::from_iter([(
            "permission".to_string(),
            json!({
                "version": 1,
                "changes": [
                    { "description": " Bash(pnpm test:*) " },
                    { "description": "Edit(src/**)" },
                    { "description": "" },
                    { "description": 42 }
                ]
            }),
        )]));

        let payload = map_permission_option(option);

        assert_eq!(
            payload.permission_scope,
            vec!["Bash(pnpm test:*)", "Edit(src/**)"]
        );
    }

    #[test]
    fn permission_option_ignores_unknown_permission_scope_versions() {
        let option = PermissionOption::new(
            "always-allow-bash",
            "Always Allow",
            PermissionOptionKind::AllowAlways,
        )
        .meta(Meta::from_iter([(
            "permission".to_string(),
            json!({
                "version": 2,
                "changes": [{ "description": "Bash(pnpm test:*)" }]
            }),
        )]));

        assert!(map_permission_option(option).permission_scope.is_empty());
    }

    #[test]
    fn permission_option_ignores_malformed_permission_scope_metadata() {
        let option = PermissionOption::new(
            "always-allow-bash",
            "Always Allow",
            PermissionOptionKind::AllowAlways,
        )
        .meta(Meta::from_iter([(
            "permission".to_string(),
            json!({ "version": 1, "changes": { "description": "Bash(*)" } }),
        )]));

        assert!(map_permission_option(option).permission_scope.is_empty());
    }

    #[test]
    fn session_plan_update_emits_plan_event_without_tool_activity() {
        let (event_tx, event_rx) = mpsc::channel();
        let client = test_client(event_tx);

        run_client_future(
            client.session_notification(
                SessionNotification::new(
                    "runtime-session-1",
                    SessionUpdate::Plan(
                        Plan::new(vec![
                            PlanEntry::new(
                                "Inspect ACP plan stream",
                                PlanEntryPriority::High,
                                PlanEntryStatus::Completed,
                            ),
                            PlanEntry::new(
                                "Bridge plan updates to the UI",
                                PlanEntryPriority::Medium,
                                PlanEntryStatus::InProgress,
                            ),
                            PlanEntry::new(
                                "Verify change-control events stay isolated",
                                PlanEntryPriority::Low,
                                PlanEntryStatus::Pending,
                            ),
                        ])
                        .meta(Meta::from_iter([
                            ("title".to_string(), json!("Execution plan")),
                            (
                                "detail".to_string(),
                                json!("Plan streamed from ACP notification"),
                            ),
                        ])),
                    ),
                )
                .meta(Meta::from_iter([(
                    "detail".to_string(),
                    json!("Notification detail should be overwritten"),
                )])),
            ),
        )
        .unwrap();

        let event = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("plan update event");
        let RpcOutput::Event {
            event_name,
            payload,
        } = event
        else {
            panic!("expected event");
        };
        assert_eq!(event_name, AI_PLAN_UPDATED_EVENT);
        assert_eq!(
            payload.get("session_id").and_then(Value::as_str),
            Some("runtime-session-1")
        );
        assert_eq!(
            payload.get("plan_id").and_then(Value::as_str),
            Some("runtime-session-1")
        );
        assert_eq!(
            payload.get("title").and_then(Value::as_str),
            Some("Execution plan")
        );
        assert_eq!(
            payload.get("detail").and_then(Value::as_str),
            Some("Plan streamed from ACP notification")
        );
        assert_eq!(
            payload
                .pointer("/entries/0/content")
                .and_then(Value::as_str),
            Some("Inspect ACP plan stream")
        );
        assert_eq!(
            payload
                .pointer("/entries/0/priority")
                .and_then(Value::as_str),
            Some("high")
        );
        assert_eq!(
            payload.pointer("/entries/0/status").and_then(Value::as_str),
            Some("completed")
        );
        assert_eq!(
            payload.pointer("/entries/1/status").and_then(Value::as_str),
            Some("in_progress")
        );
        assert_eq!(
            payload
                .pointer("/entries/2/priority")
                .and_then(Value::as_str),
            Some("low")
        );
        assert!(payload.get("diffs").is_none());
        assert!(event_rx.recv_timeout(StdDuration::from_millis(50)).is_err());
    }

    fn test_native_ai_with_secret_store(
        path: PathBuf,
        secrets: Arc<dyn RuntimeSecretStore>,
    ) -> NativeAi {
        let (event_tx, _event_rx) = mpsc::channel();
        NativeAi::with_setup_store(
            event_tx,
            RuntimeSetupStore::with_secret_store(path, secrets),
        )
    }

    fn custom_runtime_input(name: &str, command: &str) -> CustomAcpRuntimeDefinitionInput {
        CustomAcpRuntimeDefinitionInput {
            display_name: name.to_string(),
            command: command.to_string(),
            args: vec!["--stdio".to_string()],
            env: BTreeMap::from([("AGENT_COLOR".to_string(), "blue".to_string())]),
            auth_mode: neverwrite_ai::custom_runtimes::CustomAcpAuthMode::External,
        }
    }

    #[derive(Default)]
    struct FailableRuntimeSecretStore {
        values: Mutex<HashMap<(String, String), String>>,
        fail_get: AtomicBool,
        fail_set: AtomicBool,
        fail_delete: AtomicBool,
    }

    impl FailableRuntimeSecretStore {
        fn fail_set(&self, fail: bool) {
            self.fail_set.store(fail, Ordering::Relaxed);
        }

        fn fail_delete(&self, fail: bool) {
            self.fail_delete.store(fail, Ordering::Relaxed);
        }

        fn stored_secret(&self, runtime_id: &str, env_key: &str) -> Option<String> {
            self.values
                .lock()
                .unwrap()
                .get(&(runtime_id.to_string(), env_key.to_string()))
                .cloned()
        }
    }

    impl RuntimeSecretStore for FailableRuntimeSecretStore {
        fn get_secret(&self, runtime_id: &str, env_key: &str) -> Result<Option<String>, String> {
            if self.fail_get.load(Ordering::Relaxed) {
                return Err("test get_secret failure".to_string());
            }
            Ok(self
                .values
                .lock()
                .map_err(|error| format!("Test secret store lock error: {error}"))?
                .get(&(runtime_id.to_string(), env_key.to_string()))
                .cloned())
        }

        fn set_secret(&self, runtime_id: &str, env_key: &str, value: &str) -> Result<(), String> {
            if self.fail_set.load(Ordering::Relaxed) {
                return Err("test set_secret failure".to_string());
            }
            self.values
                .lock()
                .map_err(|error| format!("Test secret store lock error: {error}"))?
                .insert(
                    (runtime_id.to_string(), env_key.to_string()),
                    value.to_string(),
                );
            Ok(())
        }

        fn delete_secret(&self, runtime_id: &str, env_key: &str) -> Result<(), String> {
            if self.fail_delete.load(Ordering::Relaxed) {
                return Err("test delete_secret failure".to_string());
            }
            self.values
                .lock()
                .map_err(|error| format!("Test secret store lock error: {error}"))?
                .remove(&(runtime_id.to_string(), env_key.to_string()));
            Ok(())
        }
    }

    fn subagent_session_created_meta() -> Meta {
        Meta::from_iter([
            (
                CODEX_ACP_EVENT_TYPE_KEY.to_string(),
                json!(CODEX_ACP_SUBAGENT_CREATED_EVENT),
            ),
            (
                CODEX_ACP_PARENT_SESSION_ID_KEY.to_string(),
                json!(PARENT_RUNTIME_SESSION_ID),
            ),
            (
                CODEX_ACP_PARENT_THREAD_ID_KEY.to_string(),
                json!(PARENT_RUNTIME_SESSION_ID),
            ),
            (
                CODEX_ACP_CHILD_SESSION_ID_KEY.to_string(),
                json!(CHILD_RUNTIME_SESSION_ID),
            ),
            (
                CODEX_ACP_CHILD_THREAD_ID_KEY.to_string(),
                json!(CHILD_RUNTIME_SESSION_ID),
            ),
            (CODEX_ACP_AGENT_NICKNAME_KEY.to_string(), json!("Galileo")),
            (CODEX_ACP_AGENT_ROLE_KEY.to_string(), json!("worker")),
        ])
    }

    fn subagent_session_created_notification_fixture() -> SessionNotification {
        SessionNotification::new(
            CHILD_RUNTIME_SESSION_ID,
            SessionUpdate::AgentThoughtChunk(ContentChunk::new(ContentBlock::from(
                "Spawning worker agent",
            ))),
        )
        .meta(subagent_session_created_meta())
    }

    fn subagent_session_info_created_notification_fixture() -> SessionNotification {
        SessionNotification::new(
            CHILD_RUNTIME_SESSION_ID,
            SessionUpdate::SessionInfoUpdate(
                SessionInfoUpdate::new()
                    .title("Galileo")
                    .meta(subagent_session_created_meta()),
            ),
        )
    }

    fn subagent_child_message_notification_fixture() -> SessionNotification {
        SessionNotification::new(
            CHILD_RUNTIME_SESSION_ID,
            SessionUpdate::AgentMessageChunk(ContentChunk::new(ContentBlock::from(
                "Child agent output",
            ))),
        )
    }

    fn subagent_child_user_message_notification_fixture() -> SessionNotification {
        SessionNotification::new(
            CHILD_RUNTIME_SESSION_ID,
            SessionUpdate::UserMessageChunk(ContentChunk::new(ContentBlock::from(
                "Parent task for child agent",
            ))),
        )
    }

    fn turn_lifecycle_notification_fixture(
        runtime_session_id: &str,
        turn_event_type: &str,
        turn_id: &str,
    ) -> SessionNotification {
        SessionNotification::new(
            SessionId::new(runtime_session_id.to_string()),
            SessionUpdate::SessionInfoUpdate(SessionInfoUpdate::new().meta(Meta::from_iter([
                (
                    CODEX_ACP_EVENT_TYPE_KEY.to_string(),
                    json!(CODEX_ACP_TURN_LIFECYCLE_EVENT),
                ),
                (
                    CODEX_ACP_TURN_EVENT_TYPE_KEY.to_string(),
                    json!(turn_event_type),
                ),
                (CODEX_ACP_TURN_ID_KEY.to_string(), json!(turn_id)),
            ]))),
        )
    }

    fn insert_test_managed_session(
        session_state: &Arc<Mutex<NativeAiInner>>,
        runtime_id: &str,
        session_id: &str,
    ) {
        session_state.lock().unwrap().sessions.insert(
            session_id.to_string(),
            ManagedAiSession {
                session: new_session_with_id(runtime_id, session_id.to_string()).unwrap(),
                vault_root: None,
                additional_roots: vec![],
                runtime_handle: None,
                active_turn_id: None,
            },
        );
    }

    fn test_conversation_turn_input(
        ai: &NativeAi,
        conversation_id: &str,
        binding_id: &str,
        session_id: &str,
    ) -> Value {
        let state = ai.inner.lock().unwrap();
        let session = &state
            .sessions
            .get(session_id)
            .expect("test session should exist")
            .session;
        let options = session
            .config_options
            .iter()
            .map(|option| (option.id.clone(), option.value.clone()))
            .collect::<HashMap<_, _>>();
        json!({
            "input": {
                "conversation_id": conversation_id,
                "binding_id": binding_id,
                "runtime_id": session.runtime_id,
                "session_id": session_id,
                "selection": {
                    "runtime_id": session.runtime_id,
                    "model_id": session.model_id,
                    "mode_id": session.mode_id,
                    "options": options,
                }
            }
        })
    }

    fn mark_test_session_as_child(
        session_state: &Arc<Mutex<NativeAiInner>>,
        session_id: &str,
        runtime_session_id: &str,
    ) {
        let mut state = session_state.lock().unwrap();
        let child = state
            .sessions
            .get_mut(session_id)
            .expect("child session should exist");
        child.session.parent_session_id = Some(PARENT_RUNTIME_SESSION_ID.to_string());
        child.session.runtime_session_id = Some(runtime_session_id.to_string());
    }

    #[test]
    fn runtime_descriptors_only_advertise_native_resume_for_verified_runtimes() {
        let descriptors = runtime_descriptors();

        for descriptor in descriptors {
            let supports_resume = descriptor
                .runtime
                .capabilities
                .iter()
                .any(|capability| capability == "resume_session");

            assert_eq!(
                supports_resume,
                runtime_supports_native_resume(&descriptor.runtime.id),
                "{} advertised an inconsistent native resume capability",
                descriptor.runtime.id
            );
        }
    }

    #[test]
    fn native_continuation_is_limited_to_codex_and_pi() {
        assert!(runtime_supports_native_resume(CODEX_RUNTIME_ID));
        assert!(!runtime_supports_native_resume(CLAUDE_RUNTIME_ID));
        assert!(!runtime_supports_native_resume(GROK_RUNTIME_ID));
        assert!(!runtime_supports_native_resume(KILO_RUNTIME_ID));
        assert!(!runtime_supports_native_resume(OPENCODE_RUNTIME_ID));
        assert!(runtime_supports_native_resume(PI_RUNTIME_ID));
    }

    #[test]
    fn custom_runtime_descriptor_is_dynamic_and_conservative() {
        let temp = tempfile::tempdir().unwrap();
        let native_ai = test_native_ai_with_secret_store(
            temp.path().join("runtime-setup.json"),
            Arc::new(InMemoryRuntimeSecretStore::default()),
        );
        let definition = native_ai
            .custom_runtimes
            .create(custom_runtime_input("Local agent", "/missing/agent-acp"))
            .unwrap();

        let descriptors: Vec<AiRuntimeDescriptor> =
            serde_json::from_value(native_ai.list_runtimes()).unwrap();
        let descriptor = descriptors
            .iter()
            .find(|descriptor| descriptor.runtime.id == definition.id)
            .unwrap();
        assert_eq!(descriptor.runtime.name, "Local agent");
        assert_eq!(descriptor.runtime.capabilities, ["create_session"]);
        assert!(descriptor
            .runtime
            .capabilities
            .iter()
            .all(|capability| !capability.contains("auth")));
        assert_eq!(descriptor.models[0].id, "auto");
        assert_eq!(descriptor.modes[0].id, "default");

        let status: AiRuntimeSetupStatus = serde_json::from_value(
            native_ai
                .get_setup_status(&json!({ "runtimeId": definition.id }))
                .unwrap(),
        )
        .unwrap();
        assert!(!status.binary_ready);
        assert!(status.auth_ready);
        assert_eq!(status.auth_method.as_deref(), Some("external"));
        assert!(status.auth_methods.is_empty());

        let session_error = native_ai
            .create_session(
                &json!({
                    "input": {
                        "runtime_id": definition.id,
                        "additional_roots": null
                    }
                }),
                native_ai
                    .begin_session_start(Some(temp.path().to_path_buf()))
                    .unwrap(),
            )
            .unwrap_err();
        assert!(session_error.contains("executable was not found"));
        assert!(native_ai.inner.lock().unwrap().sessions.is_empty());

        let auth_error = native_ai
            .start_auth(&json!({
                "input": {
                    "runtimeId": definition.id,
                    "methodId": "external"
                }
            }))
            .unwrap_err();
        assert!(auth_error.contains("Unsupported AI runtime"));

        native_ai.custom_runtimes.delete(&definition.id).unwrap();
        let descriptors: Vec<AiRuntimeDescriptor> =
            serde_json::from_value(native_ai.list_runtimes()).unwrap();
        assert!(descriptors
            .iter()
            .all(|descriptor| descriptor.runtime.id != definition.id));
    }

    #[test]
    fn deleting_runtime_sessions_shuts_down_each_owned_process_once() {
        let temp = tempfile::tempdir().unwrap();
        let native_ai = test_native_ai_with_secret_store(
            temp.path().join("runtime-setup.json"),
            Arc::new(InMemoryRuntimeSecretStore::default()),
        );
        let vault_root = temp.path().to_path_buf();
        let (first_tx, mut first_rx) = tokio::sync::mpsc::unbounded_channel();
        let (second_tx, mut second_rx) = tokio::sync::mpsc::unbounded_channel();
        let first_handle = AcpSessionHandle {
            process_id: 41,
            protocol: AcpProtocol::V1,
            command_tx: first_tx,
            prompt_capabilities: Arc::new(Mutex::new(AcpPromptCapabilities::default())),
        };
        let second_handle = AcpSessionHandle {
            process_id: 42,
            protocol: AcpProtocol::V1,
            command_tx: second_tx,
            prompt_capabilities: Arc::new(Mutex::new(AcpPromptCapabilities::default())),
        };
        let mut state = native_ai.inner.lock().unwrap();
        for (session_id, handle) in [
            ("custom-session-1", first_handle.clone()),
            ("custom-session-2", first_handle),
            ("custom-session-3", second_handle),
        ] {
            state.sessions.insert(
                session_id.to_string(),
                ManagedAiSession {
                    session: new_session_with_id(CODEX_RUNTIME_ID, session_id.to_string()).unwrap(),
                    vault_root: Some(vault_root.clone()),
                    additional_roots: vec![],
                    runtime_handle: Some(handle),
                    active_turn_id: None,
                },
            );
        }
        drop(state);

        let first_shutdown = thread::spawn(move || match first_rx.blocking_recv() {
            Some(AcpCommand::Shutdown { response_tx }) => {
                response_tx.send(Ok(())).unwrap();
                assert!(first_rx.try_recv().is_err());
            }
            _ => panic!("expected a shutdown command for the first process"),
        });
        let second_shutdown = thread::spawn(move || match second_rx.blocking_recv() {
            Some(AcpCommand::Shutdown { response_tx }) => {
                response_tx.send(Ok(())).unwrap();
                assert!(second_rx.try_recv().is_err());
            }
            _ => panic!("expected a shutdown command for the second process"),
        });

        native_ai
            .delete_runtime_session(&json!({ "sessionId": "custom-session-3" }))
            .unwrap();
        second_shutdown.join().unwrap();
        native_ai
            .remove_runtime_sessions_for_vault(Some(vault_root))
            .unwrap()
            .finish()
            .unwrap();

        first_shutdown.join().unwrap();
        assert!(native_ai.inner.lock().unwrap().sessions.is_empty());
    }

    #[test]
    fn closing_a_vault_discards_its_sessions_that_are_still_starting() {
        let (tx, rx) = mpsc::channel();
        let ai = NativeAi::new(tx);
        let (closed, open) = (PathBuf::from("/closed"), PathBuf::from("/open"));
        let discarded = ai.begin_session_start(Some(closed.clone())).unwrap();
        let kept = ai.begin_session_start(Some(open)).unwrap();
        ai.remove_runtime_sessions_for_vault(Some(closed.clone()))
            .unwrap()
            .finish()
            .unwrap();
        let reopened = ai.begin_session_start(Some(closed)).unwrap();

        let (command_tx, mut commands) = tokio::sync::mpsc::unbounded_channel();
        let handle = AcpSessionHandle {
            process_id: 1,
            protocol: AcpProtocol::V2,
            command_tx,
            prompt_capabilities: Default::default(),
        };
        let stopped = thread::spawn(move || match commands.blocking_recv() {
            Some(AcpCommand::Shutdown { response_tx }) => response_tx.send(Ok(())).unwrap(),
            _ => panic!("expected the discarded runtime to be stopped"),
        });
        let register = |id: &str, start, handle| {
            let mut session = new_session_with_id(CODEX_RUNTIME_ID, id.into()).unwrap();
            ai.register_session(start, &mut session, vec![], handle)
        };
        assert!(register("discarded", discarded, Some(handle)).is_err());
        stopped.join().unwrap();
        assert!(rx.try_recv().is_err());
        register("kept", kept, None).unwrap();
        register("reopened", reopened, None).unwrap();
        let state = ai.inner.lock().unwrap();
        assert_eq!(state.sessions.len(), 2);
        assert!(!state.sessions.contains_key("discarded"));
        assert!(state.starting.is_empty());
    }

    #[test]
    fn backend_shutdown_stops_each_owned_process_once() {
        let temp = tempfile::tempdir().unwrap();
        let native_ai = test_native_ai_with_secret_store(
            temp.path().join("runtime-setup.json"),
            Arc::new(InMemoryRuntimeSecretStore::default()),
        );
        let (command_tx, mut command_rx) = tokio::sync::mpsc::unbounded_channel();
        let handle = AcpSessionHandle {
            process_id: 91,
            protocol: AcpProtocol::V1,
            command_tx,
            prompt_capabilities: Arc::new(Mutex::new(AcpPromptCapabilities::default())),
        };
        let mut state = native_ai.inner.lock().unwrap();
        for session_id in ["parent-session", "child-session"] {
            state.sessions.insert(
                session_id.to_string(),
                ManagedAiSession {
                    session: new_session_with_id(CODEX_RUNTIME_ID, session_id.to_string()).unwrap(),
                    vault_root: None,
                    additional_roots: vec![],
                    runtime_handle: Some(handle.clone()),
                    active_turn_id: None,
                },
            );
            state.session_order.push(session_id.to_string());
        }
        drop(state);

        let shutdown = thread::spawn(move || match command_rx.blocking_recv() {
            Some(AcpCommand::Shutdown { response_tx }) => {
                response_tx.send(Ok(())).unwrap();
                assert!(command_rx.try_recv().is_err());
            }
            _ => panic!("expected one shutdown command for the shared process"),
        });

        native_ai.shutdown().unwrap();
        shutdown.join().unwrap();

        let state = native_ai.inner.lock().unwrap();
        assert!(state.sessions.is_empty());
        assert!(state.session_order.is_empty());
        assert!(state.conversation_turn_bindings.is_empty());
    }

    #[test]
    fn send_transport_disconnect_invalidates_the_affected_session_family() {
        let (event_tx, event_rx) = mpsc::channel();
        let native_ai =
            NativeAi::with_setup_store(event_tx, RuntimeSetupStore::in_memory_for_tests());
        let (command_tx, command_rx) = tokio::sync::mpsc::unbounded_channel();
        drop(command_rx);
        let handle = AcpSessionHandle {
            process_id: 73,
            protocol: AcpProtocol::V1,
            command_tx,
            prompt_capabilities: Arc::new(Mutex::new(AcpPromptCapabilities::default())),
        };
        let session_id = "disconnected-session";
        let child_session_id = "disconnected-subagent";
        let mut state = native_ai.inner.lock().unwrap();
        for (id, session_handle) in [(session_id, handle.clone()), (child_session_id, handle)] {
            state.sessions.insert(
                id.to_string(),
                ManagedAiSession {
                    session: new_session_with_id(CODEX_RUNTIME_ID, id.to_string()).unwrap(),
                    vault_root: None,
                    additional_roots: vec![],
                    runtime_handle: Some(session_handle),
                    active_turn_id: None,
                },
            );
        }
        drop(state);

        native_ai
            .disconnect_runtime_session_after_send_failure(session_id, 73)
            .unwrap();

        let state = native_ai.inner.lock().unwrap();
        assert!(state.sessions[session_id].runtime_handle.is_none());
        assert!(state.sessions[child_session_id].runtime_handle.is_none());
        assert_eq!(
            state.sessions[session_id].session.status,
            AiSessionStatus::Idle
        );
        drop(state);

        let RpcOutput::Event {
            event_name,
            payload,
        } = event_rx.recv().unwrap()
        else {
            panic!("expected runtime connection event");
        };
        assert_eq!(event_name, AI_RUNTIME_CONNECTION_EVENT);
        assert_eq!(
            payload.get("runtime_id").and_then(Value::as_str),
            Some(CODEX_RUNTIME_ID)
        );
        assert_eq!(
            payload.get("session_id").and_then(Value::as_str),
            Some(session_id)
        );
    }

    #[test]
    fn acp_request_classifies_a_closed_command_channel() {
        let (command_tx, command_rx) = tokio::sync::mpsc::unbounded_channel();
        drop(command_rx);
        let handle = AcpSessionHandle {
            process_id: 1,
            protocol: AcpProtocol::V1,
            command_tx,
            prompt_capabilities: Arc::new(Mutex::new(AcpPromptCapabilities::default())),
        };

        assert!(matches!(
            handle.prompt("session", vec![]),
            Err(AcpRequestError::CommandChannelClosed)
        ));
    }

    #[test]
    fn acp_request_classifies_a_closed_response_channel() {
        let (command_tx, mut command_rx) = tokio::sync::mpsc::unbounded_channel();
        let handle = AcpSessionHandle {
            process_id: 1,
            protocol: AcpProtocol::V1,
            command_tx,
            prompt_capabilities: Arc::new(Mutex::new(AcpPromptCapabilities::default())),
        };
        let responder = thread::spawn(move || match command_rx.blocking_recv() {
            Some(AcpCommand::Prompt { response_tx, .. }) => drop(response_tx),
            _ => panic!("expected prompt command"),
        });

        assert!(matches!(
            handle.prompt("session", vec![]),
            Err(AcpRequestError::ResponseChannelClosed)
        ));
        responder.join().unwrap();
    }

    #[test]
    fn acp_exit_errors_expose_only_a_safe_configuration_diagnostic() {
        let message = append_acp_stderr_diagnostic(
            "The AI runtime process exited with status exit status: 1.".to_string(),
            true,
        );

        assert_eq!(
            message,
            "The AI runtime process exited with status exit status: 1. The AI runtime configuration is invalid."
        );
        assert!(!message.contains("/vault/.codex/config.toml"));
        assert!(!message.contains("private-value"));
    }

    #[test]
    fn acp_exit_errors_omit_unrecognized_runtime_stderr() {
        assert_eq!(
            append_acp_stderr_diagnostic("The AI runtime process exited.".to_string(), false,),
            "The AI runtime process exited."
        );
    }

    #[test]
    fn acp_stderr_detection_is_case_insensitive_across_chunks() {
        let config_invalid = AtomicBool::new(false);
        let mut matched_marker_bytes = 0;

        observe_acp_stderr_chunk(
            &config_invalid,
            &mut matched_marker_bytes,
            b"Error: ERROR LOAD",
        );
        observe_acp_stderr_chunk(&config_invalid, &mut matched_marker_bytes, b"ING CONFIG: ");

        assert!(config_invalid.load(Ordering::Relaxed));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn acp_startup_errors_expose_only_safe_stderr_diagnostics() {
        let mut child = Command::new("sh")
            .args([
                "-c",
                "printf 'Error: error loading config: /vault/.codex/config.toml\\nAWS_SECRET_ACCESS_KEY=private-value\\n' >&2; exit 1",
            ])
            .stderr(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let stderr = child.stderr.take().unwrap();
        let config_invalid = Arc::new(AtomicBool::new(false));
        let mut stderr_task = Some(tokio::spawn(capture_acp_stderr(
            stderr,
            Arc::clone(&config_invalid),
        )));

        let message = acp_startup_exit_message(&mut child, &mut stderr_task, &config_invalid)
            .await
            .unwrap();

        assert_eq!(
            message,
            "The AI runtime process exited with status exit status: 1. The AI runtime configuration is invalid."
        );
        assert!(!message.contains("/vault/.codex/config.toml"));
        assert!(!message.contains("private-value"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn acp_startup_errors_keep_configuration_diagnostic_when_stderr_stays_open() {
        let mut child = Command::new("sh")
            .args([
                "-c",
                "printf 'Error: error loading config: /vault/.codex/config.toml\\n' >&2; sleep 1 >&2 & exit 1",
            ])
            .stderr(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let stderr = child.stderr.take().unwrap();
        let config_invalid = Arc::new(AtomicBool::new(false));
        let mut stderr_task = Some(tokio::spawn(capture_acp_stderr(
            stderr,
            Arc::clone(&config_invalid),
        )));

        let message = acp_startup_exit_message(&mut child, &mut stderr_task, &config_invalid)
            .await
            .unwrap();

        assert_eq!(
            message,
            "The AI runtime process exited with status exit status: 1. The AI runtime configuration is invalid."
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn acp_exit_errors_abort_stderr_capture_after_drain_timeout() {
        use std::os::unix::process::ExitStatusExt;
        use std::sync::atomic::{AtomicBool, Ordering};

        struct DropSignal(Arc<AtomicBool>);

        impl Drop for DropSignal {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }

        let capture_dropped = Arc::new(AtomicBool::new(false));
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let capture_dropped_for_task = Arc::clone(&capture_dropped);
        let mut stderr_task = Some(tokio::spawn(async move {
            let _drop_signal = DropSignal(capture_dropped_for_task);
            let _ = started_tx.send(());
            std::future::pending::<()>().await
        }));
        started_rx.await.unwrap();

        let message = acp_child_exit_message_with_stderr(
            std::process::ExitStatus::from_raw(1 << 8),
            &mut stderr_task,
            &AtomicBool::new(false),
        )
        .await;

        assert!(capture_dropped.load(Ordering::SeqCst));
        assert_eq!(
            message,
            "The AI runtime process exited with status exit status: 1."
        );
    }

    #[cfg(unix)]
    #[test]
    fn custom_process_spec_preserves_the_validated_isolated_launch_snapshot() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let executable = temp.path().join("agent-acp");
        fs::write(&executable, "#!/bin/sh\n").unwrap();
        fs::set_permissions(&executable, fs::Permissions::from_mode(0o755)).unwrap();
        let native_ai = test_native_ai_with_secret_store(
            temp.path().join("runtime-setup.json"),
            Arc::new(InMemoryRuntimeSecretStore::default()),
        );
        let mut input = custom_runtime_input("Local agent", &executable.display().to_string());
        input.args = vec!["--stdio".to_string(), "; touch never".to_string()];
        let definition = native_ai.custom_runtimes.create(input).unwrap();
        let launch = native_ai
            .custom_runtimes
            .resolve_launch(&definition.id)
            .unwrap();
        let spec = custom_acp_process_spec(launch.clone(), temp.path().to_path_buf());

        validate_acp_process_spec(&spec).unwrap();
        assert_eq!(spec.program, std::fs::canonicalize(executable).unwrap());
        assert_eq!(spec.args, ["--stdio", "; touch never"]);
        assert_eq!(spec.environment_policy, ProcessEnvironmentPolicy::Isolated);
        assert_eq!(spec.product_profile, RuntimeProductProfile::Conservative);
        assert!(spec.auth_method.is_none());
        assert!(spec.auth_handshake.is_none());
        assert!(matches!(
            spec.claude_provider_routing,
            ClaudeProviderProcessRouting::Inherit
        ));
        assert_eq!(
            spec.env.get("AGENT_COLOR").map(String::as_str),
            Some("blue")
        );
        assert_eq!(spec.custom_launch.as_ref(), Some(&launch));

        let mut tampered = spec.clone();
        tampered.args.push("--injected".to_string());
        assert!(validate_acp_process_spec(&tampered).is_err());
    }

    #[test]
    fn custom_runtime_uses_conservative_image_limits() {
        let limits = native_image_attachment_limits_for_runtime(Some(
            "custom:123e4567-e89b-12d3-a456-426614174000",
        ));
        assert_eq!(
            limits.max_bytes,
            CONSERVATIVE_NATIVE_BASE64_RAW_IMAGE_ATTACHMENT_BYTES
        );
        assert_eq!(
            limits.allowed_mime_types,
            CONSERVATIVE_NATIVE_IMAGE_MIME_TYPES
        );
    }

    #[test]
    fn conservative_product_profile_ignores_proprietary_subagent_metadata() {
        let (event_tx, _event_rx) = mpsc::channel();
        let session_state = Arc::new(Mutex::new(NativeAiInner::default()));
        insert_test_managed_session(&session_state, CODEX_RUNTIME_ID, PARENT_RUNTIME_SESSION_ID);
        let mut client = test_client_with_state(event_tx, Arc::clone(&session_state));
        client.product_profile = RuntimeProductProfile::Conservative;
        let meta = subagent_session_created_meta();

        assert!(client
            .create_subagent_session_from_meta(CHILD_RUNTIME_SESSION_ID, Some(&meta))
            .is_none());
        assert!(!client.handle_turn_lifecycle_update(PARENT_RUNTIME_SESSION_ID, Some(&meta)));
        assert_eq!(session_state.lock().unwrap().sessions.len(), 1);
    }

    #[test]
    fn gemini_runtime_is_not_registered() {
        assert!(validate_runtime_id("gemini-acp").is_err());
        assert!(RUNTIME_CATALOG.definition("gemini-acp").is_none());
        assert!(runtime_descriptors()
            .iter()
            .all(|descriptor| descriptor.runtime.id != "gemini-acp"));
    }

    #[test]
    fn removed_gemini_runtime_secrets_are_cleaned_up_best_effort() {
        let temp = tempfile::tempdir().unwrap();
        let store_path = temp.path().join("runtime-setup.json");
        let secrets = Arc::new(FailableRuntimeSecretStore::default());
        secrets
            .set_secret(
                LEGACY_GEMINI_RUNTIME_ID,
                "GEMINI_API_KEY",
                "legacy-gemini-key",
            )
            .unwrap();
        secrets
            .set_secret(
                LEGACY_GEMINI_RUNTIME_ID,
                "GOOGLE_API_KEY",
                "legacy-google-key",
            )
            .unwrap();

        let _native_ai = test_native_ai_with_secret_store(store_path, secrets.clone());

        assert_eq!(
            secrets.stored_secret(LEGACY_GEMINI_RUNTIME_ID, "GEMINI_API_KEY"),
            None
        );
        assert_eq!(
            secrets.stored_secret(LEGACY_GEMINI_RUNTIME_ID, "GOOGLE_API_KEY"),
            None
        );
    }

    #[test]
    fn removed_gemini_runtime_secret_cleanup_failure_does_not_block_setup_load() {
        let temp = tempfile::tempdir().unwrap();
        let store_path = temp.path().join("runtime-setup.json");
        let secrets = Arc::new(FailableRuntimeSecretStore::default());
        secrets.fail_delete(true);

        let native_ai = test_native_ai_with_secret_store(store_path, secrets);

        assert!(native_ai.inner.lock().unwrap().setup_load_error.is_none());
    }

    #[test]
    fn grok_runtime_is_registered_with_expected_launch_contract() {
        let definition = RUNTIME_CATALOG.definition(GROK_RUNTIME_ID).unwrap();
        assert_eq!(definition.name(), "Grok");
        assert_eq!(definition.default_executable(), "grok");
        assert_eq!(definition.bin_env_var(), Some("NEVERWRITE_GROK_ACP_BIN"));
        assert_eq!(
            definition.acp_args(),
            ["--no-auto-update", "agent", "stdio"]
        );

        let descriptors = runtime_descriptors();
        let descriptor = descriptors
            .iter()
            .find(|descriptor| descriptor.runtime.id == GROK_RUNTIME_ID)
            .unwrap();
        assert_eq!(descriptor.runtime.name, "Grok");
        assert!(descriptor
            .runtime
            .capabilities
            .iter()
            .all(|capability| capability != "resume_session"));
        assert!(descriptor
            .runtime
            .capabilities
            .iter()
            .any(|capability| capability == "xai-api-key"));
        assert!(descriptor
            .runtime
            .capabilities
            .iter()
            .any(|capability| capability == "grok-login"));
        assert!(diagnostic_executable_names().contains(&"grok"));
    }

    #[test]
    fn grok_setup_status_finds_official_user_install_path() {
        let _guard = ENV_TEST_LOCK.lock().unwrap();
        let previous_path = std::env::var_os("PATH");
        let previous_home = std::env::var_os("HOME");
        let previous_userprofile = std::env::var_os("USERPROFILE");
        let previous_override = std::env::var_os("NEVERWRITE_GROK_ACP_BIN");
        let temp = tempfile::tempdir().unwrap();
        let grok_bin = temp
            .path()
            .join(".grok")
            .join("bin")
            .join(runtime_binary_name("grok"));
        fs::create_dir_all(grok_bin.parent().unwrap()).unwrap();
        fs::write(&grok_bin, "").unwrap();

        std::env::set_var("PATH", "");
        std::env::set_var("HOME", temp.path());
        std::env::set_var("USERPROFILE", temp.path());
        std::env::remove_var("NEVERWRITE_GROK_ACP_BIN");

        let status = setup_status_for(GROK_RUNTIME_ID, RuntimeSetupState::default());
        let spec = acp_process_spec(
            GROK_RUNTIME_ID,
            &RuntimeSetupState::default(),
            temp.path().into(),
        );

        match previous_path {
            Some(value) => std::env::set_var("PATH", value),
            None => std::env::remove_var("PATH"),
        }
        match previous_home {
            Some(value) => std::env::set_var("HOME", value),
            None => std::env::remove_var("HOME"),
        }
        match previous_userprofile {
            Some(value) => std::env::set_var("USERPROFILE", value),
            None => std::env::remove_var("USERPROFILE"),
        }
        match previous_override {
            Some(value) => std::env::set_var("NEVERWRITE_GROK_ACP_BIN", value),
            None => std::env::remove_var("NEVERWRITE_GROK_ACP_BIN"),
        }

        let status = status.unwrap();
        let spec = spec.unwrap();
        assert!(status.binary_ready);
        assert_eq!(status.binary_source, AiRuntimeBinarySource::Env);
        let grok_bin_display = grok_bin.to_string_lossy().into_owned();
        assert_eq!(
            status.binary_path.as_deref(),
            Some(grok_bin_display.as_str())
        );
        assert_eq!(spec.program, grok_bin);
        assert_eq!(spec.environment_policy, ProcessEnvironmentPolicy::Inherited);
        assert_eq!(
            spec.args,
            RUNTIME_CATALOG
                .definition(GROK_RUNTIME_ID)
                .unwrap()
                .acp_args()
                .iter()
                .map(|arg| (*arg).to_string())
                .collect::<Vec<_>>()
        );
    }

    #[test]
    fn grok_setup_status_reports_missing_binary_without_auth_ready() {
        let status = setup_status_for(
            GROK_RUNTIME_ID,
            RuntimeSetupState {
                custom_binary_path: Some("/neverwrite/missing/grok".to_string()),
                ..RuntimeSetupState::default()
            },
        )
        .unwrap();

        assert_eq!(status.runtime_id, GROK_RUNTIME_ID);
        assert!(!status.binary_ready);
        assert_eq!(status.binary_source, AiRuntimeBinarySource::Missing);
        assert!(!status.auth_ready);
        assert!(status.onboarding_required);
    }

    #[test]
    fn setup_status_accepts_grok_xai_api_key() {
        let _guard = ENV_TEST_LOCK.lock().unwrap();
        let previous = std::env::var_os("XAI_API_KEY");
        std::env::remove_var("XAI_API_KEY");

        let current_exe = std::env::current_exe().unwrap();
        let mut env = HashMap::new();
        env.insert("XAI_API_KEY".to_string(), "xai-test-secret".to_string());
        let status = setup_status_for(
            GROK_RUNTIME_ID,
            RuntimeSetupState {
                custom_binary_path: Some(current_exe.display().to_string()),
                auth_method: Some("xai-api-key".to_string()),
                auth_ready: true,
                env,
                ..RuntimeSetupState::default()
            },
        )
        .unwrap();

        match previous {
            Some(value) => std::env::set_var("XAI_API_KEY", value),
            None => std::env::remove_var("XAI_API_KEY"),
        }

        assert_eq!(status.runtime_id, GROK_RUNTIME_ID);
        assert!(status.binary_ready);
        assert!(status.auth_ready);
        assert!(!status.onboarding_required);
        assert_eq!(status.auth_method.as_deref(), Some("xai-api-key"));
    }

    #[test]
    fn grok_xai_key_update_preserves_custom_binary_path() {
        let _guard = ENV_TEST_LOCK.lock().unwrap();
        let previous = std::env::var_os("XAI_API_KEY");
        std::env::remove_var("XAI_API_KEY");

        let temp = tempfile::tempdir().unwrap();
        let store_path = temp.path().join("runtime-setup.json");
        let native_ai = test_native_ai_with_secret_store(
            store_path,
            Arc::new(InMemoryRuntimeSecretStore::default()),
        );
        let current_exe = std::env::current_exe().unwrap();
        let current_exe_display = current_exe.display().to_string();

        native_ai
            .update_setup(&json!({
                "runtime_id": GROK_RUNTIME_ID,
                "input": {
                    "custom_binary_path": current_exe,
                    "xai_api_key": {
                        "action": "set",
                        "value": "xai-first-secret",
                    },
                },
            }))
            .unwrap();

        native_ai
            .update_setup(&json!({
                "runtime_id": GROK_RUNTIME_ID,
                "input": {
                    "custom_binary_path": null,
                    "xai_api_key": {
                        "action": "set",
                        "value": "xai-second-secret",
                    },
                },
            }))
            .unwrap();

        match previous {
            Some(value) => std::env::set_var("XAI_API_KEY", value),
            None => std::env::remove_var("XAI_API_KEY"),
        }

        let setup = native_ai.inner.lock().unwrap();
        let grok_setup = setup
            .setup
            .get(GROK_RUNTIME_ID)
            .expect("Grok setup should remain configured");
        assert_eq!(
            grok_setup.custom_binary_path.as_deref(),
            Some(current_exe_display.as_str())
        );
        assert_eq!(grok_setup.auth_method.as_deref(), Some("xai-api-key"));
        assert!(grok_setup.auth_ready);
    }

    #[test]
    fn inherited_xai_api_key_marks_grok_ready() {
        let _guard = ENV_TEST_LOCK.lock().unwrap();
        let previous = std::env::var_os("XAI_API_KEY");
        std::env::set_var("XAI_API_KEY", "xai-env-secret");

        let current_exe = std::env::current_exe().unwrap();
        let status = setup_status_for(
            GROK_RUNTIME_ID,
            RuntimeSetupState {
                custom_binary_path: Some(current_exe.display().to_string()),
                ..RuntimeSetupState::default()
            },
        )
        .unwrap();

        match previous {
            Some(value) => std::env::set_var("XAI_API_KEY", value),
            None => std::env::remove_var("XAI_API_KEY"),
        }

        assert!(status.binary_ready);
        assert!(status.auth_ready);
        assert!(!status.onboarding_required);
        assert_eq!(status.auth_method.as_deref(), Some("xai-api-key"));
    }

    #[test]
    fn unsupported_native_resume_fails_before_creating_placeholder_session() {
        let (event_tx, _event_rx) = mpsc::channel();
        let native_ai = NativeAi::new(event_tx);

        let result = native_ai.resume_runtime_session(
            &json!({
                "runtime_id": CLAUDE_RUNTIME_ID,
                "session_id": "session-1",
            }),
            native_ai.begin_session_start(None).unwrap(),
        );

        assert!(result
            .unwrap_err()
            .contains("does not support native session resume"));
        assert!(native_ai.inner.lock().unwrap().sessions.is_empty());
    }

    #[test]
    fn acp_subagent_session_created_fixture_preserves_notification_meta() {
        let notification = subagent_session_created_notification_fixture();
        let encoded = serde_json::to_value(&notification).unwrap();

        assert_eq!(
            encoded.get("sessionId").and_then(Value::as_str),
            Some(CHILD_RUNTIME_SESSION_ID)
        );
        assert_eq!(
            encoded
                .get("_meta")
                .and_then(|meta| meta.get(CODEX_ACP_EVENT_TYPE_KEY))
                .and_then(Value::as_str),
            Some(CODEX_ACP_SUBAGENT_CREATED_EVENT)
        );
        assert_eq!(
            encoded
                .get("_meta")
                .and_then(|meta| meta.get(CODEX_ACP_PARENT_SESSION_ID_KEY))
                .and_then(Value::as_str),
            Some(PARENT_RUNTIME_SESSION_ID)
        );

        let decoded: SessionNotification = serde_json::from_value(encoded).unwrap();
        let decoded_meta = decoded.meta.expect("subagent metadata should round-trip");
        assert_eq!(
            decoded_meta
                .get(CODEX_ACP_CHILD_SESSION_ID_KEY)
                .and_then(Value::as_str),
            Some(CHILD_RUNTIME_SESSION_ID)
        );
    }

    #[test]
    fn acp_subagent_fixtures_document_target_child_routing_contract() {
        let created = subagent_session_created_notification_fixture();
        let child_update = subagent_child_message_notification_fixture();
        let meta = created.meta.as_ref().expect("subagent creation meta");

        assert_eq!(
            meta.get(CODEX_ACP_EVENT_TYPE_KEY).and_then(Value::as_str),
            Some(CODEX_ACP_SUBAGENT_CREATED_EVENT)
        );
        assert_eq!(
            meta.get(CODEX_ACP_PARENT_SESSION_ID_KEY)
                .and_then(Value::as_str),
            Some(PARENT_RUNTIME_SESSION_ID)
        );
        assert_eq!(created.session_id.0.as_ref(), CHILD_RUNTIME_SESSION_ID);
        assert_eq!(child_update.session_id.0.as_ref(), CHILD_RUNTIME_SESSION_ID);
    }

    #[test]
    fn subagent_session_created_metadata_reads_update_meta() {
        let (event_tx, event_rx) = mpsc::channel();
        let session_state = Arc::new(Mutex::new(NativeAiInner::default()));
        insert_test_managed_session(&session_state, CODEX_RUNTIME_ID, PARENT_RUNTIME_SESSION_ID);
        let client = test_client_with_state(event_tx, Arc::clone(&session_state));

        run_client_future(
            client.session_notification(subagent_session_info_created_notification_fixture()),
        )
        .unwrap();

        let event = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("child session created event");
        let RpcOutput::Event {
            event_name,
            payload,
        } = event
        else {
            panic!("expected event");
        };
        assert_eq!(event_name, AI_SESSION_CREATED_EVENT);
        assert_eq!(
            payload.get("session_id").and_then(Value::as_str),
            Some(CHILD_RUNTIME_SESSION_ID)
        );
        assert_eq!(
            payload.get("parent_session_id").and_then(Value::as_str),
            Some(PARENT_RUNTIME_SESSION_ID)
        );

        let sessions = &session_state.lock().unwrap().sessions;
        assert!(sessions.contains_key(CHILD_RUNTIME_SESSION_ID));
    }

    #[test]
    fn subagent_session_created_metadata_creates_child_session() {
        let (event_tx, event_rx) = mpsc::channel();
        let session_state = Arc::new(Mutex::new(NativeAiInner::default()));
        insert_test_managed_session(&session_state, CODEX_RUNTIME_ID, PARENT_RUNTIME_SESSION_ID);
        let client = test_client_with_state(event_tx, Arc::clone(&session_state));

        run_client_future(
            client.session_notification(subagent_session_created_notification_fixture()),
        )
        .unwrap();

        let event = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("child session created event");
        let RpcOutput::Event {
            event_name,
            payload,
        } = event
        else {
            panic!("expected event");
        };
        assert_eq!(event_name, AI_SESSION_CREATED_EVENT);
        assert_eq!(
            payload.get("session_id").and_then(Value::as_str),
            Some(CHILD_RUNTIME_SESSION_ID)
        );
        assert_eq!(
            payload.get("parent_session_id").and_then(Value::as_str),
            Some(PARENT_RUNTIME_SESSION_ID)
        );
        assert_eq!(
            payload.get("runtime_session_id").and_then(Value::as_str),
            Some(CHILD_RUNTIME_SESSION_ID)
        );
        assert_eq!(
            payload.get("title").and_then(Value::as_str),
            Some("Galileo")
        );

        let event = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("child thinking started event");
        let RpcOutput::Event {
            event_name,
            payload,
        } = event
        else {
            panic!("expected event");
        };
        assert_eq!(event_name, AI_THINKING_STARTED_EVENT);
        assert_eq!(
            payload.get("session_id").and_then(Value::as_str),
            Some(CHILD_RUNTIME_SESSION_ID)
        );

        let event = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("child thinking delta event");
        let RpcOutput::Event {
            event_name,
            payload,
        } = event
        else {
            panic!("expected event");
        };
        assert_eq!(event_name, AI_THINKING_DELTA_EVENT);
        assert_eq!(
            payload.get("session_id").and_then(Value::as_str),
            Some(CHILD_RUNTIME_SESSION_ID)
        );

        let sessions = &session_state.lock().unwrap().sessions;
        assert!(sessions.contains_key(PARENT_RUNTIME_SESSION_ID));
        let child = sessions
            .get(CHILD_RUNTIME_SESSION_ID)
            .expect("child session should be registered");
        assert_eq!(
            child.session.parent_session_id.as_deref(),
            Some(PARENT_RUNTIME_SESSION_ID)
        );
        assert_eq!(
            child.session.runtime_session_id.as_deref(),
            Some(CHILD_RUNTIME_SESSION_ID)
        );
    }

    #[test]
    fn codex_maps_saved_login_methods_only_when_advertised() {
        let legacy = InitializeResponse::new(ProtocolVersion::V1);
        assert_eq!(codex_auth_id("chatgpt", &legacy), "chatgpt");
        let upstream = legacy.auth_methods(
            serde_json::from_value(
                json!([{"id":"chat-gpt","name":"ChatGPT"},{"id":"api-key","name":"Key"}]),
            )
            .unwrap(),
        );
        assert_eq!(codex_auth_id("chatgpt", &upstream), "chat-gpt");
        for key in ["openai-api-key", "codex-api-key"] {
            assert_eq!(codex_auth_id(key, &upstream), "api-key");
        }
    }

    #[test]
    fn v2_tool_summary_uses_authoritative_output_in_the_correct_session() {
        let (tx, _rx) = mpsc::channel();
        let client = test_client(tx);
        let updates = codex_v2::Updates::default();
        let notify = |id: &str, update: Value| {
            let n = serde_json::from_value(json!({"sessionId":id,"update":update})).unwrap();
            run_client_future(updates.notify(&client, n)).unwrap();
        };
        for id in ["root", "child"] {
            notify(
                id,
                json!({"sessionUpdate":"terminal_output_chunk","terminalId":"call",
                "data":BASE64_STANDARD.encode("partial")}),
            );
        }
        notify(
            "child",
            json!({"sessionUpdate":"terminal_update","terminalId":"call",
            "output":{"data":BASE64_STANDARD.encode("complete")},"exitStatus":{"exitCode":0}}),
        );
        assert_eq!(client.terminal_summary("root", "call").unwrap(), "partial");
        let summary = client.terminal_summary("child", "call").unwrap();
        assert!(summary.starts_with("complete"));
        assert!(!summary.contains("partial"));
    }

    #[test]
    fn v2_children_keep_independent_foreground_work_background_and_message_views() {
        let (tx, rx) = mpsc::channel();
        let state = Arc::new(Mutex::new(NativeAiInner::default()));
        insert_test_managed_session(&state, CODEX_RUNTIME_ID, "parent");
        let client = test_client_with_state(tx, Arc::clone(&state));
        let updates = codex_v2::Updates::default();
        let notify = |id: &str, update: Value| {
            let n = serde_json::from_value(json!({"sessionId":id,"update":update})).unwrap();
            run_client_future(updates.notify(&client, n)).unwrap();
        };
        for (parent, child) in [("parent", "left"), ("parent", "right"), ("left", "leaf")] {
            notify(
                parent,
                json!({"sessionUpdate":"subagent_update","sessionId":child,
                "title":"Shared title","state":{"state":"running"},"capabilities":{"cancel":{}}}),
            );
        }
        for id in ["left", "right", "left", "right"] {
            notify(
                id,
                json!({"sessionUpdate":"session_message","messageId":"shared",
                "senderSessionId":"left","recipientSessionId":"right"}),
            );
        }
        notify(
            "parent",
            json!({"sessionUpdate":"subagent_update","sessionId":"left",
            "state":{"state":"idle","stopReason":"end_turn","background":[{"type":"subagent","sessionId":"leaf"}]}}),
        );
        let snapshot = |id: &str| state.lock().unwrap().sessions[id].session.clone();
        assert_eq!(snapshot("left").subagent_background_count, Some(1));
        assert_eq!(
            snapshot("left").subagent_stop_reason.as_deref(),
            Some("end_turn")
        );
        assert_eq!(snapshot("left").status, AiSessionStatus::Idle);
        assert_eq!(snapshot("leaf").parent_session_id.as_deref(), Some("left"));
        assert_eq!(snapshot("leaf").status, AiSessionStatus::Streaming);
        assert_eq!(snapshot("right").status, AiSessionStatus::Streaming);
        notify(
            "left",
            json!({"sessionUpdate":"state_update","state":"running","background":[]}),
        );
        assert_eq!(snapshot("left").subagent_background_count, Some(0));
        assert_eq!(snapshot("left").status, AiSessionStatus::Streaming);
        assert!(snapshot("left").can_cancel_subagent);
        notify(
            "parent",
            json!({"sessionUpdate":"subagent_update","sessionId":"left","state":{"state":"unknown"},"capabilities":null}),
        );
        assert!(!snapshot("left").can_cancel_subagent);
        assert!(snapshot("left").closed_at.is_none());
        assert_eq!(rx.try_iter().filter(|e| matches!(e, RpcOutput::Event{event_name,..} if event_name==AI_MESSAGE_DELTA_EVENT)).count(),2);
    }

    fn v2_notify(updates: &codex_v2::Updates, client: &NativeAcpClient, id: &str, update: Value) {
        let notification = serde_json::from_value(json!({"sessionId":id,"update":update})).unwrap();
        run_client_future(updates.notify(client, notification)).unwrap();
    }

    fn event_names(rx: &mpsc::Receiver<RpcOutput>) -> Vec<(String, Value)> {
        rx.try_iter()
            .filter_map(|output| match output {
                RpcOutput::Event {
                    event_name,
                    payload,
                } => Some((event_name, payload)),
                _ => None,
            })
            .collect()
    }

    fn completed_turns(events: &[(String, Value)]) -> usize {
        events
            .iter()
            .filter(|(name, payload)| {
                name == AI_MESSAGE_COMPLETED_EVENT && payload["turn_complete"] == true
            })
            .count()
    }

    fn v2_text(text: &str) -> Value {
        json!({"sessionUpdate":"agent_message_chunk","messageId":"m",
            "content":{"type":"text","text":text}})
    }

    #[test]
    fn v2_turns_started_by_codex_open_and_close_like_prompted_ones() {
        let (tx, rx) = mpsc::channel();
        let state = Arc::new(Mutex::new(NativeAiInner::default()));
        insert_test_managed_session(&state, CODEX_RUNTIME_ID, "root");
        let client = test_client_with_state(tx, Arc::clone(&state));
        let updates = codex_v2::Updates::default();
        let status = || {
            state.lock().unwrap().sessions["root"]
                .session
                .status
                .clone()
        };
        let mut messages = HashSet::new();
        // The adapter reports "unknown" when it loses the App Server.
        for end in [
            json!({"sessionUpdate":"state_update","state":"idle","stopReason":"end_turn"}),
            json!({"sessionUpdate":"state_update","state":"unknown"}),
        ] {
            let running = json!({"sessionUpdate":"state_update","state":"running"});
            v2_notify(&updates, &client, "root", running);
            assert_eq!(status(), AiSessionStatus::Streaming);
            v2_notify(&updates, &client, "root", v2_text("goal progress"));
            v2_notify(&updates, &client, "root", end);
            assert_eq!(status(), AiSessionStatus::Idle);
            let events = event_names(&rx);
            assert_eq!(completed_turns(&events), 1);
            for (name, payload) in events {
                if name == AI_MESSAGE_DELTA_EVENT {
                    messages.insert(payload["message_id"].to_string());
                }
            }
        }
        assert_eq!(messages.len(), 2);

        let notice = json!({"sessionUpdate":"notice","title":"Heads up","severity":"info"});
        v2_notify(&updates, &client, "root", notice);
        let events = event_names(&rx);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].0, AI_STATUS_EVENT);
        assert_eq!(events[0].1["title"], "Heads up");
        assert_eq!(status(), AiSessionStatus::Idle);
    }

    #[test]
    fn v2_background_snapshot_does_not_complete_a_prompt() {
        let (tx, rx) = mpsc::channel();
        let state = Arc::new(Mutex::new(NativeAiInner::default()));
        insert_test_managed_session(&state, CODEX_RUNTIME_ID, "root");
        let client = test_client_with_state(tx, Arc::clone(&state));
        let updates = codex_v2::Updates::default();
        let running = json!({"sessionUpdate":"state_update","state":"running"});
        v2_notify(&updates, &client, "root", running);
        // A prompt can take over a turn that Codex started on its own.
        assert!(client.begin_prompted_turn("root").is_some());
        assert!(client.begin_prompted_turn("root").is_none());
        let snapshot = json!({"sessionUpdate":"state_update","state":"idle","background":[]});
        v2_notify(&updates, &client, "root", snapshot);
        v2_notify(&updates, &client, "root", v2_text("answer"));
        assert_eq!(completed_turns(&event_names(&rx)), 0);
        v2_notify(
            &updates,
            &client,
            "root",
            json!({"sessionUpdate":"state_update","state":"idle","stopReason":"end_turn"}),
        );
        assert_eq!(completed_turns(&event_names(&rx)), 1);
    }

    #[test]
    fn v2_updates_wait_until_the_session_is_registered() {
        let (tx, rx) = mpsc::channel();
        let state = Arc::new(Mutex::new(NativeAiInner::default()));
        let client = test_client_with_state(tx, Arc::clone(&state));
        let mut updates = codex_v2::Updates::default();
        updates.held = tokio::sync::Mutex::new(Some(Vec::new()));
        for activity in ["running", "idle"] {
            v2_notify(
                &updates,
                &client,
                "root",
                json!({"sessionUpdate":"subagent_update","sessionId":activity,
                    "state":{"state":activity},"capabilities":{"cancel":{}}}),
            );
        }
        assert!(event_names(&rx).is_empty());
        insert_test_managed_session(&state, CODEX_RUNTIME_ID, "root");
        run_client_future(updates.session_registered(&client));
        let state = state.lock().unwrap();
        for child in ["running", "idle"] {
            let session = &state.sessions[child].session;
            assert_eq!(session.parent_session_id.as_deref(), Some("root"));
            assert_eq!(session.subagent_state.as_deref(), Some(child));
            assert!(session.can_cancel_subagent);
        }
    }

    #[test]
    fn v2_child_failure_is_reported_once_and_cleared_by_new_work() {
        let (tx, rx) = mpsc::channel();
        let state = Arc::new(Mutex::new(NativeAiInner::default()));
        insert_test_managed_session(&state, CODEX_RUNTIME_ID, "root");
        let client = test_client_with_state(tx, Arc::clone(&state));
        let updates = codex_v2::Updates::default();
        let status = || state.lock().unwrap().sessions["kid"].session.status.clone();
        let announce = |state: Value| {
            let update = json!({"sessionUpdate":"subagent_update","sessionId":"kid","state":state});
            v2_notify(&updates, &client, "root", update);
        };
        let failure = json!({"state":"idle","stopReason":"error",
            "error":{"code":-32603,"message":"Model unavailable"}});
        announce(json!({"state":"running"}));
        announce(failure.clone());
        // The child repeats the transition, and snapshots omit its reason.
        let mut repeated = failure;
        repeated["sessionUpdate"] = json!("state_update");
        v2_notify(&updates, &client, "kid", repeated);
        announce(json!({"state":"idle","background":[]}));
        assert_eq!(status(), AiSessionStatus::Error);
        let errors: Vec<_> = event_names(&rx)
            .into_iter()
            .filter(|(name, _)| name == AI_SESSION_ERROR_EVENT)
            .collect();
        assert_eq!(errors.len(), 1);
        assert_eq!(errors[0].1["session_id"], "kid");
        assert_eq!(errors[0].1["message"], "Model unavailable");
        announce(json!({"state":"running"}));
        assert_eq!(status(), AiSessionStatus::Streaming);
        announce(json!({"state":"idle","stopReason":"end_turn"}));
        assert_eq!(status(), AiSessionStatus::Idle);
    }

    #[test]
    fn cancelling_codex_does_not_wait_before_other_requests_or_hide_the_next_turn() {
        let (tx, _rx) = mpsc::channel();
        let ai = NativeAi::new(tx);
        insert_test_managed_session(&ai.inner, CODEX_RUNTIME_ID, "root");
        let (command_tx, mut commands) = tokio::sync::mpsc::unbounded_channel();
        let set_status = |status: AiSessionStatus| {
            let mut state = ai.inner.lock().unwrap();
            let managed = state.sessions.get_mut("root").unwrap();
            managed.session.status = status;
            managed.runtime_handle = Some(AcpSessionHandle {
                process_id: 1,
                protocol: AcpProtocol::V2,
                command_tx: command_tx.clone(),
                prompt_capabilities: Default::default(),
            });
        };
        set_status(AiSessionStatus::Streaming);
        let args = json!({"sessionId":"root"});
        let cancellation = ai.start_cancel_turn(&args).unwrap();
        assert!(cancellation.waits_for_turn());
        // The runtime has not answered yet and the session is still available.
        let Some(AcpCommand::Cancel { response_tx, .. }) = commands.blocking_recv() else {
            panic!("expected a cancellation");
        };
        assert_eq!(ai.load_session(&args).unwrap()["status"], "streaming");
        // Another turn begins before the waiting thread gets to run.
        response_tx.send(Ok(())).unwrap();
        assert_eq!(cancellation.finish().unwrap()["status"], "streaming");
        assert_eq!(ai.load_session(&args).unwrap()["status"], "streaming");
    }

    #[test]
    fn standard_child_can_be_reactivated_without_recreating_history() {
        let (tx, rx) = mpsc::channel();
        let state = Arc::new(Mutex::new(NativeAiInner::default()));
        insert_test_managed_session(&state, CODEX_RUNTIME_ID, PARENT_RUNTIME_SESSION_ID);
        let client = test_client_with_state(tx, Arc::clone(&state));
        for activity in ["running", "idle", "running"] {
            for update in [
                json!({"sessionUpdate":"subagent_update","sessionId":"worker","title":"Tests","state":{"state":activity},"capabilities":{"cancel":{}}}),
                json!({"sessionUpdate":"session_message","messageId":"1","senderSessionId":"worker","content":[{"type":"text","text":"ok"}]}),
            ] {
                let args = serde_json::from_value(
                    json!({"sessionId":PARENT_RUNTIME_SESSION_ID,"update":update}),
                )
                .unwrap();
                run_client_future(client.session_notification(args)).unwrap();
            }
            let snapshot = state.lock().unwrap();
            assert_eq!(snapshot.sessions.len(), 2);
            let child = &snapshot.sessions["worker"].session;
            assert_eq!(child.subagent_state.as_deref(), Some(activity));
            assert!(child.can_cancel_subagent);
            assert!(child.closed_at.is_none());
        }
        assert_eq!(rx.try_iter().filter(|e| matches!(e, RpcOutput::Event{event_name,..} if event_name==AI_MESSAGE_DELTA_EVENT)).count(),1);
    }

    #[test]
    fn codex_history_preserves_immediate_parent_across_repeated_announcements() {
        let (tx, _rx) = mpsc::channel();
        let state = Arc::new(Mutex::new(NativeAiInner::default()));
        insert_test_managed_session(&state, CODEX_RUNTIME_ID, PARENT_RUNTIME_SESSION_ID);
        let client = test_client_with_state(tx, Arc::clone(&state));
        for _ in 0..2 {
            for (parent, child) in [
                (PARENT_RUNTIME_SESSION_ID, "backend"),
                (PARENT_RUNTIME_SESSION_ID, "frontend"),
                ("backend", "database"),
            ] {
                let mut meta = subagent_session_created_meta();
                meta.insert(CODEX_ACP_PARENT_THREAD_ID_KEY.into(), json!(parent));
                meta.insert(CODEX_ACP_CHILD_THREAD_ID_KEY.into(), json!(child));
                let session = client
                    .create_subagent_session_from_meta(child, Some(&meta))
                    .unwrap();
                assert_eq!(session.parent_session_id.as_deref(), Some(parent));
            }
        }
        assert_eq!(state.lock().unwrap().sessions.len(), 4);
    }

    #[test]
    fn repeated_subagent_registration_creates_exactly_one_child_session() {
        let (event_tx, event_rx) = mpsc::channel();
        let session_state = Arc::new(Mutex::new(NativeAiInner::default()));
        insert_test_managed_session(&session_state, CODEX_RUNTIME_ID, PARENT_RUNTIME_SESSION_ID);
        let client = test_client_with_state(event_tx, Arc::clone(&session_state));

        for _ in 0..2 {
            run_client_future(
                client.session_notification(subagent_session_info_created_notification_fixture()),
            )
            .unwrap();
        }

        let events = event_rx.try_iter().collect::<Vec<_>>();
        assert_eq!(
            events
                .iter()
                .filter(|event| matches!(
                    event,
                    RpcOutput::Event { event_name, payload }
                        if event_name == AI_SESSION_CREATED_EVENT
                            && payload.get("session_id").and_then(Value::as_str)
                                == Some(CHILD_RUNTIME_SESSION_ID)
                ))
                .count(),
            1,
            "events={events:?}"
        );
        let state = session_state.lock().unwrap();
        assert_eq!(state.sessions.len(), 2);
        assert!(state.sessions.contains_key(CHILD_RUNTIME_SESSION_ID));
    }

    #[test]
    fn subagent_thread_id_is_authoritative_over_session_aliases() {
        let (event_tx, event_rx) = mpsc::channel();
        let session_state = Arc::new(Mutex::new(NativeAiInner::default()));
        insert_test_managed_session(&session_state, CODEX_RUNTIME_ID, PARENT_RUNTIME_SESSION_ID);
        let client = test_client_with_state(event_tx, Arc::clone(&session_state));
        let mut meta = subagent_session_created_meta();
        meta.insert(
            CODEX_ACP_PARENT_SESSION_ID_KEY.to_string(),
            json!("stale-parent-session-alias"),
        );
        meta.insert(
            CODEX_ACP_CHILD_SESSION_ID_KEY.to_string(),
            json!("stale-child-session-alias"),
        );

        run_client_future(
            client.session_notification(
                SessionNotification::new(
                    "stale-child-session-alias",
                    SessionUpdate::SessionInfoUpdate(SessionInfoUpdate::new().title("Galileo")),
                )
                .meta(meta),
            ),
        )
        .unwrap();

        let RpcOutput::Event {
            event_name,
            payload,
        } = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("authoritative child registration event")
        else {
            panic!("expected event");
        };
        assert_eq!(event_name, AI_SESSION_CREATED_EVENT);
        assert_eq!(
            payload.get("session_id").and_then(Value::as_str),
            Some(CHILD_RUNTIME_SESSION_ID)
        );
        assert_eq!(
            payload.get("parent_session_id").and_then(Value::as_str),
            Some(PARENT_RUNTIME_SESSION_ID)
        );
        let state = session_state.lock().unwrap();
        assert!(state.sessions.contains_key(CHILD_RUNTIME_SESSION_ID));
        assert!(!state.sessions.contains_key("stale-child-session-alias"));
    }

    #[test]
    fn session_info_update_updates_title_without_timeline_activity() {
        let (event_tx, event_rx) = mpsc::channel();
        let session_state = Arc::new(Mutex::new(NativeAiInner::default()));
        insert_test_managed_session(&session_state, CLAUDE_RUNTIME_ID, "claude-session");
        let client = test_client_with_state(event_tx, Arc::clone(&session_state));

        run_client_future(client.session_notification(SessionNotification::new(
            "claude-session",
            SessionUpdate::SessionInfoUpdate(
                SessionInfoUpdate::new().title("Investigate startup crash"),
            ),
        )))
        .unwrap();

        let RpcOutput::Event {
            event_name,
            payload,
        } = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("session info update should emit one session update")
        else {
            panic!("expected event");
        };
        assert_eq!(event_name, AI_SESSION_UPDATED_EVENT);
        assert_eq!(
            payload.get("session_id").and_then(Value::as_str),
            Some("claude-session")
        );
        assert_eq!(
            payload.get("title").and_then(Value::as_str),
            Some("Investigate startup crash")
        );
        assert!(event_rx.try_recv().is_err());

        let state = session_state.lock().unwrap();
        assert_eq!(
            state
                .sessions
                .get("claude-session")
                .and_then(|managed| managed.session.title.as_deref()),
            Some("Investigate startup crash")
        );
    }

    #[test]
    fn usage_update_preserves_dynamic_context_window_size() {
        let (event_tx, event_rx) = mpsc::channel();
        let client = test_client(event_tx);

        run_client_future(client.session_notification(SessionNotification::new(
            "codex-session",
            SessionUpdate::UsageUpdate(UsageUpdate::new(136_000, 272_000)),
        )))
        .unwrap();

        let RpcOutput::Event {
            event_name,
            payload,
        } = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("token usage event")
        else {
            panic!("expected event");
        };
        assert_eq!(event_name, AI_TOKEN_USAGE_EVENT);
        assert_eq!(
            payload.get("session_id").and_then(Value::as_str),
            Some("codex-session")
        );
        assert_eq!(payload.get("used").and_then(Value::as_u64), Some(136_000));
        assert_eq!(payload.get("size").and_then(Value::as_u64), Some(272_000));
        assert!(event_rx.try_recv().is_err());
    }

    #[test]
    fn session_info_update_preserves_active_text_streams() {
        let (event_tx, event_rx) = mpsc::channel();
        let session_state = Arc::new(Mutex::new(NativeAiInner::default()));
        insert_test_managed_session(&session_state, CLAUDE_RUNTIME_ID, "claude-session");
        let client = test_client_with_state(event_tx, session_state);
        client.begin_message("claude-session");
        while event_rx.try_recv().is_ok() {}

        run_client_future(client.session_notification(SessionNotification::new(
            "claude-session",
            SessionUpdate::SessionInfoUpdate(SessionInfoUpdate::new().title("New title")),
        )))
        .unwrap();

        let RpcOutput::Event { event_name, .. } = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("session info update should emit session update")
        else {
            panic!("expected event");
        };
        assert_eq!(event_name, AI_SESSION_UPDATED_EVENT);
        assert!(event_rx.try_recv().is_err());
        assert!(client.has_active_text_message("claude-session", MessageRole::Assistant));
    }

    #[test]
    fn session_info_update_ignores_unknown_sessions() {
        let (event_tx, event_rx) = mpsc::channel();
        let client = test_client(event_tx);

        run_client_future(client.session_notification(SessionNotification::new(
            "missing-session",
            SessionUpdate::SessionInfoUpdate(SessionInfoUpdate::new().title("Ignored title")),
        )))
        .unwrap();

        assert!(event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .is_err());
    }

    #[test]
    fn child_runtime_updates_do_not_mutate_parent_message_state() {
        let (event_tx, event_rx) = mpsc::channel();
        let session_state = Arc::new(Mutex::new(NativeAiInner::default()));
        insert_test_managed_session(&session_state, CODEX_RUNTIME_ID, PARENT_RUNTIME_SESSION_ID);
        let client = test_client_with_state(event_tx, session_state);

        run_client_future(
            client.session_notification(subagent_child_message_notification_fixture()),
        )
        .unwrap();

        let event = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("child message started event");
        let RpcOutput::Event {
            event_name,
            payload,
        } = event
        else {
            panic!("expected event");
        };
        assert_eq!(event_name, AI_MESSAGE_STARTED_EVENT);
        assert_eq!(
            payload.get("session_id").and_then(Value::as_str),
            Some(CHILD_RUNTIME_SESSION_ID)
        );
        assert_eq!(
            payload.get("role").and_then(Value::as_str),
            Some(MessageRole::Assistant.as_str())
        );

        let event = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("child message delta event");
        let RpcOutput::Event {
            event_name,
            payload,
        } = event
        else {
            panic!("expected event");
        };
        assert_eq!(event_name, AI_MESSAGE_DELTA_EVENT);
        assert_eq!(
            payload.get("session_id").and_then(Value::as_str),
            Some(CHILD_RUNTIME_SESSION_ID)
        );
        assert_eq!(
            payload.get("role").and_then(Value::as_str),
            Some(MessageRole::Assistant.as_str())
        );

        assert!(client.has_active_text_message(CHILD_RUNTIME_SESSION_ID, MessageRole::Assistant));
        assert!(!client.has_active_text_message(PARENT_RUNTIME_SESSION_ID, MessageRole::Assistant));
        assert!(!client.has_active_text_message(CHILD_RUNTIME_SESSION_ID, MessageRole::User));
    }

    #[test]
    fn child_user_message_chunks_emit_user_role_without_touching_assistant_state() {
        let (event_tx, event_rx) = mpsc::channel();
        let session_state = Arc::new(Mutex::new(NativeAiInner::default()));
        insert_test_managed_session(&session_state, CODEX_RUNTIME_ID, PARENT_RUNTIME_SESSION_ID);
        let client = test_client_with_state(event_tx, session_state);

        run_client_future(
            client.session_notification(subagent_child_user_message_notification_fixture()),
        )
        .unwrap();

        let RpcOutput::Event {
            event_name,
            payload,
        } = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("child user message started event")
        else {
            panic!("expected event");
        };
        assert_eq!(event_name, AI_MESSAGE_STARTED_EVENT);
        assert_eq!(
            payload.get("session_id").and_then(Value::as_str),
            Some(CHILD_RUNTIME_SESSION_ID)
        );
        assert_eq!(
            payload.get("role").and_then(Value::as_str),
            Some(MessageRole::User.as_str())
        );
        let user_message_id = payload
            .get("message_id")
            .and_then(Value::as_str)
            .expect("user message id")
            .to_string();

        let RpcOutput::Event {
            event_name,
            payload,
        } = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("child user message delta event")
        else {
            panic!("expected event");
        };
        assert_eq!(event_name, AI_MESSAGE_DELTA_EVENT);
        assert_eq!(
            payload.get("session_id").and_then(Value::as_str),
            Some(CHILD_RUNTIME_SESSION_ID)
        );
        assert_eq!(
            payload.get("message_id").and_then(Value::as_str),
            Some(user_message_id.as_str())
        );
        assert_eq!(
            payload.get("role").and_then(Value::as_str),
            Some(MessageRole::User.as_str())
        );
        assert_eq!(
            payload.get("delta").and_then(Value::as_str),
            Some("Parent task for child agent")
        );

        assert!(client.has_active_text_message(CHILD_RUNTIME_SESSION_ID, MessageRole::User));
        assert!(!client.has_active_text_message(CHILD_RUNTIME_SESSION_ID, MessageRole::Assistant));
        assert!(!client.has_active_text_message(PARENT_RUNTIME_SESSION_ID, MessageRole::User));

        run_client_future(
            client.session_notification(subagent_child_message_notification_fixture()),
        )
        .unwrap();

        let RpcOutput::Event {
            event_name,
            payload,
        } = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("child user message completed event")
        else {
            panic!("expected event");
        };
        assert_eq!(event_name, AI_MESSAGE_COMPLETED_EVENT);
        assert_eq!(
            payload.get("session_id").and_then(Value::as_str),
            Some(CHILD_RUNTIME_SESSION_ID)
        );
        assert_eq!(
            payload.get("message_id").and_then(Value::as_str),
            Some(user_message_id.as_str())
        );
        assert_eq!(
            payload.get("role").and_then(Value::as_str),
            Some(MessageRole::User.as_str())
        );

        let RpcOutput::Event {
            event_name,
            payload,
        } = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("child assistant message started event")
        else {
            panic!("expected event");
        };
        assert_eq!(event_name, AI_MESSAGE_STARTED_EVENT);
        assert_eq!(
            payload.get("session_id").and_then(Value::as_str),
            Some(CHILD_RUNTIME_SESSION_ID)
        );
        assert_eq!(
            payload.get("role").and_then(Value::as_str),
            Some(MessageRole::Assistant.as_str())
        );
        let assistant_message_id = payload
            .get("message_id")
            .and_then(Value::as_str)
            .expect("assistant message id")
            .to_string();
        assert_ne!(assistant_message_id, user_message_id);

        let RpcOutput::Event {
            event_name,
            payload,
        } = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("child assistant message delta event")
        else {
            panic!("expected event");
        };
        assert_eq!(event_name, AI_MESSAGE_DELTA_EVENT);
        assert_eq!(
            payload.get("session_id").and_then(Value::as_str),
            Some(CHILD_RUNTIME_SESSION_ID)
        );
        assert_eq!(
            payload.get("message_id").and_then(Value::as_str),
            Some(assistant_message_id.as_str())
        );
        assert_eq!(
            payload.get("role").and_then(Value::as_str),
            Some(MessageRole::Assistant.as_str())
        );

        assert!(!client.has_active_text_message(CHILD_RUNTIME_SESSION_ID, MessageRole::User));
        assert!(client.has_active_text_message(CHILD_RUNTIME_SESSION_ID, MessageRole::Assistant));
        assert!(!client.has_active_text_message(PARENT_RUNTIME_SESSION_ID, MessageRole::Assistant));
    }

    #[test]
    fn root_user_message_chunks_do_not_echo_expanded_runtime_prompts() {
        let (event_tx, event_rx) = mpsc::channel();
        let session_state = Arc::new(Mutex::new(NativeAiInner::default()));
        insert_test_managed_session(&session_state, GROK_RUNTIME_ID, "grok-session");
        let client = test_client_with_state(event_tx, session_state);

        run_client_future(client.session_notification(SessionNotification::new(
            "grok-session",
            SessionUpdate::UserMessageChunk(ContentChunk::new(ContentBlock::from(
                "<attached_folder name=\"Daily note\" path=\"Analysis/June 2026\" />\n\n/private/vault/Analysis/June 2026",
            ))),
        )))
        .unwrap();

        assert!(event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .is_err());
        assert!(!client.has_active_text_message("grok-session", MessageRole::User));
    }

    #[test]
    fn child_user_message_closes_before_child_thinking_starts() {
        let (event_tx, event_rx) = mpsc::channel();
        let session_state = Arc::new(Mutex::new(NativeAiInner::default()));
        insert_test_managed_session(&session_state, CODEX_RUNTIME_ID, PARENT_RUNTIME_SESSION_ID);
        let client = test_client_with_state(event_tx, session_state);

        run_client_future(
            client.session_notification(subagent_child_user_message_notification_fixture()),
        )
        .unwrap();

        let RpcOutput::Event {
            event_name,
            payload,
        } = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("child user message started event")
        else {
            panic!("expected event");
        };
        assert_eq!(event_name, AI_MESSAGE_STARTED_EVENT);
        let user_message_id = payload
            .get("message_id")
            .and_then(Value::as_str)
            .expect("user message id")
            .to_string();

        let RpcOutput::Event { event_name, .. } = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("child user message delta event")
        else {
            panic!("expected event");
        };
        assert_eq!(event_name, AI_MESSAGE_DELTA_EVENT);
        assert!(client.has_active_text_message(CHILD_RUNTIME_SESSION_ID, MessageRole::User));

        run_client_future(client.session_notification(SessionNotification::new(
            CHILD_RUNTIME_SESSION_ID,
            SessionUpdate::AgentThoughtChunk(ContentChunk::new(ContentBlock::from(
                "Thinking about the delegated task",
            ))),
        )))
        .unwrap();

        let RpcOutput::Event {
            event_name,
            payload,
        } = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("child user message completed event")
        else {
            panic!("expected event");
        };
        assert_eq!(event_name, AI_MESSAGE_COMPLETED_EVENT);
        assert_eq!(
            payload.get("session_id").and_then(Value::as_str),
            Some(CHILD_RUNTIME_SESSION_ID)
        );
        assert_eq!(
            payload.get("message_id").and_then(Value::as_str),
            Some(user_message_id.as_str())
        );
        assert_eq!(
            payload.get("role").and_then(Value::as_str),
            Some(MessageRole::User.as_str())
        );

        let RpcOutput::Event { event_name, .. } = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("child thinking started event")
        else {
            panic!("expected event");
        };
        assert_eq!(event_name, AI_THINKING_STARTED_EVENT);
        assert!(!client.has_active_text_message(CHILD_RUNTIME_SESSION_ID, MessageRole::User));
    }

    #[test]
    fn child_turn_started_lifecycle_marks_child_streaming() {
        let (event_tx, event_rx) = mpsc::channel();
        let session_state = Arc::new(Mutex::new(NativeAiInner::default()));
        insert_test_managed_session(&session_state, CODEX_RUNTIME_ID, PARENT_RUNTIME_SESSION_ID);
        insert_test_managed_session(&session_state, CODEX_RUNTIME_ID, CHILD_RUNTIME_SESSION_ID);
        mark_test_session_as_child(
            &session_state,
            CHILD_RUNTIME_SESSION_ID,
            CHILD_RUNTIME_SESSION_ID,
        );
        {
            let mut state = session_state.lock().unwrap();
            state
                .sessions
                .get_mut(CHILD_RUNTIME_SESSION_ID)
                .expect("child session should exist")
                .session
                .closed_at = Some("123".to_string());
        }
        let client = test_client_with_state(event_tx, Arc::clone(&session_state));

        run_client_future(
            client.session_notification(turn_lifecycle_notification_fixture(
                CHILD_RUNTIME_SESSION_ID,
                CODEX_ACP_TURN_STARTED_EVENT,
                "turn-1",
            )),
        )
        .unwrap();

        let RpcOutput::Event {
            event_name,
            payload,
        } = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("turn-start lifecycle should update child session")
        else {
            panic!("expected event");
        };
        assert_eq!(event_name, AI_SESSION_UPDATED_EVENT);
        assert_eq!(
            payload.get("session_id").and_then(Value::as_str),
            Some(CHILD_RUNTIME_SESSION_ID)
        );
        assert_eq!(
            payload.get("status").and_then(Value::as_str),
            Some("streaming")
        );
        assert!(payload.get("closed_at").is_none());
    }

    #[test]
    fn child_turn_complete_lifecycle_closes_child_message_and_marks_idle() {
        let (event_tx, event_rx) = mpsc::channel();
        let session_state = Arc::new(Mutex::new(NativeAiInner::default()));
        insert_test_managed_session(&session_state, CODEX_RUNTIME_ID, PARENT_RUNTIME_SESSION_ID);
        insert_test_managed_session(&session_state, CODEX_RUNTIME_ID, CHILD_RUNTIME_SESSION_ID);
        mark_test_session_as_child(
            &session_state,
            CHILD_RUNTIME_SESSION_ID,
            CHILD_RUNTIME_SESSION_ID,
        );
        {
            let mut state = session_state.lock().unwrap();
            state
                .sessions
                .get_mut(CHILD_RUNTIME_SESSION_ID)
                .expect("child session should exist")
                .session
                .status = AiSessionStatus::Streaming;
        }
        let client = test_client_with_state(event_tx, Arc::clone(&session_state));
        client.begin_user_message(CHILD_RUNTIME_SESSION_ID);
        client.begin_message(CHILD_RUNTIME_SESSION_ID);
        while event_rx.try_recv().is_ok() {}

        run_client_future(
            client.session_notification(turn_lifecycle_notification_fixture(
                CHILD_RUNTIME_SESSION_ID,
                CODEX_ACP_TURN_COMPLETE_EVENT,
                "turn-1",
            )),
        )
        .unwrap();

        let mut saw_user_message_completed = false;
        let mut saw_assistant_message_completed = false;
        let mut saw_idle_update = false;
        for _ in 0..3 {
            let RpcOutput::Event {
                event_name,
                payload,
            } = event_rx
                .recv_timeout(StdDuration::from_millis(250))
                .expect("turn-complete lifecycle event")
            else {
                panic!("expected event");
            };
            if event_name == AI_MESSAGE_COMPLETED_EVENT
                && payload.get("session_id").and_then(Value::as_str)
                    == Some(CHILD_RUNTIME_SESSION_ID)
            {
                if payload.get("role").and_then(Value::as_str) == Some(MessageRole::User.as_str()) {
                    saw_user_message_completed = true;
                }
                if payload.get("role").and_then(Value::as_str)
                    == Some(MessageRole::Assistant.as_str())
                {
                    saw_assistant_message_completed = true;
                }
            }
            if event_name == AI_SESSION_UPDATED_EVENT
                && payload.get("session_id").and_then(Value::as_str)
                    == Some(CHILD_RUNTIME_SESSION_ID)
                && payload.get("status").and_then(Value::as_str) == Some("idle")
            {
                saw_idle_update = true;
            }
        }

        assert!(saw_user_message_completed);
        assert!(saw_assistant_message_completed);
        assert!(saw_idle_update);
        assert!(!client.has_active_text_message(CHILD_RUNTIME_SESSION_ID, MessageRole::User));
        assert!(!client.has_active_text_message(CHILD_RUNTIME_SESSION_ID, MessageRole::Assistant));
    }

    #[test]
    fn stale_child_turn_complete_does_not_mark_new_turn_idle() {
        let (event_tx, event_rx) = mpsc::channel();
        let session_state = Arc::new(Mutex::new(NativeAiInner::default()));
        insert_test_managed_session(&session_state, CODEX_RUNTIME_ID, PARENT_RUNTIME_SESSION_ID);
        insert_test_managed_session(&session_state, CODEX_RUNTIME_ID, CHILD_RUNTIME_SESSION_ID);
        mark_test_session_as_child(
            &session_state,
            CHILD_RUNTIME_SESSION_ID,
            CHILD_RUNTIME_SESSION_ID,
        );
        let client = test_client_with_state(event_tx, Arc::clone(&session_state));

        run_client_future(
            client.session_notification(turn_lifecycle_notification_fixture(
                CHILD_RUNTIME_SESSION_ID,
                CODEX_ACP_TURN_STARTED_EVENT,
                "turn-2",
            )),
        )
        .unwrap();
        client.begin_message(CHILD_RUNTIME_SESSION_ID);
        while event_rx.try_recv().is_ok() {}

        run_client_future(
            client.session_notification(turn_lifecycle_notification_fixture(
                CHILD_RUNTIME_SESSION_ID,
                CODEX_ACP_TURN_COMPLETE_EVENT,
                "turn-1",
            )),
        )
        .unwrap();

        assert!(event_rx.try_recv().is_err());
        assert!(client.has_active_text_message(CHILD_RUNTIME_SESSION_ID, MessageRole::Assistant));
        let state = session_state.lock().unwrap();
        assert_eq!(
            state
                .sessions
                .get(CHILD_RUNTIME_SESSION_ID)
                .expect("child session should exist")
                .session
                .status,
            AiSessionStatus::Streaming
        );
    }

    #[test]
    fn root_turn_lifecycle_does_not_close_main_thread_path() {
        let (event_tx, event_rx) = mpsc::channel();
        let session_state = Arc::new(Mutex::new(NativeAiInner::default()));
        insert_test_managed_session(&session_state, CODEX_RUNTIME_ID, PARENT_RUNTIME_SESSION_ID);
        {
            let mut state = session_state.lock().unwrap();
            state
                .sessions
                .get_mut(PARENT_RUNTIME_SESSION_ID)
                .expect("parent session should exist")
                .session
                .status = AiSessionStatus::Streaming;
        }
        let client = test_client_with_state(event_tx, Arc::clone(&session_state));
        client.begin_message(PARENT_RUNTIME_SESSION_ID);
        while event_rx.try_recv().is_ok() {}

        run_client_future(
            client.session_notification(turn_lifecycle_notification_fixture(
                PARENT_RUNTIME_SESSION_ID,
                CODEX_ACP_TURN_COMPLETE_EVENT,
                "turn-1",
            )),
        )
        .unwrap();

        assert!(event_rx.try_recv().is_err());
        assert!(client.has_active_text_message(PARENT_RUNTIME_SESSION_ID, MessageRole::Assistant));
        let state = session_state.lock().unwrap();
        assert_eq!(
            state
                .sessions
                .get(PARENT_RUNTIME_SESSION_ID)
                .expect("parent session should exist")
                .session
                .status,
            AiSessionStatus::Streaming
        );
    }

    #[test]
    fn subagent_close_breadcrumb_marks_child_closed() {
        let (event_tx, event_rx) = mpsc::channel();
        let session_state = Arc::new(Mutex::new(NativeAiInner::default()));
        insert_test_managed_session(&session_state, CODEX_RUNTIME_ID, PARENT_RUNTIME_SESSION_ID);
        let client = test_client_with_state(event_tx, Arc::clone(&session_state));

        run_client_future(
            client.session_notification(subagent_session_info_created_notification_fixture()),
        )
        .unwrap();
        while event_rx.try_recv().is_ok() {}

        run_client_future(
            client.session_notification(subagent_child_message_notification_fixture()),
        )
        .unwrap();
        while event_rx.try_recv().is_ok() {}
        assert!(client.has_active_text_message(CHILD_RUNTIME_SESSION_ID, MessageRole::Assistant));

        let close_meta = Meta::from_iter([
            (
                CODEX_ACP_EVENT_TYPE_KEY.to_string(),
                json!(CODEX_ACP_SUBAGENT_BREADCRUMB_EVENT),
            ),
            (
                CODEX_ACP_CHILD_SESSION_ID_KEY.to_string(),
                json!(CHILD_RUNTIME_SESSION_ID),
            ),
            (
                CODEX_ACP_SUBAGENT_EVENT_TYPE_KEY.to_string(),
                json!(CODEX_ACP_SUBAGENT_CLOSE_END_EVENT),
            ),
        ]);
        run_client_future(
            client.session_notification(SessionNotification::new(
                PARENT_RUNTIME_SESSION_ID,
                SessionUpdate::ToolCall(
                    ToolCall::new(ToolCallId::from("subagent-close-1"), "Closed Galileo")
                        .kind(ToolKind::Other)
                        .status(ToolCallStatus::Completed)
                        .meta(close_meta),
                ),
            )),
        )
        .unwrap();

        let mut saw_message_completed = false;
        let mut saw_closed_update = false;
        for _ in 0..3 {
            let RpcOutput::Event {
                event_name,
                payload,
            } = event_rx
                .recv_timeout(StdDuration::from_millis(250))
                .expect("close breadcrumb event")
            else {
                panic!("expected event");
            };
            if event_name == AI_MESSAGE_COMPLETED_EVENT {
                saw_message_completed = payload.get("session_id").and_then(Value::as_str)
                    == Some(CHILD_RUNTIME_SESSION_ID);
            }
            if event_name == AI_SESSION_UPDATED_EVENT
                && payload.get("session_id").and_then(Value::as_str)
                    == Some(CHILD_RUNTIME_SESSION_ID)
                && payload.get("status").and_then(Value::as_str) == Some("idle")
                && payload.get("closed_at").and_then(Value::as_str).is_some()
            {
                saw_closed_update = true;
            }
        }

        assert!(saw_message_completed);
        assert!(saw_closed_update);
        assert!(!client.has_active_text_message(CHILD_RUNTIME_SESSION_ID, MessageRole::User));
        assert!(!client.has_active_text_message(CHILD_RUNTIME_SESSION_ID, MessageRole::Assistant));
    }

    #[test]
    fn unknown_subagent_close_does_not_invent_a_child_session() {
        let (event_tx, event_rx) = mpsc::channel();
        let session_state = Arc::new(Mutex::new(NativeAiInner::default()));
        insert_test_managed_session(&session_state, CODEX_RUNTIME_ID, PARENT_RUNTIME_SESSION_ID);
        let client = test_client_with_state(event_tx, Arc::clone(&session_state));
        let unknown_child_thread_id = "unknown-child-thread";
        let close_meta = Meta::from_iter([
            (
                CODEX_ACP_EVENT_TYPE_KEY.to_string(),
                json!(CODEX_ACP_SUBAGENT_BREADCRUMB_EVENT),
            ),
            (
                CODEX_ACP_CHILD_THREAD_ID_KEY.to_string(),
                json!(unknown_child_thread_id),
            ),
            (
                CODEX_ACP_CHILD_SESSION_ID_KEY.to_string(),
                json!("stale-child-session-alias"),
            ),
            (
                CODEX_ACP_SUBAGENT_EVENT_TYPE_KEY.to_string(),
                json!(CODEX_ACP_SUBAGENT_CLOSE_END_EVENT),
            ),
        ]);

        run_client_future(
            client.session_notification(SessionNotification::new(
                PARENT_RUNTIME_SESSION_ID,
                SessionUpdate::ToolCall(
                    ToolCall::new(ToolCallId::from("unknown-close"), "Closed unknown child")
                        .kind(ToolKind::Other)
                        .status(ToolCallStatus::Completed)
                        .meta(close_meta),
                ),
            )),
        )
        .unwrap();

        let RpcOutput::Event { event_name, .. } = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("close breadcrumb activity")
        else {
            panic!("expected event");
        };
        assert_eq!(event_name, AI_TOOL_ACTIVITY_EVENT);
        assert!(event_rx.try_recv().is_err());
        let state = session_state.lock().unwrap();
        assert_eq!(state.sessions.len(), 1);
        assert!(!state.sessions.contains_key(unknown_child_thread_id));
        assert!(!state.sessions.contains_key("stale-child-session-alias"));
    }

    #[test]
    fn subagent_terminal_statuses_exclude_nonterminal_lifecycle_states() {
        for value in [
            json!({"completed": null}),
            json!({"errored": "failed"}),
            json!("shutdown"),
            json!("cancelled"),
            json!("not_found"),
        ] {
            assert_eq!(
                codex_acp_agent_status_value_is_terminal(&value),
                Some(true),
                "value={value}"
            );
        }

        for value in [
            json!("pending_init"),
            json!("running"),
            json!("waiting"),
            json!("interrupted"),
        ] {
            assert_eq!(
                codex_acp_agent_status_value_is_terminal(&value),
                Some(false),
                "value={value}"
            );
        }
    }

    #[test]
    fn terminal_breadcrumb_cannot_close_child_owned_by_another_parent() {
        const OTHER_PARENT_SESSION_ID: &str = "other-parent-session";

        let (event_tx, event_rx) = mpsc::channel();
        let session_state = Arc::new(Mutex::new(NativeAiInner::default()));
        insert_test_managed_session(&session_state, CODEX_RUNTIME_ID, PARENT_RUNTIME_SESSION_ID);
        insert_test_managed_session(&session_state, CODEX_RUNTIME_ID, OTHER_PARENT_SESSION_ID);
        insert_test_managed_session(&session_state, CODEX_RUNTIME_ID, CHILD_RUNTIME_SESSION_ID);
        mark_test_session_as_child(
            &session_state,
            CHILD_RUNTIME_SESSION_ID,
            CHILD_RUNTIME_SESSION_ID,
        );
        {
            let mut state = session_state.lock().unwrap();
            let child = state
                .sessions
                .get_mut(CHILD_RUNTIME_SESSION_ID)
                .expect("child session should exist");
            child.session.parent_session_id = Some(PARENT_RUNTIME_SESSION_ID.to_string());
            child.session.status = AiSessionStatus::Streaming;
        }
        let client = test_client_with_state(event_tx, Arc::clone(&session_state));

        let close_meta = Meta::from_iter([
            (
                CODEX_ACP_EVENT_TYPE_KEY.to_string(),
                json!(CODEX_ACP_SUBAGENT_BREADCRUMB_EVENT),
            ),
            (
                CODEX_ACP_CHILD_SESSION_ID_KEY.to_string(),
                json!(CHILD_RUNTIME_SESSION_ID),
            ),
            (
                CODEX_ACP_SUBAGENT_EVENT_TYPE_KEY.to_string(),
                json!(CODEX_ACP_SUBAGENT_CLOSE_END_EVENT),
            ),
        ]);
        run_client_future(
            client.session_notification(SessionNotification::new(
                OTHER_PARENT_SESSION_ID,
                SessionUpdate::ToolCall(
                    ToolCall::new(ToolCallId::from("foreign-subagent-close"), "Closed child")
                        .kind(ToolKind::Other)
                        .status(ToolCallStatus::Completed)
                        .meta(close_meta),
                ),
            )),
        )
        .unwrap();

        let RpcOutput::Event { event_name, .. } = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("breadcrumb should still emit tool activity")
        else {
            panic!("expected event");
        };
        assert_eq!(event_name, AI_TOOL_ACTIVITY_EVENT);
        assert!(event_rx.try_recv().is_err());

        let state = session_state.lock().unwrap();
        let child = &state
            .sessions
            .get(CHILD_RUNTIME_SESSION_ID)
            .expect("child session should remain available")
            .session;
        assert_eq!(child.status, AiSessionStatus::Streaming);
        assert!(child.closed_at.is_none());
    }

    #[test]
    fn send_message_rejects_subagent_closed_by_parent() {
        let (event_tx, _event_rx) = mpsc::channel();
        let ai = NativeAi::new(event_tx);
        insert_test_managed_session(&ai.inner, CODEX_RUNTIME_ID, PARENT_RUNTIME_SESSION_ID);
        insert_test_managed_session(&ai.inner, CODEX_RUNTIME_ID, CHILD_RUNTIME_SESSION_ID);
        mark_test_session_as_child(
            &ai.inner,
            CHILD_RUNTIME_SESSION_ID,
            CHILD_RUNTIME_SESSION_ID,
        );
        {
            let mut state = ai.inner.lock().unwrap();
            let child = state
                .sessions
                .get_mut(CHILD_RUNTIME_SESSION_ID)
                .expect("child session should exist");
            child.session.closed_at = Some("123".to_string());
        }

        let error = ai
            .send_message(
                &json!({
                    "session_id": CHILD_RUNTIME_SESSION_ID,
                    "content": "continue",
                    "attachments": [],
                }),
                &Mutex::new(crate::ai_history::AiHistoryStorageService::default()),
            )
            .expect_err("closed child should reject direct prompts");

        assert!(error.contains("closed by its parent thread"));
    }

    #[test]
    fn subagent_interaction_and_resume_running_breadcrumbs_do_not_mark_child_idle() {
        let (event_tx, event_rx) = mpsc::channel();
        let session_state = Arc::new(Mutex::new(NativeAiInner::default()));
        insert_test_managed_session(&session_state, CODEX_RUNTIME_ID, PARENT_RUNTIME_SESSION_ID);
        insert_test_managed_session(&session_state, CODEX_RUNTIME_ID, CHILD_RUNTIME_SESSION_ID);
        mark_test_session_as_child(
            &session_state,
            CHILD_RUNTIME_SESSION_ID,
            CHILD_RUNTIME_SESSION_ID,
        );
        {
            let mut state = session_state.lock().unwrap();
            state
                .sessions
                .get_mut(CHILD_RUNTIME_SESSION_ID)
                .expect("child session should exist")
                .session
                .status = AiSessionStatus::Streaming;
        }
        let client = test_client_with_state(event_tx, Arc::clone(&session_state));
        client.begin_message(CHILD_RUNTIME_SESSION_ID);
        while event_rx.try_recv().is_ok() {}

        for (event_type, call_id) in [
            (CODEX_ACP_SUBAGENT_INTERACTION_END_EVENT, "interaction-end"),
            (CODEX_ACP_SUBAGENT_RESUME_END_EVENT, "resume-end"),
        ] {
            let meta = Meta::from_iter([
                (
                    CODEX_ACP_EVENT_TYPE_KEY.to_string(),
                    json!(CODEX_ACP_SUBAGENT_BREADCRUMB_EVENT),
                ),
                (
                    CODEX_ACP_CHILD_SESSION_ID_KEY.to_string(),
                    json!(CHILD_RUNTIME_SESSION_ID),
                ),
                (
                    CODEX_ACP_SUBAGENT_EVENT_TYPE_KEY.to_string(),
                    json!(event_type),
                ),
                (CODEX_ACP_AGENT_STATUS_KEY.to_string(), json!("running")),
            ]);
            run_client_future(
                client.session_notification(SessionNotification::new(
                    PARENT_RUNTIME_SESSION_ID,
                    SessionUpdate::ToolCall(
                        ToolCall::new(ToolCallId::from(call_id), "Subagent still running")
                            .kind(ToolKind::Other)
                            .status(ToolCallStatus::Completed)
                            .meta(meta),
                    ),
                )),
            )
            .unwrap();

            let RpcOutput::Event { event_name, .. } = event_rx
                .recv_timeout(StdDuration::from_millis(250))
                .expect("breadcrumb should still emit tool activity")
            else {
                panic!("expected event");
            };
            assert_eq!(event_name, AI_TOOL_ACTIVITY_EVENT);
        }

        assert!(client.has_active_text_message(CHILD_RUNTIME_SESSION_ID, MessageRole::Assistant));
        let state = session_state.lock().unwrap();
        assert_eq!(
            state
                .sessions
                .get(CHILD_RUNTIME_SESSION_ID)
                .expect("child session should exist")
                .session
                .status,
            AiSessionStatus::Streaming
        );
    }

    #[test]
    fn subagent_waiting_end_without_child_statuses_does_not_idle_all_children() {
        let (event_tx, event_rx) = mpsc::channel();
        let session_state = Arc::new(Mutex::new(NativeAiInner::default()));
        insert_test_managed_session(&session_state, CODEX_RUNTIME_ID, PARENT_RUNTIME_SESSION_ID);
        insert_test_managed_session(&session_state, CODEX_RUNTIME_ID, "child-app-session-1");
        insert_test_managed_session(&session_state, CODEX_RUNTIME_ID, "child-app-session-2");
        {
            let mut state = session_state.lock().unwrap();
            for (app_session_id, runtime_session_id) in [
                ("child-app-session-1", "child-runtime-session-1"),
                ("child-app-session-2", "child-runtime-session-2"),
            ] {
                let child = state
                    .sessions
                    .get_mut(app_session_id)
                    .expect("child session should exist");
                child.session.parent_session_id = Some(PARENT_RUNTIME_SESSION_ID.to_string());
                child.session.runtime_session_id = Some(runtime_session_id.to_string());
                child.session.status = AiSessionStatus::Streaming;
            }
        }
        let client = test_client_with_state(event_tx, Arc::clone(&session_state));

        let waiting_end_meta = Meta::from_iter([
            (
                CODEX_ACP_EVENT_TYPE_KEY.to_string(),
                json!(CODEX_ACP_SUBAGENT_BREADCRUMB_EVENT),
            ),
            (
                CODEX_ACP_SUBAGENT_EVENT_TYPE_KEY.to_string(),
                json!(CODEX_ACP_SUBAGENT_WAITING_END_EVENT),
            ),
        ]);
        run_client_future(
            client.session_notification(SessionNotification::new(
                PARENT_RUNTIME_SESSION_ID,
                SessionUpdate::ToolCall(
                    ToolCall::new(ToolCallId::from("subagent-waiting-1"), "Subagents finished")
                        .kind(ToolKind::Other)
                        .status(ToolCallStatus::Completed)
                        .meta(waiting_end_meta),
                ),
            )),
        )
        .unwrap();

        let RpcOutput::Event { event_name, .. } = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("waiting-end breadcrumb should still emit tool activity")
        else {
            panic!("expected event");
        };
        assert_eq!(event_name, AI_TOOL_ACTIVITY_EVENT);
        assert!(event_rx.try_recv().is_err());

        let state = session_state.lock().unwrap();
        assert_eq!(
            state
                .sessions
                .get("child-app-session-1")
                .expect("first child session")
                .session
                .status,
            AiSessionStatus::Streaming
        );
        assert_eq!(
            state
                .sessions
                .get("child-app-session-2")
                .expect("second child session")
                .session
                .status,
            AiSessionStatus::Streaming
        );
    }

    #[test]
    fn subagent_waiting_end_with_structured_statuses_idles_only_terminal_children() {
        let (event_tx, event_rx) = mpsc::channel();
        let session_state = Arc::new(Mutex::new(NativeAiInner::default()));
        insert_test_managed_session(&session_state, CODEX_RUNTIME_ID, PARENT_RUNTIME_SESSION_ID);
        insert_test_managed_session(&session_state, CODEX_RUNTIME_ID, "child-app-session-1");
        insert_test_managed_session(&session_state, CODEX_RUNTIME_ID, "child-app-session-2");
        {
            let mut state = session_state.lock().unwrap();
            for (app_session_id, runtime_session_id) in [
                ("child-app-session-1", "child-runtime-session-1"),
                ("child-app-session-2", "child-runtime-session-2"),
            ] {
                let child = state
                    .sessions
                    .get_mut(app_session_id)
                    .expect("child session should exist");
                child.session.parent_session_id = Some(PARENT_RUNTIME_SESSION_ID.to_string());
                child.session.runtime_session_id = Some(runtime_session_id.to_string());
                child.session.status = AiSessionStatus::Streaming;
            }
        }
        let client = test_client_with_state(event_tx, Arc::clone(&session_state));

        let waiting_end_meta = Meta::from_iter([
            (
                CODEX_ACP_EVENT_TYPE_KEY.to_string(),
                json!(CODEX_ACP_SUBAGENT_BREADCRUMB_EVENT),
            ),
            (
                CODEX_ACP_SUBAGENT_EVENT_TYPE_KEY.to_string(),
                json!(CODEX_ACP_SUBAGENT_WAITING_END_EVENT),
            ),
            (
                CODEX_ACP_AGENT_STATUSES_KEY.to_string(),
                json!([
                    {
                        "codexAcpChildSessionId": "child-runtime-session-1",
                        "codexAcpAgentStatus": "shutdown",
                    },
                    {
                        "codexAcpChildSessionId": "child-runtime-session-2",
                        "codexAcpAgentStatus": "running",
                    },
                ]),
            ),
        ]);
        run_client_future(
            client.session_notification(SessionNotification::new(
                PARENT_RUNTIME_SESSION_ID,
                SessionUpdate::ToolCall(
                    ToolCall::new(ToolCallId::from("subagent-waiting-1"), "Subagents finished")
                        .kind(ToolKind::Other)
                        .status(ToolCallStatus::Completed)
                        .meta(waiting_end_meta),
                ),
            )),
        )
        .unwrap();

        let mut saw_first_child_idle = false;
        for _ in 0..2 {
            let RpcOutput::Event {
                event_name,
                payload,
            } = event_rx
                .recv_timeout(StdDuration::from_millis(250))
                .expect("waiting-end breadcrumb event")
            else {
                panic!("expected event");
            };
            if event_name == AI_SESSION_UPDATED_EVENT
                && payload.get("session_id").and_then(Value::as_str) == Some("child-app-session-1")
                && payload.get("status").and_then(Value::as_str) == Some("idle")
            {
                saw_first_child_idle = true;
            }
        }

        assert!(saw_first_child_idle);
        let state = session_state.lock().unwrap();
        assert_eq!(
            state
                .sessions
                .get("child-app-session-1")
                .expect("first child session")
                .session
                .status,
            AiSessionStatus::Idle
        );
        assert_eq!(
            state
                .sessions
                .get("child-app-session-2")
                .expect("second child session")
                .session
                .status,
            AiSessionStatus::Streaming
        );
    }

    #[test]
    fn setup_status_accepts_custom_acp_binary_and_auth_env() {
        let (event_tx, _event_rx) = mpsc::channel();
        let ai = NativeAi::new(event_tx);
        let temp = tempfile::tempdir().unwrap();
        let runtime = temp.path().join("fake-acp");
        fs::write(&runtime, "#!/bin/sh\n").unwrap();

        let status = ai
            .update_setup(&json!({
                "runtimeId": CODEX_RUNTIME_ID,
                "input": {
                    "custom_binary_path": runtime,
                    "openai_api_key": { "action": "set", "value": "test-key" }
                }
            }))
            .expect("setup should update");

        assert_eq!(
            status.get("binary_ready").and_then(Value::as_bool),
            Some(true)
        );
        assert_eq!(
            status.get("auth_ready").and_then(Value::as_bool),
            Some(true)
        );
        assert_eq!(
            status.get("onboarding_required").and_then(Value::as_bool),
            Some(false)
        );
    }

    #[test]
    fn setup_status_does_not_treat_binary_as_authentication() {
        let (event_tx, _event_rx) = mpsc::channel();
        let ai = NativeAi::new(event_tx);
        let temp = tempfile::tempdir().unwrap();
        let runtime = temp.path().join("fake-kilo");
        fs::write(&runtime, "#!/bin/sh\n").unwrap();
        ai.inner.lock().unwrap().setup.insert(
            KILO_RUNTIME_ID.to_string(),
            RuntimeSetupState {
                suppress_persisted_auth: true,
                ..RuntimeSetupState::default()
            },
        );

        let status = ai
            .update_setup(&json!({
                "runtimeId": KILO_RUNTIME_ID,
                "input": {
                    "custom_binary_path": runtime
                }
            }))
            .expect("setup should update");

        assert_eq!(
            status.get("binary_ready").and_then(Value::as_bool),
            Some(true)
        );
        assert_eq!(
            status.get("auth_ready").and_then(Value::as_bool),
            Some(false)
        );
        assert_eq!(
            status.get("onboarding_required").and_then(Value::as_bool),
            Some(true)
        );
        assert_eq!(status.get("auth_method").and_then(Value::as_str), None);
    }

    #[test]
    fn verified_terminal_auth_marks_runtime_ready() {
        let session_state = Arc::new(Mutex::new(NativeAiInner::default()));

        mark_runtime_auth_verified(&session_state, None, KILO_RUNTIME_ID, "kilo-login");

        let state = session_state.lock().unwrap();
        let setup = state.setup.get(KILO_RUNTIME_ID).expect("runtime setup");
        assert!(setup.auth_ready);
        assert_eq!(setup.auth_method.as_deref(), Some("kilo-login"));
        assert_eq!(setup.message, None);
    }

    #[test]
    fn pending_terminal_auth_records_method_without_auth_ready() {
        let session_state = Arc::new(Mutex::new(NativeAiInner::default()));

        mark_runtime_auth_pending(&session_state, KILO_RUNTIME_ID, "kilo-login");

        let state = session_state.lock().unwrap();
        let setup = state.setup.get(KILO_RUNTIME_ID).expect("runtime setup");
        assert!(!setup.auth_ready);
        assert_eq!(setup.auth_method.as_deref(), Some("kilo-login"));
        assert_eq!(setup.message, None);
    }

    #[test]
    fn logout_clears_local_runtime_auth_state() {
        let (event_tx, _event_rx) = mpsc::channel();
        let ai = NativeAi::new(event_tx);
        let temp = tempfile::tempdir().unwrap();
        let runtime = temp.path().join("fake-kilo");
        fs::write(&runtime, "#!/bin/sh\n").unwrap();

        ai.update_setup(&json!({
            "runtimeId": KILO_RUNTIME_ID,
            "input": {
                "custom_binary_path": runtime,
                "kilo_api_key": { "action": "set", "value": "test-key" }
            }
        }))
        .expect("setup should update");

        let status = ai
            .logout(&json!({
                "runtimeId": KILO_RUNTIME_ID,
                "vaultPath": temp.path()
            }))
            .expect("logout should clear local setup");

        assert_eq!(
            status.get("auth_ready").and_then(Value::as_bool),
            Some(false)
        );
        assert_eq!(
            status.get("onboarding_required").and_then(Value::as_bool),
            Some(true)
        );
        assert_eq!(status.get("auth_method").and_then(Value::as_str), None);
    }

    #[test]
    fn logout_marks_grok_external_auth_invalidated() {
        let _guard = ENV_TEST_LOCK.lock().unwrap();
        let previous = std::env::var_os("XAI_API_KEY");
        std::env::remove_var("XAI_API_KEY");

        let (event_tx, _event_rx) = mpsc::channel();
        let ai = NativeAi::new(event_tx);
        let temp = tempfile::tempdir().unwrap();

        ai.update_setup(&json!({
            "runtimeId": GROK_RUNTIME_ID,
            "input": {
                "custom_binary_path": temp.path().join("missing-grok"),
            }
        }))
        .expect("setup should update");

        let status = ai
            .logout(&json!({
                "runtimeId": GROK_RUNTIME_ID,
                "vaultPath": temp.path()
            }))
            .expect("logout should clear local setup");

        assert_eq!(
            status.get("auth_ready").and_then(Value::as_bool),
            Some(false)
        );
        assert_eq!(status.get("auth_method").and_then(Value::as_str), None);
        match previous {
            Some(value) => std::env::set_var("XAI_API_KEY", value),
            None => std::env::remove_var("XAI_API_KEY"),
        }

        let state = ai.inner.lock().unwrap();
        let setup = state
            .setup
            .get(GROK_RUNTIME_ID)
            .expect("Grok setup should remain in memory");
        assert!(setup.auth_invalidated_at_ms.is_some());
    }

    #[test]
    fn logout_does_not_require_acp_for_codex_api_keys() {
        let (event_tx, _event_rx) = mpsc::channel();
        let ai = NativeAi::new(event_tx);
        let temp = tempfile::tempdir().unwrap();

        ai.update_setup(&json!({
            "runtimeId": CODEX_RUNTIME_ID,
            "input": {
                "custom_binary_path": temp.path().join("missing-codex-acp"),
                "openai_api_key": { "action": "set", "value": "test-key" }
            }
        }))
        .expect("setup should update");

        let status = ai
            .logout(&json!({
                "runtimeId": CODEX_RUNTIME_ID,
                "vaultPath": temp.path()
            }))
            .expect("API key logout should only clear local setup");

        assert_eq!(
            status.get("auth_ready").and_then(Value::as_bool),
            Some(false)
        );
        assert_eq!(status.get("auth_method").and_then(Value::as_str), None);
    }

    #[test]
    fn logout_decision_uses_acp_only_for_external_account_auth() {
        let mut setup = RuntimeSetupState {
            auth_method: Some("chatgpt".to_string()),
            ..RuntimeSetupState::default()
        };
        assert!(should_run_acp_logout(CODEX_RUNTIME_ID, &setup));

        setup.auth_method = Some("openai-api-key".to_string());
        assert!(!should_run_acp_logout(CODEX_RUNTIME_ID, &setup));

        setup.auth_method = Some("claude-ai-login".to_string());
        assert!(should_run_acp_logout(CLAUDE_RUNTIME_ID, &setup));

        setup.auth_method = Some("claude-login".to_string());
        assert!(should_run_acp_logout(CLAUDE_RUNTIME_ID, &setup));

        setup.auth_method = Some("anthropic-api-key".to_string());
        assert!(!should_run_acp_logout(CLAUDE_RUNTIME_ID, &setup));

        setup.auth_method = Some("gateway".to_string());
        assert!(!should_run_acp_logout(CLAUDE_RUNTIME_ID, &setup));
    }

    #[test]
    fn logout_decision_keeps_locally_stored_console_tokens_local() {
        let mut setup = RuntimeSetupState {
            auth_method: Some("console-login".to_string()),
            ..RuntimeSetupState::default()
        };
        assert!(should_run_acp_logout(CLAUDE_RUNTIME_ID, &setup));

        setup
            .env
            .insert("ANTHROPIC_AUTH_TOKEN".to_string(), "test-token".to_string());
        assert!(!should_run_acp_logout(CLAUDE_RUNTIME_ID, &setup));
    }

    #[test]
    fn setup_rejects_remote_http_claude_gateway_urls() {
        let (event_tx, _event_rx) = mpsc::channel();
        let ai = NativeAi::new(event_tx);

        let error = ai
            .update_setup(&json!({
                "runtimeId": CLAUDE_RUNTIME_ID,
                "input": {
                    "anthropic_base_url": "http://gateway.example",
                    "anthropic_auth_token": { "action": "set", "value": "test-token" }
                }
            }))
            .expect_err("remote HTTP gateway URLs should be rejected by the backend");

        assert_eq!(error, "HTTP gateways are only allowed for localhost.");
    }

    #[test]
    fn setup_accepts_local_http_claude_gateway_urls() {
        let (event_tx, _event_rx) = mpsc::channel();
        let ai = NativeAi::new(event_tx);
        let runtime = std::env::current_exe().expect("test executable should resolve");

        let status = ai
            .update_setup(&json!({
                "runtimeId": CLAUDE_RUNTIME_ID,
                "input": {
                    "custom_binary_path": runtime,
                    "anthropic_base_url": "http://localhost:3000",
                    "anthropic_auth_token": { "action": "set", "value": "test-token" }
                }
            }))
            .expect("localhost HTTP gateways are allowed for development");

        assert_eq!(
            status.get("auth_method").and_then(Value::as_str),
            Some("gateway")
        );
        assert_eq!(
            status.get("auth_ready").and_then(Value::as_bool),
            Some(true)
        );
    }

    #[test]
    fn setup_uses_gateway_auth_method_when_gateway_has_token() {
        let (event_tx, _event_rx) = mpsc::channel();
        let ai = NativeAi::new(event_tx);

        let status = ai
            .update_setup(&json!({
                "runtimeId": CLAUDE_RUNTIME_ID,
                "input": {
                    "anthropic_base_url": "https://gateway.example",
                    "anthropic_auth_token": { "action": "set", "value": "test-token" }
                }
            }))
            .expect("gateway setup should update");

        assert_eq!(
            status.get("auth_method").and_then(Value::as_str),
            Some("gateway")
        );
        assert_eq!(
            status.get("has_gateway_config").and_then(Value::as_bool),
            Some(true)
        );
    }

    #[test]
    fn setup_uses_bedrock_gateway_auth_method_for_bedrock_gateway_url() {
        let (event_tx, _event_rx) = mpsc::channel();
        let ai = NativeAi::new(event_tx);

        let status = ai
            .update_setup(&json!({
                "runtimeId": CLAUDE_RUNTIME_ID,
                "input": {
                    "anthropic_bedrock_base_url": "https://bedrock-gateway.example",
                    "anthropic_custom_headers": {
                        "action": "set",
                        "value": "x-api-key: test-token"
                    }
                }
            }))
            .expect("Bedrock gateway setup should update");

        assert_eq!(
            status.get("auth_method").and_then(Value::as_str),
            Some("gateway-bedrock")
        );
        assert_eq!(
            status.get("has_gateway_config").and_then(Value::as_bool),
            Some(true)
        );

        let state = ai.inner.lock().unwrap();
        let setup = state
            .setup
            .get(CLAUDE_RUNTIME_ID)
            .expect("Claude setup should be stored");
        assert_eq!(
            setup
                .env
                .get("ANTHROPIC_BEDROCK_BASE_URL")
                .map(String::as_str),
            Some("https://bedrock-gateway.example")
        );
        assert_eq!(
            setup.env.get("CLAUDE_CODE_USE_BEDROCK").map(String::as_str),
            Some("1")
        );
        assert!(!setup.env.contains_key("ANTHROPIC_BASE_URL"));
    }

    #[test]
    fn setup_accepts_anthropic_api_key_auth() {
        let (event_tx, _event_rx) = mpsc::channel();
        let ai = NativeAi::new(event_tx);
        let runtime = std::env::current_exe().expect("test executable should resolve");

        let status = ai
            .update_setup(&json!({
                "runtimeId": CLAUDE_RUNTIME_ID,
                "input": {
                    "custom_binary_path": runtime,
                    "anthropic_api_key": { "action": "set", "value": "test-key" }
                }
            }))
            .expect("Anthropic API key setup should update");

        assert_eq!(
            status.get("auth_method").and_then(Value::as_str),
            Some("anthropic-api-key")
        );
        assert_eq!(
            status.get("auth_ready").and_then(Value::as_bool),
            Some(true)
        );
    }

    #[test]
    fn claude_provider_routing_keeps_default_auth_independent() {
        let _guard = ENV_TEST_LOCK.lock().unwrap();
        let _anthropic_base_url = TestEnvVar::unset("ANTHROPIC_BASE_URL");
        let _bedrock_base_url = TestEnvVar::unset("ANTHROPIC_BEDROCK_BASE_URL");
        let _vertex_base_url = TestEnvVar::unset("ANTHROPIC_VERTEX_BASE_URL");
        let _vertex_project_id = TestEnvVar::unset("ANTHROPIC_VERTEX_PROJECT_ID");
        let _vertex_region = TestEnvVar::unset("CLOUD_ML_REGION");
        let setup = RuntimeSetupState {
            auth_method: Some("anthropic-api-key".to_string()),
            auth_ready: true,
            env: HashMap::from([("ANTHROPIC_API_KEY".to_string(), "test-secret".to_string())]),
            ..RuntimeSetupState::default()
        };

        assert_eq!(
            effective_claude_provider_routing(&setup),
            ClaudeProviderRouting::Default
        );
        assert_eq!(setup.auth_method.as_deref(), Some("anthropic-api-key"));
        assert!(setup.auth_ready);
    }

    #[test]
    fn claude_provider_routing_projects_legacy_gateways() {
        let _guard = ENV_TEST_LOCK.lock().unwrap();
        let _anthropic_base_url = TestEnvVar::unset("ANTHROPIC_BASE_URL");
        let _bedrock_base_url = TestEnvVar::unset("ANTHROPIC_BEDROCK_BASE_URL");
        let _vertex_base_url = TestEnvVar::unset("ANTHROPIC_VERTEX_BASE_URL");
        let _vertex_project_id = TestEnvVar::unset("ANTHROPIC_VERTEX_PROJECT_ID");
        let _vertex_region = TestEnvVar::unset("CLOUD_ML_REGION");
        let mut setup = RuntimeSetupState {
            env: HashMap::from([(
                "ANTHROPIC_BASE_URL".to_string(),
                "https://gateway.example".to_string(),
            )]),
            ..RuntimeSetupState::default()
        };

        assert_eq!(
            effective_claude_provider_routing(&setup),
            ClaudeProviderRouting::Anthropic {
                base_url: "https://gateway.example".to_string(),
            }
        );

        setup.env.insert(
            "ANTHROPIC_BEDROCK_BASE_URL".to_string(),
            "https://bedrock.example".to_string(),
        );
        assert_eq!(
            effective_claude_provider_routing(&setup),
            ClaudeProviderRouting::Bedrock {
                base_url: "https://bedrock.example".to_string(),
            }
        );
    }

    #[test]
    fn claude_provider_routing_uses_explicit_then_inherited_precedence() {
        let _guard = ENV_TEST_LOCK.lock().unwrap();
        let _anthropic_base_url =
            TestEnvVar::set("ANTHROPIC_BASE_URL", "https://inherited.example");
        let _bedrock_base_url = TestEnvVar::set(
            "ANTHROPIC_BEDROCK_BASE_URL",
            "https://inherited-bedrock.example",
        );
        let _vertex_base_url = TestEnvVar::set(
            "ANTHROPIC_VERTEX_BASE_URL",
            "https://inherited-vertex.example",
        );
        let _vertex_project_id =
            TestEnvVar::set("ANTHROPIC_VERTEX_PROJECT_ID", "inherited-project");
        let _vertex_region = TestEnvVar::set("CLOUD_ML_REGION", "us-central1");
        let setup = RuntimeSetupState {
            claude_provider_routing: Some(ClaudeProviderRouting::Vertex {
                base_url: "https://vertex.example".to_string(),
                project_id: "project-1".to_string(),
                region: "us-east5".to_string(),
            }),
            env: HashMap::from([(
                "ANTHROPIC_BASE_URL".to_string(),
                "https://stored.example".to_string(),
            )]),
            ..RuntimeSetupState::default()
        };

        assert_eq!(
            effective_claude_provider_routing(&setup),
            ClaudeProviderRouting::Vertex {
                base_url: "https://vertex.example".to_string(),
                project_id: "project-1".to_string(),
                region: "us-east5".to_string(),
            }
        );

        let inherited_setup = RuntimeSetupState::default();
        assert_eq!(
            effective_claude_provider_routing(&inherited_setup),
            ClaudeProviderRouting::Vertex {
                base_url: "https://inherited-vertex.example".to_string(),
                project_id: "inherited-project".to_string(),
                region: "us-central1".to_string(),
            }
        );

        std::env::remove_var("ANTHROPIC_VERTEX_PROJECT_ID");
        assert_eq!(
            effective_claude_provider_routing(&inherited_setup),
            ClaudeProviderRouting::Bedrock {
                base_url: "https://inherited-bedrock.example".to_string(),
            }
        );

        std::env::set_var("ANTHROPIC_BEDROCK_BASE_URL", "http://unsafe.example");
        assert_eq!(
            effective_claude_provider_routing(&inherited_setup),
            ClaudeProviderRouting::Anthropic {
                base_url: "https://inherited.example".to_string(),
            }
        );
    }

    #[test]
    fn claude_provider_routing_validates_and_normalizes_explicit_setup() {
        let (event_tx, _event_rx) = mpsc::channel();
        let ai = NativeAi::new(event_tx);
        let runtime = std::env::current_exe().expect("test executable should resolve");

        ai.update_setup(&json!({
            "runtimeId": CLAUDE_RUNTIME_ID,
            "input": {
                "custom_binary_path": runtime,
                "anthropic_api_key": {
                    "action": "set",
                    "value": "existing-anthropic-secret"
                }
            }
        }))
        .expect("existing Claude authentication should update");

        let status = ai
            .update_setup(&json!({
                "runtimeId": CLAUDE_RUNTIME_ID,
                "input": {
                    "anthropic_custom_headers": {
                        "action": "set",
                        "value": "x-api-key: provider-secret"
                    },
                    "claude_provider_routing": {
                        "type": "vertex",
                        "base_url": " https://vertex.example ",
                        "project_id": " project-1 ",
                        "region": " us-east5 "
                    }
                }
            }))
            .expect("valid explicit routing should update");

        assert_eq!(
            status.get("claude_provider_routing"),
            Some(&json!({
                "type": "vertex",
                "base_url": "https://vertex.example",
                "project_id": "project-1",
                "region": "us-east5"
            }))
        );
        assert_eq!(
            status.get("auth_ready").and_then(Value::as_bool),
            Some(true)
        );
        assert_eq!(
            status.get("onboarding_required").and_then(Value::as_bool),
            Some(false)
        );

        let setup = ai
            .inner
            .lock()
            .unwrap()
            .setup
            .get(CLAUDE_RUNTIME_ID)
            .cloned()
            .expect("Claude setup should exist");
        assert_eq!(
            setup.claude_provider_routing,
            Some(ClaudeProviderRouting::Vertex {
                base_url: "https://vertex.example".to_string(),
                project_id: "project-1".to_string(),
                region: "us-east5".to_string(),
            })
        );
        assert_eq!(setup.auth_method.as_deref(), Some("anthropic-api-key"));
        assert!(setup.auth_ready);
        assert_eq!(
            setup
                .env
                .get("ANTHROPIC_CUSTOM_HEADERS")
                .map(String::as_str),
            Some("x-api-key: provider-secret")
        );

        ai.update_setup(&json!({
            "runtimeId": CLAUDE_RUNTIME_ID,
            "input": {
                "claude_provider_routing": { "type": "default" },
                "anthropic_custom_headers": { "action": "unchanged" },
                "anthropic_api_key": { "action": "unchanged" }
            }
        }))
        .expect("clearing provider routing should update");
        let cleared = ai
            .inner
            .lock()
            .unwrap()
            .setup
            .get(CLAUDE_RUNTIME_ID)
            .cloned()
            .expect("Claude setup should remain available");
        assert_eq!(
            cleared.claude_provider_routing,
            Some(ClaudeProviderRouting::Default)
        );
        assert_eq!(cleared.auth_method.as_deref(), Some("anthropic-api-key"));
        assert!(cleared.auth_ready);
        assert_eq!(
            cleared.env.get("ANTHROPIC_API_KEY").map(String::as_str),
            Some("existing-anthropic-secret")
        );
        assert_eq!(
            cleared
                .env
                .get("ANTHROPIC_CUSTOM_HEADERS")
                .map(String::as_str),
            Some("x-api-key: provider-secret")
        );

        let error = ai
            .update_setup(&json!({
                "runtimeId": CLAUDE_RUNTIME_ID,
                "input": {
                    "claude_provider_routing": {
                        "type": "vertex",
                        "base_url": "http://vertex.example",
                        "project_id": "project-1",
                        "region": ""
                    }
                }
            }))
            .expect_err("invalid explicit routing should fail");
        assert_eq!(error, "HTTP gateways are only allowed for localhost.");
    }

    #[test]
    fn provider_lifecycle_snapshots_only_typed_claude_settings() {
        let _guard = ENV_TEST_LOCK.lock().unwrap();
        let _headers = TestEnvVar::unset("ANTHROPIC_CUSTOM_HEADERS");
        let explicit = RuntimeSetupState {
            claude_provider_routing: Some(ClaudeProviderRouting::Vertex {
                base_url: "https://vertex.example".to_string(),
                project_id: "project-1".to_string(),
                region: "us-east5".to_string(),
            }),
            env: HashMap::from([(
                "ANTHROPIC_CUSTOM_HEADERS".to_string(),
                "authorization: Bearer provider-secret".to_string(),
            )]),
            ..RuntimeSetupState::default()
        };
        let snapshot = claude_provider_process_routing(CLAUDE_RUNTIME_ID, &explicit)
            .expect("typed provider routing should snapshot");
        let ClaudeProviderProcessRouting::Configure(snapshot) = snapshot else {
            panic!("typed provider routing should use ACP configuration");
        };
        assert_eq!(
            snapshot.routing,
            explicit.claude_provider_routing.clone().unwrap()
        );
        assert_eq!(
            snapshot.headers.get("authorization").map(String::as_str),
            Some("Bearer provider-secret")
        );

        let mut spec_setup = explicit.clone();
        spec_setup.custom_binary_path = Some(
            std::env::current_exe()
                .unwrap()
                .to_string_lossy()
                .to_string(),
        );
        spec_setup.env.insert(
            "ANTHROPIC_VERTEX_BASE_URL".to_string(),
            "https://stale-process-env.example".to_string(),
        );
        let spec = acp_process_spec(
            CLAUDE_RUNTIME_ID,
            &spec_setup,
            std::env::current_dir().unwrap(),
        )
        .expect("typed provider process spec should resolve");
        assert!(!spec.env.contains_key("ANTHROPIC_CUSTOM_HEADERS"));
        assert!(!spec.env.contains_key("ANTHROPIC_VERTEX_BASE_URL"));

        let legacy = RuntimeSetupState {
            env: HashMap::from([(
                "ANTHROPIC_BASE_URL".to_string(),
                "https://legacy.example".to_string(),
            )]),
            ..RuntimeSetupState::default()
        };
        assert!(matches!(
            claude_provider_process_routing(CLAUDE_RUNTIME_ID, &legacy).unwrap(),
            ClaudeProviderProcessRouting::Inherit
        ));

        let default = RuntimeSetupState {
            claude_provider_routing: Some(ClaudeProviderRouting::Default),
            ..RuntimeSetupState::default()
        };
        assert!(matches!(
            claude_provider_process_routing(CLAUDE_RUNTIME_ID, &default).unwrap(),
            ClaudeProviderProcessRouting::Default
        ));
    }

    #[test]
    fn provider_lifecycle_legacy_fallback_supports_anthropic_and_bedrock_only() {
        let headers = HashMap::from([(
            "authorization".to_string(),
            "Bearer provider-secret".to_string(),
        )]);
        let anthropic = claude_provider_legacy_fallback_env(&ClaudeProviderSnapshot {
            routing: ClaudeProviderRouting::Anthropic {
                base_url: "https://anthropic.example".to_string(),
            },
            headers: headers.clone(),
        })
        .unwrap();
        assert_eq!(
            anthropic.get("ANTHROPIC_BASE_URL").map(String::as_str),
            Some("https://anthropic.example")
        );
        assert_eq!(
            anthropic
                .get("ANTHROPIC_CUSTOM_HEADERS")
                .map(String::as_str),
            Some("authorization: Bearer provider-secret")
        );
        assert_eq!(
            anthropic.get("ANTHROPIC_AUTH_TOKEN").map(String::as_str),
            Some(" ")
        );

        let bedrock = claude_provider_legacy_fallback_env(&ClaudeProviderSnapshot {
            routing: ClaudeProviderRouting::Bedrock {
                base_url: "https://bedrock.example".to_string(),
            },
            headers: headers.clone(),
        })
        .unwrap();
        assert_eq!(
            bedrock
                .get("ANTHROPIC_BEDROCK_BASE_URL")
                .map(String::as_str),
            Some("https://bedrock.example")
        );
        assert_eq!(
            bedrock.get("CLAUDE_CODE_USE_BEDROCK").map(String::as_str),
            Some("1")
        );

        let error = claude_provider_legacy_fallback_env(&ClaudeProviderSnapshot {
            routing: ClaudeProviderRouting::Vertex {
                base_url: "https://vertex.example".to_string(),
                project_id: "private-project".to_string(),
                region: "us-east5".to_string(),
            },
            headers,
        })
        .expect_err("Vertex must require ACP provider support");
        let message = error.to_string();
        assert!(message.contains("does not support provider configuration"));
        assert!(!message.contains("private-project"));
        assert!(!message.contains("provider-secret"));
    }

    #[test]
    fn provider_lifecycle_scopes_fallback_env_to_new_and_resumed_sessions() {
        let fallback_env = HashMap::from([(
            "ANTHROPIC_BASE_URL".to_string(),
            "https://fallback.example".to_string(),
        )]);
        let meta = claude_provider_fallback_meta(Some(&fallback_env));
        let new_request = new_session_request(
            CLAUDE_RUNTIME_ID,
            PathBuf::from("/vault"),
            &[],
            meta.clone(),
        );
        let resume_request = resume_session_request(
            CLAUDE_RUNTIME_ID,
            "claude-session-1",
            PathBuf::from("/vault"),
            &[],
            meta,
        );

        for request in [
            serde_json::to_value(new_request).unwrap(),
            serde_json::to_value(resume_request).unwrap(),
        ] {
            assert_eq!(
                request
                    .pointer("/_meta/claudeCode/options/env/ANTHROPIC_BASE_URL")
                    .and_then(Value::as_str),
                Some("https://fallback.example")
            );
        }
    }

    #[test]
    fn start_auth_preserves_configured_api_key_auth() {
        let (event_tx, _event_rx) = mpsc::channel();
        let ai = NativeAi::new(event_tx);
        let temp = tempfile::tempdir().unwrap();
        let runtime = temp.path().join("fake-acp");
        fs::write(&runtime, "#!/bin/sh\n").unwrap();

        ai.update_setup(&json!({
            "runtimeId": CODEX_RUNTIME_ID,
            "input": {
                "custom_binary_path": runtime,
                "openai_api_key": { "action": "set", "value": "test-key" }
            }
        }))
        .expect("setup should update");

        let status = ai
            .start_auth(&json!({
                "input": {
                    "runtimeId": CODEX_RUNTIME_ID,
                    "methodId": "openai-api-key"
                },
                "vaultPath": temp.path()
            }))
            .expect("configured API key auth should not require interactive login");

        assert_eq!(
            status.get("auth_method").and_then(Value::as_str),
            Some("openai-api-key")
        );
        assert_eq!(
            status.get("auth_ready").and_then(Value::as_bool),
            Some(true)
        );
        assert_eq!(status.get("message").and_then(Value::as_str), None);
    }

    #[test]
    fn start_auth_chatgpt_requires_a_resolved_codex_runtime() {
        let (event_tx, _event_rx) = mpsc::channel();
        let ai = NativeAi::new(event_tx);
        let temp = tempfile::tempdir().unwrap();

        ai.update_setup(&json!({
            "runtimeId": CODEX_RUNTIME_ID,
            "input": {
                "custom_binary_path": temp.path().join("missing-codex-acp")
            }
        }))
        .expect("setup should update");

        let error = ai
            .start_auth(&json!({
                "input": {
                    "runtimeId": CODEX_RUNTIME_ID,
                    "methodId": "chatgpt"
                },
                "vaultPath": temp.path()
            }))
            .expect_err("ChatGPT auth should fail before pretending it connected");

        assert!(error.contains("No Codex runtime binary is configured."));
    }

    #[test]
    fn path_lookup_resolves_windows_cmd_shims_from_pathext() {
        let temp = tempfile::tempdir().unwrap();
        fs::write(temp.path().join("kilo"), "#!/usr/bin/env node\n").unwrap();
        let shim = temp.path().join("kilo.cmd");
        fs::write(&shim, "").unwrap();

        let resolved = find_program_in_path_entries(
            "kilo",
            vec![temp.path().to_path_buf()],
            &parse_windows_pathext(Some(".COM;.EXE;.BAT;.CMD")),
        );

        assert_eq!(resolved, Some(shim));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn explicit_program_path_prefers_windows_extension_shim() {
        let temp = tempfile::tempdir().unwrap();
        fs::write(temp.path().join("kilo"), "#!/usr/bin/env node\n").unwrap();
        let shim = temp.path().join("kilo.cmd");
        fs::write(&shim, "").unwrap();

        let resolved = resolve_command_candidate(
            &temp.path().join("kilo").display().to_string(),
            AiRuntimeBinarySource::Custom,
        );

        assert_eq!(resolved.program, Some(shim));
    }

    #[test]
    fn explicit_program_path_resolves_windows_extension_fallbacks() {
        let temp = tempfile::tempdir().unwrap();
        let shim = temp.path().join("kilo.cmd");
        fs::write(&shim, "").unwrap();

        let resolved =
            find_executable_candidate(temp.path().join("kilo"), &parse_windows_pathext(None));

        assert_eq!(resolved, Some(shim));
    }

    #[test]
    fn subagent_breadcrumb_tool_activity_opens_registered_child_session() {
        let (event_tx, event_rx) = mpsc::channel();
        let session_state = Arc::new(Mutex::new(NativeAiInner::default()));
        insert_test_managed_session(&session_state, CODEX_RUNTIME_ID, PARENT_RUNTIME_SESSION_ID);
        insert_test_managed_session(&session_state, CODEX_RUNTIME_ID, "child-app-session");
        {
            let mut state = session_state.lock().unwrap();
            state
                .sessions
                .get_mut("child-app-session")
                .expect("child session should exist")
                .session
                .runtime_session_id = Some(CHILD_RUNTIME_SESSION_ID.to_string());
        }
        let client = test_client_with_state(event_tx, session_state);
        let meta = Meta::from_iter([
            (
                CODEX_ACP_EVENT_TYPE_KEY.to_string(),
                json!(CODEX_ACP_SUBAGENT_BREADCRUMB_EVENT),
            ),
            (
                CODEX_ACP_CHILD_SESSION_ID_KEY.to_string(),
                json!(CHILD_RUNTIME_SESSION_ID),
            ),
            (CODEX_ACP_AGENT_NICKNAME_KEY.to_string(), json!("Worker")),
        ]);

        run_client_future(
            client.session_notification(SessionNotification::new(
                PARENT_RUNTIME_SESSION_ID,
                SessionUpdate::ToolCall(
                    ToolCall::new(ToolCallId::from("subagent-tool-1"), "Spawned Worker")
                        .kind(ToolKind::Other)
                        .status(ToolCallStatus::Completed)
                        .meta(meta),
                ),
            )),
        )
        .unwrap();

        let event = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("tool activity event");
        let RpcOutput::Event {
            event_name,
            payload,
        } = event
        else {
            panic!("expected event");
        };
        assert_eq!(event_name, AI_TOOL_ACTIVITY_EVENT);
        assert_eq!(
            payload.pointer("/action/kind").and_then(Value::as_str),
            Some("open_session")
        );
        assert_eq!(
            payload
                .pointer("/action/session_id")
                .and_then(Value::as_str),
            Some("child-app-session")
        );
        assert_eq!(
            payload.pointer("/action/label").and_then(Value::as_str),
            None
        );
    }

    #[test]
    fn subagent_breadcrumb_tool_update_opens_registered_child_session() {
        let (event_tx, event_rx) = mpsc::channel();
        let session_state = Arc::new(Mutex::new(NativeAiInner::default()));
        insert_test_managed_session(&session_state, CODEX_RUNTIME_ID, PARENT_RUNTIME_SESSION_ID);
        insert_test_managed_session(&session_state, CODEX_RUNTIME_ID, "child-app-session");
        {
            let mut state = session_state.lock().unwrap();
            state
                .sessions
                .get_mut("child-app-session")
                .expect("child session should exist")
                .session
                .runtime_session_id = Some(CHILD_RUNTIME_SESSION_ID.to_string());
        }
        let client = test_client_with_state(event_tx, session_state);
        let begin_meta = Meta::from_iter([
            (
                CODEX_ACP_EVENT_TYPE_KEY.to_string(),
                json!(CODEX_ACP_SUBAGENT_BREADCRUMB_EVENT),
            ),
            (
                CODEX_ACP_SUBAGENT_EVENT_TYPE_KEY.to_string(),
                json!("spawn_begin"),
            ),
        ]);

        run_client_future(
            client.session_notification(SessionNotification::new(
                PARENT_RUNTIME_SESSION_ID,
                SessionUpdate::ToolCall(
                    ToolCall::new(
                        ToolCallId::from("subagent-tool-update"),
                        "Spawning subagent",
                    )
                    .kind(ToolKind::Other)
                    .status(ToolCallStatus::InProgress)
                    .meta(begin_meta),
                ),
            )),
        )
        .unwrap();
        let _ = event_rx.recv_timeout(StdDuration::from_millis(250));

        let end_meta = Meta::from_iter([
            (
                CODEX_ACP_EVENT_TYPE_KEY.to_string(),
                json!(CODEX_ACP_SUBAGENT_BREADCRUMB_EVENT),
            ),
            (
                CODEX_ACP_CHILD_SESSION_ID_KEY.to_string(),
                json!(CHILD_RUNTIME_SESSION_ID),
            ),
            (
                CODEX_ACP_SUBAGENT_EVENT_TYPE_KEY.to_string(),
                json!("spawn_end"),
            ),
            (CODEX_ACP_AGENT_NICKNAME_KEY.to_string(), json!("Hypatia")),
        ]);
        run_client_future(
            client.session_notification(SessionNotification::new(
                PARENT_RUNTIME_SESSION_ID,
                SessionUpdate::ToolCallUpdate(
                    ToolCallUpdate::new(
                        "subagent-tool-update",
                        ToolCallUpdateFields::new()
                            .title("Spawned Hypatia")
                            .status(ToolCallStatus::Completed)
                            .content(vec![ToolCallContent::from("Status: pending")]),
                    )
                    .meta(end_meta),
                ),
            )),
        )
        .unwrap();

        let event = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("tool activity event");
        let RpcOutput::Event {
            event_name,
            payload,
        } = event
        else {
            panic!("expected event");
        };
        assert_eq!(event_name, AI_TOOL_ACTIVITY_EVENT);
        assert_eq!(
            payload.pointer("/action/kind").and_then(Value::as_str),
            Some("open_session")
        );
        assert_eq!(
            payload
                .pointer("/action/session_id")
                .and_then(Value::as_str),
            Some("child-app-session")
        );
    }

    #[test]
    fn subagent_breadcrumb_tool_activity_keeps_open_action_before_child_registration() {
        let (event_tx, event_rx) = mpsc::channel();
        let session_state = Arc::new(Mutex::new(NativeAiInner::default()));
        insert_test_managed_session(&session_state, CODEX_RUNTIME_ID, PARENT_RUNTIME_SESSION_ID);
        let client = test_client_with_state(event_tx, session_state);
        let meta = Meta::from_iter([
            (
                CODEX_ACP_EVENT_TYPE_KEY.to_string(),
                json!(CODEX_ACP_SUBAGENT_BREADCRUMB_EVENT),
            ),
            (
                CODEX_ACP_CHILD_SESSION_ID_KEY.to_string(),
                json!(CHILD_RUNTIME_SESSION_ID),
            ),
            (CODEX_ACP_AGENT_NICKNAME_KEY.to_string(), json!("Cicero")),
        ]);

        run_client_future(
            client.session_notification(SessionNotification::new(
                PARENT_RUNTIME_SESSION_ID,
                SessionUpdate::ToolCall(
                    ToolCall::new(ToolCallId::from("subagent-tool-early"), "Spawned Cicero")
                        .kind(ToolKind::Other)
                        .status(ToolCallStatus::Completed)
                        .meta(meta),
                ),
            )),
        )
        .unwrap();

        let event = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("tool activity event");
        let RpcOutput::Event {
            event_name,
            payload,
        } = event
        else {
            panic!("expected event");
        };
        assert_eq!(event_name, AI_TOOL_ACTIVITY_EVENT);
        assert_eq!(
            payload.pointer("/action/kind").and_then(Value::as_str),
            Some("open_session")
        );
        assert_eq!(
            payload
                .pointer("/action/session_id")
                .and_then(Value::as_str),
            Some(CHILD_RUNTIME_SESSION_ID)
        );
    }

    #[test]
    fn subagent_status_breadcrumb_includes_open_child_session_action() {
        let (event_tx, event_rx) = mpsc::channel();
        let session_state = Arc::new(Mutex::new(NativeAiInner::default()));
        insert_test_managed_session(&session_state, CODEX_RUNTIME_ID, PARENT_RUNTIME_SESSION_ID);
        insert_test_managed_session(&session_state, CODEX_RUNTIME_ID, "child-app-session");
        {
            let mut state = session_state.lock().unwrap();
            state
                .sessions
                .get_mut("child-app-session")
                .expect("child session should exist")
                .session
                .runtime_session_id = Some(CHILD_RUNTIME_SESSION_ID.to_string());
        }
        let client = test_client_with_state(event_tx, session_state);
        let meta = Meta::from_iter([
            (ACP_STATUS_EVENT_TYPE_KEY.to_string(), json!("status")),
            (ACP_STATUS_KIND_KEY.to_string(), json!("item_activity")),
            (ACP_STATUS_EMPHASIS_KEY.to_string(), json!("neutral")),
            (
                CODEX_ACP_EVENT_TYPE_KEY.to_string(),
                json!(CODEX_ACP_SUBAGENT_BREADCRUMB_EVENT),
            ),
            (
                CODEX_ACP_CHILD_SESSION_ID_KEY.to_string(),
                json!(CHILD_RUNTIME_SESSION_ID),
            ),
            (CODEX_ACP_AGENT_NICKNAME_KEY.to_string(), json!("Mendel")),
        ]);

        run_client_future(
            client.session_notification(SessionNotification::new(
                PARENT_RUNTIME_SESSION_ID,
                SessionUpdate::ToolCall(
                    ToolCall::new(ToolCallId::from("subagent-status-1"), "Spawned Mendel")
                        .kind(ToolKind::Other)
                        .status(ToolCallStatus::Pending)
                        .meta(meta),
                ),
            )),
        )
        .unwrap();

        let event = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("status event");
        let RpcOutput::Event {
            event_name,
            payload,
        } = event
        else {
            panic!("expected event");
        };
        assert_eq!(event_name, AI_STATUS_EVENT);
        assert_eq!(
            payload.pointer("/tool_action/kind").and_then(Value::as_str),
            Some("open_session")
        );
        assert_eq!(
            payload
                .pointer("/tool_action/session_id")
                .and_then(Value::as_str),
            Some("child-app-session")
        );
    }

    #[test]
    fn acp_session_synthesizes_reasoning_config_from_model_efforts() {
        let config_options = vec![SessionConfigOption::select(
            "model",
            "Model",
            "gpt-5.5/medium",
            vec![
                SessionConfigSelectOption::new("gpt-5.5/low", "GPT-5.5 (low)"),
                SessionConfigSelectOption::new("gpt-5.5/medium", "GPT-5.5 (medium)"),
                SessionConfigSelectOption::new("gpt-5.5/high", "GPT-5.5 (high)"),
                SessionConfigSelectOption::new("gpt-5.5/xhigh", "GPT-5.5 (xhigh)"),
                SessionConfigSelectOption::new("gpt-5.5/max", "GPT-5.5 (max)"),
                SessionConfigSelectOption::new("gpt-5.5/ultra", "GPT-5.5 (ultra)"),
            ],
        )
        .category(SessionConfigOptionCategory::Model)];

        let session = session_from_acp_response(
            CODEX_RUNTIME_ID,
            "session-1".to_string(),
            None,
            Some(config_options),
        );

        assert_eq!(session.model_id, "gpt-5.5");
        assert_eq!(session.models.len(), 1);
        assert_eq!(
            session.efforts_by_model.get("gpt-5.5"),
            Some(&vec![
                "low".to_string(),
                "medium".to_string(),
                "high".to_string(),
                "xhigh".to_string(),
                "max".to_string(),
                "ultra".to_string()
            ])
        );

        let reasoning = session
            .config_options
            .iter()
            .find(|option| option.id == "reasoning_effort")
            .expect("reasoning config should be synthesized");
        assert!(matches!(
            reasoning.category,
            AiConfigOptionCategory::Reasoning
        ));
        assert_eq!(reasoning.value, "medium");
        assert_eq!(
            reasoning
                .options
                .iter()
                .map(|option| option.value.as_str())
                .collect::<Vec<_>>(),
            vec!["low", "medium", "high", "xhigh", "max", "ultra"]
        );
    }

    #[test]
    fn extended_and_custom_reasoning_efforts_have_stable_labels() {
        assert_eq!(reasoning_effort_label("max"), "Maximum");
        assert_eq!(reasoning_effort_label("ultra"), "Ultra");
        assert_eq!(reasoning_effort_label("experimental"), "Experimental");
        assert_eq!(strip_effort_suffix("gpt-5.6-sol/max"), "gpt-5.6-sol");
        assert_eq!(strip_effort_suffix("gpt-5.6-sol/ultra"), "gpt-5.6-sol");
    }

    #[test]
    fn grok_session_uses_acp_model_config_without_static_model_list() {
        let config_options = vec![SessionConfigOption::select(
            "model",
            "Model",
            "grok-build",
            vec![
                SessionConfigSelectOption::new("grok-composer-2.5-fast", "Composer 2.5")
                    .description("Cursor's latest coding model"),
                SessionConfigSelectOption::new("grok-build", "Grok Build")
                    .description("Best for advanced coding tasks"),
            ],
        )
        .category(SessionConfigOptionCategory::Model)];

        let session = session_from_acp_response(
            GROK_RUNTIME_ID,
            "session-1".to_string(),
            None,
            Some(config_options),
        );

        assert_eq!(session.model_id, "grok-build");
        assert_eq!(
            session
                .models
                .iter()
                .map(|model| model.id.as_str())
                .collect::<Vec<_>>(),
            vec!["grok-composer-2.5-fast", "grok-build"]
        );
        let model_config = session
            .config_options
            .iter()
            .find(|option| matches!(option.category, AiConfigOptionCategory::Model))
            .expect("model config should be synthesized from ACP models");
        assert_eq!(model_config.value, "grok-build");
        assert!(session.modes.is_empty());
        assert!(
            session
                .config_options
                .iter()
                .all(|option| !matches!(option.category, AiConfigOptionCategory::Mode)),
            "Grok must not receive synthetic modes when ACP does not advertise them"
        );
        assert_eq!(
            acp_config_option_remote_command(
                &session.runtime_id,
                &session.config_options,
                &model_config.id
            ),
            AcpConfigOptionRemoteCommand::SetConfigOption
        );
    }

    #[test]
    fn grok_uses_shared_acp_v1_with_existing_capabilities() {
        assert_eq!(ProtocolVersion::V1, ProtocolVersion::V1);
        let capabilities =
            serde_json::to_value(neverwrite_acp_client_capabilities(GROK_RUNTIME_ID))
                .expect("client capabilities should serialize");
        assert!(capabilities.get("elicitation").is_none());
    }

    #[test]
    fn grok_session_without_model_config_does_not_synthesize_auto_model() {
        let session = session_from_acp_response(
            GROK_RUNTIME_ID,
            "session-1".to_string(),
            None,
            Some(Vec::new()),
        );

        assert!(session.models.is_empty());
        assert_eq!(session.model_id, "");
        assert!(
            session
                .config_options
                .iter()
                .all(|option| !matches!(option.category, AiConfigOptionCategory::Model)),
            "Grok must not receive a synthetic Auto model when ACP exposes no model option"
        );
    }

    #[test]
    fn grok_rejects_stale_model_selection_when_cli_manages_model() {
        let (event_tx, _event_rx) = mpsc::channel();
        let ai = NativeAi::new(event_tx);
        insert_test_managed_session(&ai.inner, GROK_RUNTIME_ID, "grok-session");
        ai.inner
            .lock()
            .unwrap()
            .sessions
            .get_mut("grok-session")
            .unwrap()
            .session =
            session_from_acp_response(GROK_RUNTIME_ID, "grok-session".to_string(), None, None);
        let error = ai
            .set_model(&json!({
                "sessionId": "grok-session",
                "modelId": "previously-saved-model"
            }))
            .expect_err("a saved preference must not override the CLI model");
        assert!(error.contains("managed by Grok CLI"));
        let state = ai.inner.lock().unwrap();
        assert!(state.sessions["grok-session"].session.model_id.is_empty());
    }

    #[test]
    fn config_options_infer_core_categories_from_ids() {
        let options = map_session_config_options(
            CODEX_RUNTIME_ID,
            vec![
                SessionConfigOption::select(
                    "model",
                    "Model",
                    "provider-model",
                    vec![SessionConfigSelectOption::new(
                        "provider-model",
                        "Provider Model",
                    )],
                ),
                SessionConfigOption::select(
                    "permission-mode",
                    "Mode",
                    "yolo",
                    vec![SessionConfigSelectOption::new("yolo", "YOLO")],
                ),
                SessionConfigOption::select(
                    "reasoningEffort",
                    "Reasoning",
                    "high",
                    vec![SessionConfigSelectOption::new("high", "High")],
                ),
                SessionConfigOption::select(
                    "service_tier",
                    "Fast Mode",
                    "off",
                    vec![
                        SessionConfigSelectOption::new("off", "Off"),
                        SessionConfigSelectOption::new("fast", "Fast"),
                    ],
                ),
            ],
        );

        assert!(matches!(options[0].category, AiConfigOptionCategory::Model));
        assert!(matches!(options[1].category, AiConfigOptionCategory::Mode));
        assert!(matches!(
            options[2].category,
            AiConfigOptionCategory::Reasoning
        ));
        assert!(matches!(
            options[3].category,
            AiConfigOptionCategory::ServiceTier
        ));
    }

    #[test]
    fn session_modes_derive_from_mode_config_option_when_mode_state_missing() {
        let session = session_from_acp_response(
            CODEX_RUNTIME_ID,
            "session-1".to_string(),
            None,
            Some(vec![SessionConfigOption::select(
                "mode",
                "Mode",
                "yolo",
                vec![
                    SessionConfigSelectOption::new("default", "Default"),
                    SessionConfigSelectOption::new("yolo", "YOLO"),
                ],
            )]),
        );

        assert_eq!(
            session
                .modes
                .iter()
                .map(|mode| mode.id.as_str())
                .collect::<Vec<_>>(),
            vec!["default", "yolo"]
        );
        assert_eq!(session.mode_id, "yolo");
    }

    #[test]
    fn internal_mode_update_text_chunks_are_suppressed() {
        assert!(should_suppress_internal_text_chunk(
            GROK_RUNTIME_ID,
            "  [MODE_UPDATE] default\n"
        ));
        assert!(!should_suppress_internal_text_chunk(
            GROK_RUNTIME_ID,
            "[MODE_UPDATE]"
        ));
        assert!(!should_suppress_internal_text_chunk(
            CODEX_RUNTIME_ID,
            "[MODE_UPDATE] yolo"
        ));
        assert!(!should_suppress_internal_text_chunk(
            GROK_RUNTIME_ID,
            "Please mention [MODE_UPDATE] yolo in the document"
        ));
    }

    #[test]
    fn acp_form_elicitation_emits_user_input_request() {
        let (event_tx, event_rx) = mpsc::channel();
        let client = test_client(event_tx);
        let waiters = Arc::clone(&client.user_input_waiters);
        let request = CreateElicitationRequest::new(
            ElicitationFormMode::new(
                ElicitationSessionScope::new("session-1"),
                ElicitationSchema::new()
                    .property(
                        "scope",
                        StringPropertySchema::new()
                            .title("Scope")
                            .description("Choose a scope")
                            .one_of(vec![
                                EnumOption::new("safe", "Safe").description("Keep changes narrow"),
                                EnumOption::new("wide", "Wide"),
                            ]),
                        true,
                    )
                    .property(
                        "confirmed",
                        BooleanPropertySchema::new()
                            .title("Confirm")
                            .description("Continue?"),
                        false,
                    ),
            ),
            "Input requested",
        );

        let handle = thread::spawn(move || run_client_future(client.create_elicitation(request)));
        let event = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("user input event");
        let RpcOutput::Event {
            event_name,
            payload,
        } = event
        else {
            panic!("expected event");
        };
        assert_eq!(event_name, AI_USER_INPUT_REQUEST_EVENT);
        assert_eq!(
            payload.pointer("/session_id").and_then(Value::as_str),
            Some("session-1")
        );
        assert_eq!(
            payload.pointer("/title").and_then(Value::as_str),
            Some("Input requested")
        );
        let request_id = payload
            .pointer("/request_id")
            .and_then(Value::as_str)
            .expect("request id")
            .to_string();
        assert_eq!(
            payload
                .pointer("/questions/1/options/0/label")
                .and_then(Value::as_str),
            Some("Safe")
        );
        assert_eq!(
            payload
                .pointer("/questions/1/options/0/value")
                .and_then(Value::as_str),
            Some("safe")
        );
        assert_eq!(
            payload
                .pointer("/questions/1/options/0/description")
                .and_then(Value::as_str),
            Some("Keep changes narrow")
        );
        assert_eq!(
            payload
                .pointer("/questions/0/options/0/label")
                .and_then(Value::as_str),
            Some("Yes")
        );
        assert_eq!(
            payload
                .pointer("/questions/0/options/0/value")
                .and_then(Value::as_str),
            Some("true")
        );
        cancel_user_input_waiters_matching(&waiters, |waiter| waiter.session_id == "session-1");
        let response = handle.join().unwrap().unwrap();
        assert!(matches!(response.action, ElicitationAction::Cancel));
        assert!(
            !waiters.lock().unwrap().contains_key(&request_id),
            "waiter should be removed after cancellation"
        );
    }

    #[test]
    fn elicitation_titled_options_split_claude_description_fallback() {
        let option = elicitation_described_option(
            "Grid layout",
            "Grid layout \u{2014} Cards in columns",
            None,
        );

        assert_eq!(option.label, "Grid layout");
        assert_eq!(option.value, "Grid layout");
        assert_eq!(option.description.as_deref(), Some("Cards in columns"));
        assert_eq!(option.preview, None);
    }

    #[test]
    fn acp_form_elicitation_preserves_structured_option_descriptions() {
        let schema = ElicitationSchema::new()
            .property(
                "scope",
                StringPropertySchema::new()
                    .title("Scope")
                    .description("Choose a scope")
                    .one_of(vec![
                        EnumOption::new("safe", "Safe").description("Keep changes narrow"),
                        EnumOption::new("wide", "Wide").description("Allow broader edits"),
                    ]),
                true,
            )
            .property(
                "targets",
                MultiSelectPropertySchema::titled(vec![
                    EnumOption::new("tests", "Tests").description("Update coverage"),
                    EnumOption::new("docs", "Docs").description("Update docs"),
                ])
                .title("Targets")
                .description("Choose targets"),
                false,
            );

        let (questions, _) = map_elicitation_form_questions(&schema);
        let scope = questions
            .iter()
            .find(|question| question.id == "scope")
            .expect("scope question");
        let targets = questions
            .iter()
            .find(|question| question.id == "targets")
            .expect("targets question");

        let scope_options = scope.options.as_ref().expect("scope options");
        assert_eq!(
            scope_options[0].description.as_deref(),
            Some("Keep changes narrow")
        );
        assert_eq!(
            scope_options[1].description.as_deref(),
            Some("Allow broader edits")
        );

        let target_options = targets.options.as_ref().expect("target options");
        assert_eq!(
            target_options[0].description.as_deref(),
            Some("Update coverage")
        );
        assert_eq!(
            target_options[1].description.as_deref(),
            Some("Update docs")
        );
    }

    #[test]
    fn acp_form_elicitation_keeps_title_description_fallback_without_structured_description() {
        let schema = ElicitationSchema::new().property(
            "layout",
            StringPropertySchema::new()
                .title("Layout")
                .one_of(vec![EnumOption::new(
                    "Grid layout",
                    "Grid layout \u{2014} Cards in columns",
                )]),
            true,
        );

        let (questions, _) = map_elicitation_form_questions(&schema);
        let options = questions[0].options.as_ref().expect("layout options");

        assert_eq!(options[0].label, "Grid layout");
        assert_eq!(options[0].value, "Grid layout");
        assert_eq!(options[0].description.as_deref(), Some("Cards in columns"));
    }

    #[test]
    fn acp_form_elicitation_prefers_structured_description_over_title_fallback() {
        let option = elicitation_described_option(
            "Grid layout",
            "Grid layout \u{2014} Cards in columns",
            Some("Structured description"),
        );

        assert_eq!(option.label, "Grid layout");
        assert_eq!(option.value, "Grid layout");
        assert_eq!(
            option.description.as_deref(),
            Some("Structured description")
        );
    }

    #[test]
    fn acp_form_elicitation_groups_per_question_custom_answer() {
        let schema = ElicitationSchema::new()
            .property(
                "question_0",
                StringPropertySchema::new()
                    .title("Scope")
                    .description("Choose a scope")
                    .one_of(vec![EnumOption::new("safe", "Safe")]),
                false,
            )
            .property(
                "question_0_custom",
                StringPropertySchema::new()
                    .title("Other")
                    .description("Custom answer"),
                false,
            );

        let (questions, fields) = map_elicitation_form_questions(&schema);

        assert_eq!(questions.len(), 1);
        assert_eq!(questions[0].id, "question_0");
        assert_eq!(
            questions[0].custom_answer_id.as_deref(),
            Some("question_0_custom")
        );
        assert!(questions[0].is_other);
        assert!(fields.contains_key("question_0"));
        assert!(fields.contains_key("question_0_custom"));
    }

    #[test]
    fn acp_url_elicitation_emits_url_request() {
        let (event_tx, event_rx) = mpsc::channel();
        let client = test_client(event_tx);
        let waiters = Arc::clone(&client.url_elicitation_waiters);
        let request = CreateElicitationRequest::new(
            ElicitationUrlMode::new(
                ElicitationSessionScope::new("session-1").tool_call_id("tool-1"),
                "elicitation-1",
                "https://example.com/auth",
            ),
            "Open this page",
        );

        let handle = thread::spawn(move || run_client_future(client.create_elicitation(request)));
        let event = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("url elicitation event");
        let RpcOutput::Event {
            event_name,
            payload,
        } = event
        else {
            panic!("expected event");
        };
        assert_eq!(event_name, AI_URL_ELICITATION_REQUEST_EVENT);
        assert_eq!(
            payload.pointer("/session_id").and_then(Value::as_str),
            Some("session-1")
        );
        assert_eq!(
            payload.pointer("/title").and_then(Value::as_str),
            Some("Open this page")
        );
        assert_eq!(
            payload.pointer("/url").and_then(Value::as_str),
            Some("https://example.com/auth")
        );
        assert_eq!(
            payload.pointer("/elicitation_id").and_then(Value::as_str),
            Some("elicitation-1")
        );
        assert_eq!(
            payload.pointer("/tool_call_id").and_then(Value::as_str),
            Some("tool-1")
        );
        assert_eq!(
            payload.pointer("/status").and_then(Value::as_str),
            Some("pending")
        );

        let request_id = payload
            .pointer("/request_id")
            .and_then(Value::as_str)
            .expect("request id")
            .to_string();
        assert!(
            waiters.lock().unwrap().contains_key(&request_id),
            "url waiter should be registered"
        );
        cancel_url_elicitation_waiters_matching(&waiters, |waiter| {
            waiter.session_id == "session-1"
        });
        let response = handle.join().unwrap().unwrap();
        assert!(matches!(response.action, ElicitationAction::Cancel));
    }

    #[test]
    fn acp_url_elicitation_rejects_unsafe_urls_without_event() {
        let (event_tx, event_rx) = mpsc::channel();
        let client = test_client(event_tx);
        let request = CreateElicitationRequest::new(
            ElicitationUrlMode::new(
                ElicitationSessionScope::new("session-1"),
                "elicitation-unsafe",
                "file:///tmp/secret",
            ),
            "Open this page",
        );

        let response = run_client_future(client.create_elicitation(request)).unwrap();
        assert!(matches!(response.action, ElicitationAction::Cancel));
        assert!(
            event_rx.recv_timeout(StdDuration::from_millis(50)).is_err(),
            "unsafe URL should not be emitted"
        );
    }

    #[test]
    fn safe_http_url_normalizes_and_requires_http_host() {
        assert_eq!(
            safe_http_url("  https://example.com/auth  ").as_deref(),
            Some("https://example.com/auth")
        );
        assert_eq!(safe_http_url("http://"), None);
        assert_eq!(safe_http_url("javascript:alert(1)"), None);
        assert_eq!(safe_http_url("https://example.com/bad path"), None);
    }

    #[test]
    fn respond_url_elicitation_resolves_waiter_with_accept() {
        let (event_tx, _event_rx) = mpsc::channel();
        let ai = NativeAi::new(event_tx);
        let session =
            session_from_acp_response(CLAUDE_RUNTIME_ID, "session-1".to_string(), None, None);
        ai.inner.lock().unwrap().sessions.insert(
            "session-1".to_string(),
            ManagedAiSession {
                session,
                vault_root: None,
                additional_roots: vec![],
                runtime_handle: None,
                active_turn_id: None,
            },
        );
        let (response_tx, response_rx) = oneshot::channel();
        ai.url_elicitation_waiters.lock().unwrap().insert(
            "url-1".to_string(),
            UrlElicitationWaiter {
                session_id: "session-1".to_string(),
                elicitation_id: "elicitation-1".to_string(),
                title: "Open this page".to_string(),
                url: "https://example.com/auth".to_string(),
                scope: "session".to_string(),
                runtime_session_id: Some("session-1".to_string()),
                tool_call_id: None,
                response_tx,
            },
        );

        ai.respond_url_elicitation(&json!({
            "input": {
                "session_id": "session-1",
                "request_id": "url-1",
                "action": "complete"
            }
        }))
        .unwrap();

        let response = response_rx.blocking_recv().unwrap();
        assert!(matches!(response.action, ElicitationAction::Accept(_)));
        assert!(ai.url_elicitation_waiters.lock().unwrap().is_empty());
    }

    #[test]
    fn invalid_url_elicitation_response_does_not_consume_waiter() {
        let (event_tx, _event_rx) = mpsc::channel();
        let ai = NativeAi::new(event_tx);
        let session =
            session_from_acp_response(CLAUDE_RUNTIME_ID, "session-1".to_string(), None, None);
        ai.inner.lock().unwrap().sessions.insert(
            "session-1".to_string(),
            ManagedAiSession {
                session,
                vault_root: None,
                additional_roots: vec![],
                runtime_handle: None,
                active_turn_id: None,
            },
        );
        let (response_tx, _response_rx) = oneshot::channel();
        ai.url_elicitation_waiters.lock().unwrap().insert(
            "url-1".to_string(),
            UrlElicitationWaiter {
                session_id: "session-1".to_string(),
                elicitation_id: "elicitation-1".to_string(),
                title: "Open this page".to_string(),
                url: "https://example.com/auth".to_string(),
                scope: "session".to_string(),
                runtime_session_id: Some("session-1".to_string()),
                tool_call_id: None,
                response_tx,
            },
        );

        let action_error = ai
            .respond_url_elicitation(&json!({
                "input": {
                    "session_id": "session-1",
                    "request_id": "url-1",
                    "action": "bogus"
                }
            }))
            .unwrap_err();
        assert_eq!(action_error, "Unsupported URL elicitation action: bogus");
        assert!(ai
            .url_elicitation_waiters
            .lock()
            .unwrap()
            .contains_key("url-1"));

        let session_error = ai
            .respond_url_elicitation(&json!({
                "input": {
                    "session_id": "session-2",
                    "request_id": "url-1",
                    "action": "complete"
                }
            }))
            .unwrap_err();
        assert_eq!(
            session_error,
            "AI URL elicitation request url-1 belongs to a different session."
        );
        assert!(ai
            .url_elicitation_waiters
            .lock()
            .unwrap()
            .contains_key("url-1"));
    }

    #[test]
    fn respond_url_elicitation_reports_runtime_completed_request() {
        let (event_tx, _event_rx) = mpsc::channel();
        let ai = NativeAi::new(event_tx);
        let session =
            session_from_acp_response(CLAUDE_RUNTIME_ID, "session-1".to_string(), None, None);
        ai.inner.lock().unwrap().sessions.insert(
            "session-1".to_string(),
            ManagedAiSession {
                session,
                vault_root: None,
                additional_roots: vec![],
                runtime_handle: None,
                active_turn_id: None,
            },
        );
        ai.completed_url_elicitations
            .lock()
            .unwrap()
            .push_back("url-1".to_string());

        let error = ai
            .respond_url_elicitation(&json!({
                "input": {
                    "session_id": "session-1",
                    "request_id": "url-1",
                    "action": "complete"
                }
            }))
            .unwrap_err();

        assert_eq!(
            error,
            "AI URL elicitation request already completed by runtime: url-1"
        );
    }

    #[test]
    fn completed_url_elicitation_ids_are_pruned_fifo() {
        let completed = Arc::new(Mutex::new(VecDeque::new()));
        for index in 0..=MAX_COMPLETED_URL_ELICITATION_IDS {
            remember_completed_url_elicitation(&completed, format!("url-{index}"));
        }

        let completed = completed.lock().unwrap();
        assert_eq!(completed.len(), MAX_COMPLETED_URL_ELICITATION_IDS);
        assert!(!completed.contains(&"url-0".to_string()));
        assert_eq!(completed.front().map(String::as_str), Some("url-1"));
        let newest_request_id = format!("url-{MAX_COMPLETED_URL_ELICITATION_IDS}");
        assert_eq!(
            completed.back().map(String::as_str),
            Some(newest_request_id.as_str())
        );
    }

    #[test]
    fn complete_elicitation_notification_marks_url_waiter_complete() {
        let (event_tx, event_rx) = mpsc::channel();
        let client = test_client(event_tx);
        let (response_tx, response_rx) = oneshot::channel();
        client.url_elicitation_waiters.lock().unwrap().insert(
            "url-1".to_string(),
            UrlElicitationWaiter {
                session_id: "session-1".to_string(),
                elicitation_id: "elicitation-1".to_string(),
                title: "Open this page".to_string(),
                url: "https://example.com/auth".to_string(),
                scope: "session".to_string(),
                runtime_session_id: Some("session-1".to_string()),
                tool_call_id: None,
                response_tx,
            },
        );

        run_client_future(
            client.complete_elicitation(CompleteElicitationNotification::new("elicitation-1")),
        )
        .unwrap();

        let response = response_rx.blocking_recv().unwrap();
        assert!(matches!(response.action, ElicitationAction::Accept(_)));
        assert!(client
            .completed_url_elicitations
            .lock()
            .unwrap()
            .contains(&"url-1".to_string()));

        let event = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("completion event");
        let RpcOutput::Event {
            event_name,
            payload,
        } = event
        else {
            panic!("expected event");
        };
        assert_eq!(event_name, AI_URL_ELICITATION_REQUEST_EVENT);
        assert_eq!(
            payload.pointer("/request_id").and_then(Value::as_str),
            Some("url-1")
        );
        assert_eq!(
            payload.pointer("/status").and_then(Value::as_str),
            Some("completed")
        );
    }

    #[test]
    fn cancel_url_elicitation_waiters_for_session_sends_cancel() {
        let waiters = Arc::new(Mutex::new(HashMap::new()));
        let (response_tx, response_rx) = oneshot::channel();
        waiters.lock().unwrap().insert(
            "url-1".to_string(),
            UrlElicitationWaiter {
                session_id: "session-1".to_string(),
                elicitation_id: "elicitation-1".to_string(),
                title: "Open this page".to_string(),
                url: "https://example.com/auth".to_string(),
                scope: "session".to_string(),
                runtime_session_id: Some("session-1".to_string()),
                tool_call_id: None,
                response_tx,
            },
        );

        cancel_url_elicitation_waiters_matching(&waiters, |waiter| {
            waiter.session_id == "session-1"
        });

        let response = response_rx.blocking_recv().unwrap();
        assert!(matches!(response.action, ElicitationAction::Cancel));
        assert!(waiters.lock().unwrap().is_empty());
    }

    #[test]
    fn respond_user_input_resolves_elicitation_waiter_with_accept() {
        let (event_tx, _event_rx) = mpsc::channel();
        let ai = NativeAi::new(event_tx);
        let session =
            session_from_acp_response(CLAUDE_RUNTIME_ID, "session-1".to_string(), None, None);
        ai.inner.lock().unwrap().sessions.insert(
            "session-1".to_string(),
            ManagedAiSession {
                session,
                vault_root: None,
                additional_roots: vec![],
                runtime_handle: None,
                active_turn_id: None,
            },
        );
        let (response_tx, response_rx) = oneshot::channel();
        ai.user_input_waiters.lock().unwrap().insert(
            "user-input-1".to_string(),
            ElicitationWaiter {
                session_id: "session-1".to_string(),
                fields: HashMap::from([
                    (
                        "scope".to_string(),
                        ElicitationFieldSpec {
                            kind: ElicitationFieldKind::String,
                            option_values_by_label: HashMap::from([(
                                "Safe".to_string(),
                                "safe".to_string(),
                            )]),
                        },
                    ),
                    (
                        "confirmed".to_string(),
                        ElicitationFieldSpec {
                            kind: ElicitationFieldKind::Boolean,
                            option_values_by_label: HashMap::from([(
                                "Yes".to_string(),
                                "true".to_string(),
                            )]),
                        },
                    ),
                ]),
                response_tx,
            },
        );

        ai.respond_user_input(&json!({
            "session_id": "session-1",
            "request_id": "user-input-1",
            "action": "accept",
            "answers": {
                "scope": ["Safe"],
                "confirmed": ["Yes"]
            }
        }))
        .unwrap();
        let response = run_client_future(response_rx).unwrap();
        let ElicitationAction::Accept(accept) = response.action else {
            panic!("expected accept");
        };
        let content = accept.content.expect("accept content");
        assert_eq!(
            content.get("scope"),
            Some(&ElicitationContentValue::String("safe".to_string()))
        );
        assert_eq!(
            content.get("confirmed"),
            Some(&ElicitationContentValue::Boolean(true))
        );
    }

    #[test]
    fn invalid_user_input_response_does_not_consume_waiter() {
        let (event_tx, _event_rx) = mpsc::channel();
        let ai = NativeAi::new(event_tx);
        let session =
            session_from_acp_response(CLAUDE_RUNTIME_ID, "session-1".to_string(), None, None);
        ai.inner.lock().unwrap().sessions.insert(
            "session-1".to_string(),
            ManagedAiSession {
                session,
                vault_root: None,
                additional_roots: vec![],
                runtime_handle: None,
                active_turn_id: None,
            },
        );
        let (response_tx, response_rx) = oneshot::channel();
        ai.user_input_waiters.lock().unwrap().insert(
            "user-input-1".to_string(),
            ElicitationWaiter {
                session_id: "session-1".to_string(),
                fields: HashMap::from([(
                    "scope".to_string(),
                    ElicitationFieldSpec {
                        kind: ElicitationFieldKind::String,
                        option_values_by_label: HashMap::from([(
                            "Safe".to_string(),
                            "safe".to_string(),
                        )]),
                    },
                )]),
                response_tx,
            },
        );

        let action_error = ai
            .respond_user_input(&json!({
                "session_id": "session-1",
                "request_id": "user-input-1",
                "action": "bogus",
                "answers": {}
            }))
            .unwrap_err();
        assert_eq!(action_error, "Unsupported user input action: bogus");
        assert!(ai
            .user_input_waiters
            .lock()
            .unwrap()
            .contains_key("user-input-1"));

        let session_error = ai
            .respond_user_input(&json!({
                "session_id": "session-2",
                "request_id": "user-input-1",
                "action": "accept",
                "answers": {
                    "scope": ["Safe"]
                }
            }))
            .unwrap_err();
        assert_eq!(
            session_error,
            "AI user input request user-input-1 belongs to a different session."
        );
        assert!(ai
            .user_input_waiters
            .lock()
            .unwrap()
            .contains_key("user-input-1"));

        ai.respond_user_input(&json!({
            "session_id": "session-1",
            "request_id": "user-input-1",
            "action": "accept",
            "answers": {
                "scope": ["Safe"]
            }
        }))
        .unwrap();
        let response = run_client_future(response_rx).unwrap();
        assert!(matches!(response.action, ElicitationAction::Accept(_)));
        assert!(ai.user_input_waiters.lock().unwrap().is_empty());
    }

    #[test]
    fn user_input_response_accepts_only_per_question_custom_answer() {
        let fields = HashMap::from([(
            "question_0_custom".to_string(),
            ElicitationFieldSpec {
                kind: ElicitationFieldKind::String,
                option_values_by_label: HashMap::new(),
            },
        )]);

        let response = create_elicitation_response_from_user_input(
            Some("accept"),
            HashMap::from([(
                "question_0_custom".to_string(),
                vec!["Use my own approach".to_string()],
            )]),
            &fields,
        )
        .unwrap();

        let ElicitationAction::Accept(accept) = response.action else {
            panic!("expected accept");
        };
        let content = accept.content.expect("accept content");
        assert_eq!(
            content.get("question_0_custom"),
            Some(&ElicitationContentValue::String(
                "Use my own approach".to_string()
            ))
        );
        assert_eq!(content.len(), 1);
    }

    #[test]
    fn user_input_response_preserves_selection_and_custom_answer_fields() {
        let fields = HashMap::from([
            (
                "question_0".to_string(),
                ElicitationFieldSpec {
                    kind: ElicitationFieldKind::String,
                    option_values_by_label: HashMap::from([(
                        "Safe".to_string(),
                        "safe".to_string(),
                    )]),
                },
            ),
            (
                "question_0_custom".to_string(),
                ElicitationFieldSpec {
                    kind: ElicitationFieldKind::String,
                    option_values_by_label: HashMap::new(),
                },
            ),
        ]);

        let response = create_elicitation_response_from_user_input(
            Some("accept"),
            HashMap::from([
                ("question_0".to_string(), vec!["Safe".to_string()]),
                (
                    "question_0_custom".to_string(),
                    vec!["Use my own approach".to_string()],
                ),
            ]),
            &fields,
        )
        .unwrap();

        let ElicitationAction::Accept(accept) = response.action else {
            panic!("expected accept");
        };
        let content = accept.content.expect("accept content");
        assert_eq!(
            content.get("question_0"),
            Some(&ElicitationContentValue::String("safe".to_string()))
        );
        assert_eq!(
            content.get("question_0_custom"),
            Some(&ElicitationContentValue::String(
                "Use my own approach".to_string()
            ))
        );
        assert_eq!(content.len(), 2);
    }

    #[test]
    fn user_input_actions_map_to_elicitation_decline_and_cancel() {
        let fields = HashMap::new();
        let decline =
            create_elicitation_response_from_user_input(Some("decline"), HashMap::new(), &fields)
                .unwrap();
        assert!(matches!(decline.action, ElicitationAction::Decline));

        let cancel =
            create_elicitation_response_from_user_input(Some("cancel"), HashMap::new(), &fields)
                .unwrap();
        assert!(matches!(cancel.action, ElicitationAction::Cancel));
    }

    #[test]
    fn acp_config_mapping_treats_effort_category_as_reasoning() {
        let mapped = map_session_config_options(
            CODEX_RUNTIME_ID,
            vec![SessionConfigOption::select(
                "custom_effort",
                "Effort",
                "high",
                vec![SessionConfigSelectOption::new("high", "High")],
            )
            .category(SessionConfigOptionCategory::Other("effort".to_string()))],
        );

        assert!(matches!(
            mapped[0].category,
            AiConfigOptionCategory::Reasoning
        ));
    }

    #[test]
    fn acp_config_mapping_classifies_only_known_fast_options_as_service_tiers() {
        let claude = map_session_config_options(
            CLAUDE_RUNTIME_ID,
            vec![SessionConfigOption::select(
                "fast",
                "Fast mode",
                "off",
                vec![
                    SessionConfigSelectOption::new("off", "Off"),
                    SessionConfigSelectOption::new("on", "On"),
                ],
            )
            .category(SessionConfigOptionCategory::Other(
                "model_config".to_string(),
            ))],
        );
        let unrelated = map_session_config_options(
            "custom:example",
            vec![SessionConfigOption::select(
                "fast",
                "Fast mode",
                "off",
                vec![
                    SessionConfigSelectOption::new("off", "Off"),
                    SessionConfigSelectOption::new("on", "On"),
                ],
            )],
        );

        assert!(matches!(
            claude[0].category,
            AiConfigOptionCategory::ServiceTier
        ));
        assert!(matches!(
            unrelated[0].category,
            AiConfigOptionCategory::Other
        ));
    }

    #[test]
    fn grok_config_options_route_model_to_supported_acp_method() {
        let options = map_session_config_options(
            GROK_RUNTIME_ID,
            vec![
                SessionConfigOption::select(
                    "model",
                    "Model",
                    "grok-build",
                    vec![
                        SessionConfigSelectOption::new("grok-composer-2.5-fast", "Composer 2.5"),
                        SessionConfigSelectOption::new("grok-build", "Grok Build"),
                    ],
                )
                .category(SessionConfigOptionCategory::Model),
                SessionConfigOption::select(
                    "mode",
                    "Mode",
                    "default",
                    vec![SessionConfigSelectOption::new("default", "Default")],
                )
                .category(SessionConfigOptionCategory::Mode),
            ],
        );

        assert_eq!(
            acp_config_option_remote_command(GROK_RUNTIME_ID, &options, "model"),
            AcpConfigOptionRemoteCommand::SetConfigOption
        );
        assert_eq!(
            acp_config_option_remote_command(GROK_RUNTIME_ID, &options, "mode"),
            AcpConfigOptionRemoteCommand::SetConfigOption
        );
        assert_eq!(
            acp_config_option_remote_command(GROK_RUNTIME_ID, &[], "model"),
            AcpConfigOptionRemoteCommand::LocalOnly
        );
    }

    #[test]
    fn grok_synthetic_modes_are_local_only() {
        assert!(!runtime_supports_remote_mode_change(GROK_RUNTIME_ID));
        assert!(runtime_supports_remote_mode_change(CODEX_RUNTIME_ID));
    }

    #[test]
    fn acp_available_commands_update_is_forwarded_to_renderer() {
        let (event_tx, event_rx) = mpsc::channel();
        let client = test_client(event_tx);

        run_client_future(client.session_notification(SessionNotification::new(
            "session-commands",
            SessionUpdate::AvailableCommandsUpdate(AvailableCommandsUpdate::new(vec![
                AvailableCommand::new("login", "Sign in to the provider"),
                AvailableCommand::new("search", "Search the workspace").input(
                    AvailableCommandInput::Unstructured(UnstructuredCommandInput::new("query")),
                ),
            ])),
        )))
        .unwrap();

        let event = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("available commands event");
        let RpcOutput::Event {
            event_name,
            payload,
        } = event
        else {
            panic!("expected event");
        };

        assert_eq!(event_name, AI_AVAILABLE_COMMANDS_UPDATED_EVENT);
        assert_eq!(
            payload.pointer("/session_id").and_then(Value::as_str),
            Some("session-commands")
        );
        assert_eq!(
            payload.pointer("/commands/0/label").and_then(Value::as_str),
            Some("/login")
        );
        assert_eq!(
            payload
                .pointer("/commands/0/insert_text")
                .and_then(Value::as_str),
            Some("/login")
        );
        assert_eq!(
            payload.pointer("/commands/1/label").and_then(Value::as_str),
            Some("/search")
        );
        assert_eq!(
            payload
                .pointer("/commands/1/insert_text")
                .and_then(Value::as_str),
            Some("/search ")
        );
    }

    #[test]
    fn applying_config_options_removes_stale_reasoning_option() {
        let mut session = new_session_with_id(CLAUDE_RUNTIME_ID, "session-1".to_string()).unwrap();
        session.model_id = "claude-sonnet-4-5".to_string();
        session.modes = vec![
            AiModeOption {
                id: "auto".to_string(),
                runtime_id: CLAUDE_RUNTIME_ID.to_string(),
                name: "Auto".to_string(),
                description: String::new(),
                disabled: false,
            },
            AiModeOption {
                id: "default".to_string(),
                runtime_id: CLAUDE_RUNTIME_ID.to_string(),
                name: "Default".to_string(),
                description: String::new(),
                disabled: false,
            },
        ];
        session.config_options = map_session_config_options(
            CLAUDE_RUNTIME_ID,
            vec![
                SessionConfigOption::select(
                    "model",
                    "Model",
                    "claude-sonnet-4-5",
                    vec![
                        SessionConfigSelectOption::new("claude-sonnet-4-5", "Claude Sonnet 4.5"),
                        SessionConfigSelectOption::new("claude-haiku-4-5", "Claude Haiku 4.5"),
                    ],
                )
                .category(SessionConfigOptionCategory::Model),
                SessionConfigOption::select(
                    "effort",
                    "Effort",
                    "high",
                    vec![
                        SessionConfigSelectOption::new("medium", "Medium"),
                        SessionConfigSelectOption::new("high", "High"),
                    ],
                )
                .category(SessionConfigOptionCategory::Other("effort".to_string())),
            ],
        );

        let haiku_options = map_session_config_options(
            CLAUDE_RUNTIME_ID,
            vec![
                SessionConfigOption::select(
                    "model",
                    "Model",
                    "claude-haiku-4-5",
                    vec![
                        SessionConfigSelectOption::new("claude-sonnet-4-5", "Claude Sonnet 4.5"),
                        SessionConfigSelectOption::new("claude-haiku-4-5", "Claude Haiku 4.5"),
                    ],
                )
                .category(SessionConfigOptionCategory::Model),
                SessionConfigOption::select(
                    "mode",
                    "Mode",
                    "default",
                    vec![SessionConfigSelectOption::new("default", "Default")],
                )
                .category(SessionConfigOptionCategory::Mode),
            ],
        );

        apply_config_options_to_session(&mut session, haiku_options);

        assert_eq!(session.model_id, "claude-haiku-4-5");
        assert_eq!(session.mode_id, "default");
        assert_eq!(
            session
                .modes
                .iter()
                .map(|mode| mode.id.as_str())
                .collect::<Vec<_>>(),
            vec!["default"]
        );
        assert!(session
            .config_options
            .iter()
            .all(|option| !matches!(option.category, AiConfigOptionCategory::Reasoning)));
    }

    #[test]
    fn config_option_update_notification_updates_cached_session() {
        let (event_tx, event_rx) = mpsc::channel();
        let session_state = Arc::new(Mutex::new(NativeAiInner::default()));
        let client = test_client_with_state(event_tx, Arc::clone(&session_state));
        let mut session = new_session_with_id(CLAUDE_RUNTIME_ID, "session-1".to_string()).unwrap();
        session.model_id = "claude-sonnet-4-5".to_string();
        session.modes = vec![
            AiModeOption {
                id: "auto".to_string(),
                runtime_id: CLAUDE_RUNTIME_ID.to_string(),
                name: "Auto".to_string(),
                description: String::new(),
                disabled: false,
            },
            AiModeOption {
                id: "default".to_string(),
                runtime_id: CLAUDE_RUNTIME_ID.to_string(),
                name: "Default".to_string(),
                description: String::new(),
                disabled: false,
            },
        ];
        session.config_options = map_session_config_options(
            CLAUDE_RUNTIME_ID,
            vec![
                SessionConfigOption::select(
                    "model",
                    "Model",
                    "claude-sonnet-4-5",
                    vec![
                        SessionConfigSelectOption::new("claude-sonnet-4-5", "Claude Sonnet 4.5"),
                        SessionConfigSelectOption::new("claude-haiku-4-5", "Claude Haiku 4.5"),
                    ],
                )
                .category(SessionConfigOptionCategory::Model),
                SessionConfigOption::select(
                    "effort",
                    "Effort",
                    "high",
                    vec![SessionConfigSelectOption::new("high", "High")],
                )
                .category(SessionConfigOptionCategory::Other("effort".to_string())),
            ],
        );
        session_state.lock().unwrap().sessions.insert(
            "session-1".to_string(),
            ManagedAiSession {
                session,
                vault_root: None,
                additional_roots: vec![],
                runtime_handle: None,
                active_turn_id: None,
            },
        );

        let updated_options = vec![
            SessionConfigOption::select(
                "model",
                "Model",
                "claude-haiku-4-5",
                vec![
                    SessionConfigSelectOption::new("claude-sonnet-4-5", "Claude Sonnet 4.5"),
                    SessionConfigSelectOption::new("claude-haiku-4-5", "Claude Haiku 4.5"),
                ],
            )
            .category(SessionConfigOptionCategory::Model),
            SessionConfigOption::select(
                "mode",
                "Mode",
                "default",
                vec![SessionConfigSelectOption::new("default", "Default")],
            )
            .category(SessionConfigOptionCategory::Mode),
        ];

        run_client_future(client.session_notification(SessionNotification::new(
            "session-1",
            SessionUpdate::ConfigOptionUpdate(ConfigOptionUpdate::new(updated_options)),
        )))
        .unwrap();

        let event = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("session update event");
        let RpcOutput::Event {
            event_name,
            payload,
        } = event
        else {
            panic!("expected event");
        };
        assert_eq!(event_name, AI_SESSION_UPDATED_EVENT);
        assert_eq!(
            payload.get("model_id").and_then(Value::as_str),
            Some("claude-haiku-4-5")
        );
        let session = session_state
            .lock()
            .unwrap()
            .sessions
            .get("session-1")
            .unwrap()
            .session
            .clone();
        assert!(session
            .config_options
            .iter()
            .all(|option| !matches!(option.category, AiConfigOptionCategory::Reasoning)));
        assert_eq!(
            session
                .modes
                .iter()
                .map(|mode| mode.id.as_str())
                .collect::<Vec<_>>(),
            vec!["default"]
        );
    }

    #[test]
    fn blocks_attachment_paths_outside_allowed_roots() {
        let vault = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let outside_file = outside.path().join("secret.txt");
        fs::write(&outside_file, "secret").unwrap();

        let error = build_prompt_with_attachments(
            "hello",
            &[AiAttachmentInput {
                label: "Secret".to_string(),
                path: None,
                content: None,
                attachment_type: Some("file".to_string()),
                note_id: None,
                file_path: Some(outside_file.display().to_string()),
                mime_type: Some("text/plain".to_string()),
                managed_attachment_id: None,
                file_name: None,
                managed_bytes: None,
                transcription: None,
                start_line: None,
                end_line: None,
            }],
            Some(vault.path()),
            &[],
            None,
        )
        .expect_err("outside attachment should be blocked");

        assert!(error.contains("outside the vault"));
    }

    #[test]
    fn managed_attachment_ids_resolve_to_verified_bytes_without_exposing_a_path() {
        let vault = tempfile::tempdir().unwrap();
        let service = crate::ai_history::AiHistoryStorageService::default();
        let created = service
            .invoke(
                "ai_create_managed_attachment",
                vault.path(),
                json!({
                    "fileName": "pasted-image.png",
                    "mimeType": "image/png",
                    "bytes": b"\x89PNG\r\n\x1a\nmanaged-image",
                }),
            )
            .unwrap();
        let attachment_id = created["attachment_id"].as_str().unwrap().to_string();
        let mut attachments = vec![AiAttachmentInput {
            label: "Screenshot".to_string(),
            path: None,
            content: None,
            attachment_type: Some("file".to_string()),
            note_id: None,
            file_path: None,
            mime_type: Some("image/png".to_string()),
            managed_attachment_id: Some(attachment_id.clone()),
            file_name: Some("pasted-image.png".to_string()),
            managed_bytes: None,
            transcription: None,
            start_line: None,
            end_line: None,
        }];

        resolve_managed_attachment_inputs(
            &mut attachments,
            Some(vault.path()),
            &Mutex::new(service),
        )
        .unwrap();

        assert_eq!(
            attachments[0].managed_bytes.as_deref(),
            Some(b"\x89PNG\r\n\x1a\nmanaged-image".as_slice())
        );
        assert!(attachments[0].file_path.is_none());
        assert_eq!(attachments[0].mime_type.as_deref(), Some("image/png"));
        assert!(attachments[0].path.is_none());
    }

    #[test]
    fn prompt_blocks_embed_selection_context_without_textual_wrapper() {
        let selection_path = "/Users/example/vault/cuento.md";
        let attachments = vec![AiAttachmentInput {
            label: "(30) Una mujer bajó prime...".to_string(),
            path: Some(selection_path.to_string()),
            content: Some("Una mujer bajó primero.".to_string()),
            attachment_type: Some("selection".to_string()),
            note_id: None,
            file_path: None,
            mime_type: None,
            managed_attachment_id: None,
            file_name: None,
            managed_bytes: None,
            transcription: None,
            start_line: Some(30),
            end_line: Some(30),
        }];

        let blocks = build_prompt_blocks_with_attachments(
            &format!("{selection_path}:30-30 elimina esto"),
            &attachments,
            None,
            &[],
            AcpPromptCapabilities {
                image: false,
                embedded_context: true,
            },
            None,
        )
        .unwrap();

        assert_eq!(blocks.len(), 2);
        match &blocks[0] {
            ContentBlock::Resource(EmbeddedResource {
                resource:
                    EmbeddedResourceResource::TextResourceContents(TextResourceContents {
                        text,
                        uri,
                        ..
                    }),
                ..
            }) => {
                assert_eq!(text, "Una mujer bajó primero.");
                assert_eq!(uri, "file:///Users/example/vault/cuento.md#L30");
            }
            other => panic!("expected embedded selection resource, got {other:?}"),
        }
        match &blocks[1] {
            ContentBlock::Text(text) => {
                assert_eq!(text.text, "elimina esto");
                assert!(!text.text.contains("attached_selection"));
                assert!(!text.text.contains(selection_path));
            }
            other => panic!("expected text prompt, got {other:?}"),
        }
    }

    #[test]
    fn prompt_blocks_keep_textual_attachment_fallback_without_embedded_context() {
        let attachments = vec![AiAttachmentInput {
            label: "(30) Una mujer bajó prime...".to_string(),
            path: Some("/Users/example/vault/cuento.md".to_string()),
            content: Some("Una mujer bajó primero.".to_string()),
            attachment_type: Some("selection".to_string()),
            note_id: None,
            file_path: None,
            mime_type: None,
            managed_attachment_id: None,
            file_name: None,
            managed_bytes: None,
            transcription: None,
            start_line: Some(30),
            end_line: Some(30),
        }];

        let blocks = build_prompt_blocks_with_attachments(
            "/Users/example/vault/cuento.md:30-30 elimina esto",
            &attachments,
            None,
            &[],
            AcpPromptCapabilities {
                image: false,
                embedded_context: false,
            },
            None,
        )
        .unwrap();

        assert_eq!(blocks.len(), 1);
        match &blocks[0] {
            ContentBlock::Text(text) => {
                assert!(text.text.contains("<attached_selection"));
                assert!(text.text.contains("Una mujer bajó primero."));
            }
            other => panic!("expected fallback text prompt, got {other:?}"),
        }
    }

    #[test]
    fn prompt_blocks_send_image_attachment_as_native_block() {
        let vault = tempfile::tempdir().unwrap();
        let vault_root = vault.path().canonicalize().unwrap();
        let image_path = vault.path().join("screenshot.png");
        fs::write(&image_path, [0_u8, 1, 2, 3]).unwrap();

        let blocks = build_prompt_blocks_with_attachments(
            "describe this image",
            &[AiAttachmentInput {
                label: "Screenshot".to_string(),
                path: None,
                content: None,
                attachment_type: Some("file".to_string()),
                note_id: None,
                file_path: Some(image_path.display().to_string()),
                mime_type: Some("image/png".to_string()),
                managed_attachment_id: None,
                file_name: None,
                managed_bytes: None,
                transcription: None,
                start_line: None,
                end_line: None,
            }],
            Some(vault_root.as_path()),
            &[],
            AcpPromptCapabilities {
                image: true,
                embedded_context: false,
            },
            None,
        )
        .unwrap();

        assert_eq!(blocks.len(), 2);
        let expected_uri = format!("file://{}", image_path.canonicalize().unwrap().display());
        match &blocks[0] {
            ContentBlock::Image(image) => {
                assert_eq!(image.data, "AAECAw==");
                assert_eq!(image.mime_type, "image/png");
                assert_eq!(image.uri.as_deref(), Some(expected_uri.as_str()));
            }
            other => panic!("expected native image block, got {other:?}"),
        }
        match &blocks[1] {
            ContentBlock::Text(text) => assert_eq!(text.text, "describe this image"),
            other => panic!("expected text prompt, got {other:?}"),
        }
    }

    #[test]
    fn prompt_blocks_keep_image_attachment_fallback_without_image_capability() {
        let vault = tempfile::tempdir().unwrap();
        let vault_root = vault.path().canonicalize().unwrap();
        let image_path = vault.path().join("screenshot.png");
        fs::write(&image_path, [0_u8, 1, 2, 3]).unwrap();

        let blocks = build_prompt_blocks_with_attachments(
            "describe this image",
            &[AiAttachmentInput {
                label: "Screenshot".to_string(),
                path: None,
                content: None,
                attachment_type: Some("file".to_string()),
                note_id: None,
                file_path: Some(image_path.display().to_string()),
                mime_type: Some("image/png".to_string()),
                managed_attachment_id: None,
                file_name: None,
                managed_bytes: None,
                transcription: None,
                start_line: None,
                end_line: None,
            }],
            Some(vault_root.as_path()),
            &[],
            AcpPromptCapabilities {
                image: false,
                embedded_context: true,
            },
            None,
        )
        .unwrap();

        assert_eq!(blocks.len(), 1);
        match &blocks[0] {
            ContentBlock::Text(text) => {
                assert!(text.text.contains("<attached_image"));
                assert!(text.text.contains("type=\"image/png\""));
                assert!(text.text.contains("path=\"screenshot.png\""));
                assert!(text.text.contains("describe this image"));
            }
            other => panic!("expected textual image fallback, got {other:?}"),
        }
    }

    #[test]
    fn prompt_blocks_reject_native_image_attachment_outside_allowed_roots() {
        let vault = tempfile::tempdir().unwrap();
        let vault_root = vault.path().canonicalize().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let image_path = outside.path().join("secret.png");
        fs::write(&image_path, [0_u8, 1, 2, 3]).unwrap();

        let error = build_prompt_blocks_with_attachments(
            "describe this image",
            &[AiAttachmentInput {
                label: "Secret Screenshot".to_string(),
                path: None,
                content: None,
                attachment_type: Some("file".to_string()),
                note_id: None,
                file_path: Some(image_path.display().to_string()),
                mime_type: Some("image/png".to_string()),
                managed_attachment_id: None,
                file_name: None,
                managed_bytes: None,
                transcription: None,
                start_line: None,
                end_line: None,
            }],
            Some(vault_root.as_path()),
            &[],
            AcpPromptCapabilities {
                image: true,
                embedded_context: true,
            },
            None,
        )
        .expect_err("outside native image attachment should be blocked");

        assert!(error.contains("outside the vault"));
    }

    #[test]
    fn prompt_blocks_reject_native_image_attachment_above_size_limit() {
        let vault = tempfile::tempdir().unwrap();
        let vault_root = vault.path().canonicalize().unwrap();
        let image_path = vault.path().join("huge.png");
        let file = fs::File::create(&image_path).unwrap();
        file.set_len(MAX_NATIVE_IMAGE_ATTACHMENT_BYTES + 1).unwrap();

        let error = build_prompt_blocks_with_attachments(
            "describe this image",
            &[AiAttachmentInput {
                label: "Huge Screenshot".to_string(),
                path: None,
                content: None,
                attachment_type: Some("file".to_string()),
                note_id: None,
                file_path: Some(image_path.display().to_string()),
                mime_type: Some("image/png".to_string()),
                managed_attachment_id: None,
                file_name: None,
                managed_bytes: None,
                transcription: None,
                start_line: None,
                end_line: None,
            }],
            Some(vault_root.as_path()),
            &[],
            AcpPromptCapabilities {
                image: true,
                embedded_context: true,
            },
            None,
        )
        .expect_err("oversized native image attachment should be blocked");

        assert!(error.contains("Image attachment is too large"));
    }

    #[test]
    fn prompt_blocks_apply_claude_native_image_size_limit() {
        let vault = tempfile::tempdir().unwrap();
        let vault_root = vault.path().canonicalize().unwrap();
        let image_path = vault.path().join("claude-huge.png");
        let file = fs::File::create(&image_path).unwrap();
        file.set_len(CONSERVATIVE_NATIVE_BASE64_RAW_IMAGE_ATTACHMENT_BYTES + 1)
            .unwrap();

        let error = build_prompt_blocks_with_attachments(
            "describe this image",
            &[AiAttachmentInput {
                label: "Huge Screenshot".to_string(),
                path: None,
                content: None,
                attachment_type: Some("file".to_string()),
                note_id: None,
                file_path: Some(image_path.display().to_string()),
                mime_type: Some("image/png".to_string()),
                managed_attachment_id: None,
                file_name: None,
                managed_bytes: None,
                transcription: None,
                start_line: None,
                end_line: None,
            }],
            Some(vault_root.as_path()),
            &[],
            AcpPromptCapabilities {
                image: true,
                embedded_context: true,
            },
            Some(CLAUDE_RUNTIME_ID),
        )
        .expect_err("Claude native image limit should be provider-aware");

        assert!(error.contains("Image attachment is too large for Claude"));
    }

    #[test]
    fn prompt_blocks_apply_grok_native_image_mime_policy() {
        let vault = tempfile::tempdir().unwrap();
        let vault_root = vault.path().canonicalize().unwrap();
        let image_path = vault.path().join("image.webp");
        fs::write(&image_path, [0_u8, 1, 2, 3]).unwrap();

        let error = build_prompt_blocks_with_attachments(
            "describe this image",
            &[AiAttachmentInput {
                label: "WebP".to_string(),
                path: None,
                content: None,
                attachment_type: Some("file".to_string()),
                note_id: None,
                file_path: Some(image_path.display().to_string()),
                mime_type: Some("image/webp".to_string()),
                managed_attachment_id: None,
                file_name: None,
                managed_bytes: None,
                transcription: None,
                start_line: None,
                end_line: None,
            }],
            Some(vault_root.as_path()),
            &[],
            AcpPromptCapabilities {
                image: true,
                embedded_context: true,
            },
            Some(GROK_RUNTIME_ID),
        )
        .expect_err("Grok native image MIME policy should be provider-aware");

        assert!(error.contains("Unsupported image attachment type for Grok"));
    }

    #[test]
    fn prompt_blocks_reject_unsupported_image_attachment_type() {
        let vault = tempfile::tempdir().unwrap();
        let vault_root = vault.path().canonicalize().unwrap();
        let image_path = vault.path().join("vector.svg");
        fs::write(&image_path, "<svg />").unwrap();

        let error = build_prompt_blocks_with_attachments(
            "describe this image",
            &[AiAttachmentInput {
                label: "Vector".to_string(),
                path: None,
                content: None,
                attachment_type: Some("file".to_string()),
                note_id: None,
                file_path: Some(image_path.display().to_string()),
                mime_type: Some("image/svg+xml".to_string()),
                managed_attachment_id: None,
                file_name: None,
                managed_bytes: None,
                transcription: None,
                start_line: None,
                end_line: None,
            }],
            Some(vault_root.as_path()),
            &[],
            AcpPromptCapabilities {
                image: true,
                embedded_context: true,
            },
            None,
        )
        .expect_err("unsupported native image type should be blocked");

        assert!(error.contains("Unsupported image attachment type"));
        assert!(error.contains("image/svg+xml"));
    }

    #[test]
    fn prompt_blocks_reject_too_many_image_attachments() {
        let vault = tempfile::tempdir().unwrap();
        let vault_root = vault.path().canonicalize().unwrap();
        let mut attachments = Vec::new();
        for index in 0..=MAX_NATIVE_IMAGE_ATTACHMENTS_PER_MESSAGE {
            let image_path = vault.path().join(format!("shot-{index}.png"));
            fs::write(&image_path, [0_u8, 1, 2, 3]).unwrap();
            attachments.push(AiAttachmentInput {
                label: format!("Screenshot {index}"),
                path: None,
                content: None,
                attachment_type: Some("file".to_string()),
                note_id: None,
                file_path: Some(image_path.display().to_string()),
                mime_type: Some("image/png".to_string()),
                managed_attachment_id: None,
                file_name: None,
                managed_bytes: None,
                transcription: None,
                start_line: None,
                end_line: None,
            });
        }

        let error = build_prompt_blocks_with_attachments(
            "describe these images",
            &attachments,
            Some(vault_root.as_path()),
            &[],
            AcpPromptCapabilities {
                image: true,
                embedded_context: true,
            },
            None,
        )
        .expect_err("too many native image attachments should be blocked");

        assert!(error.contains("Too many image attachments"));
    }

    #[test]
    fn session_tool_call_completed_emits_reconstructed_diffs() {
        let (event_tx, event_rx) = mpsc::channel();
        let client = test_client(event_tx);
        let temp = tempfile::tempdir().unwrap();
        let file_path = temp.path().join("note.md");
        fs::write(&file_path, "old text").unwrap();
        client
            .tool_diffs
            .register_session_cwd("session-1", temp.path().to_path_buf());

        let tool_call = ToolCall::new(ToolCallId::from("tool-1"), "Write note.md")
            .kind(ToolKind::Edit)
            .status(ToolCallStatus::Completed)
            .raw_input(json!({
                "file_path": "note.md",
                "content": "new text",
            }));

        run_client_future(client.session_notification(SessionNotification::new(
            "session-1",
            SessionUpdate::ToolCall(tool_call),
        )))
        .unwrap();

        let event = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("tool activity event");
        let RpcOutput::Event {
            event_name,
            payload,
        } = event
        else {
            panic!("expected event");
        };

        assert_eq!(event_name, AI_TOOL_ACTIVITY_EVENT);
        let diff = payload
            .get("diffs")
            .and_then(Value::as_array)
            .and_then(|diffs| diffs.first())
            .expect("diff payload");
        assert_eq!(diff.get("path").and_then(Value::as_str), Some("note.md"));
        assert_eq!(diff.get("kind").and_then(Value::as_str), Some("update"));
        assert_eq!(
            diff.get("old_text").and_then(Value::as_str),
            Some("old text")
        );
        assert_eq!(
            diff.get("new_text").and_then(Value::as_str),
            Some("new text")
        );
        assert!(client.agent_writes.has_recent_match(&file_path));
    }

    #[test]
    fn session_tool_call_update_preserves_cached_diffs_on_completion() {
        let (event_tx, event_rx) = mpsc::channel();
        let client = test_client(event_tx);
        let temp = tempfile::tempdir().unwrap();
        let file_path = temp.path().join("note.md");
        fs::write(&file_path, "before").unwrap();
        client
            .tool_diffs
            .register_session_cwd("session-1", temp.path().to_path_buf());

        let pending = ToolCall::new(ToolCallId::from("tool-1"), "Write note.md")
            .kind(ToolKind::Edit)
            .status(ToolCallStatus::Pending)
            .raw_input(json!({
                "file_path": "note.md",
                "content": "after",
            }));
        run_client_future(client.session_notification(SessionNotification::new(
            "session-1",
            SessionUpdate::ToolCall(pending),
        )))
        .unwrap();
        let _ = event_rx.recv_timeout(StdDuration::from_millis(250));

        let completed = ToolCallUpdate::new(
            "tool-1",
            ToolCallUpdateFields::new()
                .status(ToolCallStatus::Completed)
                .content(vec![ToolCallContent::from("File updated")]),
        );
        run_client_future(client.session_notification(SessionNotification::new(
            "session-1",
            SessionUpdate::ToolCallUpdate(completed),
        )))
        .unwrap();

        let event = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("completion tool activity event");
        let RpcOutput::Event { payload, .. } = event else {
            panic!("expected event");
        };
        let diff = payload
            .get("diffs")
            .and_then(Value::as_array)
            .and_then(|diffs| diffs.first())
            .expect("diff payload");
        assert_eq!(diff.get("old_text").and_then(Value::as_str), Some("before"));
        assert_eq!(diff.get("new_text").and_then(Value::as_str), Some("after"));
    }

    #[test]
    fn tool_activity_uses_content_summary_when_no_diffs_exist() {
        let payload = map_tool_call(
            "session-1",
            &ToolCall::new(ToolCallId::from("tool-1"), "Read README.md")
                .kind(ToolKind::Read)
                .status(ToolCallStatus::Completed)
                .content(vec![ToolCallContent::from("README.md")]),
            None,
            None,
            vec![],
        );

        assert_eq!(payload.summary.as_deref(), Some("README.md"));
        assert!(payload.diffs.is_none());
    }

    #[test]
    fn context_compaction_tool_activity_stays_out_of_review_flow() {
        let tool_call = ToolCall::new(
            ToolCallId::from("compact-session-1"),
            "Compact conversation",
        )
        .kind(ToolKind::Think)
        .status(ToolCallStatus::Completed)
        .meta(Meta::from_iter([(
            "contextCompaction".to_string(),
            json!({
                "version": 1,
                "trigger": "automatic",
                "preTokens": 190_000,
                "postTokens": 42_000,
            }),
        )]));

        let payload = map_tool_call("session-1", &tool_call, None, None, vec![]);

        assert_eq!(payload.title, "Compact conversation");
        assert_eq!(payload.kind, "think");
        assert_eq!(payload.status, "completed");
        assert!(payload.diffs.is_none());
        assert!(payload.action.is_none());
    }

    #[test]
    fn activity_payloads_preserve_restored_runtime_start_times() {
        let tool_call = ToolCall::new(ToolCallId::from("tool-restored"), "Read README.md")
            .kind(ToolKind::Read)
            .status(ToolCallStatus::Completed)
            .meta(Meta::from_iter([(
                NEVERWRITE_ACTIVITY_STARTED_AT_MS_KEY.to_string(),
                json!(1_234_567_i64),
            )]));
        let tool_payload = map_tool_call("session-1", &tool_call, None, None, vec![]);
        assert_eq!(tool_payload.started_at_ms, Some(1_234_567));

        let status_call = ToolCall::new(
            ToolCallId::from("neverwrite:status:item:sleep-restored"),
            "Waiting",
        )
        .kind(ToolKind::Other)
        .status(ToolCallStatus::Completed)
        .meta(Meta::from_iter([
            (ACP_STATUS_EVENT_TYPE_KEY.to_string(), json!("status")),
            (ACP_STATUS_KIND_KEY.to_string(), json!("item_activity")),
            (
                NEVERWRITE_ACTIVITY_STARTED_AT_MS_KEY.to_string(),
                json!(2_345_678_i64),
            ),
        ]));
        let status_payload = map_status_event("session-1", &status_call, None)
            .expect("status metadata should produce a status payload");
        assert_eq!(status_payload.started_at_ms, Some(2_345_678));

        assert_eq!(
            activity_started_at_ms(Some(&Meta::from_iter([(
                NEVERWRITE_ACTIVITY_STARTED_AT_MS_KEY.to_string(),
                json!(0),
            )]))),
            None
        );
    }

    #[test]
    fn failed_tool_activity_prefers_acp_reason_over_terminal_exit_summary() {
        const REJECTION_REASON: &str =
            "rm -f style commands are not permitted. Use a safer approach";

        let (event_tx, event_rx) = mpsc::channel();
        let client = test_client(event_tx);
        let started = ToolCall::new(ToolCallId::from("blocked-command"), "Running command")
            .kind(ToolKind::Execute)
            .status(ToolCallStatus::InProgress);
        run_client_future(client.session_notification(SessionNotification::new(
            "session-1",
            SessionUpdate::ToolCall(started),
        )))
        .unwrap();
        let _ = event_rx.recv_timeout(StdDuration::from_millis(250));

        let failed = ToolCallUpdate::new(
            "blocked-command",
            ToolCallUpdateFields::new()
                .status(ToolCallStatus::Failed)
                .content(vec![
                    ToolCallContent::Terminal(Terminal::new("blocked-command")),
                    ToolCallContent::from(REJECTION_REASON),
                ]),
        )
        .meta(Meta::from_iter([(
            "terminal_exit".to_string(),
            json!({
                "terminal_id": "blocked-command",
                "exit_code": -1,
                "signal": null,
            }),
        )]));
        run_client_future(client.session_notification(SessionNotification::new(
            "session-1",
            SessionUpdate::ToolCallUpdate(failed),
        )))
        .unwrap();

        let RpcOutput::Event {
            event_name,
            payload,
        } = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("failed tool activity event")
        else {
            panic!("expected event");
        };
        assert_eq!(event_name, AI_TOOL_ACTIVITY_EVENT);
        assert_eq!(
            payload.get("status").and_then(Value::as_str),
            Some("failed")
        );
        assert_eq!(
            payload.get("summary").and_then(Value::as_str),
            Some(REJECTION_REASON)
        );
    }

    #[test]
    fn session_tool_call_terminal_meta_updates_summary() {
        let (event_tx, event_rx) = mpsc::channel();
        let client = test_client(event_tx);

        let started = ToolCall::new(ToolCallId::from("tool-1"), "Run tests")
            .kind(ToolKind::Execute)
            .status(ToolCallStatus::InProgress);
        run_client_future(client.session_notification(SessionNotification::new(
            "session-1",
            SessionUpdate::ToolCall(started),
        )))
        .unwrap();
        let _ = event_rx.recv_timeout(StdDuration::from_millis(250));

        let update =
            ToolCallUpdate::new("tool-1", ToolCallUpdateFields::new()).meta(Meta::from_iter([(
                "terminal_output".to_string(),
                json!({ "data": "running tests\n" }),
            )]));
        run_client_future(client.session_notification(SessionNotification::new(
            "session-1",
            SessionUpdate::ToolCallUpdate(update),
        )))
        .unwrap();

        let event = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("tool activity event");
        let RpcOutput::Event { payload, .. } = event else {
            panic!("expected event");
        };
        assert_eq!(
            payload.get("summary").and_then(Value::as_str),
            Some("running tests\n")
        );
    }

    #[test]
    fn session_tool_call_status_meta_emits_status_event() {
        let (event_tx, event_rx) = mpsc::channel();
        let client = test_client(event_tx);

        let tool_call = ToolCall::new(ToolCallId::from("neverwrite:status:1"), "Review mode")
            .kind(ToolKind::Other)
            .status(ToolCallStatus::Completed)
            .meta(Meta::from_iter([
                (ACP_STATUS_EVENT_TYPE_KEY.to_string(), json!("status")),
                (ACP_STATUS_KIND_KEY.to_string(), json!("review_mode")),
                (ACP_STATUS_EMPHASIS_KEY.to_string(), json!("info")),
            ]));

        run_client_future(client.session_notification(SessionNotification::new(
            "session-1",
            SessionUpdate::ToolCall(tool_call),
        )))
        .unwrap();

        let event = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("status event");
        let RpcOutput::Event {
            event_name,
            payload,
        } = event
        else {
            panic!("expected event");
        };

        assert_eq!(event_name, AI_STATUS_EVENT);
        assert_eq!(
            payload.get("kind").and_then(Value::as_str),
            Some("review_mode")
        );
    }

    #[test]
    fn session_tool_call_suppresses_internal_drafting_status() {
        let (event_tx, event_rx) = mpsc::channel();
        let client = test_client(event_tx);

        let tool_call = ToolCall::new(
            ToolCallId::from("neverwrite:status:item:agent-msg-42"),
            "Drafting response",
        )
        .kind(ToolKind::Other)
        .status(ToolCallStatus::InProgress)
        .meta(Meta::from_iter([(
            ACP_STATUS_EVENT_TYPE_KEY.to_string(),
            json!("status"),
        )]));

        run_client_future(client.session_notification(SessionNotification::new(
            "session-1",
            SessionUpdate::ToolCall(tool_call),
        )))
        .unwrap();

        assert!(event_rx.recv_timeout(StdDuration::from_millis(50)).is_err());
    }

    #[test]
    fn session_tool_call_suppresses_internal_drafting_status_update_without_meta() {
        let (event_tx, event_rx) = mpsc::channel();
        let client = test_client(event_tx);

        let update = ToolCallUpdate::new(
            "neverwrite:status:item:agent-msg-42",
            ToolCallUpdateFields::new()
                .title("Drafting response")
                .status(ToolCallStatus::Completed),
        );

        run_client_future(client.session_notification(SessionNotification::new(
            "session-1",
            SessionUpdate::ToolCallUpdate(update),
        )))
        .unwrap();

        assert!(event_rx.recv_timeout(StdDuration::from_millis(50)).is_err());
    }

    #[test]
    fn session_tool_call_suppresses_internal_status_update_without_title_after_suppressed_start() {
        let (event_tx, event_rx) = mpsc::channel();
        let client = test_client(event_tx);

        run_client_future(client.session_notification(SessionNotification::new(
            "session-1",
            SessionUpdate::AgentMessageChunk(ContentChunk::new(ContentBlock::from(
                "Before status",
            ))),
        )))
        .unwrap();
        while event_rx.try_recv().is_ok() {}

        let tool_call = ToolCall::new(
            ToolCallId::from("neverwrite:status:item:agent-msg-42"),
            "Drafting response",
        )
        .kind(ToolKind::Other)
        .status(ToolCallStatus::InProgress)
        .meta(Meta::from_iter([(
            ACP_STATUS_EVENT_TYPE_KEY.to_string(),
            json!("status"),
        )]));

        run_client_future(client.session_notification(SessionNotification::new(
            "session-1",
            SessionUpdate::ToolCall(tool_call),
        )))
        .unwrap();
        assert!(event_rx.recv_timeout(StdDuration::from_millis(50)).is_err());
        assert!(client.has_active_text_message("session-1", MessageRole::Assistant));

        let update = ToolCallUpdate::new(
            "neverwrite:status:item:agent-msg-42",
            ToolCallUpdateFields::new().status(ToolCallStatus::Completed),
        );

        run_client_future(client.session_notification(SessionNotification::new(
            "session-1",
            SessionUpdate::ToolCallUpdate(update),
        )))
        .unwrap();

        assert!(event_rx.recv_timeout(StdDuration::from_millis(50)).is_err());
        assert!(client.has_active_text_message("session-1", MessageRole::Assistant));
    }

    #[test]
    fn session_tool_call_keeps_real_tool_with_suppressed_status_title() {
        let (event_tx, event_rx) = mpsc::channel();
        let client = test_client(event_tx);

        let tool_call = ToolCall::new(ToolCallId::from("normal-tool-1"), "Drafting response")
            .kind(ToolKind::Other)
            .status(ToolCallStatus::Completed);

        run_client_future(client.session_notification(SessionNotification::new(
            "session-1",
            SessionUpdate::ToolCall(tool_call),
        )))
        .unwrap();

        let event = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("tool activity event");
        let RpcOutput::Event {
            event_name,
            payload,
        } = event
        else {
            panic!("expected event");
        };

        assert_eq!(event_name, AI_TOOL_ACTIVITY_EVENT);
        assert_eq!(
            payload.get("tool_call_id").and_then(Value::as_str),
            Some("normal-tool-1")
        );
    }

    #[test]
    fn session_tool_call_closes_active_assistant_segment_without_finishing_turn() {
        let (event_tx, event_rx) = mpsc::channel();
        let client = test_client(event_tx);

        run_client_future(client.session_notification(SessionNotification::new(
            "session-1",
            SessionUpdate::AgentMessageChunk(ContentChunk::new(ContentBlock::from("Before tool"))),
        )))
        .unwrap();

        let RpcOutput::Event { payload, .. } = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("assistant message started event")
        else {
            panic!("expected event");
        };
        let first_message_id = payload
            .get("message_id")
            .and_then(Value::as_str)
            .expect("assistant message id")
            .to_string();
        let _ = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("assistant message delta event");

        run_client_future(
            client.session_notification(SessionNotification::new(
                "session-1",
                SessionUpdate::ToolCall(
                    ToolCall::new(ToolCallId::from("tool-1"), "Read file")
                        .kind(ToolKind::Read)
                        .status(ToolCallStatus::Completed),
                ),
            )),
        )
        .unwrap();

        let RpcOutput::Event {
            event_name,
            payload,
        } = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("assistant segment completed event")
        else {
            panic!("expected event");
        };
        assert_eq!(event_name, AI_MESSAGE_COMPLETED_EVENT);
        assert_eq!(
            payload.get("message_id").and_then(Value::as_str),
            Some(first_message_id.as_str())
        );
        assert_eq!(
            payload.get("turn_complete").and_then(Value::as_bool),
            Some(false)
        );

        let RpcOutput::Event { event_name, .. } = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("tool activity event")
        else {
            panic!("expected event");
        };
        assert_eq!(event_name, AI_TOOL_ACTIVITY_EVENT);

        run_client_future(client.session_notification(SessionNotification::new(
            "session-1",
            SessionUpdate::AgentMessageChunk(ContentChunk::new(ContentBlock::from("After tool"))),
        )))
        .unwrap();

        let RpcOutput::Event { payload, .. } = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("next assistant message started event")
        else {
            panic!("expected event");
        };
        let next_message_id = payload
            .get("message_id")
            .and_then(Value::as_str)
            .expect("next assistant message id");
        assert_ne!(next_message_id, first_message_id);
    }

    #[test]
    fn complete_assistant_turn_finishes_when_no_segment_is_active() {
        let (event_tx, event_rx) = mpsc::channel();
        let client = test_client(event_tx);

        let message_id = client.begin_message("session-1");
        let _ = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("assistant message started event");

        client.end_message_segment("session-1");
        let RpcOutput::Event {
            event_name,
            payload,
        } = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("assistant segment completed event")
        else {
            panic!("expected event");
        };
        assert_eq!(event_name, AI_MESSAGE_COMPLETED_EVENT);
        assert_eq!(
            payload.get("turn_complete").and_then(Value::as_bool),
            Some(false)
        );

        client.complete_assistant_turn("session-1", &message_id);
        let RpcOutput::Event {
            event_name,
            payload,
        } = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("turn completed event")
        else {
            panic!("expected event");
        };
        assert_eq!(event_name, AI_MESSAGE_COMPLETED_EVENT);
        assert_eq!(
            payload.get("message_id").and_then(Value::as_str),
            Some(message_id.as_str())
        );
        assert_eq!(
            payload.get("turn_complete").and_then(Value::as_bool),
            Some(true)
        );
    }

    #[test]
    fn session_tool_call_image_generation_meta_emits_image_event() {
        let (event_tx, event_rx) = mpsc::channel();
        let client = test_client(event_tx);

        let tool_call = ToolCall::new(ToolCallId::from("neverwrite:image:ig-1"), "Generated image")
            .kind(ToolKind::Other)
            .status(ToolCallStatus::Completed)
            .raw_input(json!({
                "status": "completed",
                "path": "/Users/test/.codex/generated_images/session/ig-1.png",
                "revised_prompt": "A tiny blue square",
                "result": "Zm9v",
            }))
            .meta(Meta::from_iter([(
                ACP_STATUS_EVENT_TYPE_KEY.to_string(),
                json!(ACP_IMAGE_GENERATION_EVENT_TYPE),
            )]));

        run_client_future(client.session_notification(SessionNotification::new(
            "session-1",
            SessionUpdate::ToolCall(tool_call),
        )))
        .unwrap();

        let event = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("image generation event");
        let RpcOutput::Event {
            event_name,
            payload,
        } = event
        else {
            panic!("expected event");
        };

        assert_eq!(event_name, AI_IMAGE_GENERATION_EVENT);
        assert_eq!(
            payload.get("image_id").and_then(Value::as_str),
            Some("neverwrite:image:ig-1")
        );
        assert_eq!(
            payload.get("mime_type").and_then(Value::as_str),
            Some("image/png")
        );
        assert_eq!(
            payload.get("revised_prompt").and_then(Value::as_str),
            Some("A tiny blue square")
        );
    }

    #[test]
    fn file_backed_image_preserves_file_id_without_base64_result() {
        let call = ToolCall::new("image-file", "Generated image")
            .status(ToolCallStatus::Completed)
            .meta(
                serde_json::from_value::<Meta>(json!({"neverwriteEventType": "image_generation"}))
                    .unwrap(),
            )
            .raw_input(json!({"status": "completed", "fileId": "file-123"}));
        let payload = map_image_generation_event("session-1", &call).unwrap();
        assert_eq!(payload.file_id.as_deref(), Some("file-123"));
        assert!(payload.result.is_none());
        assert!(payload.path.is_none());
    }

    #[test]
    fn abandoned_permission_cancels_only_its_session_and_tool_waiter() {
        for reason in ["elicitation_abandoned", "network_approval_resolved"] {
            let (event_tx, event_rx) = mpsc::channel();
            let client = test_client(event_tx);
            let mut receivers = Vec::new();
            for (id, session, tool) in [
                ("match", "session-1", "tool-1"),
                ("other-session", "session-2", "tool-1"),
                ("other-tool", "session-1", "tool-2"),
            ] {
                let (tx, rx) = oneshot::channel();
                client
                    .permission_waiters
                    .lock()
                    .unwrap()
                    .insert(id.into(), tx);
                client
                    .permission_request_tools
                    .lock()
                    .unwrap()
                    .by_request
                    .insert(id.into(), (session.into(), tool.into()));
                receivers.push(rx);
            }
            let update = ToolCallUpdate::new(
                "tool-1",
                ToolCallUpdateFields::new()
                    .status(ToolCallStatus::Failed)
                    .raw_output(json!({"reason": reason})),
            );
            client.cancel_abandoned_permission("session-1", &update);
            assert_eq!(
                receivers[0].try_recv().unwrap(),
                RequestPermissionOutcome::Cancelled
            );
            assert!(receivers[1].try_recv().is_err());
            assert!(receivers[2].try_recv().is_err());
            assert_eq!(client.permission_waiters.lock().unwrap().len(), 2);
            assert_eq!(
                client
                    .permission_request_tools
                    .lock()
                    .unwrap()
                    .by_request
                    .len(),
                2
            );
            let delayed =
                run_client_future(client.request_permission(RequestPermissionRequest::new(
                    "session-1",
                    ToolCallUpdate::new(
                        "tool-1",
                        ToolCallUpdateFields::new().title("Delayed approval"),
                    ),
                    Vec::new(),
                )))
                .unwrap();
            assert_eq!(delayed.outcome, RequestPermissionOutcome::Cancelled);
            assert!(
                event_rx.try_recv().is_err(),
                "an abandoned request cannot reopen the permission UI"
            );
        }
    }

    #[test]
    fn legacy_image_generation_status_meta_emits_image_event() {
        let (event_tx, event_rx) = mpsc::channel();
        let client = test_client(event_tx);

        let tool_call = ToolCall::new(
            ToolCallId::from("neverwrite:status:item:ig-legacy"),
            "Generating image",
        )
        .kind(ToolKind::Other)
        .status(ToolCallStatus::Completed)
        .content(vec![ToolCallContent::Content(Content::new(
            "/Users/test/.codex/generated_images/session/ig-legacy.png",
        ))])
        .meta(Meta::from_iter([
            (ACP_STATUS_EVENT_TYPE_KEY.to_string(), json!("status")),
            (ACP_STATUS_KIND_KEY.to_string(), json!("item_activity")),
            (ACP_STATUS_EMPHASIS_KEY.to_string(), json!("neutral")),
        ]));

        run_client_future(client.session_notification(SessionNotification::new(
            "session-1",
            SessionUpdate::ToolCall(tool_call),
        )))
        .unwrap();

        let event = event_rx
            .recv_timeout(StdDuration::from_millis(250))
            .expect("image generation event");
        let RpcOutput::Event {
            event_name,
            payload,
        } = event
        else {
            panic!("expected event");
        };

        assert_eq!(event_name, AI_IMAGE_GENERATION_EVENT);
        assert_eq!(
            payload.get("image_id").and_then(Value::as_str),
            Some("neverwrite:status:item:ig-legacy")
        );
        assert_eq!(
            payload.get("path").and_then(Value::as_str),
            Some("/Users/test/.codex/generated_images/session/ig-legacy.png")
        );
        assert_eq!(
            payload.get("title").and_then(Value::as_str),
            Some("Generated image")
        );
    }

    #[test]
    fn matched_ask_rule_permission_decisions_continue_or_cancel() {
        for (request_id, option_id, expected) in [
            (
                "matched-ask-allow",
                Some("allow".to_string()),
                RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new("allow")),
            ),
            (
                "matched-ask-cancel",
                None,
                RequestPermissionOutcome::Cancelled,
            ),
        ] {
            let permission_waiters = Arc::new(Mutex::new(HashMap::new()));
            let (sender, mut receiver) = oneshot::channel();
            permission_waiters
                .lock()
                .unwrap()
                .insert(request_id.to_string(), sender);

            assert!(matches!(
                receiver.try_recv(),
                Err(tokio::sync::oneshot::error::TryRecvError::Empty)
            ));
            resolve_permission_waiter(&permission_waiters, request_id, option_id)
                .expect("permission decision should resolve the pending request");

            let outcome = run_client_future(async move { receiver.await.unwrap() });
            assert_eq!(outcome, expected);
            assert!(permission_waiters.lock().unwrap().is_empty());
        }
    }

    #[test]
    fn permission_request_emits_tool_activity_and_permission_diffs() {
        let (event_tx, event_rx) = mpsc::channel();
        let client = test_client(event_tx);
        let temp = tempfile::tempdir().unwrap();
        fs::write(temp.path().join("note.md"), "before").unwrap();
        client
            .tool_diffs
            .register_session_cwd("session-1", temp.path().to_path_buf());

        let waiters = client.permission_waiters.clone();
        let event_thread = std::thread::spawn(move || {
            let mut saw_tool_activity_diffs = false;
            let mut saw_permission_diffs = false;
            let mut request_id = None;

            for _ in 0..2 {
                let event = event_rx
                    .recv_timeout(StdDuration::from_secs(1))
                    .expect("permission events");
                let RpcOutput::Event {
                    event_name,
                    payload,
                } = event
                else {
                    continue;
                };

                let has_diffs = payload
                    .get("diffs")
                    .and_then(Value::as_array)
                    .map(|diffs| !diffs.is_empty())
                    .unwrap_or(false);
                if event_name == AI_TOOL_ACTIVITY_EVENT {
                    saw_tool_activity_diffs = has_diffs;
                }
                if event_name == AI_PERMISSION_REQUEST_EVENT {
                    saw_permission_diffs = has_diffs;
                    request_id = payload
                        .get("request_id")
                        .and_then(Value::as_str)
                        .map(ToString::to_string);
                }
            }

            let request_id = request_id.expect("permission request id");
            let sender = waiters
                .lock()
                .unwrap()
                .remove(&request_id)
                .expect("permission waiter");
            sender.send(RequestPermissionOutcome::Cancelled).unwrap();
            (saw_tool_activity_diffs, saw_permission_diffs)
        });

        let request = RequestPermissionRequest::new(
            "session-1",
            ToolCallUpdate::new(
                "tool-1",
                ToolCallUpdateFields::new()
                    .title("Write note.md".to_string())
                    .kind(ToolKind::Edit)
                    .status(ToolCallStatus::Pending)
                    .raw_input(json!({
                        "file_path": "note.md",
                        "content": "after",
                    })),
            ),
            vec![PermissionOption::new(
                "allow",
                "Allow",
                PermissionOptionKind::AllowOnce,
            )],
        );
        run_client_future(client.request_permission(request)).unwrap();

        let (saw_tool_activity_diffs, saw_permission_diffs) = event_thread.join().unwrap();
        assert!(saw_tool_activity_diffs);
        assert!(saw_permission_diffs);
    }

    #[test]
    fn permission_request_closes_active_assistant_segment_before_timeline_events() {
        let (event_tx, event_rx) = mpsc::channel();
        let client = test_client(event_tx);

        run_client_future(client.session_notification(SessionNotification::new(
            "session-1",
            SessionUpdate::AgentMessageChunk(ContentChunk::new(ContentBlock::from(
                "Before permission",
            ))),
        )))
        .unwrap();
        while event_rx.try_recv().is_ok() {}

        let waiters = client.permission_waiters.clone();
        let event_thread = std::thread::spawn(move || {
            let mut event_names = Vec::new();
            let mut completed_turn_complete = None;
            let mut request_id = None;

            for _ in 0..3 {
                let event = event_rx
                    .recv_timeout(StdDuration::from_secs(1))
                    .expect("permission timeline event");
                let RpcOutput::Event {
                    event_name,
                    payload,
                } = event
                else {
                    continue;
                };

                if event_name == AI_MESSAGE_COMPLETED_EVENT {
                    completed_turn_complete = payload.get("turn_complete").and_then(Value::as_bool);
                }
                if event_name == AI_PERMISSION_REQUEST_EVENT {
                    request_id = payload
                        .get("request_id")
                        .and_then(Value::as_str)
                        .map(ToString::to_string);
                }
                event_names.push(event_name);
            }

            let request_id = request_id.expect("permission request id");
            let sender = waiters
                .lock()
                .unwrap()
                .remove(&request_id)
                .expect("permission waiter");
            sender.send(RequestPermissionOutcome::Cancelled).unwrap();

            (event_names, completed_turn_complete)
        });

        let request = RequestPermissionRequest::new(
            "session-1",
            ToolCallUpdate::new(
                "tool-1",
                ToolCallUpdateFields::new()
                    .title("Write note.md".to_string())
                    .kind(ToolKind::Edit)
                    .status(ToolCallStatus::Pending),
            ),
            vec![PermissionOption::new(
                "allow",
                "Allow",
                PermissionOptionKind::AllowOnce,
            )],
        );
        run_client_future(client.request_permission(request)).unwrap();

        let (event_names, completed_turn_complete) = event_thread.join().unwrap();
        assert_eq!(
            event_names,
            vec![
                AI_MESSAGE_COMPLETED_EVENT,
                AI_TOOL_ACTIVITY_EVENT,
                AI_PERMISSION_REQUEST_EVENT,
            ]
        );
        assert_eq!(completed_turn_complete, Some(false));
        assert!(!client.has_active_text_message("session-1", MessageRole::Assistant));
    }

    #[test]
    fn auth_terminal_launch_config_uses_selected_claude_method() {
        let current_exe = std::env::current_exe().unwrap();
        let setup = RuntimeSetupState {
            custom_binary_path: Some(current_exe.display().to_string()),
            ..RuntimeSetupState::default()
        };

        let config = auth_terminal_launch_config(
            CLAUDE_RUNTIME_ID,
            "console-login",
            &setup,
            std::env::current_dir().unwrap(),
        )
        .unwrap();

        assert_eq!(
            config.args,
            vec![
                "--cli".to_string(),
                "auth".to_string(),
                "login".to_string(),
                "--console".to_string()
            ]
        );
        assert_eq!(config.display_name, "Anthropic Console Login");
    }

    #[test]
    fn claude_auth_methods_match_local_environment_contract() {
        let method_ids = claude_auth_method_ids_for_environment(false);
        assert_eq!(
            method_ids,
            vec![
                "claude-ai-login",
                "console-login",
                "anthropic-api-key",
                "gateway",
                "gateway-bedrock"
            ]
        );

        let methods = claude_auth_methods_for_environment(false)
            .into_iter()
            .map(|method| method.id)
            .collect::<Vec<_>>();
        assert_eq!(methods, method_ids);
    }

    #[test]
    fn claude_auth_methods_match_remote_environment_contract() {
        let method_ids = claude_auth_method_ids_for_environment(true);
        assert_eq!(
            method_ids,
            vec![
                "claude-login",
                "anthropic-api-key",
                "gateway",
                "gateway-bedrock"
            ]
        );

        let methods = claude_auth_methods_for_environment(true)
            .into_iter()
            .map(|method| method.id)
            .collect::<Vec<_>>();
        assert_eq!(methods, method_ids);
    }

    #[test]
    fn detects_persisted_claude_credentials_for_environment() {
        let temp = tempfile::tempdir().unwrap();
        fs::write(temp.path().join(".claude.json"), "{}").unwrap();

        assert_eq!(
            persisted_cli_auth_method_for_home(CLAUDE_RUNTIME_ID, temp.path(), false),
            Some("claude-ai-login".to_string())
        );
        assert_eq!(
            persisted_cli_auth_method_for_home(CLAUDE_RUNTIME_ID, temp.path(), true),
            Some("claude-login".to_string())
        );
    }

    #[test]
    fn detects_persisted_codex_chatgpt_credentials() {
        let temp = tempfile::tempdir().unwrap();
        let codex_dir = temp.path().join(".codex");
        fs::create_dir_all(&codex_dir).unwrap();
        fs::write(codex_dir.join("auth.json"), "{}").unwrap();

        assert_eq!(
            persisted_cli_auth_method_for_home(CODEX_RUNTIME_ID, temp.path(), false),
            Some("chatgpt".to_string())
        );
    }

    #[test]
    fn detects_persisted_kilo_credentials() {
        let temp = tempfile::tempdir().unwrap();
        let kilo_dir = temp.path().join(".local").join("share").join("kilo");
        fs::create_dir_all(&kilo_dir).unwrap();
        fs::write(kilo_dir.join("auth.json"), "{}").unwrap();

        assert_eq!(
            persisted_cli_auth_method_for_home(KILO_RUNTIME_ID, temp.path(), false),
            Some("kilo-login".to_string())
        );
    }

    #[test]
    fn detects_active_persisted_opencode_credentials() {
        let temp = tempfile::tempdir().unwrap();
        let opencode_dir = temp.path().join(".local").join("share").join("opencode");
        fs::create_dir_all(&opencode_dir).unwrap();
        fs::write(
            opencode_dir.join("auth.json"),
            r#"{"openai":{"token":"redacted"}}"#,
        )
        .unwrap();

        assert_eq!(
            persisted_cli_auth_method_for_home(OPENCODE_RUNTIME_ID, temp.path(), false),
            Some("opencode-login".to_string())
        );
    }

    #[test]
    fn detects_active_persisted_grok_credentials() {
        let temp = tempfile::tempdir().unwrap();
        let auth_file = temp.path().join(".grok").join("auth.json");
        fs::create_dir_all(auth_file.parent().unwrap()).unwrap();
        fs::write(
            &auth_file,
            r#"{"https://accounts.x.ai/sign-in":{"key":"redacted"}}"#,
        )
        .unwrap();

        assert_eq!(
            persisted_cli_auth_method_for_home(GROK_RUNTIME_ID, temp.path(), false),
            Some("grok-login".to_string())
        );
    }

    #[test]
    fn grok_login_auth_store_detects_non_empty_files() {
        let temp = tempfile::tempdir().unwrap();
        let auth_file = temp.path().join(".grok").join("auth.json");
        fs::create_dir_all(auth_file.parent().unwrap()).unwrap();
        fs::write(&auth_file, r#"{"token":"redacted"}"#).unwrap();

        assert!(active_grok_auth_file_exists(temp.path(), None));
        assert_eq!(
            persisted_cli_auth_method_for_home(GROK_RUNTIME_ID, temp.path(), false),
            Some("grok-login".to_string())
        );
    }

    #[test]
    fn ignores_inactive_or_invalid_opencode_credentials() {
        let temp = tempfile::tempdir().unwrap();
        let auth_file = temp
            .path()
            .join(".local")
            .join("share")
            .join("opencode")
            .join("auth.json");
        fs::create_dir_all(auth_file.parent().unwrap()).unwrap();

        for raw in ["", "{}", "[]", "not-json"] {
            fs::write(&auth_file, raw).unwrap();
            assert_eq!(
                persisted_cli_auth_method_for_home(OPENCODE_RUNTIME_ID, temp.path(), false),
                None,
                "{raw:?} should not count as active OpenCode auth"
            );
        }
    }

    #[test]
    fn ignores_empty_persisted_grok_credentials() {
        let temp = tempfile::tempdir().unwrap();
        let auth_file = temp.path().join(".grok").join("auth.json");
        fs::create_dir_all(auth_file.parent().unwrap()).unwrap();
        fs::write(&auth_file, "").unwrap();

        assert_eq!(
            persisted_cli_auth_method_for_home(GROK_RUNTIME_ID, temp.path(), false),
            None
        );
    }

    #[test]
    fn opencode_auth_invalidation_blocks_stale_auth_store() {
        let temp = tempfile::tempdir().unwrap();
        let auth_file = temp
            .path()
            .join(".local")
            .join("share")
            .join("opencode")
            .join("auth.json");
        fs::create_dir_all(auth_file.parent().unwrap()).unwrap();
        fs::write(&auth_file, r#"[{"provider":"openai"}]"#).unwrap();
        let modified_at_ms = fs::metadata(&auth_file)
            .unwrap()
            .modified()
            .ok()
            .and_then(system_time_epoch_ms)
            .unwrap();

        assert_eq!(
            persisted_cli_auth_method_for_home_with_invalidated_at(
                OPENCODE_RUNTIME_ID,
                temp.path(),
                false,
                Some(modified_at_ms),
            ),
            None
        );
        assert_eq!(
            persisted_cli_auth_method_for_home_with_invalidated_at(
                OPENCODE_RUNTIME_ID,
                temp.path(),
                false,
                Some(modified_at_ms.saturating_sub(1)),
            ),
            Some("opencode-login".to_string())
        );
    }

    #[test]
    fn grok_auth_invalidation_blocks_stale_auth_store() {
        let temp = tempfile::tempdir().unwrap();
        let auth_file = temp.path().join(".grok").join("auth.json");
        fs::create_dir_all(auth_file.parent().unwrap()).unwrap();
        fs::write(&auth_file, r#"{"token":"redacted"}"#).unwrap();
        let modified_at_ms = fs::metadata(&auth_file)
            .unwrap()
            .modified()
            .ok()
            .and_then(system_time_epoch_ms)
            .unwrap();

        assert_eq!(
            persisted_cli_auth_method_for_home_with_invalidated_at(
                GROK_RUNTIME_ID,
                temp.path(),
                false,
                Some(modified_at_ms),
            ),
            None
        );
        assert_eq!(
            persisted_cli_auth_method_for_home_with_invalidated_at(
                GROK_RUNTIME_ID,
                temp.path(),
                false,
                Some(modified_at_ms.saturating_sub(1)),
            ),
            Some("grok-login".to_string())
        );
    }

    #[test]
    fn grok_login_respects_auth_invalidated_at_ms() {
        let temp = tempfile::tempdir().unwrap();
        let auth_file = temp.path().join(".grok").join("auth.json");
        fs::create_dir_all(auth_file.parent().unwrap()).unwrap();
        fs::write(&auth_file, r#"{"token":"redacted"}"#).unwrap();
        let modified_at_ms = fs::metadata(&auth_file)
            .unwrap()
            .modified()
            .ok()
            .and_then(system_time_epoch_ms)
            .unwrap();

        assert!(!active_grok_auth_file_exists(
            temp.path(),
            Some(modified_at_ms)
        ));
        assert!(active_grok_auth_file_exists(
            temp.path(),
            Some(modified_at_ms.saturating_sub(1))
        ));
    }

    #[test]
    fn inherited_kilo_login_does_not_satisfy_selected_kilo_api_key() {
        let current_exe = std::env::current_exe().unwrap();
        let setup = RuntimeSetupState {
            custom_binary_path: Some(current_exe.display().to_string()),
            auth_method: Some("kilo-api-key".to_string()),
            auth_ready: false,
            ..RuntimeSetupState::default()
        };

        let status = setup_status_for_with_inherited_auth(
            KILO_RUNTIME_ID,
            setup,
            Some("kilo-login".to_string()),
        )
        .expect("setup status should resolve");

        assert_eq!(
            status.auth_method.as_deref(),
            Some("kilo-api-key"),
            "status should preserve the selected method"
        );
        assert!(
            !status.auth_ready,
            "Kilo CLI login must not make Kilo API key auth look ready"
        );
        assert!(status.onboarding_required);
    }

    #[test]
    fn ignores_empty_persisted_kilo_credentials() {
        let temp = tempfile::tempdir().unwrap();
        let kilo_dir = temp.path().join(".local").join("share").join("kilo");
        fs::create_dir_all(&kilo_dir).unwrap();
        fs::write(kilo_dir.join("auth.json"), "").unwrap();

        assert_eq!(
            persisted_cli_auth_method_for_home(KILO_RUNTIME_ID, temp.path(), false),
            None
        );
    }

    #[test]
    fn auth_terminal_launch_config_does_not_use_acp_args_for_login() {
        let current_exe = std::env::current_exe().unwrap();
        let setup = RuntimeSetupState {
            custom_binary_path: Some(current_exe.display().to_string()),
            ..RuntimeSetupState::default()
        };

        let config = auth_terminal_launch_config(
            KILO_RUNTIME_ID,
            "kilo-login",
            &setup,
            std::env::current_dir().unwrap(),
        )
        .unwrap();

        assert_eq!(config.args, vec!["auth".to_string(), "login".to_string()]);
        assert_eq!(config.display_name, "Kilo Login");
    }

    #[test]
    fn auth_terminal_launch_config_uses_opencode_login_command() {
        let current_exe = std::env::current_exe().unwrap();
        let setup = RuntimeSetupState {
            custom_binary_path: Some(current_exe.display().to_string()),
            ..RuntimeSetupState::default()
        };

        let config = auth_terminal_launch_config(
            OPENCODE_RUNTIME_ID,
            "opencode-login",
            &setup,
            std::env::current_dir().unwrap(),
        )
        .unwrap();

        assert_eq!(config.args, vec!["auth".to_string(), "login".to_string()]);
        assert_eq!(config.display_name, "OpenCode Login");
    }

    #[test]
    fn auth_terminal_launch_config_uses_grok_login_command() {
        let current_exe = std::env::current_exe().unwrap();
        let setup = RuntimeSetupState {
            custom_binary_path: Some(current_exe.display().to_string()),
            ..RuntimeSetupState::default()
        };

        let config = auth_terminal_launch_config(
            GROK_RUNTIME_ID,
            "grok-login",
            &setup,
            std::env::current_dir().unwrap(),
        )
        .unwrap();

        assert_eq!(default_terminal_auth_method(GROK_RUNTIME_ID), "grok-login");
        assert_eq!(config.args, vec!["login".to_string()]);
        assert_eq!(config.display_name, "Grok Login");
    }

    #[test]
    fn auth_terminal_launch_config_starts_grok_login() {
        let current_exe = std::env::current_exe().unwrap();
        let setup = RuntimeSetupState {
            custom_binary_path: Some(current_exe.display().to_string()),
            ..RuntimeSetupState::default()
        };

        let config = auth_terminal_launch_config(
            GROK_RUNTIME_ID,
            "grok-login",
            &setup,
            std::env::current_dir().unwrap(),
        )
        .unwrap();

        assert_eq!(config.program, current_exe);
        assert_eq!(config.args, vec!["login".to_string()]);
        assert_eq!(config.display_name, "Grok Login");
    }

    #[test]
    fn opencode_auth_terminal_success_output_is_detected_before_exit() {
        assert!(auth_terminal_output_indicates_success(
            OPENCODE_RUNTIME_ID,
            "OpenCode login successful"
        ));
        assert!(!auth_terminal_output_indicates_success(
            OPENCODE_RUNTIME_ID,
            "OpenCode login required"
        ));
    }

    #[test]
    fn grok_auth_terminal_success_output_is_detected_before_exit() {
        assert!(auth_terminal_output_indicates_success(
            GROK_RUNTIME_ID,
            "Grok login successful"
        ));
        assert!(!auth_terminal_output_indicates_success(
            GROK_RUNTIME_ID,
            "Grok login required"
        ));
    }

    #[test]
    fn runtime_secret_store_mode_requires_explicit_memory_value() {
        assert_eq!(
            runtime_secret_store_mode_from_env(Some("memory")),
            RuntimeSecretStoreMode::InMemory
        );
        assert_eq!(
            runtime_secret_store_mode_from_env(Some(" memory ")),
            RuntimeSecretStoreMode::InMemory
        );
        assert_eq!(
            runtime_secret_store_mode_from_env(None),
            RuntimeSecretStoreMode::OsKeyring
        );
        assert_eq!(
            runtime_secret_store_mode_from_env(Some("")),
            RuntimeSecretStoreMode::OsKeyring
        );
        assert_eq!(
            runtime_secret_store_mode_from_env(Some("plaintext")),
            RuntimeSecretStoreMode::OsKeyring
        );
    }

    #[test]
    fn runtime_secret_service_preserves_release_default_and_accepts_dev_namespace() {
        assert_eq!(
            runtime_secret_service_name(None),
            "NeverWrite AI Provider Secrets"
        );
        assert_eq!(
            runtime_secret_service_name(Some("")),
            "NeverWrite AI Provider Secrets"
        );
        assert_eq!(
            runtime_secret_service_name(Some(" NeverWrite Dev AI Provider Secrets ")),
            "NeverWrite Dev AI Provider Secrets"
        );
        assert_ne!(
            runtime_secret_service_name(None),
            runtime_secret_service_name(Some("NeverWrite Dev AI Provider Secrets"))
        );
    }

    #[test]
    fn kilo_api_key_setup_persists_across_native_ai_instances() {
        let temp = tempfile::tempdir().unwrap();
        let store_path = temp.path().join("runtime-setup.json");
        let secrets = Arc::new(InMemoryRuntimeSecretStore::default());
        let native_ai = test_native_ai_with_secret_store(store_path.clone(), secrets.clone());
        let current_exe = std::env::current_exe().unwrap();

        native_ai
            .update_setup(&json!({
                "runtime_id": KILO_RUNTIME_ID,
                "input": {
                    "custom_binary_path": current_exe,
                    "kilo_api_key": {
                        "action": "set",
                        "value": "kilo-test-secret",
                    },
                },
            }))
            .unwrap();

        let encoded = fs::read_to_string(&store_path).unwrap();
        assert!(!encoded.contains("kilo-test-secret"));
        assert!(encoded.contains("KILO_API_KEY"));

        let rehydrated_native_ai = test_native_ai_with_secret_store(store_path, secrets);
        let status = rehydrated_native_ai
            .get_setup_status(&json!({ "runtime_id": KILO_RUNTIME_ID }))
            .unwrap();

        assert_eq!(
            status.get("auth_ready").and_then(Value::as_bool),
            Some(true)
        );
        assert_eq!(
            status.get("auth_method").and_then(Value::as_str),
            Some("kilo-api-key")
        );
        assert!(!status.to_string().contains("kilo-test-secret"));
    }

    #[test]
    fn grok_xai_api_key_setup_persists_across_native_ai_instances() {
        let temp = tempfile::tempdir().unwrap();
        let store_path = temp.path().join("runtime-setup.json");
        let secrets = Arc::new(InMemoryRuntimeSecretStore::default());
        let native_ai = test_native_ai_with_secret_store(store_path.clone(), secrets.clone());
        let current_exe = std::env::current_exe().unwrap();

        let status = native_ai
            .update_setup(&json!({
                "runtime_id": GROK_RUNTIME_ID,
                "input": {
                    "custom_binary_path": current_exe,
                    "xai_api_key": {
                        "action": "set",
                        "value": "xai-test-secret",
                    },
                },
            }))
            .unwrap();

        assert_eq!(
            status.get("auth_ready").and_then(Value::as_bool),
            Some(true)
        );
        assert_eq!(
            status.get("auth_method").and_then(Value::as_str),
            Some("xai-api-key")
        );

        let encoded = fs::read_to_string(&store_path).unwrap();
        assert!(!encoded.contains("xai-test-secret"));
        assert!(encoded.contains("XAI_API_KEY"));

        let rehydrated_native_ai = test_native_ai_with_secret_store(store_path, secrets);
        let status = rehydrated_native_ai
            .get_setup_status(&json!({ "runtime_id": GROK_RUNTIME_ID }))
            .unwrap();

        assert_eq!(
            status.get("auth_ready").and_then(Value::as_bool),
            Some(true)
        );
        assert_eq!(
            status.get("auth_method").and_then(Value::as_str),
            Some("xai-api-key")
        );
        assert!(!status.to_string().contains("xai-test-secret"));
    }

    #[test]
    fn grok_xai_api_key_is_secret_keyring_value() {
        let _guard = ENV_TEST_LOCK.lock().unwrap();
        let previous = std::env::var_os("XAI_API_KEY");
        std::env::remove_var("XAI_API_KEY");

        let temp = tempfile::tempdir().unwrap();
        let store_path = temp.path().join("runtime-setup.json");
        let secrets = Arc::new(FailableRuntimeSecretStore::default());
        let native_ai = test_native_ai_with_secret_store(store_path.clone(), secrets.clone());
        let current_exe = std::env::current_exe().unwrap();

        native_ai
            .update_setup(&json!({
                "runtime_id": GROK_RUNTIME_ID,
                "input": {
                    "custom_binary_path": current_exe,
                    "xai_api_key": {
                        "action": "set",
                        "value": "xai-keyring-secret",
                    },
                },
            }))
            .unwrap();

        match previous {
            Some(value) => std::env::set_var("XAI_API_KEY", value),
            None => std::env::remove_var("XAI_API_KEY"),
        }

        let encoded = fs::read_to_string(&store_path).unwrap();
        assert!(encoded.contains("XAI_API_KEY"));
        assert!(!encoded.contains("xai-keyring-secret"));
        assert_eq!(
            secrets.stored_secret(GROK_RUNTIME_ID, "XAI_API_KEY"),
            Some("xai-keyring-secret".to_string())
        );
    }

    #[test]
    fn grok_auth_error_detector_matches_cli_auth_failures() {
        for error in [
            "Please run grok login to continue",
            "set XAI_API_KEY before starting",
            "authentication required",
            "auth_required",
            "Unauthorized request",
            "HTTP 401",
            "invalid api key",
            "cached_token is expired",
        ] {
            assert!(is_grok_auth_error(error), "{error:?} should be detected");
        }

        assert!(!is_grok_auth_error("model does not support that option"));
    }

    #[test]
    fn claude_auth_status_parser_uses_the_cli_logged_in_flag() {
        assert_eq!(
            parse_claude_auth_status(br#"{"loggedIn":true,"authMethod":"claude.ai"}"#),
            Some(true)
        );
        assert_eq!(
            parse_claude_auth_status(br#"{"loggedIn":false,"authMethod":"none"}"#),
            Some(false)
        );
        assert_eq!(parse_claude_auth_status(b"not-json"), None);
    }

    #[cfg(unix)]
    #[test]
    fn claude_auth_probe_uses_the_effective_binary_and_caches_its_result() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let executable = temp.path().join("custom-claude-acp");
        let marker = temp.path().join("probe-count");
        fs::write(
            &executable,
            "#!/bin/sh\nprintf x >> \"$NEVERWRITE_AUTH_PROBE_MARKER\"\nprintf '{\"loggedIn\":%s}' \"$NEVERWRITE_AUTH_PROBE_RESULT\"\n",
        )
        .unwrap();
        fs::set_permissions(&executable, fs::Permissions::from_mode(0o755)).unwrap();
        let mut setup = RuntimeSetupState {
            custom_binary_path: Some(executable.display().to_string()),
            env: HashMap::from([
                (
                    "NEVERWRITE_AUTH_PROBE_MARKER".to_string(),
                    marker.display().to_string(),
                ),
                (
                    "NEVERWRITE_AUTH_PROBE_RESULT".to_string(),
                    "true".to_string(),
                ),
            ]),
            ..RuntimeSetupState::default()
        };

        assert_eq!(claude_cli_auth_ready(&setup), Some(true));
        assert_eq!(claude_cli_auth_ready(&setup), Some(true));
        assert_eq!(fs::read_to_string(&marker).unwrap(), "x");

        setup.env.insert(
            "NEVERWRITE_AUTH_PROBE_RESULT".to_string(),
            "false".to_string(),
        );
        assert_eq!(claude_cli_auth_ready(&setup), Some(false));
        assert_eq!(claude_cli_auth_ready(&setup), Some(false));
        assert_eq!(fs::read_to_string(&marker).unwrap(), "xx");
    }

    #[cfg(unix)]
    #[test]
    fn claude_auth_probe_terminates_a_hung_process_group() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let executable = temp.path().join("hanging-claude-acp");
        fs::write(&executable, "#!/bin/sh\nsleep 30\n").unwrap();
        fs::set_permissions(&executable, fs::Permissions::from_mode(0o755)).unwrap();
        let setup = RuntimeSetupState {
            custom_binary_path: Some(executable.display().to_string()),
            ..RuntimeSetupState::default()
        };
        let probe = resolve_claude_auth_probe(&setup).expect("custom probe should resolve");
        let started_at = Instant::now();

        assert_eq!(
            execute_claude_auth_probe(&probe, Duration::from_millis(50)),
            None
        );
        assert!(started_at.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn claude_auth_error_detector_matches_expired_oauth() {
        for error in [
            "Failed to authenticate: OAuth session expired and could not be refreshed",
            "authentication_failed",
            "authentication required",
            "auth_required",
            "Claude is not logged in",
        ] {
            assert!(is_claude_auth_error(error), "{error:?} should be detected");
        }

        assert!(!is_claude_auth_error("model does not support that option"));
    }

    #[test]
    fn claude_oauth_error_marks_subscription_login_invalidated() {
        let temp = tempfile::tempdir().unwrap();
        let store_path = temp.path().join("runtime-setup.json");
        let native_ai = test_native_ai_with_secret_store(
            store_path,
            Arc::new(InMemoryRuntimeSecretStore::default()),
        );
        let setup_at_start = RuntimeSetupState {
            auth_method: Some("claude-ai-login".to_string()),
            auth_ready: true,
            ..RuntimeSetupState::default()
        };
        native_ai
            .inner
            .lock()
            .unwrap()
            .setup
            .insert(CLAUDE_RUNTIME_ID.to_string(), setup_at_start.clone());

        native_ai
            .invalidate_auth_after_session_start_error(
                CLAUDE_RUNTIME_ID,
                &setup_at_start,
                "Failed to authenticate: OAuth session expired and could not be refreshed",
            )
            .unwrap();

        let setup = native_ai
            .inner
            .lock()
            .unwrap()
            .setup
            .get(CLAUDE_RUNTIME_ID)
            .cloned()
            .expect("Claude setup should remain");
        assert_eq!(setup.auth_method.as_deref(), Some("claude-ai-login"));
        assert!(!setup.auth_ready);
        assert!(setup.auth_invalidated_at_ms.is_some());
        assert_eq!(
            setup.message.as_deref(),
            Some(CLAUDE_LOGIN_INVALIDATED_MESSAGE)
        );

        let persisted_setup = native_ai
            .setup_store
            .load()
            .unwrap()
            .remove(CLAUDE_RUNTIME_ID)
            .expect("Claude setup should persist invalidated login");
        assert_eq!(
            persisted_setup.auth_method.as_deref(),
            Some("claude-ai-login")
        );
        assert!(persisted_setup.auth_invalidated_at_ms.is_some());
    }

    #[test]
    fn grok_login_auth_error_marks_external_auth_invalidated() {
        let _guard = ENV_TEST_LOCK.lock().unwrap();
        let previous = std::env::var_os("XAI_API_KEY");
        std::env::remove_var("XAI_API_KEY");

        let temp = tempfile::tempdir().unwrap();
        let store_path = temp.path().join("runtime-setup.json");
        let native_ai = test_native_ai_with_secret_store(
            store_path.clone(),
            Arc::new(InMemoryRuntimeSecretStore::default()),
        );
        let setup_at_start = RuntimeSetupState {
            auth_method: Some("grok-login".to_string()),
            auth_ready: true,
            ..RuntimeSetupState::default()
        };
        native_ai
            .inner
            .lock()
            .unwrap()
            .setup
            .insert(GROK_RUNTIME_ID.to_string(), setup_at_start.clone());

        native_ai
            .invalidate_auth_after_session_start_error(
                GROK_RUNTIME_ID,
                &setup_at_start,
                "cached_token unauthorized",
            )
            .unwrap();

        match previous {
            Some(value) => std::env::set_var("XAI_API_KEY", value),
            None => std::env::remove_var("XAI_API_KEY"),
        }

        let setup = native_ai
            .inner
            .lock()
            .unwrap()
            .setup
            .get(GROK_RUNTIME_ID)
            .cloned()
            .expect("Grok setup should remain");
        assert_eq!(setup.auth_method.as_deref(), Some("grok-login"));
        assert!(!setup.auth_ready);
        assert!(setup.auth_invalidated_at_ms.is_some());
        assert_eq!(
            setup.message.as_deref(),
            Some(GROK_LOGIN_INVALIDATED_MESSAGE)
        );

        let persisted_setup = native_ai
            .setup_store
            .load()
            .unwrap()
            .remove(GROK_RUNTIME_ID)
            .expect("Grok setup should persist invalidated login");
        assert_eq!(persisted_setup.auth_method.as_deref(), Some("grok-login"));
        assert!(persisted_setup.auth_invalidated_at_ms.is_some());
    }

    #[test]
    fn grok_stored_xai_key_auth_error_clears_local_secret() {
        let _guard = ENV_TEST_LOCK.lock().unwrap();
        let previous = std::env::var_os("XAI_API_KEY");
        std::env::remove_var("XAI_API_KEY");

        let temp = tempfile::tempdir().unwrap();
        let store_path = temp.path().join("runtime-setup.json");
        let secrets = Arc::new(FailableRuntimeSecretStore::default());
        let native_ai = test_native_ai_with_secret_store(store_path, secrets.clone());
        let current_exe = std::env::current_exe().unwrap();

        native_ai
            .update_setup(&json!({
                "runtime_id": GROK_RUNTIME_ID,
                "input": {
                    "custom_binary_path": current_exe,
                    "xai_api_key": {
                        "action": "set",
                        "value": "xai-stored-secret",
                    },
                },
            }))
            .unwrap();
        assert_eq!(
            secrets.stored_secret(GROK_RUNTIME_ID, "XAI_API_KEY"),
            Some("xai-stored-secret".to_string())
        );

        let setup_at_start = native_ai
            .inner
            .lock()
            .unwrap()
            .setup
            .get(GROK_RUNTIME_ID)
            .cloned()
            .expect("Grok setup should exist");
        native_ai
            .invalidate_auth_after_session_start_error(
                GROK_RUNTIME_ID,
                &setup_at_start,
                "401 invalid api key",
            )
            .unwrap();

        match previous {
            Some(value) => std::env::set_var("XAI_API_KEY", value),
            None => std::env::remove_var("XAI_API_KEY"),
        }

        assert_eq!(secrets.stored_secret(GROK_RUNTIME_ID, "XAI_API_KEY"), None);
        let setup = native_ai
            .inner
            .lock()
            .unwrap()
            .setup
            .get(GROK_RUNTIME_ID)
            .cloned()
            .expect("Grok setup should remain");
        assert_eq!(setup.auth_method, None);
        assert!(!setup.auth_ready);
        assert_eq!(
            setup.message.as_deref(),
            Some(GROK_STORED_XAI_API_KEY_INVALID_MESSAGE)
        );
    }

    #[test]
    fn grok_inherited_xai_key_auth_error_preserves_local_secret() {
        let _guard = ENV_TEST_LOCK.lock().unwrap();
        let previous = std::env::var_os("XAI_API_KEY");
        std::env::set_var("XAI_API_KEY", "xai-env-secret");

        let temp = tempfile::tempdir().unwrap();
        let store_path = temp.path().join("runtime-setup.json");
        let secrets = Arc::new(FailableRuntimeSecretStore::default());
        let native_ai = test_native_ai_with_secret_store(store_path, secrets.clone());
        let current_exe = std::env::current_exe().unwrap();

        native_ai
            .update_setup(&json!({
                "runtime_id": GROK_RUNTIME_ID,
                "input": {
                    "custom_binary_path": current_exe,
                    "xai_api_key": {
                        "action": "set",
                        "value": "xai-stored-secret",
                    },
                },
            }))
            .unwrap();

        let setup_at_start = native_ai
            .inner
            .lock()
            .unwrap()
            .setup
            .get(GROK_RUNTIME_ID)
            .cloned()
            .expect("Grok setup should exist");
        native_ai
            .invalidate_auth_after_session_start_error(
                GROK_RUNTIME_ID,
                &setup_at_start,
                "unauthorized",
            )
            .unwrap();

        let status = native_ai
            .get_setup_status(&json!({ "runtime_id": GROK_RUNTIME_ID }))
            .unwrap();

        match previous {
            Some(value) => std::env::set_var("XAI_API_KEY", value),
            None => std::env::remove_var("XAI_API_KEY"),
        }

        assert_eq!(
            secrets.stored_secret(GROK_RUNTIME_ID, "XAI_API_KEY"),
            Some("xai-stored-secret".to_string())
        );
        assert_eq!(
            status.get("auth_ready").and_then(Value::as_bool),
            Some(false)
        );
        assert_eq!(
            status.get("auth_method").and_then(Value::as_str),
            Some("xai-api-key")
        );
        assert_eq!(
            status.get("message").and_then(Value::as_str),
            Some(GROK_INHERITED_XAI_API_KEY_INVALID_MESSAGE)
        );
    }

    #[test]
    fn opencode_login_selection_persists_without_local_secret() {
        let temp = tempfile::tempdir().unwrap();
        let store_path = temp.path().join("runtime-setup.json");
        let store = RuntimeSetupStore::with_secret_store(
            store_path.clone(),
            Arc::new(InMemoryRuntimeSecretStore::default()),
        );
        let mut setup = HashMap::new();
        setup.insert(
            OPENCODE_RUNTIME_ID.to_string(),
            RuntimeSetupState {
                auth_method: Some("opencode-login".to_string()),
                auth_invalidated_at_ms: Some(123),
                ..RuntimeSetupState::default()
            },
        );

        store.save(&setup).unwrap();
        let encoded = fs::read_to_string(&store_path).unwrap();
        assert!(encoded.contains("opencode-login"));
        assert!(encoded.contains("auth_invalidated_at_ms"));

        let loaded = store.load().unwrap();
        let opencode = loaded
            .get(OPENCODE_RUNTIME_ID)
            .expect("OpenCode setup should reload");
        assert_eq!(opencode.auth_method.as_deref(), Some("opencode-login"));
        assert_eq!(opencode.auth_invalidated_at_ms, Some(123));
    }

    #[test]
    fn grok_login_selection_persists_without_local_secret() {
        let temp = tempfile::tempdir().unwrap();
        let store_path = temp.path().join("runtime-setup.json");
        let store = RuntimeSetupStore::with_secret_store(
            store_path.clone(),
            Arc::new(InMemoryRuntimeSecretStore::default()),
        );
        let mut setup = HashMap::new();
        setup.insert(
            GROK_RUNTIME_ID.to_string(),
            RuntimeSetupState {
                auth_method: Some("grok-login".to_string()),
                auth_invalidated_at_ms: Some(123),
                ..RuntimeSetupState::default()
            },
        );

        store.save(&setup).unwrap();
        let encoded = fs::read_to_string(&store_path).unwrap();
        assert!(encoded.contains("grok-login"));
        assert!(encoded.contains("auth_invalidated_at_ms"));

        let loaded = store.load().unwrap();
        let grok = loaded
            .get(GROK_RUNTIME_ID)
            .expect("Grok setup should reload");
        assert_eq!(grok.auth_method.as_deref(), Some("grok-login"));
        assert_eq!(grok.auth_invalidated_at_ms, Some(123));
    }

    #[test]
    fn opencode_pending_terminal_auth_preserves_disconnect_invalidation_until_verified() {
        let temp = tempfile::tempdir().unwrap();
        let store_path = temp.path().join("runtime-setup.json");
        let native_ai = test_native_ai_with_secret_store(
            store_path.clone(),
            Arc::new(InMemoryRuntimeSecretStore::default()),
        );

        native_ai
            .persist_auth_terminal_pending_setup(
                OPENCODE_RUNTIME_ID,
                "opencode-login",
                RuntimeSetupState {
                    auth_invalidated_at_ms: Some(123),
                    suppress_persisted_auth: true,
                    ..RuntimeSetupState::default()
                },
            )
            .unwrap();

        let opencode = native_ai
            .inner
            .lock()
            .unwrap()
            .setup
            .get(OPENCODE_RUNTIME_ID)
            .cloned()
            .expect("OpenCode setup should be pending");
        assert_eq!(opencode.auth_method.as_deref(), Some("opencode-login"));
        assert!(!opencode.auth_ready);
        assert_eq!(opencode.auth_invalidated_at_ms, Some(123));

        let encoded = fs::read_to_string(&store_path).unwrap();
        assert!(encoded.contains("auth_invalidated_at_ms"));

        mark_runtime_auth_verified(
            &native_ai.inner,
            Some(&native_ai.setup_store),
            OPENCODE_RUNTIME_ID,
            "opencode-login",
        );

        let loaded = native_ai.setup_store.load().unwrap();
        let verified = loaded
            .get(OPENCODE_RUNTIME_ID)
            .expect("OpenCode setup should persist verified method");
        assert_eq!(verified.auth_method.as_deref(), Some("opencode-login"));
        assert_eq!(verified.auth_invalidated_at_ms, None);
    }

    #[test]
    fn grok_pending_terminal_auth_preserves_disconnect_invalidation_until_verified() {
        let temp = tempfile::tempdir().unwrap();
        let store_path = temp.path().join("runtime-setup.json");
        let native_ai = test_native_ai_with_secret_store(
            store_path.clone(),
            Arc::new(InMemoryRuntimeSecretStore::default()),
        );

        native_ai
            .persist_auth_terminal_pending_setup(
                GROK_RUNTIME_ID,
                "grok-login",
                RuntimeSetupState {
                    auth_invalidated_at_ms: Some(123),
                    suppress_persisted_auth: true,
                    ..RuntimeSetupState::default()
                },
            )
            .unwrap();

        let grok = native_ai
            .inner
            .lock()
            .unwrap()
            .setup
            .get(GROK_RUNTIME_ID)
            .cloned()
            .expect("Grok setup should be pending");
        assert_eq!(grok.auth_method.as_deref(), Some("grok-login"));
        assert!(!grok.auth_ready);
        assert_eq!(grok.auth_invalidated_at_ms, Some(123));

        let encoded = fs::read_to_string(&store_path).unwrap();
        assert!(encoded.contains("auth_invalidated_at_ms"));

        mark_runtime_auth_verified(
            &native_ai.inner,
            Some(&native_ai.setup_store),
            GROK_RUNTIME_ID,
            "grok-login",
        );

        let loaded = native_ai.setup_store.load().unwrap();
        let verified = loaded
            .get(GROK_RUNTIME_ID)
            .expect("Grok setup should persist verified method");
        assert_eq!(verified.auth_method.as_deref(), Some("grok-login"));
        assert_eq!(verified.auth_invalidated_at_ms, None);
    }

    #[test]
    fn update_setup_secret_store_failure_does_not_commit_memory() {
        let temp = tempfile::tempdir().unwrap();
        let store_path = temp.path().join("runtime-setup.json");
        let secrets = Arc::new(FailableRuntimeSecretStore::default());
        secrets.fail_set(true);
        let native_ai = test_native_ai_with_secret_store(store_path, secrets);

        let error = native_ai
            .update_setup(&json!({
                "runtime_id": KILO_RUNTIME_ID,
                "input": {
                    "kilo_api_key": {
                        "action": "set",
                        "value": "kilo-new-secret",
                    },
                },
            }))
            .expect_err("secret store failure should reject setup update");

        assert!(error.contains("test set_secret failure"));
        assert!(!error.contains("kilo-new-secret"));
        let state = native_ai.inner.lock().unwrap();
        let setup = state
            .setup
            .get(KILO_RUNTIME_ID)
            .cloned()
            .unwrap_or_default();
        assert!(!setup.auth_ready);
        assert!(!setup.env.contains_key("KILO_API_KEY"));
    }

    #[test]
    fn legacy_plaintext_migration_failure_fails_closed_without_rewriting_file() {
        let temp = tempfile::tempdir().unwrap();
        let store_path = temp.path().join("runtime-setup.json");
        fs::write(
            &store_path,
            serde_json::to_string_pretty(&json!({
                "version": 1,
                "runtimes": {
                    KILO_RUNTIME_ID: {
                        "custom_binary_path": null,
                        "auth_method": "kilo-api-key",
                        "env": {
                            "KILO_API_KEY": "legacy-kilo-secret"
                        }
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();
        let original = fs::read_to_string(&store_path).unwrap();
        let secrets = Arc::new(FailableRuntimeSecretStore::default());
        secrets.fail_set(true);

        let native_ai = test_native_ai_with_secret_store(store_path.clone(), secrets);
        let status = native_ai
            .get_setup_status(&json!({ "runtime_id": KILO_RUNTIME_ID }))
            .unwrap();

        assert_eq!(
            status.get("auth_ready").and_then(Value::as_bool),
            Some(false)
        );
        assert_eq!(
            status.get("onboarding_required").and_then(Value::as_bool),
            Some(true)
        );
        let message = status
            .get("message")
            .and_then(Value::as_str)
            .expect("setup load failure should be visible");
        assert!(message.contains("Secure credential storage is unavailable"));
        assert!(!message.contains("legacy-kilo-secret"));
        assert_eq!(fs::read_to_string(&store_path).unwrap(), original);

        let update_error = native_ai
            .update_setup(&json!({
                "runtime_id": KILO_RUNTIME_ID,
                "input": {
                    "custom_binary_path": temp.path().join("fake-kilo")
                },
            }))
            .expect_err("updates should not rewrite setup while migration is failing");
        assert!(update_error.contains("Secure credential storage is unavailable"));
        assert!(!update_error.contains("legacy-kilo-secret"));
        assert_eq!(fs::read_to_string(&store_path).unwrap(), original);

        let logout_error = native_ai
            .logout(&json!({ "runtime_id": KILO_RUNTIME_ID }))
            .expect_err("logout should not rewrite setup while migration is failing");
        assert!(logout_error.contains("Secure credential storage is unavailable"));
        assert!(!logout_error.contains("legacy-kilo-secret"));
        assert_eq!(fs::read_to_string(&store_path).unwrap(), original);
    }

    #[test]
    fn persisted_runtime_setup_redacts_provider_secrets() {
        let temp = tempfile::tempdir().unwrap();
        let store_path = temp.path().join("runtime-setup.json");
        let secrets = Arc::new(InMemoryRuntimeSecretStore::default());
        let native_ai = test_native_ai_with_secret_store(store_path.clone(), secrets);

        native_ai
            .update_setup(&json!({
                "runtime_id": CODEX_RUNTIME_ID,
                "input": {
                    "openai_api_key": { "action": "set", "value": "openai-secret" },
                },
            }))
            .unwrap();
        native_ai
            .update_setup(&json!({
                "runtime_id": CLAUDE_RUNTIME_ID,
                "input": {
                    "anthropic_api_key": { "action": "set", "value": "claude-secret" },
                },
            }))
            .unwrap();
        native_ai
            .update_setup(&json!({
                "runtime_id": KILO_RUNTIME_ID,
                "input": {
                    "kilo_api_key": { "action": "set", "value": "kilo-secret" },
                },
            }))
            .unwrap();
        native_ai
            .update_setup(&json!({
                "runtime_id": GROK_RUNTIME_ID,
                "input": {
                    "xai_api_key": { "action": "set", "value": "xai-secret" },
                },
            }))
            .unwrap();

        let encoded = fs::read_to_string(&store_path).unwrap();
        assert!(!encoded.contains("openai-secret"));
        assert!(!encoded.contains("claude-secret"));
        assert!(!encoded.contains("kilo-secret"));
        assert!(!encoded.contains("xai-secret"));
        assert!(encoded.contains("\"secret_env_keys\""));
        assert!(encoded.contains("OPENAI_API_KEY"));
        assert!(encoded.contains("ANTHROPIC_API_KEY"));
        assert!(encoded.contains("KILO_API_KEY"));
        assert!(encoded.contains("XAI_API_KEY"));
    }

    #[test]
    fn claude_provider_routing_persists_non_secrets_and_rehydrates_keyring_headers() {
        let temp = tempfile::tempdir().unwrap();
        let store_path = temp.path().join("runtime-setup.json");
        let secrets = Arc::new(InMemoryRuntimeSecretStore::default());
        let store = RuntimeSetupStore::with_secret_store(store_path.clone(), secrets.clone());
        let routing = ClaudeProviderRouting::Vertex {
            base_url: "https://vertex.example".to_string(),
            project_id: "project-1".to_string(),
            region: "us-east5".to_string(),
        };
        let setup = RuntimeSetupState {
            claude_provider_routing: Some(routing.clone()),
            env: HashMap::from([(
                "ANTHROPIC_CUSTOM_HEADERS".to_string(),
                "authorization: Bearer provider-secret".to_string(),
            )]),
            ..RuntimeSetupState::default()
        };

        store
            .save(&HashMap::from([(CLAUDE_RUNTIME_ID.to_string(), setup)]))
            .expect("Claude provider routing should persist");

        let encoded = fs::read_to_string(&store_path).unwrap();
        assert!(encoded.contains("\"type\": \"vertex\""));
        assert!(encoded.contains("\"base_url\": \"https://vertex.example\""));
        assert!(encoded.contains("\"project_id\": \"project-1\""));
        assert!(encoded.contains("\"region\": \"us-east5\""));
        assert!(encoded.contains("ANTHROPIC_CUSTOM_HEADERS"));
        assert!(!encoded.contains("provider-secret"));
        assert_eq!(
            secrets
                .get_secret(CLAUDE_RUNTIME_ID, "ANTHROPIC_CUSTOM_HEADERS")
                .unwrap()
                .as_deref(),
            Some("authorization: Bearer provider-secret")
        );

        let loaded = store
            .load()
            .unwrap()
            .remove(CLAUDE_RUNTIME_ID)
            .expect("Claude setup should reload");
        assert_eq!(loaded.claude_provider_routing, Some(routing));
        assert_eq!(
            loaded
                .env
                .get("ANTHROPIC_CUSTOM_HEADERS")
                .map(String::as_str),
            Some("authorization: Bearer provider-secret")
        );
    }

    #[test]
    fn claude_provider_routing_loads_legacy_setups_without_rewriting_them() {
        let _guard = ENV_TEST_LOCK.lock().unwrap();
        let _anthropic_base_url = TestEnvVar::unset("ANTHROPIC_BASE_URL");
        let _bedrock_base_url = TestEnvVar::unset("ANTHROPIC_BEDROCK_BASE_URL");
        let _vertex_base_url = TestEnvVar::unset("ANTHROPIC_VERTEX_BASE_URL");
        let _vertex_project_id = TestEnvVar::unset("ANTHROPIC_VERTEX_PROJECT_ID");
        let _vertex_region = TestEnvVar::unset("CLOUD_ML_REGION");
        let cases = vec![
            (
                "default",
                json!({
                    "custom_binary_path": null,
                    "auth_method": null,
                    "env": {},
                    "secret_env_keys": []
                }),
                Vec::<(&str, &str)>::new(),
                ClaudeProviderRouting::Default,
                None,
                false,
            ),
            (
                "anthropic-api-key",
                json!({
                    "custom_binary_path": null,
                    "auth_method": "anthropic-api-key",
                    "env": {},
                    "secret_env_keys": ["ANTHROPIC_API_KEY"]
                }),
                vec![("ANTHROPIC_API_KEY", "api-key-secret")],
                ClaudeProviderRouting::Default,
                Some("anthropic-api-key"),
                true,
            ),
            (
                "custom-gateway",
                json!({
                    "custom_binary_path": null,
                    "auth_method": "gateway",
                    "env": {
                        "ANTHROPIC_BASE_URL": "https://gateway.example"
                    },
                    "secret_env_keys": ["ANTHROPIC_AUTH_TOKEN"]
                }),
                vec![("ANTHROPIC_AUTH_TOKEN", "gateway-secret")],
                ClaudeProviderRouting::Anthropic {
                    base_url: "https://gateway.example".to_string(),
                },
                Some("gateway"),
                true,
            ),
            (
                "bedrock-gateway",
                json!({
                    "custom_binary_path": null,
                    "auth_method": "gateway-bedrock",
                    "env": {
                        "ANTHROPIC_BEDROCK_BASE_URL": "https://bedrock.example",
                        "CLAUDE_CODE_USE_BEDROCK": "1"
                    },
                    "secret_env_keys": ["ANTHROPIC_CUSTOM_HEADERS"]
                }),
                vec![("ANTHROPIC_CUSTOM_HEADERS", "x-api-key: bedrock-secret")],
                ClaudeProviderRouting::Bedrock {
                    base_url: "https://bedrock.example".to_string(),
                },
                Some("gateway-bedrock"),
                true,
            ),
        ];

        for (name, persisted_setup, stored_secrets, expected_routing, expected_auth, auth_ready) in
            cases
        {
            let temp = tempfile::tempdir().unwrap();
            let store_path = temp.path().join(format!("{name}.json"));
            let secrets = Arc::new(InMemoryRuntimeSecretStore::default());
            for (key, value) in stored_secrets {
                secrets.set_secret(CLAUDE_RUNTIME_ID, key, value).unwrap();
            }
            fs::write(
                &store_path,
                serde_json::to_vec_pretty(&json!({
                    "version": RUNTIME_SETUP_STORE_VERSION,
                    "runtimes": {
                        CLAUDE_RUNTIME_ID: persisted_setup
                    }
                }))
                .unwrap(),
            )
            .unwrap();
            let original = fs::read_to_string(&store_path).unwrap();
            let store = RuntimeSetupStore::with_secret_store(store_path.clone(), secrets);

            let loaded = store
                .load()
                .unwrap()
                .remove(CLAUDE_RUNTIME_ID)
                .expect("legacy Claude setup should load");

            assert_eq!(
                fs::read_to_string(&store_path).unwrap(),
                original,
                "{name} should not be rewritten during load"
            );
            assert_eq!(
                effective_claude_provider_routing(&loaded),
                expected_routing,
                "{name} should preserve effective routing"
            );
            assert_eq!(loaded.auth_method.as_deref(), expected_auth);
            assert_eq!(loaded.auth_ready, auth_ready);
            assert_eq!(loaded.claude_provider_routing, None);
        }
    }

    #[test]
    fn legacy_plaintext_runtime_setup_is_migrated_to_secret_store() {
        let temp = tempfile::tempdir().unwrap();
        let store_path = temp.path().join("runtime-setup.json");
        let current_exe = std::env::current_exe().unwrap();
        fs::write(
            &store_path,
            serde_json::to_string_pretty(&json!({
                "version": 1,
                "runtimes": {
                    KILO_RUNTIME_ID: {
                        "custom_binary_path": current_exe,
                        "auth_method": "kilo-api-key",
                        "env": {
                            "KILO_API_KEY": "legacy-kilo-secret"
                        }
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();
        let secrets = Arc::new(InMemoryRuntimeSecretStore::default());

        let native_ai = test_native_ai_with_secret_store(store_path.clone(), secrets.clone());
        let status = native_ai
            .get_setup_status(&json!({ "runtime_id": KILO_RUNTIME_ID }))
            .unwrap();

        assert_eq!(
            status.get("auth_ready").and_then(Value::as_bool),
            Some(true)
        );
        assert_eq!(
            secrets
                .get_secret(KILO_RUNTIME_ID, "KILO_API_KEY")
                .expect("migrated secret should be readable"),
            Some("legacy-kilo-secret".to_string())
        );
        let migrated = fs::read_to_string(&store_path).unwrap();
        assert!(migrated.contains("\"version\": 2"));
        assert!(!migrated.contains("legacy-kilo-secret"));
    }

    #[test]
    fn cross_runtime_legacy_secret_is_not_valid_or_persisted_for_codex() {
        let temp = tempfile::tempdir().unwrap();
        let store_path = temp.path().join("runtime-setup.json");
        fs::write(
            &store_path,
            serde_json::to_string_pretty(&json!({
                "version": 1,
                "runtimes": {
                    CODEX_RUNTIME_ID: {
                        "custom_binary_path": null,
                        "auth_method": "codex-api-key",
                        "env": {
                            "GEMINI_API_KEY": "wrong-runtime-secret"
                        },
                        "secret_env_keys": ["GEMINI_API_KEY"]
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();
        let secrets = Arc::new(FailableRuntimeSecretStore::default());

        let native_ai = test_native_ai_with_secret_store(store_path.clone(), secrets.clone());
        let status = native_ai
            .get_setup_status(&json!({ "runtime_id": CODEX_RUNTIME_ID }))
            .unwrap();

        assert_ne!(
            status.get("auth_method").and_then(Value::as_str),
            Some("codex-api-key")
        );
        let setup = native_ai.inner.lock().unwrap();
        let codex_setup = setup
            .setup
            .get(CODEX_RUNTIME_ID)
            .cloned()
            .unwrap_or_default();
        assert!(!codex_setup.auth_ready);
        assert!(!codex_setup.env.contains_key("GEMINI_API_KEY"));
        assert_eq!(
            secrets.stored_secret(CODEX_RUNTIME_ID, "GEMINI_API_KEY"),
            None
        );
        let persisted = fs::read_to_string(&store_path).unwrap_or_default();
        assert!(!persisted.contains("GEMINI_API_KEY"));
        assert!(!persisted.contains("wrong-runtime-secret"));
    }

    #[test]
    fn logout_removes_persisted_kilo_api_key_setup() {
        let temp = tempfile::tempdir().unwrap();
        let store_path = temp.path().join("runtime-setup.json");
        let secrets = Arc::new(InMemoryRuntimeSecretStore::default());
        let native_ai = test_native_ai_with_secret_store(store_path.clone(), secrets.clone());

        native_ai
            .update_setup(&json!({
                "runtime_id": KILO_RUNTIME_ID,
                "input": {
                    "kilo_api_key": {
                        "action": "set",
                        "value": "kilo-test-secret",
                    },
                },
            }))
            .unwrap();
        assert!(store_path.exists());

        native_ai
            .logout(&json!({ "runtime_id": KILO_RUNTIME_ID }))
            .unwrap();

        assert!(!store_path.exists());
        assert_eq!(
            secrets
                .get_secret(KILO_RUNTIME_ID, "KILO_API_KEY")
                .expect("secret store should remain readable"),
            None
        );
        let setup = native_ai.inner.lock().unwrap();
        let kilo_setup = setup
            .setup
            .get(KILO_RUNTIME_ID)
            .expect("Kilo setup entry should remain in memory");
        assert!(!kilo_setup.env.contains_key("KILO_API_KEY"));
        assert_eq!(kilo_setup.auth_method, None);
        assert!(!kilo_setup.auth_ready);
    }

    #[test]
    fn logout_removes_persisted_grok_xai_api_key_setup() {
        let temp = tempfile::tempdir().unwrap();
        let store_path = temp.path().join("runtime-setup.json");
        let secrets = Arc::new(InMemoryRuntimeSecretStore::default());
        let native_ai = test_native_ai_with_secret_store(store_path.clone(), secrets.clone());

        native_ai
            .update_setup(&json!({
                "runtime_id": GROK_RUNTIME_ID,
                "input": {
                    "xai_api_key": {
                        "action": "set",
                        "value": "xai-test-secret",
                    },
                },
            }))
            .unwrap();
        assert!(store_path.exists());

        native_ai
            .logout(&json!({ "runtime_id": GROK_RUNTIME_ID }))
            .unwrap();

        let encoded = fs::read_to_string(&store_path).unwrap();
        assert!(encoded.contains("auth_invalidated_at_ms"));
        assert!(!encoded.contains("xai-test-secret"));
        assert!(!encoded.contains("XAI_API_KEY"));
        assert_eq!(
            secrets
                .get_secret(GROK_RUNTIME_ID, "XAI_API_KEY")
                .expect("secret store should remain readable"),
            None
        );
        let setup = native_ai.inner.lock().unwrap();
        let grok_setup = setup
            .setup
            .get(GROK_RUNTIME_ID)
            .expect("Grok setup entry should remain in memory");
        assert!(!grok_setup.env.contains_key("XAI_API_KEY"));
        assert_eq!(grok_setup.auth_method, None);
        assert!(!grok_setup.auth_ready);
        assert!(grok_setup.auth_invalidated_at_ms.is_some());
    }

    #[test]
    fn logout_secret_store_failure_does_not_commit_memory() {
        let temp = tempfile::tempdir().unwrap();
        let store_path = temp.path().join("runtime-setup.json");
        let secrets = Arc::new(FailableRuntimeSecretStore::default());
        let native_ai = test_native_ai_with_secret_store(store_path, secrets.clone());

        native_ai
            .update_setup(&json!({
                "runtime_id": KILO_RUNTIME_ID,
                "input": {
                    "kilo_api_key": {
                        "action": "set",
                        "value": "kilo-test-secret",
                    },
                },
            }))
            .unwrap();

        secrets.fail_delete(true);
        let error = native_ai
            .logout(&json!({ "runtime_id": KILO_RUNTIME_ID }))
            .expect_err("secret store delete failure should reject logout");

        assert!(error.contains("test delete_secret failure"));
        assert!(!error.contains("kilo-test-secret"));
        assert_eq!(
            secrets.stored_secret(KILO_RUNTIME_ID, "KILO_API_KEY"),
            Some("kilo-test-secret".to_string())
        );
        let setup = native_ai.inner.lock().unwrap();
        let kilo_setup = setup
            .setup
            .get(KILO_RUNTIME_ID)
            .expect("Kilo setup should remain committed after failed logout");
        assert!(kilo_setup.auth_ready);
        assert_eq!(kilo_setup.auth_method.as_deref(), Some("kilo-api-key"));
        assert_eq!(
            kilo_setup.env.get("KILO_API_KEY").map(String::as_str),
            Some("kilo-test-secret")
        );
    }

    #[test]
    fn acp_process_spec_injects_kilo_api_key_from_setup_env() {
        let current_exe = std::env::current_exe().unwrap();
        let mut env = HashMap::new();
        env.insert("KILO_API_KEY".to_string(), "kilo-test-secret".to_string());
        let setup = RuntimeSetupState {
            custom_binary_path: Some(current_exe.display().to_string()),
            auth_method: Some("kilo-api-key".to_string()),
            env,
            ..RuntimeSetupState::default()
        };

        let spec = acp_process_spec(KILO_RUNTIME_ID, &setup, std::env::current_dir().unwrap())
            .expect("Kilo ACP process spec should resolve");

        assert_eq!(
            spec.env.get("KILO_API_KEY").map(String::as_str),
            Some("kilo-test-secret")
        );
    }

    #[test]
    fn acp_process_spec_injects_xai_api_key_from_setup_env() {
        let _guard = ENV_TEST_LOCK.lock().unwrap();
        let previous = std::env::var_os("XAI_API_KEY");
        std::env::remove_var("XAI_API_KEY");

        let current_exe = std::env::current_exe().unwrap();
        let mut env = HashMap::new();
        env.insert("XAI_API_KEY".to_string(), "xai-test-secret".to_string());
        let setup = RuntimeSetupState {
            custom_binary_path: Some(current_exe.display().to_string()),
            auth_method: Some("xai-api-key".to_string()),
            env,
            ..RuntimeSetupState::default()
        };

        let spec = acp_process_spec(GROK_RUNTIME_ID, &setup, std::env::current_dir().unwrap())
            .expect("Grok ACP process spec should resolve");

        match previous {
            Some(value) => std::env::set_var("XAI_API_KEY", value),
            None => std::env::remove_var("XAI_API_KEY"),
        }

        assert_eq!(
            spec.env.get("XAI_API_KEY").map(String::as_str),
            Some("xai-test-secret")
        );
        assert_eq!(spec.auth_method.as_deref(), Some("xai-api-key"));

        let handshake_request = acp_auth_handshake_request(&spec)
            .expect("Grok handshake should map API key auth")
            .expect("Grok API key auth should request an ACP authenticate call");

        assert_eq!(handshake_request.method_id, "xai.api_key");
        assert_eq!(
            handshake_request
                .meta
                .as_ref()
                .and_then(|meta| meta.get("headless"))
                .and_then(Value::as_bool),
            Some(true)
        );
    }

    #[test]
    fn grok_acp_process_spec_uses_no_auto_update_agent_stdio() {
        let current_exe = std::env::current_exe().unwrap();
        let setup = RuntimeSetupState {
            custom_binary_path: Some(current_exe.display().to_string()),
            ..RuntimeSetupState::default()
        };

        let spec = acp_process_spec(GROK_RUNTIME_ID, &setup, std::env::current_dir().unwrap())
            .expect("Grok ACP process spec should resolve");

        assert_eq!(spec.program, current_exe);
        assert_eq!(
            spec.args,
            vec![
                "--no-auto-update".to_string(),
                "agent".to_string(),
                "stdio".to_string()
            ]
        );
        assert_eq!(spec.runtime_id, GROK_RUNTIME_ID);
        assert!(spec.auth_handshake.is_some());
    }

    #[test]
    fn grok_auth_handshake_selects_xai_api_key() {
        let _guard = ENV_TEST_LOCK.lock().unwrap();
        let previous = std::env::var_os("XAI_API_KEY");
        std::env::remove_var("XAI_API_KEY");

        let current_exe = std::env::current_exe().unwrap();
        let mut env = HashMap::new();
        env.insert("XAI_API_KEY".to_string(), "xai-test-secret".to_string());
        let setup = RuntimeSetupState {
            custom_binary_path: Some(current_exe.display().to_string()),
            auth_method: Some("xai-api-key".to_string()),
            env,
            ..RuntimeSetupState::default()
        };
        let spec = acp_process_spec(GROK_RUNTIME_ID, &setup, std::env::current_dir().unwrap())
            .expect("Grok ACP process spec should resolve");
        let handshake_request = acp_auth_handshake_request(&spec)
            .expect("Grok handshake should map API key auth")
            .expect("Grok API key auth should request an ACP authenticate call");

        match previous {
            Some(value) => std::env::set_var("XAI_API_KEY", value),
            None => std::env::remove_var("XAI_API_KEY"),
        }

        assert_eq!(handshake_request.method_id, "xai.api_key");
        assert_eq!(
            handshake_request
                .meta
                .as_ref()
                .and_then(|meta| meta.get("headless"))
                .and_then(Value::as_bool),
            Some(true)
        );
    }

    #[test]
    fn acp_process_spec_lets_inherited_xai_api_key_override_stored_secret() {
        let _guard = ENV_TEST_LOCK.lock().unwrap();
        let previous = std::env::var_os("XAI_API_KEY");
        std::env::set_var("XAI_API_KEY", "xai-env-secret");

        let current_exe = std::env::current_exe().unwrap();
        let mut env = HashMap::new();
        env.insert("XAI_API_KEY".to_string(), "xai-stored-secret".to_string());
        let setup = RuntimeSetupState {
            custom_binary_path: Some(current_exe.display().to_string()),
            auth_method: Some("xai-api-key".to_string()),
            env,
            ..RuntimeSetupState::default()
        };

        let spec = acp_process_spec(GROK_RUNTIME_ID, &setup, std::env::current_dir().unwrap())
            .expect("Grok ACP process spec should resolve");

        assert_eq!(
            inherited_auth_method(GROK_RUNTIME_ID, true, None, &setup),
            Some("xai-api-key".to_string())
        );
        assert_eq!(spec.env.get("XAI_API_KEY"), None);
        assert_eq!(spec.auth_method.as_deref(), Some("xai-api-key"));

        match previous {
            Some(value) => std::env::set_var("XAI_API_KEY", value),
            None => std::env::remove_var("XAI_API_KEY"),
        }
    }

    #[test]
    fn acp_process_spec_lets_ready_stored_xai_key_override_inherited_secret() {
        let _guard = ENV_TEST_LOCK.lock().unwrap();
        let previous = std::env::var_os("XAI_API_KEY");
        std::env::set_var("XAI_API_KEY", "xai-env-secret");

        let current_exe = std::env::current_exe().unwrap();
        let mut env = HashMap::new();
        env.insert("XAI_API_KEY".to_string(), "xai-stored-secret".to_string());
        let setup = RuntimeSetupState {
            custom_binary_path: Some(current_exe.display().to_string()),
            auth_method: Some("xai-api-key".to_string()),
            auth_ready: true,
            env,
            ..RuntimeSetupState::default()
        };

        let spec = acp_process_spec(GROK_RUNTIME_ID, &setup, std::env::current_dir().unwrap())
            .expect("Grok ACP process spec should resolve");

        assert_eq!(
            spec.env.get("XAI_API_KEY").map(String::as_str),
            Some("xai-stored-secret")
        );
        assert_eq!(spec.auth_method.as_deref(), Some("xai-api-key"));

        match previous {
            Some(value) => std::env::set_var("XAI_API_KEY", value),
            None => std::env::remove_var("XAI_API_KEY"),
        }
    }

    #[test]
    fn acp_auth_handshake_maps_grok_login_to_cached_token() {
        let _guard = ENV_TEST_LOCK.lock().unwrap();
        let previous = std::env::var_os("XAI_API_KEY");
        std::env::remove_var("XAI_API_KEY");

        let current_exe = std::env::current_exe().unwrap();
        let setup = RuntimeSetupState {
            custom_binary_path: Some(current_exe.display().to_string()),
            auth_method: Some("grok-login".to_string()),
            ..RuntimeSetupState::default()
        };

        let spec = acp_process_spec(GROK_RUNTIME_ID, &setup, std::env::current_dir().unwrap())
            .expect("Grok ACP process spec should resolve");
        let handshake_request = acp_auth_handshake_request(&spec)
            .expect("Grok handshake should map login auth")
            .expect("Grok login auth should request an ACP authenticate call");

        match previous {
            Some(value) => std::env::set_var("XAI_API_KEY", value),
            None => std::env::remove_var("XAI_API_KEY"),
        }

        assert_eq!(handshake_request.method_id, "cached_token");
        assert_eq!(
            handshake_request
                .meta
                .as_ref()
                .and_then(|meta| meta.get("headless"))
                .and_then(Value::as_bool),
            Some(true)
        );
    }

    #[test]
    fn grok_auth_handshake_selects_cached_token() {
        let _guard = ENV_TEST_LOCK.lock().unwrap();
        let previous = std::env::var_os("XAI_API_KEY");
        std::env::remove_var("XAI_API_KEY");

        let current_exe = std::env::current_exe().unwrap();
        let setup = RuntimeSetupState {
            custom_binary_path: Some(current_exe.display().to_string()),
            auth_method: Some("grok-login".to_string()),
            ..RuntimeSetupState::default()
        };

        let spec = acp_process_spec(GROK_RUNTIME_ID, &setup, std::env::current_dir().unwrap())
            .expect("Grok ACP process spec should resolve");
        let handshake_request = acp_auth_handshake_request(&spec)
            .expect("Grok handshake should map login auth")
            .expect("Grok login auth should request an ACP authenticate call");

        match previous {
            Some(value) => std::env::set_var("XAI_API_KEY", value),
            None => std::env::remove_var("XAI_API_KEY"),
        }

        assert_eq!(handshake_request.method_id, "cached_token");
        assert_eq!(
            handshake_request
                .meta
                .as_ref()
                .and_then(|meta| meta.get("headless"))
                .and_then(Value::as_bool),
            Some(true)
        );
    }

    #[test]
    fn acp_auth_handshake_uses_inherited_xai_key_when_grok_login_is_unverified() {
        let _guard = ENV_TEST_LOCK.lock().unwrap();
        let previous = std::env::var_os("XAI_API_KEY");
        std::env::set_var("XAI_API_KEY", "xai-env-secret");

        let current_exe = std::env::current_exe().unwrap();
        let setup = RuntimeSetupState {
            custom_binary_path: Some(current_exe.display().to_string()),
            auth_method: Some("grok-login".to_string()),
            auth_ready: false,
            ..RuntimeSetupState::default()
        };

        let spec = acp_process_spec(GROK_RUNTIME_ID, &setup, std::env::current_dir().unwrap())
            .expect("Grok ACP process spec should resolve");
        let handshake_request = acp_auth_handshake_request(&spec)
            .expect("Grok handshake should map inherited API key auth")
            .expect("Inherited xAI API key should request an ACP authenticate call");

        assert_eq!(spec.auth_method.as_deref(), Some("xai-api-key"));
        assert_eq!(handshake_request.method_id, "xai.api_key");

        match previous {
            Some(value) => std::env::set_var("XAI_API_KEY", value),
            None => std::env::remove_var("XAI_API_KEY"),
        }
    }

    #[test]
    fn acp_auth_handshake_is_grok_only_and_requires_selected_auth() {
        let _guard = ENV_TEST_LOCK.lock().unwrap();
        let previous = std::env::var_os("XAI_API_KEY");
        std::env::remove_var("XAI_API_KEY");

        let current_exe = std::env::current_exe().unwrap();
        let grok_setup = RuntimeSetupState {
            custom_binary_path: Some(current_exe.display().to_string()),
            suppress_persisted_auth: true,
            ..RuntimeSetupState::default()
        };
        let grok_spec = acp_process_spec(
            GROK_RUNTIME_ID,
            &grok_setup,
            std::env::current_dir().unwrap(),
        )
        .expect("Grok ACP process spec should resolve");

        assert!(acp_auth_handshake_request(&grok_spec)
            .expect("Missing selected auth should not fail")
            .is_none());

        let codex_setup = RuntimeSetupState {
            custom_binary_path: Some(current_exe.display().to_string()),
            auth_method: Some("codex-api-key".to_string()),
            ..RuntimeSetupState::default()
        };
        let codex_spec = acp_process_spec(
            CODEX_RUNTIME_ID,
            &codex_setup,
            std::env::current_dir().unwrap(),
        )
        .expect("Codex ACP process spec should resolve");

        assert!(acp_auth_handshake_request(&codex_spec)
            .expect("Non-Grok runtime should not need a handshake")
            .is_none());

        match previous {
            Some(value) => std::env::set_var("XAI_API_KEY", value),
            None => std::env::remove_var("XAI_API_KEY"),
        }
    }

    #[test]
    fn acp_initialize_response_auth_method_validation_matches_acp_ids() {
        let response =
            InitializeResponse::new(ProtocolVersion::V1).auth_methods(vec![AuthMethod::Agent(
                AuthMethodAgent::new("cached_token", "Cached token"),
            )]);

        assert!(acp_initialize_response_has_auth_method(
            &response,
            "cached_token"
        ));
        assert!(!acp_initialize_response_has_auth_method(
            &response,
            "xai.api_key"
        ));
    }

    #[test]
    fn acp_prompt_capabilities_copy_image_support_from_initialize_response() {
        let response = InitializeResponse::new(ProtocolVersion::V1).agent_capabilities(
            AgentCapabilities::new()
                .prompt_capabilities(PromptCapabilities::new().image(true).embedded_context(true)),
        );

        let capabilities = prompt_capabilities_from_initialize_response(&response);

        assert!(capabilities.image);
        assert!(capabilities.embedded_context);
    }

    #[test]
    fn grok_auth_handshake_rejects_missing_advertised_method() {
        let _guard = ENV_TEST_LOCK.lock().unwrap();
        let previous = std::env::var_os("XAI_API_KEY");
        std::env::remove_var("XAI_API_KEY");

        let current_exe = std::env::current_exe().unwrap();
        let mut env = HashMap::new();
        env.insert("XAI_API_KEY".to_string(), "xai-test-secret".to_string());
        let setup = RuntimeSetupState {
            custom_binary_path: Some(current_exe.display().to_string()),
            auth_method: Some("xai-api-key".to_string()),
            env,
            ..RuntimeSetupState::default()
        };
        let spec = acp_process_spec(GROK_RUNTIME_ID, &setup, std::env::current_dir().unwrap())
            .expect("Grok ACP process spec should resolve");
        let response =
            InitializeResponse::new(ProtocolVersion::V1).auth_methods(vec![AuthMethod::Agent(
                AuthMethodAgent::new("cached_token", "Cached token"),
            )]);

        let error = validate_acp_auth_handshake_request(&spec, &response)
            .expect_err("Missing xai.api_key should be rejected");

        match previous {
            Some(value) => std::env::set_var("XAI_API_KEY", value),
            None => std::env::remove_var("XAI_API_KEY"),
        }

        assert!(error.contains("Grok ACP runtime did not advertise"));
        assert!(error.contains("xai.api_key"));
    }

    #[test]
    fn acp_process_spec_launches_opencode_with_acp_arg() {
        let current_exe = std::env::current_exe().unwrap();
        let setup = RuntimeSetupState {
            custom_binary_path: Some(current_exe.display().to_string()),
            auth_method: Some("opencode-login".to_string()),
            ..RuntimeSetupState::default()
        };

        let spec = acp_process_spec(
            OPENCODE_RUNTIME_ID,
            &setup,
            std::env::current_dir().unwrap(),
        )
        .expect("OpenCode ACP process spec should resolve");

        assert_eq!(spec.args, vec!["acp".to_string()]);
        assert_eq!(spec.runtime_id, OPENCODE_RUNTIME_ID);
    }
}
