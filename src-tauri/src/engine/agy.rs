use super::{
    command_for_binary, images, parse_tool_args_value, safe_prompt_arg, tool_call_message,
    tool_call_message_with_id, tool_result_patch, tool_result_patch_with_id, BuiltCommand, Engine,
    EngineEvent, SendRequest,
};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Mutex;

/// Antigravity CLI (`agy`) home: `$ANTIGRAVITY_HOME` or `~/.gemini/antigravity-cli`.
pub(crate) fn agy_home() -> PathBuf {
    crate::engine::engine_home(Some("ANTIGRAVITY_HOME"), ".gemini/antigravity-cli")
}

#[derive(Default)]
pub struct AgyEngine {
    /// Tool steps whose timeline row is already open, by call id (see
    /// [`tool_step_id`]). agy 1.5.31 / 1.6.0 report a tool step when it starts
    /// (`state: ACTIVE`) and again when it settles (`DONE` with `output`,
    /// `ERROR` with `error`), and both lines carry the parameters: only the
    /// first line of a step may open a row, the rest settle it.
    open_tool_steps: Mutex<HashSet<String>>,
}

/// Gemini API Key 渠道（比如 ccpl 号池）的令牌变量。渠道带上它，agy 就该用这把 Key，
/// 而不是本机的 Google 登录（provider_files::env_mapping 把渠道的 apiKey 映射到这里）。
pub(crate) const GEMINI_API_KEY_ENV: &str = "GEMINI_API_KEY";

/// 只对这一次运行生效、不写进用户 settings.json 的 agy 设置（`--settings` 接受内联 JSON）：
/// 让 agy 走 Gemini API（`GEMINI_API_KEY` + `GOOGLE_GEMINI_BASE_URL`）。不带它的话，本机没登录
/// Google 的 agy 在打印模式下会自己打开浏览器走登录，一分钟后才报 auth timed out。
const GEMINI_API_SETTINGS: &str = r#"{"modelProvider":"gemini"}"#;

/// What agy 1.5.30 prints on stderr when `--mode auto` is not offered to the
/// signed-in account (measured with a Gemini API key channel: "warning: --mode
/// auto is not available for this account; continuing in the default mode.").
/// The run goes on in the session's fallback mode — accept-edits under
/// 帮我批准 (see `session_settings`) — where headless print denies commands.
pub(crate) const AUTO_MODE_UNAVAILABLE: &str = "--mode auto is not available";
/// A resumed tab's path may itself come from an incorrect history index.
/// Only a new, local conversation has an independent workspace choice.
#[cfg(any(windows, test))]
pub(super) fn creation_workspace(engine: &str, req: &SendRequest, remote: bool) -> Option<String> {
    (engine == "agy" && !remote && req.session_id.is_none())
        .then(|| req.workspace.to_string_lossy().into_owned())
}

/// 提取并规范化上下文窗口字段
fn attach_context_window(mut usage: Value) -> Value {
    if usage.get("model_context_window").is_some() {
        return usage;
    }

    let window = usage
        .get("context_window")
        .or_else(|| usage.get("contextWindow"))
        .or_else(|| usage.get("model_context_window"))
        .and_then(|v| match v {
            Value::Number(n) => n.as_i64(),
            Value::String(s) => s.parse().ok(),
            _ => None,
        })
        .filter(|&w| w > 0);

    if let Some(w) = window {
        if let Some(obj) = usage.as_object_mut() {
            obj.insert("model_context_window".to_string(), Value::Number(w.into()));
        }
    }

    usage
}

impl Engine for AgyEngine {
    fn id(&self) -> &'static str {
        "agy"
    }

    fn supports_images(&self) -> bool {
        true
    }
    fn supports_effort(&self) -> bool {
        true
    }

    fn supported_permissions(&self) -> &'static [&'static str] {
        // "smart"（帮我批准）is agy's own Auto mode: edits and safe commands
        // run, commands that would leave the terminal sandbox go to its review
        // agent first. Headless print mode cannot ask anyone, so whatever the
        // review does not clear is denied. Google offers Auto per account and
        // platform; where it is unavailable agy says so on stderr and runs the
        // session's fallback mode, accept-edits (see `stderr_warnings`).
        &["auto", "smart", "plan", "bypass"]
    }

    fn stderr_warnings(&self, stderr: &str) -> Vec<String> {
        stderr
            .lines()
            .map(str::trim)
            .filter(|line| line.contains(AUTO_MODE_UNAVAILABLE))
            .take(1)
            .map(str::to_string)
            .collect()
    }

    fn build_command(&self, req: &SendRequest, bin: &str) -> Result<BuiltCommand, String> {
        build(req, bin, false)
    }

    fn parse_line(&self, line: &str, out: &mut Vec<EngineEvent>) {
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            return;
        };
        match event_name(&value) {
            "init" => {
                push_conversation_id(nested(&value, "init"), out);
            }
            "step_update" => self.parse_step_update(nested(&value, "step_update"), out),
            "result" => parse_result(nested(&value, "result"), out),
            "error" => {
                let message = string_field(&value, "message")
                    .or_else(|| string_field(&value, "error"))
                    .unwrap_or("agy error")
                    .to_string();
                out.push(EngineEvent::Error(message));
            }
            _ => {}
        }
    }
}

/// 当前渠道是 Gemini API Key 渠道时的命令（发送链路按渠道环境里有没有
/// [`GEMINI_API_KEY_ENV`] 选它）：比官方登录的命令只多一个只本次生效的 `--settings`。
pub(super) fn build_gemini_api_command(
    req: &SendRequest,
    bin: &str,
) -> Result<BuiltCommand, String> {
    build(req, bin, true)
}

/// This run's `--settings` (inline JSON, never saved to the user's
/// settings.json), or None when the run needs none — an official-login run in
/// any mode but 帮我批准 leaves the user's own settings alone.
///
/// - Gemini API key channel: `modelProvider: gemini` (see [`GEMINI_API_SETTINGS`]).
/// - 帮我批准 (`--mode auto`): `agentMode: accept-edits` as the mode agy falls
///   back to where Google does not offer Auto to the account ("continuing in
///   the default mode"). Without it the fallback is the strict default mode,
///   where headless print denies every edit as well as every command — worse
///   than 自动. The explicit `--mode auto` flag still selects Auto wherever it
///   is available.
fn session_settings(gemini_api: bool, permission: &str) -> Option<String> {
    let mut settings = serde_json::Map::new();
    if gemini_api {
        settings.insert("modelProvider".into(), Value::String("gemini".into()));
    }
    if permission == "smart" {
        settings.insert("agentMode".into(), Value::String("accept-edits".into()));
    }
    if settings.is_empty() {
        return None;
    }
    if settings.len() == 1 && gemini_api {
        // Byte-identical to what earlier versions passed for the channel.
        return Some(GEMINI_API_SETTINGS.to_string());
    }
    Some(Value::Object(settings).to_string())
}

fn build(req: &SendRequest, bin: &str, gemini_api: bool) -> Result<BuiltCommand, String> {
    let mut cmd = command_for_binary(bin);
    cmd.arg("--output-format");
    cmd.arg("stream-json");
    // Print mode defaults to 5m; agent turns with tools routinely exceed that.
    cmd.arg("--print-timeout");
    cmd.arg("60m");
    cmd.arg("--disable-slash-commands");
    let permission = AgyEngine::default().resolve_permission(req.permission.as_deref());
    if let Some(settings) = session_settings(gemini_api, permission) {
        cmd.arg("--settings");
        cmd.arg(settings);
    }
    if gemini_api {
        // 两个都在时 agy 提示「Both GOOGLE_API_KEY and GEMINI_API_KEY are set. Using GOOGLE_API_KEY.」：
        // 用户环境里留着自己的 GOOGLE_API_KEY 会盖过渠道的令牌。这次运行只用渠道的 Key（渠道自己
        // 写了 GOOGLE_API_KEY 的话，随后注入的渠道环境照样加回来）。
        cmd.env_remove("GOOGLE_API_KEY");
    }

    match permission {
        "bypass" => {
            cmd.arg("--dangerously-skip-permissions");
        }
        "plan" => {
            cmd.arg("--mode");
            cmd.arg("plan");
        }
        "smart" => {
            cmd.arg("--mode");
            cmd.arg("auto");
        }
        _ => {
            cmd.arg("--mode");
            cmd.arg("accept-edits");
        }
    }

    if let Some(model) = req
        .model
        .as_deref()
        .map(str::trim)
        .filter(|m| !m.is_empty())
    {
        cmd.arg("--model");
        if gemini_api {
            cmd.arg(gemini_api_model_arg(model));
        } else {
            cmd.arg(model);
        }
        if let Some(effort) = effort_flag(req.effort.as_deref(), model) {
            cmd.arg("--effort");
            cmd.arg(effort);
        }
    } else if let Some(effort) = effort_flag(req.effort.as_deref(), "") {
        cmd.arg("--effort");
        cmd.arg(effort);
    }

    // Print mode does not treat process cwd as the workspace; the working
    // directory must be registered explicitly via --add-dir.
    let mut seen_dirs = std::collections::HashSet::new();
    let workspace = req.workspace.to_string_lossy();
    if !workspace.is_empty() && seen_dirs.insert(workspace.to_string()) {
        cmd.arg("--add-dir");
        cmd.arg(req.workspace.as_os_str());
    }
    for dir in &req.additional_dirs {
        let dir = dir.trim();
        if dir.is_empty() || !seen_dirs.insert(dir.to_string()) {
            continue;
        }
        cmd.arg("--add-dir");
        cmd.arg(dir);
    }
    for raw in &req.images {
        if let Some(path) = images::absolutize_image_path(raw, &req.workspace) {
            if let Some(parent) = path.parent() {
                let parent_str = parent.to_string_lossy();
                if !parent_str.is_empty() && seen_dirs.insert(parent_str.to_string()) {
                    cmd.arg("--add-dir");
                    cmd.arg(parent.as_os_str());
                }
            }
        }
    }

    if let Some(session_id) = req
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        cmd.arg("--conversation");
        cmd.arg(session_id);
    }

    let prompt_text = images::agy_prompt_with_images(&req.prompt, &req.images, &req.workspace);
    // `--print` is a string flag: the next token is the prompt. Keep it last
    // so a following option can never be swallowed as the prompt value.
    cmd.arg("--print");
    cmd.arg(safe_prompt_arg(&prompt_text));

    Ok(BuiltCommand {
        command: cmd,
        stdin_payload: None,
        keep_stdin_open: false,
        cleanup_files: Vec::new(),
        mcp_restore: None,
        preassigned_session_id: None,
    })
}

/// `--model` for a Gemini API key channel. agy only resolves its own Gemini
/// catalog there (1.5.31: `agy models` lists gemini-4-* and gemini-3.x only;
/// `--model claude-opus-5-5` fails with "is not recognized as a known model or
/// custom model in settings", and `customModels` cannot travel in
/// `--settings`). Any other model the channel lists — ccpl 反重力分组的 Claude —
/// goes as agy's custom model URL `gemini-api://models/<id>`: with no base URL
/// in it agy uses this session's Gemini endpoint (the channel's
/// GOOGLE_GEMINI_BASE_URL + GEMINI_API_KEY), sends a plain
/// `/v1beta/models/<id>:streamGenerateContent`, and still takes `--effort`.
/// Gemini ids, and anything already carrying a scheme or a path (a model URL
/// the user wrote), go through unchanged.
fn gemini_api_model_arg(model: &str) -> String {
    let gemini = model.to_ascii_lowercase().starts_with("gemini");
    if gemini || model.contains(':') || model.contains('/') {
        model.to_string()
    } else {
        format!("gemini-api://models/{model}")
    }
}

/// `--effort` only when the request names one and the model slug does not
/// already encode it (`gemini-3.8-flash-high`), translated to a level the
/// model accepts (see [`supported_effort`]).
fn effort_flag(requested: Option<&str>, model: &str) -> Option<String> {
    let effort = requested.map(str::trim).filter(|e| !e.is_empty())?;
    if model_encodes_effort(model) {
        return None;
    }
    Some(supported_effort(effort, model))
}

/// The app's six levels, lowest first (the composer's effort slider).
const EFFORT_ORDER: [&str; 6] = ["low", "medium", "high", "xhigh", "max", "ultra"];

/// Levels each agy model accepts, as agy 1.5.30 lists them ("Gemini 4 Neon
/// (High)", "(XHigh)", "(Medium)", "(Low)", … — printed for an invalid
/// selection) and as it enforces them: `gemini-4-carbon --effort max` fails
/// with `has no "max" effort (available: low, medium, high)`, and no model
/// accepts the app's `ultra` (`valid: none, low, medium, high, xhigh, max`).
/// Claude 5.5 on Antigravity is "Claude Opus 5.5 (Low)" … "(Max)" in agy
/// 1.5.31's catalog: no xhigh.
const MODEL_EFFORTS: &[(&str, &[&str])] = &[
    ("gemini-4-neon", &["low", "medium", "high", "xhigh"]),
    ("gemini-4-hydrogen", &["low", "medium", "high", "xhigh"]),
    ("gemini-4-carbon", &["low", "medium", "high"]),
    ("gemini-4-argon", &["low", "medium", "high"]),
    ("gemini-3.8-flash", &["low", "medium", "high"]),
    ("gemini-3.7-flash", &["low", "medium", "high"]),
    ("gemini-3.6-flash", &["low", "medium", "high"]),
    ("gemini-3.1-pro", &["low", "high"]),
    ("claude-opus-5-5", &["low", "medium", "high", "max"]),
    ("claude-sonnet-5-5", &["low", "medium", "high", "max"]),
];

/// The level to send for `requested` on `model`: a listed model gets its
/// highest level not above the request (the lowest it has when the request is
/// below all of them) — "ultra" means "as much as this model does". A model
/// the table does not know keeps the request, except `ultra`, which no agy
/// model accepts and becomes agy's own top level `max`; a mismatch left after
/// that surfaces as agy's own error. A value outside the app's six levels is
/// passed through for agy to judge.
fn supported_effort(requested: &str, model: &str) -> String {
    let Some(rank) = EFFORT_ORDER.iter().position(|level| *level == requested) else {
        return requested.to_string();
    };
    let base = model
        .rsplit('/')
        .next()
        .unwrap_or(model)
        .trim()
        .to_ascii_lowercase();
    let Some((_, levels)) = MODEL_EFFORTS.iter().find(|(id, _)| *id == base) else {
        let effort = if requested == "ultra" { "max" } else { requested };
        return effort.to_string();
    };
    let rank_of = |level: &str| EFFORT_ORDER.iter().position(|l| *l == level);
    levels
        .iter()
        .copied()
        .rev()
        .find(|level| rank_of(*level).is_some_and(|r| r <= rank))
        .or_else(|| levels.first().copied())
        .map(str::to_string)
        .unwrap_or_else(|| requested.to_string())
}

/// A slug that already names its level — every level agy appends
/// (`gemini-3.8-flash-high`, `gemini-4-neon-xhigh`, `claude-opus-5-5-max`).
/// agy refuses a second one: `--model gemini-4-neon-xhigh conflicts with
/// --effort=high` (1.5.31).
fn model_encodes_effort(model: &str) -> bool {
    let lower = model.to_ascii_lowercase();
    ["-low", "-medium", "-high", "-xhigh", "-max"]
        .iter()
        .any(|suffix| lower.ends_with(suffix))
}

fn event_name(value: &Value) -> &str {
    value
        .get("event")
        .or_else(|| value.get("type"))
        .and_then(Value::as_str)
        .unwrap_or("")
}

/// `{"event":"init","init":{…}}` payload, or the object itself when flattened.
fn nested<'a>(value: &'a Value, key: &str) -> &'a Value {
    value.get(key).filter(|v| v.is_object()).unwrap_or(value)
}

fn string_field<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn push_conversation_id(value: &Value, out: &mut Vec<EngineEvent>) {
    if let Some(id) = string_field(value, "conversation_id") {
        out.push(EngineEvent::SessionId(id.to_string()));
    }
}

/// A tool step's call id: the conversation plus the step's place in it. agy
/// numbers steps per conversation and a resumed conversation keeps counting,
/// so the pair is unique within a tab (sub-agents run their own conversation).
fn tool_step_id(step: &Value) -> Option<String> {
    let index = step.get("step_index").and_then(Value::as_u64)?;
    Some(match string_field(step, "conversation_id") {
        Some(conversation) => format!("agy-{conversation}-{index}"),
        None => format!("agy-step-{index}"),
    })
}

/// States after which a tool step does not run any more, short of `DONE`.
/// agy's step statuses are `CORTEX_STEP_STATUS_*`; print mode drops the
/// prefix (`ACTIVE`, `DONE`, `ERROR` measured on 1.5.31 and 1.6.0).
const FAILED_TOOL_STATES: &[&str] = &[
    "ERROR",
    "CANCELED",
    "CANCELLED",
    "INTERRUPTED",
    "HALTED",
    "CLEARED",
];

/// What a tool step line settles its row with, or `None` while it still runs.
/// A failed step carries `error` (`{type, message}`) and no `output`; the
/// message is the only account of what went wrong, so it becomes the result
/// (`{text, isError}`, the failed-call shape Claude / Qoder use). A `DONE`
/// step without output still settles: its row must not spin forever.
fn tool_step_result(state: Option<&str>, tool: &Value) -> Option<Value> {
    let error = tool.get("error").filter(|e| !e.is_null());
    if let Some(error) = error {
        let text = error
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| string_field(error, "message"))
            .or_else(|| string_field(error, "type"));
        return Some(match text {
            Some(text) => json!({ "text": text, "isError": true }),
            None => json!({ "isError": true }),
        });
    }
    let output = tool.get("output").filter(|o| !o.is_null());
    match state {
        // A line without a state is an older single-line step: call + output.
        None => output.cloned(),
        Some(state) if state.eq_ignore_ascii_case("DONE") => Some(
            output
                .cloned()
                .unwrap_or_else(|| Value::String(String::new())),
        ),
        Some(state)
            if FAILED_TOOL_STATES
                .iter()
                .any(|failed| state.eq_ignore_ascii_case(failed)) =>
        {
            Some(json!({ "status": state.to_ascii_lowercase(), "isError": true }))
        }
        // ACTIVE / WAITING / RUNNING …: still running.
        Some(_) => None,
    }
}

impl AgyEngine {
    fn parse_step_update(&self, step: &Value, out: &mut Vec<EngineEvent>) {
        // Deltas are verbatim stream chunks: whitespace at either edge is real
        // content (the space in `## `, list/table newlines, code indentation) and
        // splitting can land anywhere, so trimming here glues markdown together
        // (upstream #1427/#1387). Only drop the delta when it is entirely empty.
        if let Some(delta) = step
            .get("text_delta")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            out.push(EngineEvent::Delta(delta.to_string()));
        }
        let Some(tool) = step.get("tool_info").filter(|v| v.is_object()) else {
            return;
        };
        let name = string_field(tool, "name")
            .or_else(|| string_field(tool, "tool_name"))
            .or_else(|| string_field(tool, "canonical_name"))
            .unwrap_or("tool");
        let args = tool
            .get("parameters")
            .or_else(|| tool.get("args"))
            .or_else(|| tool.get("input"));
        let Some(id) = tool_step_id(step) else {
            // Older builds sent one line per call without a step index.
            if args.is_some() || tool.get("output").is_none() {
                out.push(tool_call_message(name, args));
            }
            if let Some(output) = tool.get("output") {
                if !output.is_null() {
                    out.push(tool_result_patch(name, Some(output)));
                }
            }
            return;
        };
        let first_line = self
            .open_tool_steps
            .lock()
            .map(|mut open| open.insert(id.clone()))
            .unwrap_or(true);
        if first_line {
            // A step first seen settled (no `ACTIVE` line) still gets its row.
            out.push(tool_call_message_with_id(name, args, Some(&id)));
        }
        if let Some(result) = tool_step_result(string_field(step, "state"), tool) {
            out.push(tool_result_patch_with_id(name, Some(&result), Some(&id)));
        }
    }
}

fn parse_result(result: &Value, out: &mut Vec<EngineEvent>) {
    push_conversation_id(result, out);
    let usage = result
        .get("usage")
        .and_then(parse_tool_args_value)
        .map(attach_context_window);
    if let Some(usage) = usage.clone() {
        out.push(EngineEvent::Usage(usage));
    }
    let status = string_field(result, "status").unwrap_or("");
    let ok = status.is_empty()
        || status.eq_ignore_ascii_case("success")
        || status.eq_ignore_ascii_case("ok");
    if !ok {
        let message = string_field(result, "error")
            .or_else(|| string_field(result, "message"))
            .unwrap_or(status)
            .to_string();
        out.push(EngineEvent::Error(message));
        return;
    }
    if let Some(error) = string_field(result, "error") {
        out.push(EngineEvent::Error(error.to_string()));
        return;
    }
    let session_id = string_field(result, "conversation_id").map(str::to_string);
    out.push(EngineEvent::Done { session_id, usage });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn req(permission: Option<&str>) -> SendRequest {
        SendRequest {
            session_id: None,
            workspace: PathBuf::from("/tmp/ws"),
            prompt: "hi".to_string(),
            prompt_contributions: Vec::new(),
            native_compact: false,
            goal: None,
            images: Vec::new(),
            model: None,
            effort: None,
            service_tier: None,
            permission: permission.map(str::to_string),
            additional_dirs: Vec::new(),
            provider_id: None,
            computer_use: None,
            memory_bot: None,
            allowed_tools: None,
            no_tools: false,
            append_system_prompt: None,
            browser: None,
        }
    }

    fn argv(req: &SendRequest) -> Vec<String> {
        let built = AgyEngine::default().build_command(req, "agy").unwrap();
        built
            .command
            .as_std()
            .get_args()
            .map(|a| a.to_string_lossy().to_string())
            .collect()
    }

    fn events(line: &str) -> Vec<EngineEvent> {
        let mut out = Vec::new();
        AgyEngine::default().parse_line(line, &mut out);
        out
    }

    #[test]
    fn declares_image_support() {
        assert!(AgyEngine::default().supports_images());
    }

    #[test]
    fn image_attachments_inject_into_prompt_and_add_dirs() {
        let mut request = req(Some("auto"));
        let external_image = std::env::temp_dir().join("pasted-sandbox").join("paste-1.png");
        let external_dir = external_image.parent().unwrap().to_string_lossy().to_string();
        request.images = vec![
            external_image.to_string_lossy().to_string(),
            "relative/nested/img.jpg".into(),
        ];
        let args = argv(&request);
        assert!(args.windows(2).any(|w| w == ["--add-dir", "/tmp/ws"]));
        assert!(args.windows(2).any(|w| w == ["--add-dir", &external_dir]));
        // Build the expected relative path the same way the engine does.
        // On Windows, PathBuf::from("/tmp/ws").join("relative").join("nested")
        // is not the same string as workspace.join("relative/nested/img.jpg").parent()
        // because push keeps slashes from the joined relative path and inserts `\`.
        let rel_image = crate::engine::images::absolutize_image_path(
            "relative/nested/img.jpg",
            &request.workspace,
        )
        .expect("relative image path should resolve");
        let rel_nested_dir = rel_image
            .parent()
            .expect("resolved relative image has a parent directory");
        assert!(
            args.windows(2).any(|w| w == ["--add-dir", &rel_nested_dir.to_string_lossy()]),
            "expected --add-dir for relative image parent {rel_nested_dir:?}, args={args:?}"
        );

        let prompt = args.last().unwrap();
        assert!(prompt.contains(crate::engine::images::AGY_IMAGE_MARKER.trim()));
        assert!(prompt.contains(&format!("<image path=\"{}\"></image>", external_image.display())));
        assert!(
            prompt.contains(&format!("<image path=\"{}\"></image>", rel_image.display())),
            "prompt should reference the resolved relative image path, prompt={prompt}"
        );
    }

    #[test]
    fn print_flag_is_last_and_owns_the_prompt() {
        let args = argv(&req(Some("auto")));
        assert_eq!(args[args.len() - 2], "--print");
        assert_eq!(args[args.len() - 1], "hi");
        assert!(args
            .windows(2)
            .any(|w| w == ["--output-format", "stream-json"]));
        assert!(args.windows(2).any(|w| w == ["--print-timeout", "60m"]));
        assert!(args.windows(2).any(|w| w == ["--mode", "accept-edits"]));
        assert!(args.windows(2).any(|w| w == ["--add-dir", "/tmp/ws"]));
        assert!(!args.contains(&"--dangerously-skip-permissions".to_string()));
    }

    #[test]
    fn maps_plan_and_bypass() {
        let plan = argv(&req(Some("plan")));
        assert!(plan.windows(2).any(|w| w == ["--mode", "plan"]));
        assert!(!plan.contains(&"--dangerously-skip-permissions".to_string()));

        let bypass = argv(&req(Some("bypass")));
        assert!(bypass.contains(&"--dangerously-skip-permissions".to_string()));
        assert!(!bypass.contains(&"--mode".to_string()));
    }

    /// 帮我批准 = agy's Auto mode, with accept-edits as the session-only
    /// fallback for accounts Google does not offer Auto to.
    #[test]
    fn smart_runs_auto_mode_and_falls_back_to_accept_edits() {
        let args = argv(&req(Some("smart")));
        assert!(args.windows(2).any(|w| w == ["--mode", "auto"]), "{args:?}");
        assert!(!args.contains(&"--dangerously-skip-permissions".to_string()));
        let settings = args
            .iter()
            .position(|a| a == "--settings")
            .expect("smart carries its fallback mode");
        let parsed: Value = serde_json::from_str(&args[settings + 1]).unwrap();
        assert_eq!(parsed, serde_json::json!({ "agentMode": "accept-edits" }));

        // On a Gemini API key channel both settings travel in one flag.
        let built = build_gemini_api_command(&req(Some("smart")), "agy").unwrap();
        let args: Vec<String> = built
            .command
            .as_std()
            .get_args()
            .map(|a| a.to_string_lossy().to_string())
            .collect();
        assert_eq!(args.iter().filter(|a| *a == "--settings").count(), 1);
        let settings = args.iter().position(|a| a == "--settings").unwrap();
        let parsed: Value = serde_json::from_str(&args[settings + 1]).unwrap();
        assert_eq!(
            parsed,
            serde_json::json!({ "agentMode": "accept-edits", "modelProvider": "gemini" })
        );
        assert!(args.windows(2).any(|w| w == ["--mode", "auto"]));
        assert!(AgyEngine::default()
            .supported_permissions()
            .contains(&"smart"));
    }

    #[test]
    fn auto_mode_fallback_notice_is_surfaced_once_and_nothing_else_is() {
        let stderr = "warning: --mode auto is not available for this account; continuing in the default mode.\n\
                      warning: --mode auto is not available for this account; continuing in the default mode.\n\
                      jetski: some other diagnostic";
        assert_eq!(
            AgyEngine::default().stderr_warnings(stderr),
            vec!["warning: --mode auto is not available for this account; continuing in the default mode."]
        );
        assert!(AgyEngine::default()
            .stderr_warnings("jetski: no output produced")
            .is_empty());
        assert!(AgyEngine::default().stderr_warnings("").is_empty());
    }

    #[test]
    fn official_login_command_keeps_the_users_own_settings() {
        // 官方登录（没选渠道）不改 agy 的设置：模型提供方仍由用户自己的 settings.json 决定。
        let built = AgyEngine::default()
            .build_command(&req(Some("auto")), "agy")
            .unwrap();
        assert!(!built
            .command
            .as_std()
            .get_args()
            .any(|a| a == "--settings"));
        assert_eq!(built.command.as_std().get_envs().count(), 0);
    }

    #[test]
    fn gemini_api_command_switches_provider_for_this_run_only() {
        // ccpl 这类 Gemini API Key 渠道：只本次生效的 modelProvider=gemini，agy 才会用渠道的令牌，
        // 不再自己打开浏览器走 Google 登录；`--print` 仍然最后、仍然带着提示词。
        let mut request = req(Some("auto"));
        request.model = Some("gemini-4-neon".into());
        let built = build_gemini_api_command(&request, "agy").unwrap();
        let args: Vec<String> = built
            .command
            .as_std()
            .get_args()
            .map(|a| a.to_string_lossy().to_string())
            .collect();
        let settings = args
            .iter()
            .position(|a| a == "--settings")
            .expect("gemini api run carries --settings");
        assert_eq!(args[settings + 1], r#"{"modelProvider":"gemini"}"#);
        assert!(args.windows(2).any(|w| w == ["--model", "gemini-4-neon"]));
        assert_eq!(args[args.len() - 2], "--print");
        assert_eq!(args[args.len() - 1], "hi");
        assert!(settings < args.len() - 2);
        // 用户自己的 GOOGLE_API_KEY 不带进这次运行，免得盖过渠道的令牌。
        let envs: Vec<(&std::ffi::OsStr, Option<&std::ffi::OsStr>)> =
            built.command.as_std().get_envs().collect();
        let expected: Vec<(&std::ffi::OsStr, Option<&std::ffi::OsStr>)> =
            vec![(std::ffi::OsStr::new("GOOGLE_API_KEY"), None)];
        assert_eq!(envs, expected);
    }

    /// ccpl 反重力分组的 Claude：agy 的 Gemini API 目录里没有它（1.5.31 直接报
    /// "is not recognized as a known model"），改成自定义模型地址后请求照样发到渠道，
    /// 型号名干净（`/v1beta/models/claude-opus-5-5:…`），推理档也照常带。
    #[test]
    fn gemini_api_channel_sends_other_models_as_custom_model_urls() {
        let model_and_effort = |gemini_api: bool, model: &str, effort: Option<&str>| {
            let mut request = req(Some("auto"));
            request.model = Some(model.into());
            request.effort = effort.map(str::to_string);
            let built = if gemini_api {
                build_gemini_api_command(&request, "agy").unwrap()
            } else {
                AgyEngine::default().build_command(&request, "agy").unwrap()
            };
            let args: Vec<String> = built
                .command
                .as_std()
                .get_args()
                .map(|a| a.to_string_lossy().to_string())
                .collect();
            let at = |flag: &str| {
                args.iter()
                    .position(|a| a == flag)
                    .map(|i| args[i + 1].clone())
            };
            (at("--model"), at("--effort"))
        };
        let some = |s: &str| Some(s.to_string());
        assert_eq!(
            model_and_effort(true, "claude-opus-5-5", Some("ultra")),
            (some("gemini-api://models/claude-opus-5-5"), some("max"))
        );
        assert_eq!(
            model_and_effort(true, " claude-sonnet-5-5 ", Some("xhigh")),
            (some("gemini-api://models/claude-sonnet-5-5"), some("high"))
        );
        // Gemini stays agy's own model, with its own levels.
        assert_eq!(
            model_and_effort(true, "gemini-4-carbon", Some("ultra")),
            (some("gemini-4-carbon"), some("high"))
        );
        assert_eq!(
            model_and_effort(true, "Gemini-4-Neon", None),
            (some("Gemini-4-Neon"), None)
        );
        // A model URL the user wrote is not wrapped again.
        assert_eq!(
            model_and_effort(true, "gemini-api://models/claude-opus-5-5", None),
            (some("gemini-api://models/claude-opus-5-5"), None)
        );
        // Official sign-in: Claude is in the account's own catalog.
        assert_eq!(
            model_and_effort(false, "claude-opus-5-5", Some("medium")),
            (some("claude-opus-5-5"), some("medium"))
        );
    }

    #[test]
    fn agy_only_binds_new_local_conversations() {
        let mut request = req(None);
        assert_eq!(
            creation_workspace("agy", &request, false).as_deref(),
            Some("/tmp/ws")
        );
        assert_eq!(creation_workspace("agy", &request, true), None);
        assert_eq!(creation_workspace("claude", &request, false), None);
        request.session_id = Some("existing".into());
        assert_eq!(creation_workspace("agy", &request, false), None);
    }

    #[test]
    fn resume_and_model_and_extra_dirs() {
        let mut request = req(Some("auto"));
        request.session_id = Some("45d30962-3fae-4b48-8de5-0ed0edf5b9cb".into());
        request.model = Some("gemini-3.8-flash-high".into());
        request.effort = Some("high".into());
        request.additional_dirs = vec!["/tmp/ws".into(), "/extra".into()];
        let args = argv(&request);
        assert!(args
            .windows(2)
            .any(|w| { w == ["--conversation", "45d30962-3fae-4b48-8de5-0ed0edf5b9cb"] }));
        assert!(args
            .windows(2)
            .any(|w| w == ["--model", "gemini-3.8-flash-high"]));
        // Slug already encodes effort — do not send a redundant flag.
        assert!(!args.contains(&"--effort".to_string()));
        assert_eq!(args.iter().filter(|a| *a == "--add-dir").count(), 2);
        assert!(args.windows(2).any(|w| w == ["--add-dir", "/extra"]));
    }

    #[test]
    fn effort_passed_when_slug_has_none() {
        let mut request = req(Some("auto"));
        request.model = Some("claude-sonnet-4-6".into());
        request.effort = Some("xhigh".into());
        let args = argv(&request);
        assert!(args.windows(2).any(|w| w == ["--effort", "xhigh"]));
    }

    /// The user's case: the slider's `ultra` reached agy as-is and every model
    /// refused it ("invalid --effort \"ultra\""). Each model now gets the
    /// highest level it has, per agy 1.5.30's own list.
    #[test]
    fn effort_is_translated_to_a_level_the_model_has() {
        let effort_for = |model: &str, effort: &str| {
            let mut request = req(Some("auto"));
            request.model = Some(model.into());
            request.effort = Some(effort.into());
            let args = argv(&request);
            args.iter()
                .position(|a| a == "--effort")
                .map(|i| args[i + 1].clone())
        };
        let some = |level: &str| Some(level.to_string());
        // Neon / Hydrogen top out at xhigh.
        assert_eq!(effort_for("gemini-4-neon", "ultra"), some("xhigh"));
        assert_eq!(effort_for("gemini-4-neon", "max"), some("xhigh"));
        assert_eq!(effort_for("gemini-4-neon", "xhigh"), some("xhigh"));
        assert_eq!(effort_for("gemini-4-hydrogen", "ultra"), some("xhigh"));
        assert_eq!(effort_for("gemini-4-neon", "medium"), some("medium"));
        // Carbon / Argon top out at high.
        assert_eq!(effort_for("gemini-4-carbon", "ultra"), some("high"));
        assert_eq!(effort_for("gemini-4-carbon", "xhigh"), some("high"));
        assert_eq!(effort_for("gemini-4-argon", "low"), some("low"));
        // 3.1 Pro has no medium: the nearest level below the request.
        assert_eq!(effort_for("gemini-3.1-pro", "medium"), some("low"));
        assert_eq!(effort_for("gemini-3.1-pro", "ultra"), some("high"));
        // The Flash family tops out at high (bare id; a suffixed slug sends none).
        assert_eq!(effort_for("gemini-3.8-flash", "ultra"), some("high"));
        // Ids are matched case-insensitively.
        assert_eq!(effort_for("Gemini-4-Neon", "ultra"), some("xhigh"));
        // A model the table does not know keeps its level, but never `ultra`.
        assert_eq!(effort_for("gemini-9-future", "ultra"), some("max"));
        assert_eq!(effort_for("gemini-9-future", "xhigh"), some("xhigh"));
        // Not one of the app's levels: agy judges it.
        assert_eq!(effort_for("gemini-4-neon", "turbo"), some("turbo"));
        // An effort-suffixed slug still carries no flag.
        assert_eq!(effort_for("gemini-3.8-flash-high", "ultra"), None);
        // Claude 5.5 has low / medium / high / max, no xhigh.
        assert_eq!(effort_for("claude-opus-5-5", "ultra"), some("max"));
        assert_eq!(effort_for("claude-opus-5-5", "xhigh"), some("high"));
        assert_eq!(effort_for("claude-sonnet-5-5", "medium"), some("medium"));
        // Every level agy appends counts as encoded: a second one is refused
        // ("--model gemini-4-neon-xhigh conflicts with --effort=high").
        assert_eq!(effort_for("gemini-4-neon-xhigh", "high"), None);
        assert_eq!(effort_for("claude-opus-5-5-max", "ultra"), None);
    }

    #[test]
    fn parses_init_delta_tool_and_result() {
        let init = events(r#"{"event":"init","init":{"conversation_id":"abc-1"}}"#);
        match &init[..] {
            [EngineEvent::SessionId(id)] => assert_eq!(id, "abc-1"),
            other => panic!("unexpected init: {other:?}"),
        }

        let delta = events(
            r#"{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"Hello"}}"#,
        );
        match &delta[..] {
            [EngineEvent::Delta(text)] => assert_eq!(text, "Hello"),
            other => panic!("unexpected delta: {other:?}"),
        }

        let tool = events(
            r#"{"event":"step_update","step_update":{"step_type":"tool","tool_info":{"name":"read_file","parameters":{"path":"a.ts"},"output":"ok"}}}"#,
        );
        assert!(matches!(
            &tool[0],
            EngineEvent::Message { role, text, path, patch, .. }
                if role == "tool" && text == "read_file" && path.as_deref() == Some("a.ts") && !patch
        ));
        assert!(matches!(
            &tool[1],
            EngineEvent::Message {
                result: Some(_),
                patch: true,
                ..
            }
        ));

        let done = events(
            r#"{"event":"result","result":{"status":"SUCCESS","conversation_id":"abc-1","usage":{"input_tokens":3,"output_tokens":4}}}"#,
        );
        assert!(done
            .iter()
            .any(|e| matches!(e, EngineEvent::SessionId(id) if id == "abc-1")));
        assert!(done.iter().any(|e| matches!(e, EngineEvent::Usage(_))));
        assert!(done.iter().any(|e| matches!(
            e,
            EngineEvent::Done { session_id: Some(id), usage: Some(_) } if id == "abc-1"
        )));
    }

    /// `(patch, tool_call_id, result)` of every tool row event a run's lines
    /// produce, parsed by one engine as a run does.
    fn tool_rows(lines: &[&str]) -> Vec<(bool, Option<String>, Option<Value>)> {
        let engine = AgyEngine::default();
        let mut out = Vec::new();
        for line in lines {
            engine.parse_line(line, &mut out);
        }
        out.into_iter()
            .filter_map(|event| match event {
                EngineEvent::Message {
                    role,
                    patch,
                    tool_call_id,
                    result,
                    ..
                } if role == "tool" => Some((patch, tool_call_id, result)),
                _ => None,
            })
            .collect()
    }

    // Lines measured on agy 1.5.31 / 1.6.0 print mode (`--output-format
    // stream-json`, a `run_command` step against a local Gemini API stub).
    const RUN_ACTIVE: &str = r#"{"event":"step_update","step_update":{"conversation_id":"c1","step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"ping -n 3 127.0.0.1"}}}}"#;
    const RUN_DONE: &str = r#"{"event":"step_update","step_update":{"conversation_id":"c1","step_index":2,"state":"DONE","step_type":"tool","tool_name":"run_command","duration_seconds":2.33,"tool_info":{"name":"run_command","parameters":{"CommandLine":"ping -n 3 127.0.0.1"},"output":"Command exited with code 0."}}}"#;
    const RUN_ERROR: &str = r#"{"event":"step_update","step_update":{"conversation_id":"c1","step_index":2,"state":"ERROR","step_type":"tool","tool_name":"run_command","duration_seconds":0.009,"tool_info":{"name":"run_command","parameters":{"CommandLine":"ping -n 9 127.0.0.1"},"error":{"type":"TOOL_ERROR","message":"invalid arguments:\n- missing properties 'toolSummary', 'WaitMsBeforeAsync'"}}}}"#;

    #[test]
    fn tool_step_settles_the_row_its_start_opened() {
        // The start and the end of a step both carry the parameters. Each used
        // to open a row: the call showed twice and the first copy never got a
        // result, so it spun until the tab was reloaded.
        let id = Some("agy-c1-2".to_string());
        let rows = tool_rows(&[RUN_ACTIVE, RUN_DONE]);
        assert_eq!(
            rows,
            vec![
                (false, id.clone(), None),
                (true, id, Some(json!("Command exited with code 0."))),
            ]
        );
    }

    #[test]
    fn failed_tool_step_settles_with_its_error_message() {
        // ERROR carries `error` and no `output`: the row used to stay running
        // and the message was lost.
        let id = Some("agy-c1-2".to_string());
        let rows = tool_rows(&[RUN_ACTIVE, RUN_ERROR]);
        assert_eq!(
            rows,
            vec![
                (false, id.clone(), None),
                (
                    true,
                    id,
                    Some(json!({
                        "text": "invalid arguments:\n- missing properties 'toolSummary', 'WaitMsBeforeAsync'",
                        "isError": true,
                    })),
                ),
            ]
        );
    }

    #[test]
    fn tool_step_rows_are_opened_once_and_always_settle() {
        let id = Some("agy-c1-2".to_string());
        // A step first seen settled still gets a row of its own to settle.
        assert_eq!(
            tool_rows(&[RUN_DONE]),
            vec![
                (false, id.clone(), None),
                (true, id.clone(), Some(json!("Command exited with code 0."))),
            ]
        );
        // A repeated start opens nothing.
        assert_eq!(
            tool_rows(&[RUN_ACTIVE, RUN_ACTIVE]),
            vec![(false, id.clone(), None)]
        );
        // A step that ends without output, or is cancelled, settles anyway.
        let done_empty = RUN_DONE.replace(r#","output":"Command exited with code 0.""#, "");
        assert_eq!(
            tool_rows(&[RUN_ACTIVE, &done_empty]),
            vec![
                (false, id.clone(), None),
                (true, id.clone(), Some(json!("")))
            ]
        );
        let canceled = RUN_ACTIVE.replace(r#""state":"ACTIVE""#, r#""state":"CANCELED""#);
        assert_eq!(
            tool_rows(&[RUN_ACTIVE, &canceled]),
            vec![
                (false, id.clone(), None),
                (
                    true,
                    id.clone(),
                    Some(json!({ "status": "canceled", "isError": true }))
                ),
            ]
        );
        // Still waiting (e.g. on a permission) is not an end.
        let waiting = RUN_ACTIVE.replace(r#""state":"ACTIVE""#, r#""state":"WAITING""#);
        assert_eq!(tool_rows(&[&waiting]), vec![(false, id, None)]);
        // Steps of another conversation (a sub-agent) are other calls.
        let other = RUN_ACTIVE.replace(r#""conversation_id":"c1""#, r#""conversation_id":"c2""#);
        assert_eq!(
            tool_rows(&[RUN_ACTIVE, &other]),
            vec![
                (false, Some("agy-c1-2".to_string()), None),
                (false, Some("agy-c2-2".to_string()), None),
            ]
        );
    }

    #[test]
    fn delta_whitespace_is_stream_content_not_padding() {
        // A chunk boundary can land on any character; the edge whitespace is
        // markdown syntax (`## `, `\n` between table rows, code indentation),
        // not padding. Trimming it used to glue headings/lists/tables together
        // and break copied code (upstream #1427/#1387).
        let delta = events(
            "{\"event\":\"step_update\",\"step_update\":{\"step_type\":\"agent_response\",\"text_delta\":\"## \"}}",
        );
        match &delta[..] {
            [EngineEvent::Delta(text)] => assert_eq!(text, "## "),
            other => panic!("unexpected delta: {other:?}"),
        }
        let newline = events(
            r#"{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"\n"}}"#,
        );
        match &newline[..] {
            [EngineEvent::Delta(text)] => assert_eq!(text, "\n"),
            other => panic!("unexpected delta: {other:?}"),
        }
        let indent = events(
            r#"{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"    code"}}"#,
        );
        match &indent[..] {
            [EngineEvent::Delta(text)] => assert_eq!(text, "    code"),
            other => panic!("unexpected delta: {other:?}"),
        }
        let empty = events(
            r#"{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":""}}"#,
        );
        assert!(empty.is_empty(), "empty delta must stay dropped: {empty:?}");
    }

    #[test]
    fn result_error_status_is_terminal_error() {
        let ev = events(
            r#"{"event":"result","result":{"status":"ERROR","error":"RESOURCE_EXHAUSTED"}}"#,
        );
        match &ev[..] {
            [EngineEvent::Error(msg)] => assert_eq!(msg, "RESOURCE_EXHAUSTED"),
            other => panic!("unexpected: {other:?}"),
        }
    }

    #[test]
    fn older_ok_status_still_finishes() {
        let ev = events(r#"{"event":"result","result":{"status":"OK","conversation_id":"x"}}"#);
        assert!(ev.iter().any(|e| matches!(
            e,
            EngineEvent::Done { session_id: Some(id), .. } if id == "x"
        )));
    }
}
