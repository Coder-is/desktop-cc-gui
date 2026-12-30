//! Work an engine keeps running beside the conversation: Claude's
//! `run_in_background` commands and agents, Codex commands the model went on
//! without. The run reports full snapshots ([`BackgroundWork`], kept in the
//! registry); the chat UI lists them and can stop one without stopping the
//! conversation.

use super::registry::ProcessRegistry;
use crate::event_sink::EventSink;
use serde::Serialize;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

/// How long an engine may take to acknowledge a stop. Measured: Claude Code
/// 2.1.358 and codex-cli 0.180 both answer within 100 ms, mid-turn or idle.
const STOP_REPLY_TIMEOUT: Duration = Duration::from_secs(10);
/// A command is shown on one line (plus its tooltip); a heredoc is not.
const MAX_COMMAND_CHARS: usize = 500;
static NEXT_STOP_REQUEST: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum BackgroundTaskKind {
    Command,
    Agent,
    Other,
}

/// One entry that is still running.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundTask {
    /// The engine's own handle: Claude's task id, Codex's process id.
    pub id: String,
    pub kind: BackgroundTaskKind,
    /// The model's description of it; empty when the engine gave none.
    pub title: String,
    /// The shell command, when it is one and the engine reported it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    /// Unix milliseconds.
    pub started_at: i64,
}

/// How this run's engine stops one task. Backend only: the frontend names a
/// listed task, never a protocol method or a thread.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Stopper {
    Claude,
    Codex { thread_id: String },
}

/// One run's background work, as its engine last reported it.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundWork {
    pub run_id: String,
    pub engine: String,
    pub session_id: Option<String>,
    pub tasks: Vec<BackgroundTask>,
    #[serde(skip)]
    pub(crate) stopper: Stopper,
    /// Where the list was published, so whoever ends the run can empty it.
    #[serde(skip)]
    pub(crate) sink: Arc<EventSink>,
}

impl BackgroundWork {
    /// Tell the UI nothing of this run is left. The run's own event counter is
    /// gone on some of these paths, and the chat does not read it.
    pub(crate) fn publish_ended(&self) {
        // Also reached from `Drop`, where the sink's flush timer may have no
        // runtime left to run on; there is no UI to tell by then either.
        if self.tasks.is_empty() || tokio::runtime::Handle::try_current().is_err() {
            return;
        }
        self.sink.push(json!({
            "runId": self.run_id,
            "sessionId": self.session_id,
            "engine": self.engine,
            "seq": 0,
            "kind": "background_tasks",
            "data": { "tasks": [] },
            "ts": now_ms(),
        }));
    }
}

pub(crate) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// The command as the list shows it: one line, bounded.
pub(crate) fn display_command(command: &str) -> Option<String> {
    let line = command.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.is_empty() {
        return None;
    }
    Some(line.chars().take(MAX_COMMAND_CHARS).collect())
}

fn stop_frame(stopper: &Stopper, request_id: &str, task_id: &str) -> Value {
    match stopper {
        Stopper::Claude => json!({
            "type": "control_request",
            "request_id": request_id,
            "request": { "subtype": "stop_task", "task_id": task_id },
        }),
        Stopper::Codex { thread_id } => json!({
            "jsonrpc": "2.0",
            "id": request_id,
            "method": "thread/backgroundTerminals/terminate",
            "params": { "threadId": thread_id, "processId": task_id },
        }),
    }
}

/// Stop one listed task and leave everything else of the run alone.
/// `Ok(false)` = it was already over when the request got there.
pub(crate) async fn stop(
    registry: &ProcessRegistry,
    run_id: &str,
    task_id: &str,
) -> Result<bool, String> {
    let Some(stopper) = registry.background_stopper(run_id, task_id) else {
        return Ok(false);
    };
    let request_id = format!(
        "ccgui-stop-task-{}",
        NEXT_STOP_REQUEST.fetch_add(1, Ordering::Relaxed)
    );
    let frame = stop_frame(&stopper, &request_id, task_id);
    let answer = registry
        .ask(run_id, &request_id, frame, STOP_REPLY_TIMEOUT)
        .await;
    // Whatever went wrong, a task that is no longer listed is not running: it
    // finished by itself, or the whole run ended under the request.
    let listed = || registry.background_stopper(run_id, task_id).is_some();
    let value = match answer {
        Ok(value) => value,
        Err(_) if !listed() => return Ok(false),
        Err(error) => return Err(error.into()),
    };
    match stopper {
        // Claude also answers success for an id it does not know, so the
        // answer proves nothing. Its updated list precedes the answer on the
        // same pipe, which makes the list the evidence.
        Stopper::Claude if listed() => {
            Err("the engine accepted the request but still lists the task as running".to_string())
        }
        Stopper::Claude => Ok(true),
        Stopper::Codex { .. } => match value.get("terminated").and_then(Value::as_bool) {
            Some(true) => Ok(true),
            _ if !listed() => Ok(false),
            _ => Err("the engine could not stop this command".to_string()),
        },
    }
}

/// Stop one background task of a run; the conversation goes on.
#[tauri::command]
pub async fn stop_background_task(
    state: tauri::State<'_, crate::AppState>,
    run_id: String,
    task_id: String,
) -> Result<bool, String> {
    stop(&state.processes, &run_id, &task_id).await
}

/// Everything still running in the background, for a UI that (re)loads while
/// it runs: the events that built the list are gone by then.
#[tauri::command]
pub async fn background_tasks(
    state: tauri::State<'_, crate::AppState>,
) -> Result<Vec<BackgroundWork>, String> {
    Ok(state.processes.background_work())
}

/// Commands of the running Codex turn that have not ended.
///
/// Codex reports a command's start and end, never "now in the background". A
/// command is in the background once the model has gone on without it, and the
/// next response only starts when every call of the previous one has returned
/// (finished, or handed back still running). So: a token usage report after
/// the command's start (a response ended), then any later item.
#[derive(Default)]
pub(crate) struct RunningCommands(Vec<RunningCommand>);

struct RunningCommand {
    item_id: String,
    response_ended: bool,
    background: bool,
    task: BackgroundTask,
}

impl RunningCommands {
    pub(crate) fn started(&mut self, item: &Value) {
        let text = |key: &str| {
            item.get(key)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
        };
        // No process id: this command cannot outlive its call.
        let (Some(item_id), Some(process_id)) = (text("id"), text("processId")) else {
            return;
        };
        if self.0.iter().any(|running| running.item_id == item_id) {
            return;
        }
        // The item's command is wrapped (`powershell.exe -Command '…'`); a
        // lone action carries what the model actually wrote.
        let action = item
            .get("commandActions")
            .and_then(Value::as_array)
            .filter(|actions| actions.len() == 1)
            .and_then(|actions| actions[0].get("command"))
            .and_then(Value::as_str);
        self.0.push(RunningCommand {
            item_id: item_id.to_string(),
            response_ended: false,
            background: false,
            task: BackgroundTask {
                id: process_id.to_string(),
                kind: BackgroundTaskKind::Command,
                title: String::new(),
                command: action.or_else(|| text("command")).and_then(display_command),
                started_at: item
                    .get("startedAtMs")
                    .and_then(Value::as_i64)
                    .filter(|at| *at > 0)
                    .unwrap_or_else(now_ms),
            },
        });
    }

    /// True when the background list changed.
    pub(crate) fn ended(&mut self, item_id: &str) -> bool {
        let Some(at) = self.0.iter().position(|running| running.item_id == item_id) else {
            return false;
        };
        self.0.remove(at).background
    }

    pub(crate) fn response_ended(&mut self) {
        for running in &mut self.0 {
            running.response_ended = true;
        }
    }

    /// The model produced something new. True when the background list changed.
    pub(crate) fn model_went_on(&mut self) -> bool {
        let mut changed = false;
        for running in &mut self.0 {
            if running.response_ended && !running.background {
                running.background = true;
                changed = true;
            }
        }
        changed
    }

    pub(crate) fn background(&self) -> Vec<BackgroundTask> {
        self.0
            .iter()
            .filter(|running| running.background)
            .map(|running| running.task.clone())
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::registry::ChildEntry;
    use crate::event_sink::Emit;
    use std::collections::HashMap;
    use std::sync::Mutex;
    use tokio::sync::Mutex as TokioMutex;

    #[derive(Default)]
    struct Collected(Mutex<Vec<Value>>);
    impl Emit for Collected {
        fn emit_json(&self, _name: &str, raw: &str) {
            let batch: Vec<Value> = serde_json::from_str(raw).unwrap();
            self.0.lock().unwrap().extend(batch);
        }
    }

    fn task(id: &str) -> BackgroundTask {
        BackgroundTask {
            id: id.to_string(),
            kind: BackgroundTaskKind::Command,
            title: "dev server".to_string(),
            command: Some("npm run dev".to_string()),
            started_at: 1,
        }
    }

    fn work(sink: &Arc<EventSink>, stopper: Stopper, ids: &[&str]) -> BackgroundWork {
        BackgroundWork {
            run_id: "run".to_string(),
            engine: "claude".to_string(),
            session_id: Some("s-1".to_string()),
            tasks: ids.iter().map(|id| task(id)).collect(),
            stopper,
            sink: Arc::clone(sink),
        }
    }

    /// A registry whose run "run" can be written to.
    fn writable_run() -> (Arc<ProcessRegistry>, tokio::process::Child) {
        let mut child = tokio::process::Command::new(if cfg!(windows) { "sort" } else { "cat" })
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let registry = Arc::new(ProcessRegistry::default());
        registry.insert(
            "run".to_string(),
            ChildEntry {
                child: None,
                pid: child.id().unwrap(),
                run_id: "run".to_string(),
                killed: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                reader_abort: Arc::new(std::sync::OnceLock::new()),
                stdin: Some(Arc::new(TokioMutex::new(child.stdin.take()))),
                questions: Arc::new(Mutex::new(HashMap::new())),
                plans: Arc::new(Mutex::new(HashMap::new())),
            },
        );
        (registry, child)
    }

    /// Ask to stop `task_id`; `engine` plays the engine's side with the id of
    /// the request it received.
    async fn stop_with(
        registry: &Arc<ProcessRegistry>,
        task_id: &str,
        engine: impl FnOnce(&str),
    ) -> Result<bool, String> {
        let stopping = tokio::spawn({
            let registry = Arc::clone(registry);
            let task_id = task_id.to_string();
            async move { stop(&registry, "run", &task_id).await }
        });
        let request_id = loop {
            if let Some(id) = registry.pending_rpc_ids("run").pop() {
                break id;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        };
        engine(&request_id);
        let result = stopping.await.unwrap();
        assert!(registry.pending_rpc_ids("run").is_empty(), "no request may leak");
        result
    }

    fn sink() -> (Arc<Collected>, Arc<EventSink>) {
        let collected = Arc::new(Collected::default());
        let sink = EventSink::new(collected.clone());
        (collected, sink)
    }

    #[test]
    fn stop_frames_speak_each_engines_protocol() {
        assert_eq!(
            stop_frame(&Stopper::Claude, "r-1", "a"),
            json!({
                "type": "control_request",
                "request_id": "r-1",
                "request": { "subtype": "stop_task", "task_id": "a" },
            })
        );
        assert_eq!(
            stop_frame(&Stopper::Codex { thread_id: "t-1".to_string() }, "r-2", "44134"),
            json!({
                "jsonrpc": "2.0",
                "id": "r-2",
                "method": "thread/backgroundTerminals/terminate",
                "params": { "threadId": "t-1", "processId": "44134" },
            })
        );
    }

    /// Claude answers success for any id, so the list is what counts.
    #[tokio::test]
    async fn claude_stop_trusts_the_list_not_the_answer() {
        let (registry, _child) = writable_run();
        let (_, sink) = sink();
        registry.set_background(work(&sink, Stopper::Claude, &["a", "b"]));

        // The engine drops the task from its list, then acknowledges.
        let stopped = stop_with(&registry, "a", |request_id| {
            registry.set_background(work(&sink, Stopper::Claude, &["b"]));
            registry.resolve_pending_rpc_reply("run", request_id, Ok(json!({})));
        })
        .await;
        assert_eq!(stopped, Ok(true));

        let still_there = stop_with(&registry, "b", |request_id| {
            registry.resolve_pending_rpc_reply("run", request_id, Ok(json!({})));
        })
        .await;
        assert!(still_there.unwrap_err().contains("still lists"));
    }

    #[tokio::test]
    async fn codex_stop_reports_what_the_server_says() {
        let (registry, _child) = writable_run();
        let (_, sink) = sink();
        let stopper = Stopper::Codex { thread_id: "t-1".to_string() };
        registry.set_background(work(&sink, stopper, &["44134"]));
        for (terminated, expected) in [
            (true, Ok(true)),
            (false, Err("the engine could not stop this command".to_string())),
        ] {
            let result = stop_with(&registry, "44134", |request_id| {
                registry.resolve_pending_rpc_reply(
                    "run",
                    request_id,
                    Ok(json!({ "terminated": terminated })),
                );
            })
            .await;
            assert_eq!(result, expected);
        }
    }

    /// The engine's refusal reaches the user, unless the task ended meanwhile.
    #[tokio::test]
    async fn a_refused_stop_is_an_error_only_while_the_task_still_runs() {
        let (registry, _child) = writable_run();
        let (_, sink) = sink();
        registry.set_background(work(&sink, Stopper::Claude, &["a"]));
        for (gone, expected) in [(false, Err("no such task".to_string())), (true, Ok(false))] {
            let result = stop_with(&registry, "a", |request_id| {
                if gone {
                    registry.set_background(work(&sink, Stopper::Claude, &[]));
                }
                registry.resolve_pending_rpc_reply(
                    "run",
                    request_id,
                    Err("no such task".to_string()),
                );
            })
            .await;
            assert_eq!(result, expected);
        }
    }

    /// The run ending under the request took the task with it.
    #[tokio::test]
    async fn a_run_that_ends_under_the_request_is_not_an_error() {
        let (registry, _child) = writable_run();
        let (_, sink) = sink();
        registry.set_background(work(&sink, Stopper::Claude, &["a"]));
        let result = stop_with(&registry, "a", |_| {
            registry.release_background("run");
            registry.settle_pending_rpc_replies("run");
        })
        .await;
        assert_eq!(result, Ok(false));
    }

    /// Nothing reaches the engine for a task it never listed, and a closed
    /// pipe is reported instead of being waited out.
    #[tokio::test]
    async fn an_unlisted_task_sends_nothing_and_a_dead_pipe_is_an_error() {
        let (registry, _child) = writable_run();
        let (_, sink) = sink();
        assert_eq!(stop(&registry, "run", "a").await, Ok(false));
        registry.set_background(work(&sink, Stopper::Claude, &["a"]));
        assert_eq!(stop(&registry, "run", "other").await, Ok(false));
        assert_eq!(stop(&registry, "other-run", "a").await, Ok(false));

        registry.get("run").and_then(|entry| entry.stdin).unwrap().lock().await.take();
        assert!(stop(&registry, "run", "a").await.unwrap_err().contains("closed"));
        assert!(registry.pending_rpc_ids("run").is_empty());
    }

    #[test]
    fn ending_a_run_without_a_runtime_does_not_panic() {
        let (_, sink) = sink();
        let registry = ProcessRegistry::default();
        registry.set_background(work(&sink, Stopper::Claude, &["a"]));
        registry.release_background("run");
        assert!(registry.background_work().is_empty());
    }

    #[tokio::test]
    async fn ending_a_run_empties_its_list_once() {
        let (collected, sink) = sink();
        let registry = ProcessRegistry::default();
        assert!(registry.set_background(work(&sink, Stopper::Claude, &["a"])));
        assert!(!registry.set_background(work(&sink, Stopper::Claude, &["a"])), "unchanged");
        assert_eq!(registry.background_work().len(), 1);

        registry.release_background("run");
        registry.release_background("run");
        sink.flush();
        assert!(registry.background_work().is_empty());
        let events = collected.0.lock().unwrap();
        assert_eq!(events.len(), 1, "{events:?}");
        assert_eq!(events[0]["kind"], "background_tasks");
        assert_eq!(events[0]["data"], json!({ "tasks": [] }));
        assert_eq!(events[0]["sessionId"], "s-1");
    }

    fn command_item(id: &str, process: Option<&str>, command: &str) -> Value {
        json!({
            "type": "commandExecution", "id": id, "processId": process,
            "command": format!("powershell.exe -Command '{command}'"),
            "commandActions": [{ "type": "unknown", "command": command }],
            "startedAtMs": 1_798_511_765_362_i64,
        })
    }

    /// Order measured against codex-cli 0.180: parallel calls start together,
    /// the usage report comes when the response is over, the next response
    /// opens with a new item.
    #[test]
    fn a_codex_command_is_background_once_the_model_went_on_without_it() {
        let mut running = RunningCommands::default();
        assert!(!running.model_went_on());
        running.started(&command_item("i-1", Some("44134"), "npm run dev"));
        assert!(!running.model_went_on(), "a parallel call is not a new response");
        running.started(&command_item("i-2", Some("53975"), "npm test"));
        assert!(!running.ended("i-2"), "a foreground command never was in the list");
        running.response_ended();
        assert!(running.background().is_empty(), "not before the next response starts");
        assert!(running.model_went_on());
        assert!(!running.model_went_on(), "unchanged");
        let listed = running.background();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, "44134");
        assert_eq!(listed[0].command.as_deref(), Some("npm run dev"));
        assert_eq!(listed[0].started_at, 1_798_511_765_362);
        assert!(running.ended("i-1"));
        assert!(running.background().is_empty());
        assert!(!running.ended("unknown"));
    }

    #[test]
    fn a_command_without_a_process_or_with_several_actions_is_handled() {
        let mut running = RunningCommands::default();
        running.started(&command_item("i-1", None, "ls"));
        let mut item = command_item("i-2", Some("7"), "a");
        item["command"] = json!("a &&\n  b");
        item["commandActions"] = json!([{ "command": "a" }, { "command": "b" }]);
        running.started(&item);
        running.started(&item);
        running.response_ended();
        running.model_went_on();
        let listed = running.background();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].command.as_deref(), Some("a && b"));
    }

    #[test]
    fn a_shown_command_is_one_bounded_line() {
        assert_eq!(display_command("  \n "), None);
        assert_eq!(display_command("echo a\n\techo b").as_deref(), Some("echo a echo b"));
        assert_eq!(display_command(&"长".repeat(900)).unwrap().chars().count(), MAX_COMMAND_CHARS);
    }
}
