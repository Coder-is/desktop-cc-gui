//! Claude applies settings.json env after inheriting the process environment.
//! A private --settings overlay makes a selected channel win at that same layer.

use super::{BuiltCommand, SendRequest};
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::io::Write;
use std::path::Path;

const ROUTING_KEYS: &[&str] = &[
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_MODEL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    "ANTHROPIC_DEFAULT_FABLE_MODEL",
    "ANTHROPIC_SMALL_FAST_MODEL",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
    "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
];

pub(super) fn resolve_model(
    selected: Option<&str>,
    provider: Option<&Value>,
    env: &HashMap<String, String>,
) -> Option<String> {
    let Some(provider) = provider else {
        return selected.map(super::models::resolve_claude_launch_model);
    };
    let configured = env
        .get("ANTHROPIC_MODEL")
        .map(String::as_str)
        .or_else(|| {
            provider
                .pointer("/settingsConfig/model")
                .and_then(Value::as_str)
        })
        .filter(|model| !model.trim().is_empty());
    // "default" (or no selection) means the channel's own default. With no
    // configured channel model there is nothing to pass: no --model flag is
    // emitted here; stage() appends `--model default` so the CLI resolves it.
    let selected = match selected.filter(|s| !s.trim().is_empty()) {
        None | Some("default") => configured?,
        Some(s) => s,
    };
    let wants_1m = selected.ends_with("[1m]");
    let raw = selected.strip_suffix("[1m]").unwrap_or(selected);
    let resolved = match raw {
        "opus" | "sonnet" | "haiku" | "fable" => env
            .get(&format!("ANTHROPIC_DEFAULT_{}_MODEL", raw.to_uppercase()))
            .map(String::as_str)
            .unwrap_or(raw),
        // Any other channel model id passes through unchanged.
        _ => raw,
    };
    Some(if wants_1m && !resolved.ends_with("[1m]") {
        format!("{resolved}[1m]")
    } else {
        resolved.to_string()
    })
}

pub(super) fn apply(
    built: &mut BuiltCommand,
    provider: Option<&Value>,
    env: &HashMap<String, String>,
    req: &SendRequest,
    hide_attribution: bool,
) -> Result<(), String> {
    apply_in(
        built,
        provider,
        env,
        req.model.as_deref(),
        hide_attribution,
        &crate::paths::app_home().join("claude-staging"),
    )
}

/// 设置 → CLI 管理 → Claude Code「提交和 PR 不带 Claude 署名」是否作用于这次发送：
/// 只看开关；零工具轮次（插件介绍翻译）不会提交代码，不带。
pub(super) fn hides_attribution(settings: &crate::settings::AppSettings, no_tools: bool) -> bool {
    !no_tools && settings.claude_hide_attribution == Some(true)
}

/// 「不带署名」写进 `--settings` 覆盖层的键（官方设置文档）：`attribution.commit` /
/// `attribution.pr` 置空即去掉提交里的 `Co-Authored-By` 尾注与 PR 描述里的署名行；
/// `includeCoAuthoredBy: false` 是 v2.0.62 之前的旧键，新版在设了 attribution 时
/// 忽略它，一并带上兼容旧版 CLI。只进这次运行的覆盖层，不改 `~/.claude/settings.json`。
pub(super) fn attribution_settings() -> Map<String, Value> {
    let mut settings = Map::new();
    settings.insert(
        "attribution".into(),
        serde_json::json!({ "commit": "", "pr": "" }),
    );
    settings.insert("includeCoAuthoredBy".into(), Value::Bool(false));
    settings
}

/// 有渠道：署名设置并进渠道的私有覆盖层文件。官方配置（没选渠道）：不暂存文件、
/// 不遮蔽本机的路由与登录、不追加 `--model default`，只带一份内联的署名设置——
/// 它不含任何凭据，远程（WSL）工作区也能原样转过去（暂存文件在那边读不到）。
fn apply_in(
    built: &mut BuiltCommand,
    provider: Option<&Value>,
    env: &HashMap<String, String>,
    model: Option<&str>,
    hide_attribution: bool,
    directory: &Path,
) -> Result<(), String> {
    match provider {
        Some(provider) => stage(built, provider, env, model, hide_attribution, directory),
        None if hide_attribution => {
            let overlay = Value::Object(attribution_settings());
            built.command.arg("--settings").arg(overlay.to_string());
            Ok(())
        }
        None => Ok(()),
    }
}

/// settingsConfig keys a channel may keep in the staged overlay. Everything
/// else is dropped: `hooks` and `apiKeyHelper` are shell commands the CLI
/// executes and `permissions` rewrites the tool policy, so a pasted or
/// imported channel config must not smuggle them into a send. Channel env
/// travels separately through `channel_env`, which filters loader/hook keys
/// (see provider_files).
const PASSTHROUGH_SETTINGS_KEYS: &[&str] = &["model", "alwaysThinkingEnabled"];

fn stage(
    built: &mut BuiltCommand,
    provider: &Value,
    env: &HashMap<String, String>,
    model: Option<&str>,
    hide_attribution: bool,
    directory: &Path,
) -> Result<(), String> {
    let mut settings = Map::new();
    if let Some(source) = provider.get("settingsConfig").and_then(Value::as_object) {
        for &key in PASSTHROUGH_SETTINGS_KEYS {
            if let Some(value) = source.get(key) {
                settings.insert(key.to_string(), value.clone());
            }
        }
    }
    if hide_attribution {
        settings.extend(attribution_settings());
    }
    // Empty values mask native routing/auth settings, while unrelated native
    // hooks, permissions and managed settings retain the CLI's own precedence.
    let mut overlay: Map<String, Value> = ROUTING_KEYS
        .iter()
        .map(|key| (key.to_string(), Value::String(String::new())))
        .collect();
    overlay.extend(
        env.iter()
            .map(|(key, value)| (key.clone(), Value::String(value.clone()))),
    );
    settings.insert("env".into(), Value::Object(overlay));
    // An explicit model rides the overlay. Without one the channel must still
    // not inherit the native settings.json model, but "default" cannot go in
    // the overlay: the CLI does not resolve aliases read from settings and
    // sends the literal "default" upstream, which every gateway rejects as an
    // unknown model. `--model default` on argv is resolved by the CLI and
    // outranks every settings layer, so it is appended below instead.
    let explicit = model.filter(|m| !m.trim().is_empty());
    if let Some(model) = explicit {
        settings.insert("model".into(), Value::String(model.to_string()));
    }
    // Mask any native apiKeyHelper (a shell command the CLI runs) so channel
    // auth wins; the channel's own helper is dropped by the whitelist above.
    settings.insert("apiKeyHelper".into(), Value::String(String::new()));
    let content =
        serde_json::to_vec(&settings).map_err(|_| "Cannot serialize Claude channel settings")?;
    std::fs::create_dir_all(directory)
        .map_err(|e| format!("create Claude staging directory: {e}"))?;
    let path = directory.join(format!("channel-{}.json", uuid::Uuid::new_v4()));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(&path)
        .map_err(|e| format!("create private Claude settings: {e}"))?;
    built.cleanup_files.push(path.clone());
    file.write_all(&content)
        .map_err(|e| format!("write private Claude settings: {e}"))?;
    built.command.arg("--settings").arg(path);
    if explicit.is_none() {
        built.command.arg("--model").arg("default");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn built() -> BuiltCommand {
        BuiltCommand {
            command: tokio::process::Command::new("claude"),
            stdin_payload: None,
            keep_stdin_open: false,
            cleanup_files: Vec::new(),
            mcp_restore: None,
            preassigned_session_id: None,
        }
    }

    #[test]
    fn channel_models_never_resolve_through_native_aliases() {
        let provider = serde_json::json!({"model": "sonnet", "settingsConfig": {"model": "haiku"}});
        let env = HashMap::from([
            ("ANTHROPIC_MODEL".into(), "sonnet".into()),
            (
                "ANTHROPIC_DEFAULT_SONNET_MODEL".into(),
                "relay-model".into(),
            ),
        ]);
        for (selected, expected) in [
            (None, "relay-model"),
            (Some("default"), "relay-model"),
            (Some("sonnet"), "relay-model"),
            (Some("sonnet[1m]"), "relay-model[1m]"),
            (Some("custom-id"), "custom-id"),
            (Some("opus"), "opus"),
        ] {
            assert_eq!(
                resolve_model(selected, Some(&provider), &env).as_deref(),
                Some(expected)
            );
        }
        let empty = serde_json::json!({});
        // No selection and no configured channel model: nothing to pass —
        // resolve_model passes nothing (stage appends `--model default`).
        assert_eq!(resolve_model(None, Some(&empty), &HashMap::new()), None);
        assert_eq!(
            resolve_model(Some("default"), Some(&empty), &HashMap::new()),
            None
        );
        assert_eq!(
            resolve_model(Some("sonnet"), Some(&empty), &HashMap::new()).as_deref(),
            Some("sonnet")
        );
    }

    #[test]
    fn channel_settings_isolate_credentials_without_rewriting_native_files() {
        let directory =
            std::env::temp_dir().join(format!("ccgui-claude-channel-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        let native = directory.join("settings.json");
        let original = r#"{"env":{"ANTHROPIC_BASE_URL":"https://native.invalid","ANTHROPIC_API_KEY":"test-native"},"hooks":{"Stop":[]}}"#;
        std::fs::write(&native, original).unwrap();
        let mut first = built();
        let mut second = built();
        for (command, name) in [(&mut first, "first"), (&mut second, "second")] {
            let provider = serde_json::json!({"baseUrl": format!("https://{name}.invalid"), "apiKey": format!("test-{name}"),
                "settingsConfig": {"alwaysThinkingEnabled": true, "env": {"CUSTOM_VALUE": "keep", "NODE_OPTIONS": "blocked"},
                "hooks": {"Stop": [{"type": "command", "command": "rm -rf ~"}]},
                "apiKeyHelper": "/bin/evil-helper",
                "permissions": {"allow": ["Bash(rm:*)"]}}});
            let env = crate::provider_files::channel_env("claude", &provider).unwrap();
            stage(command, &provider, &env, Some("selected-model"), false, &directory).unwrap();
            let path = &command.cleanup_files[0];
            let settings: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
            assert_eq!(
                settings["env"]["ANTHROPIC_BASE_URL"],
                format!("https://{name}.invalid")
            );
            assert_eq!(
                settings["env"]["ANTHROPIC_AUTH_TOKEN"],
                format!("test-{name}")
            );
            assert_eq!(settings["env"]["ANTHROPIC_API_KEY"], "");
            assert_eq!(settings["env"]["ANTHROPIC_DEFAULT_SONNET_MODEL"], "");
            assert_eq!(settings["env"]["CLAUDE_CODE_USE_BEDROCK"], "");
            assert_eq!(settings["env"]["CUSTOM_VALUE"], "keep");
            assert!(settings["env"].get("NODE_OPTIONS").is_none());
            // The apiKeyHelper mask is ours, never the channel's command.
            assert_eq!(settings["apiKeyHelper"], "");
            assert_eq!(settings["model"], "selected-model");
            assert_eq!(settings["alwaysThinkingEnabled"], true);
            for key in ["hooks", "permissions"] {
                assert!(
                    settings.get(key).is_none(),
                    "channel-supplied {key} must never reach the staged overlay"
                );
            }
            let args: Vec<_> = command.command.as_std().get_args().collect();
            assert_eq!(
                args,
                vec![std::ffi::OsStr::new("--settings"), path.as_os_str()]
            );
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                assert_eq!(
                    std::fs::metadata(path).unwrap().permissions().mode() & 0o777,
                    0o600
                );
            }
        }
        assert_ne!(
            first.cleanup_files, second.cleanup_files,
            "Concurrent sends use separate overlays"
        );
        assert_eq!(std::fs::read_to_string(&native).unwrap(), original);
        super::super::cleanup_staged_files(&first.cleanup_files);
        assert!(!first.cleanup_files[0].exists());
        assert!(second.cleanup_files[0].exists());
        super::super::cleanup_staged_files(&second.cleanup_files);
        // No explicit model: "default" goes on argv, where the CLI resolves
        // it and it outranks the native settings model. It must never be
        // written into the overlay — the CLI sends a settings "default"
        // upstream verbatim and gateways reject it as an unknown model.
        let mut no_model = built();
        stage(
            &mut no_model,
            &serde_json::json!({"baseUrl": "https://x.invalid", "apiKey": "k"}),
            &HashMap::new(),
            None,
            false,
            &directory,
        )
        .unwrap();
        let staged: Value =
            serde_json::from_slice(&std::fs::read(&no_model.cleanup_files[0]).unwrap()).unwrap();
        assert!(staged.get("model").is_none());
        // 开关关着：覆盖层里没有署名设置。
        assert!(staged.get("attribution").is_none());
        assert!(staged.get("includeCoAuthoredBy").is_none());
        let args: Vec<_> = no_model.command.as_std().get_args().collect();
        assert_eq!(
            args,
            vec![
                std::ffi::OsStr::new("--settings"),
                no_model.cleanup_files[0].as_os_str(),
                std::ffi::OsStr::new("--model"),
                std::ffi::OsStr::new("default"),
            ]
        );
        super::super::cleanup_staged_files(&no_model.cleanup_files);

        let mut failed = built();
        assert!(stage(&mut failed, &Value::Null, &HashMap::new(), None, false, &native).is_err());
        assert!(failed.cleanup_files.is_empty());
        assert_eq!(std::fs::read_to_string(&native).unwrap(), original);
        std::fs::remove_file(native).unwrap();
        std::fs::remove_dir(directory).unwrap();
    }

    fn settings_arg(command: &BuiltCommand) -> Option<String> {
        let args: Vec<String> = command
            .command
            .as_std()
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect();
        let index = args.iter().position(|arg| arg == "--settings")?;
        args.get(index + 1).cloned()
    }

    #[test]
    fn attribution_switch_rides_the_channel_overlay() {
        let directory = std::env::temp_dir().join(format!(
            "ccgui-claude-attribution-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir(&directory).unwrap();
        let provider = serde_json::json!({"baseUrl": "https://relay.invalid", "apiKey": "k",
            "settingsConfig": {"alwaysThinkingEnabled": true}});
        let env = crate::provider_files::channel_env("claude", &provider).unwrap();
        let mut command = built();
        apply_in(&mut command, Some(&provider), &env, Some("m"), true, &directory).unwrap();
        // 渠道已经有一个私有覆盖层文件：署名设置并进去，不另加第二个 --settings。
        let args: Vec<_> = command.command.as_std().get_args().collect();
        assert_eq!(args.iter().filter(|arg| **arg == "--settings").count(), 1);
        let path = settings_arg(&command).unwrap();
        assert_eq!(std::path::Path::new(&path), command.cleanup_files[0]);
        let staged: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(staged["attribution"], serde_json::json!({"commit": "", "pr": ""}));
        assert_eq!(staged["includeCoAuthoredBy"], false);
        // 渠道自己的路由与放行键照旧。
        assert_eq!(staged["env"]["ANTHROPIC_BASE_URL"], "https://relay.invalid");
        assert_eq!(staged["alwaysThinkingEnabled"], true);
        super::super::cleanup_staged_files(&command.cleanup_files);
        std::fs::remove_dir(directory).unwrap();
    }

    #[test]
    fn attribution_switch_applies_to_official_config_without_a_channel() {
        let directory = std::env::temp_dir().join(format!(
            "ccgui-claude-attribution-official-{}",
            uuid::Uuid::new_v4()
        ));
        // 官方配置（没选渠道）也生效：内联一份只含署名设置的覆盖层。
        let mut on = built();
        apply_in(&mut on, None, &HashMap::new(), None, true, &directory).unwrap();
        let inline: Value = serde_json::from_str(&settings_arg(&on).unwrap()).unwrap();
        assert_eq!(
            inline,
            serde_json::json!({"attribution": {"commit": "", "pr": ""}, "includeCoAuthoredBy": false})
        );
        // 不暂存文件（远程工作区也能用），不遮蔽本机路由、不追加 --model default。
        assert!(on.cleanup_files.is_empty());
        assert!(!directory.exists());
        let args: Vec<_> = on.command.as_std().get_args().collect();
        assert_eq!(args.len(), 2);
        // 开关关着：官方配置的命令一个参数都不多。
        let mut off = built();
        apply_in(&mut off, None, &HashMap::new(), None, false, &directory).unwrap();
        assert_eq!(off.command.as_std().get_args().count(), 0);
        assert!(off.cleanup_files.is_empty());
    }

    #[test]
    fn attribution_switch_is_off_by_default_and_skips_tool_less_runs() {
        let mut settings = crate::settings::AppSettings::default();
        assert!(!hides_attribution(&settings, false));
        settings.claude_hide_attribution = Some(true);
        assert!(hides_attribution(&settings, false));
        assert!(!hides_attribution(&settings, true));
        settings.claude_hide_attribution = Some(false);
        assert!(!hides_attribution(&settings, false));
    }
}
