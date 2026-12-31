//! Goals: a conversation that keeps working until its objective is met.
//!
//! Codex starts the turns of an active goal by itself: right after
//! `thread/goal/set`, after every turn, and when the thread is reopened. That
//! shapes everything here:
//!
//! - One run of the app covers all turns of a goal ([`keep_going`]); tearing
//!   the app-server down after the first one would cut the goal off.
//! - An active goal is paused before its thread is opened ([`before_open`]).
//!   Otherwise an ordinary message would restart work nobody asked for.
//! - Stop pauses the goal before it interrupts the turn (`stop_request`), or
//!   the next turn would follow the interrupted one.
//! - Codex has no brake: a goal the model neither works on nor closes goes on
//!   forever (measured on 0.180.0: 60 turns and 76,000 tokens in 100 seconds).
//!   Several turns in a row that did nothing pause it.
//!
//! A turn that fails ends the goal by itself (Codex marks it `blocked` or
//! `usageLimited` before it reports the turn).

use super::*;
use crate::engine::codex_goal::{self, Goal, GoalChange, GoalRun, PausedBy};

/// Codex starts the next turn within 0.1 s; a hook may hold it up.
const NEXT_TURN_TIMEOUT: Duration = Duration::from_secs(if cfg!(test) { 2 } else { 60 });
/// Turns in a row without work before the goal is paused. Codex tells the
/// model to report a blocker after three.
const MAX_IDLE_ROUNDS: u32 = 5;
/// A turn that used no tool has still worked if it wrote this much.
const WORK_IN_CHARS: usize = 600;

/// The goal of the thread this run drives.
#[derive(Default)]
pub(super) struct Watch {
    goal: Option<Goal>,
    /// What the UI goes by.
    published: Option<Goal>,
    /// Opening a goal run pauses or drops the old state on the way; the UI
    /// only hears of the outcome.
    quiet: bool,
    /// The request that activates the goal is out.
    starting: bool,
    /// The user stopped the run; the goal was asked to pause.
    stopping: bool,
    /// Why this driver asked for a pause, until Codex reports it.
    pausing_for: Option<PausedBy>,
    /// The turn in progress belongs to the goal.
    in_round: bool,
    used_tools: bool,
    said: usize,
    idle_rounds: u32,
}

impl Watch {
    /// Codex will start turns by itself.
    pub(super) fn is_active(&self) -> bool {
        self.starting || self.goal.as_ref().is_some_and(Goal::is_active)
    }

    pub(super) fn is_stopping(&self) -> bool {
        self.stopping
    }

    fn report(&mut self, reported: Option<Goal>) {
        let was_active = self.is_active();
        let before = self.goal.take();
        self.goal = reported.map(|goal| {
            // The app's own notes stay with the goal they were made for.
            let before = before.filter(|before| before.created_at == goal.created_at);
            // The user took a hand in it: what went before no longer counts.
            if !was_active || before.as_ref().is_some_and(|before| before.objective != goal.objective) {
                self.idle_rounds = 0;
            }
            let paused_by = match goal.status.as_str() {
                "paused" => self
                    .pausing_for
                    .take()
                    .or(before.as_ref().and_then(|before| before.paused_by)),
                _ => None,
            };
            Goal {
                rounds: before.map_or(0, |before| before.rounds),
                paused_by,
                ..goal
            }
        });
        self.in_round |= self.is_active();
    }

    pub(super) fn turn_started(&mut self) {
        self.in_round = self.is_active();
        self.used_tools = false;
        self.said = 0;
    }

    pub(super) fn item(&mut self, item: &Value, completed: bool) {
        match item.get("type").and_then(Value::as_str) {
            Some("agentMessage") if completed => {
                self.said += item
                    .get("text")
                    .and_then(Value::as_str)
                    .map_or(0, |text| text.chars().count());
            }
            Some("userMessage") => self.idle_rounds = 0,
            Some("agentMessage" | "reasoning" | "plan" | "contextCompaction") | None => {}
            Some(_) => self.used_tools = true,
        }
    }

    fn turn_ended(&mut self, failed: bool) {
        if !std::mem::take(&mut self.in_round) {
            return;
        }
        if self.used_tools || self.said >= WORK_IN_CHARS {
            self.idle_rounds = 0;
        } else {
            self.idle_rounds += 1;
        }
        if let Some(goal) = &mut self.goal {
            goal.rounds += 1;
            // "blocked" is also what the model says when it is stuck.
            if failed && goal.status == "blocked" {
                goal.paused_by = Some(PausedBy::Failed);
            }
        }
    }

    /// The user stopped the run: what keeps the goal from going on. Once.
    pub(super) fn stop_request(&mut self, thread_id: Option<&str>) -> Option<Value> {
        let thread_id = thread_id.filter(|_| self.is_active() && !self.stopping)?;
        self.stopping = true;
        Some(json!({ "threadId": thread_id, "origin": "user", "status": "paused" }))
    }
}

fn publish(core: &TurnCore, state: &mut TurnState, view: &mut TurnView) {
    let watch = &mut view.goal;
    if watch.quiet || watch.published == watch.goal {
        return;
    }
    watch.published = watch.goal.clone();
    core.dispatch_event(state, EngineEvent::Goal(watch.goal.clone()));
}

/// `thread/goal/updated` and `thread/goal/cleared`.
pub(super) fn reported(
    core: &TurnCore,
    state: &mut TurnState,
    view: &mut TurnView,
    goal: Option<Goal>,
) {
    view.goal.report(goal);
    publish(core, state, view);
}

pub(super) fn turn_ended(core: &TurnCore, state: &mut TurnState, view: &mut TurnView, failed: bool) {
    // The next turn announces itself; this one can no longer be interrupted.
    view.turn_id = None;
    view.goal.turn_ended(failed);
    publish(core, state, view);
}

/// The run is over, however it went: tell the UI where the goal stands.
pub(super) fn settle(core: &TurnCore, state: &mut TurnState, view: &mut TurnView) {
    view.goal.quiet = false;
    publish(core, state, view);
}

type Projection<'a> = (&'a TurnCore, &'a mut TurnState, &'a mut TurnView);

/// One request with a prompt answer.
pub(super) async fn call(
    server: &mut AppServer,
    method: &str,
    params: Value,
    killed: &AtomicBool,
    (core, state, view): Projection<'_>,
) -> Result<Value, String> {
    let key = server.request(method, params).await?;
    let reply = server
        .pump(
            method,
            Expect::Reply(&key),
            Instant::now() + RPC_HANDSHAKE_TIMEOUT,
            killed,
            None,
            (core, state, view),
        )
        .await?;
    Ok(reply.unwrap_or(Value::Null))
}

/// The CLI is too old for goals, or has them turned off.
fn is_unsupported(error: &str) -> bool {
    error.starts_with("rpc:")
        && ["unknown variant", "goals feature is disabled", "does not support goals"]
            .iter()
            .any(|sign| error.contains(sign))
}

fn named(error: String) -> String {
    if is_unsupported(&error) {
        codex_goal::UNSUPPORTED.to_string()
    } else {
        error
    }
}

/// Look at the goal of a conversation before it is reopened, and keep it from
/// starting turns by itself. Works without opening the thread.
pub(super) async fn before_open(
    server: &mut AppServer,
    req: &SendRequest,
    killed: &AtomicBool,
    (core, state, view): Projection<'_>,
) -> Result<(), String> {
    let Some(thread_id) = req.session_id.as_deref() else {
        return match req.goal {
            Some(GoalRun::Resume) => Err(codex_goal::GONE.into()),
            _ => Ok(()),
        };
    };
    let known = core
        .db
        .as_ref()
        .and_then(|db| codex_goal::load(db, thread_id));
    view.goal.published = known.clone();
    view.goal.goal = known;
    view.goal.quiet = true;
    let found = match call(
        server,
        "thread/goal/get",
        json!({ "threadId": thread_id }),
        killed,
        (core, state, view),
    )
    .await
    {
        Ok(reply) => reply.get("goal").and_then(Goal::from_codex),
        // An ordinary message needs no goals; whatever else is wrong with the
        // thread shows when it is opened.
        Err(error) if req.goal.is_none() && error.starts_with("rpc:") => {
            view.goal.quiet = false;
            return Ok(());
        }
        Err(error) => return Err(named(error)),
    };
    let active = found.as_ref().is_some_and(Goal::is_active);
    let any = found.is_some();
    view.goal.report(found);
    if active {
        // Not the user's doing, so the conversation keeps no note of it.
        view.goal.pausing_for = match req.goal {
            None if !req.native_compact => Some(PausedBy::Message),
            _ => None,
        };
        let pause = json!({ "threadId": thread_id, "origin": "automatic", "status": "paused" });
        let reply = call(server, "thread/goal/set", pause, killed, (core, state, view)).await?;
        if let Some(goal) = reply.get("goal").and_then(Goal::from_codex) {
            view.goal.report(Some(goal));
        }
    }
    match req.goal {
        None => {
            view.goal.quiet = false;
            publish(core, state, view);
        }
        Some(GoalRun::Resume) if !any => return Err(codex_goal::GONE.into()),
        Some(GoalRun::Resume) => {}
        // A new objective on an old goal would inherit its tokens and time.
        Some(GoalRun::Start { .. }) if any => {
            let clear = json!({ "threadId": thread_id, "origin": "automatic" });
            call(server, "thread/goal/clear", clear, killed, (core, state, view)).await?;
            view.goal.report(None);
        }
        Some(GoalRun::Start { .. }) => {}
    }
    Ok(())
}

/// Give the goal to Codex, in place of a `turn/start`, and wait for the first
/// turn. `settings` is what an ordinary turn would have carried itself.
pub(super) async fn begin(
    server: &mut AppServer,
    req: &SendRequest,
    run: &GoalRun,
    thread_id: &str,
    settings: Value,
    killed: &AtomicBool,
    (core, state, view): Projection<'_>,
) -> Result<Option<TurnStarted>, String> {
    let mut settings = settings;
    settings["threadId"] = json!(thread_id);
    match call(server, "thread/settings/update", settings, killed, (core, state, view)).await {
        // Without them the turns only show less of their reasoning.
        Err(error) if !error.starts_with("rpc:") => return Err(error),
        _ => {}
    }
    // What plugins add to a message has no message to travel in. As it is: the
    // history knows it by its first characters and does not show it.
    if !req.prompt.trim().is_empty() {
        let item = json!({
            "type": "message",
            "role": "user",
            "content": [{ "type": "input_text", "text": req.prompt }],
        });
        call(
            server,
            "thread/inject_items",
            json!({ "threadId": thread_id, "items": [item] }),
            killed,
            (core, state, view),
        )
        .await?;
    }
    let mut goal = json!({ "threadId": thread_id, "origin": "user", "status": "active" });
    if let GoalRun::Start { objective, token_budget } = run {
        goal["objective"] = json!(objective);
        if let Some(limit) = token_budget {
            goal["tokenBudget"] = json!(limit);
        }
    }
    view.goal.quiet = false;
    view.goal.starting = true;
    let reply = call(server, "thread/goal/set", goal, killed, (core, state, view)).await;
    // Whatever the answer, the request itself is no longer pending.
    view.goal.starting = false;
    let reply = reply.map_err(named)?;
    if let Some(goal) = reply.get("goal").and_then(Goal::from_codex) {
        reported(core, state, view, Some(goal));
    }
    let turn_id = next_turn(server, killed, (core, state, view)).await?;
    if turn_id.is_none() && !killed.load(Ordering::SeqCst) {
        // Refused without an error: the limit has to be raised first.
        let status = view.goal.goal.as_ref().map(|goal| goal.status.as_str());
        if status == Some("budgetLimited") {
            return Err(codex_goal::LIMIT_REACHED.into());
        }
    }
    Ok(turn_id.map(|turn_id| TurnStarted {
        thread_id: thread_id.to_string(),
        turn_id: Some(turn_id),
    }))
}

/// Wait for the turn Codex starts by itself. None = there will be none: the
/// goal is paused, over, or gone.
async fn next_turn(
    server: &mut AppServer,
    killed: &AtomicBool,
    (core, state, view): Projection<'_>,
) -> Result<Option<String>, String> {
    let wait = |limit| Instant::now() + limit;
    let label = "waiting for the goal's next turn";
    server
        .pump(
            label,
            Expect::NextTurn,
            wait(NEXT_TURN_TIMEOUT),
            killed,
            None,
            (core, state, view),
        )
        .await?;
    if view.turn_id.is_some() || !view.goal.is_active() {
        return Ok(view.turn_id.clone());
    }
    // Neither: leave nothing behind that would start later, unwatched.
    pause(server, view, PausedBy::Failed).await?;
    server
        .pump(
            label,
            Expect::NextTurn,
            wait(INTERRUPT_SETTLE_TIMEOUT),
            killed,
            None,
            (core, state, view),
        )
        .await?;
    Err(codex_goal::STALLED.into())
}

/// Pause the goal from here. The report that follows, not the answer, is what
/// the pumps go by.
async fn pause(
    server: &mut AppServer,
    view: &mut TurnView,
    reason: PausedBy,
) -> Result<(), String> {
    let Some(thread_id) = view.thread_id.as_deref() else {
        return Ok(());
    };
    let params = json!({ "threadId": thread_id, "origin": "automatic", "status": "paused" });
    view.goal.pausing_for = Some(reason);
    server.request("thread/goal/set", params).await.map(|_| ())
}

/// After a turn: follow the ones Codex starts by itself while the goal is
/// active. Also reached by an ordinary turn, since the model can set a goal
/// when the user asks for one in words.
pub(super) async fn keep_going(
    server: &mut AppServer,
    killed: &Arc<AtomicBool>,
    (core, state, view): Projection<'_>,
) -> Result<(), String> {
    // Goals do not run in plan mode, and nobody watches one of a plugin's turn.
    if view.plan_mode || !core.sink.is_chat() {
        return Ok(());
    }
    let mut several = false;
    while view.goal.is_active() && !state.saw_error && !killed.load(Ordering::SeqCst) {
        let Some(thread_id) = view.thread_id.clone() else {
            break;
        };
        let usage = view.last_usage.clone();
        if view.goal.idle_rounds >= MAX_IDLE_ROUNDS {
            pause(server, view, PausedBy::Idle).await?;
        }
        let Some(turn_id) = next_turn(server, killed, (core, state, view)).await? else {
            break;
        };
        // The run's own usage report comes at its end, hours away perhaps.
        if let Some(usage) = usage {
            core.dispatch_event(state, EngineEvent::Usage(usage));
        }
        several = true;
        let started = TurnStarted {
            thread_id,
            turn_id: Some(turn_id),
        };
        pump_turn_to_end(server, core, state, view, &started, killed).await?;
    }
    // Once one turn was reported, the UI adds up the reports: the last one too.
    if let Some(usage) = view.last_usage.clone().filter(|_| several) {
        core.dispatch_event(state, EngineEvent::Usage(usage));
    }
    Ok(())
}

/// How long the short-lived process may take to answer, and to end.
const IDLE_CHANGE_TIMEOUT: Duration = Duration::from_secs(20);
const IDLE_EXIT_TIMEOUT: Duration = Duration::from_secs(3);

/// Change the goal of a conversation no run has open. The app-server does that
/// without opening the thread, so nothing starts. Measured: 0.2 s in all.
pub(crate) async fn change_idle_goal(
    processes: &crate::engine::ProcessRegistry,
    session_id: &str,
    change: &GoalChange,
) -> Result<Option<Goal>, String> {
    // Codex also notes the change in the conversation: no send may open it now.
    let _editing = processes.begin_session_edit(session_id)?;
    let mut command = tauri::async_runtime::spawn_blocking(|| {
        let settings = crate::settings::read_settings().unwrap_or_default();
        crate::engine::command_for_binary(&crate::engine::engine_bin(&settings, "codex"))
    })
    .await
    .map_err(|error| error.to_string())?;
    command.arg("app-server");
    // Not the workspace: its own Codex config has no say in this.
    ask_idle(command, &crate::engine::codex_home(), session_id, change).await
}

async fn ask_idle(
    mut command: Command,
    dir: &Path,
    session_id: &str,
    change: &GoalChange,
) -> Result<Option<Goal>, String> {
    let mut spawned = spawn_app_server(&mut command, dir)?;
    let answer = timeout(IDLE_CHANGE_TIMEOUT, async {
        let server = &mut spawned.server;
        server.ask("initialize", initialize_params(true)).await?;
        let (method, params) = codex_goal::change_request(session_id, change, false);
        server.ask(method, params).await
    })
    .await
    .unwrap_or_else(|_| Err("the codex app-server did not answer in time".to_string()));
    // The note in the conversation is written after the answer: let the
    // process end by itself.
    spawned.server.stdin.lock().await.take();
    let _ = timeout(IDLE_EXIT_TIMEOUT, spawned.child.wait()).await;
    teardown(&mut spawned.child).await;
    match answer {
        Ok(reply) => Ok(reply.get("goal").and_then(Goal::from_codex)),
        Err(error) if codex_goal::is_gone(&error) => Err(codex_goal::GONE.into()),
        Err(error) if is_unsupported(&error) => Err(codex_goal::UNSUPPORTED.into()),
        Err(error) => Err(terminal_message(error, &spawned.stderr_buf)),
    }
}

#[cfg(test)]
pub(super) mod tests;
