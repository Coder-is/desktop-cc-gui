//! 本应用第一次改写用户本机的 CLI 文件（`~/.claude.json`、`$CODEX_HOME/config.toml`、
//! `~/.claude/CLAUDE.md` …）之前，把原文件备份到 app home 的 `config-backups/`。
//!
//! - 只备份一次：之后的改写不再碰这份备份，它始终是本应用第一次动这个文件之前的原样；
//! - 文件当时还不存在就留一个 `.absent` 标记（说明这个文件是本应用新建的），之后同样不再备份；
//! - 备份名带原路径的短哈希：同名文件来自不同目录（比如换过 CODEX_HOME）不会互相覆盖；
//!   旁边的 `.path` 记下原路径，手动恢复时知道它属于哪个文件；
//! - 备份失败就不写：调用方拿到错误后不应继续改写原文件。
//!
//! 测试构建把备份根目录放进进程私有的临时目录，单测不会往真实的 app home 里写。

use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

fn backup_root() -> PathBuf {
    #[cfg(test)]
    {
        std::env::temp_dir().join(format!("ccgui-config-backups-test-{}", std::process::id()))
    }
    #[cfg(not(test))]
    {
        crate::paths::app_home().join("config-backups")
    }
}

/// 分组目录名只留安全字符（引擎 id 本来就是），防止拼出路径分隔符。
fn sanitize(group: &str) -> String {
    let cleaned: String = group
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    if cleaned.is_empty() {
        "other".to_string()
    } else {
        cleaned
    }
}

/// `path` 的备份位置（不创建任何东西）：`<root>/<group>/<文件名>.<路径哈希>.orig`。
pub(crate) fn backup_path(path: &Path, group: &str) -> PathBuf {
    let digest = Sha256::digest(path.to_string_lossy().as_bytes());
    let short: String = digest.iter().take(4).map(|byte| format!("{byte:02x}")).collect();
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "file".to_string());
    backup_root()
        .join(sanitize(group))
        .join(format!("{name}.{short}.orig"))
}

/// 文件当时不存在时留下的标记。
pub(crate) fn absent_marker(path: &Path, group: &str) -> PathBuf {
    backup_path(path, group).with_extension("absent")
}

/// 第一次改写 `path` 前调用：已有备份或标记就什么都不做；否则备份原文件（或留下
/// 「原本不存在」的标记）。备份与原文件一样只给本人读写（`settings::atomic_write`）。
pub(crate) fn backup_once(path: &Path, group: &str) -> Result<(), String> {
    let backup = backup_path(path, group);
    let absent = absent_marker(path, group);
    if backup.exists() || absent.exists() {
        return Ok(());
    }
    let dir = backup
        .parent()
        .ok_or_else(|| "backup path has no parent".to_string())?;
    std::fs::create_dir_all(dir).map_err(|e| format!("mkdir {}: {e}", dir.display()))?;
    match std::fs::read_to_string(path) {
        Ok(original) => crate::settings::atomic_write(&backup, &original)?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            crate::settings::atomic_write(&absent, "")?
        }
        Err(error) => return Err(format!("backup {}: {error}", path.display())),
    }
    // 原路径只是方便人工恢复的说明，写不成不影响备份本身。
    let _ = crate::settings::atomic_write(
        &backup.with_extension("path"),
        &format!("{}\n", path.display()),
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "ccgui-config-backup-src-{}-{tag}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn first_write_keeps_the_original_and_later_writes_do_not_replace_it() {
        let dir = scratch("once");
        let file = dir.join("config.toml");
        std::fs::write(&file, "# original\nmodel = \"a\"\n").unwrap();
        backup_once(&file, "codex").unwrap();
        let backup = backup_path(&file, "codex");
        assert_eq!(
            std::fs::read_to_string(&backup).unwrap(),
            "# original\nmodel = \"a\"\n"
        );
        assert!(std::fs::read_to_string(backup.with_extension("path"))
            .unwrap()
            .contains("config.toml"));
        // 之后再改：备份仍是第一次之前的原样。
        std::fs::write(&file, "model = \"b\"\n").unwrap();
        backup_once(&file, "codex").unwrap();
        assert_eq!(
            std::fs::read_to_string(&backup).unwrap(),
            "# original\nmodel = \"a\"\n"
        );
        let _ = std::fs::remove_file(&backup);
        let _ = std::fs::remove_file(backup.with_extension("path"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_missing_file_leaves_an_absent_marker_once() {
        let dir = scratch("absent");
        let file = dir.join("AGENTS.md");
        backup_once(&file, "codex").unwrap();
        let marker = absent_marker(&file, "codex");
        assert!(marker.exists());
        assert!(!backup_path(&file, "codex").exists());
        // 本应用建好文件之后再改：不把自己写的内容当原件备份。
        std::fs::write(&file, "mine").unwrap();
        backup_once(&file, "codex").unwrap();
        assert!(!backup_path(&file, "codex").exists());
        let _ = std::fs::remove_file(&marker);
        let _ = std::fs::remove_file(backup_path(&file, "codex").with_extension("path"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn same_file_name_in_different_directories_gets_separate_backups() {
        let a = Path::new("/home/u/.codex/config.toml");
        let b = Path::new("/home/u/other-codex/config.toml");
        assert_ne!(backup_path(a, "codex"), backup_path(b, "codex"));
        assert!(backup_path(a, "../evil")
            .to_string_lossy()
            .contains("evil"));
        assert!(!backup_path(a, "../evil")
            .strip_prefix(backup_root())
            .unwrap()
            .to_string_lossy()
            .contains(".."));
    }
}
