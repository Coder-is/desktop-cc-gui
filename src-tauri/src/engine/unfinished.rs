//! Chat turns that are running right now, kept on disk, so that the ones a
//! quit, crash or power cut took down can be offered again after the next
//! start (上次关闭应用时，这一轮还没跑完 → 继续).
//!
//! Whatever the file still lists when the app starts was cut off: a turn that
//! ends, fails or is stopped by the user is taken out the moment it does. An
//! entry stays, across further restarts, until the conversation goes on or the
//! user dismisses it.
//!
//! Nothing here runs anything; the list is shown and the user decides. It says
//! which conversation it was and since when, never what was asked or answered.

use super::background_tasks::now_ms;
use crate::settings::atomic_replace;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

/// Nobody picks up a turn from weeks ago with one click.
const KEEP_FOR_MS: i64 = 14 * 24 * 60 * 60 * 1000;
const KEEP_AT_MOST: usize = 50;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnfinishedTurn {
    pub engine: String,
    pub session_id: String,
    /// Unix milliseconds.
    pub started_at: i64,
}

impl UnfinishedTurn {
    fn is(&self, engine: &str, session_id: &str) -> bool {
        self.engine == engine && self.session_id == session_id
    }
}

struct Running {
    run_id: String,
    engine: String,
    /// None until the engine named a new conversation. Such a turn is not
    /// written down: there is nothing yet that could be opened again.
    session_id: Option<String>,
    started_at: i64,
}

#[derive(Default)]
struct State {
    /// Between `open` and `close`. A journal that was never opened (tests)
    /// keeps nothing and writes nothing.
    open: bool,
    running: Vec<Running>,
    /// Left behind by an earlier run of the app.
    cut_off: Vec<UnfinishedTurn>,
}

impl State {
    fn name(&mut self, run_id: &str, session_id: &str) {
        for turn in self.running.iter_mut().filter(|turn| turn.run_id == run_id) {
            turn.session_id = Some(session_id.to_string());
        }
    }

    /// What the next start of the app has to know: one entry per conversation.
    fn listed(&self) -> Vec<UnfinishedTurn> {
        let running = self.running.iter().filter_map(|turn| {
            Some(UnfinishedTurn {
                engine: turn.engine.clone(),
                session_id: turn.session_id.clone()?,
                started_at: turn.started_at,
            })
        });
        let mut listed: Vec<UnfinishedTurn> = Vec::new();
        for turn in running.chain(self.cut_off.iter().cloned()) {
            if !listed.iter().any(|known| known.is(&turn.engine, &turn.session_id)) {
                listed.push(turn);
            }
        }
        listed
    }
}

#[derive(Serialize, Deserialize)]
struct Stored {
    turns: Vec<UnfinishedTurn>,
}

struct JournalFile {
    path: PathBuf,
    /// What it holds, so an update that changes nothing writes nothing.
    text: String,
}

#[derive(Default)]
pub struct Journal {
    /// Locked before `state` where both are needed.
    file: Mutex<Option<JournalFile>>,
    state: Mutex<State>,
}

impl Journal {
    /// Read what the previous run of the app left and start keeping book. Only
    /// from the instance that passed the single-instance check.
    pub fn open(&self, path: PathBuf) {
        let text = match std::fs::read_to_string(&path) {
            Ok(text) => text,
            Err(error) => {
                if error.kind() != std::io::ErrorKind::NotFound {
                    eprintln!("[unfinished] read {}: {error}", path.display());
                }
                String::new()
            }
        };
        let mut cut_off = Vec::new();
        if !text.is_empty() {
            match serde_json::from_str::<Stored>(&text) {
                Ok(stored) => cut_off = stored.turns,
                // Only a reminder is lost; the next change replaces the file.
                Err(error) => eprintln!("[unfinished] parse {}: {error}", path.display()),
            }
        }
        let oldest = now_ms() - KEEP_FOR_MS;
        cut_off.retain(|turn| turn.started_at >= oldest);
        cut_off.sort_by_key(|turn| std::cmp::Reverse(turn.started_at));
        cut_off.truncate(KEEP_AT_MOST);

        *self.file.lock().unwrap_or_else(PoisonError::into_inner) =
            Some(JournalFile { path, text });
        let mut state = self.state();
        state.cut_off = cut_off;
        state.open = true;
    }

    /// The app is going away and takes its engine processes with it. The turns
    /// running now must stay listed, so the ends that follow no longer count.
    pub fn close(&self) {
        self.save();
        self.state().open = false;
    }

    /// A prompt is on its way to the engine (or a parked run went on by itself).
    pub fn started(self: &Arc<Self>, run_id: &str, engine: &str, session_id: Option<&str>) {
        self.update(|state| {
            state.running.retain(|turn| turn.run_id != run_id);
            state.running.push(Running {
                run_id: run_id.to_string(),
                engine: engine.to_string(),
                session_id: session_id.map(str::to_string),
                started_at: now_ms(),
            });
        });
    }

    /// The engine took it: what was cut off in this conversation before is
    /// history. An engine that is told its session id never announces it, so
    /// this is also where such a run gets its name.
    pub fn launched(self: &Arc<Self>, run_id: &str, engine: &str, session_id: Option<&str>) {
        let Some(session_id) = session_id else { return };
        self.update(|state| {
            state.name(run_id, session_id);
            state.cut_off.retain(|turn| !turn.is(engine, session_id));
        });
    }

    /// The turn is over, or never got going.
    pub fn ended(self: &Arc<Self>, run_id: &str) {
        self.update(|state| state.running.retain(|turn| turn.run_id != run_id));
    }

    /// The user pressed Stop; `key` is a run id or a session id, like the stop
    /// command's. Not left to the end the run reports: a process that will not
    /// die reports none.
    pub fn stopped(self: &Arc<Self>, key: &str) {
        self.update(|state| {
            state
                .running
                .retain(|turn| turn.run_id != key && turn.session_id.as_deref() != Some(key));
        });
    }

    /// Follows the chat's own event stream ([`crate::event_sink::EventSink`]).
    pub fn observe(self: &Arc<Self>, event: &Value) {
        let kind = event["kind"].as_str().unwrap_or_default();
        // Most events are deltas: decide before taking any lock.
        if !matches!(kind, "session" | "turn_resumed" | "done" | "error") {
            return;
        }
        let (Some(run_id), session_id) = (event["runId"].as_str(), event["sessionId"].as_str())
        else {
            return;
        };
        match kind {
            // Also sent after the end of a turn, so it names a run but never
            // starts one.
            "session" => {
                if let Some(session_id) = session_id {
                    self.update(|state| state.name(run_id, session_id));
                }
            }
            "turn_resumed" => {
                self.started(run_id, event["engine"].as_str().unwrap_or_default(), session_id)
            }
            _ => self.ended(run_id),
        }
    }

    /// The turns an earlier run of the app left behind, newest first.
    pub fn cut_off(&self) -> Vec<UnfinishedTurn> {
        self.state().cut_off.clone()
    }

    /// The user does not want to be asked about this one again.
    pub fn dismiss(self: &Arc<Self>, engine: &str, session_id: &str) {
        self.update(|state| state.cut_off.retain(|turn| !turn.is(engine, session_id)));
    }

    fn state(&self) -> MutexGuard<'_, State> {
        // Every change is a whole one, so a poisoned lock is still usable.
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Callers are on async workers and in the middle of a turn, so the file
    /// is written elsewhere. The order of those writes does not matter: each
    /// one takes the state as it is by then.
    fn update(self: &Arc<Self>, change: impl FnOnce(&mut State)) {
        {
            let mut state = self.state();
            if !state.open {
                return;
            }
            change(&mut state);
        }
        let journal = Arc::clone(self);
        tauri::async_runtime::spawn_blocking(move || journal.save());
    }

    fn save(&self) {
        let mut file = self.file.lock().unwrap_or_else(PoisonError::into_inner);
        let Some(file) = file.as_mut() else { return };
        let turns = self.state().listed();
        let text = match serde_json::to_string(&Stored { turns }) {
            Ok(text) => text,
            Err(error) => return eprintln!("[unfinished] {error}"),
        };
        if text == file.text {
            return;
        }
        match atomic_replace(&file.path, &text) {
            Ok(()) => file.text = text,
            // The turn itself is unaffected; the next change tries again.
            Err(error) => eprintln!("[unfinished] {error}"),
        }
    }
}

#[tauri::command]
pub async fn unfinished_turns(
    state: tauri::State<'_, crate::AppState>,
) -> Result<Vec<UnfinishedTurn>, String> {
    Ok(state.processes.unfinished().cut_off())
}

#[tauri::command]
pub async fn dismiss_unfinished_turn(
    state: tauri::State<'_, crate::AppState>,
    engine: String,
    session_id: String,
) -> Result<(), String> {
    state.processes.unfinished().dismiss(&engine, &session_id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// One run of the app: opens the journal the way startup does.
    fn start_app(path: &std::path::Path) -> Arc<Journal> {
        let journal = Arc::new(Journal::default());
        journal.open(path.to_path_buf());
        journal
    }

    /// The app dies without any goodbye. Pending writes were done by then.
    fn crash(journal: Arc<Journal>) {
        journal.save();
    }

    fn event(run_id: &str, kind: &str, session_id: Option<&str>) -> Value {
        json!({ "runId": run_id, "engine": "claude", "kind": kind, "sessionId": session_id })
    }

    fn sessions(journal: &Journal) -> Vec<String> {
        journal.cut_off().into_iter().map(|turn| turn.session_id).collect()
    }

    /// A directory of its own per test, removed with this value.
    struct Dir(PathBuf);

    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn file() -> (Dir, PathBuf) {
        let dir = std::env::temp_dir().join(format!("ccgui-unfinished-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("unfinished-turns.json");
        (Dir(dir), path)
    }

    #[test]
    fn a_turn_that_ends_fails_or_is_stopped_is_not_offered() {
        let (_dir, path) = file();
        let app = start_app(&path);
        for (run, session) in [("r1", "s1"), ("r2", "s2"), ("r3", "s3"), ("r4", "s4")] {
            app.started(run, "claude", Some(session));
            app.launched(run, "claude", Some(session));
        }
        app.observe(&event("r1", "done", Some("s1")));
        app.observe(&event("r2", "error", Some("s2")));
        // The stop command names the conversation or the run.
        app.stopped("s3");
        app.stopped("r4");
        crash(app);
        assert!(sessions(&start_app(&path)).is_empty());
    }

    #[test]
    fn a_turn_still_running_when_the_app_dies_is_offered_after_the_next_start() {
        let (_dir, path) = file();
        let app = start_app(&path);
        app.started("r1", "claude", Some("s1"));
        app.launched("r1", "claude", Some("s1"));
        // Nothing to offer in this run of the app: it is still running.
        assert!(app.cut_off().is_empty());
        crash(app);

        let next = start_app(&path);
        let turns = next.cut_off();
        assert_eq!(turns.len(), 1);
        assert!(turns[0].is("claude", "s1"));
        assert!((now_ms() - turns[0].started_at).abs() < 60_000);
    }

    #[test]
    fn a_new_conversation_is_known_once_the_engine_named_it() {
        let (_dir, path) = file();
        let app = start_app(&path);
        // Named by its own announcement …
        app.started("r1", "claude", None);
        app.launched("r1", "claude", None);
        app.observe(&event("r1", "session", Some("s1")));
        // … or fixed by the app at launch, which no event repeats …
        app.started("r2", "grok", None);
        app.launched("r2", "grok", Some("s2"));
        // … or not at all: there is no conversation to go back to.
        app.started("r3", "claude", None);
        app.launched("r3", "claude", None);
        crash(app);
        let mut offered = sessions(&start_app(&path));
        offered.sort();
        assert_eq!(offered, ["s1", "s2"]);
    }

    #[test]
    fn a_name_arriving_after_the_end_does_not_bring_the_turn_back() {
        let (_dir, path) = file();
        let app = start_app(&path);
        app.started("r1", "claude", None);
        app.observe(&event("r1", "done", None));
        app.observe(&event("r1", "session", Some("s1")));
        app.launched("r1", "claude", Some("s1"));
        crash(app);
        assert!(sessions(&start_app(&path)).is_empty());
    }

    /// Quitting kills the engines, and a killed engine still reports an end.
    #[test]
    fn quitting_keeps_the_turns_it_takes_down() {
        let (_dir, path) = file();
        let app = start_app(&path);
        app.started("r1", "claude", Some("s1"));
        app.close();
        app.observe(&event("r1", "error", Some("s1")));
        app.stopped("r1");
        app.ended("r1");
        crash(app);
        assert_eq!(sessions(&start_app(&path)), ["s1"]);
    }

    /// A run parked for its background commands has finished its turn; when it
    /// goes on by itself there is a turn to lose again.
    #[test]
    fn a_parked_run_counts_again_once_it_goes_on() {
        let (_dir, path) = file();
        let app = start_app(&path);
        app.started("r1", "claude", Some("s1"));
        app.observe(&event("r1", "done", Some("s1")));
        app.save();
        assert!(sessions(&start_app(&path)).is_empty());
        app.observe(&event("r1", "turn_resumed", Some("s1")));
        crash(app);
        assert_eq!(sessions(&start_app(&path)), ["s1"]);
    }

    #[test]
    fn an_offer_stays_until_the_conversation_goes_on() {
        let (_dir, path) = file();
        let app = start_app(&path);
        app.started("r1", "claude", Some("s1"));
        app.started("r2", "claude", Some("s2"));
        crash(app);

        // Neither another start nor work elsewhere answers it …
        let app = start_app(&path);
        app.started("r3", "claude", Some("s9"));
        app.launched("r3", "claude", Some("s9"));
        app.observe(&event("r3", "done", Some("s9")));
        // … nor a prompt that never reached the engine …
        app.started("r4", "claude", Some("s1"));
        app.ended("r4");
        // … nor a conversation of another engine that shares the id.
        app.launched("r5", "codex", Some("s2"));
        crash(app);
        let app = start_app(&path);
        let mut offered = sessions(&app);
        offered.sort();
        assert_eq!(offered, ["s1", "s2"]);

        app.started("r6", "claude", Some("s1"));
        app.launched("r6", "claude", Some("s1"));
        assert_eq!(sessions(&app), ["s2"]);
        app.observe(&event("r6", "done", Some("s1")));
        crash(app);
        assert_eq!(sessions(&start_app(&path)), ["s2"]);
    }

    #[test]
    fn cut_off_twice_in_one_conversation_is_offered_once() {
        let (_dir, path) = file();
        let app = start_app(&path);
        app.started("r1", "claude", Some("s1"));
        crash(app);
        let app = start_app(&path);
        // Dies while the next prompt is still being launched.
        app.started("r2", "claude", Some("s1"));
        crash(app);
        assert_eq!(sessions(&start_app(&path)), ["s1"]);
    }

    #[test]
    fn dismissing_is_for_that_conversation_and_for_good() {
        let (_dir, path) = file();
        let app = start_app(&path);
        app.started("r1", "claude", Some("s1"));
        app.started("r2", "codex", Some("s1"));
        crash(app);
        let app = start_app(&path);
        app.dismiss("claude", "s1");
        crash(app);
        let turns = start_app(&path).cut_off();
        assert_eq!(turns.len(), 1);
        assert_eq!(turns[0].engine, "codex");
    }

    #[test]
    fn old_and_surplus_offers_are_dropped() {
        let (_dir, path) = file();
        let now = now_ms();
        let turn = |session: String, started_at: i64| UnfinishedTurn {
            engine: "claude".into(),
            session_id: session,
            started_at,
        };
        let mut turns = vec![turn("old".into(), now - KEEP_FOR_MS - 1)];
        turns.extend((0..60).map(|n| turn(format!("s{n}"), now - 1_000 * n)));
        std::fs::write(&path, serde_json::to_string(&Stored { turns }).unwrap()).unwrap();
        let offered = sessions(&start_app(&path));
        assert_eq!(offered.len(), KEEP_AT_MOST);
        // The newest ones, newest first.
        assert_eq!(offered[0], "s0");
        assert!(!offered.contains(&"s59".to_string()) && !offered.contains(&"old".to_string()));
    }

    #[test]
    fn an_unreadable_file_costs_the_offers_and_nothing_else() {
        let (_dir, path) = file();
        for broken in ["{\"turns\":[{\"engine\":", "[]", "\0\0\0\0"] {
            std::fs::write(&path, broken).unwrap();
            let app = start_app(&path);
            assert!(app.cut_off().is_empty());
            app.started("r1", "claude", Some("s1"));
            crash(app);
            assert_eq!(sessions(&start_app(&path)), ["s1"]);
        }
    }

    #[test]
    fn what_is_written_names_the_conversation_only() {
        let (_dir, path) = file();
        let app = start_app(&path);
        app.started("r1", "claude", Some("s1"));
        app.save();
        let stored: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        let entry = stored["turns"][0].as_object().unwrap();
        let mut keys: Vec<&str> = entry.keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(keys, ["engine", "sessionId", "startedAt"]);
    }

    #[test]
    fn a_journal_that_was_not_opened_keeps_nothing() {
        let journal = Arc::new(Journal::default());
        journal.started("r1", "claude", Some("s1"));
        journal.observe(&event("r1", "turn_resumed", Some("s1")));
        journal.save();
        assert!(journal.state().running.is_empty());
    }

    /// The real wiring: the chat sink reports every event before queueing it.
    #[tokio::test]
    async fn the_chat_event_stream_drives_the_journal() {
        struct Nowhere;
        impl crate::event_sink::Emit for Nowhere {
            fn emit_json(&self, _: &str, _: &str) {}
        }
        let (_dir, path) = file();
        let app = start_app(&path);
        let journal = Arc::clone(&app);
        let sink = crate::event_sink::EventSink::observed(Arc::new(Nowhere), move |event| {
            journal.observe(event)
        });
        app.started("r1", "claude", None);
        app.started("r2", "claude", Some("s2"));
        sink.push(event("r1", "session", Some("s1")));
        sink.push(event("r1", "delta", Some("s1")));
        sink.push(event("r2", "done", Some("s2")));
        assert!(sink.is_chat());
        crash(app);
        assert_eq!(sessions(&start_app(&path)), ["s1"]);
    }
}
