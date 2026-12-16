use super::{run_probe, EngineModel};
use serde_json::Value;

/// 反重力引擎当前渠道是 Gemini API Key 渠道（比如 ccpl 账号写的）时，渠道写明的模型：
/// `model` 在前、`extraModels` 随后；不是这类渠道返回 None。这时 agy 用的是渠道的令牌，
/// `agy models` 列的是 agy 自带的 Gemini 目录（不含渠道能给的 Claude），ccpl 的 `/v1/models`
/// 又按令牌的主分组列、多分组令牌会混进别的分组——模型以渠道写的为准，不跑探测。
/// 非 Gemini 的型号发送时改写成 agy 的自定义模型地址（engine/agy.rs 的 gemini_api_model_arg）。
pub(super) fn gemini_api_channel_models() -> Option<Vec<EngineModel>> {
    let provider = crate::config::resolve_provider("agy", None).ok().flatten()?;
    let env = crate::provider_files::channel_env("agy", &provider).ok()?;
    if !env.contains_key(crate::engine::agy::GEMINI_API_KEY_ENV) {
        return None;
    }
    Some(
        channel_model_ids(&provider)
            .into_iter()
            .map(|id| EngineModel {
                provider: provider_of(&id).to_string(),
                id,
                name: None,
                description: None,
                context_window: None,
            })
            .collect(),
    )
}

fn channel_model_ids(provider: &Value) -> Vec<String> {
    let model = provider.get("model").and_then(Value::as_str);
    let extra = provider
        .get("extraModels")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str);
    let mut ids: Vec<String> = Vec::new();
    for id in model.into_iter().chain(extra).map(str::trim) {
        if !id.is_empty() && !ids.iter().any(|seen| seen == id) {
            ids.push(id.to_string());
        }
    }
    ids
}

/// Offline fallback when the probe cannot run (binary missing, not signed in,
/// network, timeout). agy 1.5.31 no longer prints a built-in list then ("Please
/// sign in to view available models"), so this is the Antigravity line-up an
/// Ultra account is offered (checked 2026-12-16 against the models agy's ACP
/// sessions offer on ccpl's pool): Gemini 4 Neon / Carbon / Hydrogen and Claude
/// Opus / Sonnet 5.5 — no Argon (folded into Carbon), no GPT. Bare ids, so the
/// effort slider applies (agy resolves `gemini-4-neon` to `gemini-4-neon-medium`
/// and the like). The live probe always wins when it returns rows.
const FALLBACK: &[(&str, &str)] = &[
    ("gemini-4-neon", "Gemini 4 Neon"),
    ("gemini-4-carbon", "Gemini 4 Carbon"),
    ("gemini-4-hydrogen", "Gemini 4 Hydrogen"),
    ("claude-opus-5-5", "Claude Opus 5.5"),
    ("claude-sonnet-5-5", "Claude Sonnet 5.5"),
];

pub(super) async fn agy_catalog(bin: &str) -> super::EngineCatalog {
    if let Ok(stdout) = run_probe(bin, &["models"], "models").await {
        let models = parse_agy_models_tsv(&stdout);
        if !models.is_empty() {
            return super::EngineCatalog::authoritative(models);
        }
    }
    // Not authoritative: the account may serve more (Gemini 4), so a stored
    // pick outside this list must survive instead of being reset to row one.
    super::EngineCatalog {
        models: fallback_models(),
        authoritative: false,
        remote: false,
    }
}

/// `agy models` prints a status line then `id<TAB>Display Name` rows.
/// There is no `--json` flag on 1.2.x.
pub fn parse_agy_models_tsv(stdout: &str) -> Vec<EngineModel> {
    let mut models = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for line in stdout.lines() {
        let line = line.trim();
        if line.is_empty() || !line.contains('\t') {
            continue;
        }
        let mut parts = line.splitn(2, '\t');
        let Some(id) = parts.next().map(str::trim).filter(|id| !id.is_empty()) else {
            continue;
        };
        if id.contains(' ') || !seen.insert(id.to_string()) {
            continue;
        }
        let name = parts
            .next()
            .map(str::trim)
            .filter(|name| !name.is_empty() && *name != id)
            .map(str::to_string);
        models.push(EngineModel {
            id: id.to_string(),
            name,
            description: None,
            provider: provider_of(id).to_string(),
            context_window: None,
        });
    }
    models
}

fn fallback_models() -> Vec<EngineModel> {
    FALLBACK
        .iter()
        .map(|(id, name)| EngineModel {
            id: (*id).to_string(),
            name: Some((*name).to_string()),
            description: None,
            provider: provider_of(id).to_string(),
            context_window: None,
        })
        .collect()
}

fn provider_of(id: &str) -> &'static str {
    let lower = id.to_ascii_lowercase();
    if lower.starts_with("claude") {
        "anthropic"
    } else if lower.starts_with("gpt") || lower.starts_with("o1") || lower.starts_with("o3") {
        "openai"
    } else {
        "google"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_tsv_and_skips_status_line() {
        let stdout = "\
Fetching available models...
gemini-3.8-flash-high\tGemini 3.8 Flash (High)
gemini-3.1-pro-low\tGemini 3.1 Pro (Low)
claude-sonnet-4-6\tClaude Sonnet 4.6 (Thinking)
";
        let models = parse_agy_models_tsv(stdout);
        let ids: Vec<&str> = models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(
            ids,
            vec![
                "gemini-3.8-flash-high",
                "gemini-3.1-pro-low",
                "claude-sonnet-4-6"
            ]
        );
        assert_eq!(models[0].name.as_deref(), Some("Gemini 3.8 Flash (High)"));
        assert_eq!(models[0].provider, "google");
        assert_eq!(models[2].provider, "anthropic");
    }

    // Issue #1530: a failed probe showed the stale 1.2.x list as authoritative,
    // which reset a stored Gemini 4 pick to the first fallback row.
    #[tokio::test]
    async fn failed_probe_falls_back_without_resetting_picks() {
        let catalog = agy_catalog("/nonexistent/ccgui-test/agy").await;
        assert!(!catalog.authoritative);
        assert!(!catalog.models.is_empty());
        assert!(catalog
            .models
            .iter()
            .all(|m| !m.id.starts_with("gemini-3.1-pro")));
    }

    #[test]
    fn ignores_blank_and_duplicate_rows() {
        let stdout = "\n\nid-a\tName A\nid-a\tName A again\n";
        let models = parse_agy_models_tsv(stdout);
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].id, "id-a");
    }

    #[test]
    fn channel_models_lead_with_model_then_extra_models() {
        let channel = serde_json::json!({
            "model": "gemini-4-neon",
            "extraModels": ["gemini-4-carbon", " gemini-4-neon ", "", "gemini-4-argon", 7],
        });
        assert_eq!(
            channel_model_ids(&channel),
            vec!["gemini-4-neon", "gemini-4-carbon", "gemini-4-argon"]
        );
        assert!(channel_model_ids(&serde_json::json!({})).is_empty());
    }
}
