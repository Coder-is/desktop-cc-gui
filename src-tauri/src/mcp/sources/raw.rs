//! 「全部引擎」视图读用户级来源的原始定义（未脱敏，只在后端使用）。
//!
//! 只覆盖声明表里的用户级来源（Kimi / Grok / OMP / OpenCode / Antigravity / Qoder /
//! CodeBuddy）；Claude / Codex 的用户级文件由 `hub` 直接读。dsh 的 profile 是插件
//! 配置，不是 MCP 服务表，不在其中。

use super::read::{is_jsonc, parse_jsonc};
use super::{candidate_paths, first_existing, SOURCES};
use crate::mcp::config::read_text;
use crate::mcp::hub::spec::{parse_json_entry, parse_toml_entry, ServerSpec};
use crate::mcp::{parse_json, McpError};
use serde_json::Value;
use std::path::PathBuf;
use toml_edit::DocumentMut;

/// 一个来源文件里的服务：名字 → 解析结果（失败给原因码）。
pub(in crate::mcp) type RawServers = Vec<(String, Result<ServerSpec, &'static str>)>;

pub(in crate::mcp) struct UserSourceRead {
    pub(in crate::mcp) path: PathBuf,
    pub(in crate::mcp) exists: bool,
    pub(in crate::mcp) servers: RawServers,
}

/// 声明表里的用户级来源：(来源 id, 引擎 id)。
pub(in crate::mcp) fn user_source_ids() -> Vec<(&'static str, &'static str)> {
    SOURCES
        .iter()
        .filter(|source| source.scope == "user" && source.format != "yaml")
        .map(|source| (source.id, source.engine))
        .collect()
}

/// 读一个声明表用户级来源的全部服务（第一个存在的候选文件生效；都不存在即空）。
pub(in crate::mcp) fn read_user_servers(id: &str) -> Result<UserSourceRead, McpError> {
    let source = SOURCES
        .iter()
        .find(|source| source.id == id && source.scope == "user" && source.format != "yaml")
        .ok_or_else(|| McpError::invalid("unknown user-level MCP source"))?;
    let candidates = candidate_paths(id, None);
    let Some(path) = first_existing(candidates.clone()) else {
        return Ok(UserSourceRead {
            path: candidates.into_iter().next().unwrap_or_default(),
            exists: false,
            servers: Vec::new(),
        });
    };
    let raw = read_text(&path)?;
    let mut servers = Vec::new();
    if source.format == "toml" {
        let document = raw.parse::<DocumentMut>().map_err(|error| {
            McpError::format(format!("{}: invalid TOML: {error}", path.display()))
        })?;
        if let Some(table) = document
            .get(source.servers_key)
            .and_then(|item| item.as_table_like())
        {
            for (name, item) in table.iter() {
                let name = name.trim();
                let Some(entry) = item.as_table_like() else {
                    continue;
                };
                if !name.is_empty() {
                    servers.push((name.to_string(), parse_toml_entry(entry)));
                }
            }
        }
    } else {
        let label = path.to_string_lossy().into_owned();
        let root = if is_jsonc(&path) {
            parse_jsonc(&raw, &label)?
        } else {
            parse_json(&raw, &label)?
        };
        if let Some(map) = root.get(source.servers_key).and_then(Value::as_object) {
            for (name, value) in map {
                let name = name.trim();
                let Some(object) = value.as_object() else {
                    continue;
                };
                if !name.is_empty() {
                    servers.push((
                        name.to_string(),
                        parse_json_entry(object, source.fields, source.command_is_array),
                    ));
                }
            }
        }
    }
    Ok(UserSourceRead {
        path,
        exists: true,
        servers,
    })
}
