//! 「标注页面」: in an in-app browser tab the user points at an element (or
//! drags a box), writes what should change there, and hands the notes to the
//! conversation as text. This module only runs the page half
//! (`browser_notes.js`) in that tab: it puts the picking layer up, asks what
//! was picked, and takes the layer away. The notes are written and kept in
//! the app; the page never sees them.
//!
//! Started by the user's click on the toolbar button only. No screenshot is
//! taken: a note describes the element in words (selector, tag, position).

use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager};

use crate::browser_agent::{call_script, decode_eval_result, eval_raw};

const NOTES_JS: &str = include_str!("browser_notes.js");
/// A page that is loading or busy answers late; the pane just asks again.
const TIMEOUT: Duration = Duration::from_secs(3);
/// One description is a few hundred bytes. A page can put anything in the
/// answer, so cap it before it is parsed.
const MAX_REPLY_BYTES: usize = 64 * 1024;
const MAX_MARKS: usize = 100;
const MAX_FIELD_BYTES: usize = 8 * 1024;

/// A note that is already written, drawn on the page with its number.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Mark {
    /// `None` = the one being written right now.
    pub number: Option<u32>,
    pub url: String,
    pub selector: String,
    /// A box the user dragged: its place inside the element `selector` names.
    pub offset: Option<Offset>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Offset {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum NotesAction {
    Start { marks: Vec<Mark> },
    /// `seen`: the last pick the pane has. `marks`: only when they changed.
    Poll { seen: u64, marks: Option<Vec<Mark>> },
    Stop,
}

impl NotesAction {
    fn name(&self) -> &'static str {
        match self {
            NotesAction::Start { .. } => "start",
            NotesAction::Poll { .. } => "poll",
            NotesAction::Stop => "stop",
        }
    }

    fn args(&self) -> Value {
        match self {
            NotesAction::Start { marks } => serde_json::json!({ "marks": marks }),
            NotesAction::Poll { seen, marks } => serde_json::json!({ "seen": seen, "marks": marks }),
            NotesAction::Stop => serde_json::json!({}),
        }
    }

    fn check(&self) -> Result<(), String> {
        let marks = match self {
            NotesAction::Start { marks } => marks.as_slice(),
            NotesAction::Poll { marks, .. } => marks.as_deref().unwrap_or_default(),
            NotesAction::Stop => &[],
        };
        let oversized = |mark: &Mark| mark.url.len() > MAX_FIELD_BYTES || mark.selector.len() > MAX_FIELD_BYTES;
        if marks.len() > MAX_MARKS || marks.iter().any(oversized) {
            return Err("too many page notes".into());
        }
        Ok(())
    }
}

fn read_reply(raw: &str) -> Result<Value, String> {
    if raw.len() > MAX_REPLY_BYTES {
        return Err("the page returned too much".into());
    }
    decode_eval_result(raw)
}

fn picked(reply: &Value) -> bool {
    reply.get("picked").is_some_and(|value| !value.is_null())
}

/// Run one step of「标注页面」in a browser tab and return the page's answer
/// (`{ok, on, left, seq, picked}`). Untrusted: the pane validates every field.
#[tauri::command]
pub async fn browser_notes(app: AppHandle, id: String, request: NotesAction) -> Result<Value, String> {
    crate::browser::validate_id(&id)?;
    request.check()?;
    let webview = app
        .get_webview(&crate::browser::label(&id))
        .ok_or_else(|| format!("browser webview {id} not found"))?;
    let script = call_script(NOTES_JS, request.name(), &request.args());
    let reply = read_reply(&eval_raw(&webview, script, TIMEOUT).await?)?;
    if picked(&reply) {
        // The click left the keyboard in the page, and the note is typed in
        // the app right below it.
        if let Some(main) = app.get_webview("main") {
            let _ = main.set_focus();
        }
    }
    Ok(reply)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn mark(selector: &str) -> Value {
        json!({ "number": 1, "url": "https://x.test/", "selector": selector, "offset": null })
    }

    #[test]
    fn the_pane_can_only_ask_for_the_three_steps() {
        let start: NotesAction = serde_json::from_value(json!({ "action": "start", "marks": [mark("#a")] })).unwrap();
        assert_eq!(start.name(), "start");
        assert_eq!(start.args()["marks"][0]["selector"], "#a");
        let poll: NotesAction = serde_json::from_value(json!({ "action": "poll", "seen": 3 })).unwrap();
        assert_eq!(poll, NotesAction::Poll { seen: 3, marks: None });
        assert_eq!(poll.args(), json!({ "seen": 3, "marks": null }));
        let stop: NotesAction = serde_json::from_value(json!({ "action": "stop" })).unwrap();
        assert_eq!(stop.args(), json!({}));
        for refused in [
            json!({ "action": "eval", "js": "1" }),
            json!({ "action": "start" }),
            json!({ "action": "start", "marks": [{ "number": 1, "url": "u", "selector": "s", "offset": null, "text": "note" }] }),
        ] {
            assert!(serde_json::from_value::<NotesAction>(refused.clone()).is_err(), "{refused}");
        }
    }

    /// The page can read whatever goes in, so a note's text must have no way in.
    #[test]
    fn a_mark_carries_no_note_text() {
        let sent = serde_json::to_value(Mark {
            number: Some(2),
            url: "https://x.test/".into(),
            selector: "#save".into(),
            offset: Some(Offset { x: 1.0, y: 2.0, width: 3.0, height: 4.0 }),
        })
        .unwrap();
        let mut keys: Vec<_> = sent.as_object().unwrap().keys().cloned().collect();
        keys.sort();
        assert_eq!(keys, ["number", "offset", "selector", "url"]);
    }

    #[test]
    fn selectors_reach_the_script_as_json_not_as_code() {
        let action = NotesAction::Start {
            marks: vec![Mark { number: None, url: String::new(), selector: "\"); alert(1); (\"".into(), offset: None }],
        };
        let script = call_script(NOTES_JS, action.name(), &action.args());
        assert!(script.contains(r#"\"); alert(1); (\""#));
        assert!(script.starts_with("(() => { try { return JSON.stringify(("));
        assert!(script.contains("ccguiPageNotes"));
    }

    #[test]
    fn oversized_input_and_answers_are_refused() {
        let many: Vec<Value> = (0..MAX_MARKS + 1).map(|_| mark("#a")).collect();
        let action: NotesAction = serde_json::from_value(json!({ "action": "start", "marks": many })).unwrap();
        assert!(action.check().is_err());
        let long: NotesAction =
            serde_json::from_value(json!({ "action": "poll", "seen": 0, "marks": [mark(&"a".repeat(MAX_FIELD_BYTES + 1))] })).unwrap();
        assert!(long.check().is_err());
        assert!(NotesAction::Stop.check().is_ok());

        let answer = |text: &str| serde_json::to_string(&json!({ "ok": true, "picked": text }).to_string()).unwrap();
        assert!(picked(&read_reply(&answer("x")).unwrap()));
        assert!(read_reply(&answer(&"x".repeat(MAX_REPLY_BYTES))).is_err());
    }

    #[test]
    fn focus_only_moves_when_something_was_picked() {
        assert!(!picked(&json!({ "ok": true, "on": true, "picked": null })));
        assert!(!picked(&json!({ "ok": true, "on": true })));
        assert!(picked(&json!({ "ok": true, "picked": { "kind": "element" } })));
    }
}
