//! 设置 → 工作区：查看、撤销 Claude Code 在各工作区记住的「始终允许」规则。
//!
//! 规则由 CLI 写在工作区 `.claude/settings.local.json` 的 `permissions.allow`
//! 数组里（对话里的「始终允许」也落在这里，见 `engine/claude.rs` 的
//! `always_allow`；在 CLI 终端里选「不再询问」同样写这里）。本模块只碰这一个
//! 数组：
//! - 只遍历已注册工作区，撤销请求里的工作区必须与登记的路径完全一致，不接受
//!   前端给的任意路径；不读用户级 `~/.claude/settings.json`；
//! - 撤销只删请求里点名的规则，其余键（deny / ask、hooks、MCP 审批列表等）
//!   原样保留，键序靠 serde_json 的 preserve_order；保留原文件的结尾换行、
//!   CRLF 与 BOM；
//! - 写前回读比对内容哈希，文件被外部改过就拒绝；与 MCP 启停共用
//!   `mcp::WRITE_LOCK`（同一个文件里还有 `enabledMcpjsonServers`），经
//!   `settings::atomic_write` 原子替换；
//! - 文件内容来自工作区，视为不可信：只当纯文本列出，不执行、不解析其他字段。

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// settings.local.json 超过这个大小就不读（正常只有几 KB）。
const MAX_SETTINGS_BYTES: u64 = 1024 * 1024;

/// 一个工作区的「始终允许」规则。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceAllowRules {
    /// 与工作区登记的路径原样一致；撤销时原样传回。
    pub workspace: String,
    /// `.claude/settings.local.json` 的完整路径（展示用）。
    pub path: String,
    pub exists: bool,
    pub rules: Vec<String>,
    /// 读取时的内容哈希；文件不存在时为空串。撤销时原样传回做冲突检测。
    pub version: String,
    /// 读取失败的原因码：too_large | not_file | read | encoding | format。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// 失败按原因码返回，界面据此本地化：conflict | not_found | format | invalid | internal。
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AllowRulesError {
    pub code: &'static str,
    pub message: String,
}

impl AllowRulesError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevokeAllowRulesRequest {
    pub workspace: String,
    pub rules: Vec<String>,
    pub version: String,
}

fn settings_path(workspace: &Path) -> PathBuf {
    workspace.join(".claude").join("settings.local.json")
}

fn content_hash(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

/// `permissions.allow` 里的字符串规则；没有这个数组时返回空表，类型不对返回 None。
fn allow_rules(root: &Value) -> Option<Vec<String>> {
    let Some(permissions) = root.get("permissions") else {
        return Some(Vec::new());
    };
    let Some(allow) = permissions.get("allow") else {
        return Some(Vec::new());
    };
    let list = allow.as_array()?;
    Some(
        list.iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect(),
    )
}

/// 读一个工作区的规则；任何失败都写进 `error`，不让一个坏文件拖垮整页。
pub fn read_workspace(workspace: &str) -> WorkspaceAllowRules {
    let path = settings_path(Path::new(workspace));
    let mut out = WorkspaceAllowRules {
        workspace: workspace.to_string(),
        path: path.to_string_lossy().into_owned(),
        exists: false,
        rules: Vec::new(),
        version: String::new(),
        error: None,
    };
    let meta = match std::fs::metadata(&path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return out,
        Err(_) => {
            out.error = Some("read".to_string());
            return out;
        }
    };
    out.exists = true;
    if !meta.is_file() {
        out.error = Some("not_file".to_string());
        return out;
    }
    if meta.len() > MAX_SETTINGS_BYTES {
        out.error = Some("too_large".to_string());
        return out;
    }
    let bytes = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(_) => {
            out.error = Some("read".to_string());
            return out;
        }
    };
    out.version = content_hash(&bytes);
    let Ok(text) = String::from_utf8(bytes) else {
        out.error = Some("encoding".to_string());
        return out;
    };
    let parsed = serde_json::from_str::<Value>(text.trim_start_matches('\u{feff}'));
    match parsed.ok().as_ref().and_then(allow_rules) {
        Some(rules) => out.rules = rules,
        None => out.error = Some("format".to_string()),
    }
    out
}

/// 把改过的 JSON 按原文件的习惯写回：两空格缩进（与 CLI 一致）、保留结尾换行、
/// CRLF 和 BOM。
fn render_like(root: &Value, original: &str) -> Result<String, AllowRulesError> {
    let mut text = serde_json::to_string_pretty(root)
        .map_err(|error| AllowRulesError::new("internal", error.to_string()))?;
    if original.ends_with('\n') {
        text.push('\n');
    }
    if original.contains("\r\n") {
        text = text.replace('\n', "\r\n");
    }
    if original.starts_with('\u{feff}') {
        text.insert(0, '\u{feff}');
    }
    Ok(text)
}

/// 从一个工作区的 `permissions.allow` 里删掉 `rules`（每条精确匹配，重复的一并删）。
/// 一条都没删到时报 not_found、不写文件。
pub fn revoke_in(
    workspace: &str,
    rules: &[String],
    expected_version: &str,
) -> Result<WorkspaceAllowRules, AllowRulesError> {
    if rules.is_empty() {
        return Err(AllowRulesError::new("invalid", "no rule to revoke"));
    }
    let path = settings_path(Path::new(workspace));
    let _guard = crate::mcp::WRITE_LOCK.lock();
    let bytes = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(AllowRulesError::new(
                "not_found",
                format!("{} does not exist", path.display()),
            ))
        }
        Err(error) => {
            return Err(AllowRulesError::new(
                "internal",
                format!("{}: {error}", path.display()),
            ))
        }
    };
    if content_hash(&bytes) != expected_version {
        return Err(AllowRulesError::new(
            "conflict",
            format!("{} changed on disk", path.display()),
        ));
    }
    let original = String::from_utf8(bytes)
        .map_err(|_| AllowRulesError::new("format", "settings.local.json is not UTF-8"))?;
    let mut root = serde_json::from_str::<Value>(original.trim_start_matches('\u{feff}'))
        .map_err(|error| AllowRulesError::new("format", error.to_string()))?;
    let allow = root
        .get_mut("permissions")
        .and_then(|permissions| permissions.get_mut("allow"))
        .and_then(Value::as_array_mut)
        .ok_or_else(|| AllowRulesError::new("not_found", "permissions.allow is missing"))?;
    let before = allow.len();
    allow.retain(|item| match item.as_str() {
        Some(rule) => !rules.iter().any(|wanted| wanted == rule),
        None => true,
    });
    if allow.len() == before {
        return Err(AllowRulesError::new("not_found", "rule not found"));
    }
    let text = render_like(&root, &original)?;
    crate::settings::atomic_write(&path, &text)
        .map_err(|error| AllowRulesError::new("internal", error))?;
    Ok(read_workspace(workspace))
}

/// 所有已注册工作区的规则（按路径排序、去重）。没有 settings.local.json 的工作区
/// 也列出（exists=false），界面只展示有规则或读取出错的。
#[tauri::command]
pub async fn claude_allow_rules_list(
    db: tauri::State<'_, Arc<crate::db::Db>>,
) -> Result<Vec<WorkspaceAllowRules>, AllowRulesError> {
    let db = Arc::clone(&db);
    tauri::async_runtime::spawn_blocking(move || -> Result<Vec<WorkspaceAllowRules>, AllowRulesError> {
        let mut workspaces = db
            .workspace_paths()
            .map_err(|error| AllowRulesError::new("internal", error))?;
        workspaces.sort();
        workspaces.dedup();
        Ok(workspaces.iter().map(|workspace| read_workspace(workspace)).collect())
    })
    .await
    .map_err(|error| AllowRulesError::new("internal", error.to_string()))?
}

/// 撤销一个工作区里的若干条规则；工作区必须是已注册的（路径完全一致）。
#[tauri::command]
pub async fn claude_allow_rules_revoke(
    db: tauri::State<'_, Arc<crate::db::Db>>,
    request: RevokeAllowRulesRequest,
) -> Result<WorkspaceAllowRules, AllowRulesError> {
    let db = Arc::clone(&db);
    tauri::async_runtime::spawn_blocking(move || -> Result<WorkspaceAllowRules, AllowRulesError> {
        let registered = db
            .workspace_paths()
            .map_err(|error| AllowRulesError::new("internal", error))?;
        if !registered.iter().any(|path| path == &request.workspace) {
            return Err(AllowRulesError::new("invalid", "not a registered workspace"));
        }
        revoke_in(&request.workspace, &request.rules, &request.version)
    })
    .await
    .map_err(|error| AllowRulesError::new("internal", error.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempWorkspace(PathBuf);
    impl TempWorkspace {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "ccgui-allow-rules-{}-{tag}",
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(path.join(".claude")).unwrap();
            Self(path)
        }
        fn workspace(&self) -> String {
            self.0.to_string_lossy().into_owned()
        }
        fn write(&self, text: &str) {
            std::fs::write(settings_path(&self.0), text).unwrap();
        }
        fn read(&self) -> String {
            std::fs::read_to_string(settings_path(&self.0)).unwrap()
        }
    }
    impl Drop for TempWorkspace {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    const SAMPLE: &str = "{\n  \"permissions\": {\n    \"allow\": [\n      \"Bash(git status:*)\",\n      \"Read\",\n      42,\n      \"Bash(git status:*)\"\n    ],\n    \"deny\": [\n      \"Bash(rm:*)\"\n    ]\n  },\n  \"enabledMcpjsonServers\": [\n    \"docs\"\n  ]\n}\n";

    #[test]
    fn missing_file_is_listed_as_absent() {
        let ws = TempWorkspace::new("missing");
        std::fs::remove_dir_all(ws.0.join(".claude")).unwrap();
        let listed = read_workspace(&ws.workspace());
        assert!(!listed.exists);
        assert!(listed.rules.is_empty());
        assert!(listed.version.is_empty());
        assert_eq!(listed.error, None);
    }

    #[test]
    fn lists_only_string_allow_rules() {
        let ws = TempWorkspace::new("list");
        ws.write(SAMPLE);
        let listed = read_workspace(&ws.workspace());
        assert!(listed.exists);
        assert_eq!(listed.error, None);
        assert_eq!(
            listed.rules,
            vec!["Bash(git status:*)", "Read", "Bash(git status:*)"]
        );
        assert_eq!(listed.version, content_hash(SAMPLE.as_bytes()));
    }

    #[test]
    fn no_permissions_means_no_rules_and_bad_shape_is_a_format_error() {
        let ws = TempWorkspace::new("shape");
        ws.write("{\"hooks\": {}}\n");
        let listed = read_workspace(&ws.workspace());
        assert!(listed.rules.is_empty());
        assert_eq!(listed.error, None);

        ws.write("{\"permissions\": {\"allow\": \"Read\"}}\n");
        assert_eq!(read_workspace(&ws.workspace()).error.as_deref(), Some("format"));

        ws.write("not json");
        assert_eq!(read_workspace(&ws.workspace()).error.as_deref(), Some("format"));
    }

    #[test]
    fn revoke_removes_only_the_named_rule_and_keeps_everything_else() {
        let ws = TempWorkspace::new("revoke");
        ws.write(SAMPLE);
        let version = read_workspace(&ws.workspace()).version;
        let after = revoke_in(&ws.workspace(), &["Bash(git status:*)".to_string()], &version)
            .expect("revoke");
        assert_eq!(after.rules, vec!["Read"]);
        let text = ws.read();
        assert!(text.ends_with('\n'));
        let root: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(root["permissions"]["allow"], serde_json::json!(["Read", 42]));
        assert_eq!(root["permissions"]["deny"], serde_json::json!(["Bash(rm:*)"]));
        assert_eq!(root["enabledMcpjsonServers"], serde_json::json!(["docs"]));
        // 键序不变：permissions 仍在 enabledMcpjsonServers 前面。
        assert!(text.find("\"permissions\"").unwrap() < text.find("\"enabledMcpjsonServers\"").unwrap());
    }

    #[test]
    fn revoke_several_rules_at_once() {
        let ws = TempWorkspace::new("revoke-all");
        ws.write(SAMPLE);
        let version = read_workspace(&ws.workspace()).version;
        let after = revoke_in(
            &ws.workspace(),
            &["Bash(git status:*)".to_string(), "Read".to_string()],
            &version,
        )
        .expect("revoke all");
        assert!(after.rules.is_empty());
        let root: Value = serde_json::from_str(&ws.read()).unwrap();
        assert_eq!(root["permissions"]["allow"], serde_json::json!([42]));
    }

    #[test]
    fn stale_version_or_unknown_rule_leaves_the_file_untouched() {
        let ws = TempWorkspace::new("conflict");
        ws.write(SAMPLE);
        let stale = revoke_in(&ws.workspace(), &["Read".to_string()], "not-the-hash").unwrap_err();
        assert_eq!(stale.code, "conflict");
        assert_eq!(ws.read(), SAMPLE);

        let version = read_workspace(&ws.workspace()).version;
        let unknown = revoke_in(&ws.workspace(), &["Write".to_string()], &version).unwrap_err();
        assert_eq!(unknown.code, "not_found");
        assert_eq!(ws.read(), SAMPLE);

        let empty = revoke_in(&ws.workspace(), &[], &version).unwrap_err();
        assert_eq!(empty.code, "invalid");
    }

    #[test]
    fn crlf_and_bom_survive_a_revoke() {
        let ws = TempWorkspace::new("crlf");
        let original = format!("\u{feff}{}", SAMPLE.replace('\n', "\r\n"));
        ws.write(&original);
        let version = read_workspace(&ws.workspace()).version;
        revoke_in(&ws.workspace(), &["Read".to_string()], &version).expect("revoke");
        let text = ws.read();
        assert!(text.starts_with('\u{feff}'));
        assert!(text.ends_with("\r\n"));
        assert!(!text.replace("\r\n", "").contains('\n'));
        assert_eq!(read_workspace(&ws.workspace()).rules, vec!["Bash(git status:*)", "Bash(git status:*)"]);
    }
}
