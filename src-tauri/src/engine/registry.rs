//! Live engine child-process registry: session/run-id keyed entries,
//! interrupt routing, and teardown sweeps.

use super::background_tasks::{BackgroundWork, Stopper};
use super::reader::READER_SETTLE_GRACE;
use super::unfinished::Journal;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use tokio::io::AsyncWriteExt;
use tokio::process::Child;
use tokio::sync::{oneshot, Mutex as TokioMutex};

// ==================== Process registry ====================

/// Live engine child processes keyed by session key (native session id once
/// known, otherwise the run id). Drop kills everything synchronously. Clone
/// is a refcount bump: the registry keys the same child under BOTH keys —
/// its run id and its session id (preassigned at spawn, or adopted via
/// `rekey`) — so either route can interrupt it.
#[derive(Clone)]
pub struct ChildEntry {
    /// The child process. `None` for virtual runs (host-stream engines): the
    /// entry then only routes interrupt to the transport task via `killed` /
    /// `reader_abort`, and `pid` is a synthetic identity token (see
    /// `next_virtual_pid`), never a real process id.
    pub child: Option<Arc<TokioMutex<Child>>>,
    pub pid: u32,
    /// The run id this entry started under; after a rekey the map key is the
    /// native session id, but the frontend may still cancel by run id.
    pub run_id: String,
    /// Set by `kill()`: a user-initiated stop is not an error — at EOF the
    /// runner commits the partial turn as done instead of pushing a bogus
    /// "exited with status …" error.
    pub killed: Arc<std::sync::atomic::AtomicBool>,
    /// Abort handle for this run's detached stdout-reader task, set by
    /// send_message right after spawn (a OnceLock so registry insertion
    /// still happens before the task starts). A child that closed stdout
    /// but refuses to die would park the reader on `wait()` forever,
    /// pinning the registry/EventSink/engine Arcs it owns: kill() aborts
    /// the reader after a settle grace, kill_all() aborts immediately.
    pub reader_abort: Arc<std::sync::OnceLock<tokio::task::AbortHandle>>,
    /// Interactive stdin kept open past the payload (`keep_stdin_open`):
    /// control responses (question answers) are written on it. Shared by the
    /// run-id and session-id entries; `None` for one-shot runs.
    pub stdin: Option<Arc<TokioMutex<Option<tokio::process::ChildStdin>>>>,
    /// Pending question requests (request_id -> full tool input) awaiting the
    /// user's answer; shared by both registry keys of the run.
    pub questions: Arc<Mutex<HashMap<String, Value>>>,
    /// 停住的计划审批原生回复上下文(plan_id -> {revision, context}):只存
    /// 后端,永不下发前端;由 respond_plan_review 按 planId+revision 消费,
    /// 运行结束时随进程一并过期(与 questions 同生命周期)。
    pub plans: Arc<Mutex<HashMap<String, Value>>>,
}

/// Launch-time settings of a run parked for a background follow-up turn.
/// A live process cannot accept new launch flags, so a send whose settings
/// differ must not be written into it — it falls back to a fresh process.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct FollowupPrefs {
    pub model: Option<String>,
    pub effort: Option<String>,
    pub permission: Option<String>,
    pub provider_id: Option<String>,
    pub memory_bot: Option<String>,
    pub allowed_tools: Option<Vec<String>>,
    /// The run mounted the computer-use driver (pre-approved). Only a
    /// computer-use send may continue it; any other send gets a fresh
    /// process, so the driver never outlives the send that opted in.
    pub computer_use: bool,
    /// The browser tab the run's `ccgui-browser` server is bound to. A send
    /// with a different (or no) tab gets a fresh process: the tools and the
    /// run token are launch-time state.
    pub browser_tab: Option<String>,
}
/// A settled run kept alive for the CLI's self-started follow-up turn.
#[derive(Debug, Clone)]
pub(crate) struct AwaitingFollowup {
    pub run_id: String,
    pub prefs: FollowupPrefs,
}

#[derive(Default)]
pub struct ProcessRegistry(
    pub Mutex<HashMap<String, ChildEntry>>,
    Mutex<HashMap<(String, String), oneshot::Sender<Result<Value, String>>>>,
    /// native session id -> settled-but-parked run waiting for a background
    /// task's self-started follow-up turn.
    Mutex<HashMap<String, AwaitingFollowup>>,
    /// Sessions being saved; leases never hold the live-process map across I/O.
    Mutex<HashSet<String>>,
    /// run id -> channel feeding the user's Claude tool-permission decisions
    /// into that run's reader loop (it owns the CLI's stdin ordering).
    pub(crate) Mutex<HashMap<String, tokio::sync::mpsc::Sender<ToolPermissionDecision>>>,
    /// Fired whenever a run or a save lease releases a session, so a deferred
    /// native edit (rename during a running turn) can retry promptly.
    tokio::sync::Notify,
    /// run id -> its background work as last reported: the only tasks the stop
    /// command acts on, and what a (re)loaded UI starts from.
    Mutex<HashMap<String, BackgroundWork>>,
    /// The chat turns running now, on disk for the next start of the app.
    Arc<Journal>,
    /// native session id -> settled run whose process only stays for a guess at
    /// the next prompt (next_prompt.rs).
    Mutex<HashMap<String, Guess>>,
);

struct Guess {
    run_id: String,
    /// What makes the CLI drop a guess it is working on and leave by itself.
    /// None = it does not, its process is ended.
    stop: Option<&'static str>,
    /// The guess is there or was given up: the process is on its way out.
    over: bool,
}

/// How long a process that only stays for its guess may take to leave when the
/// session is needed, and to go once it is killed. It takes 0.02 s, plus what
/// the user's own SessionEnd hooks need (Claude gives them 1.5 s).
const GUESS_LEAVE: std::time::Duration = std::time::Duration::from_secs(2);
const GUESS_KILL: std::time::Duration = std::time::Duration::from_secs(3);

/// Why a request to the engine of a run has no result.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Unanswered {
    /// The run is ending or has ended: nobody reads the request any more.
    RunOver(String),
    /// The engine refused, or kept silent.
    Failed(String),
}

impl From<Unanswered> for String {
    fn from(reason: Unanswered) -> Self {
        match reason {
            Unanswered::RunOver(error) | Unanswered::Failed(error) => error,
        }
    }
}

const TURN_ENDED: &str = "Codex turn ended before the answer was acknowledged";

pub(crate) struct ToolPermissionDecision {
    pub(crate) request_id: String,
    pub(crate) allow: bool,
    /// Allow and persist the request's parked "always allow" rules.
    pub(crate) remember: bool,
    pub(crate) reply: oneshot::Sender<Result<(), String>>,
}

pub(crate) struct SessionEditGuard<'a> {
    registry: &'a ProcessRegistry,
    session_id: &'a str,
}

impl Drop for SessionEditGuard<'_> {
    fn drop(&mut self) {
        self.registry.3.lock().unwrap_or_else(|e| e.into_inner()).remove(self.session_id);
        self.registry.5.notify_waiters();
    }
}
/// Count in-flight runs, not map entries: one run is keyed twice (run id +
/// session alias), so `map.len()` would halve the real concurrency limit.
/// Reservations (pid 0, pre-spawn) count too — a spawn storm must not slip
/// past the limit before the children register.
pub(crate) fn active_run_count(map: &HashMap<String, ChildEntry>) -> usize {
    map.values()
        .map(|entry| entry.run_id.as_str())
        .collect::<std::collections::HashSet<_>>()
        .len()
}

/// Two concurrent runs of one session must never evict each other's entries:
/// an evicted child leaks (no key routes an interrupt to it).
impl ProcessRegistry {
    /// Atomically exclude existing/launching turns and new sends to this session.
    pub(crate) fn begin_session_edit<'a>(&'a self, session_id: &'a str) -> Result<SessionEditGuard<'a>, String> {
        let map = self.0.lock().map_err(|_| "native session process registry is unavailable".to_string())?;
        if map.contains_key(session_id) {
            return Err("native session cannot be edited while a turn is running or launching".into());
        }
        let mut edits = self.3.lock().map_err(|_| "native session edit registry is unavailable".to_string())?;
        if !edits.insert(session_id.to_string()) {
            return Err("native session save is already in progress".into());
        }
        Ok(SessionEditGuard { registry: self, session_id })
    }

    /// Call under the launch map lock, before inserting the run reservation.
    pub(crate) fn ensure_session_not_editing(&self, session_id: Option<&str>) -> Result<(), String> {
        let Some(session_id) = session_id else { return Ok(()); };
        let edits = self.3.lock().map_err(|_| "native session edit registry is unavailable".to_string())?;
        if edits.contains(session_id) {
            return Err("native session is being saved; wait for the save to finish".into());
        }
        Ok(())
    }

    /// Resolves after the next session release (run removed or save lease
    /// dropped). Create it *before* re-checking `begin_session_edit`: a
    /// `notify_waiters` that fires in between still wakes it.
    pub(crate) fn session_released(&self) -> tokio::sync::futures::Notified<'_> {
        self.5.notified()
    }

    /// 注册答题命令需要等待的 JSON-RPC 回复，并按运行 id 隔离 app-server 连接。
    pub(crate) fn register_pending_rpc_reply(
        &self,
        run_id: &str,
        request_id: &str,
    ) -> Result<oneshot::Receiver<Result<Value, String>>, String> {
        let (sender, receiver) = oneshot::channel();
        let mut pending = self
            .1
            .lock()
            .map_err(|_| "pending RPC reply state is poisoned".to_string())?;
        let key = (run_id.to_string(), request_id.to_string());
        if pending.contains_key(&key) {
            return Err("a reply is already pending for this RPC request".to_string());
        }
        pending.insert(key, sender);
        Ok(receiver)
    }

    /// 处理 app-server 读取循环收到的回复。
    pub(crate) fn resolve_pending_rpc_reply(
        &self,
        run_id: &str,
        request_id: &str,
        result: Result<Value, String>,
    ) -> bool {
        let sender = self
            .1
            .lock()
            .ok()
            .and_then(|mut pending| pending.remove(&(run_id.to_string(), request_id.to_string())));
        match sender {
            Some(sender) => sender.send(result).is_ok(),
            None => false,
        }
    }

    /// Send the engine of a live run one request and wait for the reply its
    /// reader hands over.
    pub(crate) async fn ask(
        &self,
        run_id: &str,
        request_id: &str,
        frame: Value,
        limit: std::time::Duration,
    ) -> Result<Value, Unanswered> {
        let reply = self
            .register_pending_rpc_reply(run_id, request_id)
            .map_err(Unanswered::Failed)?;
        let answer = match self.write_line(run_id, frame.to_string()).await {
            Err(error) => Err(Unanswered::RunOver(error)),
            Ok(()) => match tokio::time::timeout(limit, reply).await {
                Ok(Ok(Ok(value))) => Ok(value),
                Ok(Ok(Err(error))) if error != TURN_ENDED => Err(Unanswered::Failed(error)),
                Ok(_) => Err(Unanswered::RunOver(TURN_ENDED.to_string())),
                Err(_) => Err(Unanswered::Failed(
                    "the engine did not answer in time".to_string(),
                )),
            },
        };
        self.remove_pending_rpc_reply(run_id, request_id);
        answer
    }

    /// 移除写入失败或等待超时的答题请求。
    pub(crate) fn remove_pending_rpc_reply(&self, run_id: &str, request_id: &str) {
        if let Ok(mut pending) = self.1.lock() {
            pending.remove(&(run_id.to_string(), request_id.to_string()));
        }
    }

    /// app-server 回合在回复前结束时，唤醒仍在等待的答题命令。
    pub(crate) fn settle_pending_rpc_replies(&self, run_id: &str) {
        let pending = match self.1.lock() {
            Ok(mut pending) => {
                let keys: Vec<_> = pending
                    .keys()
                    .filter(|(pending_run, _)| pending_run.as_str() == run_id)
                    .cloned()
                    .collect();
                keys.into_iter()
                    .filter_map(|key| pending.remove(&key))
                    .collect::<Vec<_>>()
            }
            Err(_) => return,
        };
        for sender in pending {
            let _ = sender.send(Err(TURN_ENDED.to_string()));
        }
    }

    /// Replace a run's background list. False when it did not change, so the
    /// caller does not repeat itself to the UI.
    pub(crate) fn set_background(&self, work: BackgroundWork) -> bool {
        let mut map = self.6.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let known = map.get(&work.run_id);
        if known.is_some_and(|known| known.tasks == work.tasks && known.stopper == work.stopper)
            || (known.is_none() && work.tasks.is_empty())
        {
            return false;
        }
        map.insert(work.run_id.clone(), work);
        true
    }

    /// How to stop a task the run currently lists; None when it lists none.
    pub(crate) fn background_stopper(&self, run_id: &str, task_id: &str) -> Option<Stopper> {
        let map = self.6.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let work = map.get(run_id)?;
        work.tasks.iter().any(|task| task.id == task_id).then(|| work.stopper.clone())
    }

    /// Every run that still has background work.
    pub(crate) fn background_work(&self) -> Vec<BackgroundWork> {
        let map = self.6.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        map.values().filter(|work| !work.tasks.is_empty()).cloned().collect()
    }

    /// The run is over and its background work with it: forget the list and
    /// tell the UI. Safe to call more than once, from every way a run ends.
    pub(crate) fn release_background(&self, run_id: &str) {
        let work = self
            .6
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(run_id);
        if let Some(work) = work {
            work.publish_ended();
        }
    }

    pub fn unfinished(&self) -> &Arc<Journal> {
        &self.7
    }

    #[cfg(test)]
    pub(crate) fn pending_rpc_ids(&self, run_id: &str) -> Vec<String> {
        let pending = self.1.lock().unwrap();
        pending.keys().filter(|(run, _)| run == run_id).map(|(_, id)| id.clone()).collect()
    }

    /// Clone the entry registered under `key` (run id or session id).
    pub(crate) fn get(&self, key: &str) -> Option<ChildEntry> {
        self.0.lock().ok().and_then(|map| map.get(key).cloned())
    }

    /// Number of in-flight runs, ignoring the run-id/session-id alias
    /// duplication. The macOS quit guard asks this before letting Cmd+Q /
    /// AppleScript `quit` take the app down mid-turn. A guess at the next prompt
    /// is no reason to hold a quit back.
    pub fn active_run_count(&self) -> usize {
        let guessing = self.guessing();
        let map = self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let ending = map
            .values()
            .map(|entry| entry.run_id.as_str())
            .filter(|run_id| guessing.contains(*run_id))
            .collect::<HashSet<_>>()
            .len();
        active_run_count(&map) - ending
    }

    /// The subset of `run_ids` still mid-turn. Matched on the entry's run
    /// id, not the map key: after a rekey a run may be keyed only by its
    /// session id, while the frontend still routes it by run id. A run parked
    /// for a background follow-up keeps its process but already sent done,
    /// so it is not live; its follow-up arrives as `turn_resumed`. The same
    /// goes for one that only stays for its guess at the next prompt.
    pub fn live_run_ids(&self, run_ids: &[String]) -> Vec<String> {
        // One lock at a time: the parked set is read and released before the
        // process map, so no lock order is introduced between the two.
        let mut parked: HashSet<String> = self
            .2
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .values()
            .map(|waiting| waiting.run_id.clone())
            .collect();
        parked.extend(self.guessing());
        let map = self
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let live: HashSet<&str> = map
            .values()
            .map(|entry| entry.run_id.as_str())
            .filter(|run_id| !parked.contains(*run_id))
            .collect();
        run_ids
            .iter()
            .filter(|run_id| live.contains(run_id.as_str()))
            .cloned()
            .collect()
    }

    pub(crate) async fn answer_tool_permission(
        &self,
        run_id: &str,
        request_id: String,
        answer: Option<&Value>,
    ) -> Result<(), String> {
        let (allow, remember) = match answer {
            None => (false, false),
            Some(value) if *value == serde_json::json!({ "decision": "allow" }) => (true, false),
            Some(value) if *value == serde_json::json!({ "decision": "always" }) => (true, true),
            Some(_) => return Err("invalid tool permission decision".into()),
        };
        let sender = self.4.lock()
            .map_err(|_| "tool permission state is poisoned".to_string())?
            .get(run_id).cloned()
            .ok_or_else(|| "tool permission request has ended".to_string())?;
        let (reply, response) = oneshot::channel();
        sender.send(ToolPermissionDecision { request_id, allow, remember, reply }).await
            .map_err(|_| "tool permission request has ended".to_string())?;
        response.await.map_err(|_| "tool permission request has ended".to_string())?
    }

    /// Write one NDJSON control line to a live run's interactive stdin.
    /// Err when the run is unknown, its stdin is already closed, or the
    /// pipe refuses the write — a swallowed failure would leave the CLI
    /// parked while the caller believes the answer landed.
    pub(crate) async fn write_line(&self, key: &str, line: String) -> Result<(), String> {
        let stdin = self
            .get(key)
            .and_then(|entry| entry.stdin)
            .ok_or_else(|| "the session is no longer accepting input".to_string())?;
        let mut guard = stdin.lock().await;
        let handle = guard
            .as_mut()
            .ok_or_else(|| "the session's stdin is already closed".to_string())?;
        handle
            .write_all(line.as_bytes())
            .await
            .map_err(|e| format!("write to the session's stdin: {e}"))?;
        handle
            .write_all(b"\n")
            .await
            .map_err(|e| format!("write to the session's stdin: {e}"))
    }

    /// Close a run's interactive stdin: the CLI treats EOF as the end of the
    /// session and exits once the current turn is done.
    pub(crate) fn close_stdin(&self, key: &str) {
        let Some(stdin) = self.get(key).and_then(|entry| entry.stdin) else {
            return;
        };
        tokio::spawn(async move {
            *stdin.lock().await = None;
        });
    }
    /// Hand a host-stream driver's interactive stdin to the registry. Those
    /// drivers spawn their own child (the entry has `child: None`), but an
    /// answer to a parked question still rides that child's stdin, so
    /// `write_line` has to find it. One run is keyed twice (run id + session
    /// alias) and the alias was cloned before the child existed: both copies
    /// get the same handle or answering by session id would miss.
    pub(crate) fn set_stdin(
        &self,
        key: &str,
        stdin: Arc<TokioMutex<Option<tokio::process::ChildStdin>>>,
    ) {
        if let Ok(mut map) = self.0.lock() {
            let Some(run_id) = map.get(key).map(|entry| entry.run_id.clone()) else {
                return;
            };
            for entry in map.values_mut().filter(|entry| entry.run_id == run_id) {
                entry.stdin = Some(Arc::clone(&stdin));
            }
        }
    }

    /// Drain and return the request ids of a run's pending questions.
    pub(crate) fn take_questions(&self, key: &str) -> Vec<String> {
        let Some(entry) = self.get(key) else {
            return Vec::new();
        };
        let Ok(mut questions) = entry.questions.lock() else {
            return Vec::new();
        };
        let ids: Vec<String> = questions.keys().cloned().collect();
        questions.clear();
        ids
    }
    /// Drain and return a run's parked plan-review contexts as
    /// (plan_id, revision, context): the native request dies with the run, so
    /// the settle path expires every record still open for approval.
    pub(crate) fn take_plans(&self, key: &str) -> Vec<(String, i64, Value)> {
        let Some(entry) = self.get(key) else {
            return Vec::new();
        };
        let Ok(mut plans) = entry.plans.lock() else {
            return Vec::new();
        };
        plans
            .drain()
            .map(|(plan_id, context)| {
                let revision = context
                    .get("revision")
                    .and_then(Value::as_i64)
                    .unwrap_or(0);
                (plan_id, revision, context)
            })
            .collect()
    }

    /// Record that `run_id` settled its turn but still waits for the CLI's
    /// follow-up turn on `session_id`, snapshotting its launch settings so a
    /// later send can tell whether the live process still matches them.
    pub(crate) fn set_awaiting_followup(
        &self,
        session_id: &str,
        run_id: &str,
        prefs: FollowupPrefs,
    ) {
        if let Ok(mut map) = self.2.lock() {
            map.insert(
                session_id.to_string(),
                AwaitingFollowup {
                    run_id: run_id.to_string(),
                    prefs,
                },
            );
        }
    }

    /// The run no longer waits (follow-up arrived, run settled or exited).
    pub(crate) fn clear_awaiting_followup(&self, run_id: &str) {
        if let Ok(mut map) = self.2.lock() {
            map.retain(|_, waiting| waiting.run_id != run_id);
        }
    }

    /// Take the run idling on `session_id` for a follow-up turn, if any. The
    /// caller either writes the new prompt into that live process or — when
    /// its settings no longer match or it is unwritable — kills it and falls
    /// back to a fresh `--resume` launch, which must not race the idle one.
    pub(crate) fn take_awaiting_followup(&self, session_id: &str) -> Option<AwaitingFollowup> {
        self.2.lock().ok().and_then(|mut map| map.remove(session_id))
    }

    fn guessing(&self) -> HashSet<String> {
        let guesses = self.8.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        guesses.values().map(|guess| guess.run_id.clone()).collect()
    }

    /// The run is settled, and its process stays only for a guess at the next
    /// prompt of `session_id`.
    pub(crate) fn start_guess(&self, session_id: &str, run_id: &str, stop: Option<&'static str>) {
        if let Ok(mut guesses) = self.8.lock() {
            let run_id = run_id.to_string();
            guesses.insert(session_id.to_string(), Guess { run_id, stop, over: false });
        }
    }

    /// The guess is there, or not worth waiting for any longer: the caller lets
    /// the process go. False when the wait was over already.
    pub(crate) fn finish_guess(&self, run_id: &str) -> bool {
        let Ok(mut guesses) = self.8.lock() else {
            return false;
        };
        let waiting = guesses.values_mut().find(|guess| guess.run_id == run_id && !guess.over);
        waiting.map(|guess| guess.over = true).is_some()
    }

    /// The run is gone, and with it what is known of its guess.
    pub(crate) fn release_guess(&self, run_id: &str) {
        if let Ok(mut guesses) = self.8.lock() {
            guesses.retain(|_, guess| guess.run_id != run_id);
        }
    }

    /// Something else needs the session: a process that only stays for its guess,
    /// or is just leaving after it, goes first. Returns once it is gone (or will
    /// not go).
    pub(crate) async fn end_guess(self: &Arc<Self>, session_id: &str) {
        let guess = self.8.lock().ok().and_then(|mut guesses| {
            let guess = guesses.get_mut(session_id)?;
            let leaving = std::mem::replace(&mut guess.over, true);
            Some((guess.run_id.clone(), guess.stop, leaving))
        });
        let Some((run_id, stop, leaving)) = guess else {
            return;
        };
        if let Some(stop) = stop.filter(|_| !leaving) {
            let _ = self.write_line(&run_id, stop.to_string()).await;
            self.close_stdin(&run_id);
        }
        if (leaving || stop.is_some()) && self.gone_within(&run_id, GUESS_LEAVE).await {
            return;
        }
        let (registry, run) = (Arc::clone(self), run_id.clone());
        let _ = tauri::async_runtime::spawn_blocking(move || registry.kill(&run)).await;
        self.gone_within(&run_id, GUESS_KILL).await;
    }

    async fn gone_within(&self, run_id: &str, patience: std::time::Duration) -> bool {
        let end = tokio::time::Instant::now() + patience;
        loop {
            let released = self.session_released();
            if self.get(run_id).is_none() {
                return true;
            }
            if tokio::time::timeout_at(end, released).await.is_err() {
                return false;
            }
        }
    }

    pub(crate) fn insert(&self, key: String, entry: ChildEntry) {
        if let Ok(mut map) = self.0.lock() {
            for reserved in map.values_mut().filter(|reserved| reserved.pid == 0 && reserved.run_id == entry.run_id) {
                *reserved = entry.clone();
            }
            map.insert(key, entry);
        }
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.0.lock().map(|map| map.len()).unwrap_or(0)
    }

    /// Register a second lookup key for the same live child without
    /// replacing an unrelated concurrent run. A resumed session is keyed
    /// here at spawn: its id is preassigned, so the engine's own session
    /// announcement equals it and never triggers a rekey.
    pub(crate) fn insert_alias(&self, key: String, entry: ChildEntry) {
        if let Ok(mut map) = self.0.lock() {
            if !map.contains_key(&key) {
                map.insert(key, entry);
            }
        }
    }

    /// Copy the entry to the native-session key once known. The run_id key
    /// STAYS: the frontend interrupts by session id and by run id (a resume
    /// whose session-id announcement never arrives leaves run id as the only
    /// route), and a moving rekey closed exactly that path — the user hit
    /// Stop, the by-run-id lookup found nothing, and the CLI kept streaming.
    /// `kill` de-duplicates by pid: hitting both keys kills the tree once.
    /// A colliding target key belongs to another live run — never overwrite.
    pub(crate) fn rekey(&self, from: &str, to: String) {
        if from == to {
            return;
        }
        if let Ok(mut map) = self.0.lock() {
            if map.contains_key(&to) {
                return;
            }
            if let Some(entry) = map.get(from).cloned() {
                map.insert(to, entry);
            }
        }
    }

    /// Drop a failed launch's reservation and its preassigned session aliases.
    /// Registered real/virtual runs must remain interruptible.
    pub(crate) fn remove_reservation(&self, key: &str) {
        if let Ok(mut map) = self.0.lock() {
            let reserved = map
                .get(key)
                .map(|entry| entry.child.is_none() && entry.pid == 0)
                .unwrap_or(false);
            if reserved {
                map.retain(|_, entry| entry.run_id != key || entry.pid != 0 || entry.child.is_some());
            }
        }
        self.5.notify_waiters();
    }

    /// Remove only if the entry is still the same child (pid match): a run
    /// that lost its session key to nothing must not evict another run's
    /// entry that now lives under that key.
    pub(crate) fn remove_if_pid(&self, key: &str, pid: u32) {
        if let Ok(mut map) = self.0.lock() {
            if map.get(key).map(|entry| entry.pid) == Some(pid) {
                map.remove(key);
            }
        }
        self.5.notify_waiters();
    }
    /// Backstop for the abort path in `kill`: an aborted reader never
    /// reaches its `remove_if_pid` calls, so its entries would pin a run
    /// slot forever (no sweeper walks dead pids). Drop every entry still
    /// owned by this run here. Run id AND pid must both match — a client
    /// retry that reused the run id, or an OS-recycled pid, must not evict
    /// the live successor.
    pub(crate) fn remove_run_if_pid(&self, run_id: &str, pid: u32) {
        if let Ok(mut map) = self.0.lock() {
            map.retain(|_, entry| entry.run_id != run_id || entry.pid != pid);
        }
        self.5.notify_waiters();
    }

    /// Kill one entry (pid-reuse guarded). Returns false when the child was
    /// already reaped — nothing left to signal. Virtual runs (no child) only
    /// raise the killed flag: the transport task observes it on its next
    /// loop tick, cancels the host-side turn, and settles the turn itself.
    fn kill_entry(
        child: Option<&Arc<TokioMutex<tokio::process::Child>>>,
        pid: u32,
        killed: &Arc<std::sync::atomic::AtomicBool>,
    ) -> bool {
        killed.store(true, std::sync::atomic::Ordering::SeqCst);
        let Some(child) = child else {
            return true;
        };
        if let Ok(mut guard) = child.try_lock() {
            // Pid-reuse guard: a reaped child's pid may already belong to
            // someone else — never signal a group we no longer own.
            match guard.try_wait() {
                Ok(Some(_)) => false,
                _ => {
                    kill_process_group(pid);
                    let _ = guard.start_kill();
                    true
                }
            }
        } else {
            // The runner holds the lock only while reaping post-EOF; that
            // window is tiny and the kill flag already settles the turn.
            kill_process_group(pid);
            true
        }
    }

    /// Kill **every** entry matching `key`: the map key (native session id or
    /// run id) and the recorded run id both match. One session resumed into
    /// several parallel runs must all die on a single stop, or the survivors
    /// keep streaming and fight the next run over the session file.
    pub fn kill(self: &Arc<Self>, key: &str) -> bool {
        self.7.stopped(key);
        let mut entries: Vec<(
            u32,
            String,
            Option<Arc<TokioMutex<tokio::process::Child>>>,
            Arc<std::sync::atomic::AtomicBool>,
            Arc<std::sync::OnceLock<tokio::task::AbortHandle>>,
        )> = match self.0.lock() {
            Ok(map) => {
                let mut seen_pids = std::collections::HashSet::new();
                map.iter()
                    .filter(|(k, e)| *k == key || e.run_id == key)
                    .filter(|(_, e)| seen_pids.insert(e.pid))
                    .map(|(_, e)| {
                        (
                            e.pid,
                            e.run_id.clone(),
                            e.child.clone(),
                            Arc::clone(&e.killed),
                            Arc::clone(&e.reader_abort),
                        )
                    })
                    .collect()
            }
            Err(_) => Vec::new(),
        };
        // The registry keys one child under BOTH its session id and run id
        // (rekey copies): de-duplicate by pid so one stop fires one
        // taskkill, not one per key.
        entries.sort_by_key(|(pid, _, _, _, _)| *pid);
        entries.dedup_by_key(|(pid, _, _, _, _)| *pid);
        // No Iterator::any here: it short-circuits on the first true, which
        // would leave every later parallel run alive — the exact bug this
        // aggregate kill exists to fix.
        let mut killed_any = false;
        for (pid, _, child, killed, _) in &entries {
            killed_any |= Self::kill_entry(child.as_ref(), *pid, killed);
        }
        // Backstop for a child that ignores SIGKILL (uninterruptible
        // sleep): its reader parks on wait() after EOF, pinning the Arcs it
        // owns. Abort it after a grace long enough for a healthy settle
        // (kill → EOF → wait → terminal event, milliseconds in practice) —
        // on an already-finished task abort is a no-op, so normal stop
        // semantics are unchanged. kill() only runs inside a runtime
        // (spawn_blocking callers), so tokio::spawn is safe here.
        for (pid, run_id, _, _, reader_abort) in &entries {
            if let Some(handle) = reader_abort.get() {
                let handle = handle.clone();
                // The abort skips the reader's own remove_if_pid cleanup:
                // drain the run's entries here or its slots stay pinned
                // until app exit. On a healthy settle this is a no-op.
                let registry = Arc::clone(self);
                let run_id = run_id.clone();
                let pid = *pid;
                tokio::spawn(async move {
                    tokio::time::sleep(READER_SETTLE_GRACE).await;
                    handle.abort();
                    registry.remove_run_if_pid(&run_id, pid);
                });
            }
        }
        killed_any
    }

    pub fn kill_all(&self) {
        // First of all: the ends these kills cause are the app's doing, and the
        // turns behind them are what the next start offers to continue.
        self.7.close();
        // Blocking lock on the teardown path: skipping children because the
        // lock was briefly contended would leak engine processes.
        let mut entries: Vec<ChildEntry> = match self.0.lock() {
            Ok(mut map) => map.drain().map(|(_, e)| e).collect(),
            Err(poisoned) => poisoned.into_inner().drain().map(|(_, e)| e).collect(),
        };
        // rekey keys one child under BOTH its session id and run id:
        // de-duplicate by pid or the sweep signals the same process group
        // twice (a second, doomed taskkill on Windows).
        entries.sort_by_key(|e| e.pid);
        entries.dedup_by_key(|e| e.pid);
        for entry in entries {
            // Virtual runs own no process group; their task aborts below/via
            // the abort handle.
            if let Some(child) = entry.child.as_ref() {
                kill_process_group(entry.pid);
                if let Ok(mut guard) = child.try_lock() {
                    let _ = guard.start_kill();
                }
            }
            // Teardown: abort the reader outright so it drops its
            // registry/sink Arcs now instead of parking on wait() past
            // exit. Settle events would go nowhere anyway (the window is
            // being destroyed).
            if let Some(handle) = entry.reader_abort.get() {
                handle.abort();
            }
        }
    }
}

impl Drop for ProcessRegistry {
    fn drop(&mut self) {
        // &mut self makes locking unnecessary; poisoning must not skip the
        // kill sweep either (a panicked run leaves live children).
        let map = self.0.get_mut().unwrap_or_else(|e| e.into_inner());
        let mut entries: Vec<ChildEntry> = map.drain().map(|(_, e)| e).collect();
        // Same double-keying as kill_all: signal each process group once.
        entries.sort_by_key(|e| e.pid);
        entries.dedup_by_key(|e| e.pid);
        for entry in entries {
            // Virtual runs own no process group; their task aborts below/via
            // the abort handle.
            if let Some(child) = entry.child.as_ref() {
                kill_process_group(entry.pid);
                if let Ok(mut guard) = child.try_lock() {
                    let _ = guard.start_kill();
                }
            }
        }
    }
}

/// SIGKILL the child's whole process group (spawn used `process_group(0)`,
/// so pgid == pid). Grandchildren holding the stdout pipe die too, which is
/// what lets the reader task observe EOF and drain the registry.
#[cfg(unix)]
pub(crate) fn kill_process_group(pid: u32) {
    // SAFETY: kill with a negated pgid signals the group; no memory touched.
    unsafe { libc::kill(-(pid as i32), libc::SIGKILL) };
}

/// Windows has no process groups; npm CLIs spawn as `cmd /c x.cmd`, so the
/// real CLI (node/bun) is a grandchild. `taskkill /T /F` walks the tree from
/// the wrapper down.
///
/// This MUST complete before the caller terminates the direct child. It used
/// to be fire-and-forget, and `kill_entry`'s `start_kill()` killed the
/// wrapper first: by the time taskkill ran, its target pid was gone, the
/// tree walk found nothing, and the real CLI kept streaming as an orphan
/// (dangling ppid) long after the user pressed Stop. Waiting here is what
/// makes the stop button actually stop the engine.
#[cfg(not(unix))]
pub(crate) fn kill_process_group(pid: u32) {
    let mut command = std::process::Command::new("taskkill");
    command
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let Ok(mut killer) = command.spawn() else {
        return;
    };
    // Bounded: app teardown sweeps every child, and a wedged taskkill must
    // not hang the exit path. Normal completion is tens of milliseconds.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    loop {
        match killer.try_wait() {
            Ok(Some(_)) | Err(_) => return,
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    return;
                }
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
        }
    }
}

/// Synthetic registry identity for virtual (host-stream) runs: they own no
/// process, but the registry's dedup/remove paths are pid-keyed, so each run
/// gets a unique token well above any real pid. Never passed to an OS call.
pub(crate) fn next_virtual_pid() -> u32 {
    static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(u32::MAX / 2);
    NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

#[cfg(test)]
mod registry_tests {
    use super::*;

    /// A send on a session whose process idles for a background follow-up
    /// retires that process exactly once; any other session is untouched, and
    /// a run that settled or resumed no longer counts as idle.
    #[test]
    fn awaiting_followup_is_taken_once_per_session_and_cleared_by_run() {
        let registry = ProcessRegistry::default();
        let prefs = || FollowupPrefs {
            model: None,
            effort: None,
            permission: None,
            provider_id: None,
            memory_bot: None,
            allowed_tools: None,
            computer_use: false,
            browser_tab: None,
        };
        registry.set_awaiting_followup("s-1", "run-1", prefs());
        registry.set_awaiting_followup("s-2", "run-2", prefs());

        assert_eq!(
            registry.take_awaiting_followup("s-1").map(|a| a.run_id).as_deref(),
            Some("run-1")
        );
        assert!(registry.take_awaiting_followup("s-1").is_none());
        assert!(registry.take_awaiting_followup("unknown").is_none());

        registry.clear_awaiting_followup("run-2");
        assert!(registry.take_awaiting_followup("s-2").is_none());
    }

    /// rekey must COPY (not move) so both the session-id and run-id keys
    /// route an interrupt to the same process. A resume whose
    /// thread.started never arrives leaves run id as the only route — a
    /// moving rekey leaked the child (user pressed Stop, nothing died).
    #[tokio::test]
    async fn rekey_keeps_both_keys_and_kill_routes_by_either() {
        let child = tokio::process::Command::new(if cfg!(windows) { "cmd" } else { "sh" })
            .args(if cfg!(windows) {
                ["/c", "ping -n 30 127.0.0.1"]
            } else {
                ["-c", "sleep 30"]
            })
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn sleep child");
        let pid = child.id().unwrap_or(0);
        let entry = ChildEntry {
            child: Some(Arc::new(TokioMutex::new(child))),
            pid,
            run_id: "run-1".to_string(),
            killed: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            reader_abort: Arc::new(std::sync::OnceLock::new()),
            stdin: None,
            questions: Arc::new(Mutex::new(HashMap::new())),
            plans: Arc::new(Mutex::new(HashMap::new())),
        };
        let registry = Arc::new(ProcessRegistry::default());
        registry.insert("run-1".to_string(), entry);

        // Simulate the engine adopting the native session id mid-run.
        registry.rekey("run-1", "session-9".to_string());

        // Both keys route to the same pid; killing by the RUN id (the
        // fallback route when the session announcement never arrived) must
        // still find it, and the session key must survive the by-run-id
        // kill so a second stop also lands (idempotent, pid-deduped).
        assert!(registry.kill("run-1"));
        // kill does not drain: both keys still map to the (now dying)
        // child, so a second stop via the session id still lands on the
        // same entry. Its boolean result is racy (the child may already be
        // reaped, in which case kill_entry reports false on a SUCCESSFUL
        // interrupt), so assert the routing — not the return value.
        assert_eq!(registry.len(), 2);
        let _ = registry.kill("session-9");

        // The registry drains the entry from both keys on exit.
        registry.remove_if_pid("session-9", pid);
        registry.remove_if_pid("run-1", pid);
        assert_eq!(registry.len(), 0);
    }

    /// A resumed session is registered under its preassigned id at spawn:
    /// the engine's own announcement of that same id equals it, so
    /// adopt_session_id early-returns and never rekeys. Without the alias a
    /// by-session-id Stop found nothing.
    #[tokio::test]
    async fn preassigned_session_alias_routes_stop_before_session_event() {
        let child = tokio::process::Command::new(if cfg!(windows) { "cmd" } else { "sh" })
            .args(if cfg!(windows) {
                ["/c", "ping -n 30 127.0.0.1"]
            } else {
                ["-c", "sleep 30"]
            })
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn sleep child");
        let pid = child.id().unwrap_or(0);
        let entry = ChildEntry {
            child: Some(Arc::new(TokioMutex::new(child))),
            pid,
            run_id: "run-preassigned".to_string(),
            killed: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            reader_abort: Arc::new(std::sync::OnceLock::new()),
            stdin: None,
            questions: Arc::new(Mutex::new(HashMap::new())),
            plans: Arc::new(Mutex::new(HashMap::new())),
        };
        let registry = Arc::new(ProcessRegistry::default());
        registry.insert("run-preassigned".to_string(), entry.clone());
        registry.insert_alias("session-preassigned".to_string(), entry);

        assert!(registry.kill("session-preassigned"));
        registry.remove_if_pid("session-preassigned", pid);
        registry.remove_if_pid("run-preassigned", pid);
        assert_eq!(registry.len(), 0);
    }

    /// The real Windows stop bug: engine CLIs run as `cmd /c shim.cmd` and
    /// the model process is a grandchild. Killing must take the WHOLE tree
    /// down synchronously — a fire-and-forget taskkill that raced the direct
    /// child's start_kill orphaned the grandchild (it kept streaming and
    /// burning tokens after the user pressed Stop). This spawns a cmd whose
    /// grandchild outlives it and asserts the grandchild is gone after kill.
    #[cfg(windows)]
    #[tokio::test]
    async fn kill_reaps_windows_grandchild_process_tree() {
        use std::collections::HashSet;
        use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};

        let child = tokio::process::Command::new("cmd")
            .args(["/c", "ping -n 60 127.0.0.1 > NUL"])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn cmd child");
        let cmd_pid = child.id().unwrap_or(0);

        // Let cmd spawn its ping grandchild.
        tokio::time::sleep(std::time::Duration::from_millis(600)).await;
        let mut sys = System::new();
        sys.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing(),
        );
        let grandchildren: Vec<Pid> = sys
            .processes()
            .iter()
            .filter(|(_, p)| p.parent() == Some(Pid::from_u32(cmd_pid)))
            .map(|(pid, _)| *pid)
            .collect();
        assert!(
            !grandchildren.is_empty(),
            "expected cmd to have spawned a ping grandchild"
        );

        let entry = ChildEntry {
            child: Some(Arc::new(TokioMutex::new(child))),
            pid: cmd_pid,
            run_id: "run-tree".to_string(),
            killed: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            reader_abort: Arc::new(std::sync::OnceLock::new()),
            stdin: None,
            questions: Arc::new(Mutex::new(HashMap::new())),
            plans: Arc::new(Mutex::new(HashMap::new())),
        };
        let registry = Arc::new(ProcessRegistry::default());
        registry.insert("run-tree".to_string(), entry);
        assert!(registry.kill("run-tree"));

        // Poll: process teardown is observable only after the kernel reaps.
        let targets: HashSet<Pid> = grandchildren
            .iter()
            .copied()
            .chain(std::iter::once(Pid::from_u32(cmd_pid)))
            .collect();
        let mut alive = targets.clone();
        for _ in 0..50 {
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            sys.refresh_processes_specifics(
                ProcessesToUpdate::All,
                true,
                ProcessRefreshKind::nothing(),
            );
            alive.retain(|pid| sys.process(*pid).is_some());
            if alive.is_empty() {
                break;
            }
        }
        assert!(
            alive.is_empty(),
            "stop left process-tree survivors alive: {alive:?}"
        );
    }
    fn stub_entry(run_id: &str, pid: u32) -> ChildEntry {
        ChildEntry {
            child: None,
            pid,
            run_id: run_id.to_string(),
            killed: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            reader_abort: Arc::new(std::sync::OnceLock::new()),
            stdin: None,
            questions: Arc::new(Mutex::new(HashMap::new())),
            plans: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    #[test]
    fn live_run_ids_answers_by_run_id_under_either_key() {
        let registry = ProcessRegistry::default();
        registry.insert("run-a".into(), stub_entry("run-a", 101));
        // After a rekey only the session alias remains; it still carries the
        // run id the frontend routes by.
        registry.insert_alias("session-b".into(), stub_entry("run-b", 102));
        let asked = ["run-a", "run-b", "run-gone"].map(String::from);
        assert_eq!(registry.live_run_ids(&asked), ["run-a", "run-b"]);
        registry.remove_run_if_pid("run-a", 101);
        assert_eq!(registry.live_run_ids(&asked), ["run-b"]);
        // Parked for a background follow-up: the process lives on, but its
        // turn already sent done — an observer that missed it must recover.
        let prefs = FollowupPrefs {
            model: None,
            effort: None,
            permission: None,
            provider_id: None,
            memory_bot: None,
            allowed_tools: None,
            computer_use: false,
            browser_tab: None,
        };
        registry.set_awaiting_followup("session-b", "run-b", prefs);
        assert!(registry.live_run_ids(&asked).is_empty());
        registry.clear_awaiting_followup("run-b");
        assert_eq!(registry.live_run_ids(&asked), ["run-b"]);
    }

    #[test]
    fn session_edit_lease_blocks_only_its_session_until_dropped() {
        let registry = ProcessRegistry::default();
        registry.insert("other-run".into(), stub_entry("other-run", 101));
        let edit = registry.begin_session_edit("edited").unwrap();
        assert!(registry.ensure_session_not_editing(Some("edited")).is_err());
        assert!(registry.begin_session_edit("edited").is_err());
        registry.ensure_session_not_editing(Some("other")).unwrap();
        registry.ensure_session_not_editing(None).unwrap();
        assert!(registry.get("other-run").is_some());
        assert!(registry.0.try_lock().is_ok(), "remote I/O must not hold the process map lock");
        drop(edit);
        registry.ensure_session_not_editing(Some("edited")).unwrap();
        assert!(registry.begin_session_edit("edited").is_ok());
    }

    #[test]
    fn session_edit_lease_rejects_live_and_launching_turns() {
        let registry = ProcessRegistry::default();
        registry.insert_alias("edited".into(), stub_entry("live-run", 101));
        assert!(registry.begin_session_edit("edited").is_err());
        registry.remove_run_if_pid("live-run", 101);
        registry.insert("launching-run".into(), stub_entry("launching-run", 0));
        registry.insert_alias("edited".into(), stub_entry("launching-run", 0));
        assert!(registry.begin_session_edit("edited").is_err());
        registry.remove_reservation("launching-run");
        assert!(registry.begin_session_edit("edited").is_ok());
    }

    #[test]
    fn unrelated_launch_does_not_block_editing_a_stopped_session() {
        let registry = ProcessRegistry::default();
        registry.insert("other-run".into(), stub_entry("other-run", 0));
        registry.insert_alias("other-session".into(), stub_entry("other-run", 0));
        let edit = registry.begin_session_edit("edited").unwrap();
        assert!(registry.begin_session_edit("other-session").is_err());
        assert!(registry.ensure_session_not_editing(Some("edited")).is_err());
        registry.ensure_session_not_editing(Some("another-session")).unwrap();
        drop(edit);
        assert!(registry.begin_session_edit("edited").is_ok());
    }

    #[test]
    fn launch_session_alias_upgrades_and_failed_launch_releases_its_edit_block() {
        let registry = ProcessRegistry::default();
        registry.insert("launch".into(), stub_entry("launch", 0));
        registry.insert_alias("edited".into(), stub_entry("launch", 0));
        registry.insert("launch".into(), stub_entry("launch", 101));
        assert_eq!(registry.get("edited").unwrap().pid, 101);
        registry.remove_run_if_pid("launch", 101);
        registry.insert("failed".into(), stub_entry("failed", 0));
        registry.insert_alias("edited".into(), stub_entry("failed", 0));
        registry.remove_reservation("failed");
        assert!(registry.get("edited").is_none());
        assert!(registry.begin_session_edit("edited").is_ok());
    }

    /// The concurrency limit counts RUNS, not map entries: a run keyed
    /// under both its run id and its session alias is one run — an entry
    /// count halved the real ceiling (16 felt like 8).
    #[test]
    fn active_run_count_dedupes_session_alias_keys() {
        let registry = ProcessRegistry::default();
        registry.insert("run-1".to_string(), stub_entry("run-1", 101));
        registry.insert_alias("session-1".to_string(), stub_entry("run-1", 101));
        registry.insert("run-2".to_string(), stub_entry("run-2", 102));
        // A pre-spawn reservation (pid 0) is an in-flight run too.
        registry.insert("run-3".to_string(), stub_entry("run-3", 0));
        let map = registry.0.lock().expect("lock registry");
        assert_eq!(map.len(), 4);
        assert_eq!(active_run_count(&map), 3);
    }

    /// The kill() abort backstop skips the reader's remove_if_pid cleanup;
    /// remove_run_if_pid must drain BOTH keys of the run so its slots do
    /// not stay pinned until app exit.
    #[test]
    fn remove_run_if_pid_drains_every_key_of_the_run() {
        let registry = ProcessRegistry::default();
        registry.insert("run-1".to_string(), stub_entry("run-1", 101));
        registry.insert_alias("session-1".to_string(), stub_entry("run-1", 101));
        registry.insert("run-2".to_string(), stub_entry("run-2", 102));
        registry.remove_run_if_pid("run-1", 101);
        assert!(registry.get("run-1").is_none());
        assert!(registry.get("session-1").is_none());
        assert!(registry.get("run-2").is_some());
    }

    /// A client retry that reused the run id registers a NEW child with a
    /// different pid; the backstop for the old run must not evict it (same
    /// guard class as remove_if_pid's pid match).
    #[test]
    fn remove_run_if_pid_spares_same_id_successor() {
        let registry = ProcessRegistry::default();
        registry.insert("run-1".to_string(), stub_entry("run-1", 101));
        registry.remove_run_if_pid("run-1", 999);
        assert!(registry.get("run-1").is_some());
    }
}
