use super::background_tasks::{display_command, now_ms, BackgroundTask, BackgroundTaskKind};
use super::{
    command_for_binary, images, output_progress, push_session_id, tool_call_message_with_id,
    tool_call_patch_with_id, BuiltCommand, Engine, EngineEvent, SendRequest,
};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Mutex;

/// The structured result of a Claude Code Edit / Write / MultiEdit call, slim
/// enough to keep on the tool row: what the turn-changes card needs to show
/// and revert the edit (src/features/chat/turn-changes/ops.ts), never the
/// whole file before it (`originalFile`, up to the full file size).
///
/// Claude Code reports it beside the `tool_result` block — `tool_use_result`
/// on the live stream-json wire (CLI 2.1.329, captured), `toolUseResult` in
/// the transcript — with `filePath` and either `structuredPatch` (line hunks
/// with real line numbers) or, for a created file, `type: "create"` and the
/// new `content`. Other tools (Read, Bash, Task…) return None and keep the
/// result they always had.
pub(crate) fn claude_edit_result(envelope: Option<&Value>) -> Option<Value> {
    let envelope = envelope?.as_object()?;
    let file_path = envelope.get("filePath")?.as_str()?;
    let patch = envelope.get("structuredPatch").filter(|p| p.is_array());
    let created = envelope.get("type").and_then(Value::as_str) == Some("create");
    let content = envelope.get("content").filter(|c| c.is_string());
    if patch.is_none() && !(created && content.is_some()) {
        return None;
    }
    let mut out = serde_json::Map::new();
    out.insert("filePath".into(), Value::String(file_path.to_string()));
    if let Some(kind) = envelope.get("type").filter(|t| t.is_string()) {
        out.insert("type".into(), kind.clone());
    }
    if let Some(patch) = patch {
        out.insert("structuredPatch".into(), patch.clone());
    }
    if created {
        if let Some(content) = content {
            out.insert("content".into(), content.clone());
        }
    }
    for key in ["userModified", "replaceAll"] {
        if let Some(flag) = envelope.get(key).filter(|v| v.is_boolean()) {
            out.insert(key.into(), flag.clone());
        }
    }
    // The strings the tool really replaced (tabs intact — structuredPatch
    // shows each tab as two spaces — and after Claude Code's own quote
    // normalization), the exact fallback for undoing a hunk that no longer
    // matches as displayed. Only the edited region: small next to the file.
    for key in ["oldString", "newString"] {
        if let Some(text) = envelope.get(key).filter(|v| v.is_string()) {
            out.insert(key.into(), text.clone());
        }
    }
    if let Some(edits) = envelope.get("edits").filter(|v| v.is_array()) {
        out.insert("edits".into(), edits.clone());
    }
    Some(Value::Object(out))
}

pub struct ClaudeEngine {
    /// Per-block partial JSON for tool_use inputs. Streamed as
    /// `input_json_delta` after a name-only `content_block_start`.
    pending_tool_json: Mutex<HashMap<u64, PendingTool>>,
    /// tool_use id -> tool name, recorded at `content_block_start` so a
    /// later `tool_result` (user message) can be attributed to its call.
    tool_names: Mutex<HashMap<String, String>>,
    /// tool_use id -> structured path argument, recorded at
    /// `content_block_stop` once the input JSON is complete. Permission
    /// denials resolve the real denied path from here instead of scraping
    /// the free-text error.
    tool_paths: Mutex<HashMap<String, String>>,
    /// Post-compaction remaining context tokens from `compact_boundary` event,
    /// used to report accurate post-compaction usage instead of the turn's billing usage.
    compact_post_tokens: Mutex<Option<i64>>,
    /// How much of the summary the running compaction has written, in
    /// characters; None while none runs.
    compacting: Mutex<Option<u64>>,
    /// A `task_notification` with status `stopped` was just seen: a resumed
    /// process stops its predecessor's background task and reports that as an
    /// empty zero-turn `result` before it answers the new message. That result
    /// ends nothing the user asked for.
    stopped_task_result_pending: Mutex<bool>,
    background: Mutex<BackgroundTracker>,
}

/// The CLI's background tasks as its `system/*` lines report them.
#[derive(Default)]
struct BackgroundTracker {
    tasks: Vec<BackgroundTask>,
    /// Shell command of this turn's calls, by tool_use id and, once its task
    /// started, by task id: the task lines carry only the model's description.
    /// Dropped when the turn ends.
    commands: HashMap<String, String>,
    /// See [`EngineEvent::BackgroundTasks`].
    followup_due: bool,
}

impl BackgroundTracker {
    fn snapshot(&self) -> EngineEvent {
        EngineEvent::BackgroundTasks {
            tasks: self.tasks.clone(),
            followup_due: self.followup_due,
        }
    }

    /// `background_tasks_changed`: the full list, minus the commands.
    fn replace(&mut self, reported: &[Value]) {
        let known = std::mem::take(&mut self.tasks);
        self.tasks = reported
            .iter()
            .enumerate()
            .map(|(index, task)| {
                let text = |key: &str| {
                    task.get(key)
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                };
                // A task without an id cannot be stopped, but it still runs.
                let id = text("task_id").map_or_else(|| format!("#{index}"), str::to_string);
                let before = known.iter().find(|task| task.id == id);
                BackgroundTask {
                    kind: match text("task_type") {
                        Some("local_bash") => BackgroundTaskKind::Command,
                        Some(kind) if kind.contains("agent") => BackgroundTaskKind::Agent,
                        _ => BackgroundTaskKind::Other,
                    },
                    title: text("description").unwrap_or_default().to_string(),
                    command: before
                        .and_then(|task| task.command.clone())
                        .or_else(|| self.commands.get(&id).cloned()),
                    // Reported since 2.1.35x; older CLIs leave it to us.
                    started_at: task
                        .get("start_time")
                        .and_then(Value::as_i64)
                        .filter(|at| *at > 0)
                        .or_else(|| before.map(|task| task.started_at))
                        .unwrap_or_else(now_ms),
                    id,
                }
            })
            .collect();
    }

    /// `task_started` is the only line that ties a task to its call. It comes
    /// after the list that added the task, or before it when a foreground call
    /// is moved to the background later. True when the list changed.
    fn identify(&mut self, task_id: &str, tool_use_id: &str) -> bool {
        let Some(command) = self.commands.remove(tool_use_id) else {
            return false;
        };
        self.commands.insert(task_id.to_string(), command.clone());
        let Some(task) = self.tasks.iter_mut().find(|task| task.id == task_id) else {
            return false;
        };
        task.command = Some(command);
        true
    }
}

struct PendingTool {
    name: String,
    id: Option<String>,
    json: String,
    tool_call_id: Option<String>,
}

/// Why the host denied a tool call. The model reads the deny text and its next
/// step differs: the user said no, nobody answered, or nobody was asked.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ToolDenial {
    /// The user pressed Deny on the approval card.
    User,
    /// The card got no answer before the host's deadline.
    Timeout,
    /// No card was shown: no chat UI, plan exit, or the visible turn had ended.
    Unshown,
}

/// Reply using the exact input parked by the host. `remember` carries the
/// PermissionUpdate list of an "always allow" answer; the CLI persists it
/// (rules land in the workspace's `.claude/settings.local.json`).
pub(crate) fn tool_permission_response(
    request_id: &str,
    tool_name: &str,
    reply: Result<&Value, ToolDenial>,
    remember: Option<&Value>,
) -> Value {
    let response = match reply {
        Ok(input) => {
            let mut allow = serde_json::json!({ "behavior": "allow", "updatedInput": input });
            if let Some(updates) = remember.filter(|u| u.as_array().is_some_and(|a| !a.is_empty())) {
                allow["updatedPermissions"] = updates.clone();
            }
            allow
        }
        Err(denial) => {
            let message = match denial {
                ToolDenial::User => format!("The user denied permission for this {tool_name} call."),
                ToolDenial::Timeout => format!(
                    "Nobody answered the permission prompt for this {tool_name} call in time, so it was denied. Work around it, or tell the user what you would have run so they can approve it."
                ),
                ToolDenial::Unshown => format!(
                    "The {tool_name} call was denied automatically because its permission request could not be shown to the user. Work around it, or tell the user what you would have run so they can approve it another way."
                ),
            };
            serde_json::json!({ "behavior": "deny", "message": message })
        }
    };
    serde_json::json!({
        "type": "control_response",
        "response": { "subtype": "success", "request_id": request_id, "response": response },
    })
}

/// Command heads that never get a prefix rule: a remembered `rm:*`, `sudo:*`
/// or `curl:*` would approve far more than the call the user looked at, and
/// wrappers (`xargs`, `env`, `timeout`, `find -exec`, shells) run arbitrary
/// commands. These fall back to the CLI's own exact-command suggestion.
const NO_PREFIX_COMMANDS: &[&str] = &[
    "rm", "rmdir", "del", "erase", "rd", "sudo", "su", "doas", "dd", "mkfs", "format", "chmod",
    "chown", "chgrp", "kill", "killall", "pkill", "taskkill", "shutdown", "reboot", "curl",
    "wget", "ssh", "scp", "sftp", "rsync", "nc", "ncat", "eval", "exec", "source", ".", "sh",
    "bash", "zsh", "fish", "pwsh", "powershell", "cmd", "xargs", "env", "nohup", "time",
    "timeout", "find", "git-filter-repo",
];

/// Tools whose first argument is the actual action (`git push` vs `git log`):
/// their rule covers the first two words, never the bare tool.
const TWO_WORD_COMMANDS: &[&str] = &[
    "git", "npm", "pnpm", "yarn", "npx", "bun", "cargo", "go", "docker", "kubectl", "gh", "pip",
    "pip3", "uv", "python", "python3", "node", "deno", "dotnet", "make",
];

/// `Bash` prefixes for an "always allow" rule, one per sub-command of `command`
/// (`cd x || cd y; cat a; ls | head` → `cd`, `cat`, `ls`, `head`). `None` when
/// any part is not safe to generalise — command substitution, output
/// redirection, an unparsable head, or a head in [`NO_PREFIX_COMMANDS`].
fn bash_prefix_rules(command: &str) -> Option<Vec<String>> {
    if command.contains("$(") || command.contains('`') {
        return None;
    }
    let mut text = command.to_string();
    for harmless in ["2>/dev/null", "&>/dev/null", ">/dev/null", "2>&1", "2>nul", ">nul"] {
        text = text.replace(harmless, " ");
    }
    if text.contains('>') {
        return None;
    }
    let text = text.replace("&&", ";").replace("||", ";");
    let mut prefixes: Vec<String> = Vec::new();
    for segment in text.split(|c| matches!(c, ';' | '|' | '&' | '\n')) {
        let mut words = segment
            .split_whitespace()
            .skip_while(|w| {
                w.split_once('=').is_some_and(|(name, _)| {
                    !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
                })
            });
        let Some(head) = words.next() else { continue };
        let plain = |w: &str| {
            !w.is_empty()
                && w.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '/' | '+'))
        };
        if !plain(head) || NO_PREFIX_COMMANDS.contains(&head) {
            return None;
        }
        let prefix = if TWO_WORD_COMMANDS.contains(&head) {
            match words.next() {
                Some(action) if plain(action) && !action.starts_with('-') => format!("{head} {action}"),
                _ => return None,
            }
        } else {
            head.to_string()
        };
        if !prefixes.contains(&prefix) {
            prefixes.push(prefix);
        }
    }
    (!prefixes.is_empty() && prefixes.len() <= 6).then_some(prefixes)
}

/// The "always allow" offer for one permission request: the rules to show on
/// the card and the PermissionUpdate list to send back. Bash gets prefix rules
/// (an exact-command rule would never match the next call); everything else,
/// and Bash commands unsafe to generalise, use the CLI's own `addRules`
/// suggestions. `None` when there is nothing rememberable.
pub(crate) fn always_allow(tool_name: &str, input: &Value, suggestions: Option<&Value>) -> Option<Value> {
    let mut rules: Vec<String> = Vec::new();
    let mut updates: Vec<Value> = Vec::new();
    if tool_name == "Bash" {
        if let Some(prefixes) = input
            .get("command")
            .and_then(Value::as_str)
            .and_then(bash_prefix_rules)
        {
            let contents: Vec<Value> = prefixes
                .iter()
                .map(|p| serde_json::json!({ "toolName": "Bash", "ruleContent": format!("{p}:*") }))
                .collect();
            rules = prefixes.iter().map(|p| format!("Bash({p}:*)")).collect();
            updates.push(serde_json::json!({
                "type": "addRules",
                "rules": contents,
                "behavior": "allow",
                "destination": "localSettings",
            }));
        }
    }
    if updates.is_empty() {
        for suggestion in suggestions.and_then(Value::as_array).into_iter().flatten() {
            if suggestion["type"] != "addRules" || suggestion["behavior"] != "allow" {
                continue;
            }
            let Some(list) = suggestion["rules"].as_array().filter(|l| !l.is_empty()) else {
                continue;
            };
            for rule in list {
                let tool = rule["toolName"].as_str().unwrap_or(tool_name);
                rules.push(match rule["ruleContent"].as_str().filter(|c| !c.is_empty()) {
                    Some(content) => format!("{tool}({content})"),
                    None => tool.to_string(),
                });
            }
            updates.push(suggestion.clone());
        }
    }
    (!updates.is_empty()).then(|| serde_json::json!({ "rules": rules, "updates": updates }))
}

impl ClaudeEngine {
    pub fn new() -> Self {
        Self {
            pending_tool_json: Mutex::new(HashMap::new()),
            tool_names: Mutex::new(HashMap::new()),
            tool_paths: Mutex::new(HashMap::new()),
            compact_post_tokens: Mutex::new(None),
            compacting: Mutex::new(None),
            stopped_task_result_pending: Mutex::new(false),
            background: Mutex::new(BackgroundTracker::default()),
        }
    }
}

impl Engine for ClaudeEngine {
    fn id(&self) -> &'static str {
        "claude"
    }

    /// Every assistant snapshot names the model that produced it.
    fn reports_served(&self) -> bool {
        true
    }

    fn supports_images(&self) -> bool {
        true
    }
    fn supports_computer_use(&self) -> bool {
        true
    }
    fn supports_browser_use(&self) -> bool {
        true
    }
    fn supports_memory(&self) -> bool {
        true
    }
    /// 按需条目经私有文件交给 `--mcp-config`：同名时它覆盖用户/项目/本地
    /// 作用域的定义（整条替换），只对这一次进程生效。`--mcp-config` 是可
    /// 重复的列表参数，追加在末尾不会吞掉别的参数。
    fn mount_on_demand(
        &self,
        built: &mut BuiltCommand,
        servers: &[crate::mcp::launch::OnDemandServer],
        _workspace: &std::path::Path,
    ) -> Result<(), String> {
        let path = crate::mcp::launch::stage_claude_config(servers, "claude-staging")?;
        built.cleanup_files.push(path.clone());
        built.command.arg("--mcp-config").arg(path);
        Ok(())
    }
    fn supports_effort(&self) -> bool {
        true
    }
    fn supported_permissions(&self) -> &'static [&'static str] {
        &["auto", "smart", "manual", "plan", "bypass"]
    }

    /// 只读工具约束：claude 的 plan 模式会拒绝一切编辑/命令，再叠加
    /// 逐次 --allowedTools 白名单与显式 --disallowedTools。
    fn supports_tool_constraints(&self) -> bool {
        true
    }

    /// 零工具轮次：`--tools ""` 卸掉全部内置工具，`--strict-mcp-config`
    /// 且不给 `--mcp-config` 就不连任何 MCP 服务器。
    fn supports_no_tools(&self) -> bool {
        true
    }

    fn build_command(&self, req: &SendRequest, bin: &str) -> Result<BuiltCommand, String> {
        let mut cmd = command_for_binary(bin);
        // 隐私：内嵌 Claude Code 默认不外发非必要遥测——使用统计/调查
        // (DISABLE_TELEMETRY)、错误上报(DISABLE_ERROR_REPORTING)、反馈类命令
        // /feedback·/bug·/share(DISABLE_FEEDBACK_COMMAND，旧名 DISABLE_BUG_COMMAND)。
        // 置任意非空值即生效；只关这三项，不动自动更新/模型调用。注意 DISABLE_TELEMETRY
        // 同时会关掉特性开关拉取（远程控制、fast 模式可用性检查随之不可用），是 CC 自身的耦合。
        cmd.env("DISABLE_TELEMETRY", "1");
        cmd.env("DISABLE_ERROR_REPORTING", "1");
        cmd.env("DISABLE_FEEDBACK_COMMAND", "1");
        cmd.arg("-p");
        cmd.arg("--input-format");
        cmd.arg("stream-json");
        cmd.arg("--output-format");
        cmd.arg("stream-json");
        cmd.arg("--verbose");
        cmd.arg("--include-partial-messages");
        // SDK control protocol over stdin/stdout: permission asks — including
        // AskUserQuestion, whose dialog is this client's job — arrive as
        // can_use_tool control_requests. Without the flag the CLI treats
        // every ask as terminal and never mounts AskUserQuestion at all.
        cmd.arg("--permission-prompt-tool");
        cmd.arg("stdio");
        // Explicit tool allowlists are applied before any host approval prompt.
        let mut preapproved: Vec<&str> = Vec::new();
        if req.no_tools {
            // 纯文本轮次（插件介绍翻译）：输入是不可信的第三方文本，模型手里
            // 不能有任何工具。prepare_launch 已保证不带白名单/电脑操控/记忆，
            // 所以下面的 --mcp-config / --allowedTools 都不会出现。会话不落盘：
            // 这类轮次从不续接，也不该出现在历史里。
            cmd.arg("--tools");
            cmd.arg("");
            cmd.arg("--strict-mcp-config");
            cmd.arg("--permission-mode");
            cmd.arg("default");
            cmd.arg("--no-session-persistence");
        } else if let Some(tools) = req.allowed_tools.as_deref() {
            // 任务工作台的只读约束：plan 模式拒绝任何编辑/命令，再叠加
            // 白名单；headless -p 下未列入 --allowedTools 的工具会被拒。
            // 已知写工具额外显式 deny，防止模式解析差异。
            cmd.arg("--permission-mode");
            cmd.arg("plan");
            cmd.arg("--allowedTools");
            for tool in tools {
                cmd.arg(tool);
            }
            cmd.arg("--disallowedTools");
            for tool in ["Bash", "Edit", "Write", "NotebookEdit", "Task"] {
                if !tools.iter().any(|allowed| allowed == tool) {
                    cmd.arg(tool);
                }
            }
        } else {
            match self.resolve_permission(req.permission.as_deref()) {
                "bypass" => {
                    cmd.arg("--dangerously-skip-permissions");
                }
                mode => {
                    cmd.arg("--permission-mode");
                    cmd.arg(match mode {
                        "manual" => "default",
                        "plan" => "plan",
                        // 「帮我批准」: the CLI's own auto mode. A classifier
                        // approves low-risk calls (read-only MCP, harmless
                        // commands); only risky ones reach the host as
                        // can_use_tool asks, i.e. the usual approval card.
                        "smart" => "auto",
                        _ => "acceptEdits",
                    });
                    if mode == "auto" {
                        // acceptEdits pre-approves file edits only; WebSearch and
                        // WebFetch still ask, and headless -p cannot prompt, so
                        // the CLI would deny every web call outright. Pre-approve
                        // the two read-only network tools in auto mode.
                        preapproved.extend(["WebSearch", "WebFetch"]);
                    }
                }
            }
        }
        // App-served MCP children, one --mcp-config carrying all of them.
        // Computer use: the screenshot/input driver (see computer_use.rs),
        // pre-approved because a click-per-approval loop is unusable; the
        // user opted in via the computer-use dialog and the driver itself
        // fails closed on missing OS grants. Memory: the per-bot memory tool
        // (memory/mcp.rs), pre-approved because remembering is a background
        // bookkeeping act the user opted into per bot — the write gate is the
        // scan/capacity check in the server, not a per-call prompt.
        let mut mcp_servers = serde_json::Map::new();
        if req.computer_use == Some(true) {
            let spec = crate::computer_use::computer_use_spec()?;
            mcp_servers.insert(spec.name.clone(), crate::computer_use::mcp_server_json(&spec));
            preapproved.push("mcp__ccgui-computer");
        }
        if let Some(bot_id) = req.memory_bot.as_deref() {
            let spec = crate::memory::mcp::bound_spec(bot_id)?;
            mcp_servers.insert(spec.name.clone(), crate::computer_use::mcp_server_json(&spec));
            preapproved.push("mcp__ccgui-memory");
        }
        if !mcp_servers.is_empty() {
            let config = serde_json::json!({ "mcpServers": mcp_servers });
            cmd.arg("--mcp-config");
            cmd.arg(config.to_string());
        }
        // Agent browser: its run token rides the server env, so the entry goes
        // through a private file instead of the inline JSON above (argv is
        // readable for the child's whole lifetime). `--mcp-config` is
        // repeatable. Pre-approved like computer use: the user opted in for
        // this conversation and can take over the panel at any time.
        let mut cleanup_files = Vec::new();
        if let Some(binding) = req.browser.as_ref() {
            let spec = crate::browser_agent::mcp_spec(binding)?;
            let mut servers = serde_json::Map::new();
            servers.insert(spec.name.clone(), crate::computer_use::mcp_server_json(&spec));
            let path = crate::mcp::launch::stage_mcp_config(servers, "claude-staging", "browser")?;
            cleanup_files.push(path.clone());
            cmd.arg("--mcp-config");
            cmd.arg(path);
            preapproved.push("mcp__ccgui-browser");
        }
        if !preapproved.is_empty() {
            cmd.arg("--allowedTools");
            for tool in preapproved {
                cmd.arg(tool);
            }
        }
        if let Some(model) = req.model.as_deref() {
            cmd.arg("--model");
            // prepare_launch resolves aliases against the selected channel;
            // reading native settings here would remap independent channels.
            cmd.arg(model);
        }
        // 追加用户自定义系统提示词到 Claude Code 自带提示词之后（不替换）。
        // prepare_launch 已保证非空且只在 claude 引擎填入；空即不传、行为不变。
        if let Some(text) = req
            .append_system_prompt
            .as_deref()
            .map(str::trim)
            .filter(|text| !text.is_empty())
        {
            cmd.arg("--append-system-prompt");
            cmd.arg(text);
        }
        if let Some(effort) = req.effort.as_deref() {
            // The UI's top stop is "ultra"; Claude Code only knows up to "max"
            // and silently falls back to its default effort on anything else,
            // so the strongest setting would quietly become a weak one.
            let effort = if effort == "ultra" { "max" } else { effort };
            cmd.arg("--effort");
            cmd.arg(effort);
            cmd.env("CLAUDE_CODE_EFFORT_LEVEL", effort);
            // Token budget is a side channel for older CLIs; it must not rewrite the effort string.
            match effort {
                "medium" => {
                    cmd.env("MAX_THINKING_TOKENS", "16384");
                }
                "high" => {
                    cmd.env("MAX_THINKING_TOKENS", "65536");
                }
                "xhigh" => {
                    cmd.env("MAX_THINKING_TOKENS", "131072");
                }
                "max" | "ultra" => {
                    cmd.env("MAX_THINKING_TOKENS", "262144");
                }
                _ => {}
            }
        }
        // Granted directories ride every launch: the CLI cannot expand its
        // allowed-dirs mid-process, and each send is a fresh process anyway,
        // so a grant approved mid-conversation takes effect on the next send.
        let mut seen_dirs = std::collections::HashSet::new();
        for dir in &req.additional_dirs {
            let dir = dir.trim();
            if dir.is_empty()
                || dir == req.workspace.to_string_lossy()
                || !seen_dirs.insert(dir.to_string())
            {
                continue;
            }
            cmd.arg("--add-dir");
            cmd.arg(dir);
        }
        if let Some(session_id) = req.session_id.as_deref() {
            cmd.arg("--resume");
            cmd.arg(session_id);
        }
        let stdin_payload = images::claude_stdin_message(&req.prompt, &req.images, &req.workspace)?;
        Ok(BuiltCommand {
            command: cmd,
            stdin_payload: Some(stdin_payload),
            keep_stdin_open: true,
            cleanup_files,
            mcp_restore: None,
            preassigned_session_id: None,
        })
    }

    fn parse_line(&self, line: &str, out: &mut Vec<EngineEvent>) {
        self.parse_line_with(line, out, true);
    }
}

impl ClaudeEngine {
    /// Parse one line of the Claude-style stdout protocol (CodeBuddy speaks it
    /// too). `drop_subagent_lines` opts into the `parent_tool_use_id` filter:
    /// subagent (Agent/Task) lines share this stdout with the main turn but are
    /// not main-turn output. Parsing them leaks the subagent's tool results
    /// into the main timeline (an unknown call id falls back to the newest tool
    /// row, so they overwrite the Agent row's result), reports the subagent's
    /// model as the session's, and — once the main turn has ended while a
    /// background agent keeps working — reopens the settled run
    /// (`turn_resumed`) on its first tool result, locking the composer into the
    /// queue for as long as the agent runs. CodeBuddy reports its foreground
    /// subagents the same way and their writes belong in the main timeline, so
    /// it passes `false`.
    pub(crate) fn parse_line_with(
        &self,
        line: &str,
        out: &mut Vec<EngineEvent>,
        drop_subagent_lines: bool,
    ) {
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            return;
        };
        let event_type = value.get("type").and_then(Value::as_str).unwrap_or("");
        // Content lines only: a `control_*` line is the CLI waiting for our
        // answer, and dropping one would park the run forever.
        if drop_subagent_lines
            && !event_type.starts_with("control_")
            && value
                .get("parent_tool_use_id")
                .and_then(Value::as_str)
                .is_some_and(|id| !id.trim().is_empty())
        {
            return;
        }
        match event_type {
            "system" => {
                push_session_id(&value, "session_id", out);
                let subtype = value.get("subtype").and_then(Value::as_str);
                if subtype == Some("api_retry") {
                    // Live progress, not an error: the CLI backs off for
                    // minutes (10 attempts, 30s+ delays) and then continues.
                    // The run status line shows "重试中 x/y"; the detail
                    // rides along for its tooltip.
                    out.push(EngineEvent::Retry {
                        attempt: value.get("attempt").and_then(Value::as_u64).unwrap_or(0),
                        max: value
                            .get("max_retries")
                            .and_then(Value::as_u64)
                            .unwrap_or(0),
                        message: format_api_retry(&value),
                    });
                } else if subtype == Some("init") {
                    // The CLI only expands built-in, plugin and MCP-prompt
                    // commands in this session's parser; they have no file
                    // under `commands/` or `skills/`, so the `/` picker would
                    // never discover them on its own. Capture the advertised
                    // names here and let the catalog merge them.
                    if let Some(items) = value.get("slash_commands").and_then(Value::as_array) {
                        let commands: Vec<_> = items
                            .iter()
                            .filter_map(Value::as_str)
                            .map(str::trim)
                            .filter(|name| !name.is_empty())
                            .map(str::to_string)
                            .collect();
                        // [] explicitly disables commands. Missing or malformed
                        // data is not an authoritative update to the catalog.
                        if items.is_empty() || !commands.is_empty() {
                            out.push(EngineEvent::SlashCommands(commands));
                        }
                    }
                    // `system/init` is the only place the CLI reports which MCP
                    // servers it actually loaded. Capture it as an engine event
                    // (session-scoped snapshot for the MCP settings page); its
                    // `tools` list lets us attribute `mcp__<server>__<tool>`
                    // names back to each server.
                    let servers = value
                        .get("mcp_servers")
                        .or_else(|| value.get("mcpServers"))
                        .and_then(Value::as_array)
                        .map(|items| {
                            items
                                .iter()
                                .filter_map(|item| {
                                    let name = item
                                        .get("name")
                                        .and_then(Value::as_str)
                                        .map(str::trim)
                                        .filter(|name| !name.is_empty())?;
                                    let status = item
                                        .get("status")
                                        .and_then(Value::as_str)
                                        .map(str::trim)
                                        .filter(|status| !status.is_empty())
                                        .map(str::to_string);
                                    Some((name.to_string(), status))
                                })
                                .collect::<Vec<_>>()
                        })
                        .unwrap_or_default();
                    if !servers.is_empty() {
                        let tools = value
                            .get("tools")
                            .and_then(Value::as_array)
                            .map(|items| {
                                items
                                    .iter()
                                    .filter_map(Value::as_str)
                                    .map(str::to_string)
                                    .collect::<Vec<_>>()
                            })
                            .unwrap_or_default();
                        out.push(EngineEvent::McpServers { servers, tools });
                    }
                } else if subtype == Some("task_notification") {
                    if value.get("status").and_then(Value::as_str) == Some("stopped") {
                        if let Ok(mut lock) = self.stopped_task_result_pending.lock() {
                            *lock = true;
                        }
                    } else if let Ok(mut background) = self.background.lock() {
                        // Foreground calls report their end here too; only a
                        // background task's end makes the CLI speak up again.
                        let id = value.get("task_id").and_then(Value::as_str);
                        if background.tasks.iter().any(|task| Some(task.id.as_str()) == id) {
                            background.followup_due = true;
                        }
                    }
                } else if subtype == Some("task_started") {
                    if let (Some(task_id), Some(tool_use_id), Ok(mut background)) = (
                        value.get("task_id").and_then(Value::as_str),
                        value.get("tool_use_id").and_then(Value::as_str),
                        self.background.lock(),
                    ) {
                        if background.identify(task_id, tool_use_id) {
                            out.push(background.snapshot());
                        }
                    }
                } else if subtype == Some("background_tasks_changed") {
                    if let Ok(mut background) = self.background.lock() {
                        background.replace(
                            value
                                .get("tasks")
                                .and_then(Value::as_array)
                                .map_or(&[][..], Vec::as_slice),
                        );
                        out.push(background.snapshot());
                    }
                } else if subtype == Some("status") && value.get("permissionMode").is_none() {
                    // "compacting" when it starts to summarize the conversation
                    // and every 30 seconds from then on, null when that is over.
                    // The repeats come off a timer, network or not; only a grown
                    // count, which automatic compactions give, means that the
                    // summary keeps coming in. Every model call ("requesting")
                    // and a changed permission mode are told in such lines too.
                    let written = (value.get("status").and_then(Value::as_str)
                        == Some("compacting"))
                    .then(|| {
                        value
                            .get("compact_output_chars")
                            .and_then(Value::as_u64)
                            .unwrap_or(0)
                    });
                    if let Ok(mut compacting) = self.compacting.lock() {
                        let before = std::mem::replace(&mut *compacting, written);
                        if written.is_some() != before.is_some() || written > before {
                            out.push(EngineEvent::Compaction {
                                active: written.is_some(),
                                reason: None,
                            });
                        }
                    }
                } else if subtype == Some("compact_boundary") {
                    if let Some(post_tokens) = value
                        .get("compactMetadata")
                        .and_then(|m| m.get("postTokens").or_else(|| m.get("post_tokens")))
                        .and_then(Value::as_i64)
                    {
                        if let Ok(mut lock) = self.compact_post_tokens.lock() {
                            *lock = Some(post_tokens);
                        }
                        let usage_obj = serde_json::json!({
                            "input_tokens": post_tokens,
                            "total_tokens": post_tokens,
                        });
                        out.push(EngineEvent::Usage(usage_obj));
                    }
                }
            }
            "stream_event" => {
                let first = out.len();
                parse_stream_event(
                    &self.pending_tool_json,
                    &self.tool_names,
                    &self.tool_paths,
                    &value,
                    out,
                );
                self.note_shell_commands(&out[first..]);
            }
            "assistant" => {
                // Full message snapshot; used as session-id and actual model source.
                push_session_id(&value, "session_id", out);
                let reported_model = value
                    .get("message")
                    .and_then(|m| m.get("model"))
                    .or_else(|| value.get("model"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let reported_effort = value
                    .get("message")
                    .and_then(|m| m.get("thinking_effort").or_else(|| m.get("effort")))
                    .or_else(|| value.get("thinking_effort"))
                    // Only use effort explicitly present in this streamed assistant
                    // payload. Local transcript metadata is not response evidence.
                    .or_else(|| value.get("effort"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                // `<synthetic>` marks messages the CLI fabricated locally
                // (errors, interrupts, local commands): not a served model,
                // and it must not replace the displayed model either.
                let served_model = reported_model.filter(|model| !model.starts_with('<'));
                if let Some(model) = served_model.clone() {
                    out.push(EngineEvent::Model(model));
                }
                if let Some(effort) = reported_effort.clone() {
                    out.push(EngineEvent::Effort(effort));
                }
                // The response's own account of what ran.
                if served_model.is_some() || reported_effort.is_some() {
                    out.push(EngineEvent::Served {
                        model: served_model,
                        effort: reported_effort,
                    });
                }
            }
            "user" => {
                // tool_result blocks carry permission denials as is_error
                // text (headless cannot prompt). Surface them so the UI can
                // offer a directory grant instead of letting the model
                // narrate a terminal prompt that does not exist.
                for (id, text) in tool_result_permission_denials(&value) {
                    // The denied call's structured input is authoritative:
                    // resolve the real path argument by tool_use id and only
                    // fall back to scraping the free-text error when the call
                    // was never seen (e.g. resumed transcript) or carries no
                    // path argument (e.g. Bash).
                    let tool = id
                        .as_ref()
                        .and_then(|id| self.tool_names.lock().ok()?.get(id).cloned());
                    if is_question_tool(tool.as_deref()) {
                        continue;
                    }
                    let path = id
                        .as_ref()
                        .and_then(|id| self.tool_paths.lock().ok()?.get(id).cloned())
                        .or_else(|| extract_absolute_path(&text));
                    out.push(EngineEvent::PermissionDenied {
                        tool,
                        path,
                        message: text,
                        tool_use_id: id,
                    });
                }
                // Tool result output emitted in response to tool_use. The
                // tool name is resolved from the tool_use_id recorded at
                // content_block_start, so the result patch lands on the
                // matching row even when tool calls run in parallel.
                if let Some(content) = value
                    .get("message")
                    .and_then(|m| m.get("content"))
                    .and_then(Value::as_array)
                {
                    for block in content {
                        if block.get("type").and_then(Value::as_str) == Some("tool_result") {
                            // Permission denials are surfaced as grant cards
                            // above; denial-shaped text without is_error stays
                            // silent for the same reason. Keep both out of the
                            // timeline panel to avoid double-reporting.
                            if is_claude_permission_denial(&tool_result_block_text(block)) {
                                continue;
                            }
                            let tool_call_id = block.get("tool_use_id").and_then(Value::as_str);
                            let name = tool_call_id
                                .and_then(|id| {
                                    self.tool_names
                                        .lock()
                                        .ok()
                                        .and_then(|map| map.get(id).cloned())
                                })
                                .unwrap_or_default();
                            if block
                                .get("is_error")
                                .and_then(Value::as_bool)
                                .unwrap_or(false)
                            {
                                // A declined question is the user's answer,
                                // not a failed call.
                                if is_question_tool(Some(name.as_str())) {
                                    continue;
                                }
                                // Any other failure (non-zero exit,
                                // <tool_use_error>, a rejected call) lands on
                                // its row in the same `{ text, isError }`
                                // shape a reopened session reads back
                                // (history::extract), so the timeline marks
                                // the call failed instead of leaving it
                                // looking unanswered.
                                let failed = serde_json::json!({
                                    "text": tool_result_block_text(block),
                                    "isError": true,
                                });
                                out.push(super::tool_result_patch_with_id(
                                    name,
                                    Some(&failed),
                                    tool_call_id,
                                ));
                                continue;
                            }
                            // An Edit / Write keeps its structured result (the
                            // line hunks the turn-changes card shows and
                            // reverts); everything else keeps the envelope or
                            // the block content as before.
                            let edit = claude_edit_result(
                                value.get("tool_use_result").or_else(|| value.get("toolUseResult")),
                            );
                            let res = edit
                                .as_ref()
                                .or_else(|| value.get("toolUseResult"))
                                .or_else(|| block.get("content"));
                            out.push(super::tool_result_patch_with_id(name, res, tool_call_id));
                        }
                    }
                }
            }
            "prompt_suggestion" => {
                if let Some(text) = value.get("suggestion").and_then(Value::as_str) {
                    out.push(EngineEvent::NextPrompt(text.to_string()));
                }
            }
            "result" => {
                let stopped_task_result = self
                    .stopped_task_result_pending
                    .lock()
                    .map(|mut lock| std::mem::take(&mut *lock))
                    .unwrap_or(false);
                if stopped_task_result
                    && value.get("num_turns").and_then(Value::as_u64) == Some(0)
                    && value.get("is_error").and_then(Value::as_bool) != Some(true)
                    // Absent or blank: a CLI variant that omits `result` on
                    // this bookkeeping line must not resurrect the old bug.
                    && value
                        .get("result")
                        .and_then(Value::as_str)
                        .map_or(true, |text| text.trim().is_empty())
                {
                    return;
                }
                if let Ok(mut background) = self.background.lock() {
                    // This turn's calls are over, and so is the follow-up turn
                    // if this was one.
                    background.commands.clear();
                    background.followup_due = false;
                }
                // Structured fallback: the final result lists every denial
                // of the turn. The frontend dedupes against the tool_result
                // signal above (same path), so double-reporting is harmless.
                if let Some(denials) = value.get("permission_denials").and_then(Value::as_array) {
                    for denial in denials {
                        let tool = denial
                            .get("tool_name")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|t| !t.is_empty())
                            .map(str::to_string);
                        if is_question_tool(tool.as_deref()) {
                            continue;
                        }
                        let path = denial.get("tool_input").and_then(super::tool_path_arg);
                        let tool_use_id = denial
                            .get("tool_use_id")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|id| !id.is_empty())
                            .map(str::to_string);
                        if tool.is_some() || path.is_some() {
                            out.push(EngineEvent::PermissionDenied {
                                tool,
                                path,
                                message: String::new(),
                                tool_use_id,
                            });
                        }
                    }
                }
                let session_id = value
                    .get("session_id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let raw_usage = value.get("usage").cloned();
                let usage = if let Ok(mut lock) = self.compact_post_tokens.lock() {
                    match lock.take() {
                        Some(post_tokens) => Some(compact_usage(post_tokens, raw_usage.as_ref())),
                        None => raw_usage,
                    }
                } else {
                    raw_usage
                }
                .map(|usage| attach_reported_context_window(usage, &value));
                let is_error = value
                    .get("is_error")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let subtype = value.get("subtype").and_then(Value::as_str).unwrap_or("");
                let localized_result = value
                    .get("result")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|text| !text.is_empty());
                if is_error || subtype.starts_with("error") {
                    out.push(EngineEvent::Error(
                        localized_result.unwrap_or("claude turn failed").to_string(),
                    ));
                } else {
                    // Local-only commands (`/usage`, `/context`, `/model`, ...)
                    // finish with `num_turns: 0` and no stream events: the
                    // CLI's answer exists only in `result`. Surface it as a
                    // settled assistant message so selecting one is not a
                    // blank turn. The stopped-task bookkeeping line returned
                    // above (empty result), and model turns count at least one
                    // turn.
                    if value.get("num_turns").and_then(Value::as_u64) == Some(0) {
                        if let Some(text) = localized_result {
                            out.push(EngineEvent::Message {
                                role: "assistant".to_string(),
                                text: text.to_string(),
                                path: None,
                                todos: None,
                                args: None,
                                result: None,
                                patch: false,
                                tool_call_id: None,
                            });
                        }
                    }
                    out.push(EngineEvent::Done { session_id, usage });
                }
            }
            "control_request" => {
                // SDK control protocol asks. AskUserQuestion surfaces to the
                // UI; tool approvals are dispatched separately. MCP elicitation
                // and unknown subtypes receive an immediate response.
                let request = value.get("request");
                let subtype = request
                    .and_then(|r| r.get("subtype"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let request_id = value
                    .get("request_id")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if request_id.is_empty() {
                    return;
                }
                if subtype == "can_use_tool" {
                    let tool_name = request
                        .and_then(|r| r.get("tool_name"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    if tool_name == "AskUserQuestion" {
                        out.push(EngineEvent::Question {
                            request_id: request_id.to_string(),
                            tool_use_id: request
                                .and_then(|r| r.get("tool_use_id"))
                                .and_then(Value::as_str)
                                .map(str::to_string),
                            input: request
                                .and_then(|r| r.get("input"))
                                .cloned()
                                .unwrap_or(Value::Null),
                        });
                    } else {
                        out.push(EngineEvent::ControlPermission {
                            request_id: request_id.to_string(),
                            tool_name,
                            tool_use_id: request
                                .and_then(|r| r.get("tool_use_id"))
                                .and_then(Value::as_str)
                                .map(str::to_string),
                            input: request
                                .and_then(|r| r.get("input"))
                                .cloned()
                                .unwrap_or(Value::Null),
                            suggestions: request
                                .and_then(|r| r.get("permission_suggestions"))
                                .filter(|s| s.is_array())
                                .cloned(),
                        });
                    }
                } else if subtype == "elicitation" {
                    // MCP elicitation (form input / confirmation from an MCP
                    // server). No form UI here: decline so the MCP tool call
                    // settles instead of hanging the turn (issue #1432).
                    out.push(EngineEvent::ElicitationDecline {
                        request_id: request_id.to_string(),
                    });
                } else {
                    out.push(EngineEvent::ControlRequestError {
                        request_id: request_id.to_string(),
                        subtype: subtype.to_string(),
                    });
                }
            }
            // The answer to a request of ours (see background_tasks::stop).
            "control_response" => {
                let response = value.get("response");
                let text = |key: &str| {
                    response
                        .and_then(|response| response.get(key))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|text| !text.is_empty())
                };
                let Some(request_id) = text("request_id") else {
                    return;
                };
                out.push(EngineEvent::ControlResponse {
                    request_id: request_id.to_string(),
                    result: if text("subtype") == Some("success") {
                        Ok(response
                            .and_then(|response| response.get("response"))
                            .cloned()
                            .unwrap_or(Value::Null))
                    } else {
                        Err(super::reader::redact_secrets(
                            text("error").unwrap_or("the CLI refused the request"),
                        ))
                    },
                });
            }
            "control_cancel_request" => {
                if let Some(request_id) = value.get("request_id").and_then(Value::as_str) {
                    out.push(EngineEvent::QuestionSettled {
                        request_id: request_id.to_string(),
                    });
                }
            }
            _ => {}
        }
    }
}

impl ClaudeEngine {
    /// Remember the command of each shell call: if it turns out to run in the
    /// background, the list can show what runs, not only the model's label.
    fn note_shell_commands(&self, events: &[EngineEvent]) {
        for event in events {
            let EngineEvent::Message {
                args: Some(args),
                tool_call_id: Some(id),
                ..
            } = event
            else {
                continue;
            };
            let command = args
                .get("command")
                .and_then(Value::as_str)
                .and_then(display_command);
            if let (Some(command), Ok(mut background)) = (command, self.background.lock()) {
                background.commands.insert(id.clone(), command);
            }
        }
    }
}

/// Fold the CLI's reported context window into a turn's usage.
///
/// Claude's `result` line carries the window per model under `modelUsage`
/// (`{ "<model>": { contextWindow, maxOutputTokens, … } }`); it never sends
/// `model_context_window`, which is the key the rest of the app reads. Without
/// this, every Claude turn fell through to the UI's assumed 200k — wrong for
/// the 1M `[1m]` variants, and unverifiable for the rest.
///
/// A turn can name several models (a subagent on a cheap model, background
/// work). The one that actually ran the turn is the one with the most tokens,
/// so its window wins; entries without a usable window are ignored.
fn attach_reported_context_window(mut usage: Value, source: &Value) -> Value {
    if usage.get("model_context_window").is_some() {
        return usage;
    }
    let Some(models) = source.get("modelUsage").and_then(Value::as_object) else {
        return usage;
    };
    let busiest = models
        .values()
        .filter_map(|model| {
            let window = model.get("contextWindow").and_then(Value::as_i64)?;
            if window <= 0 {
                return None;
            }
            let tokens: i64 = [
                "inputTokens",
                "outputTokens",
                "cacheReadInputTokens",
                "cacheCreationInputTokens",
            ]
            .iter()
            .filter_map(|key| model.get(*key).and_then(Value::as_i64))
            .sum();
            Some((tokens, window))
        })
        .max_by_key(|(tokens, _)| *tokens);
    let Some((_, window)) = busiest else {
        return usage;
    };
    if let Some(object) = usage.as_object_mut() {
        object.insert("model_context_window".to_string(), Value::from(window));
    }
    usage
}

/// Usage snapshot for a compacted turn. Occupancy is the post-compaction
/// remainder (`post_tokens`), not the turn's billing input, but the turn's
/// output still enters the context afterwards and the reported context
/// window is carried over so the breakdown keeps its segments and scale
/// (total = post_tokens + output_tokens).
fn compact_usage(post_tokens: i64, raw: Option<&Value>) -> Value {
    let output = raw
        .and_then(|u| u.get("output_tokens"))
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let mut usage = serde_json::json!({
        "input_tokens": post_tokens,
        "output_tokens": output,
        "total_tokens": post_tokens + output,
    });
    if let (Some(raw), Some(obj)) = (raw, usage.as_object_mut()) {
        if let Some(window) = raw.get("model_context_window") {
            obj.insert("model_context_window".to_string(), window.clone());
        }
    }
    usage
}

/// A declined or skipped question is the user's own answer, not a permission
/// the user could grant here: never surface it as a grant card (CodeBuddy
/// lists a declined AskUserQuestion in the result's `permission_denials`).
fn is_question_tool(tool: Option<&str>) -> bool {
    tool == Some("AskUserQuestion")
}

fn is_claude_permission_denial(message: &str) -> bool {
    // Tool output can contain OS errors or arbitrary prose. Match the known
    // Claude refusal template here; other denials use result.permission_denials.
    let normalized = message.trim().trim_end_matches('.').to_ascii_lowercase();
    normalized.starts_with("claude requested permissions to ")
        && (normalized.ends_with(", but you haven't granted it yet")
            || normalized.ends_with(", but you have not granted it yet"))
}

/// First absolute-path-looking token in free text: Windows `C:\…` / `C:/…`
/// or POSIX `/…`, with surrounding quotes and punctuation trimmed.
fn extract_absolute_path(text: &str) -> Option<String> {
    for token in text.split_whitespace() {
        let cleaned = token.trim_matches(|c: char| {
            matches!(
                c,
                '"' | '\'' | '`' | ',' | ';' | ')' | '(' | '[' | ']' | '{' | '}' | '.'
            )
        });
        let bytes = cleaned.as_bytes();
        if cleaned.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes[2] == b'\\' || bytes[2] == b'/')
        {
            return Some(cleaned.to_string());
        }
        if cleaned.starts_with('/') && cleaned.len() > 1 {
            return Some(cleaned.to_string());
        }
    }
    None
}

/// Text payload of a single tool_result block: plain string or joined text
/// parts.
fn tool_result_block_text(block: &Value) -> String {
    match block.get("content") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(parts)) => parts
            .iter()
            .filter(|p| p.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|p| p.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

/// (tool_use id, denial text) pairs of tool_result blocks in a "user" stream line.
fn tool_result_permission_denials(value: &Value) -> Vec<(Option<String>, String)> {
    let mut out = Vec::new();
    let Some(content) = value
        .get("message")
        .and_then(|m| m.get("content"))
        .and_then(Value::as_array)
    else {
        return out;
    };
    for block in content {
        if block.get("type").and_then(Value::as_str) != Some("tool_result") {
            continue;
        }
        if !block
            .get("is_error")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            continue;
        }
        let text = tool_result_block_text(block);
        if is_claude_permission_denial(&text) {
            let id = block
                .get("tool_use_id")
                .and_then(Value::as_str)
                .map(str::to_string);
            out.push((id, text.trim().chars().take(500).collect()));
        }
    }
    out
}

/// Human-readable line for a `system/api_retry` event.
fn format_api_retry(value: &Value) -> String {
    let attempt = value.get("attempt").and_then(Value::as_u64).unwrap_or(0);
    let max = value
        .get("max_retries")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let delay_ms = value
        .get("retry_delay_ms")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let detail = value
        .get("error")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|e| !e.is_empty() && *e != "unknown");
    let mut msg = match value.get("error_status").and_then(Value::as_u64) {
        Some(code) => format!("API error (HTTP {code})"),
        None => match detail {
            Some(detail) => format!("API error: {detail}"),
            None => "API error".to_string(),
        },
    };
    msg.push_str(&format!(
        "; retrying ({attempt}/{max}) in {:.1}s",
        delay_ms as f64 / 1000.0
    ));
    msg
}

/// Anthropic SSE wrapped events (requires --include-partial-messages).
fn parse_stream_event(
    pending: &Mutex<HashMap<u64, PendingTool>>,
    tool_names: &Mutex<HashMap<String, String>>,
    tool_paths: &Mutex<HashMap<String, String>>,
    value: &Value,
    out: &mut Vec<EngineEvent>,
) {
    let Some(event) = value.get("event") else {
        return;
    };
    match event.get("type").and_then(Value::as_str) {
        Some("message_start") => out.push(EngineEvent::Generation { active: true }),
        // Decode window closes after the last block (tool arguments included).
        Some("message_stop") => out.push(EngineEvent::Generation { active: false }),
        Some("content_block_delta") => parse_content_block_delta(pending, event, out),
        // Tool calls surface at block start with `input: {}`; the real
        // arguments stream in as `input_json_delta` and flush on stop.
        Some("content_block_start") => {
            parse_content_block_start(pending, tool_names, tool_paths, event, out)
        }
        Some("content_block_stop") => parse_content_block_stop(pending, tool_paths, event, out),
        _ => {}
    }
}

fn parse_content_block_delta(
    pending: &Mutex<HashMap<u64, PendingTool>>,
    event: &Value,
    out: &mut Vec<EngineEvent>,
) {
    let Some(delta) = event.get("delta") else {
        return;
    };
    match delta.get("type").and_then(Value::as_str) {
        Some("text_delta") | Some("thinking_delta") => {
            let is_thinking = delta.get("type").and_then(Value::as_str) == Some("thinking_delta");
            let key = if is_thinking { "thinking" } else { "text" };
            let Some(text) = delta.get(key).and_then(Value::as_str) else {
                return;
            };
            if text.is_empty() {
                return;
            }
            if is_thinking {
                out.push(EngineEvent::Thinking(text.to_string()));
            } else {
                out.push(EngineEvent::Delta(text.to_string()));
            }
        }
        Some("input_json_delta") => {
            let Some(partial) = delta.get("partial_json").and_then(Value::as_str) else {
                return;
            };
            if partial.is_empty() {
                return;
            }
            // The arguments reach their row only at block stop; a long Write
            // or Edit streams for minutes before that, and this chunk's size
            // is the only sign the model is still writing.
            out.push(output_progress(partial));
            let Some(index) = event.get("index").and_then(Value::as_u64) else {
                return;
            };
            if let Ok(mut map) = pending.lock() {
                if let Some(tool) = map.get_mut(&index) {
                    tool.json.push_str(partial);
                }
            }
        }
        _ => {}
    }
}

fn parse_content_block_start(
    pending: &Mutex<HashMap<u64, PendingTool>>,
    tool_names: &Mutex<HashMap<String, String>>,
    tool_paths: &Mutex<HashMap<String, String>>,
    event: &Value,
    out: &mut Vec<EngineEvent>,
) {
    let Some(block) = event.get("content_block") else {
        return;
    };
    if block.get("type").and_then(Value::as_str) != Some("tool_use") {
        return;
    }
    let name = block
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("tool")
        .to_string();
    let input = block.get("input");
    if let Some(id) = block.get("id").and_then(Value::as_str) {
        if let Ok(mut map) = tool_names.lock() {
            map.insert(id.to_string(), name.clone());
        }
        // Non-streaming lines carry the full input at block start; record
        // its path argument immediately (partial streams patch it at stop).
        if let Some(path) = input.and_then(super::tool_path_arg) {
            if let Ok(mut map) = tool_paths.lock() {
                map.insert(id.to_string(), path);
            }
        }
    }
    let tool_call_id = block.get("id").and_then(Value::as_str).map(str::to_string);
    if let Some(index) = event.get("index").and_then(Value::as_u64) {
        if let Ok(mut map) = pending.lock() {
            map.insert(
                index,
                PendingTool {
                    name: name.clone(),
                    id: block.get("id").and_then(Value::as_str).map(str::to_string),
                    json: String::new(),
                    tool_call_id: tool_call_id.clone(),
                },
            );
        }
    }
    // Name-only start so the timeline can show the tool immediately; args
    // patch in when the JSON stream completes (or if input is already full).
    out.push(tool_call_message_with_id(name, input, tool_call_id.as_deref()));
}

fn parse_content_block_stop(
    pending: &Mutex<HashMap<u64, PendingTool>>,
    tool_paths: &Mutex<HashMap<String, String>>,
    event: &Value,
    out: &mut Vec<EngineEvent>,
) {
    let Some(index) = event.get("index").and_then(Value::as_u64) else {
        return;
    };
    let Some(tool) = pending.lock().ok().and_then(|mut map| map.remove(&index)) else {
        return;
    };
    let trimmed = tool.json.trim();
    if trimmed.is_empty() {
        return;
    }
    let Ok(args) = serde_json::from_str::<Value>(trimmed) else {
        return;
    };
    if let (Some(id), Some(path)) = (tool.id.as_ref(), super::tool_path_arg(&args)) {
        if let Ok(mut map) = tool_paths.lock() {
            map.insert(id.clone(), path);
        }
    }
    out.push(tool_call_patch_with_id(
        tool.name,
        Some(&args),
        tool.tool_call_id.as_deref(),
    ));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn init_event_reports_mcp_servers_and_tools() {
        let line = serde_json::json!({
            "type": "system",
            "subtype": "init",
            "session_id": "s-1",
            "mcp_servers": [
                { "name": "alpha", "status": "connected" },
                { "name": "broken", "status": "failed" },
                { "name": "  " }
            ],
            "tools": ["Bash", "mcp__alpha__search", 7]
        })
        .to_string();
        let mut out = Vec::new();
        ClaudeEngine::new().parse_line(&line, &mut out);
        let (servers, tools) = out
            .iter()
            .find_map(|event| match event {
                EngineEvent::McpServers { servers, tools } => Some((servers, tools)),
                _ => None,
            })
            .expect("init must emit an MCP snapshot event");
        assert_eq!(
            servers,
            &vec![
                ("alpha".to_string(), Some("connected".to_string())),
                ("broken".to_string(), Some("failed".to_string())),
            ]
        );
        assert_eq!(
            tools,
            &vec!["Bash".to_string(), "mcp__alpha__search".to_string()]
        );

        // 没有 mcp_servers 的 init 不产生事件（不凭空造快照）。
        let mut out = Vec::new();
        ClaudeEngine::new().parse_line(
            &serde_json::json!({
                "type": "system",
                "subtype": "init",
                "session_id": "s-2",
                "mcp_servers": []
            })
            .to_string(),
            &mut out,
        );
        assert!(!out
            .iter()
            .any(|event| matches!(event, EngineEvent::McpServers { .. })));
    }

    #[test]
    fn init_event_reports_advertised_slash_commands() {
        let mut out = Vec::new();
        ClaudeEngine::new().parse_line(
            &serde_json::json!({
                "type": "system",
                "subtype": "init",
                "session_id": "s-3",
                "slash_commands": ["loop", "  ", 7, "superpowers:brainstorming"]
            })
            .to_string(),
            &mut out,
        );
        let commands = out
            .iter()
            .find_map(|event| match event {
                EngineEvent::SlashCommands(commands) => Some(commands),
                _ => None,
            })
            .expect("init must emit the advertised command list");
        assert_eq!(
            commands,
            &vec!["loop".to_string(), "superpowers:brainstorming".to_string()]
        );

        // An init payload without the field advertises nothing.
        let mut out = Vec::new();
        ClaudeEngine::new().parse_line(
            &serde_json::json!({
                "type": "system",
                "subtype": "init",
                "session_id": "s-4"
            })
            .to_string(),
            &mut out,
        );
        assert!(!out
            .iter()
            .any(|event| matches!(event, EngineEvent::SlashCommands(_))));
    }

    #[test]
    fn slash_commands_distinguish_disabled_from_malformed_reports() {
        for (payload, disabled) in [
            (serde_json::json!([]), true),
            (serde_json::json!(null), false),
            (serde_json::json!("invalid"), false),
            (serde_json::json!([7, "  "]), false),
        ] {
            let mut events = Vec::new();
            ClaudeEngine::new().parse_line(
                &serde_json::json!({
                    "type": "system", "subtype": "init", "slash_commands": payload
                }).to_string(),
                &mut events,
            );
            let report = events.iter().find_map(|event| match event {
                EngineEvent::SlashCommands(names) => Some(names.as_slice()),
                _ => None,
            });
            assert_eq!(report, disabled.then_some(&[][..]), "{payload}");
        }
    }

    #[test]
    fn local_command_output_reaches_the_chat() {
        // 本地命令不走模型：文本只在 `<synthetic>` assistant 快照与 result.result 里。
        let engine = ClaudeEngine::new();
        let mut out = Vec::new();
        for line in [
            serde_json::json!({
                "type": "assistant",
                "session_id": "s-local",
                "message": {
                    "id": "m1", "model": "<synthetic>", "role": "assistant", "type": "message",
                    "content": [{"type": "text", "text": "Estimated cost: $0.0000"}]
                }
            }),
            serde_json::json!({
                "type": "result", "subtype": "success", "is_error": false,
                "num_turns": 0, "session_id": "s-local",
                "result": "Estimated cost: $0.0000"
            }),
        ] {
            engine.parse_line(&line.to_string(), &mut out);
        }
        let shown = out.iter().any(|event| match event {
            EngineEvent::Delta(text) => text.contains("Estimated cost"),
            EngineEvent::Message { role, text, .. } => {
                role == "assistant" && text.contains("Estimated cost")
            }
            _ => false,
        });
        assert!(shown, "本地命令的输出没有产生任何文字事件：{out:?}");
        assert!(
            !out.iter()
                .any(|event| matches!(event, EngineEvent::Model(model) if model.starts_with('<'))),
            "`<synthetic>` 不应替换会话的模型显示：{out:?}"
        );
    }

    #[test]
    fn assistant_snapshot_reports_the_served_selection() {
        let mut out = Vec::new();
        ClaudeEngine::new().parse_line(
            &serde_json::json!({
                "type": "assistant",
                "session_id": "s-1",
                "message": { "model": "claude-opus-4", "thinking_effort": "high" }
            })
            .to_string(),
            &mut out,
        );
        assert!(
            out.iter().any(|e| matches!(
                e,
                EngineEvent::Served { model: Some(model), effort: Some(effort) }
                    if model == "claude-opus-4" && effort == "high"
            )),
            "got {out:?}"
        );

        // `<synthetic>` marks a message the CLI fabricated locally (an error
        // or an interrupt): not a served model, so no evidence is emitted.
        let mut out = Vec::new();
        ClaudeEngine::new().parse_line(
            &serde_json::json!({
                "type": "assistant",
                "message": { "model": "<synthetic>" }
            })
            .to_string(),
            &mut out,
        );
        assert!(
            !out.iter().any(|e| matches!(e, EngineEvent::Served { .. })),
            "got {out:?}"
        );

        // A top-level level is accepted only when the streamed assistant
        // event explicitly carries it.
        let mut out = Vec::new();
        ClaudeEngine::new().parse_line(
            &serde_json::json!({
                "type": "assistant",
                "session_id": "s-1",
                "effort": "max",
                "message": { "model": "claude-opus-4" }
            })
            .to_string(),
            &mut out,
        );
        assert!(
            out.iter().any(|e| matches!(e, EngineEvent::Effort(level) if level == "max")),
            "got {out:?}"
        );
        assert!(
            out.iter().any(|e| matches!(
                e,
                EngineEvent::Served { model: Some(_), effort: Some(effort) } if effort == "max"
            )),
            "got {out:?}"
        );
    }

    #[test]
    fn assistant_message_reports_actual_thinking_effort() {
        let line = serde_json::json!({
            "type": "assistant",
            "session_id": "s-1",
            "message": { "model": "claude-opus-4", "thinking_effort": "high" }
        })
        .to_string();
        let mut out = Vec::new();
        ClaudeEngine::new().parse_line(&line, &mut out);
        assert!(
            out.iter()
                .any(|e| matches!(e, EngineEvent::Effort(level) if level == "high")),
            "got {out:?}"
        );

        // Top-level fallback; blank values are ignored.
        let mut out = Vec::new();
        ClaudeEngine::new().parse_line(
            &serde_json::json!({ "type": "assistant", "thinking_effort": " low " }).to_string(),
            &mut out,
        );
        assert!(
            out.iter()
                .any(|e| matches!(e, EngineEvent::Effort(level) if level == "low")),
            "got {out:?}"
        );
        let mut out = Vec::new();
        ClaudeEngine::new().parse_line(
            &serde_json::json!({ "type": "assistant", "thinking_effort": "  " }).to_string(),
            &mut out,
        );
        assert!(
            !out.iter().any(|e| matches!(e, EngineEvent::Effort(_))),
            "got {out:?}"
        );
    }

    #[test]
    fn assistant_snapshot_without_effort_keeps_it_unreported() {
        let mut out = Vec::new();
        ClaudeEngine::new().parse_line(
            &serde_json::json!({
                "type": "assistant",
                "session_id": "s-1",
                "message": { "model": "claude-opus-4" }
            })
            .to_string(),
            &mut out,
        );
        assert!(
            out.iter().any(|event| matches!(
                event,
                EngineEvent::Served { model: Some(model), effort: None }
                    if model == "claude-opus-4"
            )),
            "model remains reported while effort stays unknown: {out:?}"
        );
        assert!(
            !out.iter().any(|event| matches!(event, EngineEvent::Effort(_))),
            "missing stream effort must not be inferred: {out:?}"
        );
    }

    #[test]
    fn ask_user_question_control_request_emits_question() {
        let line = serde_json::json!({
            "type": "control_request",
            "request_id": "req-1",
            "request": {
                "subtype": "can_use_tool",
                "tool_name": "AskUserQuestion",
                "tool_use_id": "call_1",
                "requires_user_interaction": true,
                "input": { "questions": [ { "question": "Q?", "header": "H",
                    "options": [ {"label": "A", "description": "a"}, {"label": "B", "description": "b"} ] } ] }
            }
        })
        .to_string();
        let mut out = Vec::new();
        ClaudeEngine::new().parse_line(&line, &mut out);
        assert_eq!(out.len(), 1);
        match &out[0] {
            EngineEvent::Question {
                request_id,
                tool_use_id,
                input,
            } => {
                assert_eq!(request_id, "req-1");
                assert_eq!(tool_use_id.as_deref(), Some("call_1"));
                assert_eq!(input["questions"][0]["header"], "H");
            }
            other => panic!("expected question event, got {other:?}"),
        }
    }

    #[test]
    fn tool_permission_response_is_scoped_to_one_request() {
        let input = serde_json::json!({ "command": "pwd", "description": "Show working directory" });
        let allow = super::tool_permission_response("approval-1", "Bash", Ok(&input), None);
        assert_eq!(allow["response"]["request_id"], "approval-1");
        assert_eq!(
            allow["response"]["response"],
            serde_json::json!({ "behavior": "allow", "updatedInput": input })
        );
        let deny = super::tool_permission_response("approval-1", "Bash", Err(super::ToolDenial::User), None);
        assert_eq!(deny["response"]["response"]["behavior"], "deny");
        assert!(deny["response"]["response"].get("updatedInput").is_none());
        // "Always allow" rides the same allow reply as updatedPermissions; a
        // denial never carries rules even if some were parked.
        let updates = serde_json::json!([{ "type": "addRules", "rules": [{ "toolName": "Bash", "ruleContent": "pwd:*" }],
            "behavior": "allow", "destination": "localSettings" }]);
        let always = super::tool_permission_response("approval-1", "Bash", Ok(&input), Some(&updates));
        assert_eq!(always["response"]["response"]["behavior"], "allow");
        assert_eq!(always["response"]["response"]["updatedPermissions"], updates);
        let denied = super::tool_permission_response("approval-1", "Bash", Err(super::ToolDenial::User), Some(&updates));
        assert!(denied["response"]["response"].get("updatedPermissions").is_none());
    }

    #[test]
    fn always_allow_bash_uses_prefix_rules_per_sub_command() {
        let offer = |command: &str| {
            super::always_allow("Bash", &serde_json::json!({ "command": command }), None)
                .map(|o| o["rules"].clone())
        };
        // The approval that prompted this feature: read-only memory lookups.
        assert_eq!(
            offer(r#"cd "C:/Users/a/.claude/projects/D--work/memory/" 2>/dev/null || cd /c/Users/a/memory/; cat a.md b.md; ls -t | head -20"#),
            Some(serde_json::json!(["Bash(cd:*)", "Bash(cat:*)", "Bash(ls:*)", "Bash(head:*)"]))
        );
        assert_eq!(offer("git status --short"), Some(serde_json::json!(["Bash(git status:*)"])));
        assert_eq!(offer("FOO=1 pnpm test -- x"), Some(serde_json::json!(["Bash(pnpm test:*)"])));
        // Never generalised: destructive / wrapper heads, substitution, writes.
        for risky in ["rm -rf build", "cat a | xargs rm", "echo $(whoami)", "echo hi > out.txt", "git --version", "sudo ls"] {
            assert_eq!(offer(risky), None, "{risky}");
        }
    }

    #[test]
    fn always_allow_falls_back_to_the_clis_own_suggestions() {
        let suggestions = serde_json::json!([
            { "type": "addRules", "rules": [{ "toolName": "Bash", "ruleContent": "rm -rf build" }], "behavior": "allow", "destination": "localSettings" },
            { "type": "addDirectories", "directories": ["D:\\w"], "destination": "session" },
            { "type": "setMode", "mode": "acceptEdits", "destination": "session" }
        ]);
        let offer = super::always_allow("Bash", &serde_json::json!({ "command": "rm -rf build" }), Some(&suggestions)).unwrap();
        // Only the exact-command rule: mode switches and directory grants are
        // not what an "always allow this" button promises.
        assert_eq!(offer["rules"], serde_json::json!(["Bash(rm -rf build)"]));
        assert_eq!(offer["updates"], serde_json::json!([suggestions[0].clone()]));
        let fetch = serde_json::json!([{ "type": "addRules", "rules": [{ "toolName": "WebFetch", "ruleContent": "domain:example.com" }], "behavior": "allow", "destination": "localSettings" }]);
        assert_eq!(
            super::always_allow("WebFetch", &serde_json::json!({ "url": "https://example.com/x" }), Some(&fetch)).unwrap()["rules"],
            serde_json::json!(["WebFetch(domain:example.com)"])
        );
        assert!(super::always_allow("Write", &serde_json::json!({}), None).is_none());
    }

    #[test]
    fn tool_denial_text_tells_the_model_who_refused() {
        let message = |denial| {
            super::tool_permission_response("r", "Bash", Err(denial), None)["response"]["response"]["message"]
                .as_str()
                .unwrap()
                .to_string()
        };
        let user = message(super::ToolDenial::User);
        let timeout = message(super::ToolDenial::Timeout);
        let unshown = message(super::ToolDenial::Unshown);
        assert_eq!(user, "The user denied permission for this Bash call.");
        assert!(timeout.starts_with("Nobody answered the permission prompt for this Bash call"));
        assert!(unshown.contains("could not be shown to the user"));
        // Only the user's own refusal may claim the user refused.
        for automatic in [&timeout, &unshown] {
            assert!(!automatic.contains("user denied"), "{automatic}");
            assert!(automatic.contains("Work around it"), "{automatic}");
        }
    }

    #[test]
    fn tool_permission_request_preserves_input_for_approval() {
        let line = serde_json::json!({
            "type": "control_request",
            "request_id": "req-2",
            "request": { "subtype": "can_use_tool", "tool_name": "Bash", "input": { "command": "pwd" },
                "permission_suggestions": [{ "type": "addRules", "rules": [{ "toolName": "Bash", "ruleContent": "pwd" }],
                    "behavior": "allow", "destination": "localSettings" }] }
        })
        .to_string();
        let mut out = Vec::new();
        ClaudeEngine::new().parse_line(&line, &mut out);
        match &out[..] {
            [EngineEvent::ControlPermission {
                request_id,
                tool_name,
                input,
                suggestions,
                ..
            }] => {
                assert_eq!(request_id, "req-2");
                assert_eq!(tool_name, "Bash");
                assert_eq!(input, &serde_json::json!({ "command": "pwd" }));
                assert_eq!(suggestions.as_ref().and_then(|s| s.as_array()).map(Vec::len), Some(1));
            }
            other => panic!("expected tool permission request, got {other:?}"),
        }
    }

    #[test]
    fn control_cancel_request_settles_the_question() {
        let line = serde_json::json!({
            "type": "control_cancel_request",
            "request_id": "req-3"
        })
        .to_string();
        let mut out = Vec::new();
        ClaudeEngine::new().parse_line(&line, &mut out);
        match &out[..] {
            [EngineEvent::QuestionSettled { request_id }] => assert_eq!(request_id, "req-3"),
            other => panic!("expected settled event, got {other:?}"),
        }
    }

    #[test]
    fn mcp_elicitation_control_request_declines_in_place() {
        let line = serde_json::json!({
            "type": "control_request",
            "request_id": "req-elicit-1",
            "request": {
                "subtype": "elicitation",
                "mcp_server_name": "elicit-demo",
                "message": "Continue?",
                "requested_schema": { "type": "object", "properties": { "ok": { "type": "boolean" } } }
            }
        })
        .to_string();
        let mut out = Vec::new();
        ClaudeEngine::new().parse_line(&line, &mut out);
        match &out[..] {
            [EngineEvent::ElicitationDecline { request_id }] => {
                assert_eq!(request_id, "req-elicit-1");
            }
            other => panic!("expected elicitation decline event, got {other:?}"),
        }
    }

    #[test]
    fn unknown_control_request_subtypes_error_in_place() {
        let line = serde_json::json!({
            "type": "control_request",
            "request_id": "req-unknown-1",
            "request": { "subtype": "future_ask", "payload": {} }
        })
        .to_string();
        let mut out = Vec::new();
        ClaudeEngine::new().parse_line(&line, &mut out);
        match &out[..] {
            [EngineEvent::ControlRequestError { request_id, subtype }] => {
                assert_eq!(request_id, "req-unknown-1");
                assert_eq!(subtype, "future_ask");
            }
            other => panic!("expected control error event, got {other:?}"),
        }
    }

    #[test]
    fn control_request_without_id_is_ignored() {
        let line = serde_json::json!({
            "type": "control_request",
            "request": { "subtype": "elicitation", "message": "Continue?" }
        })
        .to_string();
        let mut out = Vec::new();
        ClaudeEngine::new().parse_line(&line, &mut out);
        assert!(out.is_empty(), "no request_id, nothing to answer: {out:?}");
    }

    #[test]
    fn stream_message_boundaries_open_and_close_the_generation_window() {
        let engine = ClaudeEngine::new();
        let start = serde_json::json!({
            "type": "stream_event",
            "event": { "type": "message_start", "message": { "id": "msg_1" } }
        })
        .to_string();
        let stop = serde_json::json!({
            "type": "stream_event",
            "event": { "type": "message_stop" }
        })
        .to_string();
        let mut out = Vec::new();
        engine.parse_line(&start, &mut out);
        engine.parse_line(&stop, &mut out);
        assert_eq!(out.len(), 2);
        assert!(matches!(&out[0], EngineEvent::Generation { active: true }));
        assert!(matches!(&out[1], EngineEvent::Generation { active: false }));
    }

    #[test]
    fn tool_use_block_start_emits_tool_message() {
        let line = serde_json::json!({
            "type": "stream_event",
            "event": {
                "type": "content_block_start",
                "index": 1,
                "content_block": { "type": "tool_use", "id": "toolu_1", "name": "Bash", "input": {} }
            }
        })
        .to_string();
        let mut out = Vec::new();
        ClaudeEngine::new().parse_line(&line, &mut out);
        assert_eq!(out.len(), 1);
        match &out[0] {
            EngineEvent::Message {
                role,
                text,
                args,
                tool_call_id,
                ..
            } => {
                assert_eq!(role, "tool");
                assert_eq!(text, "Bash");
                assert!(args.is_none());
                assert_eq!(tool_call_id.as_deref(), Some("toolu_1"));
            }
            _ => panic!("expected tool message"),
        }
    }

    #[test]
    fn tool_use_input_json_delta_patches_args() {
        let engine = ClaudeEngine::new();
        let start = serde_json::json!({
            "type": "stream_event",
            "event": {
                "type": "content_block_start",
                "index": 1,
                "content_block": { "type": "tool_use", "id": "toolu_1", "name": "Read", "input": {} }
            }
        })
        .to_string();
        let delta = serde_json::json!({
            "type": "stream_event",
            "event": {
                "type": "content_block_delta",
                "index": 1,
                "delta": { "type": "input_json_delta", "partial_json": "{\"file_path\":\"src/a.ts\"}" }
            }
        })
        .to_string();
        let stop = serde_json::json!({
            "type": "stream_event",
            "event": { "type": "content_block_stop", "index": 1 }
        })
        .to_string();
        let mut out = Vec::new();
        engine.parse_line(&start, &mut out);
        engine.parse_line(&delta, &mut out);
        // The start row, then only the chunk's size: args wait for the stop.
        assert_eq!(out.len(), 2);
        assert!(
            matches!(out[1], EngineEvent::OutputProgress { chars: 24, non_ascii: 0 }),
            "{out:?}"
        );
        out.clear();
        engine.parse_line(&stop, &mut out);
        assert_eq!(out.len(), 1);
        match &out[0] {
            EngineEvent::Message {
                text,
                path,
                args,
                patch,
                tool_call_id,
                ..
            } => {
                assert_eq!(text, "Read");
                assert_eq!(path.as_deref(), Some("src/a.ts"));
                assert_eq!(args, &Some(serde_json::json!({"file_path": "src/a.ts"})));
                assert!(*patch);
                assert_eq!(tool_call_id.as_deref(), Some("toolu_1"));
            }
            _ => panic!("expected patched tool message"),
        }
    }

    /// A Write streaming a CJK document: every chunk reports its size, with
    /// the non-ASCII share apart (it tokenizes far denser), whether or not the
    /// block start was seen.
    #[test]
    fn tool_argument_chunks_report_their_size() {
        let delta = |partial: &str| {
            serde_json::json!({
                "type": "stream_event",
                "event": {
                    "type": "content_block_delta",
                    "index": 3,
                    "delta": { "type": "input_json_delta", "partial_json": partial }
                }
            })
            .to_string()
        };
        let engine = ClaudeEngine::new();
        let mut out = Vec::new();
        engine.parse_line(&delta("{\"content\":\"写入中文"), &mut out);
        engine.parse_line(&delta(""), &mut out);
        engine.parse_line(&delta("🐎\"}"), &mut out);
        assert_eq!(out.len(), 2, "{out:?}");
        assert!(
            matches!(out[0], EngineEvent::OutputProgress { chars: 16, non_ascii: 4 }),
            "{out:?}"
        );
        assert!(
            matches!(out[1], EngineEvent::OutputProgress { chars: 3, non_ascii: 1 }),
            "{out:?}"
        );
    }

    #[test]
    fn tool_result_is_attributed_via_tool_use_id() {
        let engine = ClaudeEngine::new();
        let start = serde_json::json!({
            "type": "stream_event",
            "event": {
                "type": "content_block_start",
                "index": 0,
                "content_block": { "type": "tool_use", "id": "toolu_1", "name": "Bash", "input": {} }
            }
        })
        .to_string();
        let user = serde_json::json!({
            "type": "user",
            "message": {
                "content": [
                    { "type": "tool_result", "tool_use_id": "toolu_1", "content": "On branch main" }
                ]
            }
        })
        .to_string();
        let mut out = Vec::new();
        engine.parse_line(&start, &mut out);
        out.clear();
        engine.parse_line(&user, &mut out);
        let patch = out
            .iter()
            .find(|e| {
                matches!(
                    e,
                    EngineEvent::Message {
                        patch: true,
                        result: Some(_),
                        ..
                    }
                )
            })
            .expect("expected a tool result patch");
        match patch {
            EngineEvent::Message {
                text,
                result,
                patch,
                tool_call_id,
                ..
            } => {
                assert_eq!(text, "Bash");
                assert_eq!(result, &Some(serde_json::json!("On branch main")));
                assert!(*patch);
                assert_eq!(tool_call_id.as_deref(), Some("toolu_1"));
            }
            _ => unreachable!(),
        }
    }

    /// An Edit result keeps the structured patch the turn-changes card shows
    /// and reverts (wire shape captured from CLI 2.1.329 stream-json), and
    /// drops the whole-file `originalFile`; other tools keep their envelope.
    #[test]
    fn edit_results_keep_the_patch_but_not_the_original_file() {
        let engine = ClaudeEngine::new();
        let mut out = Vec::new();
        engine.parse_line(
            &serde_json::json!({
                "type": "stream_event",
                "event": {
                    "type": "content_block_start",
                    "index": 0,
                    "content_block": { "type": "tool_use", "id": "toolu_e", "name": "Edit", "input": {} }
                }
            })
            .to_string(),
            &mut out,
        );
        out.clear();
        let patch = serde_json::json!([{
            "oldStart": 1, "oldLines": 3, "newStart": 1, "newLines": 3,
            "lines": [" line one", "-I like apple pie", "+I like banana pie", " line three"]
        }]);
        engine.parse_line(
            &serde_json::json!({
                "type": "user",
                "message": { "content": [
                    { "type": "tool_result", "tool_use_id": "toolu_e", "content": "The file a.txt has been updated." }
                ]},
                "tool_use_result": {
                    "filePath": "C:\\tmp\\a.txt",
                    "oldString": "apple",
                    "newString": "banana",
                    "originalFile": "line one\nI like apple pie\nline three\n",
                    "structuredPatch": patch,
                    "userModified": false,
                    "replaceAll": false
                }
            })
            .to_string(),
            &mut out,
        );
        let result = out
            .iter()
            .find_map(|e| match e {
                EngineEvent::Message { patch: true, result: Some(result), .. } => Some(result.clone()),
                _ => None,
            })
            .expect("expected a tool result patch");
        assert_eq!(
            result,
            serde_json::json!({
                "filePath": "C:\\tmp\\a.txt",
                "structuredPatch": patch,
                "userModified": false,
                "replaceAll": false,
                "oldString": "apple",
                "newString": "banana"
            })
        );

        // A created file keeps its content (that is the whole change).
        let created = claude_edit_result(Some(&serde_json::json!({
            "type": "create", "filePath": "/w/n.ts", "content": "a\n", "structuredPatch": [], "originalFile": null
        })))
        .unwrap();
        assert_eq!(
            created,
            serde_json::json!({ "filePath": "/w/n.ts", "type": "create", "structuredPatch": [], "content": "a\n" })
        );
        // Not an edit: the old behaviour (envelope / block content) applies.
        assert!(claude_edit_result(Some(&serde_json::json!({ "task": { "id": "1" } }))).is_none());
        assert!(claude_edit_result(Some(&serde_json::json!({ "filePath": "/w/a", "file": {} }))).is_none());
        assert!(claude_edit_result(Some(&serde_json::json!("Error: not found"))).is_none());
        assert!(claude_edit_result(None).is_none());
    }

    /// Live wire: TaskCreate and TaskGet both answer with a `toolUseResult`
    /// of `{task:{id,subject,...}}`. Only the creation names a new todo id;
    /// reading a task must not patch the list (it used to reset it to pending).
    #[test]
    fn task_create_result_carries_the_id_and_task_get_patches_nothing() {
        let engine = ClaudeEngine::new();
        let start = |id: &str, name: &str| {
            serde_json::json!({
                "type": "stream_event",
                "event": {
                    "type": "content_block_start",
                    "index": 0,
                    "content_block": { "type": "tool_use", "id": id, "name": name, "input": {} }
                }
            })
            .to_string()
        };
        let answer = |id: &str, envelope: Value, text: &str| {
            serde_json::json!({
                "type": "user",
                "message": { "content": [
                    { "type": "tool_result", "tool_use_id": id, "content": text }
                ]},
                "toolUseResult": envelope
            })
            .to_string()
        };
        let result_todos = |out: &[EngineEvent]| {
            out.iter()
                .find_map(|e| match e {
                    EngineEvent::Message { patch: true, result: Some(_), todos, .. } => Some(todos.clone()),
                    _ => None,
                })
                .expect("expected a tool result patch")
        };

        let mut out = Vec::new();
        engine.parse_line(&start("toolu_c", "TaskCreate"), &mut out);
        out.clear();
        engine.parse_line(
            &answer(
                "toolu_c",
                serde_json::json!({"task": {"id": "1", "subject": "A"}}),
                "Task #1 created successfully: A",
            ),
            &mut out,
        );
        let created = result_todos(&out).expect("TaskCreate result is a todo fact");
        assert_eq!(created.items[0].id.as_deref(), Some("1"));
        assert_eq!(created.items[0].content, "A");

        out.clear();
        engine.parse_line(&start("toolu_g", "TaskGet"), &mut out);
        out.clear();
        engine.parse_line(
            &answer(
                "toolu_g",
                serde_json::json!({"task": {"id": "1", "subject": "A", "description": "",
                    "status": "completed", "blocks": [], "blockedBy": []}}),
                "Task #1: A\nStatus: completed\nDescription: ",
            ),
            &mut out,
        );
        assert!(result_todos(&out).is_none(), "TaskGet must not patch the todo list");
    }

    #[test]
    fn api_retry_system_event_reports_progress_without_settling() {
        let line = serde_json::json!({
            "type": "system",
            "subtype": "api_retry",
            "attempt": 3,
            "max_retries": 10,
            "retry_delay_ms": 9560,
            "error_status": 529,
            "error": "overloaded",
            "session_id": "s-1"
        })
        .to_string();
        let mut out = Vec::new();
        ClaudeEngine::new().parse_line(&line, &mut out);
        assert_eq!(out.len(), 2);
        match &out[1] {
            EngineEvent::Retry {
                attempt,
                max,
                message,
            } => {
                assert_eq!((*attempt, *max), (3, 10));
                assert!(message.contains("529"), "{message}");
                assert!(message.contains("9.6s"), "{message}");
            }
            other => panic!("expected retry progress, got {other:?}"),
        }
    }

    #[test]
    fn api_retry_without_status_falls_back_to_error_text() {
        let line = serde_json::json!({
            "type": "system",
            "subtype": "api_retry",
            "attempt": 1,
            "max_retries": 10,
            "retry_delay_ms": 1000,
            "error_status": null,
            "error": "unknown"
        })
        .to_string();
        let mut out = Vec::new();
        ClaudeEngine::new().parse_line(&line, &mut out);
        match &out[0] {
            EngineEvent::Retry { message, .. } => {
                assert!(message.starts_with("API error;"), "{message}")
            }
            other => panic!("expected retry progress, got {other:?}"),
        }
    }

    #[test]
    fn text_block_start_emits_nothing() {
        let line = serde_json::json!({
            "type": "stream_event",
            "event": {
                "type": "content_block_start",
                "index": 0,
                "content_block": { "type": "text", "text": "" }
            }
        })
        .to_string();
        let mut out = Vec::new();
        ClaudeEngine::new().parse_line(&line, &mut out);
        assert!(out.is_empty());
    }

    #[test]
    fn tool_result_permission_denial_surfaces_path() {
        let line = serde_json::json!({
            "type": "user",
            "message": {
                "role": "user",
                "content": [{
                    "type": "tool_result",
                    "tool_use_id": "toolu_1",
                    "is_error": true,
                    "content": [{
                        "type": "text",
                        "text": "Claude requested permissions to read from C:\\dev\\frontend, but you haven't granted it yet."
                    }]
                }]
            }
        })
        .to_string();
        let mut out = Vec::new();
        ClaudeEngine::new().parse_line(&line, &mut out);
        assert_eq!(out.len(), 1);
        match &out[0] {
            EngineEvent::PermissionDenied {
                tool,
                path,
                message,
                ..
            } => {
                assert_eq!(*tool, None);
                assert_eq!(path.as_deref(), Some(r"C:\dev\frontend"));
                assert!(message.contains("requested permissions"));
            }
            _ => panic!("expected permission denial"),
        }
    }

    #[test]
    fn tool_result_denial_resolves_path_from_tool_input() {
        let engine = ClaudeEngine::new();
        let start = serde_json::json!({
            "type": "stream_event",
            "event": {
                "type": "content_block_start",
                "index": 0,
                "content_block": { "type": "tool_use", "id": "toolu_9", "name": "Read", "input": {} }
            }
        })
        .to_string();
        let delta = serde_json::json!({
            "type": "stream_event",
            "event": {
                "type": "content_block_delta",
                "index": 0,
                "delta": { "type": "input_json_delta", "partial_json": "{\"file_path\":\"/etc/hosts\"}" }
            }
        })
        .to_string();
        let stop = serde_json::json!({
            "type": "stream_event",
            "event": { "type": "content_block_stop", "index": 0 }
        })
        .to_string();
        // Pathless denial text: nothing for extract_absolute_path to find.
        let denial = serde_json::json!({
            "type": "user",
            "message": {
                "role": "user",
                "content": [{
                    "type": "tool_result",
                    "tool_use_id": "toolu_9",
                    "is_error": true,
                    "content": "Claude requested permissions to read this file, but you haven't granted it yet."
                }]
            }
        })
        .to_string();
        let mut out = Vec::new();
        for line in [&start, &delta, &stop, &denial] {
            engine.parse_line(line, &mut out);
        }
        let denial = out
            .iter()
            .find(|e| matches!(e, EngineEvent::PermissionDenied { .. }))
            .expect("expected permission denial");
        match denial {
            EngineEvent::PermissionDenied {
                tool,
                path,
                tool_use_id,
                ..
            } => {
                assert_eq!(tool.as_deref(), Some("Read"));
                assert_eq!(path.as_deref(), Some("/etc/hosts"));
                assert_eq!(tool_use_id.as_deref(), Some("toolu_9"));
            }
            _ => unreachable!(),
        }
    }

    /// Only Claude's own refusal template raises a grant card. Ordinary
    /// failures — OS "Permission denied" text included — are not denials:
    /// they land on their tool row as a failed result instead, and denial
    /// text without `is_error` stays out of the timeline altogether.
    #[test]
    fn tool_result_non_error_and_non_denial_stay_silent() {
        for (is_error, text) in [
            (
                false,
                "Claude requested permissions to read from /etc, but you haven't granted it yet.",
            ),
            (true, "file not found: /tmp/missing.txt"),
            (true, "mv: /tmp/a: Permission denied"),
            (true, "permission denied: docker"),
            (
                true,
                "Exit code 1\nThe operation requires approval outside workspace",
            ),
            (
                true,
                "Exit code 1\nClaude requested permissions to run Bash, but you haven't granted it yet.",
            ),
        ] {
            let line = serde_json::json!({
                "type": "user",
                "message": {
                    "role": "user",
                    "content": [{
                        "type": "tool_result",
                        "tool_use_id": "toolu_1",
                        "is_error": is_error,
                        "content": text
                    }]
                }
            })
            .to_string();
            let mut out = Vec::new();
            ClaudeEngine::new().parse_line(&line, &mut out);
            assert!(
                !out.iter().any(|e| matches!(e, EngineEvent::PermissionDenied { .. })),
                "is_error={is_error} text={text}: {out:?}"
            );
            if !is_error {
                assert!(out.is_empty(), "text={text}: {out:?}");
                continue;
            }
            assert!(
                matches!(
                    out.as_slice(),
                    [EngineEvent::Message {
                        patch: true,
                        tool_call_id: Some(id),
                        result: Some(result),
                        ..
                    }] if id == "toolu_1"
                        && *result == serde_json::json!({ "text": text, "isError": true })
                ),
                "text={text}: {out:?}"
            );
        }
    }

    #[test]
    fn successful_tool_output_with_permission_language_reaches_the_tool_row() {
        let text = "permission denied and requires approval are examples in this file";
        let line = serde_json::json!({
            "type": "user",
            "message": { "content": [{
                "type": "tool_result",
                "tool_use_id": "toolu_1",
                "is_error": false,
                "content": text
            }] }
        })
        .to_string();
        let mut out = Vec::new();
        ClaudeEngine::new().parse_line(&line, &mut out);
        assert!(
            matches!(
                out.as_slice(),
                [EngineEvent::Message {
                    patch: true,
                    tool_call_id: Some(id),
                    result: Some(Value::String(result)),
                    ..
                }] if id == "toolu_1" && result == text
            ),
            "{out:?}"
        );
    }

    #[test]
    fn result_permission_denials_emit_structured_events() {
        let line = serde_json::json!({
            "type": "result",
            "subtype": "success",
            "is_error": false,
            "session_id": "s-1",
            "permission_denials": [{
                "tool_name": "Read",
                "tool_use_id": "toolu_1",
                "tool_input": { "file_path": "/Users/x/secrets/key.pem" }
            }]
        })
        .to_string();
        let mut out = Vec::new();
        ClaudeEngine::new().parse_line(&line, &mut out);
        assert_eq!(out.len(), 2);
        match &out[0] {
            // The same call's mid-turn copy carries this id too: the
            // frontend matches the two by it.
            EngineEvent::PermissionDenied {
                tool,
                path,
                tool_use_id,
                ..
            } => {
                assert_eq!(tool.as_deref(), Some("Read"));
                assert_eq!(path.as_deref(), Some("/Users/x/secrets/key.pem"));
                assert_eq!(tool_use_id.as_deref(), Some("toolu_1"));
            }
            _ => panic!("expected permission denial"),
        }
        assert!(matches!(out[1], EngineEvent::Done { .. }));
    }

    /// A declined AskUserQuestion is the user's answer, not a grantable
    /// permission. CodeBuddy 2.179 lists it in `permission_denials` (shape
    /// copied from a real run) and its mid-turn result reads "Permission
    /// denied by SDK"; neither may raise a "permission required" card.
    #[test]
    fn declined_question_never_surfaces_as_permission_denial() {
        let engine = ClaudeEngine::new();
        let start = serde_json::json!({
            "type": "stream_event",
            "event": {
                "type": "content_block_start",
                "index": 0,
                "content_block": {
                    "type": "tool_use", "id": "call_ask_1", "name": "AskUserQuestion", "input": {}
                }
            }
        })
        .to_string();
        let stop = serde_json::json!({
            "type": "stream_event",
            "event": { "type": "content_block_stop", "index": 0 }
        })
        .to_string();
        let declined = serde_json::json!({
            "type": "user",
            "message": {
                "role": "user",
                "content": [{
                    "type": "tool_result",
                    "tool_use_id": "call_ask_1",
                    "is_error": true,
                    "content": [{ "type": "text", "text": "Permission denied by SDK" }]
                }]
            }
        })
        .to_string();
        let result = serde_json::json!({
            "type": "result",
            "subtype": "success",
            "is_error": false,
            "session_id": "s-1",
            "permission_denials": [{
                "tool_name": "AskUserQuestion",
                "tool_use_id": "call_ask_1",
                "tool_input": { "questions": [{ "question": "Which color?", "header": "Color" }] }
            }]
        })
        .to_string();
        let mut out = Vec::new();
        for line in [&start, &stop, &declined, &result] {
            engine.parse_line(line, &mut out);
        }
        assert!(
            !out.iter()
                .any(|e| matches!(e, EngineEvent::PermissionDenied { .. })),
            "declined question surfaced as a permission denial: {out:?}"
        );
        assert!(matches!(out.last(), Some(EngineEvent::Done { .. })));
    }

    #[test]
    fn extract_absolute_path_handles_windows_and_posix() {
        assert_eq!(
            extract_absolute_path("read from C:\\dev\\proj, but"),
            Some(r"C:\dev\proj".to_string())
        );
        assert_eq!(
            extract_absolute_path("write to \"/etc/hosts\"."),
            Some("/etc/hosts".to_string())
        );
        assert_eq!(extract_absolute_path("no path here"), None);
    }

    fn compact_result_line() -> String {
        serde_json::json!({
            "type": "result",
            "subtype": "success",
            "is_error": false,
            "session_id": "s-1",
            "usage": {
                "input_tokens": 30190,
                "output_tokens": 1200,
                "total_tokens": 31390,
                "model_context_window": 200000
            }
        })
        .to_string()
    }

    #[test]
    fn compact_boundary_emits_usage_and_overrides_turn_result_once() {
        let engine = ClaudeEngine::new();
        let boundary = serde_json::json!({
            "type": "system",
            "subtype": "compact_boundary",
            "compactMetadata": { "preTokens": 30190, "postTokens": 8038, "durationMs": 4207 }
        })
        .to_string();
        let mut out = Vec::new();
        engine.parse_line(&boundary, &mut out);
        assert_eq!(out.len(), 1);
        match &out[0] {
            EngineEvent::Usage(usage) => {
                assert_eq!(usage["input_tokens"], 8038);
                assert_eq!(usage["total_tokens"], 8038);
            }
            _ => panic!("expected usage event"),
        }

        // The following result's billing usage is replaced by the
        // post-compaction occupancy, keeping output and the context window.
        let mut out = Vec::new();
        engine.parse_line(&compact_result_line(), &mut out);
        match &out[0] {
            EngineEvent::Done { usage, .. } => {
                let usage = usage.as_ref().expect("usage");
                assert_eq!(usage["input_tokens"], 8038);
                assert_eq!(usage["output_tokens"], 1200);
                assert_eq!(usage["total_tokens"], 8038 + 1200);
                assert_eq!(usage["model_context_window"], 200000);
            }
            _ => panic!("expected done event"),
        }

        // Single-shot: the next turn without a boundary keeps billing usage.
        let mut out = Vec::new();
        engine.parse_line(&compact_result_line(), &mut out);
        match &out[0] {
            EngineEvent::Done { usage, .. } => {
                assert_eq!(usage.as_ref().expect("usage")["input_tokens"], 30190);
            }
            _ => panic!("expected done event"),
        }
    }

    #[test]
    fn result_without_compact_boundary_keeps_billing_usage() {
        let mut out = Vec::new();
        ClaudeEngine::new().parse_line(&compact_result_line(), &mut out);
        match &out[0] {
            EngineEvent::Done { usage, .. } => {
                let usage = usage.as_ref().expect("usage");
                assert_eq!(usage["input_tokens"], 30190);
                assert_eq!(usage["total_tokens"], 31390);
            }
            _ => panic!("expected done event"),
        }
    }

    #[test]
    fn compact_boundary_without_metadata_stays_silent() {
        let line = serde_json::json!({
            "type": "system",
            "subtype": "compact_boundary"
        })
        .to_string();
        let mut out = Vec::new();
        ClaudeEngine::new().parse_line(&line, &mut out);
        assert!(out.is_empty());
    }

    /// The lines Claude Code 2.1.329 and 2.1.358 write around a compaction in
    /// the middle of a turn.
    #[test]
    fn a_compaction_is_reported_from_start_to_end() {
        let engine = ClaudeEngine::new();
        let reported = |status: Value| {
            let mut line = serde_json::json!({
                "type": "system", "subtype": "status", "session_id": "s-1"
            });
            line.as_object_mut()
                .unwrap()
                .extend(status.as_object().unwrap().clone());
            let mut out = Vec::new();
            engine.parse_line(&line.to_string(), &mut out);
            out.into_iter()
                .filter_map(|event| match event {
                    EngineEvent::Compaction { active, .. } => Some(active),
                    _ => None,
                })
                .collect::<Vec<_>>()
        };
        let compacting = |written: u64| {
            reported(serde_json::json!({ "status": "compacting", "compact_output_chars": written }))
        };
        assert!(reported(serde_json::json!({ "status": "requesting" })).is_empty());
        assert_eq!(compacting(0), [true]);
        // A changed permission mode is told the same way and ends nothing.
        let mode = serde_json::json!({ "status": null, "permissionMode": "plan" });
        assert!(reported(mode).is_empty());
        // Said again every 30 seconds, which counts only when the summary grew.
        assert!(compacting(0).is_empty());
        assert_eq!(compacting(2329), [true]);
        assert!(compacting(2329).is_empty());
        // A second attempt at the summary starts over.
        assert!(compacting(0).is_empty());
        assert_eq!(compacting(900), [true]);
        let ended = serde_json::json!({ "status": null, "compact_result": "success" });
        assert_eq!(reported(ended.clone()), [false]);

        // A typed /compact does not say how far it is.
        let typed = serde_json::json!({ "status": "compacting" });
        assert_eq!(reported(typed.clone()), [true]);
        assert!(reported(typed).is_empty());
        assert_eq!(reported(ended), [false]);
    }

    /// The UI's context gauge divided by a hardcoded 200k because nothing
    /// read the window the CLI reports per model. The result line carries it
    /// under `modelUsage`; the model that did the work is the busiest one, so
    /// a cheap subagent's window must not win a mixed turn.
    #[test]
    fn result_reports_the_window_of_the_model_that_did_the_work() {
        let line = serde_json::json!({
            "type": "result",
            "subtype": "success",
            "is_error": false,
            "session_id": "s-1",
            "usage": { "input_tokens": 900000, "output_tokens": 2000, "total_tokens": 902000 },
            "modelUsage": {
                "claude-haiku-4-5": {
                    "inputTokens": 300, "outputTokens": 40, "contextWindow": 200000
                },
                "claude-opus-5[1m]": {
                    "inputTokens": 880000, "outputTokens": 1250, "contextWindow": 1000000
                }
            }
        })
        .to_string();
        let mut out = Vec::new();
        ClaudeEngine::new().parse_line(&line, &mut out);
        match &out[0] {
            EngineEvent::Done { usage, .. } => {
                let usage = usage.as_ref().expect("usage");
                assert_eq!(usage["model_context_window"], 1_000_000);
                // The billing figures stay the CLI's own.
                assert_eq!(usage["input_tokens"], 900000);
            }
            _ => panic!("expected done event"),
        }
    }

    /// Nothing usable reported ⇒ no key at all, so the UI keeps its own
    /// explicit fallback instead of this layer inventing a number.
    #[test]
    fn result_without_a_reported_window_adds_nothing() {
        for models in [
            None,
            Some(serde_json::json!({})),
            Some(serde_json::json!({
                "m": { "inputTokens": 10, "contextWindow": 0 }
            })),
        ] {
            let mut value = serde_json::json!({
                "type": "result",
                "subtype": "success",
                "is_error": false,
                "session_id": "s-1",
                "usage": { "input_tokens": 10, "output_tokens": 1, "total_tokens": 11 }
            });
            if let Some(models) = models {
                value["modelUsage"] = models;
            }
            let mut out = Vec::new();
            ClaudeEngine::new().parse_line(&value.to_string(), &mut out);
            match &out[0] {
                EngineEvent::Done { usage, .. } => {
                    assert!(usage
                        .as_ref()
                        .expect("usage")
                        .get("model_context_window")
                        .is_none());
                }
                _ => panic!("expected done event"),
            }
        }
    }

    /// An explicitly reported window is the more specific statement and must
    /// survive the per-model map.
    #[test]
    fn explicit_context_window_beats_the_model_map() {
        let line = serde_json::json!({
            "type": "result",
            "subtype": "success",
            "is_error": false,
            "session_id": "s-1",
            "usage": {
                "input_tokens": 10, "output_tokens": 1, "total_tokens": 11,
                "model_context_window": 500000
            },
            "modelUsage": { "m": { "inputTokens": 10, "contextWindow": 200000 } }
        })
        .to_string();
        let mut out = Vec::new();
        ClaudeEngine::new().parse_line(&line, &mut out);
        match &out[0] {
            EngineEvent::Done { usage, .. } => {
                assert_eq!(
                    usage.as_ref().expect("usage")["model_context_window"],
                    500000
                );
            }
            _ => panic!("expected done event"),
        }
    }

    /// A compacted turn's usage is rebuilt from the boundary, so the window
    /// has to be re-attached there too — that path dropped it before.
    #[test]
    fn compacted_turn_keeps_the_reported_window() {
        let engine = ClaudeEngine::new();
        let boundary = serde_json::json!({
            "type": "system",
            "subtype": "compact_boundary",
            "compactMetadata": { "preTokens": 900000, "postTokens": 40000, "durationMs": 1000 }
        })
        .to_string();
        let mut out = Vec::new();
        engine.parse_line(&boundary, &mut out);

        let result = serde_json::json!({
            "type": "result",
            "subtype": "success",
            "is_error": false,
            "session_id": "s-1",
            "usage": { "input_tokens": 900000, "output_tokens": 50, "total_tokens": 900050 },
            "modelUsage": { "claude-opus-5[1m]": { "inputTokens": 900000, "contextWindow": 1000000 } }
        })
        .to_string();
        let mut out = Vec::new();
        engine.parse_line(&result, &mut out);
        match &out[0] {
            EngineEvent::Done { usage, .. } => {
                let usage = usage.as_ref().expect("usage");
                assert_eq!(usage["input_tokens"], 40000);
                assert_eq!(usage["model_context_window"], 1_000_000);
            }
            _ => panic!("expected done event"),
        }
    }

    #[test]
    fn build_command_passes_effort_flag() {
        let engine = ClaudeEngine::new();
        let mut request = SendRequest {
            session_id: None,
            prompt: "hi".into(),
            prompt_contributions: vec![],
            native_compact: false,
            goal: None,
            images: vec![],
            workspace: std::path::PathBuf::from("/tmp"),
            model: None,
            effort: Some("xhigh".into()),
            service_tier: None,
            permission: None,
            additional_dirs: vec![],
            provider_id: None,
            computer_use: None,
            memory_bot: None,
            allowed_tools: None,
            no_tools: false,
            append_system_prompt: None,
            browser: None,
        };
        let built = engine.build_command(&request, "claude").unwrap();
        let args: Vec<String> = built
            .command
            .as_std()
            .get_args()
            .map(|a| a.to_string_lossy().to_string())
            .collect();
        assert!(args.windows(2).any(|w| w == ["--effort", "xhigh"]));

        request.effort = Some("ultra".into());
        let built = engine.build_command(&request, "claude").unwrap();
        let args: Vec<String> = built
            .command
            .as_std()
            .get_args()
            .map(|a| a.to_string_lossy().to_string())
            .collect();
        assert!(args.windows(2).any(|w| w == ["--effort", "max"]));
        assert!(!args.iter().any(|a| a == "ultra"));
        assert_eq!(
            built
                .command
                .as_std()
                .get_envs()
                .find(|(k, _)| *k == "CLAUDE_CODE_EFFORT_LEVEL")
                .and_then(|(_, v)| v),
            Some(std::ffi::OsStr::new("max"))
        );
    }

    /// 隐私默认：每次拉起 claude 都带上关掉非必要遥测的环境变量（使用统计/调查、
    /// 错误上报、反馈类命令），与任何开关无关。
    #[test]
    fn build_command_disables_nonessential_telemetry() {
        let engine = ClaudeEngine::new();
        let request = SendRequest {
            session_id: None,
            prompt: "hi".into(),
            prompt_contributions: vec![],
            native_compact: false,
            goal: None,
            images: vec![],
            workspace: std::path::PathBuf::from("/tmp"),
            model: None,
            effort: None,
            service_tier: None,
            permission: None,
            additional_dirs: vec![],
            provider_id: None,
            computer_use: None,
            memory_bot: None,
            allowed_tools: None,
            no_tools: false,
            append_system_prompt: None,
            browser: None,
        };
        let built = engine.build_command(&request, "claude").unwrap();
        for key in [
            "DISABLE_TELEMETRY",
            "DISABLE_ERROR_REPORTING",
            "DISABLE_FEEDBACK_COMMAND",
        ] {
            assert_eq!(
                built
                    .command
                    .as_std()
                    .get_envs()
                    .find(|(k, _)| *k == key)
                    .and_then(|(_, v)| v),
                Some(std::ffi::OsStr::new("1")),
                "{key} 应被设为 1",
            );
        }
    }

    /// 「帮我批准」走 CLI 自己的 auto 模式（分类器放行低风险调用）；原「自动」
    /// 仍是 acceptEdits，且只有它预放行 WebSearch/WebFetch。
    #[test]
    fn smart_permission_launches_the_clis_auto_mode() {
        let engine = ClaudeEngine::new();
        let mut request = SendRequest {
            session_id: None,
            prompt: "hi".into(),
            prompt_contributions: vec![],
            native_compact: false,
            goal: None,
            images: vec![],
            workspace: std::path::PathBuf::from("/tmp"),
            model: None,
            effort: None,
            service_tier: None,
            permission: Some("smart".into()),
            additional_dirs: vec![],
            provider_id: None,
            computer_use: None,
            memory_bot: None,
            allowed_tools: None,
            no_tools: false,
            append_system_prompt: None,
            browser: None,
        };
        let args_of = |req: &SendRequest| -> Vec<String> {
            engine
                .build_command(req, "claude")
                .unwrap()
                .command
                .as_std()
                .get_args()
                .map(|a| a.to_string_lossy().to_string())
                .collect()
        };
        let smart = args_of(&request);
        assert!(smart.windows(2).any(|w| w == ["--permission-mode", "auto"]));
        assert!(!smart.iter().any(|a| a == "--allowedTools"));
        request.permission = Some("auto".into());
        let auto = args_of(&request);
        assert!(auto.windows(2).any(|w| w == ["--permission-mode", "acceptEdits"]));
        assert!(auto.windows(2).any(|w| w == ["--allowedTools", "WebSearch"]));
    }

    /// 系统提示词注入：非空时以 --append-system-prompt 追加（不替换），
    /// 留空/None 则完全不传该参数、行为不变。
    #[test]
    fn build_command_appends_system_prompt_only_when_set() {
        let engine = ClaudeEngine::new();
        let mut request = SendRequest {
            session_id: None,
            prompt: "hi".into(),
            prompt_contributions: vec![],
            native_compact: false,
            goal: None,
            images: vec![],
            workspace: std::path::PathBuf::from("/tmp"),
            model: None,
            effort: None,
            service_tier: None,
            permission: None,
            additional_dirs: vec![],
            provider_id: None,
            computer_use: None,
            memory_bot: None,
            allowed_tools: None,
            no_tools: false,
            append_system_prompt: None,
            browser: None,
        };
        let args_of = |engine: &ClaudeEngine, req: &SendRequest| -> Vec<String> {
            engine
                .build_command(req, "claude")
                .unwrap()
                .command
                .as_std()
                .get_args()
                .map(|a| a.to_string_lossy().to_string())
                .collect()
        };

        // None ⇒ flag absent.
        assert!(!args_of(&engine, &request)
            .iter()
            .any(|a| a == "--append-system-prompt"));

        // Whitespace-only ⇒ still absent (treated as empty).
        request.append_system_prompt = Some("   ".into());
        assert!(!args_of(&engine, &request)
            .iter()
            .any(|a| a == "--append-system-prompt"));

        // Real text ⇒ appended as a single arg after the flag, verbatim.
        request.append_system_prompt = Some("Always answer in haiku.".into());
        let args = args_of(&engine, &request);
        assert!(args
            .windows(2)
            .any(|w| w == ["--append-system-prompt", "Always answer in haiku."]));
    }

    /// 任务工作台只读节点：必须真正落到启动参数（plan 模式 + 白名单 +
    /// 显式拒绝写工具），不允许只靠节点名假装。
    #[test]
    fn read_only_tool_constraints_force_plan_mode_and_whitelist() {
        let engine = ClaudeEngine::new();
        assert!(engine.supports_tool_constraints());
        let request = SendRequest {
            session_id: None,
            prompt: "hi".into(),
            prompt_contributions: Vec::new(),
            native_compact: false,
            goal: None,
            images: vec![],
            workspace: std::path::PathBuf::from("/tmp"),
            model: None,
            effort: None,
            service_tier: None,
            permission: Some("auto".into()),
            additional_dirs: vec![],
            provider_id: None,
            computer_use: None,
            memory_bot: None,
            allowed_tools: Some(vec!["Read".into(), "Grep".into()]),
            no_tools: false,
            append_system_prompt: None,
            browser: None,
        };
        let built = engine.build_command(&request, "claude").unwrap();
        let args: Vec<String> = built
            .command
            .as_std()
            .get_args()
            .map(|a| a.to_string_lossy().to_string())
            .collect();
        assert!(args.windows(2).any(|w| w == ["--permission-mode", "plan"]));
        assert!(args.windows(2).any(|w| w == ["--allowedTools", "Read"]));
        let deny_at = args
            .iter()
            .position(|a| a == "--disallowedTools")
            .expect("deny list");
        for tool in ["Bash", "Edit", "Write", "NotebookEdit", "Task"] {
            assert!(
                args[deny_at + 1..].iter().any(|a| a == tool),
                "{tool} must be explicitly denied"
            );
        }
        // 普通权限参数不应同时出现（避免 mode 冲突）。
        assert!(!args
            .windows(2)
            .any(|w| w == ["--permission-mode", "acceptEdits"]));
    }

    /// 子代理（`parent_tool_use_id` 非空）的行不属于主轮次：不得产出
    /// delta / 工具行 / 工具结果 / 模型报告。否则子代理的工具结果会按「最后
    /// 一个工具行」落到主时间线上，主会话显示成子代理用的模型，后台子代理还会
    /// 把已结束的主轮次重新拉回运行中。
    #[test]
    fn subagent_lines_are_ignored() {
        let agent = "toolu_subagent_parent";
        let lines = [
            serde_json::json!({
                "type": "stream_event",
                "event": {"type": "message_start", "message": {"id": "msg_sub"}},
                "parent_tool_use_id": agent,
            }),
            serde_json::json!({
                "type": "stream_event",
                "event": {
                    "type": "content_block_start", "index": 0,
                    "content_block": {"type": "tool_use", "id": "toolu_sub_bash", "name": "Bash"}
                },
                "parent_tool_use_id": agent,
            }),
            serde_json::json!({
                "type": "stream_event",
                "event": {
                    "type": "content_block_delta", "index": 0,
                    "delta": {"type": "input_json_delta", "partial_json": "{\"command\":\"echo sub\"}"}
                },
                "parent_tool_use_id": agent,
            }),
            serde_json::json!({
                "type": "stream_event",
                "event": {"type": "content_block_stop", "index": 0},
                "parent_tool_use_id": agent,
            }),
            serde_json::json!({
                "type": "stream_event",
                "event": {
                    "type": "content_block_delta", "index": 1,
                    "delta": {"type": "text_delta", "text": "subagent answer"}
                },
                "parent_tool_use_id": agent,
            }),
            // Claude Code 2.1.351 streams a background Agent as full
            // assistant snapshots (subagent model + tool calls) and user lines
            // carrying the tool results.
            serde_json::json!({
                "type": "assistant",
                "session_id": "main-session",
                "message": {"role": "assistant", "model": "claude-haiku-sub", "content": [
                    {"type": "tool_use", "id": "toolu_sub_read", "name": "Read",
                     "input": {"file_path": "/tmp/ws/a.rs"}}
                ]},
                "parent_tool_use_id": agent,
            }),
            serde_json::json!({
                "type": "user",
                "message": {"role": "user", "content": [{
                    "type": "tool_result",
                    "tool_use_id": "toolu_sub_read",
                    "content": "fn main() {}"
                }]},
                "tool_use_result": {"type": "text", "file": {"filePath": "/tmp/ws/a.rs"}},
                "parent_tool_use_id": agent,
            }),
            serde_json::json!({
                "type": "user",
                "message": {"role": "user", "content": [{
                    "type": "tool_result",
                    "tool_use_id": "toolu_sub_bash",
                    "content": "Permission to use Bash has been denied.",
                    "is_error": true
                }]},
                "parent_tool_use_id": agent,
            }),
        ];
        let engine = ClaudeEngine::new();
        for line in lines {
            let mut out = Vec::new();
            engine.parse_line(&line.to_string(), &mut out);
            assert!(
                out.is_empty(),
                "subagent line leaked into main turn: {line} -> {out:?}"
            );
        }

        // 主轮次（parent_tool_use_id 为 null 或空串）照常解析。
        for parent in [Value::Null, serde_json::json!("  ")] {
            let mut out = Vec::new();
            engine.parse_line(
                &serde_json::json!({
                    "type": "stream_event",
                    "event": {
                        "type": "content_block_delta", "index": 0,
                        "delta": {"type": "text_delta", "text": "main"}
                    },
                    "parent_tool_use_id": parent,
                })
                .to_string(),
                &mut out,
            );
            assert!(
                matches!(out.as_slice(), [EngineEvent::Delta(text)] if text == "main"),
                "{out:?}"
            );
        }

        // 不过滤时（CodeBuddy 的入口）子代理行照旧解析。
        let mut out = Vec::new();
        engine.parse_line_with(
            &serde_json::json!({
                "type": "stream_event",
                "event": {
                    "type": "content_block_delta", "index": 0,
                    "delta": {"type": "text_delta", "text": "kept"}
                },
                "parent_tool_use_id": agent,
            })
            .to_string(),
            &mut out,
            false,
        );
        assert!(
            matches!(out.as_slice(), [EngineEvent::Delta(text)] if text == "kept"),
            "{out:?}"
        );

        // 子代理要权限时 CLI 在等回包：控制请求即使带 parent_tool_use_id 也必须
        // 照常产出审批事件，丢了它子代理会永远停在等权限上。
        let mut out = Vec::new();
        engine.parse_line(
            &serde_json::json!({
                "type": "control_request",
                "request_id": "req-sub-1",
                "parent_tool_use_id": agent,
                "request": {"subtype": "can_use_tool", "tool_name": "Bash", "input": {"command": "pwd"}}
            })
            .to_string(),
            &mut out,
        );
        assert!(
            matches!(
                out.as_slice(),
                [EngineEvent::ControlPermission { request_id, .. }] if request_id == "req-sub-1"
            ),
            "{out:?}"
        );
    }

    fn background_list(out: &[EngineEvent]) -> Option<(Vec<BackgroundTask>, bool)> {
        out.iter().rev().find_map(|event| match event {
            EngineEvent::BackgroundTasks { tasks, followup_due } => {
                Some((tasks.clone(), *followup_due))
            }
            _ => None,
        })
    }

    /// Line order captured from Claude Code 2.1.358: the call streams, the
    /// list gains the task, `task_started` ties the two together.
    #[test]
    fn a_background_command_is_listed_with_what_it_runs() {
        let engine = ClaudeEngine::new();
        let feed = |line: Value| {
            let mut out = Vec::new();
            engine.parse_line(&line.to_string(), &mut out);
            out
        };
        for event in [
            serde_json::json!({"type":"content_block_start","index":0,"content_block":{
                "type":"tool_use","id":"toolu_1","name":"Bash"}}),
            serde_json::json!({"type":"content_block_delta","index":0,"delta":{
                "type":"input_json_delta",
                "partial_json":"{\"command\":\"npm run dev\\n\",\"description\":\"dev server\",\"run_in_background\":true}"}}),
            serde_json::json!({"type":"content_block_stop","index":0}),
        ] {
            feed(serde_json::json!({"type":"stream_event","event":event}));
        }
        let changed = serde_json::json!({
            "type":"system","subtype":"background_tasks_changed",
            "tasks":[
                {"task_id":"b1","task_type":"local_bash","description":"dev server","start_time":1_798_511_611_323_i64},
                {"task_id":"b2","task_type":"local_agent","description":"explore"}
            ]});
        let (tasks, _) = background_list(&feed(changed.clone())).unwrap();
        assert_eq!(tasks[0].kind, BackgroundTaskKind::Command);
        assert_eq!(tasks[0].started_at, 1_798_511_611_323);
        assert_eq!(tasks[0].command, None, "not known yet");
        assert_eq!(tasks[1].kind, BackgroundTaskKind::Agent);
        let agent_since = tasks[1].started_at;
        assert!(agent_since > 0, "an older CLI reports no start time");

        let started = serde_json::json!({
            "type":"system","subtype":"task_started","task_id":"b1","tool_use_id":"toolu_1",
            "description":"dev server","is_backgrounded":true,"task_type":"local_bash"});
        let (tasks, _) = background_list(&feed(started)).unwrap();
        assert_eq!(tasks[0].title, "dev server");
        assert_eq!(tasks[0].command.as_deref(), Some("npm run dev"));

        // Later lists keep the command and the agent's first-seen time.
        let (tasks, _) = background_list(&feed(changed)).unwrap();
        assert_eq!(tasks[0].command.as_deref(), Some("npm run dev"));
        assert_eq!(tasks[1].started_at, agent_since);
    }

    /// A foreground call the CLI moves to the background later: its
    /// `task_started` came first, and it must not pass for a background task
    /// before it is one.
    #[test]
    fn a_foreground_command_is_listed_only_once_it_moves_to_the_background() {
        let engine = ClaudeEngine::new();
        let feed = |line: Value| {
            let mut out = Vec::new();
            engine.parse_line(&line.to_string(), &mut out);
            out
        };
        feed(serde_json::json!({"type":"stream_event","event":{
            "type":"content_block_start","index":0,"content_block":{
                "type":"tool_use","id":"toolu_1","name":"Bash","input":{"command":"npm test"}}}}));
        let started = feed(serde_json::json!({
            "type":"system","subtype":"task_started","task_id":"f1","tool_use_id":"toolu_1",
            "is_backgrounded":false,"task_type":"local_bash"}));
        assert!(background_list(&started).is_none(), "{started:?}");
        let (tasks, _) = background_list(&feed(serde_json::json!({
            "type":"system","subtype":"background_tasks_changed",
            "tasks":[{"task_id":"f1","task_type":"local_bash","description":"tests"}]})))
        .unwrap();
        assert_eq!(tasks[0].command.as_deref(), Some("npm test"));
    }

    /// Whether a turn follows decides if a parked run may be closed: a task
    /// that ended by itself brings one, a stopped task and a foreground call
    /// do not, and the turn's own result settles it.
    #[test]
    fn only_a_background_task_that_ended_by_itself_brings_a_followup() {
        let changed = |ids: &[&str]| {
            let tasks: Vec<Value> = ids
                .iter()
                .map(|id| serde_json::json!({"task_id":id,"task_type":"local_bash"}))
                .collect();
            serde_json::json!({"type":"system","subtype":"background_tasks_changed","tasks":tasks})
        };
        let ended = |id: &str, status: &str| {
            serde_json::json!({"type":"system","subtype":"task_notification","task_id":id,"status":status})
        };
        for (id, status, expected) in [
            ("b1", "completed", true),
            ("b1", "failed", true),
            ("b1", "stopped", false),
            ("foreground", "completed", false),
        ] {
            let engine = ClaudeEngine::new();
            let feed = |line: Value| {
                let mut out = Vec::new();
                engine.parse_line(&line.to_string(), &mut out);
                out
            };
            feed(changed(&["b1", "b2"]));
            feed(ended(id, status));
            let (tasks, due) = background_list(&feed(changed(&["b2"]))).unwrap();
            assert_eq!((tasks.len(), due), (1, expected), "{id} {status}");

            feed(serde_json::json!({"type":"result","subtype":"success","num_turns":1,"result":"ok"}));
            feed(ended("b2", "stopped"));
            let (tasks, due) = background_list(&feed(changed(&[]))).unwrap();
            assert_eq!((tasks.len(), due), (0, false), "the follow-up turn is over");
        }
    }

    #[test]
    fn a_control_answer_carries_the_clis_verdict() {
        let engine = ClaudeEngine::new();
        let feed = |line: Value| {
            let mut out = Vec::new();
            engine.parse_line(&line.to_string(), &mut out);
            out
        };
        let out = feed(serde_json::json!({"type":"control_response","response":{
            "subtype":"success","request_id":"r-1","response":{}}}));
        assert!(
            matches!(out.as_slice(), [EngineEvent::ControlResponse { request_id, result: Ok(value) }]
                if request_id == "r-1" && value == &serde_json::json!({})),
            "{out:?}"
        );
        let out = feed(serde_json::json!({"type":"control_response","response":{
            "subtype":"error","request_id":"r-2","error":"no such task"}}));
        assert!(
            matches!(out.as_slice(), [EngineEvent::ControlResponse { request_id, result: Err(error) }]
                if request_id == "r-2" && error == "no such task"),
            "{out:?}"
        );
        assert!(feed(serde_json::json!({"type":"control_response"})).is_empty());
    }
}
