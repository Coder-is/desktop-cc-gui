use super::super::goal::tests::{request, Played, Stage};
use super::*;

/// One ordinary turn of a run that is to guess, against a peer that answers
/// the question with `guess`.
async fn guessed(guess: Value) -> Played {
    let stage = Stage::guessing();
    let script = json!({ "turns": [{ "says": "done with step 1" }], "guess": guess });
    stage.play(script, request(None, None), async {}).await
}

fn kinds(played: &Played) -> Vec<&str> {
    played.events.iter().map(|(kind, _)| kind.as_str()).collect()
}

#[tokio::test]
async fn the_guess_follows_the_reported_turn() {
    let played = guessed(json!("“now step 2 the same way”\n")).await;
    assert_eq!(kinds(&played)[kinds(&played).len() - 2..], ["done", "next_prompt"]);
    assert_eq!(played.of("done").len(), 1);
    assert_eq!(*played.of("next_prompt")[0], json!({ "text": "now step 2 the same way" }));
    let asked = played.log.iter().find(|line| line.starts_with("thread/sample")).unwrap();
    assert_eq!(asked, "thread/sample thread-123 turn-1 low", "{:?}", played.log);
}

#[tokio::test]
async fn no_guess_leaves_the_turn_as_it_was() {
    // Nothing obvious, a tool instead of an answer, an answer that is no line.
    for guess in [json!("NONE"), json!(null), json!("I think:\nstep 2")] {
        let played = guessed(guess.clone()).await;
        assert_eq!(kinds(&played).last(), Some(&"done"), "{guess}");
    }
}

/// `thread/sample` is newer than goals: whoever lacks it says so.
#[tokio::test]
async fn a_cli_that_cannot_guess_is_not_an_error() {
    let stage = Stage::guessing();
    let script = json!({ "turns": [{ "says": "done" }] });
    let played = stage.play(script, request(None, None), async {}).await;
    assert!(played.log.iter().any(|line| line.starts_with("thread/sample")));
    assert_eq!(kinds(&played).last(), Some(&"done"));
    assert!(played.of("error").is_empty() && played.of("warn").is_empty());
}

#[tokio::test]
async fn nothing_is_asked_unless_it_is_wanted() {
    let sampled = |played: &Played| played.log.iter().any(|line| line.starts_with("thread/sample"));
    let script = json!({ "turns": [{ "says": "done" }], "guess": "go on" });
    let played = Stage::new().play(script, request(None, None), async {}).await;
    assert!(!sampled(&played), "the setting is off");
    let failed = json!({ "turns": [{ "fails": "no quota" }], "guess": "go on" });
    let played = Stage::guessing().play(failed, request(None, None), async {}).await;
    assert!(!sampled(&played), "the turn failed");
    assert_eq!(played.of("error").len(), 1);
}

/// The next message, a rename, a delete: whatever needs the conversation does
/// not wait for the answer, and the answer no longer matters.
#[tokio::test]
async fn whoever_needs_the_conversation_ends_the_wait() {
    let stage = Stage::guessing();
    let script = json!({ "turns": [{ "says": "done" }], "guess": "never" });
    let registry = Arc::clone(&stage.registry);
    let ended = async {
        stage.until("thread/sample thread-123 turn-1 low").await;
        assert!(registry.live_run_ids(&["test-run".to_string()]).is_empty());
        assert_eq!(registry.active_run_count(), 0);
        let started = Instant::now();
        registry.end_guess("thread-123").await;
        assert!(started.elapsed() < Duration::from_millis(1500), "{:?}", started.elapsed());
        assert!(registry.get("test-run").is_none(), "gone before the next one starts");
    };
    let played = stage.play(script, request(None, None), ended).await;
    assert_eq!(kinds(&played).last(), Some(&"done"));
    assert_eq!(played.of("done").len(), 1);
}

#[tokio::test]
async fn an_answer_that_never_comes_is_given_up() {
    let started = Instant::now();
    let played = guessed(json!("never")).await;
    assert!(started.elapsed() < next_prompt::PATIENCE + Duration::from_secs(3));
    assert_eq!(kinds(&played).last(), Some(&"done"));
}
