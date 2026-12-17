//! 「全部引擎」视图的单元测试：JSON ↔ TOML 转换、写入保留其余内容（含 TOML 注释）、
//! 首次备份、只删目标条目、确认后定义变化即拒绝。全部用临时文件，不读写真实配置。

use super::spec::{self, Transport, MASK};
use super::*;
use std::path::{Path, PathBuf};

struct Scratch(PathBuf);
impl Scratch {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "ccgui-mcp-hub-{}-{tag}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).unwrap();
        Self(path)
    }
    fn paths(&self) -> HubPaths {
        HubPaths {
            claude: self.0.join(".claude.json"),
            codex: self.0.join("codex").join("config.toml"),
            others: false,
        }
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn write(path: &Path, text: &str) {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).unwrap();
    }
    std::fs::write(path, text).unwrap();
}

fn read(path: &Path) -> String {
    std::fs::read_to_string(path).unwrap()
}

fn json_object(text: &str) -> serde_json::Map<String, Value> {
    serde_json::from_str::<Value>(text)
        .unwrap()
        .as_object()
        .unwrap()
        .clone()
}

fn toml_spec(text: &str, name: &str) -> ServerSpec {
    let document = text.parse::<DocumentMut>().unwrap();
    let table = document["mcp_servers"][name].as_table_like().unwrap();
    spec::parse_toml_entry(table).unwrap()
}

fn cleanup_backup(path: &Path, group: &str) {
    let backup = crate::first_write_backup::backup_path(path, group);
    for extension in ["orig", "absent", "path"] {
        let _ = std::fs::remove_file(backup.with_extension(extension));
    }
}

const CLAUDE_FILE: &str = r#"{
  "numStartups": 3,
  "mcpServers": {
    "alpha": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "alpha-mcp@1.2.3"],
      "env": { "API_KEY": "sk-secret-value", "HOME_DIR": "${HOME}" }
    },
    "remote": {
      "type": "sse",
      "url": "https://user:pw@example.com/sse?token=abc&x=1",
      "headers": { "Authorization": "Bearer secret-token" }
    }
  },
  "projects": {}
}
"#;

const CODEX_FILE: &str = "# my codex settings\nmodel = \"gpt-5\" # keep this comment\n\n[mcp_servers.docs]\ncommand = \"docs-mcp\" # inline note\nargs = [\"--port\", \"0\"]\n\n# trailing section\n[profiles.fast]\nmodel = \"gpt-5-mini\"\n";

fn sync_request(name: &str, from: &str) -> McpHubPlanRequest {
    McpHubPlanRequest {
        name: name.to_string(),
        from_source: Some(from.to_string()),
        draft: None,
    }
}

fn apply_request(plan: &McpHubPlan, targets: &[&str]) -> McpHubApplyRequest {
    McpHubApplyRequest {
        name: plan.name.clone(),
        from_source: plan.from_source.clone(),
        draft: None,
        spec_fingerprint: plan.spec_fingerprint.clone(),
        targets: targets.iter().map(|target| target.to_string()).collect(),
    }
}

fn target<'a>(plan: &'a McpHubPlan, source: &str) -> &'a McpHubPlanTarget {
    plan.targets.iter().find(|target| target.source == source).unwrap()
}

// ===== 转换 =====

#[test]
fn claude_stdio_entry_round_trips_through_codex_toml() {
    let object = json_object(
        r#"{"type":"stdio","command":"npx","args":["-y","pkg@1"],"env":{"API_KEY":"secret","PORT":3000},"timeout":600000}"#,
    );
    let parsed = spec::parse_json_entry(&object, CLAUDE_FIELDS, false).unwrap();
    assert_eq!(parsed.transport, Transport::Stdio);
    assert_eq!(parsed.args, vec!["-y", "pkg@1"]);
    // 数字值按文本收下；Claude 专有的 timeout 记为目标承载不了的字段。
    assert!(parsed.env.contains(&("PORT".to_string(), "3000".to_string())));
    assert_eq!(parsed.extras, vec!["timeout"]);

    let table = spec::to_codex_table(&parsed, false).unwrap();
    let mut document = DocumentMut::new();
    let mut servers = toml_edit::Table::new();
    servers.set_implicit(true);
    servers.insert("alpha", toml_edit::Item::Table(table));
    document.insert("mcp_servers", toml_edit::Item::Table(servers));
    let text = document.to_string();
    // Codex 没有 type 字段：由 command 推断 stdio。
    assert!(!text.contains("type"), "{text}");
    assert!(text.contains("command = \"npx\""), "{text}");
    let back = toml_spec(&text, "alpha");
    assert_eq!(back.fingerprint(), parsed.fingerprint());
}

#[test]
fn codex_http_entry_maps_http_headers_and_lists_codex_only_fields() {
    let text = "[mcp_servers.search]\nurl = \"https://mcp.example.com/mcp\"\nhttp_headers = { \"X-Api-Key\" = \"k-123\" }\nstartup_timeout_sec = 20\nbearer_token_env_var = \"SEARCH_TOKEN\"\nenabled = false\n";
    let parsed = toml_spec(text, "search");
    assert_eq!(parsed.transport, Transport::Http);
    assert_eq!(
        parsed.headers,
        vec![("X-Api-Key".to_string(), "k-123".to_string())]
    );
    assert_eq!(
        parsed.extras,
        vec!["startup_timeout_sec", "bearer_token_env_var", "enabled"]
    );
    let claude = spec::to_claude_json(&parsed, false);
    assert_eq!(
        claude,
        serde_json::json!({
            "type": "http",
            "url": "https://mcp.example.com/mcp",
            "headers": { "X-Api-Key": "k-123" }
        })
    );
    // Claude 不认 cwd：从带 cwd 的 Codex stdio 条目转换时列为丢弃字段。
    let stdio = toml_spec(
        "[mcp_servers.local]\ncommand = \"srv\"\ncwd = \"/tmp/w\"\n",
        "local",
    );
    assert_eq!(spec::dropped_for("claude", &stdio), vec!["cwd"]);
    assert!(spec::dropped_for("codex", &stdio).is_empty());
    assert!(!spec::to_claude_json(&stdio, false)
        .as_object()
        .unwrap()
        .contains_key("cwd"));
}

#[test]
fn sse_and_ws_have_no_codex_form() {
    let object = json_object(r#"{"type":"sse","url":"https://x/sse"}"#);
    let sse = spec::parse_json_entry(&object, CLAUDE_FIELDS, false).unwrap();
    assert_eq!(sse.transport, Transport::Sse);
    assert!(spec::to_codex_table(&sse, false).is_err());
    assert!(!spec::engine_supports("codex", Transport::Sse));
    assert!(!spec::engine_supports("codex", Transport::Ws));
    assert!(spec::engine_supports("claude", Transport::Sse));
    // 不认识的 type 不猜。
    let odd = json_object(r#"{"type":"carrier-pigeon","url":"https://x"}"#);
    assert_eq!(
        spec::parse_json_entry(&odd, CLAUDE_FIELDS, false).unwrap_err(),
        spec::INVALID_TRANSPORT
    );
}

#[test]
fn opencode_array_commands_and_environment_are_understood() {
    let object = json_object(
        r#"{"type":"local","command":["npx","-y","oc-mcp"],"environment":{"TOKEN":"t"},"enabled":true}"#,
    );
    let parsed =
        spec::parse_json_entry(&object, crate::mcp::sources::OPENCODE_FIELDS, true).unwrap();
    assert_eq!(parsed.transport, Transport::Stdio);
    assert_eq!(parsed.command.as_deref(), Some("npx"));
    assert_eq!(parsed.args, vec!["-y", "oc-mcp"]);
    assert_eq!(parsed.env, vec![("TOKEN".to_string(), "t".to_string())]);
    assert_eq!(parsed.extras, vec!["enabled"]);
}

#[test]
fn masking_keeps_variable_references_but_hides_values() {
    assert_eq!(spec::mask_value("sk-secret"), (MASK.to_string(), true));
    assert_eq!(spec::mask_value("${HOME}"), ("${HOME}".to_string(), false));
    assert_eq!(spec::mask_value("{env:TOKEN}"), ("{env:TOKEN}".to_string(), false));
    // 引用和字面量混在一起：仍按密钥处理。
    assert!(spec::mask_value("Bearer ${TOKEN}").1);
}

// ===== 清单 =====

#[test]
fn list_merges_user_entries_by_name_and_marks_consistency() {
    let scratch = Scratch::new("list");
    let paths = scratch.paths();
    write(&paths.claude, CLAUDE_FILE);
    write(
        &paths.codex,
        "[mcp_servers.alpha]\ncommand = \"npx\"\nargs = [\"-y\", \"alpha-mcp@1.2.3\"]\nenv = { API_KEY = \"sk-secret-value\", HOME_DIR = \"${HOME}\" }\n\n[mcp_servers.beta]\ncommand = \"beta\"\n",
    );
    let list = list_at(&paths);
    let names: Vec<&str> = list.servers.iter().map(|server| server.name.as_str()).collect();
    assert_eq!(names, vec!["alpha", "beta", "remote"]);
    let alpha = &list.servers[0];
    assert_eq!(alpha.presences.len(), 2);
    assert!(alpha.consistent, "same definition in both engines");
    assert_eq!(alpha.presences[0].env_keys, vec!["API_KEY", "HOME_DIR"]);
    let remote = list.servers.iter().find(|server| server.name == "remote").unwrap();
    // 地址脱敏，凭据不出后端。
    let url = remote.presences[0].url.as_deref().unwrap();
    assert!(!url.contains("pw") && !url.contains("abc"), "{url}");
    let serialized = serde_json::to_string(&list).unwrap();
    assert!(!serialized.contains("sk-secret-value"), "{serialized}");
    assert!(!serialized.contains("secret-token"), "{serialized}");
    assert!(list.targets.iter().all(|target| target.writable));
}

// ===== 同步 =====

#[test]
fn sync_to_codex_keeps_comments_and_other_servers_and_backs_up_once() {
    let scratch = Scratch::new("sync-codex");
    let paths = scratch.paths();
    write(&paths.claude, CLAUDE_FILE);
    write(&paths.codex, CODEX_FILE);

    let plan = plan_at(&paths, &sync_request("alpha", SOURCE_CLAUDE_USER)).unwrap();
    assert_eq!(plan.from_engine.as_deref(), Some("claude"));
    assert_eq!(target(&plan, SOURCE_CLAUDE_USER).status, "is_source");
    let codex = target(&plan, SOURCE_CODEX_USER);
    assert_eq!(codex.status, "available");
    // 确认框：完整命令与参数，env 值打码（变量引用照常显示）。
    assert_eq!(plan.command.as_deref(), Some("npx"));
    assert_eq!(plan.args, vec!["-y", "alpha-mcp@1.2.3"]);
    let key = plan.env.iter().find(|item| item.key == "API_KEY").unwrap();
    assert!(key.masked && key.value == MASK);
    let home = plan.env.iter().find(|item| item.key == "HOME_DIR").unwrap();
    assert!(!home.masked && home.value == "${HOME}");
    assert!(plan.has_var_refs);
    let snippet = codex.snippet.as_deref().unwrap();
    assert!(snippet.contains("[mcp_servers.alpha]"), "{snippet}");
    assert!(!snippet.contains("sk-secret-value"), "{snippet}");
    assert!(!serde_json::to_string(&plan).unwrap().contains("sk-secret-value"));

    let result = apply_at(&paths, &apply_request(&plan, &[SOURCE_CODEX_USER])).unwrap();
    assert!(result.results.iter().all(|outcome| outcome.ok), "{:?}", result.results);
    let text = read(&paths.codex);
    assert!(text.starts_with("# my codex settings\nmodel = \"gpt-5\" # keep this comment\n"), "{text}");
    assert!(text.contains("command = \"docs-mcp\" # inline note"), "{text}");
    assert!(text.contains("# trailing section\n[profiles.fast]"), "{text}");
    let written = toml_spec(&text, "alpha");
    assert_eq!(written.args, vec!["-y", "alpha-mcp@1.2.3"]);
    assert!(written
        .env
        .contains(&("API_KEY".to_string(), "sk-secret-value".to_string())));

    // 第一次改写前的原样留在备份里；再写一次也不覆盖它。
    let backup = crate::first_write_backup::backup_path(&paths.codex, "codex");
    assert_eq!(read(&backup), CODEX_FILE);
    let plan = plan_at(&paths, &sync_request("remote", SOURCE_CLAUDE_USER)).unwrap();
    assert_eq!(target(&plan, SOURCE_CODEX_USER).status, "unsupported_transport");
    let again = plan_at(&paths, &sync_request("alpha", SOURCE_CLAUDE_USER)).unwrap();
    assert_eq!(target(&again, SOURCE_CODEX_USER).status, "same");
    assert_eq!(read(&backup), CODEX_FILE);
    cleanup_backup(&paths.codex, "codex");
}

#[test]
fn sync_to_claude_keeps_key_order_and_unrelated_keys() {
    let scratch = Scratch::new("sync-claude");
    let paths = scratch.paths();
    write(&paths.claude, CLAUDE_FILE);
    write(&paths.codex, CODEX_FILE);
    let plan = plan_at(&paths, &sync_request("docs", SOURCE_CODEX_USER)).unwrap();
    let claude = target(&plan, SOURCE_CLAUDE_USER);
    assert_eq!(claude.status, "available");
    apply_at(&paths, &apply_request(&plan, &[SOURCE_CLAUDE_USER])).unwrap();
    let root: Value = serde_json::from_str(&read(&paths.claude)).unwrap();
    let order: Vec<&String> = root.as_object().unwrap().keys().collect();
    assert_eq!(order, vec!["numStartups", "mcpServers", "projects"]);
    assert_eq!(
        root["mcpServers"]["docs"],
        serde_json::json!({"type": "stdio", "command": "docs-mcp", "args": ["--port", "0"], "env": {}})
    );
    assert_eq!(root["mcpServers"]["alpha"]["env"]["API_KEY"], "sk-secret-value");
    let backup = crate::first_write_backup::backup_path(&paths.claude, "claude");
    assert_eq!(read(&backup), CLAUDE_FILE);
    cleanup_backup(&paths.claude, "claude");
}

#[test]
fn a_definition_changed_after_confirmation_is_not_written() {
    let scratch = Scratch::new("stale");
    let paths = scratch.paths();
    write(&paths.claude, CLAUDE_FILE);
    write(&paths.codex, CODEX_FILE);
    let plan = plan_at(&paths, &sync_request("alpha", SOURCE_CLAUDE_USER)).unwrap();
    // 确认框打开期间，源条目的参数被改了。
    write(&paths.claude, &CLAUDE_FILE.replace("alpha-mcp@1.2.3", "alpha-mcp@9.9.9"));
    let error = apply_at(&paths, &apply_request(&plan, &[SOURCE_CODEX_USER])).unwrap_err();
    assert_eq!(error.code, "conflict");
    assert_eq!(read(&paths.codex), CODEX_FILE);
}

#[test]
fn an_existing_name_is_never_overwritten() {
    let scratch = Scratch::new("conflict");
    let paths = scratch.paths();
    write(&paths.claude, CLAUDE_FILE);
    let codex = "[mcp_servers.alpha]\ncommand = \"something-else\"\n";
    write(&paths.codex, codex);
    let plan = plan_at(&paths, &sync_request("alpha", SOURCE_CLAUDE_USER)).unwrap();
    assert_eq!(target(&plan, SOURCE_CODEX_USER).status, "conflict");
    assert!(target(&plan, SOURCE_CODEX_USER).snippet.is_none());
    let error = apply_at(&paths, &apply_request(&plan, &[SOURCE_CODEX_USER])).unwrap_err();
    assert_eq!(error.code, "conflict");
    assert_eq!(read(&paths.codex), codex);
}

#[test]
fn workspace_sources_are_never_sync_sources() {
    let scratch = Scratch::new("workspace");
    let paths = scratch.paths();
    write(&paths.claude, CLAUDE_FILE);
    for source in ["claude_project", "codex_project", "kimi_project", "omp_project", "bogus"] {
        let error = plan_at(&paths, &sync_request("alpha", source)).unwrap_err();
        assert_eq!(error.code, "invalid_input", "{source}");
    }
}

#[test]
fn claude_target_needs_an_existing_config() {
    let scratch = Scratch::new("missing");
    let paths = scratch.paths();
    let draft = McpHubDraft {
        transport: "stdio".into(),
        command: Some("uvx".into()),
        args: vec!["mcp-server-git".into()],
        env: Vec::new(),
        url: None,
        headers: Vec::new(),
    };
    let plan = plan_at(
        &paths,
        &McpHubPlanRequest {
            name: "git".into(),
            from_source: None,
            draft: Some(draft.clone()),
        },
    )
    .unwrap();
    assert_eq!(target(&plan, SOURCE_CLAUDE_USER).status, "missing_config");
    // Codex 的 config.toml 不存在时新建。
    assert_eq!(target(&plan, SOURCE_CODEX_USER).status, "available");
    let result = apply_at(
        &paths,
        &McpHubApplyRequest {
            name: "git".into(),
            from_source: None,
            draft: Some(draft),
            spec_fingerprint: plan.spec_fingerprint.clone(),
            targets: vec![SOURCE_CODEX_USER.into()],
        },
    )
    .unwrap();
    assert!(result.results[0].ok);
    assert!(read(&paths.codex).contains("[mcp_servers.git]"));
    assert!(!paths.claude.exists());
    // 原本不存在：留下「本应用新建」的标记，不伪造原件。
    assert!(crate::first_write_backup::absent_marker(&paths.codex, "codex").exists());
    cleanup_backup(&paths.codex, "codex");
}

#[test]
fn add_writes_one_definition_to_both_engines() {
    let scratch = Scratch::new("add");
    let paths = scratch.paths();
    write(&paths.claude, "{\n  \"mcpServers\": {}\n}\n");
    let draft = McpHubDraft {
        transport: "http".into(),
        command: None,
        args: Vec::new(),
        env: Vec::new(),
        url: Some("https://mcp.example.com/mcp".into()),
        headers: vec![McpHubPair {
            key: "Authorization".into(),
            value: "Bearer abc".into(),
        }],
    };
    let request = McpHubPlanRequest {
        name: "example".into(),
        from_source: None,
        draft: Some(draft.clone()),
    };
    let plan = plan_at(&paths, &request).unwrap();
    assert_eq!(plan.headers[0].value, MASK);
    let result = apply_at(
        &paths,
        &McpHubApplyRequest {
            name: "example".into(),
            from_source: None,
            draft: Some(draft),
            spec_fingerprint: plan.spec_fingerprint.clone(),
            targets: vec![SOURCE_CLAUDE_USER.into(), SOURCE_CODEX_USER.into()],
        },
    )
    .unwrap();
    assert_eq!(result.results.len(), 2);
    assert!(result.results.iter().all(|outcome| outcome.ok));
    let root: Value = serde_json::from_str(&read(&paths.claude)).unwrap();
    assert_eq!(root["mcpServers"]["example"]["headers"]["Authorization"], "Bearer abc");
    let codex = toml_spec(&read(&paths.codex), "example");
    assert_eq!(codex.url.as_deref(), Some("https://mcp.example.com/mcp"));
    assert_eq!(
        codex.headers,
        vec![("Authorization".to_string(), "Bearer abc".to_string())]
    );
    cleanup_backup(&paths.claude, "claude");
    cleanup_backup(&paths.codex, "codex");
}

#[test]
fn drafts_are_validated() {
    let scratch = Scratch::new("validate");
    let paths = scratch.paths();
    let plan = |name: &str, draft: McpHubDraft| {
        plan_at(
            &paths,
            &McpHubPlanRequest {
                name: name.into(),
                from_source: None,
                draft: Some(draft),
            },
        )
    };
    let stdio = |command: Option<&str>, env: Vec<McpHubPair>| McpHubDraft {
        transport: "stdio".into(),
        command: command.map(str::to_string),
        args: Vec::new(),
        env,
        url: None,
        headers: Vec::new(),
    };
    let pair = |key: &str, value: &str| McpHubPair {
        key: key.into(),
        value: value.into(),
    };
    assert_eq!(plan("bad name", stdio(Some("x"), vec![])).unwrap_err().code, "invalid_input");
    assert_eq!(plan("../x", stdio(Some("x"), vec![])).unwrap_err().code, "invalid_input");
    assert_eq!(plan("a.b", stdio(Some("x"), vec![])).unwrap_err().code, "invalid_input");
    assert!(plan("my_server-2", stdio(Some("x"), vec![])).is_ok());
    assert_eq!(plan("ok", stdio(None, vec![])).unwrap_err().code, "invalid_input");
    assert_eq!(
        plan("ok", stdio(Some("x"), vec![pair("A B", "1")])).unwrap_err().code,
        "invalid_input"
    );
    assert_eq!(
        plan("ok", stdio(Some("x"), vec![pair("A", "1\nB=2")])).unwrap_err().code,
        "invalid_input"
    );
    assert_eq!(
        plan("ok", stdio(Some("x"), vec![pair("A", "1"), pair("A", "2")])).unwrap_err().code,
        "invalid_input"
    );
    let remote = |url: &str| McpHubDraft {
        transport: "sse".into(),
        command: None,
        args: Vec::new(),
        env: Vec::new(),
        url: Some(url.into()),
        headers: Vec::new(),
    };
    assert_eq!(plan("ok", remote("file:///etc/passwd")).unwrap_err().code, "invalid_input");
    assert_eq!(plan("ok", remote("not a url")).unwrap_err().code, "invalid_input");
    assert!(plan("ok", remote("https://x.example/sse")).is_ok());
}

// ===== 移除 =====

#[test]
fn remove_deletes_only_the_target_codex_table_and_keeps_comments() {
    let scratch = Scratch::new("remove-codex");
    let paths = scratch.paths();
    let original = "# header comment\nmodel = \"gpt-5\"\n\n[mcp_servers.alpha]\ncommand = \"a\"\n\n[mcp_servers.alpha.env]\nTOKEN = \"t\"\n\n# beta stays\n[mcp_servers.beta]\ncommand = \"b\" # beta note\n";
    write(&paths.codex, original);
    let list = list_at(&paths);
    let alpha = list.servers.iter().find(|server| server.name == "alpha").unwrap();
    let presence = &alpha.presences[0];
    assert!(presence.removable);
    remove_at(
        &paths,
        &McpHubRemoveRequest {
            source: SOURCE_CODEX_USER.into(),
            name: "alpha".into(),
            fingerprint: presence.fingerprint.clone(),
        },
    )
    .unwrap();
    let text = read(&paths.codex);
    assert!(text.starts_with("# header comment\nmodel = \"gpt-5\"\n"), "{text}");
    assert!(!text.contains("alpha"), "{text}");
    assert!(!text.contains("TOKEN"), "{text}");
    assert!(text.contains("# beta stays\n[mcp_servers.beta]\ncommand = \"b\" # beta note"), "{text}");
    assert_eq!(
        read(&crate::first_write_backup::backup_path(&paths.codex, "codex")),
        original
    );
    // 已经不在了：not_found，不写。
    let error = remove_at(
        &paths,
        &McpHubRemoveRequest {
            source: SOURCE_CODEX_USER.into(),
            name: "alpha".into(),
            fingerprint: presence.fingerprint.clone(),
        },
    )
    .unwrap_err();
    assert_eq!(error.code, "not_found");
    cleanup_backup(&paths.codex, "codex");
}

#[test]
fn remove_deletes_only_the_target_claude_entry() {
    let scratch = Scratch::new("remove-claude");
    let paths = scratch.paths();
    write(&paths.claude, CLAUDE_FILE);
    let list = list_at(&paths);
    let alpha = &list.servers.iter().find(|server| server.name == "alpha").unwrap().presences[0];
    remove_at(
        &paths,
        &McpHubRemoveRequest {
            source: SOURCE_CLAUDE_USER.into(),
            name: "alpha".into(),
            fingerprint: alpha.fingerprint.clone(),
        },
    )
    .unwrap();
    let root: Value = serde_json::from_str(&read(&paths.claude)).unwrap();
    let order: Vec<&String> = root.as_object().unwrap().keys().collect();
    assert_eq!(order, vec!["numStartups", "mcpServers", "projects"]);
    assert!(root["mcpServers"].get("alpha").is_none());
    assert!(root["mcpServers"]["remote"].is_object());
    cleanup_backup(&paths.claude, "claude");
}

#[test]
fn remove_refuses_a_changed_entry_and_readonly_sources() {
    let scratch = Scratch::new("remove-guard");
    let paths = scratch.paths();
    write(&paths.claude, CLAUDE_FILE);
    let list = list_at(&paths);
    let alpha = &list.servers.iter().find(|server| server.name == "alpha").unwrap().presences[0];
    // 列表读完之后这一条被别处改了：拒绝删除。
    let changed = CLAUDE_FILE.replace("\"npx\"", "\"bunx\"");
    write(&paths.claude, &changed);
    let error = remove_at(
        &paths,
        &McpHubRemoveRequest {
            source: SOURCE_CLAUDE_USER.into(),
            name: "alpha".into(),
            fingerprint: alpha.fingerprint.clone(),
        },
    )
    .unwrap_err();
    assert_eq!(error.code, "conflict");
    assert_eq!(read(&paths.claude), changed);
    // 文件里别的地方变了（CLI 自己会频繁改 ~/.claude.json）不算冲突。
    write(&paths.claude, &CLAUDE_FILE.replace("\"numStartups\": 3", "\"numStartups\": 4"));
    remove_at(
        &paths,
        &McpHubRemoveRequest {
            source: SOURCE_CLAUDE_USER.into(),
            name: "alpha".into(),
            fingerprint: alpha.fingerprint.clone(),
        },
    )
    .unwrap();
    for source in ["kimi_user", "claude_project", "codex_project"] {
        let error = remove_at(
            &paths,
            &McpHubRemoveRequest {
                source: source.into(),
                name: "alpha".into(),
                fingerprint: None,
            },
        )
        .unwrap_err();
        assert_eq!(error.code, "readonly", "{source}");
    }
    cleanup_backup(&paths.claude, "claude");
}
