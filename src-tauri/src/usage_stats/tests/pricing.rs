use super::Scratch;
use crate::usage_stats::pricing::{
    build_cache_text, compact_litellm, load_preferred, parse_snapshot, PriceTable,
};
use crate::usage_stats::prices_due;
use crate::usage_stats::time::{now_ms, parse_iso_ms};
use crate::usage_stats::types::Tokens;
use serde_json::json;

fn table() -> PriceTable {
    parse_snapshot(
        r#"{"source":"litellm","snapshotDate":"2026-10-01","models":{
            "claude-opus-4-5": [0.000005, 0.000025, 5e-7, 0.00000625],
            "claude-opus-4": [0.000015, 0.000075, null, null],
            "claude-haiku-4-5": [0.000001, 0.000005, 1e-7, 0.00000125],
            "gpt-5": [0.00000125, 0.00001, 1.25e-7, null],
            "gpt-5.6-sol": [0.000004, 0.00002, 4e-7, null],
            "azure_ai/deepseek-v4-flash": [0.000009, 0.000009, null, null],
            "deepseek/deepseek-v4-flash": [3e-7, 0.0000012, 3e-8, null],
            "Mixed-Case-Model": [0.000001, 0.000002, null, null],
            "no-output-price": [0.000001, null, null, null]
        }}"#,
        "bundled",
        None,
    )
    .unwrap()
}

#[test]
fn matcher_walks_the_documented_fallbacks() {
    let t = table();
    let cases = [
        ("gpt-5", Some("gpt-5")), // exact
        ("GPT-5", Some("gpt-5")), // lowercase
        ("mixed-case-model", Some("Mixed-Case-Model")),
        ("anthropic/claude-opus-4-5", Some("claude-opus-4-5")), // provider prefix
        (
            "openrouter/anthropic/claude-opus-4-5",
            Some("claude-opus-4-5"),
        ),
        ("claude-haiku-4-5-20251001", Some("claude-haiku-4-5")), // date suffix
        ("claude-opus-4-5@20251101", Some("claude-opus-4-5")),
        ("claude-opus-4-5[1m]", Some("claude-opus-4-5")),
        ("claude-opus-4.5", Some("claude-opus-4-5")), // dotted Claude version
        ("deepseek-v4-flash", Some("deepseek/deepseek-v4-flash")), // provider-prefixed key
        ("gpt-5.6-sol-high", Some("gpt-5.6-sol")),    // longest prefix
        ("claude-opus-4-5-thinking", Some("claude-opus-4-5")),
        ("gpt-5-high", Some("gpt-5")), // reasoning-effort mode of the same model
        ("gpt-5-turbo", None),          // a different model: never borrow gpt-5's price
        ("gpt-5-spark", None),
        ("gpt-5-pro", None),
        ("claude-opus-4-9", None), // never a numeric cut
        ("gpt-5.9", None),
        ("k3.1-pro", None),
        ("no-output-price", None),
        ("unknown", None),
        ("", None),
    ];
    for (model, expected) in cases {
        assert_eq!(t.resolve(model).as_deref(), expected, "{model}");
    }
}

#[test]
fn cost_uses_cache_prices_and_falls_back_to_input() {
    let t = table();
    let tokens = Tokens {
        input: 1000,
        output: 100,
        cache_read: 10_000,
        cache_write: 2000,
        reasoning: 50,
    };
    let opus = t.price("claude-opus-4-5").unwrap().request_cost(&tokens);
    let expected = 1000.0 * 0.000005 + 100.0 * 0.000025 + 10_000.0 * 5e-7 + 2000.0 * 0.00000625;
    assert!(
        (opus - expected).abs() < 1e-12,
        "reasoning is inside output, never billed twice"
    );
    let old = t.price("claude-opus-4").unwrap().request_cost(&tokens);
    let expected_old = 1000.0 * 0.000015 + 100.0 * 0.000075 + 12_000.0 * 0.000015;
    assert!((old - expected_old).abs() < 1e-12);
    assert_eq!(t.price("mystery-model"), None);
    assert_eq!(t.price("mystery-model"), None, "cached negative lookup");
}

#[test]
fn a_long_prompt_puts_the_whole_request_on_the_higher_rates() {
    let t = parse_snapshot(
        r#"{"snapshotDate":"2026-12-29","models":{
            "gpt-6.2-sol": [0.000002, 0.00001, 1e-7, 0.0000025],
            "dashscope/qwen3.7-flash": [3e-8, 1.3e-7, 6e-9, null]
        },"longContext":{
            "gpt-6.2-sol": [[272000, 0.000004, 0.000015, 2e-7, 0.000005]],
            "dashscope/qwen3.7-flash": [[256000, 2e-7, 8e-7, 4e-8, null], [32000, 1e-7, 4e-7, 2e-8, null]]
        }}"#,
        "bundled",
        None,
    )
    .unwrap();
    let cost = |model: &str, input: i64, cache_read: i64, cache_write: i64| {
        let tokens = Tokens {
            input,
            output: 1000,
            cache_read,
            cache_write,
            reasoning: 0,
        };
        t.price(model).unwrap().request_cost(&tokens)
    };
    let close = |actual: f64, expected: f64| {
        assert!((actual - expected).abs() < 1e-12, "{actual} instead of {expected}");
    };
    // Cached tokens count towards the limit, and "up to 272K" includes 272K.
    close(
        cost("gpt-6.2-sol", 2_000, 260_000, 10_000),
        2_000.0 * 0.000002 + 260_000.0 * 1e-7 + 10_000.0 * 0.0000025 + 1000.0 * 0.00001,
    );
    close(
        cost("gpt-6.2-sol", 2_001, 260_000, 10_000),
        2_001.0 * 0.000004 + 260_000.0 * 2e-7 + 10_000.0 * 0.000005 + 1000.0 * 0.000015,
    );
    // Several sizes, in any order in the file: the highest one passed counts.
    close(cost("qwen3.7-flash", 32_000, 0, 0), 32_000.0 * 3e-8 + 1000.0 * 1.3e-7);
    close(cost("qwen3.7-flash", 32_001, 0, 0), 32_001.0 * 1e-7 + 1000.0 * 4e-7);
    close(cost("qwen3.7-flash", 1, 256_000, 0), 1.0 * 2e-7 + 256_000.0 * 4e-8 + 1000.0 * 8e-7);
}

#[test]
fn bundled_snapshot_prices_the_vendors_own_rate() {
    let scratch = Scratch::new("prices-vendor");
    let t = load_preferred(&scratch.path("absent.json"));
    // As the CLIs write them → the vendor's own row, never a reseller's.
    for (model, row) in [
        ("claude-opus-5-6[1m]", "claude-opus-5-6"),
        ("claude-sonnet-5-6", "claude-sonnet-5-6"),
        ("claude-opus-4-1-20250805", "claude-opus-4-1"),
        ("gpt-6.3-astra", "gpt-6.3-astra"),
        ("gpt-6.2-sol-high", "gpt-6.2-sol"),
        ("MiniMax-M4", "minimax/MiniMax-M4"),
        ("glm-5.3-flashx", "zai/glm-5.3-flashx"),
        ("kimi-k3.2-flash", "moonshot/kimi-k3.2-flash"),
        ("qwen3.7-plus", "dashscope/qwen3.7-plus"),
        ("mimo-v2.6-pro", "xiaomi_mimo/mimo-v2.6-pro"),
    ] {
        assert_eq!(t.resolve(model).as_deref(), Some(row), "{model}");
    }
    // Codex' internal reviewer has no published price: say so, don't guess.
    assert!(t.price("codex-auto-review").is_none());
}

#[test]
fn bundled_snapshot_prices_the_engines_models() {
    let scratch = Scratch::new("prices-bundled");
    let t = load_preferred(&scratch.path("absent.json"));
    let info = t.info();
    assert_eq!(info.source, "bundled");
    assert_eq!(info.updated_at, None);
    assert!(info.models > 1000, "{} models", info.models);
    for model in [
        "claude-opus-4-5",
        "claude-sonnet-4-5-20250929",
        "gpt-5-codex",
        "gpt-5.1-codex",
        "deepseek-v4-flash",
    ] {
        assert!(t.price(model).is_some(), "{model} should be priced");
    }
    // Variants missing from the snapshot stay unpriced instead of borrowing
    // their base model's price (found by review against the real table).
    for model in ["kimi-k2-turbo", "qwen3-coder-plus", "gpt-5.3-codex-spark"] {
        let resolved = t.resolve(model);
        assert!(
            resolved.as_deref().is_none_or(|id| id.to_lowercase().ends_with(model)),
            "{model} must not borrow another model's price (got {resolved:?})"
        );
    }
}

fn litellm_fixture(extra: usize) -> serde_json::Value {
    let mut raw = json!({
        "sample_spec": {"mode": "chat", "input_cost_per_token": 0.0, "output_cost_per_token": 0.0},
        "chat-model": {"mode": "chat", "input_cost_per_token": 1e-6, "output_cost_per_token": 2e-6,
                       "cache_read_input_token_cost": 1e-7, "cache_creation_input_token_cost": 1.25e-6,
                       "max_tokens": 1000},
        "codex-model": {"mode": "responses", "input_cost_per_token": 1e-6, "output_cost_per_token": 2e-6},
        "embed-model": {"mode": "embedding", "input_cost_per_token": 1e-7, "output_cost_per_token": 0.0},
        "free-model": {"mode": "chat", "input_cost_per_token": 0.0, "output_cost_per_token": 0.0},
        "no-output": {"mode": "chat", "input_cost_per_token": 1e-6},
        "fireworks_ai/accounts/fireworks/models/x": {"mode": "chat", "input_cost_per_token": 1e-6, "output_cost_per_token": 1e-6},
        "provider/model": {"mode": "completion", "input_cost_per_token": 1e-6, "output_cost_per_token": 1e-6},
    });
    for i in 0..extra {
        raw[format!("filler-{i}")] =
            json!({"mode": "chat", "input_cost_per_token": 1e-6, "output_cost_per_token": 1e-6});
    }
    raw
}

#[test]
fn litellm_sample_compacts_as_in_the_build_script() {
    // The script's half is tests/model-prices.test.ts.
    let read = |text: &str| -> serde_json::Value { serde_json::from_str(text).unwrap() };
    let sample = read(include_str!("../../../../tests/fixtures/litellm-sample.json"));
    let expected = read(include_str!("../../../../tests/fixtures/litellm-sample.compact.json"));
    let prices = compact_litellm(&sample);
    assert_eq!(json!(prices.models), expected["models"]);
    assert_eq!(json!(prices.long_context), expected["longContext"]);
}

#[test]
fn litellm_filter_keeps_priced_text_models_only() {
    let models = compact_litellm(&litellm_fixture(0)).models;
    let ids: Vec<&str> = models.keys().map(String::as_str).collect();
    assert_eq!(ids, ["chat-model", "codex-model", "provider/model"]);
    assert_eq!(
        models["chat-model"],
        [Some(1e-6), Some(2e-6), Some(1e-7), Some(1.25e-6)]
    );
    assert_eq!(models["codex-model"], [Some(1e-6), Some(2e-6), None, None]);
    assert!(
        build_cache_text(&litellm_fixture(0), "2026-10-28").is_err(),
        "too few models"
    );
    let text = build_cache_text(&litellm_fixture(120), "2026-10-28").unwrap();
    let parsed = parse_snapshot(&text, "online", Some(1)).unwrap();
    assert_eq!(parsed.info().models, 123);
    assert_eq!(parsed.info().snapshot_date, "2026-10-28");
}

#[test]
fn newer_online_copy_wins_over_the_bundled_snapshot() {
    let scratch = Scratch::new("prices-online");
    let path = scratch.path("model-prices.json");
    let bundled = load_preferred(&path);
    // A bundled table is as old as the day it was built.
    let built = format!("{}T00:00:00Z", bundled.info().snapshot_date);
    assert_eq!(bundled.fetched_at(), parse_iso_ms(&built).unwrap());

    std::fs::write(
        &path,
        build_cache_text(&litellm_fixture(120), "2999-01-01").unwrap(),
    )
    .unwrap();
    let table = load_preferred(&path);
    let online = table.info();
    assert_eq!(online.source, "online");
    assert_eq!(online.models, bundled.info().models + 123);
    assert_eq!(online.updated_at, Some(table.fetched_at()));
    assert!((now_ms() - table.fetched_at()).abs() < 60_000);

    std::fs::write(
        &path,
        build_cache_text(&litellm_fixture(120), "2001-01-01").unwrap(),
    )
    .unwrap();
    assert_eq!(
        load_preferred(&path).info().source,
        "bundled",
        "older copy loses"
    );

    std::fs::write(&path, "{ not json").unwrap();
    assert_eq!(
        load_preferred(&path).info().source,
        "bundled",
        "corrupt copy ignored"
    );

    std::fs::write(
        &path,
        r#"{"source":"litellm","snapshotDate":"2999-01-01","models":{"gpt-6.2-sol":[0.000002,0.00001,1e-7,null]}}"#,
    )
    .unwrap();
    assert_eq!(
        load_preferred(&path).info().source,
        "bundled",
        "a copy an older version saved lacks the long-prompt rates"
    );
}

#[test]
fn a_download_decides_and_the_snapshot_fills_what_it_leaves_out() {
    let scratch = Scratch::new("prices-merge");
    let path = scratch.path("model-prices.json");
    let mut raw = litellm_fixture(120);
    // Repriced, and no longer more expensive for long prompts.
    raw["gpt-6.2-sol"] =
        json!({"mode": "chat", "input_cost_per_token": 1e-6, "output_cost_per_token": 5e-6});
    // Same price as before with the cache rate missing, as LiteLLM has it.
    raw["zai/glm-4.5"] =
        json!({"mode": "chat", "input_cost_per_token": 6e-7, "output_cost_per_token": 2.2e-6});
    // Listed at last, spelled differently from the snapshot's own row.
    raw["minimax/minimax-m4"] =
        json!({"mode": "chat", "input_cost_per_token": 7e-7, "output_cost_per_token": 3e-6});
    std::fs::write(&path, build_cache_text(&raw, "2999-01-01").unwrap()).unwrap();
    let t = load_preferred(&path);

    let sol = t.price("gpt-6.2-sol").unwrap();
    assert_eq!((sol.base.input, sol.base.cache_read), (1e-6, None), "a new price keeps no old cache rate");
    assert!(sol.long.is_empty(), "nor an old long-prompt rate");
    assert_eq!(t.price("glm-4.5").unwrap().base.cache_read, Some(1.1e-7));
    assert_eq!(t.price("MiniMax-M4").unwrap().base.input, 7e-7);
    // Not in the download: bundled prices stay, long-prompt rates included.
    assert_eq!(t.price("claude-opus-4-1").unwrap().base.output, 0.000075);
    let haiku = t.price("claude-haiku-5-5").unwrap();
    assert_eq!(haiku.long.len(), 1);
    assert_eq!((haiku.long[0].0, haiku.long[0].1.input), (100_000, 5e-7));
}

#[test]
fn the_account_page_refreshes_prices_once_a_day_and_rests_after_a_failure() {
    const HOUR: i64 = 60 * 60_000;
    let now = 1_798_000_000_000;
    assert!(!prices_due(now, now - 23 * HOUR, 0), "fresh enough");
    assert!(prices_due(now, now - 24 * HOUR, 0));
    assert!(!prices_due(now, now - 48 * HOUR, now - HOUR / 2), "tried just now");
    assert!(prices_due(now, now - 48 * HOUR, now - HOUR));
    // A clock set back must not download on every open.
    assert!(!prices_due(now, now + 48 * HOUR, 0));
}
