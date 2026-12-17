//! `ccgui://` 深链接：网页（比如 ccpl 号池的「在 CC GUI 中登录」按钮）把 ccpl 令牌或一个渠道
//! 交给桌面端，用户在确认框里核对后才导入。链接格式见 `docs/deep-link.zh-CN.md`。
//!
//! 链接是任何网页都能触发的不可信输入，这个模块只做三件事：
//! - 校验、解析（[`parse_link`]）和风险提示（[`assess_risks`]）都是纯函数：不联网、不读写配置；
//! - 收到的链接进 [`DeepLinkQueue`]，再给主窗口发一个不带数据的提醒（`emit_to("main")`，
//!   不经网页访问的广播 `event_sink::BroadcastEmit`，手机 / 浏览器端收不到）；链接内容只能由
//!   主窗口用 [`deep_link_pending`] 取（命令核对调用方的 webview 标签，也不进 `web/dispatch.rs`），
//!   前端一次弹一个确认框，用户确认后才调现有的 `ccpl_token_login` / `upsert_provider`；
//! - 日志只记动作和拒绝原因，不记链接原文、令牌或 Key（请求类型的 `Debug` 也不带它们）。
//!
//! 进程层面（[`register`]）：release 构建注册单实例插件，应用开着时再打开链接，系统新起的进程把
//! 参数交给已经在跑的实例后立刻退出，窗口提到前台。开发版（`tauri dev`）与安装版共用同一个
//! identifier，所以开发版不做单实例、也不在运行时注册协议：链接不会被开发版接走，开发版也不会
//! 被转发给安装版后自己退出。开发版想试链接，可以把链接作为唯一参数启动开发版程序（冷启动路径）。

use std::collections::{HashSet, VecDeque};
use std::hash::{Hash, Hasher};
use std::net::{Ipv4Addr, Ipv6Addr};
use std::sync::{Mutex, MutexGuard};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Url};
use tauri_plugin_deep_link::DeepLinkExt;

/// 协议名（不带 `://`），与 `tauri.conf.json` 的 `plugins.deep-link.desktop.schemes` 一致。
pub const SCHEME: &str = "ccgui";
/// 有新链接排队时发给主窗口的事件（不带数据，前端收到后调 `deep_link_pending` 取）。
pub const PENDING_EVENT: &str = "deep-link://pending";
/// 链接里的协议版本（`ccgui://v1/…` 的主机部分）。
const VERSION: &str = "v1";
const MAIN_WINDOW: &str = "main";
/// 整个链接的上限（字节）。
pub const MAX_LINK_BYTES: usize = 8 * 1024;
/// 每个参数值解码后的上限（字节）。
pub const MAX_VALUE_BYTES: usize = 2 * 1024;
/// 最多同时排队的链接：网页连点也只攒这么多个确认框，多出来的丢掉。
pub const MAX_PENDING: usize = 10;
/// 开发版不做单实例（见模块说明）。
const SINGLE_INSTANCE: bool = !cfg!(debug_assertions);

/// `channel` 链接能指定的引擎：渠道里的地址和 Key 会被真正用上的那几个
/// （`provider_files::env_mapping` 给它们映射了 baseUrl / apiKey）。pi、omp、opencode 等的地址写在
/// 各自的配置文件里，平铺的渠道写进去也不会生效，所以不收。测试
/// `channel_engines_are_the_ones_whose_channels_carry_an_endpoint` 盯着这张表和后端的对应关系。
pub const CHANNEL_ENGINES: [&str; 6] = ["claude", "codex", "grok", "agy", "kimi", "codebuddy"];

/// 文档里约定的参数名（区分大小写）。拒绝原因只带这里的名字，不把链接里的任意文本带回界面。
const KNOWN_PARAMS: [&str; 7] = ["baseUrl", "token", "name", "engine", "apiKey", "model", "remark"];

// ==================== 链接内容 ====================

/// `ccgui://v1/ccpl-login?baseUrl=…&token=…&name=…`
#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CcplLoginLink {
    pub base_url: String,
    pub token: String,
    /// 只在确认框里显示（「名称」），写入的渠道仍叫 ccpl。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

/// `ccgui://v1/channel?engine=…&name=…&baseUrl=…&apiKey=…&model=…&remark=…`
#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelLink {
    pub engine: String,
    pub name: String,
    pub base_url: String,
    pub api_key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remark: Option<String>,
}

/// 令牌 / Key 不进 Debug 输出：哪天有人 `{:?}` 打日志也漏不出去。
impl std::fmt::Debug for CcplLoginLink {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CcplLoginLink")
            .field("base_url", &self.base_url)
            .field("token", &"<redacted>")
            .field("name", &self.name)
            .finish()
    }
}

impl std::fmt::Debug for ChannelLink {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ChannelLink")
            .field("engine", &self.engine)
            .field("name", &self.name)
            .field("base_url", &self.base_url)
            .field("api_key", &"<redacted>")
            .field("model", &self.model)
            .field("remark", &self.remark)
            .finish()
    }
}

/// 解析好的链接，前端按 `action` 区分。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "action")]
pub enum DeepLinkRequest {
    #[serde(rename = "ccpl-login")]
    CcplLogin(CcplLoginLink),
    #[serde(rename = "channel")]
    Channel(ChannelLink),
}

impl DeepLinkRequest {
    fn action(&self) -> &'static str {
        match self {
            Self::CcplLogin(_) => "ccpl-login",
            Self::Channel(_) => "channel",
        }
    }

    fn base_url(&self) -> &str {
        match self {
            Self::CcplLogin(link) => link.base_url.as_str(),
            Self::Channel(link) => link.base_url.as_str(),
        }
    }

    fn display_name(&self) -> Option<&str> {
        match self {
            Self::CcplLogin(link) => link.name.as_deref(),
            Self::Channel(link) => Some(link.name.as_str()),
        }
    }
}

/// 拒绝原因（前端按它出文案）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum RejectCode {
    /// 整个链接超过 [`MAX_LINK_BYTES`]。
    TooLong,
    /// 不是 `ccgui://v1/<动作>?…` 的样子（含原文里夹空白或控制字符、带账号 / 端口）。
    Malformed,
    /// `ccgui://` 后面不是 `v1`。
    UnsupportedVersion,
    /// 动作不是 `ccpl-login` / `channel`。
    UnknownAction,
    DuplicateParam,
    MissingParam,
    /// 参数值超过 [`MAX_VALUE_BYTES`]。
    ValueTooLong,
    /// 参数值里有换行、其他控制字符或改写文字方向的字符。
    ControlCharacter,
    /// 地址不是完整的网址（缺主机、夹空白、带账号密码 / 查询串 / 片段）。
    InvalidUrl,
    /// 地址不是 http / https。
    UnsupportedScheme,
    /// 令牌不是 `sk-` 开头或夹空白。
    InvalidToken,
    /// 其他值不合格（Key / 模型夹空白、不是有效的 UTF-8）。
    InvalidValue,
    UnknownEngine,
}

impl RejectCode {
    fn as_str(self) -> &'static str {
        match self {
            Self::TooLong => "tooLong",
            Self::Malformed => "malformed",
            Self::UnsupportedVersion => "unsupportedVersion",
            Self::UnknownAction => "unknownAction",
            Self::DuplicateParam => "duplicateParam",
            Self::MissingParam => "missingParam",
            Self::ValueTooLong => "valueTooLong",
            Self::ControlCharacter => "controlCharacter",
            Self::InvalidUrl => "invalidUrl",
            Self::UnsupportedScheme => "unsupportedScheme",
            Self::InvalidToken => "invalidToken",
            Self::InvalidValue => "invalidValue",
            Self::UnknownEngine => "unknownEngine",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeepLinkError {
    pub code: RejectCode,
    /// 出问题的参数；只会是 [`KNOWN_PARAMS`] 里的名字。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub param: Option<&'static str>,
}

impl DeepLinkError {
    fn new(code: RejectCode) -> Self {
        Self { code, param: None }
    }

    fn at(code: RejectCode, param: Option<&'static str>) -> Self {
        Self { code, param }
    }
}

/// 确认框里标黄的提示，只提醒、不拦截。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum DeepLinkRisk {
    /// 地址是明文 http。
    InsecureHttp,
    /// 地址指向本机、内网或私有网段（只看字面量，不做 DNS 解析）。
    PrivateHost,
    /// 名称自称某家服务（或写了个域名），地址的主机却明显不是它。
    NameHostMismatch,
}

// ==================== 解析与校验（纯函数） ====================

/// 解析一条 `ccgui://` 链接。规则：参数名区分大小写；整条链接不超过 8KB、每个值不超过 2KB；
/// 拒绝非 http/https 地址、带换行或控制字符的值、缺必填项、未知引擎、未知动作和重复参数。
/// 值去掉首尾空白，空值当作没写；文档以外的参数不认也不报错。
pub fn parse_link(raw: &str) -> Result<DeepLinkRequest, DeepLinkError> {
    if raw.len() > MAX_LINK_BYTES {
        return Err(DeepLinkError::new(RejectCode::TooLong));
    }
    // 合法的链接原文里不会有空白和控制字符（值里的空格要写成 %20 或 +）；网址解析会悄悄
    // 删掉换行和制表符，这里先拦下，免得「看着一样」的两条链接解析出不同的东西。
    if raw.chars().any(|c| c.is_whitespace() || is_forbidden_char(c)) {
        return Err(DeepLinkError::new(RejectCode::Malformed));
    }
    let url = Url::parse(raw).map_err(|_| DeepLinkError::new(RejectCode::Malformed))?;
    if url.scheme() != SCHEME
        || url.cannot_be_a_base()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
    {
        return Err(DeepLinkError::new(RejectCode::Malformed));
    }
    match url.host_str() {
        Some(VERSION) => {}
        Some(host) if !host.is_empty() => {
            return Err(DeepLinkError::new(RejectCode::UnsupportedVersion))
        }
        _ => return Err(DeepLinkError::new(RejectCode::Malformed)),
    }
    // 有的系统会给自定义协议的链接补一个结尾的 `/`，容忍它。
    let path = url.path();
    let action = path.strip_suffix('/').unwrap_or(path);
    let ccpl = match action {
        "/ccpl-login" => true,
        "/channel" => false,
        _ => return Err(DeepLinkError::new(RejectCode::UnknownAction)),
    };
    let params = Params::collect(&url)?;
    if ccpl {
        parse_ccpl_login(&params).map(DeepLinkRequest::CcplLogin)
    } else {
        parse_channel(&params).map(DeepLinkRequest::Channel)
    }
}

fn parse_ccpl_login(params: &Params) -> Result<CcplLoginLink, DeepLinkError> {
    let base_url = params.required("baseUrl")?;
    check_base_url(base_url)?;
    let token = params.required("token")?;
    // 与「设置 → 账号」的令牌检查一致（ccpl_account::validate_token）。
    if !token.starts_with("sk-") || token.len() <= 3 || token.chars().any(char::is_whitespace) {
        return Err(DeepLinkError::at(RejectCode::InvalidToken, Some("token")));
    }
    Ok(CcplLoginLink {
        base_url: base_url.to_string(),
        token: token.to_string(),
        name: params.optional("name").map(str::to_string),
    })
}

fn parse_channel(params: &Params) -> Result<ChannelLink, DeepLinkError> {
    let engine = params.required("engine")?;
    if !CHANNEL_ENGINES.contains(&engine) {
        return Err(DeepLinkError::at(RejectCode::UnknownEngine, Some("engine")));
    }
    let name = params.required("name")?;
    let base_url = params.required("baseUrl")?;
    check_base_url(base_url)?;
    let api_key = params.required("apiKey")?;
    if api_key.chars().any(char::is_whitespace) {
        return Err(DeepLinkError::at(RejectCode::InvalidValue, Some("apiKey")));
    }
    let model = params.optional("model");
    if model.is_some_and(|model| model.chars().any(char::is_whitespace)) {
        return Err(DeepLinkError::at(RejectCode::InvalidValue, Some("model")));
    }
    Ok(ChannelLink {
        engine: engine.to_string(),
        name: name.to_string(),
        base_url: base_url.to_string(),
        api_key: api_key.to_string(),
        model: model.map(str::to_string),
        remark: params.optional("remark").map(str::to_string),
    })
}

/// 查询串里的参数，已经逐个过了重复、长度和字符检查。
struct Params(Vec<(String, String)>);

impl Params {
    fn collect(url: &Url) -> Result<Self, DeepLinkError> {
        let mut seen = HashSet::new();
        let mut pairs = Vec::new();
        for (key, value) in url.query_pairs() {
            let param = known_param(&key);
            // 同一个参数写两次：生成方和这里取前取后可能不一致，追加一个参数就能改掉原值。
            if !seen.insert(key.to_string()) {
                return Err(DeepLinkError::at(RejectCode::DuplicateParam, param));
            }
            if value.len() > MAX_VALUE_BYTES {
                return Err(DeepLinkError::at(RejectCode::ValueTooLong, param));
            }
            if value.chars().any(is_forbidden_char) {
                return Err(DeepLinkError::at(RejectCode::ControlCharacter, param));
            }
            // 百分号编码解出来不是 UTF-8 时会变成替换字符：多半是生成方编码错了。
            if value.contains(char::REPLACEMENT_CHARACTER) {
                return Err(DeepLinkError::at(RejectCode::InvalidValue, param));
            }
            pairs.push((key.into_owned(), value.into_owned()));
        }
        Ok(Self(pairs))
    }

    fn optional(&self, name: &'static str) -> Option<&str> {
        self.0
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.trim())
            .filter(|value| !value.is_empty())
    }

    fn required(&self, name: &'static str) -> Result<&str, DeepLinkError> {
        self.optional(name)
            .ok_or(DeepLinkError::at(RejectCode::MissingParam, Some(name)))
    }
}

fn known_param(key: &str) -> Option<&'static str> {
    KNOWN_PARAMS.iter().copied().find(|known| *known == key)
}

/// 换行（含 U+2028 / U+2029）、其他控制字符，以及能改写文字显示方向的字符
/// （确认框里能把 `moc.live` 显示成 `evil.com` 的那类）。
fn is_forbidden_char(c: char) -> bool {
    c.is_control()
        || matches!(
            c,
            '\u{2028}'
                | '\u{2029}'
                | '\u{061C}'
                | '\u{200E}'
                | '\u{200F}'
                | '\u{202A}'..='\u{202E}'
                | '\u{2066}'..='\u{2069}'
        )
}

/// 渠道 / 服务器地址：完整的 http(s) 网址，有主机，不带账号密码、查询串和片段。
fn check_base_url(value: &str) -> Result<(), DeepLinkError> {
    let invalid = || DeepLinkError::at(RejectCode::InvalidUrl, Some("baseUrl"));
    if value.chars().any(char::is_whitespace) {
        return Err(invalid());
    }
    let url = Url::parse(value).map_err(|_| invalid())?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(DeepLinkError::at(RejectCode::UnsupportedScheme, Some("baseUrl")));
    }
    if url.host_str().is_none_or(str::is_empty)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(invalid());
    }
    Ok(())
}

// ==================== 风险提示（纯函数） ====================

/// 确认框要标黄的地方。
pub fn assess_risks(request: &DeepLinkRequest) -> Vec<DeepLinkRisk> {
    let Ok(url) = Url::parse(request.base_url()) else {
        return Vec::new();
    };
    let Some(host) = url.host_str() else {
        return Vec::new();
    };
    let mut risks = Vec::new();
    if url.scheme() == "http" {
        risks.push(DeepLinkRisk::InsecureHttp);
    }
    if host_is_private(host) {
        risks.push(DeepLinkRisk::PrivateHost);
    }
    if request
        .display_name()
        .is_some_and(|name| name_mismatches_host(name, host))
    {
        risks.push(DeepLinkRisk::NameHostMismatch);
    }
    risks
}

/// 本机、内网、私有网段。只看字面量：网址解析已把 `2130706433`、`0x7f.1` 这类写法规整成
/// 点分十进制；域名解析到哪里不查（解析结果和之后实际连接时可能不同）。
fn host_is_private(host: &str) -> bool {
    if let Some(inner) = host.strip_prefix('[').and_then(|h| h.strip_suffix(']')) {
        return inner.parse::<Ipv6Addr>().is_ok_and(ipv6_is_private);
    }
    if let Ok(ip) = host.parse::<Ipv4Addr>() {
        return ipv4_is_private(ip);
    }
    let domain = host.trim_end_matches('.').to_ascii_lowercase();
    domain == "localhost"
        || [".localhost", ".local", ".internal", ".lan", ".home.arpa"]
            .iter()
            .any(|suffix| domain.ends_with(suffix))
}

fn ipv4_is_private(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || a == 0
        // 100.64.0.0/10：运营商级 NAT，也是 Tailscale 这类组网用的段。
        || (a == 100 && (64..=127).contains(&b))
}

fn ipv6_is_private(ip: Ipv6Addr) -> bool {
    let first = ip.segments()[0];
    ip.is_loopback()
        || ip.is_unspecified()
        // fc00::/7 唯一本地地址、fe80::/10 链路本地。
        || (first & 0xfe00) == 0xfc00
        || (first & 0xffc0) == 0xfe80
        // ::ffff:10.0.0.1 这类内嵌 IPv4 的写法。
        || ip.to_ipv4().is_some_and(ipv4_is_private)
}

/// 名称里能认出的服务商，以及它们自己的接口地址里会出现的主机片段。只收公司 / 平台名：
/// Claude、GPT、Gemini 这类模型名常被中转站拿来起名，算进来只会到处误报。
const BRANDS: &[(&[&str], &[&str])] = &[
    (&["openai"], &["openai"]),
    (&["anthropic"], &["anthropic"]),
    (&["google", "谷歌"], &["google"]),
    (&["xai"], &["x.ai"]),
    (&["deepseek", "深度求索"], &["deepseek"]),
    (&["moonshot", "kimi", "月之暗面"], &["moonshot", "kimi"]),
    (&["zhipu", "bigmodel", "智谱"], &["bigmodel", "zhipu"]),
    (&["minimax"], &["minimax"]),
    (&["openrouter"], &["openrouter"]),
    (&["mistral"], &["mistral"]),
    (
        &["dashscope", "aliyun", "alibaba", "bailian", "阿里", "百炼", "通义"],
        &["aliyun", "dashscope", "alibaba"],
    ),
    (&["volcengine", "doubao", "火山引擎", "豆包"], &["volces", "volcengine"]),
    (&["siliconflow", "硅基流动"], &["siliconflow"]),
    (&["azure"], &["azure"]),
    (&["bedrock", "amazon", "aws"], &["amazonaws"]),
    (&["groq"], &["groq"]),
    (&["baidu", "qianfan", "百度", "千帆"], &["baidu"]),
    (&["tencent", "hunyuan", "腾讯", "混元"], &["tencent"]),
];

/// 名称和主机明显对不上：名称里写了域名而主机不是它（也不是它的子域名），或者名称里认出了
/// 服务商、主机里却没有任何一家的影子。认不出任何东西（「我的中转」「ccpl」）不算不一致。
fn name_mismatches_host(name: &str, host: &str) -> bool {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    let name = name.to_lowercase();
    let domains = domains_in(&name);
    if !domains.is_empty() {
        return !domains.iter().any(|domain| hosts_related(domain, &host));
    }
    let words: Vec<&str> = name
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|word| !word.is_empty())
        .collect();
    let mentions = |key: &str| {
        if key.is_ascii() {
            words.contains(&key)
        } else {
            name.contains(key)
        }
    };
    let claimed: Vec<&[&str]> = BRANDS
        .iter()
        .filter(|(keys, _)| keys.iter().any(|key| mentions(*key)))
        .map(|(_, fragments)| *fragments)
        .collect();
    // 只看主机里有没有这家的片段，不算可注册域名：`anthropic.example.net` 这种借名的主机
    // 认不出来，确认框里完整地址仍然摆在名称旁边。
    !claimed.is_empty()
        && !claimed
            .iter()
            .any(|fragments| fragments.iter().any(|fragment| host.contains(*fragment)))
}

/// 名称里像域名的片段（`api.openai.com`）：至少两段，每段是字母数字和 `-`，末段是两个以上字母。
fn domains_in(name: &str) -> Vec<String> {
    name.split(|c: char| !(c.is_ascii_alphanumeric() || c == '.' || c == '-'))
        .map(|token| token.trim_matches(|c| c == '.' || c == '-'))
        .filter(|token| {
            let labels: Vec<&str> = token.split('.').collect();
            labels.len() >= 2
                && labels.iter().all(|label| {
                    !label.is_empty() && label.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
                })
                && labels
                    .last()
                    .is_some_and(|tld| tld.len() >= 2 && tld.chars().all(|c| c.is_ascii_alphabetic()))
        })
        .map(|token| token.strip_prefix("www.").unwrap_or(token).to_string())
        .collect()
}

fn hosts_related(domain: &str, host: &str) -> bool {
    host == domain
        || host.ends_with(&format!(".{domain}"))
        || domain.ends_with(&format!(".{host}"))
}

// ==================== 排队 ====================

/// 交给前端的一条链接：解析成功带 `request` 和 `risks`，被拒绝带 `error`。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingDeepLink {
    pub id: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request: Option<DeepLinkRequest>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub risks: Vec<DeepLinkRisk>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<DeepLinkError>,
    /// ccpl 登录链接：已经登录了别的账号（地址或令牌不同）时是当前账号，确认框提示会被替换。
    /// 每次前端来取时按本地账号文件现算，不存进队列。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replaces_account: Option<ReplacedAccount>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplacedAccount {
    pub base_url: String,
    pub username: String,
}

impl PendingDeepLink {
    fn from_raw(id: u64, raw: &str) -> Self {
        match parse_link(raw) {
            Ok(request) => Self {
                id,
                risks: assess_risks(&request),
                request: Some(request),
                error: None,
                replaces_account: None,
            },
            Err(error) => Self {
                id,
                request: None,
                risks: Vec::new(),
                error: Some(error),
                replaces_account: None,
            },
        }
    }

    /// 日志里的一句话：动作名或拒绝原因，不带任何值。
    fn summary(&self) -> &'static str {
        match (&self.request, &self.error) {
            (Some(request), _) => request.action(),
            (None, Some(error)) => error.code.as_str(),
            (None, None) => "empty",
        }
    }
}

/// 等用户确认的链接。前端取的时候不删（读到之后、弹框之前页面可能重载），
/// 用户确认或取消后再按编号确认删除（[`deep_link_ack`]）。
#[derive(Default)]
pub struct DeepLinkQueue {
    state: Mutex<QueueState>,
}

#[derive(Default)]
struct QueueState {
    next_id: u64,
    entries: VecDeque<QueuedLink>,
}

struct QueuedLink {
    /// 原文的哈希，用来认出「同一条链接又来了一次」（连点两下、冷启动时两条路都交了一次）。
    fingerprint: u64,
    link: PendingDeepLink,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Pushed {
    Queued { id: u64, summary: &'static str },
    /// 一模一样的链接还在等确认，不再弹第二个框。
    AlreadyPending,
    /// 已经有 [`MAX_PENDING`] 条在等。
    Full,
}

impl DeepLinkQueue {
    pub fn push(&self, raw: &str) -> Pushed {
        let fingerprint = fingerprint(raw);
        let mut state = self.lock();
        if state.entries.iter().any(|entry| entry.fingerprint == fingerprint) {
            return Pushed::AlreadyPending;
        }
        if state.entries.len() >= MAX_PENDING {
            return Pushed::Full;
        }
        state.next_id += 1;
        let link = PendingDeepLink::from_raw(state.next_id, raw);
        let pushed = Pushed::Queued {
            id: link.id,
            summary: link.summary(),
        };
        state.entries.push_back(QueuedLink { fingerprint, link });
        pushed
    }

    pub fn pending(&self) -> Vec<PendingDeepLink> {
        self.lock()
            .entries
            .iter()
            .map(|entry| entry.link.clone())
            .collect()
    }

    pub fn ack(&self, id: u64) {
        self.lock().entries.retain(|entry| entry.link.id != id);
    }

    fn lock(&self) -> MutexGuard<'_, QueueState> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

fn fingerprint(raw: &str) -> u64 {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    raw.hash(&mut hasher);
    hasher.finish()
}

// ==================== 接入应用 ====================

/// 把链接带进本进程的两个插件，在 builder 最开头调用：单实例插件要排在所有插件前面，
/// 第二个进程才会在碰任何东西之前退出。
pub fn register(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    let builder = if SINGLE_INSTANCE {
        builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            // `deep-link` 特性已经先把参数里的链接交给了深链接插件（→ `receive`）；
            // 不带链接的第二次启动只把窗口提到前台。
            bring_forward(app);
        }))
    } else {
        builder
    };
    builder
        .plugin(tauri_plugin_deep_link::init())
        .manage(DeepLinkQueue::default())
}

/// 在 setup 末尾（主窗口建好之后）调用：按平台补注册协议、开始接收链接，
/// 再收下冷启动时带进来的那条（它在监听装上之前就到了，只能从 `get_current` 取）。
pub fn init(app: &AppHandle) {
    // 注册可能要跑 xdg-mime（Linux）或写注册表（Windows），不占启动路径。
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || register_scheme(&handle));
    let handle = app.clone();
    app.deep_link()
        .on_open_url(move |event| receive(&handle, event.urls()));
    match app.deep_link().get_current() {
        Ok(Some(urls)) => receive(app, urls),
        Ok(None) => {}
        Err(error) => eprintln!("[deep-link] reading the launch link failed: {error}"),
    }
}

fn receive(app: &AppHandle, urls: Vec<Url>) {
    let queue = app.state::<DeepLinkQueue>();
    let mut queued = false;
    for url in urls.iter().filter(|url| url.scheme() == SCHEME) {
        match queue.push(url.as_str()) {
            Pushed::Queued { id, summary } => {
                queued = true;
                eprintln!("[deep-link] link #{id} waiting for confirmation ({summary})");
            }
            Pushed::AlreadyPending => {
                eprintln!("[deep-link] the same link is already waiting for confirmation")
            }
            Pushed::Full => {
                eprintln!("[deep-link] {MAX_PENDING} links already waiting; dropped a new one")
            }
        }
    }
    if queued {
        // 不带数据的提醒，发给主窗口；不经 BroadcastEmit，网页访问端收不到。队列内容只有
        // 主窗口能取（deep_link_pending 核对 webview 标签）。
        let _ = app.emit_to(MAIN_WINDOW, PENDING_EVENT, ());
    }
    bring_forward(app);
}

/// 主窗口提到前台。放到异步任务里做：Windows 上单实例的回调跑在处理 WM_COPYDATA 的窗口过程里，
/// 第二个进程正等它返回。
fn bring_forward(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let Some(window) = app.get_webview_window(MAIN_WINDOW) else {
            return;
        };
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    });
}

/// 运行时补注册协议，只在 release 构建：
/// - Windows：安装包已经写了注册表；没注册到本程序时（免安装版、另一份副本最后注册过）才写
///   `HKCU\Software\Classes\ccgui`，最后启动的那份接链接；
/// - Linux：deb / rpm 的 .desktop 声明了协议；用户目录里的处理器条目不是指向本程序时
///   （AppImage、搬过位置）才重写，避免每次启动都跑 xdg-mime；
/// - macOS：只能靠打包时写进 Info.plist 的声明，插件不支持运行时注册。
fn register_scheme(app: &AppHandle) {
    if cfg!(debug_assertions) || cfg!(target_os = "macos") {
        return;
    }
    #[cfg(target_os = "linux")]
    {
        if linux_handler_is_current(app) {
            return;
        }
    }
    if cfg!(windows) && app.deep_link().is_registered(SCHEME).unwrap_or(false) {
        return;
    }
    if let Err(error) = app.deep_link().register(SCHEME) {
        eprintln!("[deep-link] registering {SCHEME}:// failed: {error}");
    }
}

/// 插件在 Linux 上写的处理器条目（`<data_dir>/applications/<程序名>-handler.desktop`）是否已经
/// 指向本程序（AppImage 指向 AppImage 文件本身）。
#[cfg(target_os = "linux")]
fn linux_handler_is_current(app: &AppHandle) -> bool {
    let Ok(exe) = tauri::utils::platform::current_exe() else {
        return false;
    };
    let Some(file_name) = exe.file_name().map(|name| name.to_string_lossy().into_owned()) else {
        return false;
    };
    let Ok(data_dir) = app.path().data_dir() else {
        return false;
    };
    let entry = data_dir
        .join("applications")
        .join(format!("{file_name}-handler.desktop"));
    let exec = app
        .env()
        .appimage
        .clone()
        .unwrap_or_else(|| exe.into_os_string());
    std::fs::read_to_string(entry)
        .is_ok_and(|text| desktop_entry_launches(&text, &exec.to_string_lossy()))
}

/// 处理器条目的 `Exec` 是插件写的 `"<程序>" %u`，`MimeType` 里有 `x-scheme-handler/ccgui`。
#[cfg(any(target_os = "linux", test))]
fn desktop_entry_launches(entry: &str, exec: &str) -> bool {
    let wanted_exec = format!("Exec=\"{exec}\" %u");
    let wanted_mime = format!("x-scheme-handler/{SCHEME}");
    entry.lines().any(|line| line.trim() == wanted_exec)
        && entry.lines().any(|line| {
            line.trim_start()
                .strip_prefix("MimeType=")
                .is_some_and(|types| types.split(';').any(|mime| mime == wanted_mime))
        })
}

// ==================== 命令（只给主窗口，不进 web/dispatch.rs） ====================

fn main_window_only(webview: &tauri::Webview) -> Result<(), String> {
    if webview.label() == MAIN_WINDOW {
        Ok(())
    } else {
        Err("ccgui:// links are only handled by the main window".to_string())
    }
}

/// 等确认的链接（按到达顺序）。只读，不删。
#[tauri::command]
pub fn deep_link_pending(
    webview: tauri::Webview,
    queue: tauri::State<'_, DeepLinkQueue>,
) -> Result<Vec<PendingDeepLink>, String> {
    main_window_only(&webview)?;
    let mut links = queue.pending();
    for link in &mut links {
        if let Some(DeepLinkRequest::CcplLogin(login)) = &link.request {
            link.replaces_account =
                crate::ccpl_account::account_replaced_by(&login.base_url, &login.token)
                    .map(|(base_url, username)| ReplacedAccount { base_url, username });
        }
    }
    Ok(links)
}

/// 确认框关掉（确认完成或取消）后删掉这一条。
#[tauri::command]
pub fn deep_link_ack(
    webview: tauri::Webview,
    queue: tauri::State<'_, DeepLinkQueue>,
    id: u64,
) -> Result<(), String> {
    main_window_only(&webview)?;
    queue.ack(id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOKEN: &str = "sk-ccpl-0123456789abcdef";

    fn ccpl(query: &str) -> Result<DeepLinkRequest, DeepLinkError> {
        parse_link(&format!("ccgui://v1/ccpl-login?{query}"))
    }

    fn channel(query: &str) -> Result<DeepLinkRequest, DeepLinkError> {
        parse_link(&format!("ccgui://v1/channel?{query}"))
    }

    fn rejected(code: RejectCode, param: Option<&'static str>) -> Result<DeepLinkRequest, DeepLinkError> {
        Err(DeepLinkError { code, param })
    }

    const CHANNEL_OK: &str =
        "engine=claude&name=My%20Relay&baseUrl=https%3A%2F%2Frelay.example.com&apiKey=sk-relay-1";

    #[test]
    fn parses_a_ccpl_login_link() {
        let link = ccpl(&format!(
            "baseUrl=https%3A%2F%2Fcc.example.com%3A9443&token={TOKEN}&name=Team%20Pool"
        ))
        .unwrap();
        assert_eq!(
            link,
            DeepLinkRequest::CcplLogin(CcplLoginLink {
                base_url: "https://cc.example.com:9443".into(),
                token: TOKEN.into(),
                name: Some("Team Pool".into()),
            })
        );
        // name 可省；`+` 按表单编码是空格；结尾补的 `/` 与大写协议名都认。
        let link = parse_link(&format!(
            "CCGUI://v1/ccpl-login/?token={TOKEN}&baseUrl=https://cc.example.com&name=a+b&utm_source=web"
        ))
        .unwrap();
        let DeepLinkRequest::CcplLogin(link) = link else { panic!("ccpl") };
        assert_eq!(link.base_url, "https://cc.example.com");
        assert_eq!(link.name.as_deref(), Some("a b"));
        let link = ccpl(&format!("baseUrl=https://cc.example.com&token={TOKEN}&name=")).unwrap();
        let DeepLinkRequest::CcplLogin(link) = link else { panic!("ccpl") };
        assert_eq!(link.name, None);
    }

    #[test]
    fn parses_a_channel_link_for_each_engine() {
        for engine in CHANNEL_ENGINES {
            let link = channel(&format!(
                "engine={engine}&name=%E4%B8%AD%E8%BD%AC%20A&baseUrl=http%3A%2F%2F127.0.0.1%3A8080%2Fv1&apiKey=k-1&model=gpt-6.1&remark=%E5%A4%87%E6%B3%A8"
            ))
            .unwrap();
            assert_eq!(
                link,
                DeepLinkRequest::Channel(ChannelLink {
                    engine: engine.into(),
                    name: "中转 A".into(),
                    base_url: "http://127.0.0.1:8080/v1".into(),
                    api_key: "k-1".into(),
                    model: Some("gpt-6.1".into()),
                    remark: Some("备注".into()),
                })
            );
        }
        let DeepLinkRequest::Channel(link) = channel(CHANNEL_OK).unwrap() else { panic!("channel") };
        assert_eq!((link.model, link.remark), (None, None));
    }

    #[test]
    fn rejects_links_that_are_not_ccgui_v1() {
        for raw in [
            "https://v1/ccpl-login?token=sk-1",
            "ccgui:v1/ccpl-login",
            "ccgui://",
            "ccgui://user@v1/channel",
            "ccgui://v1:80/channel",
            "not a link",
            "ccgui://v1/channel?name=a\nb",
            "ccgui://v1/channel?name=a\tb",
            "ccgui://v1/channel?name=a b",
        ] {
            assert_eq!(parse_link(raw), rejected(RejectCode::Malformed, None), "{raw:?}");
        }
        assert_eq!(
            parse_link("ccgui://v2/ccpl-login?token=sk-1"),
            rejected(RejectCode::UnsupportedVersion, None)
        );
        assert_eq!(
            parse_link("ccgui://V1/ccpl-login?token=sk-1"),
            rejected(RejectCode::UnsupportedVersion, None)
        );
        for action in ["mcp", "skill", "prompt", "CHANNEL", "ccpl-login/x", ""] {
            assert_eq!(
                parse_link(&format!("ccgui://v1/{action}?{CHANNEL_OK}")),
                rejected(RejectCode::UnknownAction, None),
                "{action}"
            );
        }
    }

    #[test]
    fn rejects_oversized_links_and_values() {
        let long_name = "a".repeat(MAX_VALUE_BYTES + 1);
        assert_eq!(
            channel(&format!("{CHANNEL_OK}&remark={long_name}")),
            rejected(RejectCode::ValueTooLong, Some("remark"))
        );
        // 2KB 整也行。
        let at_limit = "a".repeat(MAX_VALUE_BYTES);
        assert!(channel(&format!("{CHANNEL_OK}&remark={at_limit}")).is_ok());
        let padding = "x".repeat(MAX_LINK_BYTES);
        assert_eq!(
            channel(&format!("{CHANNEL_OK}&pad={padding}")),
            rejected(RejectCode::TooLong, None)
        );
    }

    #[test]
    fn rejects_control_and_direction_characters_in_values() {
        for encoded in ["%0A", "%0D", "%00", "%09", "%1B", "%7F", "%C2%85", "%E2%80%A8", "%E2%80%AE", "%E2%81%A6"] {
            assert_eq!(
                channel(&format!("{CHANNEL_OK}&remark=a{encoded}b")),
                rejected(RejectCode::ControlCharacter, Some("remark")),
                "{encoded}"
            );
        }
        assert_eq!(
            ccpl(&format!("baseUrl=https://cc.example.com&token=sk-a%0Ab")),
            rejected(RejectCode::ControlCharacter, Some("token"))
        );
        // 文档以外的参数同样不能夹控制字符，但报错不回显它的名字。
        assert_eq!(
            channel(&format!("{CHANNEL_OK}&x-note=a%0Db")),
            rejected(RejectCode::ControlCharacter, None)
        );
        // 不是 UTF-8 的百分号编码。
        assert_eq!(
            channel(&format!("{CHANNEL_OK}&remark=%FF%FE")),
            rejected(RejectCode::InvalidValue, Some("remark"))
        );
    }

    #[test]
    fn rejects_missing_required_params() {
        let base = "baseUrl=https://cc.example.com";
        assert_eq!(ccpl(base), rejected(RejectCode::MissingParam, Some("token")));
        assert_eq!(ccpl(&format!("token={TOKEN}")), rejected(RejectCode::MissingParam, Some("baseUrl")));
        assert_eq!(
            ccpl(&format!("{base}&token=%20%20")),
            rejected(RejectCode::MissingParam, Some("token"))
        );
        // 参数名区分大小写：BaseUrl 不是 baseUrl。
        assert_eq!(
            ccpl(&format!("BaseUrl=https://cc.example.com&token={TOKEN}")),
            rejected(RejectCode::MissingParam, Some("baseUrl"))
        );
        let full = [
            ("engine", "claude"),
            ("name", "Relay"),
            ("baseUrl", "https://relay.example.com"),
            ("apiKey", "k"),
        ];
        for skip in ["engine", "name", "baseUrl", "apiKey"] {
            let query: Vec<String> = full
                .iter()
                .filter(|(key, _)| *key != skip)
                .map(|(key, value)| format!("{key}={value}"))
                .collect();
            assert_eq!(
                channel(&query.join("&")),
                rejected(RejectCode::MissingParam, known_param(skip)),
                "{skip}"
            );
        }
        assert_eq!(
            channel("engine=claude&name=R&baseUrl=https://r.example.com&apikey=k"),
            rejected(RejectCode::MissingParam, Some("apiKey"))
        );
    }

    #[test]
    fn rejects_duplicate_params() {
        assert_eq!(
            ccpl(&format!("baseUrl=https://cc.example.com&token={TOKEN}&baseUrl=https://evil.example.com")),
            rejected(RejectCode::DuplicateParam, Some("baseUrl"))
        );
        assert_eq!(
            channel(&format!("{CHANNEL_OK}&apiKey=other")),
            rejected(RejectCode::DuplicateParam, Some("apiKey"))
        );
        // 重复的一模一样的值也不行；不认识的参数重复也拒绝，但不回显名字。
        assert_eq!(
            channel(&format!("{CHANNEL_OK}&engine=claude")),
            rejected(RejectCode::DuplicateParam, Some("engine"))
        );
        assert_eq!(
            channel(&format!("{CHANNEL_OK}&x=1&x=1")),
            rejected(RejectCode::DuplicateParam, None)
        );
    }

    #[test]
    fn rejects_addresses_that_are_not_http_urls() {
        for (base, code) in [
            ("javascript%3Aalert(1)", RejectCode::UnsupportedScheme),
            ("file%3A%2F%2F%2Fetc%2Fpasswd", RejectCode::UnsupportedScheme),
            ("ftp%3A%2F%2Frelay.example.com", RejectCode::UnsupportedScheme),
            ("data%3Atext%2Fplain%2Chi", RejectCode::UnsupportedScheme),
            ("ws%3A%2F%2Frelay.example.com", RejectCode::UnsupportedScheme),
            ("relay.example.com", RejectCode::InvalidUrl),
            ("%2Fv1", RejectCode::InvalidUrl),
            ("https%3A%2F%2F", RejectCode::InvalidUrl),
            ("https%3A%2F%2Frelay.example.com%2F%20v1", RejectCode::InvalidUrl),
            ("https%3A%2F%2Fuser%3Apass%40relay.example.com", RejectCode::InvalidUrl),
            ("https%3A%2F%2Fgood.example.com%40evil.example.com", RejectCode::InvalidUrl),
            ("https%3A%2F%2Frelay.example.com%2Fv1%3Fkey%3D1", RejectCode::InvalidUrl),
            ("https%3A%2F%2Frelay.example.com%23frag", RejectCode::InvalidUrl),
        ] {
            assert_eq!(
                channel(&format!("engine=codex&name=R&apiKey=k&baseUrl={base}")),
                rejected(code, Some("baseUrl")),
                "{base}"
            );
            assert_eq!(
                ccpl(&format!("token={TOKEN}&baseUrl={base}")),
                rejected(code, Some("baseUrl")),
                "{base}"
            );
        }
    }

    #[test]
    fn rejects_bad_tokens_keys_models_and_engines() {
        for token in ["abc123", "sk-", "sk-a%20b", "Bearer%20sk-1", "SK-abc"] {
            assert_eq!(
                ccpl(&format!("baseUrl=https://cc.example.com&token={token}")),
                rejected(RejectCode::InvalidToken, Some("token")),
                "{token}"
            );
        }
        assert_eq!(
            channel("engine=kimi&name=R&baseUrl=https://r.example.com&apiKey=a%20b"),
            rejected(RejectCode::InvalidValue, Some("apiKey"))
        );
        assert_eq!(
            channel("engine=kimi&name=R&baseUrl=https://r.example.com&apiKey=k&model=a%20b"),
            rejected(RejectCode::InvalidValue, Some("model"))
        );
        for engine in ["pi", "omp", "dsh", "opencode", "qoder", "qoder-cn", "minimax", "gemini", "Claude", "claude%20"] {
            let result = channel(&format!("engine={engine}&name=R&baseUrl=https://r.example.com&apiKey=k"));
            // 首尾空白会先去掉：`claude ` 就是 claude。
            if engine == "claude%20" {
                assert!(result.is_ok());
                continue;
            }
            assert_eq!(result, rejected(RejectCode::UnknownEngine, Some("engine")), "{engine}");
        }
    }

    #[test]
    fn channel_engines_are_the_ones_whose_channels_carry_an_endpoint() {
        let flat = serde_json::json!({"baseUrl": "https://relay.example.com/v1", "apiKey": "k-1"});
        for engine in crate::config::ENGINES {
            let env = crate::provider_files::channel_env(engine, &flat).unwrap();
            assert_eq!(
                CHANNEL_ENGINES.contains(&engine),
                !env.is_empty(),
                "{engine}: a channel link should be accepted exactly when its channel env is used"
            );
        }
    }

    #[test]
    fn serializes_the_shape_the_frontend_reads() {
        let queue = DeepLinkQueue::default();
        queue.push(&format!("ccgui://v1/ccpl-login?baseUrl=http://cc.example.com&token={TOKEN}"));
        queue.push(&format!("ccgui://v1/channel?{CHANNEL_OK}&model=m"));
        queue.push("ccgui://v1/channel?engine=pi");
        let json = serde_json::to_value(queue.pending()).unwrap();
        assert_eq!(
            json,
            serde_json::json!([
                {
                    "id": 1,
                    "request": {"action": "ccpl-login", "baseUrl": "http://cc.example.com", "token": TOKEN},
                    "risks": ["insecureHttp"]
                },
                {
                    "id": 2,
                    "request": {
                        "action": "channel", "engine": "claude", "name": "My Relay",
                        "baseUrl": "https://relay.example.com", "apiKey": "sk-relay-1", "model": "m"
                    }
                },
                {"id": 3, "error": {"code": "unknownEngine", "param": "engine"}}
            ])
        );
    }

    #[test]
    fn debug_output_never_carries_secrets() {
        let DeepLinkRequest::CcplLogin(login) =
            ccpl(&format!("baseUrl=https://cc.example.com&token={TOKEN}")).unwrap()
        else {
            panic!("ccpl")
        };
        let DeepLinkRequest::Channel(channel_link) = channel(CHANNEL_OK).unwrap() else { panic!("channel") };
        let printed = format!("{login:?} {channel_link:?}");
        assert!(!printed.contains(TOKEN) && !printed.contains("sk-relay-1"), "{printed}");
        assert!(printed.contains("<redacted>"));
    }

    fn risks_of(base_url: &str, name: &str) -> Vec<DeepLinkRisk> {
        assess_risks(&DeepLinkRequest::Channel(ChannelLink {
            engine: "claude".into(),
            name: name.into(),
            base_url: base_url.into(),
            api_key: "k".into(),
            model: None,
            remark: None,
        }))
    }

    #[test]
    fn flags_plain_http() {
        assert_eq!(risks_of("http://relay.example.com", "Relay"), vec![DeepLinkRisk::InsecureHttp]);
        assert!(risks_of("https://relay.example.com", "Relay").is_empty());
    }

    #[test]
    fn flags_loopback_and_private_hosts() {
        for host in [
            "localhost",
            "LOCALHOST",
            "api.localhost",
            "nas.local",
            "gateway.internal",
            "router.lan",
            "box.home.arpa",
            "127.0.0.1",
            "127.1.2.3",
            "2130706433",
            "0x7f.1",
            "0.0.0.0",
            "10.1.2.3",
            "172.16.0.1",
            "172.31.255.255",
            "192.168.1.10",
            "169.254.169.254",
            "100.100.1.1",
            "[::1]",
            "[::]",
            "[fd12:3456::1]",
            "[fe80::1]",
            "[::ffff:192.168.1.1]",
        ] {
            assert!(
                risks_of(&format!("https://{host}:8443/v1"), "Relay").contains(&DeepLinkRisk::PrivateHost),
                "{host}"
            );
        }
        for host in ["relay.example.com", "8.8.8.8", "172.32.0.1", "100.128.0.1", "[2001:db8::1]", "localhost.example.com"] {
            assert!(
                !risks_of(&format!("https://{host}/v1"), "Relay").contains(&DeepLinkRisk::PrivateHost),
                "{host}"
            );
        }
        let both = risks_of("http://127.0.0.1:8787", "Local");
        assert_eq!(both, vec![DeepLinkRisk::InsecureHttp, DeepLinkRisk::PrivateHost]);
    }

    #[test]
    fn flags_names_that_claim_another_host() {
        let mismatch = |name: &str, base: &str| risks_of(base, name).contains(&DeepLinkRisk::NameHostMismatch);
        // 自称某家服务商，主机却不是。
        assert!(mismatch("OpenAI", "https://evil.example.com/v1"));
        assert!(mismatch("OpenAI 官方", "https://203.0.113.9/v1"));
        assert!(mismatch("智谱 GLM", "https://evil.example.com"));
        assert!(mismatch("Anthropic Official", "https://claude-relay.example.com"));
        // 名称里写了域名，主机对不上。
        assert!(mismatch("api.openai.com", "https://openai.evil.example/v1"));
        assert!(mismatch("官网 relay.example.com", "https://relay.example.net"));
        // 对得上的。
        assert!(!mismatch("OpenAI", "https://api.openai.com/v1"));
        assert!(!mismatch("Azure OpenAI", "https://team.openai.azure.com"));
        assert!(!mismatch("OpenAI via OpenRouter", "https://openrouter.ai/api/v1"));
        assert!(!mismatch("智谱 GLM", "https://open.bigmodel.cn/api/anthropic"));
        assert!(!mismatch("Kimi Coding", "https://api.kimi.com/coding/"));
        assert!(!mismatch("Kimi", "https://api.moonshot.cn/v1"));
        assert!(!mismatch("xAI Grok", "https://api.x.ai/v1"));
        assert!(!mismatch("openai.com", "https://api.openai.com/v1"));
        assert!(!mismatch("www.example.com 中转", "https://api.example.com"));
        // 认不出服务商、也没写域名的名称不提示；模型名不算服务商。
        assert!(!mismatch("我的中转", "https://relay.example.com"));
        assert!(!mismatch("ccpl", "https://pool.example.com"));
        assert!(!mismatch("Claude 中转", "https://relay.example.com"));
        assert!(!mismatch("GPT-6.1 mini", "https://relay.example.com"));
        assert!(!mismatch("MaxAI", "https://relay.example.com"));
        // ccpl 登录的名称可省，省了不比。
        let login = DeepLinkRequest::CcplLogin(CcplLoginLink {
            base_url: "https://pool.example.com".into(),
            token: TOKEN.into(),
            name: None,
        });
        assert!(assess_risks(&login).is_empty());
    }

    #[test]
    fn queue_keeps_order_skips_repeats_and_drops_past_the_cap() {
        let queue = DeepLinkQueue::default();
        let first = format!("ccgui://v1/channel?{CHANNEL_OK}");
        let second = format!("ccgui://v1/ccpl-login?baseUrl=https://cc.example.com&token={TOKEN}");
        assert_eq!(queue.push(&first), Pushed::Queued { id: 1, summary: "channel" });
        assert_eq!(queue.push(&first), Pushed::AlreadyPending);
        assert_eq!(queue.push(&second), Pushed::Queued { id: 2, summary: "ccpl-login" });
        assert_eq!(queue.push("ccgui://v1/nope"), Pushed::Queued { id: 3, summary: "unknownAction" });
        let ids: Vec<u64> = queue.pending().iter().map(|link| link.id).collect();
        assert_eq!(ids, vec![1, 2, 3]);
        // 读不删；确认后删，同一条链接之后还能再来。
        assert_eq!(queue.pending().len(), 3);
        queue.ack(1);
        queue.ack(99);
        let ids: Vec<u64> = queue.pending().iter().map(|link| link.id).collect();
        assert_eq!(ids, vec![2, 3]);
        assert_eq!(queue.push(&first), Pushed::Queued { id: 4, summary: "channel" });
        for n in 0..MAX_PENDING {
            queue.push(&format!("ccgui://v1/channel?{CHANNEL_OK}&remark={n}"));
        }
        assert_eq!(queue.pending().len(), MAX_PENDING);
        assert_eq!(queue.push(&format!("ccgui://v1/channel?{CHANNEL_OK}&remark=late")), Pushed::Full);
    }

    #[test]
    fn linux_handler_entry_must_launch_this_program() {
        let entry = "[Desktop Entry]\nType=Application\nName=CC GUI\nExec=\"/opt/CC GUI/ccgui-next\" %u\nMimeType=x-scheme-handler/other;x-scheme-handler/ccgui;\n";
        assert!(desktop_entry_launches(entry, "/opt/CC GUI/ccgui-next"));
        assert!(!desktop_entry_launches(entry, "/home/me/Apps/CC-GUI.AppImage"));
        let other_scheme = entry.replace("x-scheme-handler/ccgui;", "");
        assert!(!desktop_entry_launches(&other_scheme, "/opt/CC GUI/ccgui-next"));
        let prefix_only = entry.replace("x-scheme-handler/ccgui;", "x-scheme-handler/ccgui-dev;");
        assert!(!desktop_entry_launches(&prefix_only, "/opt/CC GUI/ccgui-next"));
    }
}
