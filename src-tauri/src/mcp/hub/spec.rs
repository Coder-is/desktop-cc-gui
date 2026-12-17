//! 一台 MCP 服务的引擎无关定义：从各 CLI 的原生条目解析出来，再按两种已核实的
//! 写入格式生成（Claude Code `~/.claude.json` 的 JSON 条目、Codex `config.toml`
//! 的 `[mcp_servers.<name>]` 表）。
//!
//! 字段对应（以各 CLI 文档为准）：
//! - Claude Code：`type`（stdio / http / sse / ws，`streamable-http` 是 http 的别名）、
//!   `command` + `args` + `env`；远程是 `url` + `headers`。没有 `cwd`。
//! - Codex：没有 `type`，有 `command` 即 stdio、有 `url` 即 Streamable HTTP；
//!   stdio 有 `command` / `args` / `env` / `cwd`，HTTP 的固定请求头叫 `http_headers`。
//!   不支持 SSE / WebSocket。
//! - 其余 CLI 的 JSON 字段名由 `sources::Fields` 描述（OpenCode 的 `command` 是数组、
//!   环境变量键叫 `environment`，`type` 取 local / remote；Antigravity 的地址叫 `serverUrl`）。
//!
//! 目标格式承载不了的字段（超时、工具过滤、OAuth、Codex 的 `enabled` 等）不硬塞，
//! 按名字列进 `dropped`，确认框里写明；值永远不在日志或返回里明文出现，展示用的
//! 片段把 env / 请求头的值打码。

use crate::mcp::sources::Fields;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use toml_edit::{DocumentMut, InlineTable, Item, Table};

/// 展示用的打码：不暴露长度。
pub(crate) const MASK: &str = "••••••";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Transport {
    Stdio,
    Http,
    Sse,
    Ws,
}

impl Transport {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Stdio => "stdio",
            Self::Http => "http",
            Self::Sse => "sse",
            Self::Ws => "ws",
        }
    }

    pub(crate) fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "stdio" | "local" => Some(Self::Stdio),
            "http" | "streamable-http" | "streamable_http" | "streamablehttp" | "remote" => {
                Some(Self::Http)
            }
            "sse" => Some(Self::Sse),
            "ws" | "websocket" => Some(Self::Ws),
            _ => None,
        }
    }
}

/// 解析失败的原因码（界面按 `mcpHub.invalid.<code>` 本地化）。
pub(crate) const INVALID_TRANSPORT: &str = "unknown_transport";
pub(crate) const INVALID_COMMAND: &str = "missing_command";
pub(crate) const INVALID_URL: &str = "missing_url";

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ServerSpec {
    pub(crate) transport: Transport,
    pub(crate) command: Option<String>,
    pub(crate) args: Vec<String>,
    pub(crate) env: Vec<(String, String)>,
    pub(crate) cwd: Option<String>,
    pub(crate) url: Option<String>,
    pub(crate) headers: Vec<(String, String)>,
    /// 源条目里这个模型不承载的键（按出现顺序）。
    pub(crate) extras: Vec<String>,
}

impl ServerSpec {
    /// 必填字段检查：stdio 要命令，远程要地址。
    pub(crate) fn validate(&self) -> Result<(), &'static str> {
        match self.transport {
            Transport::Stdio if self.command.as_deref().map_or(true, |c| c.trim().is_empty()) => {
                Err(INVALID_COMMAND)
            }
            Transport::Http | Transport::Sse | Transport::Ws
                if self.url.as_deref().map_or(true, |u| u.trim().is_empty()) =>
            {
                Err(INVALID_URL)
            }
            _ => Ok(()),
        }
    }

    /// 定义指纹：传输方式与全部字段（env / 请求头按键排序），不含 `extras`。
    /// 用来判断两个引擎里的同名条目是否一致，以及确认后到写入前定义有没有变。
    pub(crate) fn fingerprint(&self) -> String {
        let mut env = self.env.clone();
        env.sort();
        let mut headers = self.headers.clone();
        headers.sort();
        let canonical = serde_json::json!({
            "t": self.transport.as_str(),
            "c": self.command,
            "a": self.args,
            "e": env,
            "w": self.cwd,
            "u": self.url,
            "h": headers,
        });
        hex(&Sha256::digest(canonical.to_string().as_bytes()))
    }

    /// 定义里有没有 `${…}` 变量引用（Claude Code 会展开，Codex 原样使用）。
    pub(crate) fn has_var_refs(&self) -> bool {
        let mut values = self
            .command
            .iter()
            .chain(self.args.iter())
            .chain(self.url.iter())
            .chain(self.cwd.iter())
            .chain(self.env.iter().map(|(_, value)| value))
            .chain(self.headers.iter().map(|(_, value)| value));
        values.any(|value| value.contains("${"))
    }
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

// ===== 解析 =====

fn json_str(object: &Map<String, Value>, key: &str) -> Option<String> {
    if key.is_empty() {
        return None;
    }
    object
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

/// 字符串键值表；数字与布尔按文本收下（常见的手写形式），其它类型记进 extras。
fn json_pairs(value: Option<&Value>, field: &str, extras: &mut Vec<String>) -> Vec<(String, String)> {
    let Some(Value::Object(map)) = value else {
        return Vec::new();
    };
    let mut pairs = Vec::new();
    for (key, value) in map {
        match value {
            Value::String(text) => pairs.push((key.clone(), text.clone())),
            Value::Number(number) => pairs.push((key.clone(), number.to_string())),
            Value::Bool(flag) => pairs.push((key.clone(), flag.to_string())),
            _ => extras.push(format!("{field}.{key}")),
        }
    }
    pairs
}

fn json_strings(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(Value::as_str).map(str::to_string).collect())
        .unwrap_or_default()
}

/// 推断传输方式：显式字段优先；缺省时有命令即 stdio、只有地址即 http。
fn infer_transport(
    explicit: Option<String>,
    command: &Option<String>,
    url: &Option<String>,
) -> Result<Transport, &'static str> {
    match explicit {
        Some(raw) => Transport::parse(&raw).ok_or(INVALID_TRANSPORT),
        None if command.is_some() => Ok(Transport::Stdio),
        None if url.is_some() => Ok(Transport::Http),
        None => Err(INVALID_COMMAND),
    }
}

/// 从 JSON 服务条目解析（Claude / Kimi / OMP / OpenCode / Antigravity / Qoder / CodeBuddy）。
pub(in crate::mcp) fn parse_json_entry(
    object: &Map<String, Value>,
    fields: Fields,
    command_is_array: bool,
) -> Result<ServerSpec, &'static str> {
    let mut extras = Vec::new();
    let (command, mut args) = match object.get(fields.command) {
        Some(Value::Array(items)) if command_is_array => {
            let mut parts: Vec<String> =
                items.iter().filter_map(Value::as_str).map(str::to_string).collect();
            if parts.is_empty() {
                (None, Vec::new())
            } else {
                let first = parts.remove(0);
                let first = first.trim().to_string();
                ((!first.is_empty()).then_some(first), parts)
            }
        }
        Some(Value::String(text)) => {
            let text = text.trim();
            ((!text.is_empty()).then(|| text.to_string()), Vec::new())
        }
        _ => (None, Vec::new()),
    };
    args.extend(json_strings(object.get(fields.args)));
    let env = json_pairs(object.get(fields.env), fields.env, &mut extras);
    let cwd = json_str(object, fields.cwd);
    let url = json_str(object, fields.url).or_else(|| json_str(object, fields.url_alt));
    let headers = json_pairs(object.get(fields.headers), fields.headers, &mut extras);
    let explicit =
        json_str(object, fields.transport).or_else(|| json_str(object, fields.transport_alt));
    let transport = infer_transport(explicit, &command, &url)?;
    let consumed = [
        fields.command,
        fields.args,
        fields.env,
        fields.cwd,
        fields.url,
        fields.url_alt,
        fields.headers,
        fields.transport,
        fields.transport_alt,
    ];
    for key in object.keys() {
        if !consumed
            .iter()
            .any(|known| !known.is_empty() && *known == key.as_str())
        {
            extras.push(key.clone());
        }
    }
    let spec = ServerSpec {
        transport,
        command,
        args,
        env,
        cwd,
        url,
        headers,
        extras,
    };
    spec.validate()?;
    Ok(spec)
}

fn toml_str(table: &dyn toml_edit::TableLike, key: &str) -> Option<String> {
    table
        .get(key)
        .and_then(|item| item.as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn toml_pairs(
    table: &dyn toml_edit::TableLike,
    key: &str,
    extras: &mut Vec<String>,
) -> Vec<(String, String)> {
    let Some(inner) = table.get(key).and_then(|item| item.as_table_like()) else {
        return Vec::new();
    };
    let mut pairs = Vec::new();
    for (name, item) in inner.iter() {
        match item.as_value() {
            Some(toml_edit::Value::String(text)) => {
                pairs.push((name.to_string(), text.value().to_string()))
            }
            Some(toml_edit::Value::Integer(number)) => {
                pairs.push((name.to_string(), number.value().to_string()))
            }
            Some(toml_edit::Value::Boolean(flag)) => {
                pairs.push((name.to_string(), flag.value().to_string()))
            }
            _ => extras.push(format!("{key}.{name}")),
        }
    }
    pairs
}

/// 从 TOML 服务表解析（Codex 的 `[mcp_servers.<name>]`，Grok 同形）。请求头先读
/// Codex 官方的 `http_headers`，再兼容 `headers`。
pub(crate) fn parse_toml_entry(table: &dyn toml_edit::TableLike) -> Result<ServerSpec, &'static str> {
    let mut extras = Vec::new();
    let command = toml_str(table, "command");
    let args = table
        .get("args")
        .and_then(|item| item.as_array())
        .map(|items| items.iter().filter_map(|item| item.as_str()).map(str::to_string).collect())
        .unwrap_or_default();
    let env = toml_pairs(table, "env", &mut extras);
    let cwd = toml_str(table, "cwd");
    let url = toml_str(table, "url");
    let headers = if table.contains_key("http_headers") {
        toml_pairs(table, "http_headers", &mut extras)
    } else {
        toml_pairs(table, "headers", &mut extras)
    };
    let transport = infer_transport(toml_str(table, "type"), &command, &url)?;
    const CONSUMED: [&str; 8] = [
        "command",
        "args",
        "env",
        "cwd",
        "url",
        "http_headers",
        "headers",
        "type",
    ];
    for (key, _) in table.iter() {
        if !CONSUMED.contains(&key) {
            extras.push(key.to_string());
        }
    }
    let spec = ServerSpec {
        transport,
        command,
        args,
        env,
        cwd,
        url,
        headers,
        extras,
    };
    spec.validate()?;
    Ok(spec)
}

// ===== 生成 =====

/// 写入目标承载不了的传输方式。
pub(crate) const UNSUPPORTED_TRANSPORT: &str = "unsupported_transport";

/// 值打码函数：`mask` 为 false 时原样输出。
fn shown(value: &str, mask: bool) -> String {
    if mask {
        mask_value(value).0
    } else {
        value.to_string()
    }
}

/// 展示用的值：纯变量引用（`${NAME}` / `{env:NAME}`）说的是变量名，不是密钥本身，
/// 原样显示；其余一律打码。返回 (展示文本, 是否打码)。
pub(crate) fn mask_value(value: &str) -> (String, bool) {
    if value.is_empty() {
        return (String::new(), false);
    }
    if is_pure_var_ref(value.trim()) {
        return (value.to_string(), false);
    }
    (MASK.to_string(), true)
}

fn is_pure_var_ref(value: &str) -> bool {
    let inner = value
        .strip_prefix("${")
        .and_then(|rest| rest.strip_suffix('}'))
        .or_else(|| {
            value
                .strip_prefix("{env:")
                .and_then(|rest| rest.strip_suffix('}'))
        });
    let Some(name) = inner else {
        return false;
    };
    let mut chars = name.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// Claude Code `mcpServers` 条目（与 `claude mcp add` 写入的字段一致）。
pub(crate) fn to_claude_json(spec: &ServerSpec, mask: bool) -> Value {
    let pairs = |items: &[(String, String)]| {
        let mut map = Map::new();
        for (key, value) in items {
            map.insert(key.clone(), Value::String(shown(value, mask)));
        }
        Value::Object(map)
    };
    let mut entry = Map::new();
    entry.insert("type".into(), Value::String(spec.transport.as_str().into()));
    match spec.transport {
        Transport::Stdio => {
            entry.insert(
                "command".into(),
                Value::String(spec.command.clone().unwrap_or_default()),
            );
            entry.insert(
                "args".into(),
                Value::Array(spec.args.iter().cloned().map(Value::String).collect()),
            );
            entry.insert("env".into(), pairs(&spec.env));
        }
        Transport::Http | Transport::Sse | Transport::Ws => {
            entry.insert("url".into(), Value::String(spec.url.clone().unwrap_or_default()));
            if !spec.headers.is_empty() {
                entry.insert("headers".into(), pairs(&spec.headers));
            }
        }
    }
    Value::Object(entry)
}

/// Codex `[mcp_servers.<name>]` 表；SSE / WebSocket 不支持。
pub(crate) fn to_codex_table(spec: &ServerSpec, mask: bool) -> Result<Table, &'static str> {
    let inline = |items: &[(String, String)]| {
        let mut table = InlineTable::new();
        for (key, value) in items {
            table.insert(key.as_str(), toml_edit::Value::from(shown(value, mask)));
        }
        table
    };
    let mut table = Table::new();
    match spec.transport {
        Transport::Stdio => {
            table.insert("command", toml_edit::value(spec.command.clone().unwrap_or_default()));
            if !spec.args.is_empty() {
                let mut list = toml_edit::Array::new();
                for arg in &spec.args {
                    list.push(arg.as_str());
                }
                table.insert("args", toml_edit::value(list));
            }
            if !spec.env.is_empty() {
                table.insert("env", toml_edit::value(inline(&spec.env)));
            }
            if let Some(cwd) = &spec.cwd {
                table.insert("cwd", toml_edit::value(cwd.as_str()));
            }
        }
        Transport::Http => {
            table.insert("url", toml_edit::value(spec.url.clone().unwrap_or_default()));
            if !spec.headers.is_empty() {
                table.insert("http_headers", toml_edit::value(inline(&spec.headers)));
            }
        }
        Transport::Sse | Transport::Ws => return Err(UNSUPPORTED_TRANSPORT),
    }
    Ok(table)
}

/// 目标是否承载这种传输方式。
pub(crate) fn engine_supports(engine: &str, transport: Transport) -> bool {
    match engine {
        "claude" => true,
        "codex" => matches!(transport, Transport::Stdio | Transport::Http),
        _ => false,
    }
}

/// 写进目标后会丢掉的字段名。
pub(crate) fn dropped_for(engine: &str, spec: &ServerSpec) -> Vec<String> {
    let mut dropped = spec.extras.clone();
    if engine == "claude" && spec.cwd.is_some() {
        dropped.push("cwd".to_string());
    }
    dropped
}

/// 预览：写进 `mcpServers` 的那一段（带服务名，值已打码）。
pub(crate) fn claude_snippet(name: &str, spec: &ServerSpec) -> String {
    let mut wrapper = Map::new();
    wrapper.insert(name.to_string(), to_claude_json(spec, true));
    serde_json::to_string_pretty(&Value::Object(wrapper)).unwrap_or_default()
}

/// 预览：追加到 config.toml 的那张表（值已打码）。
pub(crate) fn codex_snippet(name: &str, spec: &ServerSpec) -> Option<String> {
    let table = to_codex_table(spec, true).ok()?;
    let mut document = DocumentMut::new();
    let mut servers = Table::new();
    servers.set_implicit(true);
    servers.insert(name, Item::Table(table));
    document.insert("mcp_servers", Item::Table(servers));
    Some(document.to_string())
}
