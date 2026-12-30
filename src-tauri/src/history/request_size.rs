//! How large the next request of a Claude Code conversation is, read from its
//! transcript.
//!
//! Claude Code sends the whole conversation with every model call, and every
//! tool result is one more call. Images stay in it as base64, so a conversation
//! that keeps taking screenshots grows to tens of MB per request. On a slow
//! line sending that takes minutes in which the CLI has nothing to report, and
//! past 32 MB the API refuses it. The CLI never says how large it got, so the
//! size is read from where it keeps the conversation.
//!
//! Held against the request bodies of Claude Code 2.1.329 and 2.1.358 for real
//! conversations of 1 to 13 MB: the images match to the byte, the total lands
//! between 10% under and 22% over, high where old tool output is a large part of
//! it. Left out: the system prompt and tool definitions (well under 1 MB). Not
//! modelled: the CLI drops the oldest images past 100 on a 200K-context model,
//! 600 on a 1M one.

use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use std::borrow::Cow;
use std::io::BufRead;
use std::path::Path;
use std::sync::Arc;

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestSize {
    pub bytes: u64,
    pub images: u32,
    /// The images' share of `bytes`.
    pub image_bytes: u64,
}

/// One transcript line. Content stays raw: only its length counts, and a line
/// can hold a whole screenshot.
#[derive(Deserialize)]
struct Line<'a> {
    #[serde(borrow, rename = "type")]
    kind: Cow<'a, str>,
    #[serde(default)]
    subtype: Option<String>,
    #[serde(default, rename = "isSidechain")]
    sidechain: bool,
    #[serde(borrow, default)]
    message: Option<&'a RawValue>,
}

#[derive(Deserialize)]
struct Turn<'a> {
    #[serde(borrow, default)]
    content: Option<&'a RawValue>,
}

#[derive(Deserialize)]
struct Block<'a> {
    #[serde(borrow, default, rename = "type")]
    kind: Cow<'a, str>,
    #[serde(borrow, default)]
    source: Option<&'a RawValue>,
    /// A tool result's own blocks: screenshots and files the tools read.
    #[serde(borrow, default)]
    content: Option<&'a RawValue>,
}

impl RequestSize {
    fn add(&mut self, content: &RawValue) {
        self.bytes += content.get().len() as u64;
        self.add_images(content);
    }

    fn add_images(&mut self, content: &RawValue) {
        // Plain text is a JSON string, not a list of blocks.
        let Ok(blocks) = serde_json::from_str::<Vec<Block>>(content.get()) else {
            return;
        };
        for block in blocks {
            match (&*block.kind, block.source, block.content) {
                ("image", Some(source), _) => {
                    self.images += 1;
                    self.image_bytes += source.get().len() as u64;
                }
                ("tool_result", _, Some(inner)) => self.add_images(inner),
                _ => {}
            }
        }
    }
}

fn measure(mut transcript: impl BufRead) -> std::io::Result<RequestSize> {
    let mut size = RequestSize::default();
    let mut line = Vec::new();
    loop {
        line.clear();
        if transcript.read_until(b'\n', &mut line)? == 0 {
            return Ok(size);
        }
        // The last line may still be on its way into the file.
        let Ok(record) = serde_json::from_slice::<Line>(&line) else {
            continue;
        };
        match &*record.kind {
            // What came before a compaction is not sent any more.
            "system" if record.subtype.as_deref() == Some("compact_boundary") => {
                size = RequestSize::default();
            }
            // A subagent talks to the model in requests of its own.
            "user" | "assistant" if !record.sidechain => {
                let content = record
                    .message
                    .and_then(|message| serde_json::from_str::<Turn>(message.get()).ok())
                    .and_then(|turn| turn.content);
                if let Some(content) = content {
                    size.add(content);
                }
            }
            _ => {}
        }
    }
}

fn measure_file(path: &Path) -> Result<RequestSize, String> {
    std::fs::File::open(path)
        .and_then(|file| measure(std::io::BufReader::new(file)))
        .map_err(|e| format!("read {}: {e}", path.display()))
}

/// None when there is nothing to read it from: another engine, or a conversation
/// without a transcript on this machine.
#[tauri::command]
pub async fn session_request_size(
    state: tauri::State<'_, crate::AppState>,
    engine: String,
    session_id: String,
) -> Result<Option<RequestSize>, String> {
    if engine != "claude" {
        return Ok(None);
    }
    let db = Arc::clone(&state.db);
    // Off the IPC thread: such a transcript runs to tens of MB itself.
    tauri::async_runtime::spawn_blocking(move || {
        super::reader::find_session_file_path(&db, &engine, &session_id)?
            .map(|path| measure_file(&path))
            .transpose()
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn size_of(lines: &[Value]) -> RequestSize {
        let text: String = lines.iter().map(|line| format!("{line}\n")).collect();
        measure(text.as_bytes()).unwrap()
    }

    fn turn(role: &str, content: Value) -> Value {
        json!({ "type": role, "message": { "role": role, "content": content } })
    }

    fn image(payload: usize) -> Value {
        json!({
            "type": "image",
            "source": { "type": "base64", "media_type": "image/jpeg", "data": "A".repeat(payload) }
        })
    }

    #[test]
    fn counts_pasted_and_tool_result_images() {
        let pasted = json!([image(1000), { "type": "text", "text": "看图" }]);
        let result = json!([
            { "type": "tool_result", "tool_use_id": "t1", "content": [image(3000), image(500)] },
            { "type": "tool_result", "tool_use_id": "t2", "content": "只有文字" }
        ]);
        let size = size_of(&[
            turn("user", pasted.clone()),
            turn("assistant", json!([{ "type": "tool_use", "id": "t1", "name": "Read", "input": {} }])),
            turn("user", result.clone()),
        ]);
        assert_eq!(size.images, 3);
        let sources: usize = [1000, 3000, 500].iter().map(|n| image(*n)["source"].to_string().len()).sum();
        assert_eq!(size.image_bytes, sources as u64);
        let assistant = json!([{ "type": "tool_use", "id": "t1", "name": "Read", "input": {} }]);
        let all = pasted.to_string().len() + result.to_string().len() + assistant.to_string().len();
        assert_eq!(size.bytes, all as u64);
    }

    #[test]
    fn plain_text_turns_count_without_images() {
        let size = size_of(&[turn("user", json!("你好")), turn("assistant", json!([{ "type": "text", "text": "在" }]))]);
        assert_eq!(size.images, 0);
        assert_eq!(size.bytes, ("\"你好\"".len() + r#"[{"type":"text","text":"在"}]"#.len()) as u64);
    }

    #[test]
    fn starts_over_at_the_last_compaction() {
        let boundary = json!({ "type": "system", "subtype": "compact_boundary" });
        let size = size_of(&[
            turn("user", json!([image(9000)])),
            boundary.clone(),
            turn("user", json!([image(700)])),
            boundary,
            turn("user", json!("摘要")),
            // Other system lines are not a compaction.
            json!({ "type": "system", "subtype": "turn_duration" }),
        ]);
        assert_eq!(size, RequestSize { bytes: "\"摘要\"".len() as u64, images: 0, image_bytes: 0 });
    }

    #[test]
    fn leaves_out_subagents_and_what_the_ui_keeps_beside_the_message() {
        let mut subagent = turn("user", json!([image(9000)]));
        subagent["isSidechain"] = json!(true);
        // The CLI writes a tool's image twice; only `message` is sent.
        let mut result = turn("user", json!([{ "type": "tool_result", "content": [image(40)] }]));
        result["isSidechain"] = json!(false);
        result["toolUseResult"] = json!({ "file": { "base64": "A".repeat(9000) } });
        let size = size_of(&[subagent, result.clone(), json!({ "type": "file-history-snapshot" })]);
        assert_eq!(size.images, 1);
        assert_eq!(size.bytes, result["message"]["content"].to_string().len() as u64);
    }

    #[test]
    fn survives_broken_and_half_written_lines() {
        let whole = turn("user", json!("好"));
        let half = &turn("user", json!([image(5000)])).to_string()[..3000];
        let text = format!("not json\n\n{{\"type\":7}}\n{whole}\n{half}");
        let size = measure(text.as_bytes()).unwrap();
        assert_eq!(size, RequestSize { bytes: "\"好\"".len() as u64, images: 0, image_bytes: 0 });
        assert!(measure_file(Path::new("/no/such/transcript.jsonl")).is_err());
    }
}
