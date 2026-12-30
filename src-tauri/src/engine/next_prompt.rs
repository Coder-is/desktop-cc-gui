//! A guess at what the user will type next (设置 → 通用 → 行为 → 猜你的下一句).
//! Off by default: every turn then costs one request more.
//!
//! The composer shows the guess greyed out in its empty field and Tab puts it
//! there. Nothing is ever sent by itself.
//!
//! - **Claude Code** guesses by itself: with `--prompt-suggestions` it sends a
//!   `prompt_suggestion` line 4–7 s after the turn's result, provided its stdin
//!   is still open (measured on 2.1.358; with stdin closed at the result, as in
//!   every other run, it leaves at once). It stays silent when it has nothing:
//!   after a first turn, with a cold prompt cache, near the usage limit.
//! - **Codex** has a request made for this (`thread/prediction/request`), but
//!   0.180.0 answers "not implemented yet". `thread/sample` puts a question of
//!   ours to the thread's model without adding it to the thread: 1.5–3 s, over
//!   nine tenths of the input from the cache. See `codex_app/guess.rs`.
//!
//! Either way the process outlives the turn it settled. `done` is not held back
//! for that, and whatever needs the session next ends the wait first
//! ([`ProcessRegistry::end_guess`]): two Claude processes on one conversation
//! would both write its transcript, and Codex turns the second one away
//! ("already has an active writer").

use super::{ProcessRegistry, SendRequest};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, SystemTime};

/// How long a process may stay for its guess. Claude does not say when it has
/// none, so this is also what a silent one costs.
pub(crate) const PATIENCE: Duration = Duration::from_secs(if cfg!(test) { 2 } else { 20 });

/// Longer than a prompt anyone would read in grey.
const MAX_CHARS: usize = 200;

pub(crate) const CLAUDE_FLAG: &str = "--prompt-suggestions";

/// Makes Claude drop a guess it has already asked for. Without it the process
/// sits the answer out before it ends (2.9 s against 0.02 s). The transcript is
/// the same either way.
const CLAUDE_STOP: &str =
    r#"{"type":"control_request","request_id":"guess","request":{"subtype":"interrupt"}}"#;

static ENABLED: AtomicBool = AtomicBool::new(false);

/// Apply the setting: at startup and after every settings write. The next turn
/// goes by it.
pub fn set_enabled(enabled: bool) {
    ENABLED.store(enabled, Ordering::Relaxed);
}

/// Whether this run is to guess the next prompt when its turn is over.
pub(crate) fn wanted(engine: &str, is_chat: bool, remote: bool, req: &SendRequest) -> bool {
    ENABLED.load(Ordering::Relaxed) && suits(engine, is_chat, remote, req)
}

/// Only a chat has a composer to show it in; a goal, a plan and a compaction are
/// not followed by just any prompt; and the tools that act on the screen or in
/// the browser must not outlive the turn they were granted for.
fn suits(engine: &str, is_chat: bool, remote: bool, req: &SendRequest) -> bool {
    matches!(engine, "claude" | "codex")
        && is_chat
        && !remote
        && !req.native_compact
        && req.goal.is_none()
        && !req.no_tools
        && req.computer_use != Some(true)
        && req.browser.is_none()
        && !matches!(
            req.permission.as_deref(),
            Some("plan" | super::codex_read_only::PERMISSION)
        )
}

/// Whether this Claude Code knows [`CLAUDE_FLAG`]: an older one would refuse to
/// start. Asked once per installed binary; a failed look is not remembered.
pub(crate) async fn claude_offers_it(bin: &str) -> bool {
    type Known = HashMap<(String, Option<SystemTime>), bool>;
    static KNOWN: LazyLock<Mutex<Known>> = LazyLock::new(Default::default);
    let modified = std::fs::metadata(bin).and_then(|file| file.modified()).ok();
    let key = (bin.to_string(), modified);
    if let Some(known) = KNOWN.lock().ok().and_then(|known| known.get(&key).copied()) {
        return known;
    }
    let Some(help) = super::codex::help_text(bin, &["--help"]).await else {
        return false;
    };
    let offers = help.contains(CLAUDE_FLAG);
    if let Ok(mut known) = KNOWN.lock() {
        known.insert(key, offers);
    }
    offers
}

/// The guess as one line a person could have typed; None = there is none.
///
/// What a model says here may have been steered by a file it read, and the user
/// sends it with two keys: nothing invisible may ride along, and an answer that
/// is not a single short line is no guess.
pub(crate) fn clean(text: &str) -> Option<String> {
    let mut lines = text.lines().map(str::trim).filter(|line| !line.is_empty());
    let line = lines.next().filter(|_| lines.next().is_none())?;
    let visible: String = line.chars().filter(|&c| c == '\t' || !invisible(c)).collect();
    let mut line = visible.split_whitespace().collect::<Vec<_>>().join(" ");
    for (open, close) in [('"', '"'), ('“', '”'), ('「', '」'), ('`', '`'), ('\'', '\'')] {
        let inner = line.strip_prefix(open).and_then(|rest| rest.strip_suffix(close));
        if let Some(inner) = inner.filter(|inner| !inner.contains([open, close])) {
            line = inner.trim().to_string();
        }
    }
    let said: String = line.chars().filter(|c| c.is_alphanumeric()).flat_map(char::to_lowercase).collect();
    let nothing = matches!(said.as_str(), "" | "none" | "null" | "nosuggestion" | "nosuggestions" | "nothing" | "无");
    (!nothing && line.chars().count() <= MAX_CHARS).then_some(line)
}

/// Control, zero-width, direction-changing and tag characters.
fn invisible(c: char) -> bool {
    c.is_control()
        || matches!(
            c,
            '\u{ad}' | '\u{61c}' | '\u{115f}' | '\u{1160}' | '\u{180e}' | '\u{200b}'..='\u{200f}'
                | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{3164}' | '\u{feff}' | '\u{ffa0}'
                | '\u{fff9}'..='\u{fffb}' | '\u{e0000}'..='\u{e0fff}'
        )
}

/// Let a settled run's process stay for its guess, but not for ever.
pub(crate) fn wait_for_it(registry: &Arc<ProcessRegistry>, engine: &str, session_id: &str, run_id: &str) {
    // Codex sits its answer out even with its stdin closed (2 s). Its process is
    // ended, as it is after every other run.
    let stop = (engine == "claude").then_some(CLAUDE_STOP);
    registry.start_guess(session_id, run_id, stop);
    let registry = Arc::clone(registry);
    let run_id = run_id.to_string();
    tokio::spawn(async move {
        tokio::time::sleep(PATIENCE).await;
        if registry.finish_guess(&run_id) {
            registry.close_stdin(&run_id);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::super::ChildEntry;
    use super::*;

    #[test]
    fn only_an_ordinary_chat_turn_is_followed_by_a_guess() {
        let request = |change: fn(&mut SendRequest)| {
            let mut req = SendRequest {
                session_id: None,
                workspace: std::env::temp_dir(),
                prompt: "hi".into(),
                prompt_contributions: Vec::new(),
                native_compact: false,
                goal: None,
                images: Vec::new(),
                model: None,
                effort: None,
                service_tier: None,
                permission: Some("auto".into()),
                additional_dirs: Vec::new(),
                provider_id: None,
                computer_use: None,
                memory_bot: None,
                allowed_tools: None,
                no_tools: false,
                append_system_prompt: None,
                browser: None,
            };
            change(&mut req);
            req
        };
        let ordinary = request(|_| {});
        assert!(suits("claude", true, false, &ordinary) && suits("codex", true, false, &ordinary));
        assert!(!suits("codebuddy", true, false, &ordinary), "not verified there");
        assert!(!suits("claude", false, false, &ordinary), "a plugin or a mission has no composer");
        assert!(!suits("claude", true, true, &ordinary), "WSL and SSH");
        for (what, change) in [
            ("compaction", (|req| req.native_compact = true) as fn(&mut SendRequest)),
            ("goal", |req| req.goal = Some(super::super::codex_goal::GoalRun::Resume)),
            ("no tools", |req| req.no_tools = true),
            ("computer use", |req| req.computer_use = Some(true)),
            ("plan", |req| req.permission = Some("plan".into())),
            ("plugin", |req| req.permission = Some("plugin-read-only".into())),
        ] {
            assert!(!suits("claude", true, false, &request(change)), "{what}");
        }
        assert!(!wanted("claude", true, false, &ordinary), "off until the user turns it on");
    }

    fn settled_run(registry: &ProcessRegistry) {
        let entry = ChildEntry {
            child: None,
            pid: 4_000_000_123,
            run_id: "run".into(),
            killed: Arc::default(),
            reader_abort: Arc::default(),
            stdin: None,
            questions: Arc::default(),
            plans: Arc::default(),
        };
        registry.insert("run".into(), entry.clone());
        registry.insert_alias("session".into(), entry);
    }

    #[tokio::test]
    async fn a_run_that_only_guesses_is_over_for_everyone_else() {
        let registry = Arc::new(ProcessRegistry::default());
        settled_run(&registry);
        assert_eq!(registry.active_run_count(), 1);
        wait_for_it(&registry, "codex", "session", "run");
        assert_eq!(registry.active_run_count(), 0, "a quit need not wait");
        assert!(registry.live_run_ids(&["run".into()]).is_empty());
        assert!(registry.finish_guess("run"), "the guess came");
        assert!(!registry.finish_guess("run"), "and only one counts");
    }

    #[tokio::test]
    async fn a_guess_that_never_comes_is_given_up() {
        let registry = Arc::new(ProcessRegistry::default());
        settled_run(&registry);
        wait_for_it(&registry, "claude", "session", "run");
        tokio::time::sleep(PATIENCE + Duration::from_millis(300)).await;
        assert!(!registry.finish_guess("run"));
    }

    /// The run's process goes 80 ms from now. Tells whether it was killed by then.
    fn leaves_soon(registry: &Arc<ProcessRegistry>) -> tokio::task::JoinHandle<bool> {
        let registry = Arc::clone(registry);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(80)).await;
            let killed = registry.get("run").unwrap().killed.load(Ordering::SeqCst);
            registry.remove_run_if_pid("run", 4_000_000_123);
            registry.release_guess("run");
            killed
        })
    }

    #[tokio::test]
    async fn the_session_is_free_once_the_wait_is_ended() {
        for engine in ["claude", "codex"] {
            let registry = Arc::new(ProcessRegistry::default());
            settled_run(&registry);
            registry.end_guess("session").await;
            assert!(registry.get("run").is_some(), "a run that is not guessing is left alone");
            wait_for_it(&registry, engine, "session", "run");
            let process = leaves_soon(&registry);
            registry.end_guess("session").await;
            assert!(registry.get("session").is_none(), "back only when it is gone");
            assert!(!registry.finish_guess("run"), "what it still says does not count");
            assert_eq!(process.await.unwrap(), engine == "codex", "claude goes when told");
        }
    }

    /// The guess is on the screen a moment before its process is gone, and that
    /// is when the user presses Tab and Enter.
    #[tokio::test]
    async fn the_session_waits_for_a_process_that_is_just_leaving() {
        for engine in ["claude", "codex"] {
            let registry = Arc::new(ProcessRegistry::default());
            settled_run(&registry);
            wait_for_it(&registry, engine, "session", "run");
            assert!(registry.finish_guess("run"), "the guess came");
            assert_eq!(registry.active_run_count(), 0, "still nothing to hold a quit back");
            let process = leaves_soon(&registry);
            registry.end_guess("session").await;
            assert!(registry.get("session").is_none(), "back only when it is gone");
            assert!(!process.await.unwrap(), "it is leaving already");
        }
    }

    #[test]
    fn a_guess_is_one_plain_line() {
        assert_eq!(clean("  Now step 3 the same way.\n").as_deref(), Some("Now step 3 the same way."));
        assert_eq!(clean("把第 2 步也写成代码，最多 12 行。").as_deref(), Some("把第 2 步也写成代码，最多 12 行。"));
        assert_eq!(clean("\"run the tests\"").as_deref(), Some("run the tests"));
        assert_eq!(clean("“跑一下测试”").as_deref(), Some("跑一下测试"));
        assert_eq!(clean("rename \"a\" to \"b\"").as_deref(), Some("rename \"a\" to \"b\""));
        assert_eq!(clean("a\tb   c").as_deref(), Some("a b c"));
        assert_eq!(clean(&"好".repeat(200)).map(|line| line.chars().count()), Some(200));
    }

    #[test]
    fn an_answer_that_is_none_is_dropped() {
        for text in ["", "  \n ", "NONE", "None.", "_(no suggestion)_", "[no suggestions]", "无", "\"\"", "null", "…"] {
            assert_eq!(clean(text), None, "{text:?}");
        }
        assert_eq!(clean("I would guess:\nrun the tests"), None);
        assert_eq!(clean(&"x".repeat(201)), None);
    }

    #[test]
    fn nothing_invisible_rides_along() {
        let hidden = "run the tests\u{202e}\u{200b}\u{feff}\u{e0072}\u{e006d}\u{7}\u{1b}[31m";
        assert_eq!(clean(hidden).as_deref(), Some("run the tests[31m"));
        assert_eq!(clean("\u{200b}\u{2066}\u{3164}"), None);
    }
}
