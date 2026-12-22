//! Decides when a session's turn starts and ends, for chats and subagents
//! alike. The status and subagent fields of `AiSession` only project it.
use super::*;
use tokio::sync::watch;

/// What an agent says a session is doing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Report {
    Running,
    RequiresAction,
    /// Without a `Stop` it is a snapshot, not the end of a prompted turn.
    Idle(Option<Stop>),
    /// The agent lost track of the session.
    Unknown,
    /// A state from a newer protocol. It must not be mistaken for idle.
    Unrecognized,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Stop {
    pub(super) reason: String,
    pub(super) failure: Option<String>,
}

#[derive(Default)]
enum Phase {
    #[default]
    Idle,
    Active(Turn),
    /// The last turn failed. Only new work clears it.
    Failed,
}

struct Turn {
    /// False for turns Codex starts on its own, such as goal continuations.
    prompted: bool,
    /// The message opened for a chat's turn. Subagents open theirs on demand.
    message: Option<String>,
    finished: watch::Sender<()>,
}

impl Turn {
    fn new(prompted: bool) -> Self {
        Self {
            prompted,
            message: None,
            finished: watch::Sender::new(()),
        }
    }
}

enum Change {
    Started,
    Ended {
        turn: Option<Turn>,
        failure: Option<String>,
    },
}

#[derive(Default)]
pub(super) struct TurnState {
    phase: Phase,
    activity: Option<&'static str>,
    stop_reason: Option<String>,
}

impl TurnState {
    fn active(&self) -> Option<&Turn> {
        match &self.phase {
            Phase::Active(turn) => Some(turn),
            _ => None,
        }
    }

    fn report(&mut self, report: Report) -> Option<Change> {
        self.activity = Some(match report {
            Report::Running => "running",
            Report::RequiresAction => "requires_action",
            Report::Idle(_) => "idle",
            Report::Unknown | Report::Unrecognized => "unknown",
        });
        let prompted = self.active().map(|turn| turn.prompted);
        match report {
            Report::Running | Report::RequiresAction => {
                if prompted.is_some() {
                    return None;
                }
                self.phase = Phase::Active(Turn::new(false));
                Some(Change::Started)
            }
            // A snapshot can precede the turn of a prompt just sent, and a lost
            // prompt is still completed by its own response.
            Report::Idle(None) | Report::Unknown => {
                (prompted == Some(false)).then(|| self.end(None))
            }
            Report::Idle(Some(stop)) => {
                self.stop_reason = Some(stop.reason);
                match self.phase {
                    Phase::Active(_) => Some(self.end(stop.failure)),
                    // A subagent can be announced after it failed.
                    Phase::Idle if stop.failure.is_some() => Some(self.end(stop.failure)),
                    // The parent and the child report the same transition.
                    Phase::Idle | Phase::Failed => None,
                }
            }
            Report::Unrecognized => None,
        }
    }

    /// Returns the turn it takes over, or an error while another prompt runs.
    fn prompt(&mut self) -> Result<Option<Turn>, ()> {
        if self.active().is_some_and(|turn| turn.prompted) {
            return Err(());
        }
        match std::mem::replace(&mut self.phase, Phase::Active(Turn::new(true))) {
            Phase::Active(turn) => Ok(Some(turn)),
            Phase::Idle | Phase::Failed => Ok(None),
        }
    }

    fn reject(&mut self, message: &str, failure: Option<String>) -> Option<Change> {
        // A late rejection of an earlier prompt cannot end its successor.
        (self.active()?.message.as_deref() == Some(message)).then(|| self.end(failure))
    }

    fn end(&mut self, failure: Option<String>) -> Change {
        let phase = if failure.is_some() {
            Phase::Failed
        } else {
            Phase::Idle
        };
        let turn = match std::mem::replace(&mut self.phase, phase) {
            Phase::Active(turn) => Some(turn),
            Phase::Idle | Phase::Failed => None,
        };
        Change::Ended { turn, failure }
    }
}

impl NativeAcpClient {
    fn with_turn<T>(&self, id: &str, run: impl FnOnce(&mut TurnState) -> T) -> T {
        run(self.turns.lock().unwrap().entry(id.to_owned()).or_default())
    }

    pub(super) fn has_turn(&self, id: &str) -> bool {
        self.with_turn(id, |state| state.active().is_some())
    }

    /// Resolves when the current turn ends, if there is one.
    pub(super) fn turn_finished(&self, id: &str) -> Option<watch::Receiver<()>> {
        self.with_turn(id, |state| Some(state.active()?.finished.subscribe()))
    }

    /// Returns the new turn's message, or None while another prompt is running.
    pub(super) fn begin_prompted_turn(&self, id: &str) -> Option<String> {
        if let Some(turn) = self.with_turn(id, TurnState::prompt).ok()? {
            // Codex now reports a single idle, after the prompt completes.
            self.end_text_streams_before_activity(id);
            let _ = turn.finished.send(());
        }
        Some(self.open_turn_message(id))
    }

    pub(super) fn reject_prompt(&self, id: &str, message: &str, failure: Option<String>) {
        let change = self.with_turn(id, |state| state.reject(message, failure));
        self.apply_turn_change(id, change);
    }

    pub(super) fn report_chat(&self, id: &str, report: Report) {
        let change = self.with_turn(id, |state| state.report(report));
        self.apply_turn_change(id, change);
    }

    pub(super) fn report_child(&self, id: &str, report: Report, background: Option<usize>) {
        let (change, activity, stop_reason) = self.with_turn(id, |state| {
            let change = state.report(report);
            (change, state.activity, state.stop_reason.clone())
        });
        let session = self.update_child(id, |session| {
            session.subagent_state = activity.map(str::to_owned);
            session.subagent_stop_reason = stop_reason;
            session.subagent_background_count = background;
        });
        if let Some(session) = session {
            self.emit(AI_SESSION_UPDATED_EVENT, session);
        }
        self.apply_turn_change(id, change);
        if self.has_turn(id) {
            // A child registered again starts from an idle session.
            self.begin_session_turn(id, None);
        }
    }

    pub(super) fn update_child(
        &self,
        id: &str,
        update: impl FnOnce(&mut AiSession),
    ) -> Option<AiSession> {
        let mut state = self.session_state.lock().ok()?;
        let session = &mut state.sessions.get_mut(id)?.session;
        update(session);
        Some(session.clone())
    }

    fn open_turn_message(&self, id: &str) -> String {
        let message = self.begin_message(id);
        self.with_turn(id, |state| {
            if let Phase::Active(turn) = &mut state.phase {
                turn.message = Some(message.clone());
            }
        });
        message
    }

    fn apply_turn_change(&self, id: &str, change: Option<Change>) {
        let (turn, failure) = match change {
            None => return,
            Some(Change::Started) => {
                if self.is_root_session(id) {
                    self.open_turn_message(id);
                }
                self.begin_session_turn(id, None);
                return;
            }
            Some(Change::Ended { turn, failure }) => (turn, failure),
        };
        let child = self.session_state.lock().ok().and_then(|mut state| {
            let managed = state.sessions.get_mut(id)?;
            managed.active_turn_id = None;
            managed.session.status = if failure.is_some() {
                AiSessionStatus::Error
            } else {
                AiSessionStatus::Idle
            };
            managed.session.parent_session_id.as_ref()?;
            Some(managed.session.clone())
        });
        if failure.is_some() {
            // A completed turn removes the queued item and starts the next one.
            // Close only the current text segment on failure.
            self.end_text_streams_before_activity(id);
        } else {
            self.end_thinking(id);
            self.end_user_message(id);
            match turn.as_ref().and_then(|turn| turn.message.as_deref()) {
                Some(message) => self.complete_assistant_turn(id, message),
                None => self.end_message(id),
            }
        }
        if let Some(child) = child {
            self.emit(AI_SESSION_UPDATED_EVENT, child);
        }
        if let Some(message) = failure {
            self.emit(
                AI_SESSION_ERROR_EVENT,
                AiSessionErrorPayload {
                    session_id: Some(id.to_owned()),
                    message,
                },
            );
        }
        if let Some(turn) = turn {
            let _ = turn.finished.send(());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stop(failure: Option<&str>) -> Report {
        Report::Idle(Some(Stop {
            reason: if failure.is_some() {
                "error"
            } else {
                "end_turn"
            }
            .into(),
            failure: failure.map(Into::into),
        }))
    }

    /// "started", "ended", the failure, or "-" when nothing changes.
    fn apply(state: &mut TurnState, report: Report) -> String {
        match state.report(report) {
            None => "-".into(),
            Some(Change::Started) => "started".into(),
            Some(Change::Ended { failure, .. }) => failure.unwrap_or_else(|| "ended".into()),
        }
    }

    #[test]
    fn unprompted_turns_follow_every_report() {
        let mut state = TurnState::default();
        for (report, expected) in [
            (Report::Idle(None), "-"),
            (Report::Running, "started"),
            (Report::RequiresAction, "-"),
            (Report::Unrecognized, "-"),
            (Report::Running, "-"),
            (Report::Idle(None), "ended"),
            (Report::Running, "started"),
            (Report::Unknown, "ended"),
            (Report::Unknown, "-"),
            (Report::Running, "started"),
            (stop(None), "ended"),
            (stop(None), "-"),
        ] {
            assert_eq!(apply(&mut state, report.clone()), expected, "{report:?}");
        }
    }

    #[test]
    fn prompted_turns_end_only_with_a_reason() {
        let mut state = TurnState::default();
        assert!(matches!(state.prompt(), Ok(None)));
        assert!(state.prompt().is_err());
        for report in [Report::Idle(None), Report::Unknown, Report::Running] {
            assert_eq!(apply(&mut state, report), "-");
        }
        assert_eq!(apply(&mut state, stop(None)), "ended");
        // A prompt takes over the turn Codex had started.
        apply(&mut state, Report::Running);
        assert!(matches!(state.prompt(), Ok(Some(_))));
    }

    #[test]
    fn failures_are_reported_once_until_new_work() {
        let mut state = TurnState::default();
        assert_eq!(apply(&mut state, stop(Some("late"))), "late");
        assert_eq!(apply(&mut state, Report::Running), "started");
        assert_eq!(apply(&mut state, stop(Some("failed"))), "failed");
        for report in [stop(Some("failed")), Report::Idle(None), stop(None)] {
            assert_eq!(apply(&mut state, report), "-");
        }
        assert!(matches!(state.phase, Phase::Failed));
        assert_eq!(apply(&mut state, Report::Running), "started");
    }

    #[test]
    fn a_late_rejection_cannot_end_the_next_prompt() {
        let mut state = TurnState::default();
        state.prompt().unwrap();
        let Phase::Active(turn) = &mut state.phase else {
            panic!("expected a turn");
        };
        turn.message = Some("second".into());
        assert!(state.reject("first", None).is_none());
        assert!(state.reject("second", None).is_some());
        assert!(state.reject("second", None).is_none());
    }
}
