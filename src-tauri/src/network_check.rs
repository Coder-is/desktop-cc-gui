//! 网络检查: when a turn stops getting data (the chat's stall warning,
//! 设置 → 通用 → 行为 → 无响应自动停止), can this machine still reach the
//! address the session's CLI is requesting, by the same route the CLI takes?
//! The answer tells "the request address is unreachable from here" apart from
//! "it is reachable, the upstream is stuck". A working proxy is not the
//! answer: the proxy can be up while the address behind it is not.
//!
//! What it touches, deliberately little:
//! - The request address (its origin only), found the way the CLI finds it:
//!   the session's channel in this app's config (resolved like a send,
//!   `config::resolve_provider`); else the base-URL variable the CLI inherits
//!   from this process; else the base-URL key of the CLI's own user-level
//!   configuration (Claude `settings.json` / `settings.local.json` `env`,
//!   Codex `config.toml` providers — files the app already reads for its
//!   model catalog and launches); else the CLI's built-in default address.
//!   Only those keys are read, never a credential. Workspace-level CLI
//!   settings are not followed (workspace content is untrusted).
//! - The route: the proxy from this process's environment (`HTTPS_PROXY` /
//!   `ALL_PROXY` …, which 网络代理 sets and every CLI child inherits),
//!   honoring `NO_PROXY`. Not the OS proxy settings: the CLIs follow the
//!   environment.
//! - The probe: one unauthenticated `HEAD /` to the target's origin — never
//!   the API path, never a credential; any HTTP status proves the address is
//!   reachable. Through a proxy the request goes through a CONNECT tunnel
//!   (SOCKS5 CONNECT for a SOCKS proxy), so the proxy failing to reach the
//!   address reads as exactly that, not as an answer from the address. The
//!   proxy's own port is tried first only to say why, when it is down.
//!
//! Everything runs in-process: no ping / tracert, no child process.

use std::time::{Duration, Instant};

use base64::Engine as _;
use serde::Serialize;
use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

/// Time limits of one check.
#[derive(Debug, Clone, Copy)]
struct Limits {
    /// TCP connect to the proxy.
    proxy_connect: Duration,
    /// Host name resolution (direct connections and `socks5://`).
    dns: Duration,
    /// TCP or tunnel connect to the target.
    connect: Duration,
    /// The whole request (or SOCKS handshake).
    request: Duration,
}

const LIMITS: Limits = Limits {
    proxy_connect: Duration::from_secs(3),
    dns: Duration::from_secs(5),
    connect: Duration::from_secs(6),
    request: Duration::from_secs(10),
};

/// What the check found.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    /// The request address answered (any HTTP status), or the SOCKS proxy
    /// connected to it.
    Ok,
    /// The session's request address could not be determined (a cloud
    /// provider route, an engine whose address the app cannot see). Nothing
    /// was probed but the proxy, when there is one.
    UnknownTarget,
    /// The proxy's port did not accept a TCP connection, so nothing behind it
    /// is reachable either.
    ProxyUnreachable,
    /// The target's host name did not resolve.
    Dns,
    /// The connection to the target failed — directly, or the proxy could not
    /// reach it.
    Connect,
    /// The TLS handshake with the target failed.
    Tls,
    /// The target did not answer in time.
    Timeout,
    /// Anything else: a malformed proxy setting, a client error.
    Error,
}

/// Where the request address came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TargetSource {
    /// The session's channel in this app (渠道).
    Channel,
    /// A base-URL environment variable the CLI inherits from this app.
    Env,
    /// The CLI's own user-level configuration file (官方配置).
    CliConfig,
    /// The CLI's built-in default address.
    Default,
}

/// One 网络检查, as the chat shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkCheck {
    pub outcome: Outcome,
    /// `host[:port]` of the request address checked (the port only when it is
    /// not the scheme's default); None when it could not be determined.
    pub target: Option<String>,
    /// Where `target` came from; None with it.
    pub target_source: Option<TargetSource>,
    /// Proxy on the route, `scheme://host:port` without credentials; None when
    /// the CLIs connect directly.
    pub proxy: Option<String>,
    /// Whether the proxy's port accepted a TCP connection; None without a proxy.
    pub proxy_reachable: Option<bool>,
    /// HTTP status the target answered with (None through a SOCKS proxy).
    pub status: Option<u16>,
    /// Milliseconds until the target answered.
    pub elapsed_ms: Option<u64>,
    /// Why it failed, shortened; never carries credentials.
    pub detail: Option<String>,
}

/// 网络检查 for a session on `engine` whose turn went quiet. `provider_id` is
/// the channel the session's send passed (None = the engine's current one),
/// resolved exactly like a send resolves it.
#[tauri::command]
pub async fn network_check(
    engine: String,
    provider_id: Option<String>,
) -> Result<NetworkCheck, String> {
    let target = request_target(&engine, provider_id.as_deref());
    Ok(run_check(target, &ProxyEnv::from_process(), LIMITS).await)
}

/// The address a run checks, and where it came from.
#[derive(Debug, Clone, PartialEq, Eq)]
struct RequestTarget {
    url: reqwest::Url,
    source: TargetSource,
}

fn target_of(base_url: &str, source: TargetSource) -> Option<RequestTarget> {
    origin_of(base_url).map(|url| RequestTarget { url, source })
}

/// The address a send on `engine` with `provider_id` requests; None when it
/// cannot be determined.
fn request_target(engine: &str, provider_id: Option<&str>) -> Option<RequestTarget> {
    // A channel that does not resolve fails the send the same way: nothing to check.
    let channel = crate::config::resolve_provider(engine, provider_id).ok()?;
    match engine {
        "claude" => {
            let route = match &channel {
                // A channel's settings overlay blanks every native routing key,
                // then sets the channel's own env (engine/claude_channel.rs).
                Some(provider) => {
                    let env = crate::provider_files::channel_env("claude", provider).ok()?;
                    let mut route = ClaudeRoute::default();
                    for (key, value) in &env {
                        route.set(key, value, TargetSource::Channel);
                    }
                    route
                }
                None => {
                    let dir = crate::engine::engine_home(Some("CLAUDE_CONFIG_DIR"), ".claude");
                    let files: Vec<String> = ["settings.json", "settings.local.json"]
                        .iter()
                        .filter_map(|name| std::fs::read_to_string(dir.join(name)).ok())
                        .collect();
                    claude_native_route(|key| std::env::var(key).ok(), &files)
                }
            };
            route.target()
        }
        "codex" => {
            let native = std::fs::read_to_string(crate::engine::codex_home().join("config.toml"))
                .ok()
                .and_then(|text| toml::from_str::<toml::Table>(&text).ok())
                .unwrap_or_default();
            codex_target(channel.as_ref(), &native, |key| std::env::var(key).ok())
        }
        "kimi" | "grok" | "codebuddy" => {
            let channel_url = channel.as_ref().and_then(|provider| {
                crate::provider_files::safe_provider_probe_config(engine, provider).base_url
            });
            match channel_url {
                Some(url) => target_of(&url, TargetSource::Channel),
                None => base_url_env(engine)
                    .and_then(|key| non_empty(std::env::var(key).ok()))
                    .and_then(|url| target_of(&url, TargetSource::Env)),
            }
        }
        _ => None,
    }
}

/// The base-URL variable an engine's CLI reads.
fn base_url_env(engine: &str) -> Option<&'static str> {
    match engine {
        "claude" => Some("ANTHROPIC_BASE_URL"),
        "codex" => Some("OPENAI_BASE_URL"),
        "kimi" => Some("KIMI_BASE_URL"),
        "grok" => Some("GROK_BASE_URL"),
        "codebuddy" => Some("CODEBUDDY_BASE_URL"),
        _ => None,
    }
}

fn non_empty(value: Option<String>) -> Option<String> {
    value
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn truthy(value: &str) -> bool {
    matches!(
        value.trim().to_ascii_lowercase().as_str(),
        "1" | "true" | "yes" | "on"
    )
}

/// Claude's routing keys as the CLI applies them, later settings winning.
#[derive(Debug, Default)]
struct ClaudeRoute {
    base_url: Option<(String, TargetSource)>,
    /// Bedrock / Vertex / Foundry: the address depends on the cloud account.
    cloud: [bool; 3],
}

impl ClaudeRoute {
    fn set(&mut self, key: &str, value: &str, source: TargetSource) {
        let value = value.trim();
        match key {
            // An empty value clears it: the CLI falls back to its default.
            "ANTHROPIC_BASE_URL" => {
                self.base_url = (!value.is_empty()).then(|| (value.to_string(), source));
            }
            "CLAUDE_CODE_USE_BEDROCK" => self.cloud[0] = truthy(value),
            "CLAUDE_CODE_USE_VERTEX" => self.cloud[1] = truthy(value),
            "CLAUDE_CODE_USE_FOUNDRY" => self.cloud[2] = truthy(value),
            _ => {}
        }
    }

    fn target(self) -> Option<RequestTarget> {
        if self.cloud.iter().any(|on| *on) {
            return None;
        }
        match self.base_url {
            Some((url, source)) => target_of(&url, source),
            None => target_of("https://api.anthropic.com", TargetSource::Default),
        }
    }
}

const CLAUDE_ROUTE_KEYS: [&str; 4] = [
    "ANTHROPIC_BASE_URL",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
];

/// Claude on its own configuration: the inherited environment, then the user
/// settings files in order (`settings.json`, `settings.local.json`), whose
/// `env` the CLI applies on top. Only the routing keys are looked at.
fn claude_native_route(env: impl Fn(&str) -> Option<String>, settings: &[String]) -> ClaudeRoute {
    let mut route = ClaudeRoute::default();
    for key in CLAUDE_ROUTE_KEYS {
        if let Some(value) = env(key) {
            route.set(key, &value, TargetSource::Env);
        }
    }
    for text in settings {
        let Ok(json) = serde_json::from_str::<Value>(text) else {
            continue;
        };
        let Some(vars) = json.get("env").and_then(Value::as_object) else {
            continue;
        };
        for key in CLAUDE_ROUTE_KEYS {
            if let Some(value) = vars.get(key).and_then(Value::as_str) {
                route.set(key, value, TargetSource::CliConfig);
            }
        }
    }
    route
}

/// The provider a Codex config selects: the active profile's, else the
/// top-level `model_provider`.
fn codex_selected_provider(config: &toml::Table) -> Option<String> {
    let profile = config
        .get("profile")
        .and_then(toml::Value::as_str)
        .and_then(|name| config.get("profiles")?.get(name)?.get("model_provider")?.as_str());
    profile
        .or_else(|| config.get("model_provider")?.as_str())
        .map(str::to_string)
}

fn codex_provider_base_url(config: &toml::Table, provider: &str) -> Option<String> {
    let url = config
        .get("model_providers")?
        .get(provider)?
        .get("base_url")?
        .as_str()?;
    non_empty(Some(url.to_string()))
}

/// Codex's request address. A channel's own config document (its `-c`
/// overrides) selects a provider first; a channel with only a base URL or key
/// runs as the synthesized `ccgui` provider (engine/codex.rs apply_channel);
/// otherwise the native config.toml decides. The built-in `openai` provider
/// follows `OPENAI_BASE_URL`, else the sign-in: ChatGPT accounts talk to
/// chatgpt.com, API keys to api.openai.com (read from the config's
/// `preferred_auth_method` / `forced_login_method`, never from the CLI's
/// credential store).
fn codex_target(
    channel: Option<&Value>,
    native: &toml::Table,
    env: impl Fn(&str) -> Option<String>,
) -> Option<RequestTarget> {
    let mut overlay = toml::Table::new();
    let mut channel_url = None;
    let mut channel_key = false;
    if let Some(provider) = channel {
        let probe = crate::provider_files::safe_provider_probe_config("codex", provider);
        channel_url = probe.base_url;
        channel_key = probe.api_key.is_some();
        if let Some(text) = provider.pointer("/settingsConfig/config").and_then(Value::as_str) {
            overlay = toml::from_str::<toml::Table>(text).unwrap_or_default();
        }
    }
    let (provider, source) = if let Some(name) = codex_selected_provider(&overlay) {
        (name, TargetSource::Channel)
    } else if channel_url.is_some() || channel_key {
        return target_of(
            channel_url.as_deref().unwrap_or("https://api.openai.com/v1"),
            if channel_url.is_some() {
                TargetSource::Channel
            } else {
                TargetSource::Default
            },
        );
    } else if let Some(name) = codex_selected_provider(native) {
        (name, TargetSource::CliConfig)
    } else {
        ("openai".to_string(), TargetSource::Default)
    };
    if provider != "openai" {
        // Built-in local providers (oss, lmstudio …) carry no table: unknown.
        let url = codex_provider_base_url(&overlay, &provider)
            .or_else(|| codex_provider_base_url(native, &provider))?;
        return target_of(&url, source);
    }
    if let Some(url) = channel_url {
        return target_of(&url, TargetSource::Channel);
    }
    if let Some(url) = non_empty(env("OPENAI_BASE_URL")) {
        return target_of(&url, TargetSource::Env);
    }
    let api_key_sign_in = ["preferred_auth_method", "forced_login_method"]
        .iter()
        .find_map(|key| {
            overlay
                .get(*key)
                .or_else(|| native.get(*key))
                .and_then(toml::Value::as_str)
        })
        .is_some_and(|method| matches!(method.trim().to_ascii_lowercase().as_str(), "apikey" | "api"));
    target_of(
        if api_key_sign_in {
            "https://api.openai.com"
        } else {
            "https://chatgpt.com"
        },
        TargetSource::Default,
    )
}

/// `scheme://host[:port]/` of an http(s) base URL. Path, query, fragment and
/// credentials are dropped: the check never hits an API route and never
/// carries a secret.
fn origin_of(base_url: &str) -> Option<reqwest::Url> {
    let mut url = reqwest::Url::parse(base_url.trim()).ok()?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none_or(str::is_empty) {
        return None;
    }
    let _ = url.set_username("");
    let _ = url.set_password(None);
    url.set_path("/");
    url.set_query(None);
    url.set_fragment(None);
    Some(url)
}

/// `host[:port]` for display; the port only when it is not the scheme's default.
fn host_label(url: &reqwest::Url) -> String {
    let host = url.host_str().unwrap_or_default();
    match url.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_string(),
    }
}

fn strip_brackets(host: &str) -> &str {
    host.trim_matches(|c: char| c == '[' || c == ']')
}

/// Proxy settings the engine CLIs inherit: this process's environment, which
/// 网络代理 (proxy.rs) rewrites and every child copies.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct ProxyEnv {
    http: Option<String>,
    https: Option<String>,
    all: Option<String>,
    no_proxy: Option<String>,
}

impl ProxyEnv {
    fn from_process() -> Self {
        let read = |upper: &str, lower: &str| {
            [upper, lower]
                .into_iter()
                .filter_map(|key| std::env::var(key).ok())
                .map(|value| value.trim().to_string())
                .find(|value| !value.is_empty())
        };
        Self {
            http: read("HTTP_PROXY", "http_proxy"),
            https: read("HTTPS_PROXY", "https_proxy"),
            all: read("ALL_PROXY", "all_proxy"),
            no_proxy: read("NO_PROXY", "no_proxy"),
        }
    }

    /// The proxy a CLI would use for `scheme://host`; None = direct. An empty
    /// `host` (target unknown) skips `NO_PROXY`: API endpoints are https.
    fn proxy_for(&self, scheme: &str, host: &str) -> Option<&str> {
        if !host.is_empty() && self.bypasses(host) {
            return None;
        }
        let specific = if scheme == "http" { &self.http } else { &self.https };
        specific.as_deref().or(self.all.as_deref())
    }

    /// `NO_PROXY` match: `*`, an exact host, or a domain suffix (with or
    /// without its leading dot). A `:port` on an entry is ignored.
    fn bypasses(&self, host: &str) -> bool {
        let Some(list) = self.no_proxy.as_deref() else {
            return false;
        };
        let host = strip_brackets(host).to_ascii_lowercase();
        list.split(',')
            .map(str::trim)
            .filter(|entry| !entry.is_empty())
            .any(|entry| {
                if entry == "*" {
                    return true;
                }
                let entry = entry.to_ascii_lowercase();
                let name = match entry.rsplit_once(':') {
                    Some((name, port))
                        if !name.contains(':')
                            && !port.is_empty()
                            && port.bytes().all(|b| b.is_ascii_digit()) =>
                    {
                        name
                    }
                    _ => entry.as_str(),
                };
                let name = strip_brackets(name)
                    .trim_start_matches("*.")
                    .trim_start_matches('.');
                !name.is_empty() && (host == name || host.ends_with(&format!(".{name}")))
            })
    }
}

/// A proxy setting, parsed the way the CLIs read it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct ProxyAddr {
    /// `http`, `https`, `socks5` or `socks5h`.
    scheme: String,
    host: String,
    port: u16,
    username: Option<String>,
    password: Option<String>,
    /// The setting as the HTTP client takes it (credentials included).
    url: String,
}

impl ProxyAddr {
    /// A bare `host:port` means http, as curl and the CLIs read it.
    fn parse(raw: &str) -> Option<Self> {
        let raw = raw.trim();
        let url = if raw.contains("://") {
            raw.to_string()
        } else {
            format!("http://{raw}")
        };
        let parsed = reqwest::Url::parse(&url).ok()?;
        let scheme = parsed.scheme().to_ascii_lowercase();
        let default_port = match scheme.as_str() {
            "http" => 80,
            "https" => 443,
            "socks5" | "socks5h" => 1080,
            _ => return None,
        };
        let host = strip_brackets(parsed.host_str()?).to_string();
        if host.is_empty() {
            return None;
        }
        let username = Some(percent_decode(parsed.username())).filter(|name| !name.is_empty());
        let password = parsed.password().map(percent_decode);
        Some(Self {
            port: parsed.port().unwrap_or(default_port),
            scheme,
            host,
            username,
            password,
            url,
        })
    }

    fn is_socks(&self) -> bool {
        self.scheme.starts_with("socks")
    }

    /// `scheme://host:port`, credentials left out.
    fn label(&self) -> String {
        if self.host.contains(':') {
            format!("{}://[{}]:{}", self.scheme, self.host, self.port)
        } else {
            format!("{}://{}:{}", self.scheme, self.host, self.port)
        }
    }
}

/// `%XX` decoding for proxy credentials (the URL parser keeps them encoded).
/// Malformed escapes stay as they are.
fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let decoded = (bytes[i] == b'%')
            .then(|| bytes.get(i + 1..i + 3))
            .flatten()
            .filter(|hex| hex.iter().all(u8::is_ascii_hexdigit))
            .and_then(|hex| std::str::from_utf8(hex).ok())
            .and_then(|hex| u8::from_str_radix(hex, 16).ok());
        match decoded {
            Some(byte) => {
                out.push(byte);
                i += 3;
            }
            None => {
                out.push(bytes[i]);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// The check itself: the proxy first (a dead proxy answers everything), then
/// the target through it.
async fn run_check(target: Option<RequestTarget>, env: &ProxyEnv, limits: Limits) -> NetworkCheck {
    let (scheme, host) = target
        .as_ref()
        .map(|target| {
            (
                target.url.scheme().to_string(),
                target.url.host_str().unwrap_or_default().to_string(),
            )
        })
        .unwrap_or_else(|| ("https".to_string(), String::new()));
    let proxy_setting = env.proxy_for(&scheme, &host);
    let proxy = proxy_setting.and_then(ProxyAddr::parse);
    let mut check = NetworkCheck {
        outcome: Outcome::Error,
        target: target.as_ref().map(|target| host_label(&target.url)),
        target_source: target.as_ref().map(|target| target.source),
        proxy: proxy.as_ref().map(ProxyAddr::label),
        proxy_reachable: None,
        status: None,
        elapsed_ms: None,
        detail: None,
    };
    if proxy_setting.is_some() && proxy.is_none() {
        // The CLIs cannot use it either.
        check.detail = Some("the proxy setting is not a valid http(s) or socks5 URL".to_string());
        return check;
    }
    if let Some(proxy) = &proxy {
        // Only to say why when it is down: everything behind a dead proxy is
        // unreachable, whatever the address.
        let reachable = connect(&proxy.host, proxy.port, limits.proxy_connect).await;
        check.proxy_reachable = Some(reachable.is_ok());
        if let Err(detail) = reachable {
            check.outcome = Outcome::ProxyUnreachable;
            check.detail = Some(detail);
            redact_credentials(&mut check, Some(proxy));
            return check;
        }
    }
    let Some(target) = target else {
        check.outcome = Outcome::UnknownTarget;
        return check;
    };
    let target = target.url;
    let started = Instant::now();
    let answer = match &proxy {
        Some(proxy) if proxy.is_socks() => socks_connect(proxy, &target, limits).await,
        // Asked to fetch an http:// URL itself, a proxy answers its own 502
        // when it cannot reach the server — which would read as the server
        // answering. Tunnel instead, so that failure reads as what it is.
        Some(proxy) if proxy.scheme == "http" && target.scheme() == "http" => {
            http_connect_head(proxy, &target, limits).await
        }
        _ => head_origin(proxy.as_ref(), &target, limits).await,
    };
    match answer {
        Ok(status) => {
            check.outcome = Outcome::Ok;
            check.status = status;
            check.elapsed_ms = Some(u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX));
        }
        Err((outcome, detail)) => {
            check.outcome = outcome;
            check.detail = Some(detail);
        }
    }
    redact_credentials(&mut check, proxy.as_ref());
    check
}

/// Failure details reach the chat and a system notification: make sure no
/// proxy credential rides along, whatever an underlying error chose to print.
/// The password always goes; the user name too unless it is so short that
/// blanking it would garble the message (it is not the secret part).
fn redact_credentials(check: &mut NetworkCheck, proxy: Option<&ProxyAddr>) {
    let (Some(detail), Some(proxy)) = (check.detail.as_mut(), proxy) else {
        return;
    };
    let password = proxy.password.as_deref().filter(|secret| !secret.is_empty());
    let username = proxy.username.as_deref().filter(|name| name.chars().count() >= 3);
    for secret in [password, username].into_iter().flatten() {
        *detail = detail.replace(secret, "***");
    }
}

/// TCP connect with a time limit; Err says why it failed.
async fn connect(host: &str, port: u16, limit: Duration) -> Result<TcpStream, String> {
    match tokio::time::timeout(limit, TcpStream::connect((host, port))).await {
        Ok(Ok(stream)) => Ok(stream),
        Ok(Err(error)) => Err(error.to_string()),
        Err(_) => Err("timed out".to_string()),
    }
}

/// Resolve `host` the way a direct connection would.
async fn resolve(host: &str, port: u16, limit: Duration) -> Result<std::net::SocketAddr, (Outcome, String)> {
    let host = strip_brackets(host);
    match tokio::time::timeout(limit, tokio::net::lookup_host((host, port))).await {
        Ok(Ok(mut addrs)) => addrs
            .next()
            .ok_or_else(|| (Outcome::Dns, format!("{host} has no address"))),
        Ok(Err(error)) => Err((Outcome::Dns, error.to_string())),
        Err(_) => Err((Outcome::Dns, format!("resolving {host} timed out"))),
    }
}

/// `HEAD /` on the target's origin, through `proxy` when there is one; Ok
/// carries the HTTP status. Any status counts: the path to the server works.
async fn head_origin(
    proxy: Option<&ProxyAddr>,
    target: &reqwest::Url,
    limits: Limits,
) -> Result<Option<u16>, (Outcome, String)> {
    if proxy.is_none() {
        // Direct: the name is resolved here, and its failure has its own answer.
        let port = target.port_or_known_default().unwrap_or(443);
        resolve(target.host_str().unwrap_or_default(), port, limits.dns).await?;
    }
    let builder = reqwest::Client::builder()
        .connect_timeout(limits.connect)
        .timeout(limits.request)
        .redirect(reqwest::redirect::Policy::none())
        .user_agent("ccgui-network-check");
    let builder = match proxy {
        Some(proxy) => builder.proxy(
            reqwest::Proxy::all(proxy.url.as_str()).map_err(|error| (Outcome::Error, error.to_string()))?,
        ),
        // No OS proxy either: the CLIs only follow the environment.
        None => builder.no_proxy(),
    };
    let client = builder
        .build()
        .map_err(|error| (Outcome::Error, error.to_string()))?;
    match client.head(target.clone()).send().await {
        Ok(response) => Ok(Some(response.status().as_u16())),
        Err(error) => Err(classify(&error)),
    }
}

/// Map a request failure onto an outcome. Classified on the error's causes
/// only: the top-level message names the URL, whose host could read like
/// anything.
fn classify(error: &reqwest::Error) -> (Outcome, String) {
    let mut causes = String::new();
    let mut source = std::error::Error::source(error);
    while let Some(cause) = source {
        causes.push_str(&cause.to_string().to_ascii_lowercase());
        causes.push('\n');
        source = cause.source();
    }
    let outcome = if error.is_timeout() || causes.contains("timed out") {
        Outcome::Timeout
    } else if causes.contains("dns error") || causes.contains("failed to lookup address") {
        Outcome::Dns
    } else if causes.contains("certificate") || causes.contains("tls") || causes.contains("handshake") {
        Outcome::Tls
    } else if error.is_connect() {
        Outcome::Connect
    } else {
        Outcome::Error
    };
    (outcome, describe(error))
}

/// One line: the error and its causes, cut to a readable length.
fn describe(error: &dyn std::error::Error) -> String {
    let mut text = error.to_string();
    let mut source = error.source();
    while let Some(cause) = source {
        let cause_text = cause.to_string();
        if !text.contains(&cause_text) {
            text.push_str(": ");
            text.push_str(&cause_text);
        }
        source = cause.source();
    }
    shorten(&text, 300)
}

fn shorten(text: &str, max_chars: usize) -> String {
    match text.char_indices().nth(max_chars) {
        Some((cut, _)) => format!("{}…", &text[..cut]),
        None => text.to_string(),
    }
}

/// Where a SOCKS CONNECT goes.
enum SocksTarget {
    Ip(std::net::SocketAddr),
    Name(String, u16),
}

/// SOCKS5 CONNECT to the target through `proxy`: success means the proxy
/// reached the target's port. Ok(None): there is no HTTP status to report.
async fn socks_connect(
    proxy: &ProxyAddr,
    target: &reqwest::Url,
    limits: Limits,
) -> Result<Option<u16>, (Outcome, String)> {
    let host = strip_brackets(target.host_str().unwrap_or_default()).to_string();
    let port = target.port_or_known_default().unwrap_or(443);
    // socks5:// resolves names on this machine, socks5h:// leaves them to the proxy.
    let destination = if proxy.scheme == "socks5" {
        SocksTarget::Ip(resolve(&host, port, limits.dns).await?)
    } else {
        SocksTarget::Name(host, port)
    };
    let mut stream = connect(&proxy.host, proxy.port, limits.connect)
        .await
        .map_err(|detail| (Outcome::ProxyUnreachable, detail))?;
    match tokio::time::timeout(limits.request, socks_handshake(&mut stream, proxy, &destination)).await {
        Ok(result) => result.map(|()| None),
        Err(_) => Err((
            Outcome::Timeout,
            "the SOCKS5 proxy did not answer in time".to_string(),
        )),
    }
}

/// RFC 1928 CONNECT, with RFC 1929 username / password when the proxy URL
/// carries credentials.
async fn socks_handshake(
    stream: &mut TcpStream,
    proxy: &ProxyAddr,
    destination: &SocksTarget,
) -> Result<(), (Outcome, String)> {
    let io = |error: std::io::Error| (Outcome::Connect, format!("SOCKS5: {error}"));
    let credentials = proxy
        .username
        .as_deref()
        .map(|user| (user, proxy.password.as_deref().unwrap_or("")));
    let greeting: &[u8] = if credentials.is_some() {
        &[5, 2, 0, 2]
    } else {
        &[5, 1, 0]
    };
    stream.write_all(greeting).await.map_err(io)?;
    let mut choice = [0u8; 2];
    stream.read_exact(&mut choice).await.map_err(io)?;
    if choice[0] != 5 {
        return Err((Outcome::Error, "the proxy does not speak SOCKS5".to_string()));
    }
    match (choice[1], credentials) {
        (0, _) => {}
        (2, Some((user, password))) => {
            if user.len() > 255 || password.len() > 255 {
                return Err((Outcome::Error, "the SOCKS5 credentials are too long".to_string()));
            }
            let mut auth: Vec<u8> = vec![1, user.len() as u8];
            auth.extend_from_slice(user.as_bytes());
            auth.push(password.len() as u8);
            auth.extend_from_slice(password.as_bytes());
            stream.write_all(&auth).await.map_err(io)?;
            let mut status = [0u8; 2];
            stream.read_exact(&mut status).await.map_err(io)?;
            if status[1] != 0 {
                return Err((Outcome::Error, "the SOCKS5 proxy rejected its credentials".to_string()));
            }
        }
        _ => {
            return Err((
                Outcome::Error,
                "the SOCKS5 proxy accepts none of the offered sign-in methods".to_string(),
            ))
        }
    }
    let mut request: Vec<u8> = vec![5, 1, 0];
    let port = match destination {
        SocksTarget::Ip(addr) => {
            match addr.ip() {
                std::net::IpAddr::V4(ip) => {
                    request.push(1);
                    request.extend_from_slice(&ip.octets());
                }
                std::net::IpAddr::V6(ip) => {
                    request.push(4);
                    request.extend_from_slice(&ip.octets());
                }
            }
            addr.port()
        }
        SocksTarget::Name(name, port) => {
            if name.len() > 255 {
                return Err((Outcome::Error, "the host name is too long for SOCKS5".to_string()));
            }
            request.push(3);
            request.push(name.len() as u8);
            request.extend_from_slice(name.as_bytes());
            *port
        }
    };
    request.extend_from_slice(&port.to_be_bytes());
    stream.write_all(&request).await.map_err(io)?;
    let mut reply = [0u8; 2];
    stream.read_exact(&mut reply).await.map_err(io)?;
    match reply[1] {
        0 => Ok(()),
        code => Err((
            Outcome::Connect,
            format!(
                "the SOCKS5 proxy could not reach the server: {} ({code})",
                socks_reply_text(code)
            ),
        )),
    }
}

fn socks_reply_text(code: u8) -> &'static str {
    match code {
        1 => "general failure",
        2 => "not allowed by its rules",
        3 => "network unreachable",
        4 => "host unreachable",
        5 => "connection refused",
        6 => "TTL expired",
        7 => "command not supported",
        8 => "address type not supported",
        _ => "unknown reply",
    }
}

/// An http:// target through an http:// proxy: CONNECT to the target, then
/// `HEAD /` through the tunnel. A refused CONNECT is the proxy saying it
/// cannot reach the target.
async fn http_connect_head(
    proxy: &ProxyAddr,
    target: &reqwest::Url,
    limits: Limits,
) -> Result<Option<u16>, (Outcome, String)> {
    let mut stream = connect(&proxy.host, proxy.port, limits.connect)
        .await
        .map_err(|detail| (Outcome::ProxyUnreachable, detail))?;
    match tokio::time::timeout(limits.request, tunnel_head(&mut stream, proxy, target)).await {
        Ok(result) => result,
        Err(_) => Err((
            Outcome::Timeout,
            "no answer through the proxy in time".to_string(),
        )),
    }
}

async fn tunnel_head(
    stream: &mut TcpStream,
    proxy: &ProxyAddr,
    target: &reqwest::Url,
) -> Result<Option<u16>, (Outcome, String)> {
    let io = |error: std::io::Error| (Outcome::Connect, error.to_string());
    let host = target.host_str().unwrap_or_default();
    let port = target.port_or_known_default().unwrap_or(80);
    let authority = format!("{host}:{port}");
    let mut connect_request = format!("CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\n");
    if let Some(user) = &proxy.username {
        let token = base64::engine::general_purpose::STANDARD.encode(format!(
            "{user}:{}",
            proxy.password.as_deref().unwrap_or("")
        ));
        connect_request.push_str(&format!("Proxy-Authorization: Basic {token}\r\n"));
    }
    connect_request.push_str("\r\n");
    stream.write_all(connect_request.as_bytes()).await.map_err(io)?;
    let head = read_head(stream).await?;
    let Some(status) = status_code(&head) else {
        return Err((Outcome::Error, "the proxy did not answer in HTTP".to_string()));
    };
    if status == 407 {
        return Err((
            Outcome::Error,
            "the proxy asks for credentials (HTTP 407)".to_string(),
        ));
    }
    if !(200..300).contains(&status) {
        return Err((
            Outcome::Connect,
            format!("the proxy could not reach the server: {}", first_line(&head)),
        ));
    }
    let request = format!(
        "HEAD / HTTP/1.1\r\nHost: {}\r\nUser-Agent: ccgui-network-check\r\nConnection: close\r\n\r\n",
        host_label(target)
    );
    stream.write_all(request.as_bytes()).await.map_err(io)?;
    // A server that takes the connection and closes it silently is still
    // reachable; there is just no status to show.
    Ok(status_code(&read_head(stream).await?))
}

/// An HTTP response head, up to its blank line (or the end of the stream),
/// at most 16 KiB.
async fn read_head(stream: &mut TcpStream) -> Result<String, (Outcome, String)> {
    let mut head: Vec<u8> = Vec::new();
    let mut byte = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        if head.len() >= 16 * 1024 {
            return Err((Outcome::Error, "the response head is too large".to_string()));
        }
        let read = stream
            .read(&mut byte)
            .await
            .map_err(|error| (Outcome::Connect, error.to_string()))?;
        if read == 0 {
            break;
        }
        head.push(byte[0]);
    }
    Ok(String::from_utf8_lossy(&head).into_owned())
}

/// The status code of an HTTP response head; None when it is not one.
fn status_code(head: &str) -> Option<u16> {
    let mut parts = head.lines().next()?.split_whitespace();
    if !parts.next()?.starts_with("HTTP/") {
        return None;
    }
    parts.next()?.parse().ok()
}

fn first_line(head: &str) -> &str {
    head.lines().next().unwrap_or_default().trim()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::sync::mpsc;

    /// Generous limits: on Windows a refused loopback connect takes about two
    /// seconds to report.
    const PATIENT: Limits = Limits {
        proxy_connect: Duration::from_secs(8),
        dns: Duration::from_secs(8),
        connect: Duration::from_secs(8),
        request: Duration::from_secs(10),
    };

    /// A request address to check, as a channel would give it.
    fn at(text: &str) -> Option<RequestTarget> {
        Some(RequestTarget {
            url: reqwest::Url::parse(text).unwrap(),
            source: TargetSource::Channel,
        })
    }

    /// A loopback port nothing listens on (bound, then released).
    fn closed_port() -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.local_addr().unwrap().port()
    }

    /// Accept loopback connections for the rest of the test run, each on its
    /// own thread. Returns the port.
    fn serve<F>(handle: F) -> u16
    where
        F: Fn(std::net::TcpStream) + Send + Sync + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::sync::Arc::new(handle);
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(stream) = stream else { break };
                let handle = handle.clone();
                std::thread::spawn(move || (*handle)(stream));
            }
        });
        port
    }

    /// The request line of one HTTP request head; "" when the peer sent
    /// nothing (the proxy reachability check connects and leaves).
    fn request_line(stream: &std::net::TcpStream) -> String {
        let mut reader = BufReader::new(stream);
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap_or(0) == 0 {
            return String::new();
        }
        loop {
            let mut header = String::new();
            if reader.read_line(&mut header).unwrap_or(0) == 0 || header.trim().is_empty() {
                break;
            }
        }
        line.trim_end().to_string()
    }

    /// A SOCKS5 proxy (no sign-in) answering CONNECT with `reply`; it reports
    /// the address type, address and port it was asked for.
    fn socks_proxy(reply: u8, asked: mpsc::Sender<(u8, Vec<u8>, u16)>) -> u16 {
        serve(move |mut stream| {
            let mut greeting = [0u8; 2];
            if stream.read_exact(&mut greeting).is_err() {
                return; // the reachability check
            }
            let mut methods = vec![0u8; greeting[1] as usize];
            if stream.read_exact(&mut methods).is_err() {
                return;
            }
            let _ = stream.write_all(&[5, 0]);
            let mut head = [0u8; 4];
            if stream.read_exact(&mut head).is_err() {
                return;
            }
            let address = match head[3] {
                1 | 4 => {
                    let mut ip = vec![0u8; if head[3] == 1 { 4 } else { 16 }];
                    let _ = stream.read_exact(&mut ip);
                    ip
                }
                _ => {
                    let mut len = [0u8; 1];
                    let _ = stream.read_exact(&mut len);
                    let mut name = vec![0u8; len[0] as usize];
                    let _ = stream.read_exact(&mut name);
                    name
                }
            };
            let mut port = [0u8; 2];
            let _ = stream.read_exact(&mut port);
            let _ = asked.send((head[3], address, u16::from_be_bytes(port)));
            let _ = stream.write_all(&[5, reply, 0, 1, 0, 0, 0, 0, 0, 0]);
        })
    }

    #[test]
    fn origin_drops_path_query_and_credentials() {
        let origin = origin_of(" https://user:secret@relay.example.com/v1/messages?beta=1#x ").unwrap();
        assert_eq!(origin.as_str(), "https://relay.example.com/");
        assert_eq!(host_label(&origin), "relay.example.com");
        assert_eq!(host_label(&origin_of("http://10.0.0.2:8443/api").unwrap()), "10.0.0.2:8443");
        assert_eq!(host_label(&origin_of("https://relay.example.com:443/").unwrap()), "relay.example.com");
        assert!(origin_of("socks5://relay.example.com").is_none());
        assert!(origin_of("not a url").is_none());
    }

    fn expect(url: &str, source: TargetSource) -> Option<RequestTarget> {
        Some(RequestTarget {
            url: reqwest::Url::parse(url).unwrap(),
            source,
        })
    }

    #[test]
    fn claude_on_its_own_config_follows_env_then_user_settings() {
        let env = |key: &str| {
            (key == "ANTHROPIC_BASE_URL").then(|| "https://from-env.example".to_string())
        };
        let nothing = |_: &str| None;
        assert_eq!(
            claude_native_route(env, &[]).target(),
            expect("https://from-env.example/", TargetSource::Env)
        );
        // The settings' env is applied on top of the inherited one, and the
        // local file on top of the user file. The token beside it is ignored.
        let user = r#"{"env":{"ANTHROPIC_BASE_URL":"https://relay.example.com/api","ANTHROPIC_AUTH_TOKEN":"sk-secret"}}"#.to_string();
        let local = r#"{"env":{"ANTHROPIC_BASE_URL":"https://local.example.com"}}"#.to_string();
        assert_eq!(
            claude_native_route(env, &[user.clone()]).target(),
            expect("https://relay.example.com/", TargetSource::CliConfig)
        );
        assert_eq!(
            claude_native_route(env, &[user.clone(), local]).target(),
            expect("https://local.example.com/", TargetSource::CliConfig)
        );
        // An empty value clears it: back to the CLI's default address.
        let cleared = r#"{"env":{"ANTHROPIC_BASE_URL":""}}"#.to_string();
        assert_eq!(
            claude_native_route(env, &[user, cleared]).target(),
            expect("https://api.anthropic.com/", TargetSource::Default)
        );
        assert_eq!(
            claude_native_route(nothing, &["not json".to_string()]).target(),
            expect("https://api.anthropic.com/", TargetSource::Default)
        );
        // A cloud route's address depends on the account: not guessed.
        let bedrock = r#"{"env":{"CLAUDE_CODE_USE_BEDROCK":"1"}}"#.to_string();
        assert_eq!(claude_native_route(nothing, &[bedrock]).target(), None);
    }

    #[test]
    fn codex_on_its_own_config_follows_the_selected_provider() {
        let nothing = |_: &str| None;
        let config = |text: &str| toml::from_str::<toml::Table>(text).unwrap();
        let relay = config(
            "model_provider = \"relay\"\n[model_providers.relay]\nbase_url = \"https://relay.example.com/v1\"\nenv_key = \"RELAY_KEY\"\n",
        );
        assert_eq!(
            codex_target(None, &relay, nothing),
            expect("https://relay.example.com/", TargetSource::CliConfig)
        );
        // The active profile's provider wins over the top-level one.
        let profiled = config(
            "model_provider = \"relay\"\nprofile = \"work\"\n[profiles.work]\nmodel_provider = \"corp\"\n[model_providers.relay]\nbase_url = \"https://relay.example.com/v1\"\n[model_providers.corp]\nbase_url = \"http://10.0.0.8:8080/v1\"\n",
        );
        assert_eq!(
            codex_target(None, &profiled, nothing),
            expect("http://10.0.0.8:8080/", TargetSource::CliConfig)
        );
        // The built-in OpenAI provider: OPENAI_BASE_URL, else the sign-in.
        let empty = toml::Table::new();
        assert_eq!(
            codex_target(None, &empty, nothing),
            expect("https://chatgpt.com/", TargetSource::Default)
        );
        assert_eq!(
            codex_target(None, &config("preferred_auth_method = \"apikey\"\n"), nothing),
            expect("https://api.openai.com/", TargetSource::Default)
        );
        let gateway = |key: &str| {
            (key == "OPENAI_BASE_URL").then(|| "https://gateway.example.com/v1".to_string())
        };
        assert_eq!(
            codex_target(None, &empty, gateway),
            expect("https://gateway.example.com/", TargetSource::Env)
        );
        // A built-in local provider carries no table: unknown, not guessed.
        assert_eq!(codex_target(None, &config("model_provider = \"oss\"\n"), nothing), None);
    }

    #[test]
    fn a_codex_channel_decides_before_the_native_config() {
        let nothing = |_: &str| None;
        let native = toml::from_str::<toml::Table>(
            "model_provider = \"relay\"\n[model_providers.relay]\nbase_url = \"https://relay.example.com/v1\"\n",
        )
        .unwrap();
        let flat = serde_json::json!({ "baseUrl": "https://channel.example.com/v1", "apiKey": "sk-x" });
        assert_eq!(
            codex_target(Some(&flat), &native, nothing),
            expect("https://channel.example.com/", TargetSource::Channel)
        );
        let key_only = serde_json::json!({ "apiKey": "sk-x" });
        assert_eq!(
            codex_target(Some(&key_only), &native, nothing),
            expect("https://api.openai.com/", TargetSource::Default)
        );
        let documented = serde_json::json!({ "settingsConfig": { "config":
            "model_provider = \"acme\"\n[model_providers.acme]\nbase_url = \"https://acme.example.com/v1\"\n" } });
        assert_eq!(
            codex_target(Some(&documented), &native, nothing),
            expect("https://acme.example.com/", TargetSource::Channel)
        );
        // A channel naming a provider defined only in the native file.
        let named = serde_json::json!({ "settingsConfig": { "config": "model_provider = \"relay\"\n" } });
        assert_eq!(
            codex_target(Some(&named), &native, nothing),
            expect("https://relay.example.com/", TargetSource::Channel)
        );
    }

    #[test]
    fn proxy_follows_the_scheme_and_no_proxy() {
        let env = ProxyEnv {
            https: Some("http://127.0.0.1:7890".into()),
            all: Some("socks5://127.0.0.1:7891".into()),
            http: None,
            no_proxy: Some("localhost, .corp.example ,10.0.0.5:8080,[::1]".into()),
        };
        assert_eq!(env.proxy_for("https", "api.example.com"), Some("http://127.0.0.1:7890"));
        assert_eq!(env.proxy_for("http", "api.example.com"), Some("socks5://127.0.0.1:7891"));
        assert_eq!(env.proxy_for("https", "git.corp.example"), None);
        assert_eq!(env.proxy_for("https", "corp.example"), None);
        assert_eq!(env.proxy_for("https", "notcorp.example"), Some("http://127.0.0.1:7890"));
        assert_eq!(env.proxy_for("https", "10.0.0.5"), None);
        assert_eq!(env.proxy_for("https", "[::1]"), None);
        // Target unknown: there is no host to match NO_PROXY against.
        assert_eq!(env.proxy_for("https", ""), Some("http://127.0.0.1:7890"));
        let everything = ProxyEnv {
            no_proxy: Some("*".into()),
            ..env.clone()
        };
        assert_eq!(everything.proxy_for("https", "api.example.com"), None);
    }

    #[test]
    fn proxy_settings_parse_like_the_clis_read_them() {
        let bare = ProxyAddr::parse("127.0.0.1:7890").unwrap();
        assert_eq!((bare.scheme.as_str(), bare.port, bare.is_socks()), ("http", 7890, false));
        assert_eq!(bare.label(), "http://127.0.0.1:7890");
        let socks = ProxyAddr::parse("socks5h://us%40er:p%3Ass@proxy.local").unwrap();
        assert_eq!(socks.port, 1080);
        assert!(socks.is_socks());
        assert_eq!(socks.username.as_deref(), Some("us@er"));
        assert_eq!(socks.password.as_deref(), Some("p:ss"));
        // Credentials never reach the label the chat shows.
        assert_eq!(socks.label(), "socks5h://proxy.local:1080");
        assert!(ProxyAddr::parse("ftp://proxy.local:21").is_none());
        assert!(ProxyAddr::parse("http://").is_none());
    }

    #[test]
    fn percent_decoding_leaves_malformed_escapes_alone() {
        assert_eq!(percent_decode("a%20b%zz%4"), "a b%zz%4");
    }

    #[test]
    fn failure_details_never_carry_proxy_credentials() {
        let proxy = ProxyAddr::parse("http://alice:s3cret@127.0.0.1:7890").unwrap();
        let mut check = NetworkCheck {
            outcome: Outcome::Connect,
            target: Some("relay.example.com".into()),
            target_source: Some(TargetSource::Channel),
            proxy: Some(proxy.label()),
            proxy_reachable: Some(true),
            status: None,
            elapsed_ms: None,
            detail: Some("tunnel via http://alice:s3cret@127.0.0.1:7890 failed".into()),
        };
        redact_credentials(&mut check, Some(&proxy));
        assert_eq!(
            check.detail.as_deref(),
            Some("tunnel via http://***:***@127.0.0.1:7890 failed")
        );
        assert_eq!(check.proxy.as_deref(), Some("http://127.0.0.1:7890"));
    }

    #[test]
    fn the_result_reaches_the_frontend_in_camel_case() {
        let check = NetworkCheck {
            outcome: Outcome::ProxyUnreachable,
            target: Some("relay.example.com".into()),
            target_source: Some(TargetSource::CliConfig),
            proxy: Some("http://127.0.0.1:7890".into()),
            proxy_reachable: Some(false),
            status: None,
            elapsed_ms: None,
            detail: Some("refused".into()),
        };
        assert_eq!(
            serde_json::to_value(&check).unwrap(),
            serde_json::json!({
                "outcome": "proxy_unreachable",
                "target": "relay.example.com",
                "targetSource": "cli_config",
                "proxy": "http://127.0.0.1:7890",
                "proxyReachable": false,
                "status": null,
                "elapsedMs": null,
                "detail": "refused",
            })
        );
    }

    #[tokio::test]
    async fn a_dead_proxy_is_reported_before_anything_else() {
        let port = closed_port();
        let env = ProxyEnv {
            https: Some(format!("http://127.0.0.1:{port}")),
            ..ProxyEnv::default()
        };
        let check = run_check(at("https://relay.example.com/"), &env, PATIENT).await;
        assert_eq!(check.outcome, Outcome::ProxyUnreachable, "{check:?}");
        assert_eq!(check.proxy_reachable, Some(false));
        assert_eq!(check.proxy.as_deref(), Some(format!("http://127.0.0.1:{port}").as_str()));
        assert_eq!(check.target.as_deref(), Some("relay.example.com"));
        assert!(check.detail.is_some());
    }

    #[tokio::test]
    async fn a_server_that_answers_is_reachable_whatever_the_status() {
        let (seen, lines) = mpsc::channel();
        let port = serve(move |mut stream| {
            let _ = seen.send(request_line(&stream));
            let _ = stream.write_all(
                b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            );
        });
        let check = run_check(
            at(&format!("http://127.0.0.1:{port}/")),
            &ProxyEnv::default(),
            PATIENT,
        )
        .await;
        assert_eq!(check.outcome, Outcome::Ok, "{check:?}");
        assert_eq!(check.status, Some(401));
        assert_eq!(check.proxy, None);
        assert!(check.elapsed_ms.is_some());
        let line = lines.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(line, "HEAD / HTTP/1.1");
    }

    #[tokio::test]
    async fn a_server_that_never_answers_times_out() {
        let port = serve(|stream| {
            // Hold the connection open without a word.
            std::thread::sleep(Duration::from_secs(5));
            drop(stream);
        });
        let limits = Limits {
            request: Duration::from_millis(800),
            ..PATIENT
        };
        let check = run_check(
            at(&format!("http://127.0.0.1:{port}/")),
            &ProxyEnv::default(),
            limits,
        )
        .await;
        assert_eq!(check.outcome, Outcome::Timeout, "{check:?}");
    }

    #[tokio::test]
    async fn a_refused_connection_is_a_connect_failure() {
        let port = closed_port();
        let check = run_check(
            at(&format!("http://127.0.0.1:{port}/")),
            &ProxyEnv::default(),
            PATIENT,
        )
        .await;
        assert_eq!(check.outcome, Outcome::Connect, "{check:?}");
        assert!(check.detail.is_some());
    }

    #[tokio::test]
    async fn an_http_target_behind_an_http_proxy_is_checked_through_a_tunnel() {
        let (seen, lines) = mpsc::channel();
        let port = serve(move |mut stream| {
            let connect = request_line(&stream);
            if connect.is_empty() {
                return; // the proxy port check
            }
            let _ = seen.send(connect);
            let _ = stream.write_all(b"HTTP/1.1 200 Connection established\r\n\r\n");
            // Now the target's side of the tunnel.
            let _ = seen.send(request_line(&stream));
            let _ = stream.write_all(
                b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            );
        });
        let env = ProxyEnv {
            http: Some(format!("http://127.0.0.1:{port}")),
            ..ProxyEnv::default()
        };
        // `.invalid` never resolves: only the proxy can have reached it.
        let check = run_check(at("http://relay.invalid/"), &env, PATIENT).await;
        assert_eq!(check.outcome, Outcome::Ok, "{check:?}");
        assert_eq!(check.status, Some(401));
        assert_eq!(check.proxy_reachable, Some(true));
        assert_eq!(check.target_source, Some(TargetSource::Channel));
        let connect = lines.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(connect, "CONNECT relay.invalid:80 HTTP/1.1");
        let head = lines.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(head, "HEAD / HTTP/1.1");
    }

    /// A proxy that is up but cannot reach the address: it refuses the tunnel.
    fn proxy_that_cannot_reach_the_target() -> u16 {
        serve(|mut stream| {
            if request_line(&stream).is_empty() {
                return; // the proxy port check
            }
            let _ = stream.write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
        })
    }

    #[tokio::test]
    async fn a_working_proxy_that_cannot_reach_an_http_target_is_not_an_answer() {
        let port = proxy_that_cannot_reach_the_target();
        let env = ProxyEnv {
            http: Some(format!("http://127.0.0.1:{port}")),
            ..ProxyEnv::default()
        };
        let check = run_check(at("http://relay.invalid/"), &env, PATIENT).await;
        assert_eq!(check.outcome, Outcome::Connect, "{check:?}");
        assert_eq!(check.proxy_reachable, Some(true));
        assert!(check.detail.unwrap_or_default().contains("502"));
    }

    #[tokio::test]
    async fn a_working_proxy_that_cannot_reach_an_https_target_is_a_connect_failure() {
        let port = proxy_that_cannot_reach_the_target();
        let env = ProxyEnv {
            https: Some(format!("http://127.0.0.1:{port}")),
            ..ProxyEnv::default()
        };
        let check = run_check(at("https://relay.invalid/"), &env, PATIENT).await;
        assert_eq!(check.outcome, Outcome::Connect, "{check:?}");
        assert_eq!(check.proxy_reachable, Some(true));
        assert_eq!(check.target.as_deref(), Some("relay.invalid"));
    }

    #[tokio::test]
    async fn a_socks5h_proxy_is_asked_for_the_host_name() {
        let (asked, requests) = mpsc::channel();
        let port = socks_proxy(0, asked);
        let env = ProxyEnv {
            all: Some(format!("socks5h://127.0.0.1:{port}")),
            ..ProxyEnv::default()
        };
        let check = run_check(at("https://relay.example.com/"), &env, PATIENT).await;
        assert_eq!(check.outcome, Outcome::Ok, "{check:?}");
        assert_eq!(check.status, None);
        assert_eq!(check.proxy.as_deref(), Some(format!("socks5h://127.0.0.1:{port}").as_str()));
        let (kind, address, asked_port) = requests.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(
            (kind, address.as_slice(), asked_port),
            (3, b"relay.example.com".as_slice(), 443)
        );
    }

    #[tokio::test]
    async fn a_socks_proxy_that_cannot_reach_the_server_says_so() {
        let (asked, _requests) = mpsc::channel();
        let port = socks_proxy(5, asked);
        let env = ProxyEnv {
            https: Some(format!("socks5h://127.0.0.1:{port}")),
            ..ProxyEnv::default()
        };
        let check = run_check(at("https://relay.example.com/"), &env, PATIENT).await;
        assert_eq!(check.outcome, Outcome::Connect, "{check:?}");
        assert!(check.detail.unwrap_or_default().contains("connection refused"));
    }

    #[tokio::test]
    async fn an_unknown_target_still_gets_its_proxy_checked() {
        let port = serve(|_stream| {});
        let env = ProxyEnv {
            https: Some(format!("http://127.0.0.1:{port}")),
            ..ProxyEnv::default()
        };
        let check = run_check(None, &env, PATIENT).await;
        assert_eq!(check.outcome, Outcome::UnknownTarget, "{check:?}");
        assert_eq!(check.proxy_reachable, Some(true));
        assert_eq!(check.target, None);
        let direct = run_check(None, &ProxyEnv::default(), PATIENT).await;
        assert_eq!(
            (direct.outcome, direct.proxy, direct.proxy_reachable),
            (Outcome::UnknownTarget, None, None)
        );
    }

    #[tokio::test]
    async fn a_malformed_proxy_setting_is_an_error() {
        let env = ProxyEnv {
            https: Some("ftp://proxy.local:21".into()),
            ..ProxyEnv::default()
        };
        let check = run_check(at("https://relay.example.com/"), &env, PATIENT).await;
        assert_eq!(check.outcome, Outcome::Error, "{check:?}");
        assert_eq!(check.proxy, None);
        assert!(check.detail.is_some());
    }
}
