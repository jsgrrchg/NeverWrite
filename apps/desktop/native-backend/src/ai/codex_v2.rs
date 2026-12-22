//! The packaged Codex adapter uses ACP v2. Keep its wire types at this boundary
//! and share the application's permission, history and transcript projections.
use super::*;
use agent_client_protocol::{
    v2::{self, schema as wire},
    Error, ErrorCode, Result as AcpResult,
};
type Connection = v2::ConnectionTo<Agent>;

pub(super) fn is_packaged(args: &[String]) -> bool {
    matches!(args, [entry] if Path::new(entry).ends_with("dist/index.js"))
}

fn decode<T: serde::de::DeserializeOwned>(value: Value) -> AcpResult<T> {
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

#[derive(Default)]
pub(super) struct Turns {
    // v2 acknowledges insertion before the turn ends. Only idle ends a turn.
    pending: Mutex<HashMap<String, PendingTurn>>,
    replaying: Option<String>,
    prompts: codex_prompts::Prompts,
    // Updates that arrived before the session was registered. Without its
    // parent, a child or a turn resumed by Codex would be dropped.
    pub(super) held: tokio::sync::Mutex<Option<Vec<wire::UpdateSessionNotification>>>,
    registered: tokio::sync::watch::Sender<bool>,
}

struct PendingTurn {
    message: String,
    /// False for turns Codex starts on its own, such as goal continuations.
    prompted: bool,
    finished: tokio::sync::watch::Sender<()>,
}

impl PendingTurn {
    fn new(message: String, prompted: bool) -> Self {
        Self {
            message,
            prompted,
            finished: tokio::sync::watch::Sender::new(()),
        }
    }
}

impl Turns {
    fn prompted(&self, id: &str) -> Option<bool> {
        let pending = self.pending.lock().unwrap();
        pending.get(id).map(|turn| turn.prompted)
    }

    fn begin_unprompted(&self, client: &NativeAcpClient, id: &str) {
        if self.prompted(id).is_some() || !client.is_root_session(id) {
            return;
        }
        let turn = PendingTurn::new(client.begin_message(id), false);
        self.pending.lock().unwrap().insert(id.to_owned(), turn);
        client.begin_session_turn(id, None);
    }

    /// Returns the new turn's message, or None while another prompt is running.
    pub(super) fn begin_prompted(&self, client: &NativeAcpClient, id: &str) -> Option<String> {
        match self.prompted(id) {
            Some(true) => return None,
            // Codex now reports a single idle, after the prompt completes.
            Some(false) => client.end_text_streams_before_activity(id),
            None => {}
        }
        let message = client.begin_message(id);
        let turn = PendingTurn::new(message.clone(), true);
        let replaced = self.pending.lock().unwrap().insert(id.to_owned(), turn);
        if let Some(turn) = replaced {
            let _ = turn.finished.send(());
        }
        Some(message)
    }

    pub(super) async fn session_registered(&self, client: &NativeAcpClient) {
        // Keep the lock while replaying so newer updates stay behind older ones.
        let mut held = self.held.lock().await;
        for notification in held.take().unwrap_or_default() {
            // The connection also skips updates it cannot decode.
            let _ = self.apply(client, notification).await;
        }
        self.registered.send_replace(true);
    }

    fn finish(
        &self,
        client: &NativeAcpClient,
        id: &str,
        expected: Option<&str>,
        error: Option<String>,
    ) {
        let turn = {
            let mut pending = self.pending.lock().unwrap();
            // A late rejection of an earlier request cannot end its successor.
            if expected
                .is_some_and(|message| pending.get(id).is_none_or(|turn| turn.message != message))
            {
                return;
            }
            pending.remove(id)
        };
        let Some(turn) = turn else { return };
        if let Ok(mut state) = client.session_state.lock() {
            if let Some(managed) = state.sessions.get_mut(id) {
                managed.session.status = if error.is_some() {
                    AiSessionStatus::Error
                } else {
                    AiSessionStatus::Idle
                };
            }
        }
        if let Some(message) = error {
            // A successful turn completion removes the queued item and starts
            // the next one. Close only the current text segment on failure.
            client.end_text_streams_before_activity(id);
            client.emit(
                AI_SESSION_ERROR_EVENT,
                AiSessionErrorPayload {
                    session_id: Some(id.to_owned()),
                    message,
                },
            );
        } else {
            client.end_thinking(id);
            client.end_user_message(id);
            client.complete_assistant_turn(id, &turn.message);
        }
        let _ = turn.finished.send(());
    }

    fn cancel(&self, cx: &Connection, id: String, response: mpsc::Sender<Result<(), String>>) {
        let finished = self
            .pending
            .lock()
            .unwrap()
            .get(&id)
            .map(|turn| turn.finished.subscribe());
        let result = cx
            .send_notification(wire::CancelSessionNotification::new(id))
            .map_err(|error| error.to_string());
        match (result, finished) {
            (Ok(()), Some(mut finished)) => {
                // Keep servicing commands and permission requests until idle.
                tokio::spawn(async move {
                    let result =
                        match tokio::time::timeout(Duration::from_secs(15), finished.changed())
                            .await
                        {
                            Ok(Ok(())) => Ok(()),
                            Ok(Err(_)) => Err("Codex disconnected during cancellation.".into()),
                            Err(_) => Err("Timed out waiting for Codex to stop.".into()),
                        };
                    let _ = response.send(result);
                });
            }
            // Children have no local prompt. Their own state controls the UI.
            (result, _) => {
                let _ = response.send(result);
            }
        }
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
        let mut payload = json!(notification);
        let id = notification.session_id.0.to_string();
        let update = &mut payload["update"];
        if update["sessionUpdate"] == "replay_complete" {
            if self.replaying.as_deref() == Some(&id) {
                client
                    .suppress_replayed_session_events
                    .store(false, Ordering::Relaxed);
            }
            return Ok(());
        }
        if client
            .suppress_replayed_session_events
            .load(Ordering::Relaxed)
        {
            return Ok(());
        }
        match update["sessionUpdate"].as_str() {
            Some("subagent_update") => {
                let parent = client.resolve_app_session_id(&id, None);
                let background = update["state"]["background"].as_array().map(Vec::len);
                client.child_update(&parent, decode(update.take())?, background);
                return Ok(());
            }
            Some("state_update") => {
                let parent =
                    client.session_state.lock().ok().and_then(|state| {
                        state.sessions.get(&id)?.session.parent_session_id.clone()
                    });
                if let Some(parent) = parent {
                    let background = update["background"].as_array().map(Vec::len);
                    client.child_update(
                        &parent,
                        decode(json!({"sessionId":id, "state":update}))?,
                        background,
                    );
                    return Ok(());
                }
                match update["state"].as_str() {
                    Some("running" | "requires_action") => self.begin_unprompted(client, &id),
                    // Snapshots, sent when background work changes, have no stop
                    // reason. They can precede the turn of a prompt just sent.
                    Some("idle")
                        if update["stopReason"].is_null() && self.prompted(&id) == Some(true) => {}
                    Some("idle") => {
                        let error =
                            (update["stopReason"] == "error").then(|| turn_failure_message(update));
                        self.finish(client, &id, None, error);
                    }
                    // Codex lost track of a turn that no prompt will complete.
                    Some("unknown") if self.prompted(&id) == Some(false) => {
                        self.finish(client, &id, None, None);
                    }
                    _ => {}
                }
                return Ok(());
            }
            Some("terminal_update" | "terminal_output_chunk") => {
                // Codex uses the tool call id as its terminal id. Retain the
                // existing activity summary without exposing terminal controls.
                let Some(terminal) = update["terminalId"].as_str() else {
                    return Ok(());
                };
                let key = call_state_key(&id, terminal);
                let snapshot = update.get("output");
                let encoded = snapshot.map_or(&update["data"], |o| &o["data"]);
                if let Some(bytes) = encoded
                    .as_str()
                    .and_then(|data| BASE64_STANDARD.decode(data).ok())
                {
                    let mut outputs = client.terminal_output.lock().unwrap();
                    let buffer = outputs.entry(key.clone()).or_default();
                    if snapshot.is_some() {
                        buffer.clear();
                    }
                    buffer.push_str(&String::from_utf8_lossy(&bytes));
                    trim_terminal_buffer(buffer);
                } else if snapshot.is_some_and(Value::is_null) {
                    client.terminal_output.lock().unwrap().remove(&key);
                }
                if let Some(exit) = update.get("exitStatus") {
                    let mut exits = client.terminal_exit.lock().unwrap();
                    if exit.is_null() {
                        exits.remove(&key);
                    } else {
                        exits.insert(
                            key,
                            TerminalExitMeta {
                                exit_code: exit["exitCode"].as_i64(),
                                signal: exit["signal"].as_str().map(str::to_string),
                            },
                        );
                    }
                }
                return Ok(());
            }
            Some("notice") => {
                let title = update["title"].as_str().unwrap_or("Codex");
                let description = update["description"].as_str();
                if client.is_root_session(&id) && self.prompted(&id).is_none() {
                    // Codex also warns while a chat opens. Without a turn to
                    // complete it, a message would leave the chat streaming.
                    let payload = AiStatusEventPayload {
                        session_id: id.clone(),
                        event_id: client.next_message_id(&id, "notice"),
                        kind: "notice".to_string(),
                        status: "completed".to_string(),
                        title: title.to_string(),
                        started_at_ms: None,
                        detail: description.map(ToString::to_string),
                        emphasis: update["severity"].as_str().unwrap_or("info").to_string(),
                        tool_action: None,
                    };
                    client.emit(AI_STATUS_EVENT, payload);
                    return Ok(());
                }
                let text = description.map_or_else(
                    || title.to_string(),
                    |description| format!("{title}\n{description}"),
                );
                *update = json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":text}});
            }
            Some("config_option_update") => {
                let options = config_options(update["configOptions"].take())?;
                update["configOptions"] = json!(options);
            }
            Some("plan_update") if update["plan"]["entries"].is_array() => {
                *update = json!({"sessionUpdate":"plan","entries":update["plan"]["entries"]});
            }
            Some("tool_call_update") => normalize_tool(update),
            Some("available_commands_update") => {
                if !client.is_child_session(&id) {
                    self.prompts.merge(&mut update["availableCommands"]);
                }
            }
            Some(
                "agent_message_chunk"
                | "agent_thought_chunk"
                | "user_message_chunk"
                | "session_info_update"
                | "usage_update"
                | "session_message"
                | "session_message_chunk",
            ) => {}
            _ => return Ok(()),
        }
        client.session_notification(decode(payload)?).await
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
    let turns = Arc::new(Turns {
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
                    let turns = turns.clone();
                    async move |req: wire::RequestPermissionRequest, responder, cx: Connection| {
                        let c = c.clone();
                        let mut registered = turns.registered.subscribe();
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
                    let turns = turns.clone();
                    async move |n: wire::UpdateSessionNotification, _cx: Connection| {
                        turns.notify(&c, n).await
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
        turns.prompts.merge(&mut catalog);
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
                    if let Err(error) = turns.prompts.expand(&mut prompt) {
                        let _ = response_tx.send(Err(error));
                        continue;
                    }
                    let blocks = decode(json!(prompt))?;
                    let Some(message) = turns.begin_prompted(&client, &session_id) else {
                        let _ = response_tx.send(Err("A Codex turn is already active".into()));
                        continue;
                    };
                    // Publish before acknowledging the command so cancel cannot overtake it.
                    let request =
                        cx.send_request(wire::PromptRequest::new(session_id.clone(), blocks));
                    let turns = turns.clone();
                    let c = client.clone();
                    tokio::spawn(async move {
                        if let Err(error) = request.block_task().await {
                            // Stopping before Codex records the prompt is not a failure.
                            let cancelled = error.code == ErrorCode::REQUEST_CANCELLED;
                            let failure = (!cancelled).then(|| error.to_string());
                            turns.finish(&c, &session_id, Some(&message), failure);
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
                    turns.cancel(&cx, session_id, response_tx);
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
                Some(AcpCommand::Registered) => turns.session_registered(&client).await,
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
