//! The packaged Codex adapter uses ACP v2. Keep its wire types at this boundary
//! and share the application's permission, history and transcript projections.
use super::turns::{Report, Stop};
use super::*;
use agent_client_protocol::{
    v2::{self, schema as wire},
    Error, ErrorCode, Result as AcpResult,
};
use std::collections::BTreeSet;
type Connection = v2::ConnectionTo<Agent>;

pub(super) fn decode<T: serde::de::DeserializeOwned>(value: Value) -> AcpResult<T> {
    serde_json::from_value(value)
        .map_err(|_| Error::invalid_params().data("Unexpected Codex ACP payload"))
}

fn config_options(mut options: Value) -> AcpResult<Vec<SessionConfigOption>> {
    if let Some(items) = options.as_array_mut() {
        for item in items {
            item["id"] = item["configId"].take();
            if let Some(options) = item["options"].as_array_mut() {
                for group in options {
                    if group.get("groupId").is_some() {
                        group["group"] = group["groupId"].take();
                    }
                }
            }
        }
    }
    decode(options)
}

fn normalize_tool(tool: &mut Value) {
    let Some(content) = tool.get_mut("content").and_then(Value::as_array_mut) else {
        return;
    };
    let mut blocks = Vec::new();
    let mut locations = Vec::new();
    for block in content.drain(..) {
        if block["type"] != "diff" {
            blocks.push(block);
            continue;
        }
        let Some(changes) = block["changes"].as_array() else {
            continue;
        };
        for change in changes {
            if let Some(path) = change["path"].as_str() {
                locations.push(json!({"path":path}));
            }
        }
        // The packaged adapter emits one file per patch. Never attribute a
        // multi-file or missing patch to a single file.
        let [op] = changes.as_slice() else { continue };
        let path = &op["path"];
        let Some(text) = block["patch"]["text"].as_str() else {
            continue;
        };
        if block["patch"]["format"] != "git_patch" || !path.is_string() {
            continue;
        }
        let moved = op["operation"] == "move" && op["oldPath"].is_string();
        if moved
            && text.lines().any(|line| line == "similarity index 100%")
            && !text.contains(
                "
@@",
            )
        {
            blocks.push(json!({"type":"diff","path":path,"oldText":"","newText":"",
                "_meta":{"kind":"update","neverwritePreviousPath":op["oldPath"]}}));
            continue;
        }
        let Ok(patch) = diffy::Patch::from_str(text) else {
            continue;
        };
        if patch.hunks().is_empty()
            && !text
                .lines()
                .any(|line| matches!(line, "new file mode 100644" | "deleted file mode 100644"))
        {
            continue;
        }
        let mut old = String::new();
        let mut new = String::new();
        let mut hunks = vec![];
        for hunk in patch.hunks() {
            let mut lines = vec![];
            for line in hunk.lines() {
                let (kind, text) = match line {
                    diffy::Line::Context(text) => {
                        old.push_str(text);
                        new.push_str(text);
                        ("context", text)
                    }
                    diffy::Line::Delete(text) => {
                        old.push_str(text);
                        ("remove", text)
                    }
                    diffy::Line::Insert(text) => {
                        new.push_str(text);
                        ("add", text)
                    }
                };
                lines.push(json!({"type":kind,"text":text.trim_end_matches('\n')}));
            }
            hunks.push(json!({"old_start":hunk.old_range().start(),"old_count":hunk.old_range().len(),
                "new_start":hunk.new_range().start(),"new_count":hunk.new_range().len(),"lines":lines}));
            if op["operation"] == "modify" || moved {
                blocks.push(
                    json!({"type":"diff","path":path,"oldText":old,"newText":new,
                    "_meta":{"kind":"update","neverwritePreviousPath":op["oldPath"],"neverwriteHunks":hunks}}),
                );
                old.clear();
                new.clear();
                hunks.clear();
            }
        }
        match op["operation"].as_str() {
            // Codex accepts Add File even when the destination already exists.
            Some("add") => blocks.push(json!({"type":"diff","path":path,"newText":new,
                "_meta":{"neverwriteCodexAdd":true}})),
            Some("delete") => {
                blocks.push(json!({"type":"diff","path":path,"oldText":old,"newText":""}))
            }
            _ => {}
        }
    }
    *content = blocks;
    if !locations.is_empty() {
        if !tool["locations"].is_array() {
            tool["locations"] = json!([]);
        }
        if let Some(existing) = tool["locations"].as_array_mut() {
            for location in locations {
                if !existing.iter().any(|item| item["path"] == location["path"]) {
                    existing.push(location);
                }
            }
        }
    }
}

fn permission(request: wire::RequestPermissionRequest) -> AcpResult<RequestPermissionRequest> {
    let mut req = json!(request);
    let mut tool = req["subject"]["toolCall"].take();
    if tool["toolCallId"].is_null() {
        return Err(Error::invalid_params());
    }
    tool["title"] = match req["description"].as_str() {
        Some(detail) if !detail.is_empty() => json!(format!(
            "{}\n{}",
            req["title"].as_str().unwrap_or_default(),
            detail
        )),
        _ => req["title"].take(),
    };
    normalize_tool(&mut tool);
    req["toolCall"] = tool;
    decode(req)
}

fn turn_failure_message(error: Option<&wire::Error>) -> String {
    error
        .map(|error| error.message.as_str())
        .filter(|message| !message.trim().is_empty())
        .unwrap_or("Codex failed to complete the turn.")
        .to_owned()
}

/// The wire name of a tagged value, for the variants the app does not know.
fn wire_name(value: &impl serde::Serialize, tag: &str) -> String {
    json!(value)[tag].as_str().unwrap_or("unknown").to_owned()
}

fn report(state: &wire::StateUpdate) -> Report {
    use wire::StateUpdate;
    match state {
        StateUpdate::Running(_) => Report::Running,
        StateUpdate::RequiresAction(_) => Report::RequiresAction,
        StateUpdate::Idle(idle) => Report::Idle(idle.stop_reason.as_ref().map(|reason| Stop {
            reason: wire_name(reason, "stopReason"),
            failure: match reason {
                wire::StopReason::Error(stop) => Some(turn_failure_message(stop.error.as_deref())),
                _ => None,
            },
        })),
        StateUpdate::Unknown(_) => Report::Unknown,
        other => {
            log_unhandled("state", &wire_name(other, "state"));
            Report::Unrecognized
        }
    }
}

/// Logs each kind once. The content may be private, so it is never included.
fn log_unhandled(what: &str, kind: &str) {
    static LOGGED: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());
    let first = LOGGED
        .lock()
        .is_ok_and(|mut logged| logged.insert(format!("{what}:{kind}")));
    if first {
        eprintln!("Codex sent a session {what} this version does not handle: {kind}");
    }
}

impl NativeAcpClient {
    /// A child announced by its parent. v1 agents send the same update.
    pub(super) fn child_update(&self, parent: &str, update: wire::SubagentUpdate) {
        let child = update.session_id.0.to_string();
        let title = update.title.as_opt_ref().map(|title| title.cloned());
        let cwd = update.cwd.as_opt_ref().and_then(|reported| {
            reported
                .map(|path| path.0.clone())
                .or_else(|| self.tool_diffs.session_cwd(parent))
        });
        let Some(registered) = self.register_child(
            parent.into(),
            child,
            title.clone().flatten(),
            cwd.clone(),
            None,
            None,
        ) else {
            return;
        };
        if registered.parent_session_id.as_deref() != Some(parent) {
            return;
        }
        let id = registered.session_id;
        if let Some(cwd) = cwd {
            self.tool_diffs.register_session_cwd(&id, cwd);
        }
        let session = self.update_child(&id, |session| {
            if let Some(title) = title {
                session.title = title;
            }
            if let Some(caps) = update.capabilities.as_opt_ref() {
                session.can_cancel_subagent = caps.is_some_and(|caps| caps.cancel.is_some());
            }
        });
        match update.state.as_opt_ref() {
            Some(Some(state)) => self.child_state(&id, state),
            // The parent withdrew its last report.
            Some(None) => self.report_child(&id, Report::Unknown, None),
            None => {
                if let Some(session) = session {
                    self.emit(AI_SESSION_UPDATED_EVENT, session);
                }
            }
        }
    }

    fn child_state(&self, id: &str, state: &wire::StateUpdate) {
        self.report_child(id, report(state), state.background().map(<[_]>::len));
    }

    fn chat_notice(&self, id: &str, notice: wire::Notice) {
        // Codex also warns while a chat opens. Without a turn to complete it, a
        // message would leave the chat streaming.
        self.emit(
            AI_STATUS_EVENT,
            AiStatusEventPayload {
                session_id: id.to_owned(),
                event_id: self.next_message_id(id, "notice"),
                kind: "notice".to_string(),
                status: "completed".to_string(),
                title: notice.title,
                started_at_ms: None,
                detail: notice.description,
                emphasis: json!(notice.severity).as_str().unwrap_or("info").to_owned(),
                tool_action: None,
            },
        );
    }

    /// Codex uses the tool call id as its terminal id. Retain the existing
    /// activity summary without exposing terminal controls.
    fn terminal_update(&self, id: &str, update: wire::TerminalUpdate) {
        let key = call_state_key(id, &update.terminal_id.0);
        match update.output.as_opt_ref() {
            Some(Some(output)) => self.push_terminal_output(&key, &output.data, true),
            Some(None) => {
                self.terminal_output.lock().unwrap().remove(&key);
            }
            None => {}
        }
        let mut exits = self.terminal_exit.lock().unwrap();
        match update.exit_status.as_opt_ref() {
            Some(Some(exit)) => {
                let meta = TerminalExitMeta {
                    exit_code: exit.exit_code,
                    signal: exit.signal.clone(),
                };
                exits.insert(key, meta);
            }
            Some(None) => {
                exits.remove(&key);
            }
            None => {}
        }
    }

    fn push_terminal_output(&self, key: &str, data: &str, replace: bool) {
        let Ok(bytes) = BASE64_STANDARD.decode(data) else {
            return;
        };
        let mut outputs = self.terminal_output.lock().unwrap();
        let buffer = outputs.entry(key.to_owned()).or_default();
        if replace {
            buffer.clear();
        }
        buffer.push_str(&String::from_utf8_lossy(&bytes));
        trim_terminal_buffer(buffer);
    }
}

#[derive(Default)]
pub(super) struct Updates {
    replaying: Option<String>,
    prompts: codex_prompts::Prompts,
    // Updates that arrived before the session was registered. Without its
    // parent, a child or a turn resumed by Codex would be dropped.
    pub(super) held: tokio::sync::Mutex<Option<Vec<wire::UpdateSessionNotification>>>,
    registered: tokio::sync::watch::Sender<bool>,
}

impl Updates {
    pub(super) async fn session_registered(&self, client: &NativeAcpClient) {
        // Keep the lock while replaying so newer updates stay behind older ones.
        let mut held = self.held.lock().await;
        for notification in held.take().unwrap_or_default() {
            // The connection also skips updates it cannot decode.
            let _ = self.apply(client, notification).await;
        }
        self.registered.send_replace(true);
    }

    pub(super) async fn notify(
        &self,
        client: &NativeAcpClient,
        notification: wire::UpdateSessionNotification,
    ) -> AcpResult<()> {
        let mut held = self.held.lock().await;
        if let Some(held) = held.as_mut() {
            held.push(notification);
            return Ok(());
        }
        self.apply(client, notification).await
    }

    async fn apply(
        &self,
        client: &NativeAcpClient,
        notification: wire::UpdateSessionNotification,
    ) -> AcpResult<()> {
        use wire::SessionUpdate;
        let id = notification.session_id.0.to_string();
        let replaying = &client.suppress_replayed_session_events;
        if matches!(notification.update, SessionUpdate::ReplayComplete(_)) {
            if self.replaying.as_deref() == Some(&id) {
                replaying.store(false, Ordering::Relaxed);
            }
            return Ok(());
        }
        if replaying.load(Ordering::Relaxed) {
            return Ok(());
        }
        // What remains after this match is projected like any v1 update.
        let update = match notification.update {
            SessionUpdate::SubagentUpdate(update) => {
                client.child_update(&client.resolve_app_session_id(&id, None), update);
                return Ok(());
            }
            SessionUpdate::StateUpdate(state) => {
                if client.is_child_session(&id) {
                    client.child_state(&id, &state);
                } else if client.is_root_session(&id) {
                    client.report_chat(&id, report(&state));
                }
                return Ok(());
            }
            SessionUpdate::TerminalUpdate(update) => {
                client.terminal_update(&id, update);
                return Ok(());
            }
            SessionUpdate::TerminalOutputChunk(chunk) => {
                let key = call_state_key(&id, &chunk.terminal_id.0);
                client.push_terminal_output(&key, &chunk.data, false);
                return Ok(());
            }
            SessionUpdate::Notice(notice) => {
                if client.is_root_session(&id) && !client.has_turn(&id) {
                    client.chat_notice(&id, notice);
                    return Ok(());
                }
                let text = match notice.description {
                    Some(description) => format!("{}\n{description}", notice.title),
                    None => notice.title,
                };
                json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":text}})
            }
            SessionUpdate::ConfigOptionUpdate(update) => {
                json!({"sessionUpdate":"config_option_update",
                    "configOptions":config_options(json!(update.config_options))
                        .inspect_err(|_| log_unhandled("update", "config_option_update"))?})
            }
            SessionUpdate::PlanUpdate(wire::PlanUpdate {
                plan: wire::PlanUpdateContent::Items(plan),
                ..
            }) => json!({"sessionUpdate":"plan","entries":plan.entries}),
            update @ SessionUpdate::ToolCallUpdate(_) => {
                let mut update = json!(update);
                normalize_tool(&mut update);
                update
            }
            update @ SessionUpdate::AvailableCommandsUpdate(_) => {
                let mut update = json!(update);
                if !client.is_child_session(&id) {
                    self.prompts.merge(&mut update["availableCommands"]);
                }
                update
            }
            update @ (SessionUpdate::AgentMessageChunk(_)
            | SessionUpdate::AgentThoughtChunk(_)
            | SessionUpdate::UserMessageChunk(_)
            | SessionUpdate::SessionInfoUpdate(_)
            | SessionUpdate::UsageUpdate(_)
            | SessionUpdate::SessionMessage(_)
            | SessionUpdate::SessionMessageChunk(_)) => json!(update),
            // An emptied plan was already sent as one without entries, and the
            // app does not rewind sessions to a cursor.
            SessionUpdate::PlanRemoved(_) | SessionUpdate::CursorUpdate(_) => return Ok(()),
            update => {
                let update = json!(update);
                // Codex opens every streamed message with an empty one.
                let opens_message = matches!(
                    update["sessionUpdate"].as_str(),
                    Some("agent_message" | "agent_thought" | "user_message")
                ) && update["content"].as_array().is_none_or(Vec::is_empty);
                if !opens_message {
                    log_unhandled("update", &wire_name(&update, "sessionUpdate"));
                }
                return Ok(());
            }
        };
        let kind = wire_name(&update, "sessionUpdate");
        let notification = json!({"sessionId":id, "update":update, "_meta":notification.meta});
        match decode(notification) {
            Ok(notification) => client.session_notification(notification).await,
            Err(error) => {
                log_unhandled("update", &kind);
                Err(error)
            }
        }
    }
}

fn cancel(
    client: &NativeAcpClient,
    cx: &Connection,
    id: String,
    response: mpsc::Sender<Result<(), String>>,
) {
    // Subagents run turns the app did not start. Their own state controls the UI.
    let finished = if client.is_child_session(&id) {
        None
    } else {
        client.turn_finished(&id)
    };
    let result = cx
        .send_notification(wire::CancelSessionNotification::new(id))
        .map_err(|error| error.to_string());
    match (result, finished) {
        (Ok(()), Some(mut finished)) => {
            // Keep servicing commands and permission requests until idle.
            tokio::spawn(async move {
                let wait = tokio::time::timeout(Duration::from_secs(15), finished.changed());
                let result = match wait.await {
                    Ok(Ok(())) => Ok(()),
                    Ok(Err(_)) => Err("Codex disconnected during cancellation.".into()),
                    Err(_) => Err("Timed out waiting for Codex to stop.".into()),
                };
                let _ = response.send(result);
            });
        }
        (result, _) => {
            let _ = response.send(result);
        }
    }
}

async fn set_option(
    cx: &Connection,
    session_id: String,
    id: String,
    value: String,
) -> AcpResult<Vec<SessionConfigOption>> {
    let request = wire::SetSessionConfigOptionRequest::new(session_id, id, value.as_str());
    let result = cx.send_request(request).block_task().await?;
    config_options(json!(result.config_options))
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn run(
    transport: impl agent_client_protocol::ConnectTo<Client>,
    spec: AcpProcessSpec,
    mode: AcpSessionStartMode,
    client: NativeAcpClient,
    commands: &mut tokio::sync::mpsc::UnboundedReceiver<AcpCommand>,
    created: mpsc::Sender<Result<AiSession, AcpSessionStartError>>,
    capabilities: Arc<Mutex<AcpPromptCapabilities>>,
    ready: Arc<AtomicBool>,
    active: Arc<Mutex<Option<String>>>,
    mut child: tokio::process::Child,
) -> AcpResult<()> {
    let updates = Arc::new(Updates {
        prompts: codex_prompts::Prompts::new(&spec.env),
        replaying: match &mode {
            AcpSessionStartMode::Load { session_id, .. } => Some(session_id.clone()),
            _ => None,
        },
        held: tokio::sync::Mutex::new(Some(Vec::new())),
        ..Default::default()
    });
    let builder =
        Client
            .v2()
            .name("neverwrite")
            .on_receive_request(
                {
                    let c = client.clone();
                    let updates = updates.clone();
                    async move |req: wire::RequestPermissionRequest, responder, cx: Connection| {
                        let c = c.clone();
                        let mut registered = updates.registered.subscribe();
                        cx.spawn(async move {
                            // The UI ignores requests from sessions it does not know.
                            let _ = registered.wait_for(|registered| *registered).await;
                            let result = match permission(req) {
                                Ok(request) => c.request_permission(request).await.and_then(|r| {
                                    decode::<wire::RequestPermissionResponse>(json!(r))
                                }),
                                Err(error) => Err(error),
                            };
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
                    let c = client.clone();
                    async move |req: wire::CreateElicitationRequest, responder, cx: Connection| {
                        let c = c.clone();
                        cx.spawn(async move {
                            let result = match decode(json!(req)) {
                                Ok(request) => c.create_elicitation(request).await.and_then(|r| {
                                    decode::<wire::CreateElicitationResponse>(json!(r))
                                }),
                                Err(error) => Err(error),
                            };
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
                    let c = client.clone();
                    async move |n: wire::CompleteElicitationNotification, _cx: Connection| {
                        c.complete_elicitation(decode(json!(n))?).await
                    }
                },
                agent_client_protocol::on_receive_notification!(),
            )
            .on_receive_notification(
                {
                    let c = client.clone();
                    let updates = updates.clone();
                    async move |n: wire::UpdateSessionNotification, _cx: Connection| {
                        updates.notify(&c, n).await
                    }
                },
                agent_client_protocol::on_receive_notification!(),
            );
    let main = async move |cx: Connection| -> AcpResult<()> {
        let init = wire::InitializeRequest::new(
            ProtocolVersion::V2,
            wire::Implementation::new("neverwrite", env!("CARGO_PKG_VERSION")),
        )
        .capabilities(decode::<wire::ClientCapabilities>(
            json!({"elicitation":{"form":{},"url":{}}}),
        )?);
        let v2::InitializeOutcome::Initialized(initialized) =
            cx.send_initialize(init).block_task().await?
        else {
            return Err(Error::invalid_params().data("Packaged Codex requires ACP v2"));
        };
        let caps = json!(initialized.capabilities);
        let prompt = &caps["session"]["prompt"];
        remember_prompt_capabilities(
            &capabilities,
            AcpPromptCapabilities {
                image: prompt["image"].is_object(),
                embedded_context: prompt["embeddedContext"].is_object(),
            },
        );
        if matches!(
            spec.auth_method.as_deref(),
            Some("openai-api-key" | "codex-api-key")
        ) {
            cx.send_request(wire::LoginAuthRequest::new("api-key"))
                .block_task()
                .await?;
        }
        let mut params = json!({"cwd":acp_session_wire_cwd(CODEX_RUNTIME_ID,&spec.cwd),
            "additionalDirectories":additional_wire_paths(CODEX_RUNTIME_ID,mode.additional_directories()),"mcpServers":[]});
        let (id, options, available) = match &mode {
            AcpSessionStartMode::New { .. } => {
                let result = cx
                    .send_request(decode::<wire::NewSessionRequest>(params)?)
                    .block_task()
                    .await?;
                (
                    result.session_id.0.to_string(),
                    result.config_options,
                    result.available_commands,
                )
            }
            AcpSessionStartMode::Fork { session_id, .. } => {
                params["sessionId"] = json!(session_id);
                let result = cx
                    .send_request(decode::<wire::ForkSessionRequest>(params)?)
                    .block_task()
                    .await?;
                (
                    result.session_id.0.to_string(),
                    result.config_options,
                    result.available_commands,
                )
            }
            AcpSessionStartMode::Resume { session_id, .. }
            | AcpSessionStartMode::Load { session_id, .. } => {
                params["sessionId"] = json!(session_id);
                if matches!(mode, AcpSessionStartMode::Load { .. }) {
                    params["replayFrom"] = json!({"type":"start"});
                }
                let result = cx
                    .send_request(decode::<wire::ResumeSessionRequest>(params)?)
                    .block_task()
                    .await?;
                (
                    session_id.clone(),
                    result.config_options,
                    result.available_commands,
                )
            }
        };
        let mut session = session_from_acp_response(
            CODEX_RUNTIME_ID,
            id.clone(),
            None,
            Some(config_options(json!(options))?),
        );
        session.additional_roots = additional_roots_to_strings(mode.additional_directories());
        client
            .tool_diffs
            .register_session_cwd(&id, spec.cwd.clone());
        *active.lock().unwrap() = Some(id.clone());
        ready.store(true, Ordering::Relaxed);
        client.emit(
            AI_RUNTIME_CONNECTION_EVENT,
            AiRuntimeConnectionPayload {
                runtime_id: spec.runtime_id.clone(),
                session_id: None,
                status: "ready".into(),
                message: None,
            },
        );
        let _ = created.send(Ok(session));
        let mut catalog = json!(available);
        updates.prompts.merge(&mut catalog);
        if let Ok(update) = decode(json!({"availableCommands":catalog})) {
            client.emit(
                AI_AVAILABLE_COMMANDS_UPDATED_EVENT,
                map_available_commands_update(&id, update),
            );
        }
        loop {
            let command = tokio::select! {
                cmd=commands.recv()=>cmd,
                _=child.wait()=>return Err(Error::internal_error().data("Codex ACP disconnected")),
            };
            match command {
                Some(AcpCommand::Prompt {
                    session_id,
                    mut prompt,
                    response_tx,
                }) => {
                    if let Err(error) = updates.prompts.expand(&mut prompt) {
                        let _ = response_tx.send(Err(error));
                        continue;
                    }
                    let blocks = decode(json!(prompt))?;
                    let Some(message) = client.begin_prompted_turn(&session_id) else {
                        let _ = response_tx.send(Err("A Codex turn is already active".into()));
                        continue;
                    };
                    // Publish before acknowledging the command so cancel cannot overtake it.
                    let request =
                        cx.send_request(wire::PromptRequest::new(session_id.clone(), blocks));
                    let c = client.clone();
                    tokio::spawn(async move {
                        if let Err(error) = request.block_task().await {
                            // Stopping before Codex records the prompt is not a failure.
                            let cancelled = error.code == ErrorCode::REQUEST_CANCELLED;
                            let failure = (!cancelled).then(|| error.to_string());
                            c.reject_prompt(&session_id, &message, failure);
                        }
                    });
                    let _ = response_tx.send(Ok(()));
                }
                Some(AcpCommand::SetMode {
                    session_id,
                    mode_id,
                    response_tx,
                }) => {
                    let _ = response_tx.send(
                        set_option(&cx, session_id, "mode".into(), mode_id)
                            .await
                            .map(|_| ())
                            .map_err(|e| e.to_string()),
                    );
                }
                Some(AcpCommand::SetConfigOption {
                    session_id,
                    option_id,
                    value,
                    response_tx,
                }) => {
                    let _ = response_tx.send(
                        set_option(&cx, session_id, option_id, value)
                            .await
                            .map_err(|e| e.to_string()),
                    );
                }
                Some(AcpCommand::Cancel {
                    session_id,
                    response_tx,
                }) => {
                    cancel(&client, &cx, session_id, response_tx);
                }
                Some(AcpCommand::RespondPermission {
                    request_id,
                    option_id,
                    response_tx,
                }) => {
                    let _ = response_tx.send(resolve_permission_waiter(
                        &client.permission_waiters,
                        &request_id,
                        option_id,
                    ));
                }
                Some(AcpCommand::Registered) => updates.session_registered(&client).await,
                Some(AcpCommand::Shutdown { response_tx }) => {
                    let _ = response_tx.send(shutdown_acp_child(&mut child).await);
                    return Ok(());
                }
                None => {
                    let _ = shutdown_acp_child(&mut child).await;
                    return Ok(());
                }
            }
        }
    };
    builder.connect_with(transport, main).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn v2_grouped_model_options_preserve_choices() {
        let options = config_options(json!([{
            "configId":"model","type":"select","name":"Model","currentValue":"gpt",
            "options":[{"groupId":"openai","name":"OpenAI","options":[{"value":"gpt","name":"GPT"}]}]
        }])).unwrap();
        let value = json!(options);
        assert_eq!(value[0]["id"], "model");
        assert_eq!(value[0]["options"][0]["group"], "openai");
    }

    #[test]
    fn permission_preserves_session_tool_and_choices() {
        let request = decode(json!({
            "sessionId":"child", "title":"Run command?",
            "subject":{"type":"tool_call","toolCall":{"toolCallId":"shell"}},
            "options":[{"optionId":"deny","kind":"reject_once","name":"Reject"}]
        }))
        .unwrap();
        let mapped = json!(permission(request).unwrap());
        assert_eq!(mapped["sessionId"], "child");
        assert_eq!(mapped["toolCall"]["toolCallId"], "shell");
        assert_eq!(mapped["toolCall"]["title"], "Run command?");
        assert_eq!(mapped["options"][0]["optionId"], "deny");
    }

    #[test]
    fn moved_file_requires_a_full_snapshot_and_preserves_both_hunks() {
        let mut tool = json!({"toolCallId":"edit","title":"Move","status":"completed","content":[{
            "type":"diff","changes":[{"operation":"move","oldPath":"old.md","path":"new.md"}],
            "patch":{"format":"git_patch","text":"diff --git old.md new.md\nrename from old.md\nrename to new.md\n--- old.md\n+++ new.md\n@@ -2 +2 @@\n-b\n+B\n@@ -4 +4 @@\n-d\n+D\n"}
        }]});
        normalize_tool(&mut tool);
        let call = decode(tool).unwrap();
        let diffs = ToolDiffState::default();
        let missing = diffs.normalized_diffs_for_tool_call("s", &call);
        assert_eq!(missing.len(), 2);
        assert!(missing.iter().all(|d| !d.reversible));
        diffs.register_file_baseline("s", "old.md", "a\nb\nc\nd\ne\n".into());
        let full = diffs.normalized_diffs_for_tool_call("s", &call);
        assert_eq!(full.len(), 1);
        assert_eq!(full[0].kind, "move");
        assert!(full[0].reversible);
        assert_eq!(full[0].new_text.as_deref(), Some("a\nB\nc\nD\ne\n"));
        assert_eq!(full[0].hunks.as_ref().unwrap().len(), 2);
    }

    fn add_call(id: &str, path: &str, status: &str) -> ToolCall {
        let mut tool = json!({"toolCallId":id, "title":"Add file", "status":status, "content":[{
            "type":"diff", "changes":[{"operation":"add","path":path}],
            "patch":{"format":"git_patch","text":"diff --git a/note.md b/note.md\nnew file mode 100644\n--- /dev/null\n+++ b/note.md\n@@ -0,0 +1 @@\n+new\n"}
        }]});
        normalize_tool(&mut tool);
        decode(tool).unwrap()
    }

    #[test]
    fn add_file_preserves_the_pre_write_snapshot_for_each_path() {
        let root = tempfile::tempdir().unwrap();
        let state = ToolDiffState::default();
        state.register_session_cwd("s", root.path().into());
        let existing = root.path().join("existing.md");
        std::fs::write(&existing, "original\n").unwrap();
        let mut tool = add_call("edit", existing.to_str().unwrap(), "in_progress");
        tool.content
            .extend(add_call("edit", "fresh.md", "in_progress").content);
        state.normalized_diffs_for_tool_call("s", &tool);
        std::fs::write(existing, "new\n").unwrap();
        std::fs::write(root.path().join("fresh.md"), "new\n").unwrap();
        tool.status = ToolCallStatus::Completed;
        let diffs = state.normalized_diffs_for_tool_call("s", &tool);
        assert_eq!(diffs[0].kind, "update");
        assert_eq!(diffs[0].old_text.as_deref(), Some("original\n"));
        assert_eq!(diffs[0].new_text.as_deref(), Some("new\n"));
        assert_eq!(diffs[1].kind, "add");
        assert!(diffs[1].old_text.is_none());
        assert!(diffs.iter().all(|d| d.reversible));
    }

    #[test]
    fn late_or_unreadable_adds_never_authorize_deletion() {
        let root = tempfile::tempdir().unwrap();
        let state = ToolDiffState::default();
        state.register_session_cwd("s", root.path().into());
        std::fs::write(root.path().join("same.md"), "new\n").unwrap();
        std::fs::write(root.path().join("binary"), [0xff]).unwrap();
        state.register_file_baseline("s", "open.md", "unsaved".into());
        for (path, status) in [
            ("open.md", "in_progress"),
            ("same.md", "in_progress"),
            ("binary", "pending"),
            ("../unknown", "pending"),
            ("late.md", "completed"),
        ] {
            let tool = add_call("edit", path, status);
            assert!(!state.normalized_diffs_for_tool_call("s", &tool)[0].reversible);
        }
    }

    #[test]
    fn omitted_patch_keeps_location_without_inventing_file_contents() {
        let mut tool = json!({"content":[{"type":"diff","changes":[{"operation":"modify","path":"large.md"}]}]});
        normalize_tool(&mut tool);
        assert_eq!(tool["locations"][0]["path"], "large.md");
        assert_eq!(tool["content"], json!([]));
    }
}
