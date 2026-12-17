//! Host recognition, response parsing (fixtures in the services' documented
//! shapes), cache and backoff with a fake transport and a hand-driven clock,
//! and the rule that no key ever reaches a result or an error. Nothing here
//! touches the network or the user's config.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicI64, Ordering};

use futures_util::future::BoxFuture;
use serde_json::json;

use super::*;

const T0: i64 = 1_790_000_000_000;
const MIN: i64 = 60_000;
const KEY: &str = "sk-SECRET0123456789abcdefSECRET";
const OTHER_KEY: &str = "sk-OTHER0123456789abcdefOTHER0";

// ── Host recognition ────────────────────────────────────────────────────────

fn service_id(url: &str) -> Option<&'static str> {
    detect(url).map(Service::id)
}

#[test]
fn recognizes_each_service_by_host() {
    let cases = [
        ("https://api.deepseek.com", "deepseek"),
        ("https://api.deepseek.com/anthropic", "deepseek"),
        ("https://API.DeepSeek.com/v1/", "deepseek"),
        ("api.deepseek.com/anthropic", "deepseek"),
        ("https://openrouter.ai/api", "openrouter"),
        ("https://openrouter.ai/api/v1", "openrouter"),
        ("https://api.siliconflow.cn/v1", "siliconflow"),
        ("https://api.siliconflow.com/v1", "siliconflow"),
        ("https://api.kimi.com/coding/", "kimi"),
        ("https://api.kimi.com/coding/v1", "kimi"),
        ("https://api.kimi.ai/coding", "kimi"),
        ("https://open.bigmodel.cn/api/anthropic", "zhipu"),
        ("https://open.bigmodel.cn/api/coding/paas/v4", "zhipu"),
        ("https://api.z.ai/api/anthropic", "zhipu"),
        ("https://api.minimaxi.com/anthropic", "minimax"),
        ("https://api.minimax.cn/v1", "minimax"),
        ("https://api.minimax.io/anthropic", "minimax"),
    ];
    for (url, expected) in cases {
        assert_eq!(service_id(url), Some(expected), "{url}");
    }
}

#[test]
fn regional_sites_ask_their_own_host() {
    assert_eq!(detect("https://api.siliconflow.cn/v1"), Some(Service::SiliconFlowCn));
    assert_eq!(detect("https://api.siliconflow.com/v1"), Some(Service::SiliconFlowIntl));
    assert_eq!(detect("https://api.kimi.com/coding/"), Some(Service::KimiCn));
    assert_eq!(detect("https://api.kimi.ai/coding/v1"), Some(Service::KimiIntl));
    assert_eq!(detect("https://open.bigmodel.cn/api/anthropic"), Some(Service::ZhipuCn));
    assert_eq!(detect("https://api.z.ai/api/anthropic"), Some(Service::ZhipuIntl));
    // Both mainland inference hosts share the one documented quota host.
    assert_eq!(detect("https://api.minimax.cn/v1"), Some(Service::MiniMaxCn));
    assert_eq!(detect("https://api.minimaxi.com/v1"), Some(Service::MiniMaxCn));
    assert_eq!(detect("https://api.minimax.io/v1"), Some(Service::MiniMaxIntl));
    assert_eq!(Service::MiniMaxCn.host(), "api.minimaxi.com");
    assert_eq!(Service::MiniMaxIntl.host(), "api.minimax.io");
    assert_eq!(Service::ZhipuIntl.host(), "api.z.ai");
}

#[test]
fn look_alikes_paths_and_plain_http_are_not_recognized() {
    for url in [
        "https://api.deepseek.com.example.org/v1",
        "https://evilapi.deepseek.com/v1",
        "https://notopenrouter.ai/api",
        "https://proxy.example.com/https://api.deepseek.com",
        "https://proxy.example.com/?u=openrouter.ai",
        "https://api.minimax.cn.example.com/v1",
        "https://bigmodel.cn.example.com/api",
        "http://api.deepseek.com",
        "ftp://api.deepseek.com",
        // Kimi outside /coding has no plan allowance.
        "https://api.kimi.com/v1",
        "https://api.kimi.com/codingx",
        // Other services of the same families stay unknown.
        "https://api.moonshot.cn/anthropic",
        "https://api.anthropic.com",
        "https://relay.example.com/v1",
        "",
        "   ",
        "not a url",
    ] {
        assert_eq!(service_id(url), None, "{url}");
    }
    // A subdomain at a label boundary is the same service.
    assert_eq!(service_id("https://eu.openrouter.ai/api"), Some("openrouter"));
}

#[test]
fn endpoints_are_fixed_https_urls_on_the_service_host() {
    let all = [
        Service::DeepSeek,
        Service::OpenRouter,
        Service::SiliconFlowCn,
        Service::SiliconFlowIntl,
        Service::KimiCn,
        Service::KimiIntl,
        Service::ZhipuCn,
        Service::ZhipuIntl,
        Service::MiniMaxCn,
        Service::MiniMaxIntl,
    ];
    for service in all {
        let url = service.url();
        assert!(url.starts_with("https://"), "{url}");
        let parsed = reqwest::Url::parse(url).expect("valid url");
        assert_eq!(parsed.host_str(), Some(service.host()));
        // The endpoint is recognized as its own service: the key never
        // leaves the family that issued it.
        assert_eq!(detect(url).map(Service::id), Some(service.id()), "{url}");
    }
}

#[test]
fn zhipu_takes_the_bare_key_the_others_a_bearer_token() {
    let header = |service: Service| {
        service
            .request(KEY)
            .headers
            .into_iter()
            .find(|(name, _)| *name == "Authorization")
            .map(|(_, value)| value)
    };
    assert_eq!(header(Service::ZhipuCn).as_deref(), Some(KEY));
    assert_eq!(header(Service::ZhipuIntl).as_deref(), Some(KEY));
    for service in [Service::DeepSeek, Service::OpenRouter, Service::KimiCn, Service::MiniMaxCn] {
        assert_eq!(header(service), Some(format!("Bearer {KEY}")));
    }
    assert!(!format!("{:?}", Service::DeepSeek.request(KEY)).contains(KEY));
}

// ── Channel classification ──────────────────────────────────────────────────

fn section(providers: serde_json::Value) -> ProviderSection {
    ProviderSection {
        providers: providers.as_object().cloned().expect("object"),
        current: None,
        disabled_from: None,
    }
}

#[test]
fn services_of_a_section_cover_flat_env_and_toml_shapes() {
    let claude = section(json!({
        "flat": { "name": "DeepSeek", "baseUrl": "https://api.deepseek.com/anthropic", "apiKey": KEY },
        // The key lives only in the settings env (the Claude editor's shape).
        "env-only": { "name": "GLM", "settingsConfig": { "env": {
            "ANTHROPIC_BASE_URL": "https://open.bigmodel.cn/api/anthropic",
            "ANTHROPIC_AUTH_TOKEN": KEY
        } } },
        "api-key-var": { "name": "Kimi", "settingsConfig": { "env": {
            "ANTHROPIC_BASE_URL": "https://api.kimi.com/coding/",
            "ANTHROPIC_API_KEY": KEY
        } } },
        "no-key": { "name": "OpenRouter", "baseUrl": "https://openrouter.ai/api" },
        "relay": { "name": "Relay", "baseUrl": "https://relay.example.com", "apiKey": KEY },
        "ccpl-account": { "name": "ccpl", "baseUrl": "https://cc.example.com", "apiKey": OTHER_KEY }
    }));
    let is_ccpl = |key: &str| key == OTHER_KEY;
    let services = services_in("claude", &claude, &is_ccpl);
    let expected: BTreeMap<String, String> = [
        ("flat", "deepseek"),
        ("env-only", "zhipu"),
        ("api-key-var", "kimi"),
        ("ccpl-account", "ccpl"),
    ]
    .into_iter()
    .map(|(id, service)| (id.to_string(), service.to_string()))
    .collect();
    assert_eq!(services, expected);
    // Nothing secret in the map.
    let shown = format!("{services:?}");
    assert!(!shown.contains(KEY) && !shown.contains(OTHER_KEY));
}

#[test]
fn claude_settings_env_wins_over_flat_fields() {
    // The spawn injects the raw env over the flat fields; the quota follows
    // the address the CLI really talks to.
    let provider = json!({
        "baseUrl": "https://api.deepseek.com/anthropic",
        "apiKey": OTHER_KEY,
        "settingsConfig": { "env": {
            "ANTHROPIC_BASE_URL": "https://openrouter.ai/api",
            "ANTHROPIC_AUTH_TOKEN": KEY
        } }
    });
    let Channel::Service(target) = classify("claude", &provider, &|_| false) else {
        panic!("recognized");
    };
    assert_eq!(target.service, Service::OpenRouter);
    assert_eq!(target.key, KEY);
}

#[test]
fn codex_follows_the_provider_its_config_selects() {
    let provider = json!({
        "name": "SiliconFlow",
        "settingsConfig": {
            "config": "model_provider = \"sf\"\nmodel = \"x\"\n\n[model_providers.sf]\nbase_url = \"https://api.siliconflow.cn/v1\"\nwire_api = \"chat\"\n",
            "auth": { "OPENAI_API_KEY": KEY }
        }
    });
    let Channel::Service(target) = classify("codex", &provider, &|_| false) else {
        panic!("recognized");
    };
    assert_eq!(target.service, Service::SiliconFlowCn);
    assert_eq!(target.key, KEY);

    // A flat Codex channel (the form's shape).
    let flat = json!({ "baseUrl": "https://api.deepseek.com", "apiKey": KEY });
    assert!(matches!(
        classify("codex", &flat, &|_| false),
        Channel::Service(Target { service: Service::DeepSeek, .. })
    ));
}

#[test]
fn codex_sends_the_key_its_provider_reads_or_none() {
    // The selected provider names its own key variable: that one goes, never
    // the channel's OpenAI key (it belongs to the flat relay address).
    let named = |env: serde_json::Value| {
        json!({
            "baseUrl": "https://relay.example.com/v1",
            "apiKey": OTHER_KEY,
            "env": env,
            "settingsConfig": {
                "config": "model_provider = \"ds\"\n\n[model_providers.ds]\nbase_url = \"https://api.deepseek.com\"\nenv_key = \"DS_KEY\"\n"
            }
        })
    };
    let Channel::Service(target) = classify("codex", &named(json!({ "DS_KEY": KEY })), &|_| false) else {
        panic!("recognized");
    };
    assert_eq!((target.service, target.key.as_str()), (Service::DeepSeek, KEY));
    // That variable is not in the channel: nothing to send, nothing asked.
    assert!(matches!(
        classify("codex", &named(json!({})), &|_| false),
        Channel::Unsupported
    ));
}

#[test]
fn target_lookup_skips_pseudo_missing_and_ccpl_channels() {
    let kimi = section(json!({
        "coding": { "baseUrl": "https://api.kimi.com/coding/v1", "apiKey": KEY },
        "ccpl-account": { "baseUrl": "https://cc.example.com/v1", "apiKey": OTHER_KEY }
    }));
    assert!(target_in("kimi", &kimi, "coding").is_some());
    assert!(target_in("kimi", &kimi, " coding ").is_some());
    assert!(target_in("kimi", &kimi, "missing").is_none());
    assert!(target_in("kimi", &kimi, crate::config::LOCAL_PROVIDER_ID).is_none());
    // The ccpl quota is the account lookup's job, never a request from here.
    assert!(target_in("kimi", &kimi, "ccpl-account").is_none());
}

// ── Parsing ─────────────────────────────────────────────────────────────────

fn data(parsed: Parsed) -> (Option<String>, Vec<Balance>, Vec<LimitWindow>) {
    match parsed {
        Parsed::Data {
            plan,
            balances,
            windows,
        } => (plan, balances, windows),
        Parsed::Empty => panic!("expected data, got empty"),
        Parsed::Api(message) => panic!("expected data, got api error {message}"),
        Parsed::Unexpected => panic!("expected data, got unexpected"),
    }
}

fn used(windows: &[LimitWindow]) -> Vec<(&str, f64)> {
    windows
        .iter()
        .map(|w| (w.id.as_str(), (w.used_percent * 100.0).round() / 100.0))
        .collect()
}

#[test]
fn deepseek_lists_funded_wallets_and_keeps_debt() {
    let (_, balances, _) = data(parse_deepseek(&json!({
        "is_available": true,
        "balance_infos": [
            { "currency": "CNY", "total_balance": "0.00", "granted_balance": "0.00", "topped_up_balance": "0.00" },
            { "currency": "USD", "total_balance": "8.99", "granted_balance": "0.00", "topped_up_balance": "8.99" }
        ]
    })));
    assert_eq!(
        balances,
        [Balance { currency: "USD".into(), amount: 8.99, total: None }]
    );

    // No wallet has money: all are listed; a negative balance is debt, shown as is.
    let (_, balances, _) = data(parse_deepseek(&json!({
        "is_available": false,
        "balance_infos": [{ "currency": "CNY", "total_balance": "-24.96" }, { "currency": "USD", "total_balance": "-0.00" }]
    })));
    assert_eq!(balances.len(), 2);
    assert_eq!(balances[0].amount, -24.96);
    assert_eq!(balances[1].amount, 0.0);
    assert!(matches!(parse_deepseek(&json!({ "balance_infos": [] })), Parsed::Unexpected));
    assert!(matches!(parse_deepseek(&json!({})), Parsed::Unexpected));
}

#[test]
fn openrouter_remaining_is_credits_minus_usage() {
    let (_, balances, _) = data(parse_openrouter(&json!({
        "data": { "total_credits": 100, "total_usage": 25.5 }
    })));
    assert_eq!(
        balances,
        [Balance { currency: "USD".into(), amount: 74.5, total: Some(100.0) }]
    );
    // Numeric strings, an unwrapped body, and an overdrawn account.
    let (_, balances, _) = data(parse_openrouter(&json!({ "total_credits": "10.00", "total_usage": "12.50" })));
    assert_eq!(balances[0].amount, -2.5);
    for body in [
        json!({}),
        json!({ "data": { "total_credits": 100 } }),
        json!({ "data": { "total_credits": "NaN", "total_usage": 0 } }),
        json!({ "data": { "limit": 100, "limit_remaining": 100 } }),
    ] {
        assert!(matches!(parse_openrouter(&body), Parsed::Unexpected), "{body}");
    }
}

#[test]
fn siliconflow_total_balance_in_the_site_currency() {
    let body = json!({
        "code": 20000, "message": "OK", "status": true,
        "data": { "id": "u1", "balance": "0.88", "chargeBalance": "88.00", "totalBalance": "88.88", "status": "normal" }
    });
    let (_, cn, _) = data(parse_siliconflow(&body, "CNY"));
    assert_eq!(cn, [Balance { currency: "CNY".into(), amount: 88.88, total: None }]);
    let (_, intl, _) = data(parse_siliconflow(&body, "USD"));
    assert_eq!(intl[0].currency, "USD");
    match parse_siliconflow(&json!({ "code": 50601, "message": "Invalid token" }), "CNY") {
        Parsed::Api(message) => assert_eq!(message, "Invalid token"),
        _ => panic!("api error"),
    }
}

#[test]
fn kimi_counts_and_ratios() {
    // Older plans: counts for the 5-hour (limits[].detail) and weekly (usage) windows.
    let (_, _, windows) = data(parse_kimi(&json!({
        "usage": { "limit": "100", "remaining": "40", "resetTime": "2030-01-08T00:00:00Z" },
        "limits": [{ "window": { "duration": 300, "timeUnit": "TIME_UNIT_MINUTE" },
                     "detail": { "limit": "100", "remaining": "75", "resetTime": "2030-01-01T05:00:00Z" } }],
        "usages": { "limit_5h": { "used_ratio": 0 }, "limit_7d": { "used_ratio": 0 } }
    })));
    assert_eq!(used(&windows), [("five_hour", 25.0), ("weekly", 60.0)]);
    assert_eq!(windows[0].kind, KIND_SESSION);
    assert_eq!(windows[0].resets_at, Some(1_893_474_000_000));

    // Newer plans: ratios only, including the monthly buckets.
    let (_, _, windows) = data(parse_kimi(&json!({
        "usages": {
            "limit_5h": { "used_ratio": 0.23, "reset_time": "2030-01-01T05:00:00Z" },
            "limit_month_total": { "used_ratio": "0.4", "reset_time": 1_896_134_400 },
            "limit_month_code": { "used_ratio": -0.1 }
        }
    })));
    assert_eq!(used(&windows), [("five_hour", 23.0), ("monthly", 40.0)]);
    assert_eq!(windows[1].kind, KIND_OTHER);
    assert_eq!(windows[1].resets_at, Some(1_896_134_400_000));

    assert!(matches!(parse_kimi(&json!({ "usages": {} })), Parsed::Empty));
    assert!(matches!(parse_kimi(&json!([1, 2])), Parsed::Unexpected));
}

#[test]
fn zhipu_windows_by_unit_with_reset_order_fallback() {
    // The weekly window resets first near the end of a week: `unit` decides.
    let (plan, _, windows) = data(parse_zhipu(&json!({
        "code": 200, "msg": "ok", "success": true,
        "data": { "level": "pro", "limits": [
            { "type": "TOKENS_LIMIT", "unit": 6, "number": 7, "percentage": 42.0, "nextResetTime": 1_000_003_600_000_i64 },
            { "type": "TOKENS_LIMIT", "unit": 3, "number": 5, "percentage": 1.0, "nextResetTime": 1_000_018_000_000_i64 },
            { "type": "TIME_LIMIT", "unit": 5, "percentage": 99.0 }
        ] }
    })));
    assert_eq!(plan.as_deref(), Some("Pro"));
    assert_eq!(used(&windows), [("five_hour", 1.0), ("weekly", 42.0)]);
    assert_eq!(windows[1].resets_at, Some(1_000_003_600_000));

    // No unit: the one without a reset time is the 5-hour window.
    let (_, _, windows) = data(parse_zhipu(&json!({
        "success": true,
        "data": { "limits": [
            { "type": "tokens_limit", "percentage": 25.0, "nextResetTime": 2_000_000_000_000_i64 },
            { "type": "TOKENS_LIMIT", "percentage": 0.0 }
        ] }
    })));
    assert_eq!(used(&windows), [("five_hour", 0.0), ("weekly", 25.0)]);
    assert_eq!(windows[0].resets_at, None);

    // An old plan with a single window.
    let (_, _, windows) = data(parse_zhipu(&json!({
        "success": true,
        "data": { "limits": [{ "type": "TOKENS_LIMIT", "percentage": 12.5, "nextResetTime": 1_774_967_594_803_i64 }] }
    })));
    assert_eq!(used(&windows), [("five_hour", 12.5)]);
}

#[test]
fn zhipu_without_a_plan_is_empty_other_errors_stay_errors() {
    for msg in ["当前用户不存在coding plan", "The current user does not have a Coding Plan"] {
        let body = json!({ "code": 500, "msg": msg, "success": false });
        assert!(matches!(parse_zhipu(&body), Parsed::Empty), "{msg}");
    }
    match parse_zhipu(&json!({ "code": 1001, "msg": "Authorization Token非法", "success": false })) {
        Parsed::Api(message) => assert!(message.contains("Token")),
        _ => panic!("api error"),
    }
    assert!(matches!(parse_zhipu(&json!({ "success": true })), Parsed::Unexpected));
    assert!(matches!(
        parse_zhipu(&json!({ "success": true, "data": { "limits": [] } })),
        Parsed::Empty
    ));
}

#[test]
fn minimax_general_entry_remaining_percent() {
    let body = json!({
        "model_remains": [
            { "model_name": "video", "current_interval_remaining_percent": 50.0, "current_weekly_remaining_percent": 50.0 },
            { "model_name": "general",
              "current_interval_remaining_percent": 98.0, "current_weekly_remaining_percent": 95.0,
              "current_interval_status": 1, "current_weekly_status": 1,
              "end_time": 1_780_329_600_000_i64, "weekly_end_time": 1_780_848_000_000_i64 }
        ],
        "base_resp": { "status_code": 0, "status_msg": "success" }
    });
    let (_, _, windows) = data(parse_minimax(&body));
    assert_eq!(used(&windows), [("five_hour", 2.0), ("weekly", 5.0)]);
    assert_eq!(windows[0].resets_at, Some(1_780_329_600_000));
    assert_eq!(windows[1].resets_at, Some(1_780_848_000_000));

    // Status 3: this plan has no weekly cap (its 100 % is not a reading).
    let no_weekly = json!({ "model_remains": [{ "model_name": "general",
        "current_interval_remaining_percent": 80.0, "current_weekly_remaining_percent": 100.0,
        "current_weekly_status": 3 }] });
    assert_eq!(used(&data(parse_minimax(&no_weekly)).2), [("five_hour", 20.0)]);
    // Status 2: the weekly allowance is used up — still shown.
    let used_up = json!({ "model_remains": [{ "model_name": "general",
        "current_interval_remaining_percent": 100.0, "current_weekly_remaining_percent": 0.0,
        "current_weekly_status": 2 }] });
    assert_eq!(used(&data(parse_minimax(&used_up)).2), [("five_hour", 0.0), ("weekly", 100.0)]);

    assert!(matches!(parse_minimax(&json!({ "model_remains": [] })), Parsed::Empty));
    match parse_minimax(&json!({ "base_resp": { "status_code": 1004, "status_msg": "login fail" } })) {
        Parsed::Api(message) => assert_eq!(message, "login fail (code 1004)"),
        _ => panic!("api error"),
    }
}

// ── Lookup: cache, backoff, secrets ─────────────────────────────────────────

#[derive(Default)]
struct FakeHttp {
    script: parking_lot::Mutex<VecDeque<HttpOutcome>>,
    calls: parking_lot::Mutex<Vec<(&'static str, Vec<(&'static str, String)>)>>,
}

impl FakeHttp {
    fn push(&self, outcome: HttpOutcome) {
        self.script.lock().push_back(outcome);
    }

    fn count(&self) -> usize {
        self.calls.lock().len()
    }
}

impl LimitsHttp for FakeHttp {
    fn get<'a>(&'a self, request: &'a HttpRequest) -> BoxFuture<'a, HttpOutcome> {
        self.calls
            .lock()
            .push((request.url, request.headers.clone()));
        let outcome = self
            .script
            .lock()
            .pop_front()
            .expect("unexpected request: no scripted outcome left");
        Box::pin(async move {
            tokio::task::yield_now().await;
            outcome
        })
    }
}

struct Harness {
    http: FakeHttp,
    clock: AtomicI64,
    cache: Cache,
}

impl Harness {
    fn new() -> Self {
        Self {
            http: FakeHttp::default(),
            clock: AtomicI64::new(T0),
            cache: Cache::default(),
        }
    }

    fn at(&self, now: i64) -> &Self {
        self.clock.store(now, Ordering::SeqCst);
        self
    }

    async fn get(&self, target: &Target, refresh: bool) -> ChannelQuota {
        let now = || self.clock.load(Ordering::SeqCst);
        let env = Env {
            http: &self.http,
            now: &now,
        };
        lookup(&env, &self.cache, "claude\nchan", target, refresh).await
    }
}

fn deepseek(key: &str) -> Target {
    Target {
        service: Service::DeepSeek,
        key: key.to_string(),
    }
}

fn ok(body: serde_json::Value) -> HttpOutcome {
    HttpOutcome::Response {
        status: 200,
        body: body.to_string(),
        retry_after_secs: None,
    }
}

fn status(code: u16) -> HttpOutcome {
    HttpOutcome::Response {
        status: code,
        body: String::new(),
        retry_after_secs: None,
    }
}

fn balance_body(amount: &str) -> serde_json::Value {
    json!({ "is_available": true, "balance_infos": [{ "currency": "CNY", "total_balance": amount }] })
}

#[tokio::test]
async fn ok_answer_is_cached_five_minutes_and_refresh_has_a_floor() {
    let h = Harness::new();
    let target = deepseek(KEY);
    h.http.push(ok(balance_body("8.99")));
    let first = h.get(&target, false).await;
    assert_eq!(first.status, "ok");
    assert_eq!(first.service, Some("deepseek"));
    assert_eq!(first.host, Some("api.deepseek.com"));
    assert_eq!(first.fetched_at, Some(T0));
    assert_eq!(first.balances[0].amount, 8.99);
    let (url, headers) = h.http.calls.lock()[0].clone();
    assert_eq!(url, "https://api.deepseek.com/user/balance");
    assert!(headers.iter().any(|(n, v)| *n == "Authorization" && v == &format!("Bearer {KEY}")));

    // Page re-opened within 5 minutes: no request.
    assert_eq!(h.at(T0 + 4 * MIN).get(&target, false).await, first);
    // An explicit refresh inside the 20 s floor reuses the answer too.
    assert_eq!(h.at(T0 + 10_000).get(&target, true).await, first);
    assert_eq!(h.http.count(), 1);

    // Past the floor a refresh asks again; past the TTL so does page open.
    h.http.push(ok(balance_body("7.00")));
    let refreshed = h.at(T0 + 30_000).get(&target, true).await;
    assert_eq!(refreshed.balances[0].amount, 7.0);
    h.http.push(ok(balance_body("6.00")));
    let reopened = h.at(T0 + 30_000 + 5 * MIN).get(&target, false).await;
    assert_eq!(reopened.balances[0].amount, 6.0);
    assert_eq!(h.http.count(), 3);
}

#[tokio::test]
async fn failures_back_off_and_keep_the_last_good_numbers() {
    let h = Harness::new();
    let target = deepseek(KEY);
    h.http.push(ok(balance_body("8.99")));
    h.get(&target, false).await;

    h.http.push(HttpOutcome::Network);
    let failed = h.at(T0 + 6 * MIN).get(&target, false).await;
    assert_eq!(failed.status, "error");
    assert_eq!(failed.error, Some("network"));
    assert_eq!(failed.retry_at, Some(T0 + 6 * MIN + BACKOFF_STEPS_MS[0]));
    // The last good balance stays readable, dated when it was fetched.
    assert_eq!(failed.balances[0].amount, 8.99);
    assert_eq!(failed.fetched_at, Some(T0));

    // While backing off nothing is sent, refresh included.
    assert_eq!(h.at(T0 + 6 * MIN + 30_000).get(&target, true).await, failed);
    assert_eq!(h.http.count(), 2);

    // Consecutive failures step up: 1 → 2 → 5 → 10 → 10 minutes.
    for step in [BACKOFF_STEPS_MS[1], BACKOFF_STEPS_MS[2], BACKOFF_STEPS_MS[3], BACKOFF_STEPS_MS[3]] {
        let now = h.get(&target, false).await.retry_at.expect("backing off");
        h.http.push(status(500));
        let next = h.at(now).get(&target, false).await;
        assert_eq!(next.error, Some("http"));
        assert_eq!(next.http_status, Some(500));
        assert_eq!(next.retry_at, Some(now + step));
    }

    // One good answer clears the backoff.
    let retry_at = h.get(&target, false).await.retry_at.expect("backing off");
    h.http.push(ok(balance_body("5.00")));
    let recovered = h.at(retry_at).get(&target, false).await;
    assert_eq!((recovered.status, recovered.retry_at, recovered.error), ("ok", None, None));
    h.http.push(HttpOutcome::Network);
    let again = h.at(retry_at + CACHE_TTL_MS).get(&target, false).await;
    assert_eq!(again.retry_at, Some(retry_at + CACHE_TTL_MS + BACKOFF_STEPS_MS[0]));
}

#[tokio::test]
async fn rate_limits_honor_retry_after_up_to_an_hour() {
    let h = Harness::new();
    let target = deepseek(KEY);
    h.http.push(HttpOutcome::Response {
        status: 429,
        body: String::new(),
        retry_after_secs: Some(900),
    });
    let limited = h.get(&target, false).await;
    assert_eq!((limited.error, limited.http_status), (Some("rateLimited"), Some(429)));
    assert_eq!(limited.retry_at, Some(T0 + 15 * MIN));

    h.http.push(HttpOutcome::Response {
        status: 503,
        body: String::new(),
        retry_after_secs: Some(86_400),
    });
    let capped = h.at(T0 + 15 * MIN).get(&target, false).await;
    assert_eq!(capped.retry_at, Some(T0 + 15 * MIN + MAX_RETRY_AFTER_MS));
}

#[tokio::test]
async fn auth_failures_and_unexpected_bodies_are_errors() {
    let h = Harness::new();
    let target = deepseek(KEY);
    h.http.push(status(401));
    let denied = h.get(&target, false).await;
    assert_eq!((denied.error, denied.http_status), (Some("auth"), Some(401)));
    assert!(denied.balances.is_empty());

    h.http.push(ok(json!({ "unexpected": true })));
    let odd = h.at(T0 + 2 * MIN).get(&target, false).await;
    assert_eq!(odd.error, Some("unexpected"));
}

#[tokio::test]
async fn a_new_key_is_never_answered_with_the_old_keys_numbers() {
    let h = Harness::new();
    h.http.push(ok(balance_body("8.99")));
    h.get(&deepseek(KEY), false).await;
    h.http.push(status(401));
    h.at(T0 + MIN).get(&deepseek(KEY), true).await;

    // Same channel, new key: the cache and the backoff start over.
    h.http.push(ok(balance_body("1.00")));
    let fresh = h.at(T0 + MIN + 1).get(&deepseek(OTHER_KEY), false).await;
    assert_eq!(fresh.status, "ok");
    assert_eq!(fresh.balances[0].amount, 1.0);
    assert_eq!(h.http.count(), 3);
}

#[tokio::test]
async fn concurrent_callers_share_one_request() {
    let h = Harness::new();
    let target = deepseek(KEY);
    h.http.push(ok(balance_body("8.99")));
    let (a, b) = tokio::join!(h.get(&target, false), h.get(&target, true));
    assert_eq!(a, b);
    assert_eq!(h.http.count(), 1);
}

#[tokio::test]
async fn an_account_without_a_plan_answers_empty_not_error() {
    let h = Harness::new();
    let target = Target {
        service: Service::ZhipuCn,
        key: KEY.to_string(),
    };
    h.http.push(ok(json!({ "code": 500, "msg": "当前用户不存在coding plan", "success": false })));
    let result = h.get(&target, false).await;
    assert_eq!(result.status, "empty");
    assert_eq!((result.error, result.retry_at), (None, None));
    assert!(result.windows.is_empty() && result.balances.is_empty());
    let (_, headers) = h.http.calls.lock()[0].clone();
    assert!(headers.iter().any(|(n, v)| *n == "Authorization" && v == KEY));
}

#[tokio::test]
async fn keys_never_reach_results_or_error_text() {
    let h = Harness::new();
    let target = Target {
        service: Service::SiliconFlowCn,
        key: KEY.to_string(),
    };
    // A service echoing the key back in its error message.
    h.http.push(ok(json!({
        "code": 50601,
        "message": format!("Invalid token: {KEY} (another: abcdefghijklmnopqrstuvwxyz0123456789)")
    })));
    let failed = h.get(&target, false).await;
    assert_eq!(failed.error, Some("api"));
    let detail = failed.detail.clone().expect("detail");
    assert!(detail.starts_with("Invalid token: ***"), "{detail}");
    assert!(!detail.contains("abcdefghijklmnopqrstuvwxyz0123456789"), "{detail}");

    h.http.push(status(403));
    let denied = h.at(T0 + 2 * MIN).get(&target, true).await;
    h.http.push(HttpOutcome::Network);
    let offline = h.at(T0 + 10 * MIN).get(&target, true).await;

    let json = serde_json::to_string(&[failed, denied, offline]).expect("serializes");
    assert!(!json.contains(KEY), "{json}");
    assert!(!json.contains("Bearer"), "{json}");
    assert!(json.contains("\"retryAt\"") && json.contains("\"httpStatus\""), "camelCase keys");
}

#[test]
fn scrub_masks_the_key_and_folds_long_text() {
    let short_key = "k1";
    assert_eq!(scrub("bad key k1", short_key), "bad key k1", "too short to mask safely");
    assert_eq!(scrub(&format!("x {KEY}\n\n y"), KEY), "x *** y");
    let long = "word ".repeat(60);
    let cut = scrub(&long, KEY);
    assert_eq!(cut.chars().count(), MAX_DETAIL_CHARS + 1);
    assert!(cut.ends_with('…'));
}

#[test]
fn unsupported_result_carries_nothing() {
    let result = ChannelQuota::unsupported();
    assert_eq!(result.status, "unsupported");
    assert!(result.service.is_none() && result.host.is_none());
    let json = serde_json::to_value(&result).expect("serializes");
    assert_eq!(json["balances"], json!([]));
}

#[test]
fn public_get_future_is_send() {
    // `channel_quota_get` backs an async Tauri command, whose future must be
    // Send. Only constructed, never polled: polling reads the real config.
    fn assert_send<T: Send>(_: &T) {}
    let future = channel_quota_get("claude".into(), "x".into(), None);
    assert_send(&future);
    drop(future);
}
