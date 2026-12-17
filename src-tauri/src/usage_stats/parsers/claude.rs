//! Claude Code transcripts: `<claude home>/projects/**/*.jsonl`, subagent
//! (`<session>/subagents/agent-*.jsonl`) and sidechain files included.
//!
//! Claude Code writes one API response as several lines (one per content
//! block) that all repeat the same `message.usage`. Every line maps to the
//! same key — `message.id` + `requestId` — so the store upserts them into a
//! single event (last write wins). The same key also collapses the copies
//! that `--resume` / fork write into a new session file.
//!
//! Duration: the transcript has no request timing. The request goes out
//! right after the line it answers — the prompt or the tool results, both
//! `type:"user"` lines — and each block line is written when that block
//! finishes, so duration = block timestamp − the latest `user` line before
//! the response's first block (the store keeps the longest, i.e. the last
//! block's). The start is pinned at the first block: with streamed tool
//! execution a tool result can land between two blocks of one response.
//! `attachment` lines are not starts (some are written after the reply
//! began). Old transcripts kept subagent (`isSidechain`) turns in the main
//! file, so sidechain lines keep their own start. No `user` line seen since
//! the read began (an incremental read resuming mid-file after an upgrade)
//! means no duration rather than a guess.

use super::{clean, de_count, de_flag, de_opt_string, model_or_unknown, UsageEvent};
use crate::usage_stats::time::parse_iso_ms;
use crate::usage_stats::timing::duration_between;
use crate::usage_stats::types::Tokens;
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
struct Line {
    #[serde(default, rename = "type", deserialize_with = "de_opt_string")]
    kind: Option<String>,
    #[serde(default)]
    message: Option<Message>,
    #[serde(default, rename = "requestId", deserialize_with = "de_opt_string")]
    request_id: Option<String>,
    #[serde(default, deserialize_with = "de_opt_string")]
    timestamp: Option<String>,
    #[serde(default, deserialize_with = "de_opt_string")]
    cwd: Option<String>,
    #[serde(default, rename = "sessionId", deserialize_with = "de_opt_string")]
    session_id: Option<String>,
    #[serde(default, deserialize_with = "de_opt_string")]
    uuid: Option<String>,
    #[serde(default, rename = "isSidechain", deserialize_with = "de_flag")]
    is_sidechain: bool,
}

#[derive(Deserialize)]
struct Message {
    #[serde(default, deserialize_with = "de_opt_string")]
    id: Option<String>,
    #[serde(default, deserialize_with = "de_opt_string")]
    model: Option<String>,
    #[serde(default)]
    usage: Option<Usage>,
}

#[derive(Deserialize)]
struct Usage {
    #[serde(default, deserialize_with = "de_count")]
    input_tokens: i64,
    #[serde(default, deserialize_with = "de_count")]
    output_tokens: i64,
    #[serde(default, deserialize_with = "de_count")]
    cache_creation_input_tokens: i64,
    #[serde(default, deserialize_with = "de_count")]
    cache_read_input_tokens: i64,
}

/// Placeholder model Claude Code stamps on locally generated messages
/// (interrupts, API errors); never a billed response.
const SYNTHETIC_MODEL: &str = "<synthetic>";

/// Request-start tracking for one conversation chain.
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
struct Chain {
    /// Timestamp of the latest `type:"user"` line (prompt or tool results).
    #[serde(default)]
    last_input_ms: Option<i64>,
    /// Key of the response whose blocks are being written, and the request
    /// start pinned at its first block.
    #[serde(default)]
    open_key: Option<String>,
    #[serde(default)]
    open_start_ms: Option<i64>,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
struct State {
    #[serde(default)]
    main: Chain,
    #[serde(default)]
    side: Chain,
}

pub(crate) struct ClaudeParser {
    state: State,
}

impl ClaudeParser {
    pub fn new(state: Option<&str>) -> Self {
        Self {
            state: state
                .and_then(|text| serde_json::from_str(text).ok())
                .unwrap_or_default(),
        }
    }

    pub fn state_json(&self) -> Option<String> {
        serde_json::to_string(&self.state).ok()
    }

    /// Usage lines, plus `user` lines for the request start.
    pub fn wants(&self, line: &[u8]) -> bool {
        super::contains(line, b"\"usage\"") || super::contains(line, b"\"type\":\"user\"")
    }

    pub fn feed(&mut self, line: &[u8], out: &mut Vec<UsageEvent>) {
        let Ok(parsed) = serde_json::from_slice::<Line>(line) else {
            return;
        };
        let is_input = parsed.kind.as_deref() == Some("user");
        // Untyped lines have always been read as replies.
        let is_reply = matches!(parsed.kind.as_deref(), None | Some("assistant"));
        let chain = if parsed.is_sidechain {
            &mut self.state.side
        } else {
            &mut self.state.main
        };
        if is_input {
            if let Some(ts) = parsed.timestamp.as_deref().and_then(parse_iso_ms) {
                chain.last_input_ms = Some(ts);
            }
            return;
        }
        if !is_reply {
            return;
        }
        let Some(mut event) = usage_event(parsed) else {
            return;
        };
        if chain.open_key.as_deref() != Some(event.key.as_str()) {
            chain.open_key = Some(event.key.clone());
            chain.open_start_ms = chain.last_input_ms;
        }
        event.duration_ms = chain
            .open_start_ms
            .and_then(|start| duration_between(start, event.ts_ms));
        out.push(event);
    }
}

fn usage_event(parsed: Line) -> Option<UsageEvent> {
    let message = parsed.message?;
    let usage = message.usage?;
    let model = clean(message.model.as_deref());
    if model.as_deref() == Some(SYNTHETIC_MODEL) {
        return None;
    }
    let tokens = Tokens {
        input: usage.input_tokens,
        output: usage.output_tokens,
        cache_read: usage.cache_read_input_tokens,
        cache_write: usage.cache_creation_input_tokens,
        // Claude Code logs no thinking-token split; thinking is inside output.
        reasoning: 0,
    };
    if tokens.is_zero() {
        return None;
    }
    let ts_ms = parse_iso_ms(parsed.timestamp.as_deref()?)?;
    let key = match (&message.id, &parsed.uuid) {
        (Some(id), _) => format!(
            "claude:{id}:{}",
            parsed.request_id.as_deref().unwrap_or_default()
        ),
        // No response id: the line uuid is still stable across re-reads and
        // resume copies, so at least re-scans stay idempotent.
        (None, Some(uuid)) => format!("claude:uuid:{uuid}"),
        (None, None) => return None,
    };
    Some(UsageEvent {
        key,
        ts_ms,
        engine: "claude",
        model: model_or_unknown(model),
        project: parsed.cwd,
        session_id: parsed.session_id,
        tokens,
        duration_ms: None,
    })
}
