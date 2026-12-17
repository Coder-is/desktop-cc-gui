//! Every copy of a CLI on this machine, for the CLI 管理 overview page
//! (设置 → CLI 管理 → 全部 CLI): where each copy is, how it got there, its
//! version, whether it runs — and which one the app actually runs
//! (`engine_bin`).
//!
//! Two copies of one CLI are a classic trap: `npm i -g` updates the npm copy
//! while an older native copy earlier in the search order keeps running, or
//! nvm leaves one copy per Node version and the old one wins. The page lists
//! the other copies under 「另有 N 处安装」, and before an update says which
//! copy the update writes to and whether the CLI in use changes afterwards.
//!
//! Lookup only checks whether the CLI's file names exist in known
//! directories — PATH, the resolver's extra install dirs (resolve.rs) and the
//! global bin dirs of Node version managers — never a disk walk. Every copy
//! found runs `--version` with the header probe's spawn (`command_for_binary`
//! + `run_capture`: timeout, hidden console, kill-on-close), at most
//! [`PROBE_CONCURRENCY`] at a time, and only when the user opens the page or
//! presses 检查更新 — never at startup, on focus or on a timer. PowerShell
//! scripts are listed but never run, and nothing is ever uninstalled or
//! deleted: the page only shows the command a user may copy.

use std::ffi::{OsStr, OsString};
use std::path::{Component, Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tokio::sync::{Mutex as AsyncMutex, Semaphore};

use super::{
    beside_npm_package, checked_engine, installer_package, is_bare_name, latest_version_for,
    npm_package, parse_version, run_capture, update_kind, version_status, CliProbe,
    CliVersionStatus, CLI_VERSION_TIMEOUT,
};
use crate::engine::{command_for_binary, resolve};

/// `--version` probes (and the npm prefix query) running at once, across
/// every engine the page asks about.
const PROBE_CONCURRENCY: usize = 4;
static PROBE_SLOTS: LazyLock<Semaphore> = LazyLock::new(|| Semaphore::new(PROBE_CONCURRENCY));

/// One lookup at a time: the first warms the resolver's directory cache
/// (which may ask npm for its prefix), the rest reuse it instead of each
/// asking npm again.
static SCAN_LOCK: Mutex<()> = Mutex::new(());

/// Copies listed per CLI; a machine with dozens of Node versions still gets
/// a bounded number of `--version` runs.
const MAX_COPIES: usize = 24;

/// `npm config get prefix` is a node start-up; a busy machine can take a
/// few seconds.
const NPM_PREFIX_TIMEOUT: Duration = Duration::from_secs(5);
/// The npm install directory is shared by every npm engine of one check.
const NPM_DIR_TTL: Duration = Duration::from_secs(30);
static NPM_BIN_DIR: LazyLock<AsyncMutex<Option<(String, Option<PathBuf>, Instant)>>> =
    LazyLock::new(|| AsyncMutex::new(None));

/// Chars of a failed probe's output kept for the page.
const DETAIL_CAP: usize = 300;
/// Files larger than this are programs, not package-manager wrapper scripts.
const SHIM_MAX_BYTES: u64 = 64 * 1024;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CliInstallation {
    /// The copy as found in its directory (what a shell would run); for the
    /// copy in use, exactly what the app runs.
    pub path: String,
    /// "npm" | "native" | "download" | "custom" (the configured path).
    pub source: &'static str,
    /// First line of a successful `--version`.
    pub version: Option<String>,
    /// None: not run (PowerShell scripts are never probed).
    pub runnable: Option<bool>,
    /// Why it does not run: "spawn" | "exit" | "timeout".
    pub failure: Option<&'static str>,
    /// The error or the output behind `failure`, clipped.
    pub detail: Option<String>,
    /// The copy the app runs.
    pub active: bool,
    /// The resolver reaches it; false for a copy only found in a version
    /// manager's directory that neither PATH nor the resolver covers.
    pub on_search_path: bool,
    /// Copyable removal command for a package-manager install of it. Shown,
    /// never run.
    pub uninstall_command: Option<String>,
}

/// Where the app's install / update of this CLI writes (the header's
/// one-click flow, `update_kind`), compared with the copy in use.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CliUpdateTarget {
    /// "npm" | "native" | "download"
    pub kind: &'static str,
    /// Directory the update writes to; None when it cannot be determined.
    pub dir: Option<String>,
    /// The update replaces the copy in use where it is.
    pub in_place: bool,
    /// After the update the app runs the updated copy; None = unknown.
    pub takes_effect: Option<bool>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CliInstallReport {
    pub engine: String,
    /// What the header's `cli_version_status` reports, from the same probe
    /// of the copy in use (one `--version` per copy, not two).
    pub status: CliVersionStatus,
    /// The program the app runs; None when nothing was found.
    pub active_path: Option<String>,
    pub active_source: Option<&'static str>,
    /// The copy in use first, then the others in search order.
    pub installs: Vec<CliInstallation>,
    /// Two or more copies, and their versions differ or some run and some
    /// do not. Same version twice, both working, is not a conflict.
    pub conflict: bool,
    /// None when nothing is installed or the engine has no update channel.
    pub update_target: Option<CliUpdateTarget>,
}

#[tauri::command]
pub async fn cli_installations(engine: String) -> Result<CliInstallReport, String> {
    let engine = checked_engine(&engine)?;
    let scan_engine = engine.clone();
    // engine_bin / the resolver's extra dirs may run `npm config get prefix`
    // (cached 30s) and every lookup is a file stat: off the async workers.
    let scan = tokio::task::spawn_blocking(move || {
        let _one_at_a_time = SCAN_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        scan(&scan_engine)
    })
    .await
    .map_err(|e| format!("CLI 安装检测任务异常结束：{e}"))?;
    let probes = futures_util::future::join_all(
        scan.copies
            .iter()
            .map(|copy| probe_copy(&copy.path, &scan.search_path)),
    );
    let (probes, latest, update_target) = tokio::join!(
        probes,
        latest_version_for(&engine, scan.kind),
        update_target(&engine, &scan)
    );
    Ok(build_report(&engine, &scan, probes, latest, update_target))
}

// ==================== Lookup ====================

/// One copy found on disk.
struct Located {
    /// The entry as found in its directory.
    path: PathBuf,
    /// Index of its directory in the resolver's search order; None for a
    /// version-manager directory the resolver never searches.
    rank: Option<usize>,
    identity: Identity,
}

/// What makes two directory entries one copy: the same file behind
/// symlinks, hard links or a different letter case — volume + file index on
/// Windows, device + inode elsewhere. The canonical path is the fallback for
/// a file whose identity cannot be read.
struct Identity {
    id: Option<(u64, u64)>,
    real: PathBuf,
}

impl Identity {
    fn of(path: &Path) -> Self {
        Self {
            id: file_id(path),
            real: dunce::canonicalize(path).unwrap_or_else(|_| path.to_path_buf()),
        }
    }

    fn same(&self, other: &Self) -> bool {
        match (self.id, other.id) {
            (Some(a), Some(b)) => a == b,
            _ => path_key(&self.real) == path_key(&other.real),
        }
    }
}

/// (device, inode) of the file `path` names, links followed.
#[cfg(unix)]
fn file_id(path: &Path) -> Option<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    let meta = std::fs::metadata(path).ok()?;
    Some((meta.dev(), meta.ino()))
}

/// (volume serial, file index) of the file `path` names, links followed: a
/// read-only handle, nothing else (no write, no execute).
#[cfg(windows)]
fn file_id(path: &Path) -> Option<(u64, u64)> {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };
    let file = std::fs::File::open(path).ok()?;
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info) }.ok()?;
    let index = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
    Some((u64::from(info.dwVolumeSerialNumber), index))
}

#[cfg(not(any(unix, windows)))]
fn file_id(_path: &Path) -> Option<(u64, u64)> {
    None
}

/// Comparable form of a path: `/` separators, no trailing one, and
/// case-insensitive on Windows like its file systems.
fn path_key(path: &Path) -> String {
    let text = path.to_string_lossy().replace('\\', "/");
    let trimmed = text.trim_end_matches('/');
    let text = if trimmed.is_empty() { text.as_str() } else { trimmed };
    if cfg!(windows) {
        text.to_lowercase()
    } else {
        text.to_string()
    }
}

fn same_dir(a: &Path, b: &Path) -> bool {
    path_key(a) == path_key(b)
}

/// Add a search directory once. Relative PATH entries (`.`, an empty
/// segment) are skipped: they name whatever directory the app happens to
/// run in, and nothing found there is ever run.
fn push_dir(dirs: &mut Vec<PathBuf>, dir: PathBuf) {
    if dir.is_absolute() && !dirs.iter().any(|seen| same_dir(seen, &dir)) {
        dirs.push(dir);
    }
}

/// Directories the resolver searches, in its order (resolve::find_cli_binary):
/// Windows checks the well-known install dirs before PATH, elsewhere PATH
/// comes first and the extra dirs follow.
fn resolver_dirs(path_var: Option<&OsStr>, extras: &[PathBuf]) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if cfg!(windows) {
        for dir in extras {
            push_dir(&mut dirs, dir.clone());
        }
    }
    if let Some(path_var) = path_var {
        for dir in std::env::split_paths(path_var) {
            push_dir(&mut dirs, dir);
        }
    }
    for dir in extras {
        if dir.is_dir() {
            push_dir(&mut dirs, dir.clone());
        }
    }
    dirs
}

/// Each child directory of `root` (one level, sorted), joined with `sub`.
fn push_versions(dirs: &mut Vec<PathBuf>, root: &Path, sub: &[&str]) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    let mut children: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.is_dir())
        .collect();
    children.sort();
    for mut dir in children {
        for part in sub {
            dir.push(part);
        }
        dirs.push(dir);
    }
}

/// Global bin directories of Node version managers and package managers —
/// one per Node version (nvm, fnm, mise, asdf, n) or per tool (volta, pnpm,
/// bun, yarn) — which PATH usually covers only for the active version.
/// Only directories that exist are returned; nothing below them is walked.
fn version_manager_dirs(
    home: Option<&Path>,
    var: &dyn Fn(&str) -> Option<PathBuf>,
) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let at_home = |rel: &str| home.map(|home| home.join(rel));
    if cfg!(windows) {
        // nvm-windows keeps each version's global bins in the version dir.
        for root in [var("NVM_HOME"), var("APPDATA").map(|d| d.join("nvm"))]
            .into_iter()
            .flatten()
        {
            push_versions(&mut dirs, &root, &[]);
        }
        dirs.extend(var("NVM_SYMLINK"));
    } else {
        for root in [var("NVM_DIR"), at_home(".nvm")].into_iter().flatten() {
            push_versions(&mut dirs, &root.join("versions").join("node"), &["bin"]);
        }
    }
    for root in [
        var("VOLTA_HOME"),
        at_home(".volta"),
        var("LOCALAPPDATA").map(|d| d.join("Volta")),
    ]
    .into_iter()
    .flatten()
    {
        dirs.push(root.join("bin"));
    }
    dirs.extend(
        [
            var("PNPM_HOME"),
            at_home(".local/share/pnpm"),
            at_home("Library/pnpm"),
            var("LOCALAPPDATA").map(|d| d.join("pnpm")),
        ]
        .into_iter()
        .flatten(),
    );
    for root in [var("BUN_INSTALL"), at_home(".bun")].into_iter().flatten() {
        dirs.push(root.join("bin"));
    }
    let fnm_bin: &[&str] = if cfg!(windows) {
        &["installation"]
    } else {
        &["installation", "bin"]
    };
    for root in [
        var("FNM_DIR"),
        at_home(".fnm"),
        at_home(".local/share/fnm"),
        at_home("Library/Application Support/fnm"),
        var("APPDATA").map(|d| d.join("fnm")),
        var("LOCALAPPDATA").map(|d| d.join("fnm")),
    ]
    .into_iter()
    .flatten()
    {
        push_versions(&mut dirs, &root.join("node-versions"), fnm_bin);
    }
    if !cfg!(windows) {
        for root in [
            at_home(".local/share/mise/installs/node"),
            at_home(".asdf/installs/nodejs"),
            var("N_PREFIX").map(|d| d.join("n/versions/node")),
            Some(PathBuf::from("/usr/local/n/versions/node")),
        ]
        .into_iter()
        .flatten()
        {
            push_versions(&mut dirs, &root, &["bin"]);
        }
    }
    dirs.extend(
        [
            at_home(".yarn/bin"),
            var("LOCALAPPDATA").map(|d| d.join("Yarn").join("bin")),
        ]
        .into_iter()
        .flatten(),
    );
    let mut unique = Vec::new();
    for dir in dirs {
        if dir.is_dir() {
            push_dir(&mut unique, dir);
        }
    }
    unique
}

fn env_dir(name: &str) -> Option<PathBuf> {
    std::env::var_os(name)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

/// Resolver directories with their rank, then the version-manager ones it
/// does not cover (unranked).
fn search_dirs(resolver: &[PathBuf], managers: &[PathBuf]) -> Vec<(PathBuf, Option<usize>)> {
    let mut out: Vec<(PathBuf, Option<usize>)> = resolver
        .iter()
        .cloned()
        .enumerate()
        .map(|(index, dir)| (dir, Some(index)))
        .collect();
    for dir in managers {
        if !out.iter().any(|(seen, _)| same_dir(seen, dir)) {
            out.push((dir.clone(), None));
        }
    }
    out
}

/// The CLI's files in one directory. Windows: the extensions the resolver
/// tries; package managers write `<name>.cmd` plus `<name>.ps1` (and an
/// extensionless sh shim) for one install, so a script next to another
/// variant is that same copy. Elsewhere: an executable file named `name`.
#[cfg(windows)]
fn files_in(dir: &Path, name: &str) -> Vec<PathBuf> {
    let mut found: Vec<PathBuf> = ["cmd", "exe", "bat", "com"]
        .iter()
        .map(|ext| dir.join(format!("{name}.{ext}")))
        .filter(|candidate| candidate.is_file())
        .collect();
    let script = dir.join(format!("{name}.ps1"));
    if found.is_empty() && script.is_file() {
        found.push(script);
    }
    found
}

#[cfg(not(windows))]
fn files_in(dir: &Path, name: &str) -> Vec<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    let candidate = dir.join(name);
    match std::fs::metadata(&candidate) {
        Ok(meta) if meta.is_file() && meta.permissions().mode() & 0o111 != 0 => vec![candidate],
        _ => Vec::new(),
    }
}

/// Every copy of `name` in `dirs`; of the entries naming one file, the first
/// in this order is kept (the one a search meets first).
fn locate(name: &str, dirs: &[(PathBuf, Option<usize>)]) -> Vec<Located> {
    let mut found: Vec<Located> = Vec::new();
    for (dir, rank) in dirs {
        for path in files_in(dir, name) {
            let identity = Identity::of(&path);
            if found.iter().any(|seen| seen.identity.same(&identity)) {
                continue;
            }
            found.push(Located {
                path,
                rank: *rank,
                identity,
            });
        }
    }
    found
}

/// Mark the copy the app runs (`bin`, from engine_bin) and move it first,
/// shown under the exact path the app runs. A configured path outside every
/// searched directory becomes its own copy. None when nothing was found
/// (the resolver returned the bare name).
fn mark_active(copies: &mut Vec<Located>, bin: &str) -> Option<usize> {
    if bin.trim().is_empty() || is_bare_name(bin) {
        return None;
    }
    let path = Path::new(bin);
    let identity = Identity::of(path);
    let mut active = match copies.iter().position(|copy| copy.identity.same(&identity)) {
        Some(index) => copies.remove(index),
        None if path.is_file() => Located {
            path: path.to_path_buf(),
            rank: None,
            identity,
        },
        None => return None,
    };
    active.path = path.to_path_buf();
    copies.insert(0, active);
    Some(0)
}

/// What one lookup round knows before anything runs.
struct Scan {
    bin: String,
    /// The app runs a configured path (bin override, Codex home) rather than
    /// what the resolver would pick: an update elsewhere never takes over.
    pinned: bool,
    /// The configured path is the user's 自定义路径 (bin override), the
    /// source badge of the copy in use.
    custom: bool,
    kind: Option<&'static str>,
    copies: Vec<Located>,
    active: Option<usize>,
    resolver: Vec<PathBuf>,
    /// PATH handed to the probes (the one engine launches use).
    search_path: OsString,
    /// The npm `cli_update` runs, for npm-channel engines.
    npm: Option<String>,
}

fn scan(engine: &str) -> Scan {
    let settings = crate::settings::read_settings().unwrap_or_default();
    let name = crate::engine::cli_binary_name(engine);
    let bin = crate::engine::engine_bin(&settings, engine);
    // Same check engine_bin makes before it honors the override.
    let custom = settings.bin_override(engine).is_some_and(|value| {
        !value.trim().is_empty() && crate::settings::validate_bin_override(value.trim()).is_ok()
    });
    let pinned = custom
        || (!is_bare_name(&bin) && bin != resolve::resolve_launchable_cli_binary(name));
    let kind = update_kind(engine, &bin);
    let extras = resolve::cached_extra_search_paths();
    let resolver = resolver_dirs(std::env::var_os("PATH").as_deref(), &extras);
    let home = dirs::home_dir();
    let managers = version_manager_dirs(home.as_deref(), &env_dir);
    let mut copies = locate(name, &search_dirs(&resolver, &managers));
    let active = mark_active(&mut copies, &bin);
    copies.truncate(MAX_COPIES);
    let npm = (kind == Some("npm") && active.is_some())
        .then(|| resolve::resolve_launchable_cli_binary("npm"));
    Scan {
        pinned,
        custom,
        kind,
        copies,
        active,
        resolver,
        search_path: resolve::cli_search_path(),
        npm,
        bin,
    }
}

// ==================== Probes ====================

/// One `--version` run.
#[derive(Debug, Clone, Default)]
struct CopyProbe {
    /// Not run at all (PowerShell script).
    skipped: bool,
    /// The program started (the header's notion of "installed").
    spawned: bool,
    /// It exited with success.
    ok: bool,
    /// First non-empty stdout line, whatever the exit status (the header
    /// shows it the same way).
    first_line: Option<String>,
    failure: Option<&'static str>,
    detail: Option<String>,
}

fn is_powershell_script(path: &Path) -> bool {
    path.extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("ps1"))
}

fn clip(text: &str) -> String {
    let text = text.trim();
    if text.chars().count() <= DETAIL_CAP {
        text.to_string()
    } else {
        let mut clipped: String = text.chars().take(DETAIL_CAP).collect();
        clipped.push('…');
        clipped
    }
}

fn first_line(text: &str) -> Option<String> {
    text.lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(str::to_string)
}

/// `dir` ahead of `search_path`, without repeating it.
#[cfg(unix)]
fn with_dir_first(dir: &Path, search_path: &OsStr) -> OsString {
    let mut dirs = vec![dir.to_path_buf()];
    for entry in std::env::split_paths(search_path) {
        if !dirs.iter().any(|seen| same_dir(seen, &entry)) {
            dirs.push(entry);
        }
    }
    std::env::join_paths(dirs).unwrap_or_else(|_| search_path.to_os_string())
}

/// `<copy> --version` with the header probe's spawn. On Unix the copy's
/// directory goes first on PATH, so an npm wrapper (`#!/usr/bin/env node`)
/// runs on the Node beside it — as a shell with that Node version active
/// would — instead of whichever node happens to be first. Windows keeps the
/// inherited PATH like the header probe: a `.cmd` wrapper already prefers
/// the node.exe in its own directory, and `cmd` itself must not be looked
/// up in the copy's directory.
async fn probe_copy(path: &Path, search_path: &OsStr) -> CopyProbe {
    if is_powershell_script(path) {
        return CopyProbe {
            skipped: true,
            ..CopyProbe::default()
        };
    }
    let Ok(_slot) = PROBE_SLOTS.acquire().await else {
        return CopyProbe {
            skipped: true,
            ..CopyProbe::default()
        };
    };
    let mut command = command_for_binary(&path.to_string_lossy());
    command.arg("--version");
    #[cfg(unix)]
    if let Some(dir) = path.parent().filter(|dir| dir.is_absolute()) {
        command.env("PATH", with_dir_first(dir, search_path));
    }
    #[cfg(not(unix))]
    let _ = search_path;
    match run_capture(&mut command, CLI_VERSION_TIMEOUT).await {
        Err(error) => CopyProbe {
            failure: Some("spawn"),
            detail: Some(clip(&error)),
            ..CopyProbe::default()
        },
        Ok(output) => {
            let line = first_line(&output.stdout);
            if output.timed_out {
                return CopyProbe {
                    spawned: true,
                    first_line: line,
                    failure: Some("timeout"),
                    ..CopyProbe::default()
                };
            }
            if output.status.is_some_and(|status| status.success()) {
                return CopyProbe {
                    spawned: true,
                    ok: true,
                    first_line: line,
                    ..CopyProbe::default()
                };
            }
            let said = first_line(&output.stderr).or_else(|| line.clone());
            let detail = match (output.status.and_then(|status| status.code()), said) {
                (Some(code), Some(said)) => format!("exit {code}: {said}"),
                (Some(code), None) => format!("exit {code}"),
                (None, Some(said)) => said,
                (None, None) => String::new(),
            };
            CopyProbe {
                spawned: true,
                first_line: line,
                failure: Some("exit"),
                detail: (!detail.is_empty()).then(|| clip(&detail)),
                ..CopyProbe::default()
            }
        }
    }
}

// ==================== Sources and removal hints ====================

fn has_component(path: &Path, names: &[&str]) -> bool {
    path.components().any(|component| {
        let part = component.as_os_str().to_string_lossy();
        names.iter().any(|name| part.eq_ignore_ascii_case(name))
    })
}

/// A valid npm package name, safe to print into a shell command.
fn valid_package(name: &str) -> bool {
    let part_ok = |part: &str| {
        !part.is_empty()
            && part.len() <= 214
            && !part.starts_with('.')
            && part
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '~' | '-'))
    };
    match name.strip_prefix('@') {
        Some(scoped) => scoped
            .split_once('/')
            .is_some_and(|(scope, rest)| part_ok(scope) && part_ok(rest)),
        None => part_ok(name),
    }
}

/// Package names following `node_modules` in a path or a script, `\` or `/`
/// separated (`node_modules/@scope/name`, `node_modules\name`).
fn packages_after_node_modules(text: &str) -> Vec<String> {
    const MARK: &str = "node_modules";
    let is_sep = |c: char| c == '/' || c == '\\';
    let is_name = |c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '~' | '-');
    let segment = |text: &str| -> String { text.chars().take_while(|c| is_name(*c)).collect() };
    let mut found = Vec::new();
    let mut rest = text;
    while let Some(at) = rest.find(MARK) {
        rest = &rest[at + MARK.len()..];
        let after = rest.trim_start_matches(is_sep);
        if after.len() == rest.len() {
            continue;
        }
        let package = if let Some(scoped) = after.strip_prefix('@') {
            let scope = segment(scoped);
            let tail = &scoped[scope.len()..];
            let tail_name = tail.trim_start_matches(is_sep);
            if tail_name.len() == tail.len() {
                continue;
            }
            format!("@{scope}/{}", segment(tail_name))
        } else {
            segment(after)
        };
        if valid_package(&package) {
            found.push(package);
        }
    }
    found
}

/// The package a package-manager wrapper script starts
/// (`"%dp0%\node_modules\…"`, `"$basedir/…/node_modules/…"`). None for
/// programs and unreadable files.
fn shim_package(path: &Path, preferred: Option<&str>) -> Option<String> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > SHIM_MAX_BYTES {
        return None;
    }
    let bytes = std::fs::read(path).ok()?;
    if bytes.contains(&0) {
        return None;
    }
    let packages = packages_after_node_modules(&String::from_utf8_lossy(&bytes));
    preferred
        .and_then(|want| packages.iter().find(|p| p.as_str() == want).cloned())
        .or_else(|| packages.last().cloned())
}

/// The engine's own npm package, for wrappers that name no package.
fn known_package(engine: &str) -> Option<&'static str> {
    npm_package(engine).or_else(|| installer_package(engine))
}

fn is_volta(path: &Path) -> bool {
    has_component(path, &[".volta", "volta"])
}

/// A copy a Node package manager installed: inside a `node_modules` tree,
/// an npm global wrapper next to one (native_or_npm_kind's two checks), a
/// Volta shim, or a wrapper script that starts a package.
fn is_node_package(engine: &str, path: &Path, real: &Path) -> bool {
    has_component(real, &["node_modules"])
        || beside_npm_package(engine, &path.to_string_lossy())
        || is_volta(path)
        || shim_package(path, known_package(engine)).is_some()
}

/// Badge source of a copy: the app's own download, a Node package manager
/// install, or anything else (an official installer, a system package).
fn install_source(engine: &str, path: &Path, real: &Path) -> &'static str {
    if crate::cli_download::is_managed(engine, &path.to_string_lossy()) {
        "download"
    } else if is_node_package(engine, path, real) {
        "npm"
    } else {
        "native"
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NodeManager {
    Npm,
    Pnpm,
    Bun,
    Volta,
    Yarn,
}

fn node_manager(path: &Path, real: &Path) -> NodeManager {
    let either = |names: &[&str]| has_component(path, names) || has_component(real, names);
    if is_volta(path) || is_volta(real) {
        NodeManager::Volta
    } else if either(&["pnpm", ".pnpm"]) {
        NodeManager::Pnpm
    } else if either(&[".bun"]) {
        NodeManager::Bun
    } else if has_component(path, &[".yarn", "yarn"])
        || (has_component(real, &[".yarn", "yarn"]) && has_component(real, &["global"]))
    {
        NodeManager::Yarn
    } else {
        NodeManager::Npm
    }
}

/// npm's global prefix holding this copy: `<prefix>/lib/node_modules/…`
/// (Unix layout) or `<prefix>\node_modules\…` (Windows layout), or the
/// directory of a Windows wrapper that sits next to its `node_modules`.
fn npm_prefix(path: &Path, real: &Path) -> Option<PathBuf> {
    let parts: Vec<Component> = real.components().collect();
    if let Some(at) = parts
        .iter()
        .position(|part| part.as_os_str().eq_ignore_ascii_case("node_modules"))
    {
        let mut end = at;
        if !cfg!(windows) && end > 0 && parts[end - 1].as_os_str() == "lib" {
            end -= 1;
        }
        if end > 0 {
            return Some(parts[..end].iter().collect());
        }
    }
    path.parent()
        .filter(|dir| dir.is_absolute() && dir.join("node_modules").is_dir())
        .map(Path::to_path_buf)
}

/// The command that removes a package-manager install of this copy — never
/// run by the app, shown for the user to copy. npm gets the copy's own
/// prefix, so of several Node versions the right one is the one removed.
fn uninstall_command(engine: &str, path: &Path, real: &Path) -> Option<String> {
    let package = packages_after_node_modules(&real.to_string_lossy())
        .pop()
        .or_else(|| shim_package(path, known_package(engine)))
        .or_else(|| known_package(engine).map(str::to_string))
        .filter(|package| valid_package(package))?;
    Some(match node_manager(path, real) {
        NodeManager::Volta => format!("volta uninstall {package}"),
        NodeManager::Pnpm => format!("pnpm remove -g {package}"),
        NodeManager::Bun => format!("bun remove -g {package}"),
        NodeManager::Yarn => format!("yarn global remove {package}"),
        NodeManager::Npm => match npm_prefix(path, real) {
            Some(prefix) => format!(
                "npm uninstall -g {package} --prefix \"{}\"",
                prefix.to_string_lossy()
            ),
            None => format!("npm uninstall -g {package}"),
        },
    })
}

// ==================== Update target ====================

/// Where the official installer script puts the CLI (the "native" channel):
/// Claude Code's launcher in `~/.local/bin`; Codex in `$CODEX_INSTALL_DIR`,
/// else `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin` on Windows and
/// `~/.local/bin` elsewhere. Unknown for the rest (MiniMax only installs
/// through it when missing).
fn native_install_dir(
    engine: &str,
    home: Option<&Path>,
    var: &dyn Fn(&str) -> Option<PathBuf>,
) -> Option<PathBuf> {
    let local_bin = || home.map(|home| home.join(".local").join("bin"));
    match engine {
        "claude" => local_bin(),
        "codex" => var("CODEX_INSTALL_DIR").or_else(|| {
            if cfg!(windows) {
                var("LOCALAPPDATA")
                    .map(|dir| dir.join("Programs").join("OpenAI").join("Codex").join("bin"))
            } else {
                local_bin()
            }
        }),
        _ => None,
    }
}

fn rank_of(resolver: &[PathBuf], dir: &Path) -> Option<usize> {
    resolver.iter().position(|seen| same_dir(seen, dir))
}

/// Whether an update written to `target` replaces the copy in use
/// (`in_place`) and whether the app runs the new copy afterwards: only if
/// the resolver meets its directory before the old copy's — a configured
/// path always keeps winning.
fn target_outcome(
    target: Option<&Path>,
    active: &Path,
    pinned: bool,
    resolver: &[PathBuf],
) -> (bool, Option<bool>) {
    let Some(target) = target else {
        return (false, None);
    };
    let active_dir = active.parent();
    if active_dir.is_some_and(|dir| same_dir(dir, target)) {
        return (true, Some(true));
    }
    if pinned {
        return (false, Some(false));
    }
    match (
        rank_of(resolver, target),
        active_dir.and_then(|dir| rank_of(resolver, dir)),
    ) {
        (Some(new), Some(old)) => (false, Some(new < old)),
        (None, _) => (false, Some(false)),
        (Some(_), None) => (false, None),
    }
}

/// npm's global bin directory as seen by the npm the update runs, shared
/// for [`NPM_DIR_TTL`] (one check asks once per npm engine).
async fn npm_install_bin_dir(npm: &str) -> Option<PathBuf> {
    if npm.trim().is_empty() || is_bare_name(npm) {
        return None;
    }
    let mut cached = NPM_BIN_DIR.lock().await;
    if let Some((which, dir, at)) = cached.as_ref() {
        if which == npm && at.elapsed() < NPM_DIR_TTL {
            return dir.clone();
        }
    }
    let dir = query_npm_bin_dir(npm).await;
    *cached = Some((npm.to_string(), dir.clone(), Instant::now()));
    dir
}

/// `npm config get prefix` with the same spawn as every other probe here
/// (resolve.rs asks npm the same question for its search dirs).
async fn query_npm_bin_dir(npm: &str) -> Option<PathBuf> {
    let _slot = PROBE_SLOTS.acquire().await.ok()?;
    let mut command = command_for_binary(npm);
    command.args(["config", "get", "prefix"]);
    let output = run_capture(&mut command, NPM_PREFIX_TIMEOUT).await.ok()?;
    if output.timed_out || !output.status.is_some_and(|status| status.success()) {
        return None;
    }
    resolve::resolve_npm_global_bin_dir_from_prefix(&first_line(&output.stdout)?)
}

async fn update_target(engine: &str, scan: &Scan) -> Option<CliUpdateTarget> {
    let kind = scan.kind?;
    // Nothing installed: the click is an install, there is no copy in use
    // to compare with.
    scan.active?;
    let active = Path::new(&scan.bin);
    let (dir, in_place, takes_effect) = match kind {
        // Only offered for a missing CLI or the app's own copy: the new
        // version becomes the app's `current`, which the resolver runs.
        "download" => (
            Some(crate::cli_download::managed_root(engine)),
            crate::cli_download::is_managed(engine, &scan.bin),
            Some(true),
        ),
        "npm" => {
            let dir = npm_install_bin_dir(scan.npm.as_deref().unwrap_or("")).await;
            let (in_place, takes_effect) =
                target_outcome(dir.as_deref(), active, scan.pinned, &scan.resolver);
            (dir, in_place, takes_effect)
        }
        "native" => {
            let home = dirs::home_dir();
            let dir = native_install_dir(engine, home.as_deref(), &env_dir);
            let (in_place, takes_effect) =
                target_outcome(dir.as_deref(), active, scan.pinned, &scan.resolver);
            (dir, in_place, takes_effect)
        }
        _ => return None,
    };
    Some(CliUpdateTarget {
        kind,
        dir: dir.map(|dir| dir.to_string_lossy().into_owned()),
        in_place,
        takes_effect,
    })
}

// ==================== Report ====================

fn is_conflict(installs: &[CliInstallation]) -> bool {
    if installs.len() < 2 {
        return false;
    }
    let mut versions: Vec<(u64, u64, u64)> = installs
        .iter()
        .filter_map(|install| install.version.as_deref().and_then(parse_version))
        .collect();
    versions.sort_unstable();
    versions.dedup();
    let runs = installs.iter().any(|install| install.runnable == Some(true));
    let fails = installs.iter().any(|install| install.runnable == Some(false));
    versions.len() > 1 || (runs && fails)
}

fn build_report(
    engine: &str,
    scan: &Scan,
    probes: Vec<CopyProbe>,
    latest: Option<String>,
    update_target: Option<CliUpdateTarget>,
) -> CliInstallReport {
    // The header's view of the copy in use, from the same probe: started =
    // installed, the first stdout line = version (whatever the exit code).
    let local = match scan.active.and_then(|index| probes.get(index)) {
        Some(probe) if probe.skipped => CliProbe {
            installed: true,
            version: None,
        },
        Some(probe) => CliProbe {
            installed: probe.spawned,
            version: probe.first_line.clone(),
        },
        None => CliProbe {
            installed: false,
            version: None,
        },
    };
    let installs: Vec<CliInstallation> = scan
        .copies
        .iter()
        .zip(probes)
        .enumerate()
        .map(|(index, (copy, probe))| {
            let active = scan.active == Some(index);
            let source = if active && scan.custom {
                "custom"
            } else {
                install_source(engine, &copy.path, &copy.identity.real)
            };
            let uninstall_command = if source == "npm" {
                uninstall_command(engine, &copy.path, &copy.identity.real)
            } else {
                None
            };
            CliInstallation {
                path: copy.path.to_string_lossy().into_owned(),
                source,
                version: if probe.ok { probe.first_line } else { None },
                runnable: (!probe.skipped).then_some(probe.ok),
                failure: probe.failure,
                detail: probe.detail,
                active,
                on_search_path: active || copy.rank.is_some(),
                uninstall_command,
            }
        })
        .collect();
    let active = installs.iter().find(|install| install.active);
    CliInstallReport {
        engine: engine.to_string(),
        status: version_status(engine.to_string(), scan.kind, local, latest),
        active_path: active.map(|install| install.path.clone()),
        active_source: active.map(|install| install.source),
        conflict: is_conflict(&installs),
        installs,
        update_target,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn install(version: Option<&str>, runnable: Option<bool>) -> CliInstallation {
        CliInstallation {
            path: "/x".to_string(),
            source: "native",
            version: version.map(str::to_string),
            runnable,
            failure: None,
            detail: None,
            active: false,
            on_search_path: true,
            uninstall_command: None,
        }
    }

    #[test]
    fn conflicts_need_two_copies_that_differ() {
        assert!(!is_conflict(&[install(Some("1.0.0"), Some(true))]));
        // Same version twice, both working: harmless, not a conflict.
        assert!(!is_conflict(&[
            install(Some("codex-cli 0.171.0"), Some(true)),
            install(Some("0.171.0"), Some(true)),
        ]));
        assert!(is_conflict(&[
            install(Some("0.171.0"), Some(true)),
            install(Some("0.175.2"), Some(true)),
        ]));
        // One runs, one does not.
        assert!(is_conflict(&[
            install(Some("1.0.0"), Some(true)),
            install(None, Some(false)),
        ]));
        // A script that was never run says nothing either way.
        assert!(!is_conflict(&[
            install(Some("1.0.0"), Some(true)),
            install(None, None),
        ]));
    }

    #[test]
    fn updates_take_effect_only_when_the_resolver_meets_them_first() {
        let resolver = vec![
            PathBuf::from("/home/me/.local/bin"),
            PathBuf::from("/usr/local/bin"),
            PathBuf::from("/home/me/.nvm/versions/node/v22.0.0/bin"),
        ];
        let npm_dir = Path::new("/home/me/.nvm/versions/node/v22.0.0/bin");
        // Same directory: the update replaces the copy in use.
        assert_eq!(
            target_outcome(
                Some(npm_dir),
                Path::new("/home/me/.nvm/versions/node/v22.0.0/bin/codex"),
                false,
                &resolver
            ),
            (true, Some(true))
        );
        // npm installs behind an older native copy earlier in the order: the
        // CLI in use stays the old one.
        assert_eq!(
            target_outcome(Some(npm_dir), Path::new("/home/me/.local/bin/codex"), false, &resolver),
            (false, Some(false))
        );
        // The other way round, the new copy wins.
        assert_eq!(
            target_outcome(
                Some(Path::new("/home/me/.local/bin")),
                Path::new("/usr/local/bin/claude"),
                false,
                &resolver
            ),
            (false, Some(true))
        );
        // A configured path keeps winning, wherever the update lands.
        assert_eq!(
            target_outcome(
                Some(Path::new("/home/me/.local/bin")),
                Path::new("/opt/tools/claude"),
                true,
                &resolver
            ),
            (false, Some(false))
        );
        // An install directory the resolver never searches is never used.
        assert_eq!(
            target_outcome(
                Some(Path::new("/srv/npm/bin")),
                Path::new("/usr/local/bin/claude"),
                false,
                &resolver
            ),
            (false, Some(false))
        );
        assert_eq!(
            target_outcome(None, Path::new("/usr/local/bin/x"), false, &resolver),
            (false, None)
        );
    }

    #[test]
    fn package_names_come_from_node_modules_paths() {
        assert_eq!(
            packages_after_node_modules(
                "/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js"
            ),
            vec!["@anthropic-ai/claude-code".to_string()]
        );
        assert_eq!(
            packages_after_node_modules(r#""%dp0%\node_modules\@openai\codex\bin\codex.js" %*"#),
            vec!["@openai/codex".to_string()]
        );
        assert_eq!(
            packages_after_node_modules(
                "exec node \"$basedir/node_modules/opencode-ai/bin/opencode\""
            ),
            vec!["opencode-ai".to_string()]
        );
        // A bare node_modules directory names no package.
        assert!(packages_after_node_modules("NODE_PATH=/a/node_modules:/b/node_modules").is_empty());
        assert!(valid_package("@scope/name"));
        assert!(!valid_package("name; rm -rf ~"));
        assert!(!valid_package("@scope"));
    }

    #[cfg(not(windows))]
    #[test]
    fn npm_copies_get_a_removal_command_for_their_own_prefix() {
        let none = Path::new("/nonexistent-shim");
        assert_eq!(
            uninstall_command(
                "codex",
                Path::new("/home/me/.nvm/versions/node/v18.20.0/bin/codex"),
                Path::new(
                    "/home/me/.nvm/versions/node/v18.20.0/lib/node_modules/@openai/codex/bin/codex.js"
                ),
            )
            .as_deref(),
            Some("npm uninstall -g @openai/codex --prefix \"/home/me/.nvm/versions/node/v18.20.0\"")
        );
        assert_eq!(
            uninstall_command(
                "claude",
                Path::new("/home/me/.local/share/pnpm/claude"),
                Path::new(
                    "/home/me/.local/share/pnpm/global/5/node_modules/@anthropic-ai/claude-code/cli.js"
                ),
            )
            .as_deref(),
            Some("pnpm remove -g @anthropic-ai/claude-code")
        );
        assert_eq!(
            uninstall_command(
                "claude",
                Path::new("/home/me/.bun/bin/claude"),
                Path::new(
                    "/home/me/.bun/install/global/node_modules/@anthropic-ai/claude-code/cli.js"
                ),
            )
            .as_deref(),
            Some("bun remove -g @anthropic-ai/claude-code")
        );
        // A Volta shim resolves to Volta itself: the engine's package names it.
        assert_eq!(
            uninstall_command(
                "kimi",
                Path::new("/home/me/.volta/bin/kimi"),
                Path::new("/home/me/.volta/bin/volta-shim")
            )
            .as_deref(),
            Some("volta uninstall @moonshot-ai/kimi-code")
        );
        assert_eq!(uninstall_command("agy", none, none), None);
    }

    #[cfg(not(windows))]
    #[test]
    fn resolver_order_is_path_then_extra_dirs() {
        let root =
            std::env::temp_dir().join(format!("ccgui-resolver-order-{}", uuid::Uuid::new_v4()));
        let extra = root.join("extra");
        std::fs::create_dir_all(&extra).unwrap();
        // Relative entries (`.`, an empty segment) are never searched.
        let path = OsString::from("/usr/local/bin:/usr/bin::.:/usr/local/bin/");
        let dirs = resolver_dirs(Some(path.as_os_str()), &[extra.clone(), root.join("missing")]);
        assert_eq!(
            dirs,
            vec![PathBuf::from("/usr/local/bin"), PathBuf::from("/usr/bin"), extra]
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(not(windows))]
    #[test]
    fn version_manager_dirs_cover_every_node_version() {
        let home = std::env::temp_dir().join(format!("ccgui-vm-dirs-{}", uuid::Uuid::new_v4()));
        let nvm18 = home.join(".nvm/versions/node/v18.20.0/bin");
        let nvm22 = home.join(".nvm/versions/node/v22.3.0/bin");
        let fnm = home.join(".local/share/fnm/node-versions/v20.1.0/installation/bin");
        let volta = home.join(".volta/bin");
        let bun = home.join(".bun/bin");
        let pnpm = home.join("pnpm-home");
        for dir in [&nvm18, &nvm22, &fnm, &volta, &bun, &pnpm] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let pnpm_home = pnpm.clone();
        let var = move |name: &str| (name == "PNPM_HOME").then(|| pnpm_home.clone());
        let dirs = version_manager_dirs(Some(&home), &var);
        for dir in [&nvm18, &nvm22, &fnm, &volta, &bun, &pnpm] {
            assert!(dirs.contains(dir), "missing {} in {dirs:?}", dir.display());
        }
        // Nothing that does not exist, nothing twice.
        assert!(dirs.iter().all(|dir| dir.is_dir()));
        let mut keys: Vec<String> = dirs.iter().map(|dir| path_key(dir)).collect();
        keys.sort();
        keys.dedup();
        assert_eq!(keys.len(), dirs.len());
        std::fs::remove_dir_all(home).unwrap();
    }

    #[cfg(unix)]
    fn fake_cli(dir: &Path, body: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        std::fs::create_dir_all(dir).unwrap();
        let path = dir.join("fakecli");
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    #[cfg(unix)]
    async fn probe_all(copies: &[Located], search_path: &OsStr) -> Vec<CopyProbe> {
        let mut probes = Vec::new();
        for copy in copies {
            probes.push(probe_copy(&copy.path, search_path).await);
        }
        probes
    }

    /// Two versions of a fake CLI on a simulated PATH, each also reachable
    /// through a second entry (a symlink to one, a hard link to the other):
    /// four PATH hits are two copies, they conflict, and the copy the app
    /// runs is marked — shown under the path the app runs — even when the
    /// search met it through its other entry first.
    #[cfg(unix)]
    #[tokio::test]
    async fn copies_on_path_are_deduped_probed_and_marked() {
        let root = std::env::temp_dir().join(format!("ccgui-cli-copies-{}", uuid::Uuid::new_v4()));
        let old = fake_cli(&root.join("old"), "echo 'fakecli 1.4.0'");
        let new = fake_cli(&root.join("new"), "echo 'fakecli 2.0.1'");
        let linked = root.join("linked");
        std::fs::create_dir_all(&linked).unwrap();
        std::os::unix::fs::symlink(&old, linked.join("fakecli")).unwrap();
        let hard = root.join("hard");
        std::fs::create_dir_all(&hard).unwrap();
        std::fs::hard_link(&new, hard.join("fakecli")).unwrap();
        // Not executable: not a copy.
        let plain = root.join("plain");
        std::fs::create_dir_all(&plain).unwrap();
        std::fs::write(plain.join("fakecli"), "#!/bin/sh\necho 9.9.9\n").unwrap();

        let path = std::env::join_paths([
            &linked,
            &plain,
            &root.join("old"),
            &hard,
            &root.join("new"),
        ])
        .unwrap();
        let resolver = resolver_dirs(Some(path.as_os_str()), &[]);
        let mut copies = locate("fakecli", &search_dirs(&resolver, &[]));
        let entries: Vec<PathBuf> = copies.iter().map(|copy| copy.path.clone()).collect();
        assert_eq!(entries, vec![linked.join("fakecli"), hard.join("fakecli")]);
        assert_eq!(copies[0].rank, Some(0));
        assert_eq!(copies[1].rank, Some(3));

        // engine_bin names the new copy by its real path (the hard link was
        // met first): it moves first and keeps the path the app runs.
        let bin = new.to_string_lossy().into_owned();
        assert_eq!(mark_active(&mut copies, &bin), Some(0));
        assert_eq!(copies[0].path, new);
        assert_eq!(copies[1].path, linked.join("fakecli"));

        let search_path = OsString::from("/usr/bin:/bin");
        let probes = probe_all(&copies, &search_path).await;
        let scan = Scan {
            bin: bin.clone(),
            pinned: false,
            custom: false,
            kind: None,
            copies,
            active: Some(0),
            resolver,
            search_path,
            npm: None,
        };
        let report = build_report("claude", &scan, probes, None, None);
        assert_eq!(report.installs.len(), 2);
        assert!(report.installs[0].active);
        assert!(!report.installs[1].active);
        assert_eq!(report.installs[0].version.as_deref(), Some("fakecli 2.0.1"));
        assert_eq!(report.installs[1].version.as_deref(), Some("fakecli 1.4.0"));
        assert!(report
            .installs
            .iter()
            .all(|install| install.runnable == Some(true) && install.on_search_path));
        assert!(report.conflict);
        assert_eq!(report.active_path.as_deref(), Some(bin.as_str()));
        assert_eq!(report.active_source, Some("native"));
        // The header's view comes from the same probe of the copy in use.
        assert!(report.status.installed);
        assert_eq!(report.status.local_version.as_deref(), Some("fakecli 2.0.1"));
        std::fs::remove_dir_all(root).unwrap();
    }

    /// A copy that starts but fails is not runnable and carries its output;
    /// next to a working copy that is a conflict. Nothing found by the
    /// resolver (bare name) means no copy is in use and nothing installed.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_broken_copy_is_not_runnable_and_conflicts() {
        let root = std::env::temp_dir().join(format!("ccgui-cli-broken-{}", uuid::Uuid::new_v4()));
        fake_cli(&root.join("good"), "echo 3.1.0");
        fake_cli(&root.join("broken"), "echo 'Error: Cannot find module cli.js' >&2; exit 1");
        let path = std::env::join_paths([root.join("good"), root.join("broken")]).unwrap();
        let resolver = resolver_dirs(Some(path.as_os_str()), &[]);
        let mut copies = locate("fakecli", &search_dirs(&resolver, &[]));
        assert_eq!(copies.len(), 2);
        assert_eq!(mark_active(&mut copies, "fakecli"), None);
        let search_path = OsString::from("/usr/bin:/bin");
        let probes = probe_all(&copies, &search_path).await;
        assert!(probes[0].ok);
        assert_eq!(probes[1].failure, Some("exit"));
        assert_eq!(
            probes[1].detail.as_deref(),
            Some("exit 1: Error: Cannot find module cli.js")
        );
        let scan = Scan {
            bin: "fakecli".to_string(),
            pinned: false,
            custom: false,
            kind: None,
            copies,
            active: None,
            resolver,
            search_path,
            npm: None,
        };
        let report = build_report("claude", &scan, probes, None, None);
        assert!(report.conflict);
        assert_eq!(report.installs[0].version.as_deref(), Some("3.1.0"));
        assert_eq!(report.installs[1].runnable, Some(false));
        assert_eq!(report.installs[1].version, None);
        assert_eq!(report.active_path, None);
        assert!(report.installs.iter().all(|install| !install.active));
        assert!(!report.status.installed);
        std::fs::remove_dir_all(root).unwrap();
    }

    /// A configured path outside every searched directory is the copy in
    /// use (source "custom"); copies only in a version manager's directory
    /// are listed but flagged as off the search path.
    #[cfg(unix)]
    #[tokio::test]
    async fn configured_and_version_manager_copies() {
        let root = std::env::temp_dir().join(format!("ccgui-cli-vm-{}", uuid::Uuid::new_v4()));
        fake_cli(&root.join("on-path"), "echo 1.0.0");
        fake_cli(&root.join("nvm-v16/bin"), "echo 0.9.0");
        let custom = fake_cli(&root.join("opt"), "echo 1.2.0");
        let path = std::env::join_paths([root.join("on-path")]).unwrap();
        let resolver = resolver_dirs(Some(path.as_os_str()), &[]);
        let mut copies = locate(
            "fakecli",
            &search_dirs(&resolver, &[root.join("nvm-v16/bin"), root.join("on-path")]),
        );
        assert_eq!(copies.len(), 2);
        assert_eq!(copies[0].rank, Some(0));
        assert_eq!(copies[1].rank, None);
        let bin = custom.to_string_lossy().into_owned();
        assert_eq!(mark_active(&mut copies, &bin), Some(0));
        assert_eq!(copies.len(), 3);
        let search_path = OsString::from("/usr/bin:/bin");
        let probes = probe_all(&copies, &search_path).await;
        let scan = Scan {
            bin,
            pinned: true,
            custom: true,
            kind: None,
            copies,
            active: Some(0),
            resolver,
            search_path,
            npm: None,
        };
        let report = build_report("claude", &scan, probes, None, None);
        assert_eq!(report.active_source, Some("custom"));
        let on_path: Vec<bool> = report.installs.iter().map(|i| i.on_search_path).collect();
        assert_eq!(on_path, vec![true, true, false]);
        assert!(report.conflict);
        std::fs::remove_dir_all(root).unwrap();
    }
}
