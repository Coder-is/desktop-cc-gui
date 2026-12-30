//! Asking Codex what the user will type next, once a chat turn is over (see
//! `engine/next_prompt.rs`).

use super::super::next_prompt;
use super::*;

const ASK: &str = "Guess what the user will most likely type next in this conversation. \
Reply with that message alone: in the user's own language and wording, at most 12 words, no quotes, no explanation. \
Only something they would plainly want now, such as the next step they already asked for in this way. \
If nothing stands out, reply with the single word NONE. Do not call any tools.";

/// Report the turn, then ask. The thread stays as it is, and a CLI that does not
/// know the request refuses it at once and for free.
pub(super) async fn ask(
    server: &mut AppServer,
    killed: &Arc<AtomicBool>,
    (core, state, view): (&TurnCore, &mut TurnState, &mut TurnView),
) {
    let (Some(thread_id), Some(turn_id)) = (view.thread_id.clone(), view.last_turn.clone()) else {
        return;
    };
    if state.saw_error || killed.load(Ordering::SeqCst) || view.goal.is_active() {
        return;
    }
    // Nobody waits for a guess to see that the turn is over.
    state.guess_next = true;
    report(core, state, view, Ok(()), killed);
    core.sink.flush();
    let answer = sample(server, killed, (core, state, view), &thread_id, &turn_id).await;
    match answer.ok().flatten() {
        Some(text) => core.dispatch_event(state, EngineEvent::NextPrompt(text)),
        None => {
            core.registry.finish_guess(&core.run_id);
        }
    }
}

async fn sample(
    server: &mut AppServer,
    killed: &AtomicBool,
    projection: (&TurnCore, &mut TurnState, &mut TurnView),
    thread_id: &str,
    turn_id: &str,
) -> Result<Option<String>, String> {
    let params = json!({
        "threadId": thread_id,
        "expectedTurnId": turn_id,
        "prompt": ASK,
        // Applied only where it leaves the prompt cache intact.
        "effort": "low",
    });
    let key = server.request("thread/sample", params).await?;
    let answer = server
        .pump(
            "thread/sample",
            Expect::Reply(&key),
            Instant::now() + next_prompt::PATIENCE,
            killed,
            None,
            projection,
        )
        .await?;
    // No text: the model reached for a tool instead, which is not run.
    Ok(answer.and_then(|answer| Some(answer.get("text")?.as_str()?.to_string())))
}

#[cfg(test)]
mod tests;
