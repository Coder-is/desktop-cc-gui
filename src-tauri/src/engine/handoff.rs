//! 换引擎接着聊的「前文记录」文件。
//!
//! 在一个对话里从一个引擎切到另一个引擎（比如 Claude Code → Codex）时，新引擎读不到原来那个
//! CLI 自己的会话记录。前端把前面整段对话（用户和助手的原话、每次工具调用的摘要）整理成一份
//! Markdown，经这里写到 App 自己的目录 `<app_home>/handoff/<id>.md`；第一条消息的隐藏背景里只放
//! 目录、最近几轮和这个文件的路径，新模型需要更早的细节时自己读这个文件
//! （见 src/features/chat/store/engine-handoff.ts）。
//!
//! - Codex 的沙箱本来就能读任意路径；Claude 读工作区外的文件要授权，所以本机启动时把这个目录
//!   跟授权目录一起作为可读目录带上（见 `send_message` 里 `additional_dirs` 的组装；远程 WSL
//!   工作区不带——本机路径在发行版里不存在）。
//! - 文件是对话的又一份副本（工具输出里可能有密钥、日志）：每次写新文件时顺手删掉 90 天没改过
//!   的旧记录。

use std::path::{Path, PathBuf};

/// 单个记录文件的上限：前端已经按条截断工具输出，这里兜底，防止异常输入写出超大文件。
const MAX_TRANSCRIPT_BYTES: usize = 8 * 1024 * 1024;
/// 超过这么久没改过的记录文件，在下次写入时清掉。
const RETENTION: std::time::Duration = std::time::Duration::from_secs(90 * 24 * 60 * 60);

pub(crate) fn handoff_dir() -> PathBuf {
    crate::paths::app_home().join("handoff")
}

/// 本机启动时要带上的可读目录；从没切换过引擎（目录还不存在）时不带。
pub(crate) fn readable_dir() -> Option<String> {
    let dir = handoff_dir();
    dir.is_dir().then(|| dir.to_string_lossy().to_string())
}

/// 文件名只用前端生成的 id（UUID）：不允许路径分隔符和点，写不出这个目录。
fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn write_in(dir: &Path, id: &str, content: &str) -> Result<PathBuf, String> {
    if !valid_id(id) {
        return Err("invalid handoff id".to_string());
    }
    if content.len() > MAX_TRANSCRIPT_BYTES {
        return Err("handoff transcript exceeds 8MB".to_string());
    }
    std::fs::create_dir_all(dir).map_err(|e| format!("create handoff dir: {e}"))?;
    prune_in(dir, RETENTION);
    let path = dir.join(format!("{id}.md"));
    std::fs::write(&path, content).map_err(|e| format!("write handoff transcript: {e}"))?;
    Ok(path)
}

/// 删掉超过 `max_age` 没改过的 `.md` 记录；读不到时间的、别的文件都不动。
fn prune_in(dir: &Path, max_age: std::time::Duration) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let now = std::time::SystemTime::now();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("md") {
            continue;
        }
        let Ok(modified) = entry.metadata().and_then(|meta| meta.modified()) else {
            continue;
        };
        let expired = now
            .duration_since(modified)
            .map(|age| age > max_age)
            .unwrap_or(false);
        if expired {
            let _ = std::fs::remove_file(&path);
        }
    }
}

/// 写一份前文记录，返回文件的绝对路径。
#[tauri::command]
pub fn write_handoff_transcript(id: String, content: String) -> Result<String, String> {
    write_in(&handoff_dir(), &id, &content).map(|path| path.to_string_lossy().to_string())
}

fn delete_in(dir: &Path, id: &str) -> Result<(), String> {
    if !valid_id(id) {
        return Err("invalid handoff id".to_string());
    }
    match std::fs::remove_file(dir.join(format!("{id}.md"))) {
        Ok(()) => Ok(()),
        // 已经被清理掉（过期删除、手动删除）：当作删好了。
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("delete handoff transcript: {e}")),
    }
}

/// 对话删除时一起删掉它的前文记录。
#[tauri::command]
pub fn delete_handoff_transcript(id: String) -> Result<(), String> {
    delete_in(&handoff_dir(), &id)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "ccgui-handoff-test-{name}-{}",
            uuid::Uuid::new_v4()
        ))
    }

    #[test]
    fn writes_the_transcript_as_markdown_named_by_id() {
        let dir = scratch("write");
        let path = write_in(&dir, "3f2a-handoff_1", "# 前文").unwrap();
        assert_eq!(path, dir.join("3f2a-handoff_1.md"));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "# 前文");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_ids_that_could_leave_the_directory() {
        let dir = scratch("ids");
        let long = "a".repeat(65);
        for id in ["", "../x", "a/b", "a\\b", "x.md", "..", long.as_str()] {
            assert!(write_in(&dir, id, "x").is_err(), "id {id:?} must be rejected");
        }
        // Rejected before anything touches the disk.
        assert!(!dir.exists());
    }

    #[test]
    fn rejects_an_oversized_transcript() {
        let dir = scratch("big");
        let big = "x".repeat(MAX_TRANSCRIPT_BYTES + 1);
        assert!(write_in(&dir, "big", &big).is_err());
        assert!(!dir.exists());
    }

    #[test]
    fn deletes_a_record_by_id_and_tolerates_a_missing_one() {
        let dir = scratch("delete");
        let path = write_in(&dir, "gone", "x").unwrap();
        delete_in(&dir, "gone").unwrap();
        assert!(!path.exists());
        // Already pruned or removed by hand: still fine.
        delete_in(&dir, "gone").unwrap();
        // Ids that could reach outside the directory are refused.
        assert!(delete_in(&dir, "../gone").is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn prunes_only_markdown_records_older_than_the_retention() {
        let dir = scratch("prune");
        std::fs::create_dir_all(&dir).unwrap();
        let old_md = dir.join("old.md");
        let fresh_md = dir.join("fresh.md");
        let old_other = dir.join("notes.txt");
        for path in [&old_md, &fresh_md, &old_other] {
            std::fs::write(path, "x").unwrap();
        }
        let an_hour_ago = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
        for path in [&old_md, &old_other] {
            std::fs::OpenOptions::new()
                .write(true)
                .open(path)
                .unwrap()
                .set_modified(an_hour_ago)
                .unwrap();
        }
        prune_in(&dir, std::time::Duration::from_secs(60));
        assert!(!old_md.exists(), "an old record is removed");
        assert!(fresh_md.exists(), "a recent record stays");
        assert!(old_other.exists(), "files that are not records stay");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
