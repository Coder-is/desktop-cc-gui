//! 设置 → 提示词 → 全局记忆文件：各 CLI 每次会话开始都会读的用户级指令文件。
//!
//! 只列能从本仓库代码或官方文档确认读取位置的：
//! - Claude Code：`<配置目录>/CLAUDE.md`，配置目录默认 `~/.claude`，设了
//!   `CLAUDE_CONFIG_DIR` 就是它（官方 memory 文档「User instructions」）；
//! - Codex：`<Codex home>/AGENTS.md`，home 与本应用其它 Codex 功能同一解析
//!   （设置页自定义目录 > `CODEX_HOME` > `~/.codex`）。同目录有非空的
//!   `AGENTS.override.md` 时 Codex 读它、不读 AGENTS.md（官方 AGENTS.md 文档），界面提示；
//! - OpenCode：`<配置目录>/opencode/AGENTS.md`（官方 rules 文档的全局文件；配置目录与本应用
//!   读 opencode.json 的同一个）。这个文件不存在时 OpenCode 改读 `~/.claude/CLAUDE.md`，界面提示。
//!
//! 约束：
//! - 前端只传引擎 id，路径一律由后端解析，不接受前端给的路径；
//! - 只编辑 UTF-8 文本（保留 BOM 与换行风格）；超过上限的文件不载入编辑器；
//! - 保存 = 比对打开时的内容哈希（文件被别的程序改过 / 删掉 / 新建都算），不一致就以
//!   `conflict` 拒绝，用户确认覆盖后才带 `force` 重写；首次改写前备份原文件，原子写；
//! - 只读写这几个文件本身，不在组件挂载时创建或修改任何东西。

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

/// 编辑器能载入的上限：记忆文件是给模型读的指令，远小于这个值。
const MAX_BYTES: u64 = 1024 * 1024;

const UTF8_BOM: &[u8] = &[0xEF, 0xBB, 0xBF];

static WRITE_LOCK: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryFileError {
    /// not_found | conflict | too_large | encoding | invalid_input | io
    code: &'static str,
    message: String,
}

impl MemoryFileError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
    fn io(error: std::io::Error, path: &Path) -> Self {
        Self::new("io", format!("{}: {error}", path.display()))
    }
}

/// 一个引擎的全局记忆文件位置。
struct Target {
    engine: &'static str,
    path: PathBuf,
    /// 存在且非空时，引擎读它而不读 `path`。
    override_path: Option<PathBuf>,
    /// `path` 不存在时引擎改读的文件。
    fallback: Option<PathBuf>,
}

const ENGINES: &[&str] = &["claude", "codex", "opencode"];

fn target(engine: &str) -> Result<Target, MemoryFileError> {
    match engine {
        "claude" => Ok(Target {
            engine: "claude",
            path: crate::engine::engine_home(Some("CLAUDE_CONFIG_DIR"), ".claude").join("CLAUDE.md"),
            override_path: None,
            fallback: None,
        }),
        "codex" => {
            let home = crate::engine::codex_home();
            Ok(Target {
                engine: "codex",
                path: home.join("AGENTS.md"),
                override_path: Some(home.join("AGENTS.override.md")),
                fallback: None,
            })
        }
        "opencode" => Ok(Target {
            engine: "opencode",
            path: crate::engine::engine_home(Some("XDG_CONFIG_HOME"), ".config")
                .join("opencode")
                .join("AGENTS.md"),
            override_path: None,
            fallback: Some(crate::paths::home_dir().join(".claude").join("CLAUDE.md")),
        }),
        other => Err(MemoryFileError::new(
            "invalid_input",
            format!("no global memory file is known for {other}"),
        )),
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryFileInfo {
    pub engine: String,
    pub path: String,
    pub exists: bool,
    pub size: Option<u64>,
    /// 修改时间（Unix 毫秒）。
    pub modified_ms: Option<i64>,
    /// 引擎实际读的是这个文件（Codex 的 AGENTS.override.md）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub overridden_by: Option<String>,
    /// 文件不存在时引擎改读这个（OpenCode 读 ~/.claude/CLAUDE.md）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryFileContent {
    pub info: MemoryFileInfo,
    /// 去掉 BOM 后的文本；文件不存在时为空串。
    pub content: String,
    /// 打开时的内容哈希（文件不存在为空串）；保存时比对。
    pub version: String,
    /// lf | crlf：保存时按原文件的换行写回。
    pub line_ending: String,
    pub bom: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryFileWriteRequest {
    pub engine: String,
    pub content: String,
    /// 打开时的 `version`；空串表示打开时文件不存在（创建）。
    pub expected_version: String,
    /// 用户看过冲突提示后选择覆盖。
    #[serde(default)]
    pub force: bool,
    #[serde(default)]
    pub line_ending: Option<String>,
    #[serde(default)]
    pub bom: bool,
}

fn hash(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn info_of(target: &Target) -> MemoryFileInfo {
    let meta = std::fs::metadata(&target.path).ok().filter(|meta| meta.is_file());
    let overridden_by = target.override_path.as_ref().filter(|path| {
        std::fs::read_to_string(path)
            .map(|text| !text.trim().is_empty())
            .unwrap_or(false)
    });
    MemoryFileInfo {
        engine: target.engine.to_string(),
        path: target.path.to_string_lossy().into_owned(),
        exists: meta.is_some(),
        size: meta.as_ref().map(|meta| meta.len()),
        modified_ms: meta.as_ref().and_then(|meta| meta.modified().ok()).and_then(|time| {
            time.duration_since(std::time::UNIX_EPOCH)
                .ok()
                .map(|duration| duration.as_millis() as i64)
        }),
        overridden_by: overridden_by.map(|path| path.to_string_lossy().into_owned()),
        fallback: if meta.is_none() {
            target
                .fallback
                .as_ref()
                .map(|path| path.to_string_lossy().into_owned())
        } else {
            None
        },
    }
}

/// 当前磁盘上的原始字节；不存在为 None。
fn current_bytes(path: &Path) -> Result<Option<Vec<u8>>, MemoryFileError> {
    match std::fs::metadata(path) {
        Ok(meta) if !meta.is_file() => Err(MemoryFileError::new(
            "invalid_input",
            format!("{} is not a file", path.display()),
        )),
        Ok(meta) if meta.len() > MAX_BYTES => Err(MemoryFileError::new(
            "too_large",
            format!("{} is larger than 1 MiB", path.display()),
        )),
        Ok(_) => std::fs::read(path)
            .map(Some)
            .map_err(|error| MemoryFileError::io(error, path)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(MemoryFileError::io(error, path)),
    }
}

fn read_target(target: &Target) -> Result<MemoryFileContent, MemoryFileError> {
    let bytes = current_bytes(&target.path)?;
    let (content, version, bom) = match &bytes {
        None => (String::new(), String::new(), false),
        Some(bytes) => {
            let bom = bytes.starts_with(UTF8_BOM);
            let payload = if bom { &bytes[UTF8_BOM.len()..] } else { &bytes[..] };
            let text = std::str::from_utf8(payload).map_err(|_| {
                MemoryFileError::new(
                    "encoding",
                    format!("{} is not UTF-8 text", target.path.display()),
                )
            })?;
            (text.to_string(), hash(bytes), bom)
        }
    };
    let crlf = content.matches("\r\n").count();
    let lf = content.matches('\n').count() - crlf;
    Ok(MemoryFileContent {
        info: info_of(target),
        line_ending: if crlf > 0 && crlf >= lf { "crlf" } else { "lf" }.to_string(),
        content,
        version,
        bom,
    })
}

fn write_target(
    target: &Target,
    request: &MemoryFileWriteRequest,
) -> Result<MemoryFileContent, MemoryFileError> {
    if request.content.contains('\0') {
        return Err(MemoryFileError::new("invalid_input", "text must not contain NUL"));
    }
    if request.content.len() as u64 > MAX_BYTES {
        return Err(MemoryFileError::new("too_large", "text is larger than 1 MiB"));
    }
    let _guard = WRITE_LOCK.lock();
    let current = current_bytes(&target.path)?;
    let current_version = current.as_deref().map(hash).unwrap_or_default();
    if !request.force && current_version != request.expected_version {
        return Err(MemoryFileError::new(
            "conflict",
            format!(
                "{} changed on disk after it was opened",
                target.path.display()
            ),
        ));
    }
    let normalized = request.content.replace("\r\n", "\n");
    let mut text = match request.line_ending.as_deref() {
        Some("crlf") => normalized.replace('\n', "\r\n"),
        _ => normalized,
    };
    if request.bom {
        text.insert(0, '\u{feff}');
    }
    if let Some(parent) = target.path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| MemoryFileError::io(error, parent))?;
    }
    crate::first_write_backup::backup_once(&target.path, target.engine)
        .map_err(|message| MemoryFileError::new("io", message))?;
    crate::settings::atomic_write(&target.path, &text)
        .map_err(|message| MemoryFileError::new("io", message))?;
    read_target(target)
}

/// 所有已知引擎的全局记忆文件（路径、是否存在、大小、修改时间）。只读元数据。
#[tauri::command]
pub fn memory_files_list() -> Vec<MemoryFileInfo> {
    ENGINES
        .iter()
        .filter_map(|engine| target(engine).ok())
        .map(|target| info_of(&target))
        .collect()
}

/// 打开一个引擎的全局记忆文件（文件不存在时内容为空、版本为空串）。
#[tauri::command]
pub fn memory_file_read(engine: String) -> Result<MemoryFileContent, MemoryFileError> {
    read_target(&target(&engine)?)
}

/// 保存（不存在时创建）：内容哈希对不上就以 `conflict` 拒绝，除非 `force`。
#[tauri::command]
pub fn memory_file_write(
    request: MemoryFileWriteRequest,
) -> Result<MemoryFileContent, MemoryFileError> {
    write_target(&target(&request.engine)?, &request)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Scratch(PathBuf);
    impl Scratch {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "ccgui-memory-files-{}-{tag}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
        fn target(&self, engine: &'static str) -> Target {
            Target {
                engine,
                path: self.0.join("home").join("AGENTS.md"),
                override_path: Some(self.0.join("home").join("AGENTS.override.md")),
                fallback: Some(self.0.join(".claude").join("CLAUDE.md")),
            }
        }
    }
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn request(content: &str, expected: &str) -> MemoryFileWriteRequest {
        MemoryFileWriteRequest {
            engine: "codex".into(),
            content: content.into(),
            expected_version: expected.into(),
            force: false,
            line_ending: None,
            bom: false,
        }
    }

    fn cleanup_backup(path: &Path, group: &str) {
        let backup = crate::first_write_backup::backup_path(path, group);
        for extension in ["orig", "absent", "path"] {
            let _ = std::fs::remove_file(backup.with_extension(extension));
        }
    }

    #[test]
    fn creating_a_missing_file_reports_it_and_leaves_an_absent_marker() {
        let scratch = Scratch::new("create");
        let target = scratch.target("codex");
        let opened = read_target(&target).unwrap();
        assert!(!opened.info.exists);
        assert_eq!(opened.content, "");
        assert_eq!(opened.version, "");
        // 不存在时提示引擎改读的文件。
        assert!(opened.info.fallback.is_some());
        let saved = write_target(&target, &request("# rules\n", "")).unwrap();
        assert!(saved.info.exists);
        assert_eq!(saved.info.size, Some(8));
        assert!(saved.info.modified_ms.is_some());
        assert!(saved.info.fallback.is_none());
        assert_eq!(std::fs::read_to_string(&target.path).unwrap(), "# rules\n");
        assert!(crate::first_write_backup::absent_marker(&target.path, "codex").exists());
        cleanup_backup(&target.path, "codex");
    }

    #[test]
    fn saving_keeps_bom_and_crlf_and_backs_up_the_original_once() {
        let scratch = Scratch::new("crlf");
        let target = scratch.target("claude");
        std::fs::create_dir_all(target.path.parent().unwrap()).unwrap();
        let original = b"\xEF\xBB\xBFline one\r\nline two\r\n";
        std::fs::write(&target.path, original).unwrap();
        let opened = read_target(&target).unwrap();
        assert!(opened.bom);
        assert_eq!(opened.line_ending, "crlf");
        assert_eq!(opened.content, "line one\r\nline two\r\n");
        // 编辑器里的文本是 LF；保存时按原文件的换行与 BOM 写回。
        let saved = write_target(
            &target,
            &MemoryFileWriteRequest {
                engine: "claude".into(),
                content: "line one\nline 2\n".into(),
                expected_version: opened.version.clone(),
                force: false,
                line_ending: Some(opened.line_ending.clone()),
                bom: opened.bom,
            },
        )
        .unwrap();
        assert_eq!(
            std::fs::read(&target.path).unwrap(),
            b"\xEF\xBB\xBFline one\r\nline 2\r\n"
        );
        let backup = crate::first_write_backup::backup_path(&target.path, "claude");
        assert_eq!(
            std::fs::read(&backup).unwrap(),
            "\u{feff}line one\r\nline two\r\n".as_bytes()
        );
        // 第二次保存不动备份。
        write_target(
            &target,
            &MemoryFileWriteRequest {
                engine: "claude".into(),
                content: "again\n".into(),
                expected_version: saved.version,
                force: false,
                line_ending: Some("crlf".into()),
                bom: true,
            },
        )
        .unwrap();
        assert_eq!(
            std::fs::read(&backup).unwrap(),
            "\u{feff}line one\r\nline two\r\n".as_bytes()
        );
        cleanup_backup(&target.path, "claude");
    }

    #[test]
    fn a_file_changed_on_disk_after_opening_is_a_conflict_until_forced() {
        let scratch = Scratch::new("conflict");
        let target = scratch.target("codex");
        std::fs::create_dir_all(target.path.parent().unwrap()).unwrap();
        std::fs::write(&target.path, "v1\n").unwrap();
        let opened = read_target(&target).unwrap();
        // 别的程序改了文件。
        std::fs::write(&target.path, "v1 edited elsewhere\n").unwrap();
        let error = write_target(&target, &request("mine\n", &opened.version)).unwrap_err();
        assert_eq!(error.code, "conflict");
        assert_eq!(
            std::fs::read_to_string(&target.path).unwrap(),
            "v1 edited elsewhere\n"
        );
        // 打开时不存在、保存前被别人创建：同样算冲突。
        let missing = Scratch::new("conflict-created");
        let created = missing.target("codex");
        let opened_missing = read_target(&created).unwrap();
        std::fs::create_dir_all(created.path.parent().unwrap()).unwrap();
        std::fs::write(&created.path, "someone else\n").unwrap();
        let error = write_target(&created, &request("mine\n", &opened_missing.version)).unwrap_err();
        assert_eq!(error.code, "conflict");
        // 用户确认覆盖。
        let mut forced = request("mine\n", &opened.version);
        forced.force = true;
        write_target(&target, &forced).unwrap();
        assert_eq!(std::fs::read_to_string(&target.path).unwrap(), "mine\n");
        cleanup_backup(&target.path, "codex");
    }

    #[test]
    fn codex_override_file_is_reported_and_non_utf8_is_refused() {
        let scratch = Scratch::new("override");
        let target = scratch.target("codex");
        std::fs::create_dir_all(target.path.parent().unwrap()).unwrap();
        std::fs::write(&target.path, "base\n").unwrap();
        assert!(read_target(&target).unwrap().info.overridden_by.is_none());
        // 空白的 override 不算数（Codex 只用第一个非空文件）。
        std::fs::write(target.override_path.as_ref().unwrap(), "  \n").unwrap();
        assert!(read_target(&target).unwrap().info.overridden_by.is_none());
        std::fs::write(target.override_path.as_ref().unwrap(), "override\n").unwrap();
        assert!(read_target(&target).unwrap().info.overridden_by.is_some());
        std::fs::write(&target.path, [0xC4u8, 0xE3, 0xBA, 0xC3]).unwrap();
        assert_eq!(read_target(&target).unwrap_err().code, "encoding");
    }

    #[test]
    fn only_known_engines_resolve() {
        assert!(target("claude").is_ok());
        assert!(target("codex").is_ok());
        assert!(target("opencode").is_ok());
        assert_eq!(target("../etc").err().unwrap().code, "invalid_input");
        assert_eq!(target("kimi").err().unwrap().code, "invalid_input");
    }

    #[test]
    fn oversized_or_nul_text_is_refused_before_touching_the_file() {
        let scratch = Scratch::new("limits");
        let target = scratch.target("codex");
        let huge = "x".repeat(MAX_BYTES as usize + 1);
        assert_eq!(write_target(&target, &request(&huge, "")).unwrap_err().code, "too_large");
        assert_eq!(
            write_target(&target, &request("a\0b", "")).unwrap_err().code,
            "invalid_input"
        );
        assert!(!target.path.exists());
        assert!(!crate::first_write_backup::absent_marker(&target.path, "codex").exists());
    }

    #[test]
    fn claude_memory_follows_the_claude_config_dir() {
        let _guard = crate::paths::HOME_ENV_LOCK.lock();
        let scratch = Scratch::new("claude-dir");
        let previous = std::env::var_os("CLAUDE_CONFIG_DIR");
        std::env::set_var("CLAUDE_CONFIG_DIR", scratch.0.join("custom"));
        let resolved = target("claude").unwrap().path;
        match previous {
            Some(value) => std::env::set_var("CLAUDE_CONFIG_DIR", value),
            None => std::env::remove_var("CLAUDE_CONFIG_DIR"),
        }
        assert_eq!(resolved, scratch.0.join("custom").join("CLAUDE.md"));
    }
}
