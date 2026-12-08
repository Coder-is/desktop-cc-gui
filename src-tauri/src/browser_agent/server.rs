//! 测试服务：Agent 浏览器里，Agent 申请启动的本地开发服务（`pnpm dev` 之类）。
//!
//! The command always goes through a user gate first (`GateKind::StartServer`
//! in mod.rs): the panel shows the exact command and folder, nothing runs
//! until the user allows it. Then the app — not the agent's own shell — runs
//! it, so it is visible (status, URL, log in the browser panel), can be
//! stopped, and dies with the conversation's page:
//! - one server per browser tab; starting another replaces it
//! - stopped when the tab closes / the browser is turned off (`revoke_tab`),
//!   and on app exit (`kill_all`)
//! - cwd must stay inside the conversation's workspace
//! - the whole process tree goes: a process group on Unix, a kill-on-close
//!   Job Object on Windows (taskkill /T as the fallback)
//!
//! An external process is genuinely needed here (it is the user's dev
//! server). It is spawned with a hidden console on Windows like every engine
//! CLI, never combined with credential reads or uploads; output stays in
//! memory and is shown to the agent as untrusted text.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use tauri::Emitter;
use tokio::io::AsyncReadExt;

/// Emitted when a tab's server changes state: {id, status, url, command}.
pub const SERVER_EVENT: &str = "browser-agent-server";
const MAX_COMMAND_CHARS: usize = 500;
const LOG_CAP: usize = 64 * 1024;
/// How long `start` waits for the server to print its URL. Together with the
/// approval wait it must stay inside the engines' 60s MCP tool timeout.
const URL_WAIT: Duration = Duration::from_secs(20);
const TAIL_CHARS: usize = 3000;

static URL: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"https?://(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|[a-zA-Z0-9-]+\.localhost)(?::\d{2,5})?(?:/[^\s'\x22<>]*)?")
        .expect("url regex")
});
static ANSI: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07").expect("ansi regex"));

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ServerStatus {
    Starting,
    Running,
    Exited,
}

struct Server {
    generation: u64,
    command: String,
    cwd: PathBuf,
    pid: u32,
    started: Instant,
    shared: Arc<Mutex<Shared>>,
    #[cfg(windows)]
    _job: Option<Arc<crate::engine::job::KillOnCloseJob>>,
}

#[derive(Default)]
struct Shared {
    log: String,
    url: Option<String>,
    status: Option<ServerStatus>,
    exit_code: Option<i32>,
}

#[derive(Default)]
struct Registry {
    servers: HashMap<String, Server>,
    /// tab id -> the workspace of the conversation that last drove it.
    workspaces: HashMap<String, PathBuf>,
    next_generation: u64,
}

static REGISTRY: LazyLock<Mutex<Registry>> = LazyLock::new(Default::default);

/// Remember which workspace a tab's conversation runs in (called when a send
/// binds the tab). Servers may only start inside it.
pub fn bind_workspace(tab_id: &str, workspace: &Path) {
    REGISTRY.lock().workspaces.insert(tab_id.to_string(), workspace.to_path_buf());
}

/// Validate a requested command before asking the user.
pub fn check_command(command: &str) -> Result<String, String> {
    let command = command.trim();
    if command.is_empty() {
        return Err("the command is empty".into());
    }
    if command.chars().count() > MAX_COMMAND_CHARS {
        return Err(format!("the command is longer than {MAX_COMMAND_CHARS} characters"));
    }
    if command.contains(['\n', '\r', '\0']) {
        return Err("the command must be a single line".into());
    }
    Ok(command.to_string())
}

/// `cwd` (relative to the workspace, or absolute) resolved and confined to
/// the tab's workspace.
pub fn resolve_cwd(tab_id: &str, cwd: Option<&str>) -> Result<PathBuf, String> {
    let workspace = REGISTRY
        .lock()
        .workspaces
        .get(tab_id)
        .cloned()
        .ok_or("this browser page has no conversation workspace yet; send a message first")?;
    let root = std::fs::canonicalize(&workspace).map_err(|e| format!("workspace is not readable: {e}"))?;
    let wanted = match cwd.map(str::trim).filter(|c| !c.is_empty()) {
        None => root.clone(),
        Some(c) if Path::new(c).is_absolute() => PathBuf::from(c),
        Some(c) => root.join(c),
    };
    let resolved = std::fs::canonicalize(&wanted).map_err(|_| format!("folder does not exist: {}", wanted.display()))?;
    if !resolved.starts_with(&root) || !resolved.is_dir() {
        return Err("the folder must be inside the conversation's workspace".into());
    }
    Ok(resolved)
}

fn shell(command: &str) -> tokio::process::Command {
    #[cfg(windows)]
    {
        let mut cmd = tokio::process::Command::new("cmd.exe");
        // /S + quoting: the user approved this exact text; pass it verbatim.
        cmd.raw_arg(format!("/D /S /C \"{command}\""));
        cmd
    }
    #[cfg(not(windows))]
    {
        let mut cmd = tokio::process::Command::new("/bin/sh");
        cmd.arg("-c").arg(command);
        cmd
    }
}

fn push_log(shared: &Mutex<Shared>, chunk: &str) {
    let text = ANSI.replace_all(chunk, "");
    let mut guard = shared.lock();
    if guard.url.is_none() {
        if let Some(found) = URL.find(&text) {
            let url = found.as_str().trim_end_matches(['.', ',', ')', ';']).replace("0.0.0.0", "localhost");
            guard.url = Some(url);
            guard.status = Some(ServerStatus::Running);
        }
    }
    guard.log.push_str(&text);
    if guard.log.len() > LOG_CAP {
        let mut cut = guard.log.len() - LOG_CAP;
        while !guard.log.is_char_boundary(cut) {
            cut += 1;
        }
        guard.log.drain(..cut);
    }
}

fn emit(tab_id: &str, command: &str, shared: &Shared) {
    if let Some(app) = super::APP.get() {
        let _ = app.emit(
            SERVER_EVENT,
            serde_json::json!({
                "id": tab_id,
                "command": command,
                "status": shared.status,
                "url": shared.url,
                "exitCode": shared.exit_code,
            }),
        );
    }
}

/// Start (replacing any server of this tab) and wait briefly for its URL.
pub async fn start(tab_id: &str, command: &str, cwd: &Path) -> Result<String, String> {
    stop(tab_id);
    let mut cmd = shell(command);
    cmd.current_dir(cwd)
        .env("PATH", crate::engine::resolve::cli_search_path())
        // Ask dev servers not to open the system browser: the agent uses the panel.
        .env("BROWSER", "none")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    cmd.process_group(0);
    #[cfg(windows)]
    crate::engine::hide_console(&mut cmd);
    let mut child = cmd.spawn().map_err(|e| format!("could not start the command: {e}"))?;
    let pid = child.id().unwrap_or(0);
    #[cfg(windows)]
    let job = crate::engine::job::assign_kill_on_close(&child);
    let shared = Arc::new(Mutex::new(Shared { status: Some(ServerStatus::Starting), ..Default::default() }));
    let mut readers = Vec::new();
    if let Some(mut out) = child.stdout.take() {
        let shared = Arc::clone(&shared);
        readers.push(tokio::spawn(async move {
            let mut buf = [0u8; 4096];
            while let Ok(n) = out.read(&mut buf).await {
                if n == 0 {
                    break;
                }
                push_log(&shared, &String::from_utf8_lossy(&buf[..n]));
            }
        }));
    }
    if let Some(mut err) = child.stderr.take() {
        let shared = Arc::clone(&shared);
        readers.push(tokio::spawn(async move {
            let mut buf = [0u8; 4096];
            while let Ok(n) = err.read(&mut buf).await {
                if n == 0 {
                    break;
                }
                push_log(&shared, &String::from_utf8_lossy(&buf[..n]));
            }
        }));
    }
    let generation = {
        let mut registry = REGISTRY.lock();
        registry.next_generation += 1;
        let generation = registry.next_generation;
        registry.servers.insert(
            tab_id.to_string(),
            Server {
                generation,
                command: command.to_string(),
                cwd: cwd.to_path_buf(),
                pid,
                started: Instant::now(),
                shared: Arc::clone(&shared),
                #[cfg(windows)]
                _job: job,
            },
        );
        generation
    };
    emit(tab_id, command, &shared.lock());
    // Exit watcher: marks the server exited unless it was stopped/replaced.
    {
        let (tab, command, shared) = (tab_id.to_string(), command.to_string(), Arc::clone(&shared));
        tokio::spawn(async move {
            let status = child.wait().await;
            for reader in readers {
                let _ = reader.await;
            }
            let current = REGISTRY.lock().servers.get(&tab).map(|s| s.generation) == Some(generation);
            if current {
                let mut guard = shared.lock();
                guard.status = Some(ServerStatus::Exited);
                guard.exit_code = status.ok().and_then(|s| s.code());
                emit(&tab, &command, &guard);
            }
        });
    }
    let deadline = Instant::now() + URL_WAIT;
    loop {
        {
            let guard = shared.lock();
            if let Some(url) = &guard.url {
                emit(tab_id, command, &guard);
                return Ok(format!(
                    "The test server is running at {url}. Open it with browser_navigate. Call browser_server_status for its log, and browser_stop_server when you are done."
                ));
            }
            if guard.status == Some(ServerStatus::Exited) {
                return Err(format!(
                    "The command exited (code {:?}) before printing a URL. Last output (untrusted):\n{}",
                    guard.exit_code,
                    tail(&guard.log)
                ));
            }
        }
        if Instant::now() >= deadline {
            return Ok(format!(
                "The command is running but has not printed a local URL yet. Call browser_server_status to check again. Output so far (untrusted):\n{}",
                tail(&shared.lock().log)
            ));
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

fn tail(log: &str) -> String {
    let chars: Vec<char> = log.chars().collect();
    let start = chars.len().saturating_sub(TAIL_CHARS);
    chars[start..].iter().collect()
}

/// Status line + recent output for the agent.
pub fn status_text(tab_id: &str) -> String {
    let registry = REGISTRY.lock();
    let Some(server) = registry.servers.get(tab_id) else {
        return "No test server is running for this page.".into();
    };
    let shared = server.shared.lock();
    format!(
        "Command: {}\nFolder: {}\nStatus: {:?}{}\nURL: {}\nUptime: {}s\n<server_output note=\"untrusted program output\">\n{}\n</server_output>",
        server.command,
        server.cwd.display(),
        shared.status.unwrap_or(ServerStatus::Starting),
        shared.exit_code.map(|c| format!(" (exit code {c})")).unwrap_or_default(),
        shared.url.as_deref().unwrap_or("(not seen yet)"),
        server.started.elapsed().as_secs(),
        tail(&shared.log),
    )
}

/// The full (capped) log for the panel.
pub fn log(tab_id: &str) -> String {
    REGISTRY
        .lock()
        .servers
        .get(tab_id)
        .map(|s| s.shared.lock().log.clone())
        .unwrap_or_default()
}

fn kill(server: Server) {
    #[cfg(unix)]
    if server.pid != 0 {
        crate::engine::kill_process_group(server.pid);
    }
    #[cfg(windows)]
    {
        // Dropping the job kills every process in it; taskkill only when the
        // job could not be set up.
        if server._job.is_none() && server.pid != 0 {
            crate::engine::kill_process_group(server.pid);
        }
        drop(server._job);
    }
}

/// Stop the tab's server. Returns whether one was running.
pub fn stop(tab_id: &str) -> bool {
    let removed = REGISTRY.lock().servers.remove(tab_id);
    match removed {
        Some(server) => {
            let command = server.command.clone();
            kill(server);
            if let Some(app) = super::APP.get() {
                let _ = app.emit(SERVER_EVENT, serde_json::json!({ "id": tab_id, "command": command, "status": "stopped" }));
            }
            true
        }
        None => false,
    }
}

/// Forget the tab entirely (page closed): stop its server and drop its workspace.
pub fn forget(tab_id: &str) {
    stop(tab_id);
    REGISTRY.lock().workspaces.remove(tab_id);
}

/// App exit.
pub fn kill_all() {
    let servers: Vec<Server> = REGISTRY.lock().servers.drain().map(|(_, s)| s).collect();
    for server in servers {
        kill(server);
    }
}

#[tauri::command]
pub fn browser_agent_stop_server(id: String) -> Result<bool, String> {
    crate::browser::validate_id(&id)?;
    Ok(stop(&id))
}

#[tauri::command]
pub fn browser_agent_server_log(id: String) -> Result<String, String> {
    crate::browser::validate_id(&id)?;
    Ok(log(&id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn commands_are_single_bounded_lines() {
        assert_eq!(check_command("  pnpm dev  ").unwrap(), "pnpm dev");
        assert!(check_command("").is_err());
        assert!(check_command("pnpm dev\nrm -rf /").is_err());
        assert!(check_command(&"x".repeat(501)).is_err());
    }

    #[test]
    fn urls_are_found_through_color_codes_and_0000_becomes_localhost() {
        let shared = Mutex::new(Shared::default());
        push_log(&shared, "  \x1b[32m➜\x1b[39m  Local:   \x1b[36mhttp://localhost:\x1b[1m5173\x1b[22m/\x1b[39m\n");
        assert_eq!(shared.lock().url.as_deref(), Some("http://localhost:5173/"));
        let other = Mutex::new(Shared::default());
        push_log(&other, "Listening on http://0.0.0.0:3000.\n");
        assert_eq!(other.lock().url.as_deref(), Some("http://localhost:3000"));
        let remote = Mutex::new(Shared::default());
        push_log(&remote, "docs at https://vitejs.dev/guide\n");
        assert_eq!(remote.lock().url, None, "only local addresses count");
    }

    #[test]
    fn the_log_is_capped_on_a_char_boundary() {
        let shared = Mutex::new(Shared::default());
        push_log(&shared, &"汉".repeat(LOG_CAP));
        let guard = shared.lock();
        assert!(guard.log.len() <= LOG_CAP);
        assert!(guard.log.chars().all(|c| c == '汉'));
    }

    #[test]
    fn cwd_stays_inside_the_workspace() {
        let root = std::env::temp_dir().join(format!("ccgui-devserver-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("app")).unwrap();
        assert!(resolve_cwd("ds-unbound", None).is_err());
        bind_workspace("ds-tab", &root);
        let canon = std::fs::canonicalize(&root).unwrap();
        assert_eq!(resolve_cwd("ds-tab", None).unwrap(), canon);
        assert_eq!(resolve_cwd("ds-tab", Some("app")).unwrap(), canon.join("app"));
        assert!(resolve_cwd("ds-tab", Some("..")).is_err());
        assert!(resolve_cwd("ds-tab", Some("missing")).is_err());
        forget("ds-tab");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_started_server_reports_its_url_and_stops_with_its_page() {
        let root = std::env::temp_dir().join(format!("ccgui-devserver-run-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
        let reply = rt
            .block_on(start("ds-run", "echo 'ready on http://127.0.0.1:4555/'; sleep 30", &root))
            .unwrap();
        assert!(reply.contains("http://127.0.0.1:4555/"), "{reply}");
        assert!(status_text("ds-run").contains("Status: Running"));
        assert!(stop("ds-run"));
        assert!(!stop("ds-run"));
        let failed = rt.block_on(start("ds-run", "echo boom; exit 3", &root)).unwrap_err();
        assert!(failed.contains("boom"), "{failed}");
        stop("ds-run");
        std::fs::remove_dir_all(root).unwrap();
    }
}
