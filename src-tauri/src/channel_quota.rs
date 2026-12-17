//! Channel quota: the balance or Coding Plan allowance of a third-party
//! channel, looked up with the channel's own API key at the service that
//! issued it.
//!
//! The service is recognized from the channel's base URL host against a fixed
//! list — DeepSeek, OpenRouter and SiliconFlow balances; Kimi Coding, Zhipu
//! GLM Coding Plan and MiniMax Coding Plan allowances (mainland and
//! international sites). The key only ever goes to that service's own HTTPS
//! API host: every request URL is a constant per service, never built from the
//! channel's address, and redirects are not followed (the transport is
//! `usage_limits::transport`). Commands take an engine and a channel id; the
//! key is read here from our own `config.json` and is never returned, logged
//! or written into an error, and upstream error text is scrubbed of it before
//! it reaches the page.
//!
//! Results are cached per channel for 5 minutes, in memory only; an explicit
//! refresh still reuses anything younger than 20 s. Failures back off
//! 1 → 2 → 5 → 10 minutes (a Retry-After is honored up to an hour) and no
//! request is made while backing off.
//!
//! Channels whose key is the signed-in ccpl account's token are reported as
//! `ccpl` by [`channel_quota_services`]: their daily quota comes from the
//! existing `ccpl_me` lookup, not from here.

#[cfg(test)]
mod tests;

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, LazyLock};

use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::config::ProviderSection;
use crate::usage_limits::transport::{HttpOutcome, HttpRequest, LimitsHttp, ReqwestHttp};
use crate::usage_limits::{
    clamp_f64, title_case, LimitWindow, KIND_OTHER, KIND_SESSION, KIND_WEEKLY,
    SESSION_WINDOW_SECONDS, WEEKLY_WINDOW_SECONDS,
};

/// Serve the previous answer for this long unless the caller refreshes.
pub(crate) const CACHE_TTL_MS: i64 = 5 * 60_000;
/// Floor for explicit refreshes: repeated clicks inside this window reuse the
/// last answer instead of asking the service again.
pub(crate) const REFRESH_MIN_INTERVAL_MS: i64 = 20_000;
/// Wait after consecutive failures (same schedule as the subscription
/// limits lookup), then 10 minutes for every further one.
pub(crate) const BACKOFF_STEPS_MS: [i64; 4] = [60_000, 120_000, 300_000, 600_000];
/// Upper bound for a server-sent Retry-After.
pub(crate) const MAX_RETRY_AFTER_MS: i64 = 60 * 60_000;
/// Channels are few; the bound only guards against a config that churns ids.
const MAX_ENTRIES: usize = 128;
const MAX_DETAIL_CHARS: usize = 120;
/// Service id for channels carrying the signed-in ccpl account's token.
pub(crate) const CCPL_SERVICE: &str = "ccpl";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Service {
    DeepSeek,
    OpenRouter,
    SiliconFlowCn,
    SiliconFlowIntl,
    KimiCn,
    KimiIntl,
    ZhipuCn,
    ZhipuIntl,
    MiniMaxCn,
    MiniMaxIntl,
}

impl Service {
    /// Id the page maps to a display name; regional sites share one id.
    fn id(self) -> &'static str {
        match self {
            Service::DeepSeek => "deepseek",
            Service::OpenRouter => "openrouter",
            Service::SiliconFlowCn | Service::SiliconFlowIntl => "siliconflow",
            Service::KimiCn | Service::KimiIntl => "kimi",
            Service::ZhipuCn | Service::ZhipuIntl => "zhipu",
            Service::MiniMaxCn | Service::MiniMaxIntl => "minimax",
        }
    }

    /// The only address the key is ever sent to.
    fn url(self) -> &'static str {
        match self {
            Service::DeepSeek => "https://api.deepseek.com/user/balance",
            Service::OpenRouter => "https://openrouter.ai/api/v1/credits",
            Service::SiliconFlowCn => "https://api.siliconflow.cn/v1/user/info",
            Service::SiliconFlowIntl => "https://api.siliconflow.com/v1/user/info",
            Service::KimiCn => "https://api.kimi.com/coding/v1/usages",
            Service::KimiIntl => "https://api.kimi.ai/coding/v1/usages",
            Service::ZhipuCn => "https://open.bigmodel.cn/api/monitor/usage/quota/limit",
            Service::ZhipuIntl => "https://api.z.ai/api/monitor/usage/quota/limit",
            Service::MiniMaxCn => {
                "https://api.minimaxi.com/v1/api/openplatform/coding_plan/remains"
            }
            Service::MiniMaxIntl => {
                "https://api.minimax.io/v1/api/openplatform/coding_plan/remains"
            }
        }
    }

    fn host(self) -> &'static str {
        let rest = self.url().trim_start_matches("https://");
        rest.split('/').next().unwrap_or(rest)
    }

    /// Zhipu's quota endpoint takes the bare key; the others a bearer token.
    fn request(self, key: &str) -> HttpRequest {
        let zhipu = matches!(self, Service::ZhipuCn | Service::ZhipuIntl);
        let authorization = if zhipu {
            key.to_string()
        } else {
            format!("Bearer {key}")
        };
        let mut headers = vec![
            ("Authorization", authorization),
            ("Accept", "application/json".to_string()),
        ];
        if zhipu {
            // Business errors (e.g. "no coding plan") come back in this language.
            headers.push(("Accept-Language", "en-US,en".to_string()));
        }
        HttpRequest {
            url: self.url(),
            headers,
        }
    }
}

/// The service a channel base URL belongs to. HTTPS only (a scheme-less
/// address counts as HTTPS), matched on the parsed host: the domain itself or
/// a subdomain at a label boundary, never a substring — neither
/// `api.deepseek.com.example.org` nor `https://proxy/https://api.deepseek.com`
/// is DeepSeek.
fn detect(base_url: &str) -> Option<Service> {
    let raw = base_url.trim();
    if raw.is_empty() {
        return None;
    }
    let url = if raw.contains("://") {
        reqwest::Url::parse(raw).ok()?
    } else {
        reqwest::Url::parse(&format!("https://{raw}")).ok()?
    };
    if url.scheme() != "https" {
        return None;
    }
    let host = url.host_str()?.trim_end_matches('.').to_ascii_lowercase();
    let path = url.path().to_ascii_lowercase();
    let on = |domains: &[&str]| {
        domains.iter().any(|domain| {
            host == *domain
                || host
                    .strip_suffix(*domain)
                    .is_some_and(|prefix| prefix.ends_with('.'))
        })
    };
    // Kimi's Coding endpoints live under /coding; the rest of api.kimi.* has
    // no plan allowance to show.
    let coding = path == "/coding" || path.starts_with("/coding/");
    let service = if on(&["api.deepseek.com"]) {
        Service::DeepSeek
    } else if on(&["openrouter.ai"]) {
        Service::OpenRouter
    } else if on(&["api.siliconflow.cn"]) {
        Service::SiliconFlowCn
    } else if on(&["api.siliconflow.com"]) {
        Service::SiliconFlowIntl
    } else if on(&["api.kimi.com"]) && coding {
        Service::KimiCn
    } else if on(&["api.kimi.ai"]) && coding {
        Service::KimiIntl
    } else if on(&["bigmodel.cn"]) {
        Service::ZhipuCn
    } else if on(&["api.z.ai"]) {
        Service::ZhipuIntl
    } else if on(&["api.minimaxi.com", "api.minimax.cn"]) {
        Service::MiniMaxCn
    } else if on(&["api.minimax.io"]) {
        Service::MiniMaxIntl
    } else {
        return None;
    };
    Some(service)
}

/// A channel the lookup can serve: its service and the key the CLI sends.
pub(crate) struct Target {
    service: Service,
    key: String,
}

impl Target {
    /// Cache identity: a new key (or a channel re-pointed at another service)
    /// must not be answered with the old key's numbers.
    fn fingerprint(&self) -> [u8; 32] {
        let mut hasher = Sha256::new();
        hasher.update(self.service.url().as_bytes());
        hasher.update([0u8]);
        hasher.update(self.key.as_bytes());
        hasher.finalize().into()
    }
}

enum Channel {
    Service(Target),
    Ccpl,
    Unsupported,
}

fn non_empty(value: Option<&String>) -> Option<String> {
    value
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// Base URL and key as the channel's send uses them, so a key only ever goes
/// to the address the CLI itself would send it to. Claude: the env the spawn
/// injects (raw env wins over the flat fields; the key may be either
/// credential variable). Codex: see [`codex_endpoint`]. Other engines: the
/// convention fields.
fn channel_endpoint(engine: &str, provider: &Value) -> (Option<String>, Option<String>) {
    match engine {
        "claude" => {
            let env = crate::provider_files::channel_env("claude", provider).unwrap_or_default();
            let key = non_empty(env.get("ANTHROPIC_AUTH_TOKEN"))
                .or_else(|| non_empty(env.get("ANTHROPIC_API_KEY")));
            (non_empty(env.get("ANTHROPIC_BASE_URL")), key)
        }
        "codex" => codex_endpoint(provider),
        _ => {
            let probe = crate::provider_files::safe_provider_probe_config(engine, provider);
            (probe.base_url, non_empty(probe.api_key.as_ref()))
        }
    }
}

/// A provider a Codex channel's config document selects (its profile's
/// provider first).
struct CodexProvider {
    base_url: Option<String>,
    /// The env variable the CLI reads this provider's key from, if named.
    env_key: Option<String>,
}

fn codex_selected_provider(provider: &Value) -> Option<CodexProvider> {
    let text = provider.pointer("/settingsConfig/config")?.as_str()?;
    let config: toml::Table = toml::from_str(text).ok()?;
    let from_profile = config
        .get("profile")
        .and_then(toml::Value::as_str)
        .and_then(|name| config.get("profiles")?.get(name)?.get("model_provider")?.as_str());
    let name = from_profile.or_else(|| config.get("model_provider")?.as_str())?;
    let table = config.get("model_providers")?.get(name)?;
    let text_of = |field: &str| {
        table
            .get(field)
            .and_then(toml::Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
    };
    Some(CodexProvider {
        base_url: text_of("base_url"),
        env_key: text_of("env_key"),
    })
}

/// Codex: the provider the channel's config document selects decides the
/// address, and its `env_key` (when it names one) which variable carries the
/// key; otherwise the flat address with the channel's OpenAI key (the order
/// the network check follows).
fn codex_endpoint(provider: &Value) -> (Option<String>, Option<String>) {
    let probe = crate::provider_files::safe_provider_probe_config("codex", provider);
    let openai_key = non_empty(probe.api_key.as_ref());
    let Some(selected) = codex_selected_provider(provider) else {
        return (probe.base_url, openai_key);
    };
    let key = match selected.env_key.as_deref() {
        Some(var) if var != "OPENAI_API_KEY" => {
            let env = crate::provider_files::channel_env("codex", provider).unwrap_or_default();
            non_empty(env.get(var))
        }
        _ => openai_key,
    };
    (selected.base_url, key)
}

fn classify(engine: &str, provider: &Value, is_ccpl_token: &dyn Fn(&str) -> bool) -> Channel {
    let (base_url, key) = channel_endpoint(engine, provider);
    let Some(key) = key else {
        return Channel::Unsupported;
    };
    if let Some(service) = base_url.as_deref().and_then(detect) {
        return Channel::Service(Target { service, key });
    }
    if is_ccpl_token(&key) {
        return Channel::Ccpl;
    }
    Channel::Unsupported
}

/// Channel id → service id for every channel of the section that has a quota
/// to show. Local only: reads nothing but the section and asks no one.
fn services_in(
    engine: &str,
    section: &ProviderSection,
    is_ccpl_token: &dyn Fn(&str) -> bool,
) -> BTreeMap<String, String> {
    section
        .providers
        .iter()
        .filter_map(|(id, provider)| {
            let service = match classify(engine, provider, is_ccpl_token) {
                Channel::Service(target) => target.service.id(),
                Channel::Ccpl => CCPL_SERVICE,
                Channel::Unsupported => return None,
            };
            Some((id.clone(), service.to_string()))
        })
        .collect()
}

fn target_in(engine: &str, section: &ProviderSection, provider_id: &str) -> Option<Target> {
    let (_, provider) = crate::config::find_provider(section, provider_id.trim()).ok()??;
    match classify(engine, provider, &|_| false) {
        Channel::Service(target) => Some(target),
        Channel::Ccpl | Channel::Unsupported => None,
    }
}

// ── Result ──────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Balance {
    /// Currency code as the service reports it ("CNY", "USD").
    pub currency: String,
    pub amount: f64,
    /// Credits bought in total, when the service reports them (OpenRouter).
    pub total: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelQuota {
    /// "ok" | "empty" (the service answered, nothing to show — e.g. no Coding
    /// Plan on this account) | "unsupported" (no service recognized, no key)
    /// | "error".
    pub status: &'static str,
    /// "deepseek" | "openrouter" | "siliconflow" | "kimi" | "zhipu" |
    /// "minimax"; None when unsupported.
    pub service: Option<&'static str>,
    /// Plan level the service reports (Zhipu), if any.
    pub plan: Option<String>,
    pub balances: Vec<Balance>,
    pub windows: Vec<LimitWindow>,
    /// When the data shown was fetched (epoch ms); older than the failure
    /// when an error carries the last good data.
    pub fetched_at: Option<i64>,
    /// While backing off: no request is made before this time (epoch ms).
    pub retry_at: Option<i64>,
    /// "network" | "rateLimited" | "auth" | "http" | "unexpected" | "api".
    pub error: Option<&'static str>,
    pub http_status: Option<u16>,
    /// The service's own explanation for an "api" error: key and anything
    /// token-shaped masked, one short line.
    pub detail: Option<String>,
    /// The host asked.
    pub host: Option<&'static str>,
}

impl ChannelQuota {
    fn unsupported() -> Self {
        Self {
            status: "unsupported",
            service: None,
            plan: None,
            balances: Vec::new(),
            windows: Vec::new(),
            fetched_at: None,
            retry_at: None,
            error: None,
            http_status: None,
            detail: None,
            host: None,
        }
    }

    fn answered(service: Service, status: &'static str, now: i64) -> Self {
        Self {
            status,
            service: Some(service.id()),
            fetched_at: Some(now),
            host: Some(service.host()),
            ..Self::unsupported()
        }
    }

    /// A failure, carrying the last good data so the page can keep showing it.
    fn failed(service: Service, good: Option<&ChannelQuota>, failure: Failure, retry_at: i64) -> Self {
        let good = good.filter(|g| g.status == "ok");
        Self {
            status: "error",
            service: Some(service.id()),
            plan: good.and_then(|g| g.plan.clone()),
            balances: good.map(|g| g.balances.clone()).unwrap_or_default(),
            windows: good.map(|g| g.windows.clone()).unwrap_or_default(),
            fetched_at: good.and_then(|g| g.fetched_at),
            retry_at: Some(retry_at),
            error: Some(failure.code),
            http_status: failure.http_status,
            detail: failure.detail,
            host: Some(service.host()),
        }
    }
}

// ── Parsing ─────────────────────────────────────────────────────────────────

enum Parsed {
    Data {
        plan: Option<String>,
        balances: Vec<Balance>,
        windows: Vec<LimitWindow>,
    },
    /// The service answered for this key, but there is nothing to show.
    Empty,
    /// A business error the service explained.
    Api(String),
    Unexpected,
}

fn parse(service: Service, root: &Value) -> Parsed {
    match service {
        Service::DeepSeek => parse_deepseek(root),
        Service::OpenRouter => parse_openrouter(root),
        Service::SiliconFlowCn => parse_siliconflow(root, "CNY"),
        Service::SiliconFlowIntl => parse_siliconflow(root, "USD"),
        Service::KimiCn | Service::KimiIntl => parse_kimi(root),
        Service::ZhipuCn | Service::ZhipuIntl => parse_zhipu(root),
        Service::MiniMaxCn | Service::MiniMaxIntl => parse_minimax(root),
    }
}

/// A finite number from a JSON number or numeric string.
fn number(value: Option<&Value>) -> Option<f64> {
    let raw = match value? {
        Value::Number(n) => n.as_f64()?,
        Value::String(text) => text.trim().parse::<f64>().ok()?,
        _ => return None,
    };
    // `-0.00` balances print as 0.
    raw.is_finite().then_some(if raw == 0.0 { 0.0 } else { raw })
}

/// Epoch ms from epoch seconds / ms (by magnitude) or an RFC 3339 string.
fn reset_ms(value: &Value) -> Option<i64> {
    let ms = match value {
        Value::Number(n) => {
            let raw = n.as_f64().filter(|v| v.is_finite() && *v > 0.0)?;
            (if raw < 1e12 { raw * 1000.0 } else { raw }) as i64
        }
        Value::String(text) => crate::history::parse_ts_ms_str(text)?,
        _ => return None,
    };
    (ms > 0).then_some(ms)
}

fn currency_of(value: Option<&Value>, fallback: &str) -> String {
    let code: String = value
        .and_then(Value::as_str)
        .unwrap_or("")
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .take(8)
        .collect::<String>()
        .to_ascii_uppercase();
    if code.is_empty() {
        fallback.to_string()
    } else {
        code
    }
}

fn window(
    id: &str,
    kind: &str,
    used_percent: f64,
    seconds: Option<i64>,
    resets_at: Option<i64>,
) -> LimitWindow {
    LimitWindow {
        id: id.to_string(),
        kind: kind.to_string(),
        label: None,
        used_percent: clamp_f64(used_percent),
        window_seconds: seconds,
        resets_at,
    }
}

fn balances(list: Vec<Balance>) -> Parsed {
    Parsed::Data {
        plan: None,
        balances: list,
        windows: Vec::new(),
    }
}

fn plan_windows(plan: Option<String>, windows: Vec<LimitWindow>) -> Parsed {
    if windows.is_empty() {
        return Parsed::Empty;
    }
    Parsed::Data {
        plan,
        balances: Vec::new(),
        windows,
    }
}

/// `GET /user/balance`: `{ balance_infos: [{ currency, total_balance }] }`.
fn parse_deepseek(root: &Value) -> Parsed {
    let Some(infos) = root.get("balance_infos").and_then(Value::as_array) else {
        return Parsed::Unexpected;
    };
    let mut list: Vec<Balance> = infos
        .iter()
        .filter_map(|info| {
            Some(Balance {
                currency: currency_of(info.get("currency"), "CNY"),
                amount: number(info.get("total_balance"))?,
                total: None,
            })
        })
        .collect();
    if list.is_empty() {
        return Parsed::Unexpected;
    }
    // An account lists a CNY and a USD wallet and spends from whichever holds
    // money: once one does, the empty ones are noise.
    if list.iter().any(|b| b.amount > 0.0) {
        list.retain(|b| b.amount > 0.0);
    }
    balances(list)
}

/// `GET /api/v1/credits`: `{ data: { total_credits, total_usage } }`.
fn parse_openrouter(root: &Value) -> Parsed {
    let data = root.get("data").filter(|d| d.is_object()).unwrap_or(root);
    let (Some(credits), Some(usage)) = (
        number(data.get("total_credits")),
        number(data.get("total_usage")),
    ) else {
        return Parsed::Unexpected;
    };
    let remaining = credits - usage;
    if !remaining.is_finite() {
        return Parsed::Unexpected;
    }
    balances(vec![Balance {
        currency: "USD".to_string(),
        amount: if remaining == 0.0 { 0.0 } else { remaining },
        total: Some(credits),
    }])
}

/// `GET /v1/user/info`: `{ code, message, data: { totalBalance } }`; the
/// mainland site bills in CNY, the international one in USD.
fn parse_siliconflow(root: &Value, currency: &str) -> Parsed {
    if let Some(amount) = root.get("data").and_then(|d| number(d.get("totalBalance"))) {
        return balances(vec![Balance {
            currency: currency.to_string(),
            amount,
            total: None,
        }]);
    }
    match root.get("message").and_then(Value::as_str).map(str::trim) {
        Some(message) if !message.is_empty() => Parsed::Api(message.to_string()),
        _ => Parsed::Unexpected,
    }
}

/// A count window (`limit` / `remaining`) as a used percentage.
fn counter_window(
    value: &Value,
    id: &str,
    kind: &str,
    seconds: Option<i64>,
) -> Option<LimitWindow> {
    let limit = number(value.get("limit")).filter(|limit| *limit > 0.0)?;
    let remaining = number(value.get("remaining"))?;
    Some(window(
        id,
        kind,
        (limit - remaining) / limit * 100.0,
        seconds,
        value.get("resetTime").and_then(reset_ms),
    ))
}

/// `GET /coding/v1/usages`. Older plans report counts (the 5-hour window in
/// `limits[].detail`, the weekly one in `usage`); newer ones only ratios in
/// `usages` (5 h, 7 d, monthly total, monthly coding), which fill in whatever
/// the counts did not give.
fn parse_kimi(root: &Value) -> Parsed {
    if !root.is_object() {
        return Parsed::Unexpected;
    }
    let mut windows: Vec<LimitWindow> = Vec::new();
    let detail = root
        .get("limits")
        .and_then(Value::as_array)
        .and_then(|limits| limits.iter().find_map(|item| item.get("detail")));
    if let Some(w) = detail.and_then(|d| {
        counter_window(d, "five_hour", KIND_SESSION, Some(SESSION_WINDOW_SECONDS))
    }) {
        windows.push(w);
    }
    if let Some(w) = root.get("usage").and_then(|u| {
        counter_window(u, "weekly", KIND_WEEKLY, Some(WEEKLY_WINDOW_SECONDS))
    }) {
        windows.push(w);
    }
    if let Some(usages) = root.get("usages") {
        let ratios = [
            ("limit_5h", "five_hour", KIND_SESSION, Some(SESSION_WINDOW_SECONDS)),
            ("limit_7d", "weekly", KIND_WEEKLY, Some(WEEKLY_WINDOW_SECONDS)),
            ("limit_month_total", "monthly", KIND_OTHER, None),
            ("limit_month_code", "monthly_code", KIND_OTHER, None),
        ];
        for (field, id, kind, seconds) in ratios {
            if windows.iter().any(|w| w.id == id) {
                continue;
            }
            let Some(entry) = usages.get(field) else {
                continue;
            };
            let Some(ratio) = number(entry.get("used_ratio")).filter(|r| *r >= 0.0) else {
                continue;
            };
            let resets_at = entry.get("reset_time").and_then(reset_ms);
            windows.push(window(id, kind, ratio * 100.0, seconds, resets_at));
        }
    }
    plan_windows(None, windows)
}

/// A pay-as-you-go account asking for its plan gets HTTP 200 with
/// `{"success":false,"msg":"当前用户不存在coding plan"}`. Only a message that
/// names the coding plan and says it is missing counts: other business errors
/// are real failures and stay visible.
fn zhipu_no_plan(message: &str) -> bool {
    let lower = message.to_lowercase();
    let compact: String = lower
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '_' && *c != '-')
        .collect();
    compact.contains("codingplan")
        && [
            "不存在",
            "没有",
            "未开通",
            "未订阅",
            "not exist",
            "not found",
            "no coding plan",
            "not subscribed",
            "does not have",
            "doesn't have",
        ]
        .iter()
        .any(|keyword| lower.contains(keyword))
}

/// Token windows from `data.limits[]`. The `unit` field names the window
/// (3 = 5 hours, 6 = weekly); ordering by reset time instead would swap them
/// near the end of a week, when the weekly window resets first. Entries
/// without a known unit fill the remaining slots: one without a reset time
/// first (an unused 5-hour window has none), then by reset time.
fn zhipu_windows(data: &Value) -> Vec<LimitWindow> {
    type Entry = (Option<i64>, f64);
    let mut five_hour: Option<Entry> = None;
    let mut weekly: Option<Entry> = None;
    let mut unknown: Vec<Entry> = Vec::new();
    for item in data.get("limits").and_then(Value::as_array).into_iter().flatten() {
        let kind = item.get("type").and_then(Value::as_str).unwrap_or("");
        if !kind.eq_ignore_ascii_case("TOKENS_LIMIT") && !kind.eq_ignore_ascii_case("CREDIT_LIMIT")
        {
            continue;
        }
        let entry = (
            item.get("nextResetTime").and_then(reset_ms),
            number(item.get("percentage")).unwrap_or(0.0),
        );
        match item.get("unit").and_then(Value::as_i64) {
            Some(3) if five_hour.is_none() => five_hour = Some(entry),
            Some(6) if weekly.is_none() => weekly = Some(entry),
            _ => unknown.push(entry),
        }
    }
    unknown.sort_by_key(|(reset, _)| (reset.is_some(), reset.unwrap_or(i64::MIN)));
    let mut rest = unknown.into_iter();
    let mut windows = Vec::new();
    if let Some((reset, used)) = five_hour.or_else(|| rest.next()) {
        windows.push(window("five_hour", KIND_SESSION, used, Some(SESSION_WINDOW_SECONDS), reset));
    }
    if let Some((reset, used)) = weekly.or_else(|| rest.next()) {
        windows.push(window("weekly", KIND_WEEKLY, used, Some(WEEKLY_WINDOW_SECONDS), reset));
    }
    windows
}

/// `GET /api/monitor/usage/quota/limit`:
/// `{ success, msg, data: { level, limits: [{ type, unit, percentage, nextResetTime }] } }`.
fn parse_zhipu(root: &Value) -> Parsed {
    if root.get("success").and_then(Value::as_bool) == Some(false) {
        let message = root.get("msg").and_then(Value::as_str).unwrap_or("").trim();
        if zhipu_no_plan(message) {
            return Parsed::Empty;
        }
        if message.is_empty() {
            return Parsed::Unexpected;
        }
        return Parsed::Api(message.to_string());
    }
    let Some(data) = root.get("data").filter(|d| d.is_object()) else {
        return Parsed::Unexpected;
    };
    let plan = data.get("level").and_then(Value::as_str).and_then(title_case);
    plan_windows(plan, zhipu_windows(data))
}

/// `GET /v1/api/openplatform/coding_plan/remains`: remaining percentages of
/// the `general` (coding) model entry — other entries (video, …) are other
/// products. `current_weekly_status`: 1 counting, 2 used up (still shown),
/// 3 no weekly cap on this plan (its percent is a constant 100, not shown).
fn parse_minimax(root: &Value) -> Parsed {
    if !root.is_object() {
        return Parsed::Unexpected;
    }
    if let Some(base) = root.get("base_resp") {
        let code = base.get("status_code").and_then(Value::as_i64).unwrap_or(0);
        if code != 0 {
            let message = base.get("status_msg").and_then(Value::as_str).unwrap_or("").trim();
            return Parsed::Api(if message.is_empty() {
                format!("code {code}")
            } else {
                format!("{message} (code {code})")
            });
        }
    }
    let general = root
        .get("model_remains")
        .and_then(Value::as_array)
        .and_then(|items| {
            items
                .iter()
                .find(|item| item.get("model_name").and_then(Value::as_str) == Some("general"))
        });
    let Some(general) = general else {
        return Parsed::Empty;
    };
    let mut windows = Vec::new();
    if let Some(left) = number(general.get("current_interval_remaining_percent")) {
        let resets_at = general.get("end_time").and_then(reset_ms);
        windows.push(window(
            "five_hour",
            KIND_SESSION,
            100.0 - left,
            Some(SESSION_WINDOW_SECONDS),
            resets_at,
        ));
    }
    let weekly_status = general.get("current_weekly_status").and_then(Value::as_i64);
    if matches!(weekly_status, Some(1) | Some(2)) {
        if let Some(left) = number(general.get("current_weekly_remaining_percent")) {
            let resets_at = general.get("weekly_end_time").and_then(reset_ms);
            windows.push(window(
                "weekly",
                KIND_WEEKLY,
                100.0 - left,
                Some(WEEKLY_WINDOW_SECONDS),
                resets_at,
            ));
        }
    }
    plan_windows(None, windows)
}

// ── Lookup: cache, backoff ──────────────────────────────────────────────────

struct Failure {
    code: &'static str,
    http_status: Option<u16>,
    detail: Option<String>,
    retry_after_secs: Option<u64>,
}

impl Failure {
    fn new(code: &'static str) -> Self {
        Self {
            code,
            http_status: None,
            detail: None,
            retry_after_secs: None,
        }
    }

    fn status(code: &'static str, status: u16) -> Self {
        Self {
            http_status: Some(status),
            ..Self::new(code)
        }
    }
}

enum Evaluated {
    /// "ok" or "empty": the service answered for this key.
    Answer(ChannelQuota),
    Failed(Failure),
}

fn evaluate(service: Service, outcome: HttpOutcome, key: &str, now: i64) -> Evaluated {
    let (status, body, retry_after_secs) = match outcome {
        HttpOutcome::Network => return Evaluated::Failed(Failure::new("network")),
        HttpOutcome::Response {
            status,
            body,
            retry_after_secs,
        } => (status, body, retry_after_secs),
    };
    if status == 429 || status == 503 {
        return Evaluated::Failed(Failure {
            retry_after_secs,
            ..Failure::status("rateLimited", status)
        });
    }
    if status == 401 || status == 403 {
        return Evaluated::Failed(Failure::status("auth", status));
    }
    if !(200..300).contains(&status) {
        return Evaluated::Failed(Failure::status("http", status));
    }
    let Ok(root) = serde_json::from_str::<Value>(&body) else {
        return Evaluated::Failed(Failure::new("unexpected"));
    };
    match parse(service, &root) {
        Parsed::Data {
            plan,
            balances,
            windows,
        } => Evaluated::Answer(ChannelQuota {
            plan,
            balances,
            windows,
            ..ChannelQuota::answered(service, "ok", now)
        }),
        Parsed::Empty => Evaluated::Answer(ChannelQuota::answered(service, "empty", now)),
        Parsed::Api(message) => Evaluated::Failed(Failure {
            detail: Some(scrub(&message, key)),
            ..Failure::new("api")
        }),
        Parsed::Unexpected => Evaluated::Failed(Failure::new("unexpected")),
    }
}

static TOKEN_LIKE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"[A-Za-z0-9_\-\.]{32,}").expect("static pattern"));

/// Upstream text fit for the page: the key — and anything else shaped like a
/// token — masked, folded onto one line, cut short.
fn scrub(text: &str, key: &str) -> String {
    let masked = if key.len() >= 4 {
        text.replace(key, "***")
    } else {
        text.to_string()
    };
    let masked = TOKEN_LIKE.replace_all(&masked, "***");
    let line = masked.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.chars().count() <= MAX_DETAIL_CHARS {
        return line;
    }
    let mut cut: String = line.chars().take(MAX_DETAIL_CHARS).collect();
    cut.push('…');
    cut
}

#[derive(Default)]
struct Entry {
    fingerprint: [u8; 32],
    /// The last answer and when it was made (the TTL cache).
    last: Option<(ChannelQuota, i64)>,
    /// The last successful answer, carried by failures.
    good: Option<ChannelQuota>,
    failures: u32,
    retry_at: Option<i64>,
}

impl Entry {
    /// Record a failure and return the new `retry_at`.
    fn note_failure(&mut self, now: i64, retry_after_secs: Option<u64>) -> i64 {
        self.failures = self.failures.saturating_add(1);
        let index = (self.failures.max(1) as usize - 1).min(BACKOFF_STEPS_MS.len() - 1);
        let server = retry_after_secs
            .map(|secs| i64::try_from(secs).unwrap_or(i64::MAX).saturating_mul(1000))
            .map(|ms| ms.min(MAX_RETRY_AFTER_MS))
            .unwrap_or(0);
        let retry_at = now.saturating_add(BACKOFF_STEPS_MS[index].max(server));
        self.retry_at = Some(retry_at);
        retry_at
    }
}

#[derive(Default)]
pub(crate) struct Cache {
    entries: parking_lot::Mutex<HashMap<String, Arc<tokio::sync::Mutex<Entry>>>>,
}

impl Cache {
    fn slot(&self, key: &str) -> Arc<tokio::sync::Mutex<Entry>> {
        let mut entries = self.entries.lock();
        if !entries.contains_key(key) && entries.len() >= MAX_ENTRIES {
            // Past the bound, drop every slot nobody is waiting on.
            entries.retain(|_, slot| Arc::strong_count(slot) > 1);
        }
        entries.entry(key.to_string()).or_default().clone()
    }
}

/// Injected dependencies; production wires reqwest and the wall clock.
pub(crate) struct Env<'a> {
    pub http: &'a dyn LimitsHttp,
    pub now: &'a (dyn Fn() -> i64 + Send + Sync),
}

fn cache_key(engine: &str, provider_id: &str) -> String {
    format!("{engine}\n{}", provider_id.trim())
}

/// One channel: backoff gate → cache → network. The slot lock is held across
/// the request, so concurrent callers queue and reuse its answer. A failure
/// is answered again (with its `retry_at`) until the backoff runs out — an
/// explicit refresh included; after that any call retries.
async fn lookup(
    env: &Env<'_>,
    cache: &Cache,
    slot_key: &str,
    target: &Target,
    refresh: bool,
) -> ChannelQuota {
    let slot = cache.slot(slot_key);
    let mut entry = slot.lock().await;
    let fingerprint = target.fingerprint();
    if entry.fingerprint != fingerprint {
        *entry = Entry {
            fingerprint,
            ..Entry::default()
        };
    }
    let now = (env.now)();
    if entry.retry_at.is_some_and(|at| now < at) {
        if let Some((last, _)) = &entry.last {
            return last.clone();
        }
    }
    let max_age = if refresh {
        REFRESH_MIN_INTERVAL_MS
    } else {
        CACHE_TTL_MS
    };
    if let Some((last, at)) = &entry.last {
        if last.status != "error" && now >= *at && now - *at < max_age {
            return last.clone();
        }
    }
    let request = target.service.request(&target.key);
    let outcome = env.http.get(&request).await;
    drop(request);
    let now = (env.now)();
    let result = match evaluate(target.service, outcome, &target.key, now) {
        Evaluated::Answer(answer) => {
            entry.failures = 0;
            entry.retry_at = None;
            entry.good = Some(answer.clone());
            answer
        }
        Evaluated::Failed(failure) => {
            let retry_at = entry.note_failure(now, failure.retry_after_secs);
            ChannelQuota::failed(target.service, entry.good.as_ref(), failure, retry_at)
        }
    };
    entry.last = Some((result.clone(), now));
    result
}

static CACHE: LazyLock<Cache> = LazyLock::new(Cache::default);

fn system_now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

fn read_section(engine: &str) -> Result<ProviderSection, String> {
    let config = crate::config::read_config()?;
    config.section(engine).cloned().ok_or_else(|| {
        let shown: String = engine.chars().take(32).collect();
        format!("unknown engine: {shown:?}")
    })
}

// ── Commands ────────────────────────────────────────────────────────────────

/// Channel id → service id for the engine's channels that have a quota to
/// show ("deepseek" … "minimax", or "ccpl" for the signed-in ccpl account's
/// token). Reads our config only; no network, no key in the answer.
#[tauri::command]
pub fn channel_quota_services(engine: String) -> Result<BTreeMap<String, String>, String> {
    let section = read_section(&engine)?;
    let is_ccpl_token = crate::ccpl_account::account_token_check();
    Ok(services_in(&engine, &section, &is_ccpl_token))
}

/// The balance or plan allowance of one channel, looked up with its own key
/// at its own service (cached, backed off — see the module docs). A channel
/// without a recognized service answers "unsupported" without a request.
#[tauri::command]
pub async fn channel_quota_get(
    engine: String,
    provider_id: String,
    refresh: Option<bool>,
) -> Result<ChannelQuota, String> {
    let section = read_section(&engine)?;
    let Some(target) = target_in(&engine, &section, &provider_id) else {
        return Ok(ChannelQuota::unsupported());
    };
    drop(section);
    let http = ReqwestHttp::new();
    let env = Env {
        http: &http,
        now: &system_now_ms,
    };
    let slot_key = cache_key(&engine, &provider_id);
    Ok(lookup(&env, &CACHE, &slot_key, &target, refresh.unwrap_or(false)).await)
}
