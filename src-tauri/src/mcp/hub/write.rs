//! 往 Claude Code / Codex 的用户级配置里新增或删除一条 MCP 服务。
//!
//! 「推荐 MCP」（catalog.rs）与「全部引擎」视图（同步 / 添加 / 移除）共用这几个函数：
//! - 每次都回读当前文件，只动目标那一条：JSON 用 serde_json 的 preserve_order 保留
//!   键序与其余内容，TOML 用 toml_edit 保留注释、空行与无关字段；
//! - 新增只新增不覆盖（同名已存在报 `conflict`），删除只删这一条；
//! - 检查全部通过后先做「首次改写备份」（`first_write_backup`），再经
//!   `settings::atomic_write` 原子替换；备份失败就不写；
//! - 不拿 `WRITE_LOCK`：调用方（命令层）持锁，这把锁不可重入。

use crate::mcp::config::read_text;
use crate::mcp::{parse_json, McpError};
use serde_json::{Map, Value};
use std::path::Path;
use toml_edit::DocumentMut;

/// 备份分组目录名（`config-backups/<group>/…`）。
const CLAUDE_GROUP: &str = "claude";
const CODEX_GROUP: &str = "codex";

fn backup(path: &Path, group: &str) -> Result<(), McpError> {
    crate::first_write_backup::backup_once(path, group).map_err(McpError::internal)
}

fn write_json(path: &Path, root: &Value) -> Result<(), McpError> {
    let mut text =
        serde_json::to_string_pretty(root).map_err(|error| McpError::internal(error.to_string()))?;
    text.push('\n');
    backup(path, CLAUDE_GROUP)?;
    crate::settings::atomic_write(path, &text).map_err(McpError::internal)
}

/// Claude 用户级 `~/.claude.json` 顶层 `mcpServers` 新增一条。文件不存在时不新建
/// （先让 CLI 自己创建），同名已存在报冲突、原条目不动。
pub(crate) fn insert_claude_server(path: &Path, name: &str, entry: Value) -> Result<(), McpError> {
    if !path.is_file() {
        return Err(McpError::not_found(format!(
            "{} does not exist; start Claude Code once so it creates its config",
            path.display()
        )));
    }
    let raw = read_text(path)?;
    let mut root = parse_json(&raw, &path.to_string_lossy())?;
    let object = root
        .as_object_mut()
        .ok_or_else(|| McpError::format("root of .claude.json is not an object; nothing written"))?;
    let servers = object
        .entry("mcpServers")
        .or_insert_with(|| Value::Object(Map::new()))
        .as_object_mut()
        .ok_or_else(|| McpError::format("mcpServers is not an object; nothing written"))?;
    if servers.contains_key(name) {
        return Err(McpError::conflict(format!(
            "an MCP server named \"{name}\" already exists; it was left unchanged"
        )));
    }
    servers.insert(name.to_string(), entry);
    write_json(path, &root)
}

/// 删除 Claude 用户级 `mcpServers` 里的这一条；其它键（含各项目的停用名单）不动。
pub(crate) fn remove_claude_server(path: &Path, name: &str) -> Result<(), McpError> {
    let raw = read_text(path)?;
    let mut root = parse_json(&raw, &path.to_string_lossy())?;
    let removed = root
        .get_mut("mcpServers")
        .and_then(Value::as_object_mut)
        .and_then(|servers| servers.shift_remove(name));
    if removed.is_none() {
        return Err(McpError::not_found(format!(
            "no MCP server named \"{name}\" in {}; nothing written",
            path.display()
        )));
    }
    write_json(path, &root)
}

fn codex_document(path: &Path) -> Result<DocumentMut, McpError> {
    let raw = if path.is_file() {
        read_text(path)?
    } else {
        String::new()
    };
    raw.parse::<DocumentMut>()
        .map_err(|error| McpError::format(format!("{}: invalid TOML: {error}", path.display())))
}

fn write_toml(path: &Path, document: &DocumentMut) -> Result<(), McpError> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| McpError::from_io(error, parent))?;
    }
    backup(path, CODEX_GROUP)?;
    crate::settings::atomic_write(path, &document.to_string()).map_err(McpError::internal)
}

/// Codex 用户级 `config.toml` 新增一张 `[mcp_servers.<name>]`；文件不存在就新建。
pub(crate) fn insert_codex_server(
    path: &Path,
    name: &str,
    table: toml_edit::Table,
) -> Result<(), McpError> {
    let mut document = codex_document(path)?;
    if !document.contains_key("mcp_servers") {
        let mut servers = toml_edit::Table::new();
        servers.set_implicit(true);
        document.insert("mcp_servers", toml_edit::Item::Table(servers));
    }
    let servers = document
        .get_mut("mcp_servers")
        .and_then(|item| item.as_table_like_mut())
        .ok_or_else(|| McpError::format("mcp_servers is not a table; nothing written"))?;
    if servers.contains_key(name) {
        return Err(McpError::conflict(format!(
            "an MCP server named \"{name}\" already exists; it was left unchanged"
        )));
    }
    servers.insert(name, toml_edit::Item::Table(table));
    write_toml(path, &document)
}

/// 删除 Codex `[mcp_servers.<name>]` 这一张表（连同它的子表）；注释、其余服务与
/// 其它配置不动。
pub(crate) fn remove_codex_server(path: &Path, name: &str) -> Result<(), McpError> {
    if !path.is_file() {
        return Err(McpError::not_found(format!("{} does not exist", path.display())));
    }
    let mut document = codex_document(path)?;
    let removed = document
        .get_mut("mcp_servers")
        .and_then(|item| item.as_table_like_mut())
        .and_then(|servers| servers.remove(name));
    if removed.is_none() {
        return Err(McpError::not_found(format!(
            "no MCP server named \"{name}\" in {}; nothing written",
            path.display()
        )));
    }
    write_toml(path, &document)
}
