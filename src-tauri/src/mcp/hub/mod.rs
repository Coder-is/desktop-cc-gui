//! 设置 → MCP 的「全部引擎」视图：把各引擎用户级配置里的 MCP 服务按名字合并，
//! 并提供跨引擎同步、添加与移除。
//!
//! 边界：
//! - 只看用户级来源。工作区 / 项目级文件可能随仓库下载，既不出现在这里，也不能当
//!   同步的来源（后端按来源 id 拒绝，不靠界面过滤）；
//! - 只往写入格式核实过的两个位置写：Claude Code 用户级 `~/.claude.json` 顶层
//!   `mcpServers`（文件不存在时不新建）与 Codex 用户级 `config.toml` 的
//!   `[mcp_servers.<name>]`，与「推荐 MCP」共用 `write.rs`。其余引擎只读，界面说明原因；
//! - 同步时命令、参数、地址由后端从源文件读取，前端只给来源 id 与名字；「添加」的
//!   定义由用户在表单里填写。两者都先出确认（env / 请求头的值打码），写入时重新
//!   读取并比对定义指纹，定义变了就拒绝、要求重新确认；
//! - 只新增不覆盖（写入时回读目标文件，同名已存在即冲突）；移除只删那一条，且只在
//!   那一条的定义与清单里看到的一致时才删；写前首次备份 + 原子写，全程持 WRITE_LOCK。

pub(crate) mod spec;
pub(crate) mod write;

#[cfg(test)]
mod tests;

use super::config::{claude_user_config_path, codex_user_config_path, read_text, redact_url};
use super::sources::{self, RawServers, CLAUDE_FIELDS, SOURCE_CLAUDE_USER, SOURCE_CODEX_USER};
use super::{parse_json, McpError, McpSourceError, WRITE_LOCK};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use spec::{ServerSpec, Transport};
use std::path::{Path, PathBuf};
use toml_edit::DocumentMut;

/// 非 Claude / Codex 的用户级来源只读：写入格式没在真实 CLI 上核实过。
const REASON_UNVERIFIED: &str = "unverified_write";

/// 本视图读写的文件位置；测试指向临时文件，且不读真实 HOME 下的其它来源。
pub(crate) struct HubPaths {
    pub(crate) claude: PathBuf,
    pub(crate) codex: PathBuf,
    /// 是否读取声明表里其余引擎的用户级来源。
    pub(crate) others: bool,
}

impl HubPaths {
    fn current() -> Self {
        Self {
            claude: claude_user_config_path(),
            codex: codex_user_config_path(),
            others: true,
        }
    }
}

#[derive(Clone, Copy)]
struct TargetDef {
    source: &'static str,
    engine: &'static str,
}

fn targets(paths: &HubPaths) -> Vec<TargetDef> {
    let mut list = vec![
        TargetDef {
            source: SOURCE_CLAUDE_USER,
            engine: "claude",
        },
        TargetDef {
            source: SOURCE_CODEX_USER,
            engine: "codex",
        },
    ];
    if paths.others {
        list.extend(
            sources::user_source_ids()
                .into_iter()
                .map(|(source, engine)| TargetDef { source, engine }),
        );
    }
    list
}

fn find_target(paths: &HubPaths, source: &str) -> Option<TargetDef> {
    targets(paths).into_iter().find(|target| target.source == source)
}

fn writable(source: &str) -> bool {
    matches!(source, SOURCE_CLAUDE_USER | SOURCE_CODEX_USER)
}

// ===== 读取 =====

struct SourceRead {
    path: PathBuf,
    exists: bool,
    servers: RawServers,
}

fn read_claude(path: &Path) -> Result<SourceRead, McpError> {
    let mut read = SourceRead {
        path: path.to_path_buf(),
        exists: path.is_file(),
        servers: Vec::new(),
    };
    if !read.exists {
        return Ok(read);
    }
    let raw = read_text(path)?;
    let root = parse_json(&raw, &path.to_string_lossy())?;
    if let Some(map) = root.get("mcpServers").and_then(Value::as_object) {
        for (name, value) in map {
            let name = name.trim();
            let Some(object) = value.as_object() else {
                continue;
            };
            if !name.is_empty() {
                read.servers.push((
                    name.to_string(),
                    spec::parse_json_entry(object, CLAUDE_FIELDS, false),
                ));
            }
        }
    }
    Ok(read)
}

fn read_codex(path: &Path) -> Result<SourceRead, McpError> {
    let mut read = SourceRead {
        path: path.to_path_buf(),
        exists: path.is_file(),
        servers: Vec::new(),
    };
    if !read.exists {
        return Ok(read);
    }
    let raw = read_text(path)?;
    let document = raw
        .parse::<DocumentMut>()
        .map_err(|error| McpError::format(format!("{}: invalid TOML: {error}", path.display())))?;
    if let Some(table) = document
        .get("mcp_servers")
        .and_then(|item| item.as_table_like())
    {
        for (name, item) in table.iter() {
            let name = name.trim();
            let Some(entry) = item.as_table_like() else {
                continue;
            };
            if !name.is_empty() {
                read.servers.push((name.to_string(), spec::parse_toml_entry(entry)));
            }
        }
    }
    Ok(read)
}

fn read_source(paths: &HubPaths, source: &str) -> Result<SourceRead, McpError> {
    match source {
        SOURCE_CLAUDE_USER => read_claude(&paths.claude),
        SOURCE_CODEX_USER => read_codex(&paths.codex),
        other => {
            let read = sources::read_user_servers(other)?;
            Ok(SourceRead {
                path: read.path,
                exists: read.exists,
                servers: read.servers,
            })
        }
    }
}

/// 读不到文件时用于展示的路径（不触发任何读取）。
fn display_path(paths: &HubPaths, source: &str) -> String {
    match source {
        SOURCE_CLAUDE_USER => paths.claude.to_string_lossy().into_owned(),
        SOURCE_CODEX_USER => paths.codex.to_string_lossy().into_owned(),
        _ => String::new(),
    }
}

// ===== 清单 =====

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct McpHubTarget {
    pub(crate) engine: String,
    pub(crate) source: String,
    pub(crate) path: String,
    pub(crate) exists: bool,
    /// 能否在这里写入（同步目标 / 添加 / 移除）。
    pub(crate) writable: bool,
    /// 不能写入的原因码（界面按 `mcpHub.reason.<code>` 本地化）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) reason_code: Option<String>,
    /// 可写目标承载的传输方式。
    pub(crate) transports: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct McpHubPresence {
    pub(crate) engine: String,
    pub(crate) source: String,
    pub(crate) path: String,
    /// stdio | http | sse | ws | unknown
    pub(crate) transport: String,
    /// 解析失败的原因码（`mcpHub.invalid.<code>`）；这样的条目不能当同步来源。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) invalid: Option<String>,
    pub(crate) command: Option<String>,
    pub(crate) args_count: usize,
    /// 已脱敏（userinfo 与敏感查询参数）。
    pub(crate) url: Option<String>,
    pub(crate) env_keys: Vec<String>,
    pub(crate) header_keys: Vec<String>,
    /// 定义指纹（不可逆哈希）；移除时回读比对，定义变了就拒绝。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) fingerprint: Option<String>,
    /// 能否从这个引擎移除（只有可写目标）。
    pub(crate) removable: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct McpHubServer {
    pub(crate) name: String,
    pub(crate) presences: Vec<McpHubPresence>,
    /// 各引擎里的定义一致（只出现在一个引擎里也算一致）。
    pub(crate) consistent: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct McpHubList {
    pub(crate) servers: Vec<McpHubServer>,
    pub(crate) targets: Vec<McpHubTarget>,
    pub(crate) errors: Vec<McpSourceError>,
}

fn transports_of(engine: &str) -> Vec<String> {
    [Transport::Stdio, Transport::Http, Transport::Sse, Transport::Ws]
        .into_iter()
        .filter(|transport| spec::engine_supports(engine, *transport))
        .map(|transport| transport.as_str().to_string())
        .collect()
}

fn presence(
    target: TargetDef,
    path: &Path,
    parsed: &Result<ServerSpec, &'static str>,
) -> McpHubPresence {
    let base = McpHubPresence {
        engine: target.engine.to_string(),
        source: target.source.to_string(),
        path: path.to_string_lossy().into_owned(),
        transport: "unknown".to_string(),
        invalid: None,
        command: None,
        args_count: 0,
        url: None,
        env_keys: Vec::new(),
        header_keys: Vec::new(),
        fingerprint: None,
        removable: writable(target.source),
    };
    match parsed {
        Ok(spec) => {
            let mut env_keys: Vec<String> = spec.env.iter().map(|(key, _)| key.clone()).collect();
            env_keys.sort();
            let mut header_keys: Vec<String> =
                spec.headers.iter().map(|(key, _)| key.clone()).collect();
            header_keys.sort();
            McpHubPresence {
                transport: spec.transport.as_str().to_string(),
                command: spec.command.clone(),
                args_count: spec.args.len(),
                url: spec.url.as_deref().map(redact_url),
                env_keys,
                header_keys,
                fingerprint: Some(spec.fingerprint()),
                ..base
            }
        }
        Err(code) => McpHubPresence {
            invalid: Some((*code).to_string()),
            ..base
        },
    }
}

pub(crate) fn list_at(paths: &HubPaths) -> McpHubList {
    let mut servers: Vec<McpHubServer> = Vec::new();
    let mut target_rows = Vec::new();
    let mut errors = Vec::new();
    for target in targets(paths) {
        let can_write = writable(target.source);
        let mut row = McpHubTarget {
            engine: target.engine.to_string(),
            source: target.source.to_string(),
            path: display_path(paths, target.source),
            exists: false,
            writable: can_write,
            reason_code: (!can_write).then(|| REASON_UNVERIFIED.to_string()),
            transports: if can_write {
                transports_of(target.engine)
            } else {
                Vec::new()
            },
        };
        match read_source(paths, target.source) {
            Ok(read) => {
                row.path = read.path.to_string_lossy().into_owned();
                row.exists = read.exists;
                for (name, parsed) in &read.servers {
                    let item = presence(target, &read.path, parsed);
                    match servers.iter_mut().find(|server| &server.name == name) {
                        Some(server) => server.presences.push(item),
                        None => servers.push(McpHubServer {
                            name: name.clone(),
                            presences: vec![item],
                            consistent: true,
                        }),
                    }
                }
            }
            Err(error) => errors.push(McpSourceError {
                source: target.source.to_string(),
                path: row.path.clone(),
                message: error.message,
            }),
        }
        target_rows.push(row);
    }
    for server in &mut servers {
        let first = server.presences[0].fingerprint.clone();
        server.consistent = first.is_some()
            && server
                .presences
                .iter()
                .all(|presence| presence.fingerprint == first);
    }
    servers.sort_by(|a, b| {
        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then_with(|| a.name.cmp(&b.name))
    });
    McpHubList {
        servers,
        targets: target_rows,
        errors,
    }
}

// ===== 计划（确认框内容） =====

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct McpHubPair {
    pub(crate) key: String,
    pub(crate) value: String,
}

/// 「添加 MCP」表单里填写的定义。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct McpHubDraft {
    /// stdio | http | sse
    pub(crate) transport: String,
    #[serde(default)]
    pub(crate) command: Option<String>,
    #[serde(default)]
    pub(crate) args: Vec<String>,
    #[serde(default)]
    pub(crate) env: Vec<McpHubPair>,
    #[serde(default)]
    pub(crate) url: Option<String>,
    #[serde(default)]
    pub(crate) headers: Vec<McpHubPair>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct McpHubPlanRequest {
    pub(crate) name: String,
    /// 同步：从哪个用户级来源复制（只认用户级来源 id）。
    #[serde(default)]
    pub(crate) from_source: Option<String>,
    /// 添加：表单里的定义。
    #[serde(default)]
    pub(crate) draft: Option<McpHubDraft>,
}

/// 展示用的一项：键 + 打码后的值（纯 `${VAR}` 引用不打码，它只是变量名）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct McpHubMasked {
    pub(crate) key: String,
    pub(crate) value: String,
    pub(crate) masked: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct McpHubPlanTarget {
    pub(crate) engine: String,
    pub(crate) source: String,
    pub(crate) path: String,
    /// available | same | conflict | unsupported_transport | readonly |
    /// missing_config | unreadable | is_source
    pub(crate) status: String,
    /// 将写入的片段（env / 请求头的值已打码）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) snippet: Option<String>,
    /// 目标格式承载不了、不会写进去的字段。
    pub(crate) dropped: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) message: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct McpHubPlan {
    pub(crate) name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) from_source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) from_engine: Option<String>,
    pub(crate) transport: String,
    pub(crate) command: Option<String>,
    /// 完整参数（确认框原样列出）。
    pub(crate) args: Vec<String>,
    pub(crate) cwd: Option<String>,
    /// 已脱敏的地址（userinfo 与敏感查询参数）。
    pub(crate) url: Option<String>,
    pub(crate) env: Vec<McpHubMasked>,
    pub(crate) headers: Vec<McpHubMasked>,
    /// 定义里有 `${…}` 引用（Claude Code 展开、Codex 原样使用）。
    pub(crate) has_var_refs: bool,
    /// 名字 + 完整定义（未脱敏）的哈希；写入时重新计算比对。
    pub(crate) spec_fingerprint: String,
    pub(crate) targets: Vec<McpHubPlanTarget>,
}

/// 服务名：只用两个 CLI 自己的 `mcp add` 都接受的字符（字母、数字、`-`、`_`）。
/// 带点或空格的名字在 Codex 的表名与命令行覆盖里要转义，同步时直接拒绝、不猜。
fn validate_name(name: &str) -> Result<(), McpError> {
    let valid = !name.is_empty()
        && name.len() <= 64
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'));
    if valid {
        Ok(())
    } else {
        Err(McpError::invalid(
            "MCP server names use only letters, digits, '-' or '_' (max 64 characters)",
        ))
    }
}

fn has_control(text: &str) -> bool {
    text.chars().any(|c| c == '\0' || c == '\n' || c == '\r')
}

fn pairs_of(
    items: &[McpHubPair],
    kind: &str,
    valid_key: fn(&str) -> bool,
) -> Result<Vec<(String, String)>, McpError> {
    let mut pairs: Vec<(String, String)> = Vec::new();
    for item in items {
        let key = item.key.trim();
        if key.is_empty() && item.value.is_empty() {
            continue;
        }
        if !valid_key(key) {
            return Err(McpError::invalid(format!("invalid {kind} name: {key}")));
        }
        if has_control(&item.value) {
            return Err(McpError::invalid(format!(
                "{kind} {key}: value must be a single line"
            )));
        }
        if pairs.iter().any(|(existing, _)| existing == key) {
            return Err(McpError::invalid(format!("duplicate {kind}: {key}")));
        }
        pairs.push((key.to_string(), item.value.clone()));
    }
    Ok(pairs)
}

fn env_key(key: &str) -> bool {
    let mut chars = key.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn header_key(key: &str) -> bool {
    !key.is_empty()
        && key
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// 表单定义 → 服务定义（逐项校验，不接受多行值）。
fn draft_spec(draft: &McpHubDraft) -> Result<ServerSpec, McpError> {
    let transport = Transport::parse(&draft.transport)
        .filter(|transport| !matches!(transport, Transport::Ws))
        .ok_or_else(|| McpError::invalid("transport must be stdio, http or sse"))?;
    let spec = match transport {
        Transport::Stdio => {
            let command = draft.command.as_deref().map(str::trim).unwrap_or("");
            if command.is_empty() || has_control(command) {
                return Err(McpError::invalid("a stdio server needs a single-line command"));
            }
            if draft.args.iter().any(|arg| arg.contains('\0')) {
                return Err(McpError::invalid("arguments must not contain NUL"));
            }
            ServerSpec {
                transport,
                command: Some(command.to_string()),
                args: draft.args.clone(),
                env: pairs_of(&draft.env, "environment variable", env_key)?,
                cwd: None,
                url: None,
                headers: Vec::new(),
                extras: Vec::new(),
            }
        }
        _ => {
            let url = draft.url.as_deref().map(str::trim).unwrap_or("");
            let lower = url.to_ascii_lowercase();
            if !(lower.starts_with("http://") || lower.starts_with("https://"))
                || reqwest::Url::parse(url).is_err()
                || has_control(url)
            {
                return Err(McpError::invalid(
                    "a remote server needs an http:// or https:// URL",
                ));
            }
            ServerSpec {
                transport,
                command: None,
                args: Vec::new(),
                env: Vec::new(),
                cwd: None,
                url: Some(url.to_string()),
                headers: pairs_of(&draft.headers, "header", header_key)?,
                extras: Vec::new(),
            }
        }
    };
    spec.validate().map_err(McpError::invalid)?;
    Ok(spec)
}

/// 定义来源：同步读源文件（只认用户级来源），添加取表单。返回 (定义, 来源引擎)。
fn resolve_spec(
    paths: &HubPaths,
    name: &str,
    from_source: Option<&str>,
    draft: Option<&McpHubDraft>,
) -> Result<(ServerSpec, Option<&'static str>), McpError> {
    validate_name(name)?;
    match (from_source, draft) {
        (Some(source), None) => {
            // 双重保险：工作区里的配置不可信，不能借「同步」抄进用户级配置。
            if super::source_in_workspace(source) {
                return Err(McpError::invalid(
                    "workspace MCP config cannot be copied; only user-level config can be synced",
                ));
            }
            let target = find_target(paths, source)
                .ok_or_else(|| McpError::invalid("unknown user-level MCP source"))?;
            let read = read_source(paths, source)?;
            let parsed = read
                .servers
                .into_iter()
                .find(|(candidate, _)| candidate == name)
                .map(|(_, parsed)| parsed)
                .ok_or_else(|| {
                    McpError::not_found(format!("no MCP server named \"{name}\" in {source}"))
                })?;
            let spec = parsed.map_err(|code| {
                McpError::invalid(format!("the source definition cannot be read: {code}"))
            })?;
            Ok((spec, Some(target.engine)))
        }
        (None, Some(draft)) => Ok((draft_spec(draft)?, None)),
        _ => Err(McpError::invalid("either fromSource or draft is required")),
    }
}

fn spec_fingerprint(name: &str, spec: &ServerSpec) -> String {
    let mut hasher = Sha256::new();
    hasher.update(name.as_bytes());
    hasher.update(b"\n");
    hasher.update(spec.fingerprint().as_bytes());
    spec::hex(&hasher.finalize())
}

fn masked(items: &[(String, String)]) -> Vec<McpHubMasked> {
    items
        .iter()
        .map(|(key, value)| {
            let (shown, masked) = spec::mask_value(value);
            McpHubMasked {
                key: key.clone(),
                value: shown,
                masked,
            }
        })
        .collect()
}

/// 一个目标此刻的状态（每次都回读目标文件）。
fn target_plan(
    paths: &HubPaths,
    target: TargetDef,
    name: &str,
    spec: &ServerSpec,
    from_source: Option<&str>,
) -> McpHubPlanTarget {
    let mut plan = McpHubPlanTarget {
        engine: target.engine.to_string(),
        source: target.source.to_string(),
        path: display_path(paths, target.source),
        status: String::new(),
        snippet: None,
        dropped: Vec::new(),
        message: None,
    };
    let status = if from_source == Some(target.source) {
        "is_source"
    } else if !writable(target.source) {
        "readonly"
    } else if !spec::engine_supports(target.engine, spec.transport) {
        spec::UNSUPPORTED_TRANSPORT
    } else if target.source == SOURCE_CLAUDE_USER && !paths.claude.is_file() {
        "missing_config"
    } else {
        match read_source(paths, target.source) {
            Err(error) => {
                plan.message = Some(error.message);
                "unreadable"
            }
            Ok(read) => {
                plan.path = read.path.to_string_lossy().into_owned();
                match read.servers.iter().find(|(candidate, _)| candidate == name) {
                    None => "available",
                    Some((_, Ok(existing))) if existing.fingerprint() == spec.fingerprint() => {
                        "same"
                    }
                    Some(_) => "conflict",
                }
            }
        }
    };
    plan.status = status.to_string();
    if status == "available" {
        plan.snippet = match target.source {
            SOURCE_CLAUDE_USER => Some(spec::claude_snippet(name, spec)),
            _ => spec::codex_snippet(name, spec),
        };
        plan.dropped = spec::dropped_for(target.engine, spec);
    }
    plan
}

pub(crate) fn plan_at(paths: &HubPaths, request: &McpHubPlanRequest) -> Result<McpHubPlan, McpError> {
    let name = request.name.trim();
    let from_source = request.from_source.as_deref();
    let (spec, from_engine) = resolve_spec(paths, name, from_source, request.draft.as_ref())?;
    let targets = targets(paths)
        .into_iter()
        .map(|target| target_plan(paths, target, name, &spec, from_source))
        .collect();
    Ok(McpHubPlan {
        name: name.to_string(),
        from_source: from_source.map(str::to_string),
        from_engine: from_engine.map(str::to_string),
        transport: spec.transport.as_str().to_string(),
        command: spec.command.clone(),
        args: spec.args.clone(),
        cwd: spec.cwd.clone(),
        url: spec.url.as_deref().map(redact_url),
        env: masked(&spec.env),
        headers: masked(&spec.headers),
        has_var_refs: spec.has_var_refs(),
        spec_fingerprint: spec_fingerprint(name, &spec),
        targets,
    })
}

// ===== 写入 =====

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct McpHubApplyRequest {
    pub(crate) name: String,
    #[serde(default)]
    pub(crate) from_source: Option<String>,
    #[serde(default)]
    pub(crate) draft: Option<McpHubDraft>,
    /// 确认时看到的定义指纹（`McpHubPlan.specFingerprint`）。
    pub(crate) spec_fingerprint: String,
    /// 目标来源 id（claude_user / codex_user）。
    pub(crate) targets: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct McpHubApplyOutcome {
    pub(crate) engine: String,
    pub(crate) source: String,
    pub(crate) ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) message: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct McpHubApplyResult {
    pub(crate) results: Vec<McpHubApplyOutcome>,
}

fn write_target(
    paths: &HubPaths,
    target: TargetDef,
    name: &str,
    spec: &ServerSpec,
) -> Result<(), McpError> {
    match target.source {
        SOURCE_CLAUDE_USER => {
            write::insert_claude_server(&paths.claude, name, spec::to_claude_json(spec, false))
        }
        SOURCE_CODEX_USER => {
            let table = spec::to_codex_table(spec, false)
                .map_err(|code| McpError::new("unsupported", code))?;
            write::insert_codex_server(&paths.codex, name, table)
        }
        _ => Err(McpError::new("readonly", REASON_UNVERIFIED)),
    }
}

/// 先整体复核（定义指纹、每个目标此刻是否仍可写入），全部通过才逐个写；复核不过
/// 就一个都不写，要求重新确认。写入阶段的失败按目标分别报告。
pub(crate) fn apply_at(
    paths: &HubPaths,
    request: &McpHubApplyRequest,
) -> Result<McpHubApplyResult, McpError> {
    let name = request.name.trim();
    if request.targets.is_empty() {
        return Err(McpError::invalid("choose at least one engine"));
    }
    let from_source = request.from_source.as_deref();
    let (spec, _) = resolve_spec(paths, name, from_source, request.draft.as_ref())?;
    if spec_fingerprint(name, &spec) != request.spec_fingerprint {
        return Err(McpError::conflict(
            "the MCP definition changed after it was confirmed; review it again",
        ));
    }
    let mut checked: Vec<TargetDef> = Vec::new();
    for source in &request.targets {
        let target = find_target(paths, source)
            .ok_or_else(|| McpError::invalid(format!("unknown target: {source}")))?;
        if checked.iter().any(|existing| existing.source == target.source) {
            continue;
        }
        let plan = target_plan(paths, target, name, &spec, from_source);
        if plan.status != "available" {
            return Err(McpError::conflict(format!(
                "{} can no longer be written ({}); review it again",
                target.source, plan.status
            )));
        }
        checked.push(target);
    }
    let results = checked
        .into_iter()
        .map(|target| match write_target(paths, target, name, &spec) {
            Ok(()) => McpHubApplyOutcome {
                engine: target.engine.to_string(),
                source: target.source.to_string(),
                ok: true,
                code: None,
                message: None,
            },
            Err(error) => McpHubApplyOutcome {
                engine: target.engine.to_string(),
                source: target.source.to_string(),
                ok: false,
                code: Some(error.code.to_string()),
                message: Some(error.message),
            },
        })
        .collect();
    Ok(McpHubApplyResult { results })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct McpHubRemoveRequest {
    pub(crate) source: String,
    pub(crate) name: String,
    /// 清单里看到的这一条的定义指纹（解析不了的条目为 None）。
    #[serde(default)]
    pub(crate) fingerprint: Option<String>,
}

/// 只删这一条：先回读确认它的定义与清单里看到的一致（整份文件的其它改动不算冲突，
/// `~/.claude.json` 随 CLI 运行频繁变化），再删。
pub(crate) fn remove_at(paths: &HubPaths, request: &McpHubRemoveRequest) -> Result<(), McpError> {
    let name = request.name.trim();
    if name.is_empty() {
        return Err(McpError::invalid("MCP server name must not be empty"));
    }
    if !writable(&request.source) {
        return Err(McpError::new("readonly", REASON_UNVERIFIED));
    }
    let read = read_source(paths, &request.source)?;
    let current = read
        .servers
        .iter()
        .find(|(candidate, _)| candidate == name)
        .ok_or_else(|| McpError::not_found(format!("no MCP server named \"{name}\"")))?;
    let fingerprint = current.1.as_ref().ok().map(ServerSpec::fingerprint);
    if fingerprint != request.fingerprint {
        return Err(McpError::conflict(
            "this MCP server changed since the list was read; reload and try again",
        ));
    }
    match request.source.as_str() {
        SOURCE_CLAUDE_USER => write::remove_claude_server(&paths.claude, name),
        _ => write::remove_codex_server(&paths.codex, name),
    }
}

// ===== 命令 =====

/// 各引擎用户级配置里的 MCP 服务（按名字合并）与可写目标。只读文件，不运行任何东西。
#[tauri::command]
pub(crate) async fn mcp_hub_list() -> Result<McpHubList, McpError> {
    Ok(list_at(&HubPaths::current()))
}

/// 同步 / 添加前的确认内容：完整命令、参数与地址，env 与请求头的值打码，每个
/// 目标的状态与将写入的片段。不写任何东西。
#[tauri::command]
pub(crate) async fn mcp_hub_plan(request: McpHubPlanRequest) -> Result<McpHubPlan, McpError> {
    plan_at(&HubPaths::current(), &request)
}

/// 写入用户确认过的那一份定义（指纹要对得上，目标此刻仍可写入）。
#[tauri::command]
pub(crate) async fn mcp_hub_apply(
    request: McpHubApplyRequest,
) -> Result<McpHubApplyResult, McpError> {
    let _guard = WRITE_LOCK.lock();
    apply_at(&HubPaths::current(), &request)
}

/// 从一个引擎的用户级配置里删掉这一条（只删这一条）。
#[tauri::command]
pub(crate) async fn mcp_hub_remove(request: McpHubRemoveRequest) -> Result<(), McpError> {
    let _guard = WRITE_LOCK.lock();
    remove_at(&HubPaths::current(), &request)
}
