//! A Codex goal: an objective a conversation keeps working on, turn after turn,
//! until it is met. Codex stores it and starts every turn by itself, so the app
//! drives a goal as one long run (`codex_app::goal`).
//!
//! This module is what the app keeps and offers beside those runs: the last
//! known state per conversation (Codex only tells it while a process runs), and
//! the commands that change a goal, with or without a run.

use super::codex_app;
use super::images;
use super::registry::{ProcessRegistry, Unanswered};
use crate::db::Db;
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

/// The error prefixes the chat turns into its own words.
pub(crate) const UNSUPPORTED: &str = "CCGUI_GOAL_UNSUPPORTED";
pub(crate) const GONE: &str = "CCGUI_GOAL_GONE";
pub(crate) const LIMIT_REACHED: &str = "CCGUI_GOAL_LIMIT_REACHED";
pub(crate) const STALLED: &str = "CCGUI_GOAL_STALLED";

/// Codex's own limit (measured on 0.180.0: 4001 characters are refused).
pub(crate) const MAX_OBJECTIVE_CHARS: usize = 4000;
/// Conversations whose goal the UI loads at start, newest first.
const MAX_LISTED: i64 = 500;
/// How long a running app-server may take to acknowledge a change. Measured:
/// 10 ms mid-turn.
const REPLY_TIMEOUT: Duration = Duration::from_secs(10);
/// How long a run that is ending may take to let go of its conversation.
/// Measured: 0.6 s.
const RELEASE_TIMEOUT: Duration = Duration::from_secs(5);
static NEXT_REQUEST: AtomicU64 = AtomicU64::new(1);

/// What a send does with the conversation's goal, instead of saying something.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum GoalRun {
    /// Work on this from now on.
    Start {
        objective: String,
        /// None = no limit.
        #[serde(default)]
        token_budget: Option<u64>,
    },
    /// Go on with the goal the conversation has.
    Resume,
}

/// A change to the goal that needs no run of its own.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum GoalChange {
    /// The turn in progress ends as usual; no other one follows.
    Pause,
    /// Take the pause back while that turn still runs.
    Resume,
    Edit {
        /// None = unchanged. Codex notes a new objective in the conversation,
        /// so an unchanged one must not be sent again.
        objective: Option<String>,
        /// None = no limit.
        token_budget: Option<u64>,
    },
    Clear,
}

/// Why the app paused a goal nobody asked it to pause.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PausedBy {
    /// The conversation went on with an ordinary message.
    Message,
    /// Several turns in a row did nothing.
    Idle,
    /// A turn failed.
    Failed,
}

/// A conversation's goal as the UI shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Goal {
    pub objective: String,
    /// Codex's own word: active, paused, blocked, usageLimited, budgetLimited
    /// or complete.
    pub status: String,
    pub token_budget: Option<u64>,
    pub tokens_used: u64,
    pub time_used_seconds: u64,
    /// Turns spent on it so far.
    #[serde(default)]
    pub rounds: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paused_by: Option<PausedBy>,
    /// Tells a new goal of the same conversation from the one before.
    pub created_at: i64,
}

impl Goal {
    /// A `ThreadGoal` of the protocol. None when the thread has none.
    pub(crate) fn from_codex(value: &Value) -> Option<Self> {
        let text = |key: &str| value.get(key).and_then(Value::as_str).map(str::to_string);
        // Reported as i64; a negative count would be a bug on the other side.
        let count = |key: &str| value.get(key).and_then(Value::as_u64);
        Some(Self {
            objective: text("objective")?,
            status: text("status")?,
            token_budget: count("tokenBudget"),
            tokens_used: count("tokensUsed").unwrap_or(0),
            time_used_seconds: count("timeUsedSeconds").unwrap_or(0),
            rounds: 0,
            paused_by: None,
            created_at: value.get("createdAt").and_then(Value::as_i64).unwrap_or(0),
        })
    }

    /// Codex starts turns for it whenever its thread is open.
    pub(crate) fn is_active(&self) -> bool {
        self.status == "active"
    }
}

/// One conversation's goal, for a UI that (re)loads.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionGoal {
    pub session_id: String,
    /// The run that has the conversation open right now. An active goal
    /// without one was cut off.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(flatten)]
    pub goal: Goal,
}

// ==================== what the app remembers ====================

pub(crate) fn load(db: &Db, session_id: &str) -> Option<Goal> {
    let text: Option<String> = db
        .0
        .lock()
        .query_row(
            "SELECT goal FROM session_goals WHERE engine='codex' AND session_id=?1",
            [session_id],
            |row| row.get(0),
        )
        .optional()
        .ok()
        .flatten();
    serde_json::from_str(&text?).ok()
}

/// Remember the goal, or forget it (None).
pub(crate) fn store(db: &Db, session_id: &str, goal: Option<&Goal>) -> Result<(), String> {
    let conn = db.0.lock();
    match goal {
        Some(goal) => conn.execute(
            "INSERT INTO session_goals(engine, session_id, goal, updated_at)
             VALUES ('codex', ?1, ?2, ?3)
             ON CONFLICT(engine, session_id) DO UPDATE
                SET goal=excluded.goal, updated_at=excluded.updated_at",
            rusqlite::params![
                session_id,
                serde_json::to_string(goal).map_err(|e| e.to_string())?,
                super::background_tasks::now_ms(),
            ],
        ),
        None => conn.execute(
            "DELETE FROM session_goals WHERE engine='codex' AND session_id=?1",
            [session_id],
        ),
    }
    .map(|_| ())
    .map_err(|e| e.to_string())
}

fn all(db: &Db) -> Result<Vec<SessionGoal>, String> {
    let conn = db.0.lock();
    let mut query = conn
        .prepare(
            "SELECT session_id, goal FROM session_goals WHERE engine='codex'
             ORDER BY updated_at DESC LIMIT ?1",
        )
        .map_err(|e| e.to_string())?;
    let rows = query
        .query_map([MAX_LISTED], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|e| e.to_string())?;
    Ok(rows
        .flatten()
        // A row this version cannot read is only a missing reminder.
        .filter_map(|(session_id, goal)| {
            Some(SessionGoal {
                session_id,
                run_id: None,
                goal: serde_json::from_str(&goal).ok()?,
            })
        })
        .collect())
}

// ==================== changing it ====================

/// The protocol request that makes `change`. `running` = a process has the
/// thread open; without one, a changed goal waits until the user continues it.
pub(super) fn change_request(
    thread_id: &str,
    change: &GoalChange,
    running: bool,
) -> (&'static str, Value) {
    let status = |status: &str| json!({ "threadId": thread_id, "origin": "user", "status": status });
    match change {
        GoalChange::Pause => ("thread/goal/set", status("paused")),
        GoalChange::Resume => ("thread/goal/set", status("active")),
        GoalChange::Edit {
            objective,
            token_budget,
        } => {
            let mut params = json!({
                "threadId": thread_id,
                "origin": "user",
                // Null lifts the limit; leaving the field out would keep it.
                "tokenBudget": token_budget,
            });
            if let Some(objective) = objective {
                params["objective"] = json!(objective);
            }
            if !running {
                params["status"] = json!("paused");
            }
            ("thread/goal/set", params)
        }
        GoalChange::Clear => (
            "thread/goal/clear",
            json!({ "threadId": thread_id, "origin": "user" }),
        ),
    }
}

pub(crate) fn check_objective(objective: &str) -> Result<(), String> {
    if objective.trim().is_empty() {
        return Err("goal objective must not be empty".into());
    }
    if objective.chars().count() > MAX_OBJECTIVE_CHARS {
        return Err(format!(
            "goal objective must be at most {MAX_OBJECTIVE_CHARS} characters"
        ));
    }
    Ok(())
}

/// Codex refuses 0 with these words.
pub(crate) fn check_budget(token_budget: Option<u64>) -> Result<(), String> {
    match token_budget {
        Some(0) => Err("goal budgets must be positive".into()),
        _ => Ok(()),
    }
}

/// Codex has no goal for this conversation (any more).
pub(crate) fn is_gone(error: &str) -> bool {
    ["no goal exists", "thread not found"]
        .iter()
        .any(|sign| error.contains(sign))
}

/// Send one request to the app-server of a live run and wait for its answer.
async fn ask_running(
    registry: &ProcessRegistry,
    run_id: &str,
    method: &str,
    params: Value,
) -> Result<Value, Unanswered> {
    let request_id = format!(
        "ccgui-goal-{}",
        NEXT_REQUEST.fetch_add(1, Ordering::Relaxed)
    );
    registry
        .ask(
            run_id,
            &request_id,
            json!({ "jsonrpc": "2.0", "id": request_id, "method": method, "params": params }),
            REPLY_TIMEOUT,
        )
        .await
}

/// The run that has this conversation open right now, if any.
fn live_run(registry: &ProcessRegistry, session_id: &str) -> Option<String> {
    registry
        .get(session_id)
        .filter(|entry| entry.stdin.is_some())
        .map(|entry| entry.run_id)
}

/// Have the run that has the conversation open make the change. False = there
/// is none (any more), so it has to be made without one.
pub(crate) async fn change_in_run(
    registry: &ProcessRegistry,
    session_id: &str,
    change: &GoalChange,
) -> Result<bool, String> {
    let Some(run_id) = live_run(registry, session_id) else {
        return Ok(false);
    };
    let (method, params) = change_request(session_id, change, true);
    match ask_running(registry, &run_id, method, params).await {
        // The run reads the notification this causes and publishes it.
        Ok(_) => Ok(true),
        Err(Unanswered::Failed(error)) if is_gone(&error) => Err(GONE.into()),
        Err(Unanswered::Failed(error)) => Err(error),
        // Closing a goal the moment it is met, for one: its run still needs a
        // moment to end.
        Err(Unanswered::RunOver(_)) => {
            let let_go = async {
                loop {
                    let released = registry.session_released();
                    if registry.get(session_id).is_none() {
                        break;
                    }
                    released.await;
                }
            };
            let _ = tokio::time::timeout(RELEASE_TIMEOUT, let_go).await;
            Ok(false)
        }
    }
}

/// Every conversation the app knows a goal of.
#[tauri::command]
pub async fn codex_goals(
    state: tauri::State<'_, crate::AppState>,
) -> Result<Vec<SessionGoal>, String> {
    let db = std::sync::Arc::clone(&state.db);
    let mut goals = tauri::async_runtime::spawn_blocking(move || all(&db))
        .await
        .map_err(|e| e.to_string())??;
    for goal in &mut goals {
        goal.run_id = live_run(&state.processes, &goal.session_id);
    }
    Ok(goals)
}

/// Pause, change or drop a conversation's goal. With a run in progress the
/// change reaches its process and takes effect at once; otherwise a short-lived
/// one writes it down. The new state travels as a `goal` event either way.
#[tauri::command]
pub async fn change_codex_goal(
    state: tauri::State<'_, crate::AppState>,
    session_id: String,
    change: GoalChange,
) -> Result<(), String> {
    change_goal(&state, &session_id, change).await
}

pub async fn change_goal(
    state: &crate::AppState,
    session_id: &str,
    change: GoalChange,
) -> Result<(), String> {
    if let GoalChange::Edit { objective, token_budget } = &change {
        if let Some(objective) = objective {
            check_objective(objective)?;
        }
        check_budget(*token_budget)?;
    }
    state.processes.end_guess(session_id).await;
    if change_in_run(&state.processes, session_id, &change).await? {
        return Ok(());
    }
    match change {
        // Nothing is running that could be paused or go on.
        GoalChange::Pause | GoalChange::Resume => Err(GONE.into()),
        // Also a finished goal is dropped in Codex: it reports the one it has
        // whenever the conversation is opened, and would take it up again.
        GoalChange::Edit { .. } | GoalChange::Clear => {
            let known = load(&state.db, session_id);
            let changed = codex_app::change_idle_goal(&state.processes, session_id, &change).await;
            match changed {
                Ok(goal) => {
                    let goal = goal.map(|goal| Goal {
                        rounds: known.map_or(0, |known| known.rounds),
                        ..goal
                    });
                    publish_idle(state, session_id, goal.as_ref())
                }
                // Dropped elsewhere, in the terminal for one.
                Err(error) if error == GONE => {
                    publish_idle(state, session_id, None)?;
                    if change == GoalChange::Clear { Ok(()) } else { Err(error) }
                }
                Err(error) => Err(error),
            }
        }
    }
}

/// The change of a goal no run is working on.
fn publish_idle(
    state: &crate::AppState,
    session_id: &str,
    goal: Option<&Goal>,
) -> Result<(), String> {
    store(&state.db, session_id, goal)?;
    state.sink.push(json!({
        "runId": "",
        "sessionId": session_id,
        "engine": "codex",
        "seq": 0,
        "kind": "goal",
        "data": { "goal": goal },
        "ts": super::background_tasks::now_ms(),
    }));
    Ok(())
}

/// Say something while a goal is being worked on. Codex adds it to the turn in
/// progress and goes on with the goal; an ordinary send would wait for the
/// whole goal.
#[tauri::command]
pub async fn tell_codex_goal(
    state: tauri::State<'_, crate::AppState>,
    session_id: String,
    workspace_path: String,
    prompt: String,
    image_paths: Option<Vec<String>>,
) -> Result<(), String> {
    state.processes.end_guess(&session_id).await;
    let run_id = live_run(&state.processes, &session_id).ok_or(GONE)?;
    let mut input = vec![json!({ "type": "text", "text": prompt })];
    for raw in image_paths.unwrap_or_default() {
        if let Some(path) = images::absolutize_image_path(&raw, Path::new(&workspace_path)) {
            input.push(json!({ "type": "localImage", "path": path.to_string_lossy() }));
        }
    }
    ask_running(
        &state.processes,
        &run_id,
        "turn/start",
        json!({ "threadId": session_id, "input": input }),
    )
    .await
    .map(|_| ())
    .map_err(|reason| match reason {
        Unanswered::RunOver(_) => GONE.into(),
        Unanswered::Failed(error) => error,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    /// A database of its own, removed with the test.
    struct Scratch(std::path::PathBuf);
    impl Scratch {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("ccgui-goal-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
        fn db(&self) -> Db {
            Db::open_at(&self.0.join("app.db")).unwrap()
        }
    }
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn goal(status: &str) -> Goal {
        Goal {
            objective: "make every test pass".into(),
            status: status.into(),
            token_budget: Some(80_000),
            tokens_used: 1_200,
            time_used_seconds: 42,
            rounds: 3,
            paused_by: None,
            created_at: 7,
        }
    }

    /// The shape `thread/goal/updated` carried on 0.180.0.
    #[test]
    fn reads_the_goal_codex_reports() {
        let reported = json!({
            "threadId": "t", "objective": "make every test pass", "status": "budgetLimited",
            "tokenBudget": 80000, "tokensUsed": 81234, "timeUsedSeconds": 95,
            "createdAt": 1798519412, "updatedAt": 1798519420,
        });
        assert_eq!(
            Goal::from_codex(&reported),
            Some(Goal {
                objective: "make every test pass".into(),
                status: "budgetLimited".into(),
                token_budget: Some(80_000),
                tokens_used: 81_234,
                time_used_seconds: 95,
                rounds: 0,
                paused_by: None,
                created_at: 1_798_519_412,
            })
        );
        assert_eq!(Goal::from_codex(&Value::Null), None);
        assert_eq!(Goal::from_codex(&json!({"status": "active"})), None);
    }

    #[test]
    fn a_goal_is_remembered_per_conversation_and_forgotten() {
        let scratch = Scratch::new();
        let db = scratch.db();
        assert_eq!(load(&db, "a"), None);
        store(&db, "a", Some(&goal("active"))).unwrap();
        store(&db, "b", Some(&goal("paused"))).unwrap();
        let paused = Goal {
            paused_by: Some(PausedBy::Idle),
            ..goal("paused")
        };
        store(&db, "a", Some(&paused)).unwrap();
        assert_eq!(load(&db, "a"), Some(paused.clone()));
        let mut listed = all(&db).unwrap();
        listed.sort_by(|a, b| a.session_id.cmp(&b.session_id));
        assert_eq!(listed.len(), 2);
        assert_eq!((listed[0].session_id.as_str(), &listed[0].goal), ("a", &paused));
        store(&db, "a", None).unwrap();
        assert_eq!(load(&db, "a"), None);
        assert_eq!(all(&db).unwrap().len(), 1);
    }

    #[test]
    fn a_row_of_another_version_is_skipped() {
        let scratch = Scratch::new();
        let db = scratch.db();
        store(&db, "good", Some(&goal("paused"))).unwrap();
        db.0.lock()
            .execute(
                "INSERT INTO session_goals VALUES ('codex', 'bad', '{\"status\":1}', 1)",
                [],
            )
            .unwrap();
        assert_eq!(load(&db, "bad"), None);
        assert_eq!(all(&db).unwrap().len(), 1);
    }

    #[test]
    fn the_wire_shape_the_ui_reads() {
        let mut listed = SessionGoal {
            session_id: "s".into(),
            run_id: None,
            goal: Goal {
                paused_by: Some(PausedBy::Message),
                ..goal("paused")
            },
        };
        let mut wire = json!({
            "sessionId": "s", "objective": "make every test pass", "status": "paused",
            "tokenBudget": 80000, "tokensUsed": 1200, "timeUsedSeconds": 42, "rounds": 3,
            "pausedBy": "message", "createdAt": 7,
        });
        assert_eq!(serde_json::to_value(&listed).unwrap(), wire);
        listed.run_id = Some("r".into());
        wire["runId"] = json!("r");
        assert_eq!(serde_json::to_value(&listed).unwrap(), wire);
    }

    #[test]
    fn requests_the_ui_can_make() {
        let run = |raw: Value| serde_json::from_value::<GoalRun>(raw);
        assert_eq!(
            run(json!({"action": "start", "objective": "x"})).unwrap(),
            GoalRun::Start { objective: "x".into(), token_budget: None }
        );
        assert_eq!(
            run(json!({"action": "start", "objective": "x", "tokenBudget": 9})).unwrap(),
            GoalRun::Start { objective: "x".into(), token_budget: Some(9) }
        );
        assert_eq!(run(json!({"action": "resume"})).unwrap(), GoalRun::Resume);
        assert!(run(json!({"action": "start"})).is_err());
        assert!(run(json!({"action": "start", "objective": "x", "status": "complete"})).is_err());
        assert_eq!(
            serde_json::from_value::<GoalChange>(
                json!({"action": "edit", "objective": null, "tokenBudget": 5})
            )
            .unwrap(),
            GoalChange::Edit { objective: None, token_budget: Some(5) }
        );
    }

    #[test]
    fn a_change_becomes_the_matching_request() {
        let status = |status: &str| {
            (
                "thread/goal/set",
                json!({"threadId": "t", "origin": "user", "status": status}),
            )
        };
        assert_eq!(change_request("t", &GoalChange::Pause, true), status("paused"));
        assert_eq!(change_request("t", &GoalChange::Resume, true), status("active"));
        assert_eq!(
            change_request("t", &GoalChange::Clear, false),
            ("thread/goal/clear", json!({"threadId": "t", "origin": "user"}))
        );
        // While it runs only what changed is sent: a status would undo a pause.
        assert_eq!(
            change_request(
                "t",
                &GoalChange::Edit { objective: Some("new".into()), token_budget: Some(9) },
                true
            )
            .1,
            json!({"threadId": "t", "origin": "user", "objective": "new", "tokenBudget": 9})
        );
        // Nothing may start by itself after an edit nobody is watching run, and
        // an explicit null is what lifts the limit.
        assert_eq!(
            change_request(
                "t",
                &GoalChange::Edit { objective: None, token_budget: None },
                false
            )
            .1,
            json!({"threadId": "t", "origin": "user", "tokenBudget": null, "status": "paused"})
        );
    }

    /// Closing a goal the moment it is met: its run is still ending.
    #[tokio::test]
    async fn a_change_waits_for_a_run_that_is_ending() {
        let registry = Arc::new(ProcessRegistry::default());
        let clear = || change_in_run(&registry, "s", &GoalChange::Clear);
        assert_eq!(clear().await, Ok(false));
        registry.insert(
            "s".into(),
            crate::engine::registry::ChildEntry {
                child: None,
                pid: 9,
                run_id: "run".into(),
                killed: Arc::default(),
                reader_abort: Arc::default(),
                stdin: Some(Arc::new(tokio::sync::Mutex::new(None))),
                questions: Arc::default(),
                plans: Arc::default(),
            },
        );
        let ending = Arc::clone(&registry);
        let end = async {
            tokio::time::sleep(Duration::from_millis(80)).await;
            assert!(ending.begin_session_edit("s").is_err());
            ending.remove_if_pid("s", 9);
        };
        assert_eq!(tokio::join!(clear(), end).0, Ok(false));
        assert!(registry.begin_session_edit("s").is_ok());
        assert!(registry.pending_rpc_ids("run").is_empty());
    }

    #[test]
    fn the_objective_has_codex_limits() {
        assert!(check_objective("make it work").is_ok());
        assert!(check_objective(" \n ").is_err());
        assert!(check_objective(&"目".repeat(MAX_OBJECTIVE_CHARS)).is_ok());
        assert!(check_objective(&"目".repeat(MAX_OBJECTIVE_CHARS + 1)).is_err());
    }
}
