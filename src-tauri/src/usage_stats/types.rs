//! Public IPC shapes (camelCase on the wire) and the internal event model.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryRequest {
    /// Local `YYYY-MM-DD`, inclusive.
    pub from: String,
    /// Local `YYYY-MM-DD`, inclusive.
    pub to: String,
    /// `"day"` (default) or `"hour"`.
    #[serde(default)]
    pub bucket: Option<String>,
    /// Minutes east of UTC (480 for UTC+8).
    #[serde(default)]
    pub tz_offset_minutes: i32,
    /// Fill the `timed*` fields of each row (the 账号 page's speed figure).
    /// Off by default, so plugin answers keep their published shape.
    #[serde(default)]
    pub include_timing: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageStatRow {
    /// Local `2026-10-27` (day) or `2026-10-27T14` (hour).
    pub bucket: String,
    pub engine: String,
    pub model: String,
    /// Session working directory.
    pub project: Option<String>,
    /// Distinct sessions in the group.
    pub sessions: i64,
    /// Model responses (events) in the group.
    pub requests: i64,
    /// Uncached input tokens.
    pub input: i64,
    /// Output tokens, reasoning included.
    pub output: i64,
    pub cache_read: i64,
    pub cache_write: i64,
    /// Reasoning tokens (already part of `output`; informational).
    pub reasoning: i64,
    /// Estimated USD; `None` when the model has no known price.
    pub cost: Option<f64>,
    /// Requests in the group whose speed is known (see `timing`), their
    /// output tokens and summed duration. Present only when the query set
    /// `include_timing`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timed_requests: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timed_output: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timed_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryResponse {
    pub rows: Vec<UsageStatRow>,
    /// First local day with any recorded usage (whole history).
    pub first_day: Option<String>,
    /// Epoch ms of the last completed scan.
    pub scanned_at: Option<i64>,
    pub scanning: bool,
    /// Models in `rows` without a known price.
    pub unknown_models: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceStatus {
    pub engine: String,
    pub label: String,
    pub roots: Vec<String>,
    /// Environment variable this source honors for its home, if any.
    pub env: Option<String>,
    /// Session files currently found under `roots`.
    pub files: i64,
    /// `ok` | `missing` | `denied` | `error`.
    pub status: String,
    pub error: Option<String>,
    pub last_scan_at: Option<i64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanSummary {
    /// Files whose content was (re)read in this scan.
    pub files_scanned: i64,
    /// Events inserted or changed.
    pub events_added: i64,
    pub duration_ms: i64,
    pub scanned_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PriceInfo {
    /// `bundled` | `online`.
    pub source: String,
    pub snapshot_date: String,
    /// Epoch ms the online copy was saved; `None` for the bundled snapshot.
    pub updated_at: Option<i64>,
    pub models: i64,
}

/// One page of individual responses, newest first.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventsRequest {
    /// Local `YYYY-MM-DD`, inclusive.
    pub from: String,
    /// Local `YYYY-MM-DD`, inclusive.
    pub to: String,
    /// Minutes east of UTC (480 for UTC+8).
    #[serde(default)]
    pub tz_offset_minutes: i32,
    /// Only this engine id; absent = all.
    #[serde(default)]
    pub engine: Option<String>,
    /// Only this model id; absent = all.
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub offset: i64,
    /// 1–500.
    pub limit: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageEventRow {
    /// Epoch ms of the response (its first logged block).
    pub ts_ms: i64,
    pub engine: String,
    pub model: String,
    pub project: Option<String>,
    /// Same token kinds as `UsageStatRow`.
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_write: i64,
    pub reasoning: i64,
    /// Request start to finished reply, when the log allows telling;
    /// `None` for records scanned before durations were kept.
    pub duration_ms: Option<i64>,
    pub cost: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EventsPage {
    pub rows: Vec<UsageEventRow>,
    /// Matching responses over the whole filter (for page counts).
    pub total: i64,
    pub offset: i64,
    pub limit: i64,
    pub scanned_at: Option<i64>,
    pub scanning: bool,
}

/// Unit prices one model is costed with (USD per token).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelPriceRow {
    pub model: String,
    /// Price-table entry the model resolved to; `None` = no known price.
    pub matched: Option<String>,
    pub input: Option<f64>,
    pub output: Option<f64>,
    /// `None` with a known `input`: cache traffic is costed at the input rate.
    pub cache_read: Option<f64>,
    pub cache_write: Option<f64>,
    /// Higher rates of requests with long prompts, smallest limit first.
    pub long_context: Vec<LongContextPrice>,
}

/// Rates the whole request is billed at once its prompt (cached tokens
/// included) has more than `above` tokens.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LongContextPrice {
    pub above: i64,
    pub input: f64,
    pub output: f64,
    pub cache_read: Option<f64>,
    pub cache_write: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelPrices {
    pub info: PriceInfo,
    pub models: Vec<ModelPriceRow>,
}

/// Normalized token counts for one model response. `input` excludes cache
/// reads/writes; `reasoning` is a subset of `output`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct Tokens {
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_write: i64,
    pub reasoning: i64,
}

impl Tokens {
    /// Everything the model was given to read, which is what vendors compare
    /// with a long-prompt limit.
    pub fn prompt(&self) -> i64 {
        self.input + self.cache_read + self.cache_write
    }

    pub fn add(&mut self, other: &Tokens) {
        self.input += other.input;
        self.output += other.output;
        self.cache_read += other.cache_read;
        self.cache_write += other.cache_write;
        self.reasoning += other.reasoning;
    }

    pub fn is_zero(&self) -> bool {
        self.input == 0
            && self.output == 0
            && self.cache_read == 0
            && self.cache_write == 0
            && self.reasoning == 0
    }
}

/// One deduplicated model response. `key` is globally unique per response
/// so re-reading, copied or forked logs upsert instead of double counting.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct UsageEvent {
    pub key: String,
    pub ts_ms: i64,
    pub engine: &'static str,
    pub model: String,
    pub project: Option<String>,
    pub session_id: Option<String>,
    pub tokens: Tokens,
    /// Request duration when the parser can tell (see `timing`).
    pub duration_ms: Option<i64>,
}

/// Engines whose logs this layer reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum Engine {
    Claude,
    Codex,
    Pi,
    Omp,
}

impl Engine {
    pub const ALL: [Engine; 4] = [Engine::Claude, Engine::Codex, Engine::Pi, Engine::Omp];

    pub fn id(self) -> &'static str {
        match self {
            Engine::Claude => "claude",
            Engine::Codex => "codex",
            Engine::Pi => "pi",
            Engine::Omp => "omp",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Engine::Claude => "Claude Code",
            Engine::Codex => "Codex",
            Engine::Pi => "Pi",
            Engine::Omp => "oh-my-pi",
        }
    }

    pub fn env(self) -> Option<&'static str> {
        match self {
            Engine::Claude => Some("CLAUDE_CONFIG_DIR"),
            Engine::Codex => Some("CODEX_HOME"),
            Engine::Pi | Engine::Omp => None,
        }
    }

    /// Whether a file name under this engine's roots is a session log.
    pub fn accepts_file(self, name: &str) -> bool {
        match self {
            Engine::Codex => crate::engine::codex_usage::rollout_stem(name).is_some(),
            Engine::Claude | Engine::Pi | Engine::Omp => name.ends_with(".jsonl"),
        }
    }
}
