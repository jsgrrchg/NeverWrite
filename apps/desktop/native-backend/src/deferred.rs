//! Runs requests that wait on an AI runtime outside the RPC loop, so saving
//! notes and every other request keep working in the meantime.
use std::collections::{HashMap, VecDeque};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Arc, Mutex};
use std::thread;

use serde_json::Value;

type RpcResult = Result<Value, String>;
type Job = Box<dyn FnOnce() + Send>;

pub(crate) enum Step {
    Done(RpcResult),
    /// Keeps waiting for the answer without holding back the rest of its lane.
    Wait(Box<dyn FnOnce() -> RpcResult + Send>),
}

pub(crate) struct Deferred {
    /// Requests in a lane run one at a time, in the order they arrived.
    lane: Option<String>,
    run: Box<dyn FnOnce() -> Step + Send>,
}

impl Deferred {
    pub(crate) fn new(
        lane: Option<String>,
        run: impl FnOnce() -> RpcResult + Send + 'static,
    ) -> Self {
        Self::with_steps(lane, move || Step::Done(run()))
    }

    pub(crate) fn with_steps(
        lane: Option<String>,
        run: impl FnOnce() -> Step + Send + 'static,
    ) -> Self {
        Self {
            lane,
            run: Box::new(run),
        }
    }
}

#[derive(Clone, Default)]
pub(crate) struct Lanes(Arc<Mutex<HashMap<String, VecDeque<Job>>>>);

impl Lanes {
    pub(crate) fn start(
        &self,
        request: Deferred,
        respond: impl FnOnce(RpcResult) + Send + 'static,
    ) {
        let Deferred { lane, run } = request;
        let job = move || match answer(run) {
            Ok(Step::Done(result)) => respond(result),
            Ok(Step::Wait(wait)) => {
                thread::spawn(move || respond(answer(wait).and_then(|result| result)));
            }
            Err(error) => respond(Err(error)),
        };
        match lane {
            Some(lane) => self.push(lane, Box::new(job)),
            None => {
                thread::spawn(job);
            }
        }
    }

    fn push(&self, lane: String, job: Job) {
        let mut lanes = self.0.lock().unwrap();
        if let Some(queue) = lanes.get_mut(&lane) {
            queue.push_back(job);
            return;
        }
        lanes.insert(lane.clone(), VecDeque::from([job]));
        drop(lanes);
        let lanes = self.clone();
        thread::spawn(move || {
            while let Some(job) = lanes.next(&lane) {
                job();
            }
        });
    }

    fn next(&self, lane: &str) -> Option<Job> {
        let mut lanes = self.0.lock().unwrap();
        let job = lanes.get_mut(lane)?.pop_front();
        if job.is_none() {
            lanes.remove(lane);
        }
        job
    }
}

/// A panic must still answer the request and leave its lane working.
fn answer<T>(run: impl FnOnce() -> T) -> Result<T, String> {
    catch_unwind(AssertUnwindSafe(run)).map_err(|_| "The request failed unexpectedly.".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::mpsc;
    use std::time::Duration;

    #[test]
    fn lanes_keep_their_order_without_blocking_each_other() {
        let lanes = Lanes::default();
        let (answers_tx, answers) = mpsc::channel();
        let start = |request, name: &'static str| {
            let answers = answers_tx.clone();
            lanes.start(request, move |result| {
                answers.send((name, result)).unwrap();
            });
        };
        let next = || answers.recv_timeout(Duration::from_secs(5)).unwrap();
        let chat = || Some("chat".to_string());
        let (release, blocked) = mpsc::channel::<()>();
        let (stopped, stopping) = mpsc::channel::<()>();
        start(
            Deferred::new(chat(), move || {
                blocked.recv().unwrap();
                Ok(json!(1))
            }),
            "slow",
        );
        start(
            Deferred::with_steps(chat(), move || {
                Step::Wait(Box::new(move || {
                    stopping.recv().unwrap();
                    Ok(json!(null))
                }))
            }),
            "stop",
        );
        start(Deferred::new(chat(), || panic!("expected")), "panic");
        start(Deferred::new(chat(), || Ok(json!(2))), "after");
        start(Deferred::new(None, || Ok(json!(3))), "other");
        assert_eq!(next().0, "other");
        assert!(answers.try_recv().is_err());
        release.send(()).unwrap();
        assert_eq!(next(), ("slow", Ok(json!(1))));
        let (name, result) = next();
        assert_eq!(name, "panic");
        assert!(result.is_err());
        // Waiting for the stop does not hold back the rest of the chat.
        assert_eq!(next(), ("after", Ok(json!(2))));
        stopped.send(()).unwrap();
        assert_eq!(next().0, "stop");
        while !lanes.0.lock().unwrap().is_empty() {
            thread::yield_now();
        }
    }
}
