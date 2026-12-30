//! Model prices (USD per token) from LiteLLM's public table: a bundled
//! snapshot (scripts/build-model-prices.mjs) plus an optional newer copy
//! downloaded into `<app home>/model-prices.json`, by 「更新价格」 or once a day
//! when the user opens the account page. Download only — nothing is ever
//! uploaded. Unknown models price as `None`, never as some other model's rate.

use super::time::{now_ms, parse_day, utc_today, DAY_MS};
use super::types::{PriceInfo, Tokens};
use serde::Deserialize;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, RwLock};

const BUNDLED: &str = include_str!("../../resources/pricing/model-prices.json");
const LITELLM_URL: &str =
    "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
/// Must match TEXT_MODES in scripts/build-model-prices.mjs.
const TEXT_MODES: [&str; 3] = ["chat", "completion", "responses"];
const MAX_BODY_BYTES: usize = 32 * 1024 * 1024;
const MIN_MODELS: usize = 100;
const RESOLVE_CACHE_CAP: usize = 4096;
/// First-party providers win when several LiteLLM keys share a bare id.
const PROVIDER_PREFERENCE: [&str; 15] = [
    "anthropic",
    "openai",
    "deepseek",
    "moonshot",
    "xai",
    "gemini",
    "mistral",
    "zai",
    "minimax",
    "dashscope",
    "xiaomi_mimo",
    "meta",
    "tencent",
    "openrouter",
    "vertex_ai",
];

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct Rates {
    pub input: f64,
    pub output: f64,
    pub cache_read: Option<f64>,
    pub cache_write: Option<f64>,
}

impl Rates {
    /// Cache tokens fall back to the input rate when the table has no
    /// cache price for this model.
    pub fn cost(&self, tokens: &Tokens) -> f64 {
        tokens.input as f64 * self.input
            + tokens.output as f64 * self.output
            + tokens.cache_read as f64 * self.cache_read.unwrap_or(self.input)
            + tokens.cache_write as f64 * self.cache_write.unwrap_or(self.input)
    }
}

/// One model's prices. Several vendors charge more for a request whose prompt
/// passes a size limit (GPT-6 above 272K tokens, Haiku 5.5 above 100K …), and
/// bill that whole request at the higher rates, not just the part past it.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ModelPrice {
    pub base: Rates,
    /// `(limit, rates)` for prompts of more than `limit` tokens, ascending.
    pub long: Vec<(i64, Rates)>,
}

impl ModelPrice {
    /// Rates of a request with `prompt` tokens, cached ones included.
    pub fn rates(&self, prompt: i64) -> &Rates {
        self.long
            .iter()
            .rev()
            .find(|(limit, _)| prompt > *limit)
            .map_or(&self.base, |(_, rates)| rates)
    }

    /// Cost of one request. Never for sums over several: a hundred short
    /// requests are not one long one (`query::run` prices those).
    pub fn request_cost(&self, tokens: &Tokens) -> f64 {
        self.rates(tokens.prompt()).cost(tokens)
    }
}

pub(crate) struct PriceTable {
    source: String,
    snapshot_date: String,
    updated_at: Option<i64>,
    prices: HashMap<String, Arc<ModelPrice>>,
    /// lowercase id → table id
    lower: HashMap<String, String>,
    /// lowercase id without provider path → provider-prefixed table ids
    bare: HashMap<String, Vec<String>>,
    /// Every prompt size that changes some model's price, ascending.
    limits: Vec<i64>,
    resolved: parking_lot::Mutex<HashMap<String, Option<Arc<ModelPrice>>>>,
}

/// `[input, output, cache read, cache write]`
type PriceRow = [Option<f64>; 4];
/// `[limit, input, output, cache read, cache write]`
type LongPriceRow = (i64, Option<f64>, Option<f64>, Option<f64>, Option<f64>);

#[derive(Deserialize)]
struct Snapshot {
    #[serde(rename = "snapshotDate")]
    snapshot_date: String,
    models: HashMap<String, PriceRow>,
    /// Missing in copies downloaded before CC GUI kept long-prompt rates.
    #[serde(rename = "longContext")]
    long_context: Option<HashMap<String, Vec<LongPriceRow>>>,
}

fn read_snapshot(text: &str) -> Result<Snapshot, String> {
    let snapshot: Snapshot = serde_json::from_str(text).map_err(|e| format!("price table: {e}"))?;
    parse_day(&snapshot.snapshot_date)?;
    Ok(snapshot)
}

#[cfg(test)]
pub(crate) fn parse_snapshot(
    text: &str,
    source: &str,
    updated_at: Option<i64>,
) -> Result<PriceTable, String> {
    Ok(read_snapshot(text)?.into_table(source, updated_at))
}

fn rates([input, output, cache_read, cache_write]: PriceRow) -> Option<Rates> {
    Some(Rates {
        input: input?,
        output: output?,
        cache_read,
        cache_write,
    })
}

impl Snapshot {
    /// This download on top of the bundled snapshot. The download decides;
    /// the snapshot only adds what LiteLLM's table leaves out: models it does
    /// not list (or stopped listing — their usage stays on record), and the
    /// cache rates of a model both price the same.
    fn over(mut self, bundled: Snapshot) -> Self {
        // Ids are matched regardless of case, so they are compared that way.
        let listed: HashSet<String> = self.models.keys().map(|id| id.to_lowercase()).collect();
        let mut long = self.long_context.take().unwrap_or_default();
        let mut bundled_long = bundled.long_context.unwrap_or_default();
        for (id, row) in bundled.models {
            if let Some(online) = self.models.get_mut(&id) {
                if online[..2] == row[..2] {
                    online[2] = online[2].or(row[2]);
                    online[3] = online[3].or(row[3]);
                }
            } else if !listed.contains(&id.to_lowercase()) {
                if let Some(tiers) = bundled_long.remove(&id) {
                    long.insert(id.clone(), tiers);
                }
                self.models.insert(id, row);
            }
        }
        self.long_context = Some(long);
        self
    }

    fn into_table(self, source: &str, updated_at: Option<i64>) -> PriceTable {
        let mut tiers = self.long_context.unwrap_or_default();
        let mut prices = HashMap::with_capacity(self.models.len());
        for (id, row) in self.models {
            let Some(base) = rates(row) else {
                continue;
            };
            let mut long: Vec<(i64, Rates)> = tiers
                .remove(&id)
                .unwrap_or_default()
                .into_iter()
                .filter_map(|(limit, input, output, read, write)| {
                    Some((limit, rates([input, output, read, write])?))
                })
                .collect();
            long.sort_by_key(|(limit, _)| *limit);
            prices.insert(id, Arc::new(ModelPrice { base, long }));
        }
        let limits: BTreeSet<i64> = prices
            .values()
            .flat_map(|price| price.long.iter().map(|(limit, _)| *limit))
            .collect();
        let mut ids: Vec<&String> = prices.keys().collect();
        ids.sort();
        let mut lower = HashMap::new();
        let mut bare: HashMap<String, Vec<String>> = HashMap::new();
        for id in ids {
            let lowered = id.to_lowercase();
            if let Some((_, tail)) = lowered.rsplit_once('/') {
                bare.entry(tail.to_string()).or_default().push(id.clone());
            }
            lower.entry(lowered).or_insert_with(|| id.clone());
        }
        PriceTable {
            source: source.to_string(),
            snapshot_date: self.snapshot_date,
            updated_at,
            prices,
            lower,
            bare,
            limits: limits.into_iter().collect(),
            resolved: parking_lot::Mutex::new(HashMap::new()),
        }
    }
}

impl PriceTable {
    pub fn info(&self) -> PriceInfo {
        PriceInfo {
            source: self.source.clone(),
            snapshot_date: self.snapshot_date.clone(),
            updated_at: self.updated_at,
            models: self.prices.len() as i64,
        }
    }

    /// When these prices were current: the download, or the day the bundled
    /// snapshot was built.
    pub fn fetched_at(&self) -> i64 {
        self.updated_at
            .unwrap_or_else(|| parse_day(&self.snapshot_date).unwrap_or(0) * DAY_MS)
    }

    pub fn limits(&self) -> &[i64] {
        &self.limits
    }

    pub fn price(&self, model: &str) -> Option<Arc<ModelPrice>> {
        if let Some(hit) = self.resolved.lock().get(model) {
            return hit.clone();
        }
        let price = self.lookup(model).map(|(_, price)| price);
        let mut cache = self.resolved.lock();
        if cache.len() >= RESOLVE_CACHE_CAP {
            cache.clear();
        }
        cache.insert(model.to_string(), price.clone());
        price
    }

    /// Table entry `model` resolves to, with its prices (uncached: for the
    /// price list, not per-row costing).
    pub fn lookup(&self, model: &str) -> Option<(String, Arc<ModelPrice>)> {
        let id = self.resolve(model)?;
        let price = self.prices.get(&id).cloned()?;
        Some((id, price))
    }

    /// Table id for `model`: exact → lowercase → without provider prefix →
    /// without date suffix → Claude dotted version → provider-prefixed
    /// table ids → longest prefix ending at a separator.
    pub fn resolve(&self, model: &str) -> Option<String> {
        let raw = model.trim();
        if raw.is_empty() || raw == "unknown" {
            return None;
        }
        if self.prices.contains_key(raw) {
            return Some(raw.to_string());
        }
        let candidates = candidates(raw);
        if let Some(id) = candidates.iter().find_map(|c| self.lower.get(c)) {
            return Some(id.clone());
        }
        if let Some(id) = candidates
            .iter()
            .find_map(|c| self.bare.get(c).and_then(|ids| preferred(ids)))
        {
            return Some(id);
        }
        candidates.iter().find_map(|c| self.longest_prefix(c))
    }

    /// Mirrors TokenTracker (MIT) suffix stripping, restricted to suffixes
    /// that select a mode of the *same* model (reasoning effort, thinking,
    /// `latest`, `:free`). Any other suffix (`-turbo`, `-plus`, `-spark`,
    /// `-pro`, `-mini`, a version number…) names a different model with its
    /// own price, so the model stays unpriced rather than borrowing one.
    fn longest_prefix(&self, candidate: &str) -> Option<String> {
        let mut cut = candidate.len();
        while let Some(pos) = candidate[..cut].rfind(['-', ':', '@', '_', '/']) {
            let segment = &candidate[pos + 1..cut];
            if pos < 3 || !MODE_SUFFIXES.contains(&segment) {
                return None;
            }
            let prefix = &candidate[..pos];
            if let Some(id) = self.lower.get(prefix) {
                return Some(id.clone());
            }
            if let Some(id) = self.bare.get(prefix).and_then(|ids| preferred(ids)) {
                return Some(id);
            }
            cut = pos;
        }
        None
    }
}

/// Suffixes that pick a mode of one model rather than a different model.
const MODE_SUFFIXES: &[&str] = &[
    "minimal", "low", "medium", "high", "xhigh", "max", "thinking", "nothinking", "latest", "free",
];

fn preferred(ids: &[String]) -> Option<String> {
    let rank = |id: &str| {
        let provider = id.split('/').next().unwrap_or_default();
        PROVIDER_PREFERENCE
            .iter()
            .position(|p| *p == provider)
            .unwrap_or(PROVIDER_PREFERENCE.len())
    };
    ids.iter()
        .min_by(|a, b| rank(a).cmp(&rank(b)).then(a.cmp(b)))
        .cloned()
}

static DATE_SUFFIX: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"(?:[-@_]\d{8}|[-@]\d{4}-\d{2}-\d{2})$").expect("static regex")
});
static CLAUDE_DOTTED: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"^claude-(opus|sonnet|haiku|fable)-(\d+)\.(\d+)").expect("static regex")
});

/// Normalized lookup ids, most specific first, without duplicates.
fn candidates(raw: &str) -> Vec<String> {
    let lower = raw.to_lowercase();
    // `anthropic/claude-x`, `openrouter/anthropic/claude-x` → `claude-x`;
    // a `[1m]`-style context marker is not part of the id.
    let tail = lower.rsplit('/').next().unwrap_or(&lower);
    let bare = tail.split('[').next().unwrap_or(tail).trim().to_string();
    let undated = DATE_SUFFIX.replace(&bare, "").into_owned();
    let claude = CLAUDE_DOTTED
        .replace(&undated, "claude-$1-$2-$3")
        .into_owned();
    let mut out: Vec<String> = Vec::with_capacity(4);
    for candidate in [lower, bare, undated, claude] {
        if !candidate.is_empty() && !out.contains(&candidate) {
            out.push(candidate);
        }
    }
    out
}

fn cost(entry: &serde_json::Value, field: &str) -> Option<f64> {
    entry
        .get(field)
        .and_then(|v| v.as_f64())
        .filter(|v| v.is_finite() && *v >= 0.0)
}

/// Rates of a LiteLLM entry or price tier.
fn rates_of(source: &serde_json::Value) -> PriceRow {
    [
        cost(source, "input_cost_per_token"),
        cost(source, "output_cost_per_token"),
        // Alibaba prices reads of a cache the client asked for separately;
        // the models without automatic caching carry only that one.
        cost(source, "cache_read_input_token_cost")
            .or_else(|| cost(source, "explicit_cache_read_input_token_cost")),
        cost(source, "cache_creation_input_token_cost"),
    ]
}

/// `(limit, rates)` by prompt size, smallest first. LiteLLM writes the sizes
/// in two ways: a `tiered_pricing` list, or `…_above_272k_tokens` fields next
/// to the plain ones (a field left out keeps its plain rate).
fn tiers_of(entry: &serde_json::Value) -> Vec<(i64, PriceRow)> {
    let mut listed: Vec<(i64, PriceRow)> = entry
        .get("tiered_pricing")
        .and_then(|tiers| tiers.as_array())
        .into_iter()
        .flatten()
        .filter_map(|tier| {
            let start = tier.get("range")?.get(0)?.as_f64()?;
            (start.fract() == 0.0).then(|| (start as i64, rates_of(tier)))
        })
        .collect();
    listed.sort_by_key(|(start, _)| *start);
    if listed.first().is_some_and(|(start, _)| *start == 0) {
        return listed;
    }
    let plain = rates_of(entry);
    let mut tiers = vec![(0, plain)];
    for field in entry.as_object().into_iter().flat_map(|e| e.keys()) {
        let limit = field
            .strip_prefix("input_cost_per_token_above_")
            .and_then(|rest| rest.strip_suffix("k_tokens"))
            .and_then(|size| Some((size, size.parse::<i64>().ok()?.checked_mul(1000)?)));
        let Some((size, limit)) = limit else {
            continue;
        };
        let at = |name: &str, fallback: Option<f64>| {
            cost(entry, &format!("{name}_above_{size}k_tokens")).or(fallback)
        };
        tiers.push((
            limit,
            [
                at("input_cost_per_token", plain[0]),
                at("output_cost_per_token", plain[1]),
                at("cache_read_input_token_cost", plain[2]),
                at("cache_creation_input_token_cost", plain[3]),
            ],
        ));
    }
    tiers.sort_by_key(|(limit, _)| *limit);
    tiers
}

/// What the compact snapshot keeps of LiteLLM's table.
#[derive(Debug, Default)]
pub(crate) struct CompactPrices {
    pub models: BTreeMap<String, PriceRow>,
    pub long_context: BTreeMap<String, Vec<LongPriceRow>>,
}

/// LiteLLM → compact snapshot. Must give the same result as `compactLitellm`
/// in the build script; tests/fixtures/litellm-sample.json pins both.
pub(crate) fn compact_litellm(raw: &serde_json::Value) -> CompactPrices {
    let mut out = CompactPrices::default();
    let Some(entries) = raw.as_object() else {
        return out;
    };
    for (id, entry) in entries {
        let mode = entry
            .get("mode")
            .and_then(|m| m.as_str())
            .unwrap_or_default();
        if id == "sample_spec" || !TEXT_MODES.contains(&mode) || id.split('/').count() > 3 {
            continue;
        }
        // Input and output prices are both required, at every size.
        let mut tiers = tiers_of(entry)
            .into_iter()
            .filter(|(_, row)| row[0].is_some() && row[1].is_some());
        let Some((0, base)) = tiers.next() else {
            continue;
        };
        if base[0] == Some(0.0) && base[1] == Some(0.0) {
            continue;
        }
        out.models.insert(id.clone(), base);
        let long: Vec<LongPriceRow> = tiers
            .map(|(limit, [input, output, read, write])| (limit, input, output, read, write))
            .collect();
        if !long.is_empty() {
            out.long_context.insert(id.clone(), long);
        }
    }
    out
}

fn bundled() -> Snapshot {
    read_snapshot(BUNDLED).unwrap_or_else(|error| {
        eprintln!("[usage-stats] bundled price table unreadable: {error}");
        Snapshot {
            snapshot_date: "1970-01-01".to_string(),
            models: HashMap::new(),
            long_context: None,
        }
    })
}

fn cache_path() -> PathBuf {
    crate::paths::app_home().join("model-prices.json")
}

/// The downloaded copy and when it was saved. A copy without long-prompt
/// rates comes from an older version and is left for the next download to
/// replace.
fn load_online(path: &Path) -> Option<(Snapshot, Option<i64>)> {
    let text = std::fs::read_to_string(path).ok()?;
    let updated_at = std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64);
    match read_snapshot(&text) {
        Ok(online) if !online.models.is_empty() && online.long_context.is_some() => {
            Some((online, updated_at))
        }
        Ok(_) => None,
        Err(error) => {
            eprintln!("[usage-stats] cached price table ignored: {error}");
            None
        }
    }
}

/// Online copy when it is at least as new as the bundled snapshot.
pub(crate) fn load_preferred(cache: &Path) -> PriceTable {
    let bundled = bundled();
    match load_online(cache) {
        Some((online, updated_at)) if online.snapshot_date >= bundled.snapshot_date => {
            online.over(bundled).into_table("online", updated_at)
        }
        _ => bundled.into_table("bundled", None),
    }
}

static TABLE: LazyLock<RwLock<Arc<PriceTable>>> =
    LazyLock::new(|| RwLock::new(Arc::new(load_preferred(&cache_path()))));

pub(crate) fn current() -> Arc<PriceTable> {
    match TABLE.read() {
        Ok(guard) => Arc::clone(&guard),
        Err(poisoned) => Arc::clone(&poisoned.into_inner()),
    }
}

fn replace_current(table: PriceTable) {
    let mut guard = TABLE
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    *guard = Arc::new(table);
}

static UPDATING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Download LiteLLM's table, keep the compact form as the online copy and
/// switch to it. On failure the current table stays in use. One download at a
/// time: a call that waited for another one's takes its result.
pub(crate) async fn update() -> Result<PriceInfo, String> {
    let asked_at = now_ms();
    let _downloading = UPDATING.lock().await;
    let info = current().info();
    if info.updated_at.is_some_and(|at| at >= asked_at) {
        return Ok(info);
    }
    let body = download().await?;
    let path = cache_path();
    tokio::task::spawn_blocking(move || {
        let raw: serde_json::Value =
            serde_json::from_slice(&body).map_err(|e| format!("parse price table: {e}"))?;
        let text = build_cache_text(&raw, &utc_today())?;
        write_atomically(&path, text.as_bytes())?;
        let (online, updated_at) =
            load_online(&path).ok_or_else(|| "saved price table unreadable".to_string())?;
        let table = online.over(bundled()).into_table("online", updated_at);
        let info = table.info();
        replace_current(table);
        Ok(info)
    })
    .await
    .map_err(|e| format!("price update task: {e}"))?
}

pub(crate) fn build_cache_text(
    raw: &serde_json::Value,
    snapshot_date: &str,
) -> Result<String, String> {
    let prices = compact_litellm(raw);
    if prices.models.len() < MIN_MODELS {
        return Err(format!(
            "only {} priced models in the download; keeping the current table",
            prices.models.len()
        ));
    }
    let snapshot = serde_json::json!({
        "source": "litellm",
        "snapshotDate": snapshot_date,
        "models": prices.models,
        "longContext": prices.long_context,
    });
    serde_json::to_string(&snapshot).map_err(|e| format!("encode price table: {e}"))
}

fn write_atomically(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("create {}: {e}", parent.display()))?;
    }
    let tmp = path.with_extension(format!("json.{}.tmp", now_ms()));
    std::fs::write(&tmp, bytes).map_err(|e| format!("write price table: {e}"))?;
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("save price table: {e}")
    })
}

/// Plain GET; the process-wide proxy env (proxy.rs) applies as for every
/// other reqwest client in the app.
async fn download() -> Result<Vec<u8>, String> {
    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(10))
        .timeout(std::time::Duration::from_secs(90))
        .build()
        .map_err(|e| format!("build http client: {e}"))?;
    let mut response = client
        .get(LITELLM_URL)
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("download price table: {e}"))?;
    if response
        .content_length()
        .is_some_and(|len| len > MAX_BODY_BYTES as u64)
    {
        return Err("price table exceeds the 32MB limit".to_string());
    }
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| format!("download price table: {e}"))?
    {
        if body.len() + chunk.len() > MAX_BODY_BYTES {
            return Err("price table exceeds the 32MB limit".to_string());
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}
