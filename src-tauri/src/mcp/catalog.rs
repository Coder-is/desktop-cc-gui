//! 设置 → 能力扩展 → MCP 的「推荐 MCP」：一份固定版本的开源 MCP 服务清单，
//! 一键写进 Claude Code / Codex 的用户级配置。
//!
//! - 清单只在后端：前端只传条目 id 和目标来源，命令、参数与文件位置都由这里
//!   生成，写入接口不接受前端给的命令、参数或路径；
//! - 只写两个格式已确认的位置：Claude 用户级 `~/.claude.json` 顶层
//!   `mcpServers`（与 `claude mcp add --scope user` 写入的位置、字段一致；
//!   文件不存在时不新建，先让 CLI 自己建）和 Codex `$CODEX_HOME/config.toml`
//!   的 `[mcp_servers.<name>]`（`command` + `args`，与本应用注入
//!   computer-use 时用的字段相同）；其余引擎不开放，界面说明原因；
//! - 只新增不覆盖：同名服务已存在就报冲突，原条目不动；
//! - 与启停共用 WRITE_LOCK；JSON 保留键序，TOML 用 toml_edit 保留注释与
//!   无关字段，经 `settings::atomic_write` 原子替换；
//! - 版本写死，不跟 latest 漂移；添加时不运行任何命令。Windows 上 `npx` 是
//!   `.cmd` 脚本，CLI 不能直接启动，按 Claude Code 文档的写法包一层 `cmd /c`。

use super::config::{claude_user_config_path, codex_user_config_path, read_text};
use super::sources::{SOURCE_CLAUDE_USER, SOURCE_CODEX_USER};
use super::{parse_json, McpError, WRITE_LOCK};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::path::Path;
use toml_edit::DocumentMut;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Runner {
    /// npm 包：`npx -y <pkg>@<version>`。
    Npx,
    /// PyPI 包：`uvx --from <pkg>==<version> <bin>`。
    Uvx,
}

struct CatalogItem {
    /// 条目 id，也是写进配置的服务名。
    id: &'static str,
    runner: Runner,
    package: &'static str,
    version: &'static str,
    /// uvx 要运行的命令名；None 表示与包名相同。
    bin: Option<&'static str>,
    extra_args: &'static [&'static str],
    homepage: &'static str,
    license: &'static str,
    /// network | files | browser
    needs: &'static [&'static str],
}

/// 版本均已在 npm / PyPI 上核实存在（2026-12-10）。Python 包的命令名取自 wheel 的
/// entry_points；都默认走 stdio、启动时不往 stdout 打印协议以外的内容。
const CATALOG: &[CatalogItem] = &[
    CatalogItem {
        id: "playwright",
        runner: Runner::Npx,
        package: "@playwright/mcp",
        version: "0.0.86",
        bin: None,
        extra_args: &[],
        homepage: "https://github.com/microsoft/playwright-mcp",
        license: "Apache-2.0",
        needs: &["network", "browser"],
    },
    CatalogItem {
        id: "fetch",
        runner: Runner::Uvx,
        package: "mcp-server-fetch",
        version: "2026.12.5",
        bin: None,
        extra_args: &[],
        homepage: "https://github.com/modelcontextprotocol/servers/tree/main/src/fetch",
        license: "MIT",
        needs: &["network"],
    },
    CatalogItem {
        id: "git",
        runner: Runner::Uvx,
        package: "mcp-server-git",
        version: "2026.12.5",
        bin: None,
        extra_args: &[],
        homepage: "https://github.com/modelcontextprotocol/servers/tree/main/src/git",
        license: "MIT",
        needs: &["files"],
    },
    CatalogItem {
        id: "markitdown",
        runner: Runner::Uvx,
        package: "markitdown-mcp",
        version: "0.0.1a9",
        bin: None,
        extra_args: &[],
        homepage: "https://github.com/microsoft/markitdown/tree/main/packages/markitdown-mcp",
        license: "MIT",
        needs: &["files", "network"],
    },
    CatalogItem {
        id: "excel",
        runner: Runner::Uvx,
        package: "excel-mcp-server",
        version: "2.5.0",
        bin: None,
        extra_args: &["stdio"],
        homepage: "https://github.com/haris-musa/excel-mcp-server",
        license: "MIT",
        needs: &["files"],
    },
    CatalogItem {
        id: "powerpoint",
        runner: Runner::Uvx,
        package: "office-powerpoint-mcp-server",
        version: "2.0.7",
        bin: Some("ppt_mcp_server"),
        extra_args: &[],
        homepage: "https://github.com/GongRzhe/Office-PowerPoint-MCP-Server",
        license: "MIT",
        needs: &["files"],
    },
];

fn find(id: &str) -> Result<&'static CatalogItem, McpError> {
    CATALOG
        .iter()
        .find(|item| item.id == id)
        .ok_or_else(|| McpError::not_found(format!("unknown catalog entry: {id}")))
}

/// 写进配置的命令与参数。`windows` 单独传入，测试两种平台都能覆盖。
fn launch(item: &CatalogItem, windows: bool) -> (String, Vec<String>) {
    match item.runner {
        Runner::Npx => {
            let mut args: Vec<String> = Vec::new();
            if windows {
                args.push("/c".to_string());
                args.push("npx".to_string());
            }
            args.push("-y".to_string());
            args.push(format!("{}@{}", item.package, item.version));
            args.extend(item.extra_args.iter().map(|arg| arg.to_string()));
            let command = if windows { "cmd" } else { "npx" };
            (command.to_string(), args)
        }
        Runner::Uvx => {
            let mut args = vec![
                "--from".to_string(),
                format!("{}=={}", item.package, item.version),
                item.bin.unwrap_or(item.package).to_string(),
            ];
            args.extend(item.extra_args.iter().map(|arg| arg.to_string()));
            ("uvx".to_string(), args)
        }
    }
}

fn claude_entry(item: &CatalogItem, windows: bool) -> Value {
    let (command, args) = launch(item, windows);
    serde_json::json!({
        "type": "stdio",
        "command": command,
        "args": args,
        "env": {},
    })
}

fn codex_table(item: &CatalogItem, windows: bool) -> toml_edit::Table {
    let (command, args) = launch(item, windows);
    let mut list = toml_edit::Array::new();
    for arg in args {
        list.push(arg);
    }
    let mut table = toml_edit::Table::new();
    table.insert("command", toml_edit::value(command));
    table.insert("args", toml_edit::value(list));
    table
}

/// 预览：写进 `mcpServers` 的那一段（带服务名）。
fn claude_snippet(item: &CatalogItem, windows: bool) -> String {
    let mut wrapper = Map::new();
    wrapper.insert(item.id.to_string(), claude_entry(item, windows));
    serde_json::to_string_pretty(&Value::Object(wrapper)).unwrap_or_default()
}

/// 预览：追加到 config.toml 的那张表。
fn codex_snippet(item: &CatalogItem, windows: bool) -> String {
    let mut document = DocumentMut::new();
    let mut servers = toml_edit::Table::new();
    servers.set_implicit(true);
    servers.insert(item.id, toml_edit::Item::Table(codex_table(item, windows)));
    document.insert("mcp_servers", toml_edit::Item::Table(servers));
    document.to_string()
}

/// 配置里同名服务的参数是不是这个包（任何版本都算已添加）。
fn args_mention_package(args: &[String], item: &CatalogItem) -> bool {
    args.iter().any(|arg| {
        arg == item.package
            || arg.starts_with(&format!("{}@", item.package))
            || arg.starts_with(&format!("{}==", item.package))
    })
}

/// 目标文件里已有的服务：名字 → 参数。文件不存在时为空。
fn claude_servers(path: &Path) -> Result<Option<Map<String, Value>>, McpError> {
    if !path.is_file() {
        return Ok(None);
    }
    let raw = read_text(path)?;
    let root = parse_json(&raw, &path.to_string_lossy())?;
    Ok(Some(
        root.get("mcpServers")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default(),
    ))
}

fn claude_args(server: &Value) -> Vec<String> {
    server
        .get("args")
        .and_then(Value::as_array)
        .map(|list| list.iter().filter_map(Value::as_str).map(str::to_string).collect())
        .unwrap_or_default()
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

/// None = 没有同名服务；Some(args) = 有，附它的参数。
fn codex_server_args(document: &DocumentMut, name: &str) -> Option<Vec<String>> {
    let server = document
        .get("mcp_servers")
        .and_then(|item| item.as_table_like())
        .and_then(|servers| servers.get(name))?;
    let args = server
        .as_table_like()
        .and_then(|table| table.get("args"))
        .and_then(|item| item.as_array())
        .map(|list| list.iter().filter_map(|value| value.as_str()).map(str::to_string).collect())
        .unwrap_or_default();
    Some(args)
}

/// 在 Claude 用户级配置里新增一个服务；同名已存在报冲突，文件不存在报 not_found。
fn install_claude(path: &Path, item: &CatalogItem, windows: bool) -> Result<(), McpError> {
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
    if servers.contains_key(item.id) {
        return Err(McpError::conflict(format!(
            "an MCP server named \"{}\" already exists; it was left unchanged",
            item.id
        )));
    }
    servers.insert(item.id.to_string(), claude_entry(item, windows));
    let mut text = serde_json::to_string_pretty(&root)
        .map_err(|error| McpError::internal(error.to_string()))?;
    text.push('\n');
    crate::settings::atomic_write(path, &text).map_err(McpError::internal)
}

/// 在 Codex 用户级 config.toml 里新增一张 `[mcp_servers.<name>]`；文件不存在就新建。
fn install_codex(path: &Path, item: &CatalogItem, windows: bool) -> Result<(), McpError> {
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
    if servers.contains_key(item.id) {
        return Err(McpError::conflict(format!(
            "an MCP server named \"{}\" already exists; it was left unchanged",
            item.id
        )));
    }
    servers.insert(item.id, toml_edit::Item::Table(codex_table(item, windows)));
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| McpError::from_io(error, parent))?;
    }
    crate::settings::atomic_write(path, &document.to_string()).map_err(McpError::internal)
}

/// 一个条目对一个目标来源的状态。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct McpCatalogTarget {
    pub(crate) engine: String,
    pub(crate) source: String,
    /// 会写入的文件（展示用）。
    pub(crate) path: String,
    /// available | installed | conflict | missing_config | unreadable
    pub(crate) status: String,
    /// 将写入的内容（与实际写入同一份生成逻辑）。
    pub(crate) snippet: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) message: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct McpCatalogEntry {
    pub(crate) id: String,
    pub(crate) package: String,
    pub(crate) version: String,
    /// node | uv：本机需要装好的运行器。
    pub(crate) runtime: String,
    pub(crate) homepage: String,
    pub(crate) license: String,
    pub(crate) needs: Vec<String>,
    pub(crate) command: String,
    pub(crate) args: Vec<String>,
    pub(crate) targets: Vec<McpCatalogTarget>,
}

fn status_for(existing: Option<&Vec<String>>, item: &CatalogItem) -> &'static str {
    match existing {
        None => "available",
        Some(args) if args_mention_package(args, item) => "installed",
        Some(_) => "conflict",
    }
}

/// 生成整份清单及每个目标的状态。路径作参数，测试可指向临时文件。
fn build_catalog(claude_path: &Path, codex_path: &Path, windows: bool) -> Vec<McpCatalogEntry> {
    let claude = claude_servers(claude_path);
    let codex = codex_document(codex_path);
    CATALOG
        .iter()
        .map(|item| {
            let claude_target = {
                let (status, message) = match &claude {
                    Ok(None) => ("missing_config", None),
                    Ok(Some(servers)) => {
                        let existing = servers.get(item.id).map(claude_args);
                        (status_for(existing.as_ref(), item), None)
                    }
                    Err(error) => ("unreadable", Some(error.message.clone())),
                };
                McpCatalogTarget {
                    engine: "claude".to_string(),
                    source: SOURCE_CLAUDE_USER.to_string(),
                    path: claude_path.to_string_lossy().into_owned(),
                    status: status.to_string(),
                    snippet: claude_snippet(item, windows),
                    message,
                }
            };
            let codex_target = {
                let (status, message) = match &codex {
                    Ok(document) => {
                        let existing = codex_server_args(document, item.id);
                        (status_for(existing.as_ref(), item), None)
                    }
                    Err(error) => ("unreadable", Some(error.message.clone())),
                };
                McpCatalogTarget {
                    engine: "codex".to_string(),
                    source: SOURCE_CODEX_USER.to_string(),
                    path: codex_path.to_string_lossy().into_owned(),
                    status: status.to_string(),
                    snippet: codex_snippet(item, windows),
                    message,
                }
            };
            let (command, args) = launch(item, windows);
            McpCatalogEntry {
                id: item.id.to_string(),
                package: item.package.to_string(),
                version: item.version.to_string(),
                runtime: match item.runner {
                    Runner::Npx => "node".to_string(),
                    Runner::Uvx => "uv".to_string(),
                },
                homepage: item.homepage.to_string(),
                license: item.license.to_string(),
                needs: item.needs.iter().map(|need| need.to_string()).collect(),
                command,
                args,
                targets: vec![claude_target, codex_target],
            }
        })
        .collect()
}

/// 推荐清单 + 每个条目在 Claude / Codex 用户级配置里的状态。只读文件，不运行任何东西。
#[tauri::command]
pub(crate) async fn mcp_catalog() -> Result<Vec<McpCatalogEntry>, McpError> {
    Ok(build_catalog(
        &claude_user_config_path(),
        &codex_user_config_path(),
        cfg!(windows),
    ))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct McpCatalogInstallRequest {
    pub(crate) id: String,
    /// claude_user | codex_user
    pub(crate) source: String,
}

/// 把一个推荐条目写进目标来源；返回写入后的整份清单状态。
#[tauri::command]
pub(crate) async fn mcp_catalog_install(
    request: McpCatalogInstallRequest,
) -> Result<Vec<McpCatalogEntry>, McpError> {
    let item = find(&request.id)?;
    let claude_path = claude_user_config_path();
    let codex_path = codex_user_config_path();
    {
        let _guard = WRITE_LOCK.lock();
        match request.source.as_str() {
            SOURCE_CLAUDE_USER => install_claude(&claude_path, item, cfg!(windows))?,
            SOURCE_CODEX_USER => install_codex(&codex_path, item, cfg!(windows))?,
            _ => {
                return Err(McpError::new(
                    "readonly",
                    "one-click add is only available for Claude Code and Codex user config",
                ))
            }
        }
    }
    Ok(build_catalog(&claude_path, &codex_path, cfg!(windows)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir()
                .join(format!("ccgui-mcp-catalog-{}-{tag}", std::process::id()));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn item(id: &str) -> &'static CatalogItem {
        find(id).unwrap()
    }

    #[test]
    fn catalog_ids_are_unique_and_versions_pinned() {
        let mut ids: Vec<&str> = CATALOG.iter().map(|item| item.id).collect();
        ids.sort_unstable();
        ids.dedup();
        assert_eq!(ids.len(), CATALOG.len());
        for item in CATALOG {
            assert!(!item.version.is_empty() && item.version != "latest", "{}", item.id);
            assert!(item.homepage.starts_with("https://"), "{}", item.id);
            assert!(!item.license.is_empty(), "{}", item.id);
            for need in item.needs {
                assert!(matches!(*need, "network" | "files" | "browser"), "{need}");
            }
        }
        assert!(find("nope").is_err());
    }

    #[test]
    fn launch_lines_pin_versions_and_wrap_npx_on_windows() {
        let (command, args) = launch(item("playwright"), false);
        assert_eq!(command, "npx");
        assert_eq!(args, vec!["-y", "@playwright/mcp@0.0.86"]);
        let (command, args) = launch(item("playwright"), true);
        assert_eq!(command, "cmd");
        assert_eq!(args, vec!["/c", "npx", "-y", "@playwright/mcp@0.0.86"]);

        let (command, args) = launch(item("excel"), true);
        assert_eq!(command, "uvx");
        assert_eq!(args, vec!["--from", "excel-mcp-server==2.5.0", "excel-mcp-server", "stdio"]);
        let (_, args) = launch(item("powerpoint"), false);
        assert_eq!(
            args,
            vec!["--from", "office-powerpoint-mcp-server==2.0.7", "ppt_mcp_server"]
        );
    }

    #[test]
    fn claude_install_adds_entry_keeps_other_keys_and_refuses_duplicates() {
        let dir = TempDir::new("claude");
        let path = dir.0.join(".claude.json");
        std::fs::write(
            &path,
            "{\n  \"numStartups\": 3,\n  \"mcpServers\": {\n    \"mine\": {\"command\": \"x\"}\n  },\n  \"projects\": {}\n}\n",
        )
        .unwrap();
        install_claude(&path, item("fetch"), false).expect("install");
        let text = std::fs::read_to_string(&path).unwrap();
        let root: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(root["numStartups"], 3);
        assert_eq!(root["mcpServers"]["mine"]["command"], "x");
        assert_eq!(
            root["mcpServers"]["fetch"],
            serde_json::json!({
                "type": "stdio",
                "command": "uvx",
                "args": ["--from", "mcp-server-fetch==2026.12.5", "mcp-server-fetch"],
                "env": {}
            })
        );
        // 键序保持：numStartups 仍在 mcpServers 前、projects 在后。
        let order: Vec<&String> = root.as_object().unwrap().keys().collect();
        assert_eq!(order, vec!["numStartups", "mcpServers", "projects"]);

        let again = install_claude(&path, item("fetch"), false).unwrap_err();
        assert_eq!(again.code, "conflict");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), text);
    }

    #[test]
    fn claude_install_needs_an_existing_config() {
        let dir = TempDir::new("claude-missing");
        let path = dir.0.join(".claude.json");
        let error = install_claude(&path, item("git"), false).unwrap_err();
        assert_eq!(error.code, "not_found");
        assert!(!path.exists());
    }

    #[test]
    fn codex_install_creates_or_appends_and_keeps_comments() {
        let dir = TempDir::new("codex");
        let fresh = dir.0.join("fresh").join("config.toml");
        install_codex(&fresh, item("git"), false).expect("install into missing file");
        let created = std::fs::read_to_string(&fresh).unwrap();
        assert!(created.contains("[mcp_servers.git]"), "{created}");
        let document = codex_document(&fresh).unwrap();
        assert_eq!(
            codex_server_args(&document, "git").unwrap(),
            vec!["--from", "mcp-server-git==2026.12.5", "mcp-server-git"]
        );

        let existing = dir.0.join("config.toml");
        std::fs::write(
            &existing,
            "# my settings\nmodel = \"gpt-5\"\n\n[mcp_servers.docs]\ncommand = \"docs\" # keep\n",
        )
        .unwrap();
        install_codex(&existing, item("playwright"), true).expect("append");
        let text = std::fs::read_to_string(&existing).unwrap();
        assert!(text.starts_with("# my settings\nmodel = \"gpt-5\""), "{text}");
        assert!(text.contains("command = \"docs\" # keep"), "{text}");
        assert!(text.contains("[mcp_servers.playwright]"), "{text}");
        let document = codex_document(&existing).unwrap();
        assert_eq!(
            codex_server_args(&document, "playwright").unwrap(),
            vec!["/c", "npx", "-y", "@playwright/mcp@0.0.86"]
        );

        let again = install_codex(&existing, item("playwright"), true).unwrap_err();
        assert_eq!(again.code, "conflict");
        assert_eq!(std::fs::read_to_string(&existing).unwrap(), text);
    }

    #[test]
    fn catalog_status_reflects_each_target() {
        let dir = TempDir::new("status");
        let claude = dir.0.join(".claude.json");
        let codex = dir.0.join("config.toml");
        // Claude 配置不存在：所有条目 missing_config；Codex 文件不存在：都可添加。
        let listed = build_catalog(&claude, &codex, false);
        assert_eq!(listed.len(), CATALOG.len());
        assert!(listed.iter().all(|entry| entry.targets[0].status == "missing_config"));
        assert!(listed.iter().all(|entry| entry.targets[1].status == "available"));

        std::fs::write(
            &claude,
            "{\"mcpServers\": {\"git\": {\"command\": \"uvx\", \"args\": [\"mcp-server-git\"]}, \"fetch\": {\"command\": \"my-fetch\"}}}",
        )
        .unwrap();
        std::fs::write(&codex, "not = [valid").unwrap();
        let listed = build_catalog(&claude, &codex, false);
        let status = |id: &str, index: usize| {
            listed
                .iter()
                .find(|entry| entry.id == id)
                .map(|entry| entry.targets[index].status.clone())
                .unwrap()
        };
        assert_eq!(status("git", 0), "installed");
        assert_eq!(status("fetch", 0), "conflict");
        assert_eq!(status("excel", 0), "available");
        assert_eq!(status("excel", 1), "unreadable");
        let codex_target = &listed[0].targets[1];
        assert!(codex_target.message.is_some());
        assert!(listed[0].targets[0].snippet.contains("\"playwright\""));
        assert!(listed[0].targets[1].snippet.contains("[mcp_servers.playwright]"));
    }
}
