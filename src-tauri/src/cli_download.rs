//! App-managed CLI installs (设置 → CLI 管理 → 下载) on Windows, macOS and
//! Linux: Claude Code, Codex, Grok, Antigravity, Qoder (international and
//! China editions) and CodeBuddy are fetched by the app itself — no Node.js,
//! no installer script, no terminal, no admin rights — so a user who does not
//! know where to paste an install command still gets a working CLI with one
//! click.
//!
//! Every build comes from its publisher's own release channel (the one the
//! official install script reads) and is checked against the digest that
//! channel publishes before anything is unpacked:
//!   - Claude Code, Codex and Grok publish their native builds as npm
//!     platform packages (`@anthropic-ai/claude-code-<os>-<cpu>`,
//!     `@openai/codex@<v>-<os>-<cpu>`, `@xai-official/grok-<os>-<cpu>`). The
//!     main package's `latest` manifest names this machine's build in its
//!     `optionalDependencies`; that tarball comes from registry.npmjs.org
//!     first (a release is there the moment it is published), then the
//!     npmmirror domestic mirror for machines that cannot reach it, checked
//!     against the manifest's `dist.integrity` (SHA-512, the same check
//!     `npm install` makes). Grok's program is Brotli-compressed inside.
//!   - Antigravity and Qoder publish a release manifest naming each
//!     platform's build with its SHA-512 / SHA-256; CodeBuddy publishes a
//!     `latest` version file and a `checksums.txt` (SHA-256) per release.
//!
//! Only the program files are unpacked into
//! `<app_home>/cli/<engine>/versions/<version>/`. A one-line `current` file
//! names the active version; the CLI resolver appends the directory of that
//! version's program to its well-known install dirs, after every other
//! location, so an install the user made keeps winning.
//!
//! An update unpacks beside the running version and only then flips
//! `current`: Windows cannot replace a running executable, and a chat still
//! running the old build must not break mid-turn. Old versions are removed
//! best effort; one still in use goes on the next update.
//!
//! Nothing here runs on a timer or at startup: the entry points are an
//! explicit install / update and the version probe the settings page already
//! makes when it opens.

use std::collections::HashSet;
use std::io::{BufReader, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::LazyLock;
use std::time::{Duration, Instant};

use base64::Engine as _;
use parking_lot::Mutex;
use serde_json::Value;
use sha2::{Digest, Sha256, Sha512};

/// Registries tried in order for the npm-published CLIs. The official
/// registry first: a release is there the moment it is published, while the
/// mirror trails it (sync lag, large platform tarballs syncing late), so
/// asking the mirror first could install — and report as newest — a version
/// that is already behind. The domestic mirror stays as the fallback for
/// machines that cannot reach registry.npmjs.org (mainland China without a
/// proxy).
pub(crate) const REGISTRIES: [&str; 2] = [
    "https://registry.npmjs.org",
    "https://registry.npmmirror.com",
];

/// Download hosts an npm manifest's tarball URL may name besides the registry
/// the manifest came from (npmmirror can serve tarballs from its CDN host).
const EXTRA_TARBALL_HOSTS: [&str; 1] = ["cdn.npmmirror.com"];

/// Antigravity's release feed — the one `antigravity.google/cli/install.sh`
/// and `install.ps1` read — and the storage host its builds are served from.
const AGY_RELEASES: &str = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app";
const AGY_DOWNLOAD_HOSTS: [&str; 1] = ["storage.googleapis.com"];
/// Qoder's release feeds, read by `qoder.com/install` and the China
/// edition's `static.qoder.com.cn/qoder-cli-cn/install.sh`.
const QODER_RELEASES: &str = "https://qoder-ide.oss-accelerate.aliyuncs.com/qodercli";
const QODER_CN_RELEASES: &str = "https://static.qoder.com.cn/qoder-cli-cn";
/// CodeBuddy's release directory, read by `copilot.tencent.com/cli/install.sh`.
const CODEBUDDY_RELEASES: &str =
    "https://acc-1258344699.cos.accelerate.myqcloud.com/@tencent-ai/codebuddy-code/releases";

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// Applies per read (and to waiting for headers), not to the whole transfer:
/// reqwest's blocking client times each operation separately.
const READ_TIMEOUT: Duration = Duration::from_secs(60);
/// Whole-request cap for the small metadata documents.
const METADATA_TIMEOUT: Duration = Duration::from_secs(20);
/// Hard stop for one build, however steadily it trickles in.
const DOWNLOAD_LIMIT: Duration = Duration::from_secs(30 * 60);
/// Version probe for the settings page's update badge, per request.
const LATEST_PROBE_TIMEOUT: Duration = Duration::from_secs(8);
const MAX_METADATA_BYTES: u64 = 4 * 1024 * 1024;
/// The builds are ~50–200 MB compressed and up to ~500 MB unpacked; anything
/// far past that is not the package that was asked for.
const MAX_TARBALL_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_UNPACKED_BYTES: u64 = 3 * 1024 * 1024 * 1024;
/// Progress events at most this often (plus one when the download ends).
const PROGRESS_INTERVAL: Duration = Duration::from_millis(250);

/// Engines the app can install itself.
const MANAGED_ENGINES: [&str; 7] = [
    "claude",
    "codex",
    "grok",
    "agy",
    "qoder",
    "qoder-cn",
    "codebuddy",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Os {
    Windows,
    MacOs,
    Linux,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Cpu {
    X64,
    Arm64,
}

/// The machine a build is for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Platform {
    os: Os,
    cpu: Cpu,
}

impl Platform {
    /// npm `<os>-<cpu>` suffix of the platform packages, e.g. `win32-x64`.
    fn npm_key(self) -> &'static str {
        match (self.os, self.cpu) {
            (Os::Windows, Cpu::X64) => "win32-x64",
            (Os::Windows, Cpu::Arm64) => "win32-arm64",
            (Os::MacOs, Cpu::X64) => "darwin-x64",
            (Os::MacOs, Cpu::Arm64) => "darwin-arm64",
            (Os::Linux, Cpu::X64) => "linux-x64",
            (Os::Linux, Cpu::Arm64) => "linux-arm64",
        }
    }

    /// Codex's vendor directory for this machine (its Linux builds are
    /// static musl binaries, so they run on glibc systems too).
    fn codex_triple(self) -> &'static str {
        match (self.os, self.cpu) {
            (Os::Windows, Cpu::X64) => "x86_64-pc-windows-msvc",
            (Os::Windows, Cpu::Arm64) => "aarch64-pc-windows-msvc",
            (Os::MacOs, Cpu::X64) => "x86_64-apple-darwin",
            (Os::MacOs, Cpu::Arm64) => "aarch64-apple-darwin",
            (Os::Linux, Cpu::X64) => "x86_64-unknown-linux-musl",
            (Os::Linux, Cpu::Arm64) => "aarch64-unknown-linux-musl",
        }
    }

    /// Go-style OS name the Antigravity and Qoder feeds use.
    fn go_os(self) -> &'static str {
        match self.os {
            Os::Windows => "windows",
            Os::MacOs => "darwin",
            Os::Linux => "linux",
        }
    }

    /// Go-style CPU name the Antigravity and Qoder feeds use.
    fn go_arch(self) -> &'static str {
        match self.cpu {
            Cpu::X64 => "amd64",
            Cpu::Arm64 => "arm64",
        }
    }

    fn exe(self) -> &'static str {
        if self.os == Os::Windows {
            ".exe"
        } else {
            ""
        }
    }
}

/// This machine, when the app can install CLIs on it. The app itself is a
/// glibc build on Linux, so the glibc builds are the ones that fit.
fn current_platform() -> Option<Platform> {
    let os = if cfg!(windows) {
        Os::Windows
    } else if cfg!(target_os = "macos") {
        Os::MacOs
    } else if cfg!(target_os = "linux") {
        Os::Linux
    } else {
        return None;
    };
    let cpu = match std::env::consts::ARCH {
        "x86_64" => Cpu::X64,
        "aarch64" => Cpu::Arm64,
        _ => return None,
    };
    Some(Platform { os, cpu })
}

/// Where one engine's builds are published.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Source {
    /// npm main package; its `latest` manifest names the platform builds.
    /// Asked of each of [`REGISTRIES`] in order.
    Npm { package: &'static str },
    /// Antigravity: `<releases>/manifests/<os>_<arch>.json` holds
    /// `{ version, url, sha512 }` (hex).
    AgyManifest { releases: &'static str },
    /// Qoder: `<releases>/channels/manifest.json` holds
    /// `{ latest, files: [{ os, arch, url, sha256 }] }`.
    QoderManifest { releases: &'static str },
    /// CodeBuddy: `<releases>/latest` holds the version, and
    /// `<releases>/download/<version>/checksums.txt` the SHA-256 of each
    /// `codebuddy-code_<Os>_<arch>.<ext>`.
    ChecksumList { releases: &'static str },
}

/// How the files of a downloaded build land in a version directory.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Unpack {
    /// This archive entry is the program; nothing else is kept.
    Program(String),
    /// This archive entry is the Brotli-compressed program (Grok's builds).
    BrotliProgram(String),
    /// Every file under this archive directory, keeping its layout: Codex's
    /// `package/vendor/<triple>/` (program, resources, bundled ripgrep — the
    /// program finds its siblings relative to itself), or the whole archive
    /// for `""` (CodeBuddy's program beside its `vendor/` tree).
    Tree(String),
}

/// How one engine is published and installed on one platform.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Dist {
    source: Source,
    /// The program, relative to an installed version's directory.
    program: String,
    unpack: Unpack,
    /// Product name for progress lines.
    name: &'static str,
}

fn dist_for(engine: &str, platform: Platform) -> Option<Dist> {
    let exe = platform.exe();
    let dist = match engine {
        "claude" => Dist {
            source: Source::Npm {
                package: "@anthropic-ai/claude-code",
            },
            program: format!("bin/claude{exe}"),
            unpack: Unpack::Program(format!("package/claude{exe}")),
            name: "Claude Code",
        },
        "codex" => Dist {
            source: Source::Npm {
                package: "@openai/codex",
            },
            program: format!("bin/codex{exe}"),
            unpack: Unpack::Tree(format!("package/vendor/{}", platform.codex_triple())),
            name: "Codex",
        },
        "grok" => Dist {
            source: Source::Npm {
                package: "@xai-official/grok",
            },
            program: format!("bin/grok{exe}"),
            unpack: Unpack::BrotliProgram(format!("package/bin/grok{exe}.br")),
            name: "Grok",
        },
        // Windows gets the program itself; macOS / Linux a tarball holding
        // it as `antigravity` (the official script installs it as `agy`).
        "agy" => Dist {
            source: Source::AgyManifest {
                releases: AGY_RELEASES,
            },
            program: format!("bin/agy{exe}"),
            unpack: Unpack::Program("antigravity".to_string()),
            name: "Antigravity CLI",
        },
        "qoder" => Dist {
            source: Source::QoderManifest {
                releases: QODER_RELEASES,
            },
            program: format!("bin/qodercli{exe}"),
            unpack: Unpack::Program(format!("qodercli{exe}")),
            name: "Qoder CLI",
        },
        "qoder-cn" => Dist {
            source: Source::QoderManifest {
                releases: QODER_CN_RELEASES,
            },
            program: format!("bin/qoderclicn{exe}"),
            unpack: Unpack::Program(format!("qoderclicn{exe}")),
            name: "Qoder CLI CN",
        },
        "codebuddy" => Dist {
            source: Source::ChecksumList {
                releases: CODEBUDDY_RELEASES,
            },
            program: format!("codebuddy{exe}"),
            unpack: Unpack::Tree(String::new()),
            name: "CodeBuddy Code",
        },
        _ => return None,
    };
    Some(dist)
}

impl Dist {
    /// Where an archive entry goes inside a version directory (None skips
    /// it), and whether it is Brotli-compressed.
    fn entry_target(&self, path: &Path) -> Option<(PathBuf, bool)> {
        let path = without_cur_dir(path);
        match &self.unpack {
            Unpack::Program(entry) => (path.as_path() == Path::new(entry.as_str()))
                .then(|| (PathBuf::from(&self.program), false)),
            Unpack::BrotliProgram(entry) => (path.as_path() == Path::new(entry.as_str()))
                .then(|| (PathBuf::from(&self.program), true)),
            Unpack::Tree(prefix) => path
                .strip_prefix(prefix.as_str())
                .ok()
                .filter(|rest| !rest.as_os_str().is_empty())
                .map(|rest| (rest.to_path_buf(), false)),
        }
    }
}

/// `./qodercli` → `qodercli`: some archives name their entries from `.`.
fn without_cur_dir(path: &Path) -> PathBuf {
    path.components()
        .filter(|component| !matches!(component, Component::CurDir))
        .collect()
}

/// Whether the app can install `engine` itself on this machine.
pub(crate) fn supported(engine: &str) -> bool {
    current_platform().is_some_and(|platform| dist_for(engine, platform).is_some())
}

/// Where the app keeps its copies of `engine`.
pub(crate) fn managed_root(engine: &str) -> PathBuf {
    crate::paths::app_home().join("cli").join(engine)
}

/// A release version (or a version directory name) usable as a directory
/// name: letters, digits and `.-+_` only, e.g. `2.1.337`, `0.175.0-win32-x64`.
fn safe_version(version: &str) -> Option<&str> {
    let version = version.trim();
    let ok = !version.is_empty()
        && version.len() <= 64
        && !version.starts_with('.')
        && version
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+' | '_'));
    ok.then_some(version)
}

/// The active version directory's name, from `<root>/current`.
fn current_dir_name(root: &Path) -> Option<String> {
    let text = std::fs::read_to_string(root.join("current")).ok()?;
    safe_version(&text).map(str::to_string)
}

fn managed_program_in(root: &Path, dist: &Dist) -> Option<PathBuf> {
    let name = current_dir_name(root)?;
    let program = root.join("versions").join(name).join(&dist.program);
    program.is_file().then_some(program)
}

/// Directories holding the programs of the CLIs the app installed, for the
/// CLI resolver.
pub(crate) fn managed_bin_dirs() -> Vec<PathBuf> {
    let Some(platform) = current_platform() else {
        return Vec::new();
    };
    MANAGED_ENGINES
        .iter()
        .filter_map(|engine| {
            let dist = dist_for(engine, platform)?;
            managed_program_in(&managed_root(engine), &dist)
        })
        .filter_map(|program| program.parent().map(Path::to_path_buf))
        .collect()
}

/// Whether `bin` (as resolved for spawning) is a copy the app installed.
pub(crate) fn is_managed(engine: &str, bin: &str) -> bool {
    path_is_within(Path::new(bin), &managed_root(engine))
}

/// Text comparison on purpose: both sides derive from app_home(), and
/// canonicalize would add Windows' `\\?\` prefix (and fails for a missing
/// file). Case-insensitive on Windows, like its file systems.
fn path_is_within(path: &Path, root: &Path) -> bool {
    let normalize = |p: &Path| {
        let text = p.to_string_lossy().replace('\\', "/");
        let text = text.trim_end_matches('/').to_string();
        if cfg!(windows) {
            text.to_lowercase()
        } else {
            text
        }
    };
    let (path, root) = (normalize(path), normalize(root));
    !root.is_empty()
        && path.len() > root.len()
        && path.starts_with(&root)
        && path.as_bytes()[root.len()] == b'/'
}

/// Progress of an install, for the live log and the progress readout.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Event {
    /// One step, already worded for the user.
    Line(String),
    /// Bytes downloaded so far; `total` when the server sent a length.
    Bytes { done: u64, total: Option<u64> },
}

/// The digest a release channel publishes for a build.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Checksum {
    Sha512(Vec<u8>),
    Sha256(Vec<u8>),
}

impl Checksum {
    fn algorithm(&self) -> &'static str {
        match self {
            Self::Sha512(_) => "SHA-512",
            Self::Sha256(_) => "SHA-256",
        }
    }
}

/// What one release channel says the newest build for this machine is.
#[derive(Debug)]
struct Release {
    version: String,
    url: reqwest::Url,
    checksum: Checksum,
}

fn http_client() -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(READ_TIMEOUT)
        .user_agent(concat!("ccgui-next/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("无法创建下载连接：{e}"))
}

fn get_body(client: &reqwest::blocking::Client, url: &str, accept: &str) -> Result<Vec<u8>, String> {
    let response = client
        .get(url)
        .header(reqwest::header::ACCEPT, accept)
        .timeout(METADATA_TIMEOUT)
        .send()
        .map_err(|e| format!("请求失败：{e}"))?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("返回 HTTP {}", status.as_u16()));
    }
    let mut body = Vec::new();
    response
        .take(MAX_METADATA_BYTES + 1)
        .read_to_end(&mut body)
        .map_err(|e| format!("读取失败：{e}"))?;
    if body.len() as u64 > MAX_METADATA_BYTES {
        return Err("返回的数据过大".to_string());
    }
    Ok(body)
}

fn get_json(client: &reqwest::blocking::Client, url: &str) -> Result<Value, String> {
    let body = get_body(client, url, "application/json")?;
    serde_json::from_slice(&body).map_err(|e| format!("返回的不是有效 JSON：{e}"))
}

fn get_text(client: &reqwest::blocking::Client, url: &str) -> Result<String, String> {
    let body = get_body(client, url, "text/plain, */*")?;
    String::from_utf8(body).map_err(|_| "返回的不是文本".to_string())
}

/// The platform build's npm name and exact version, from the main package's
/// `optionalDependencies`: a plain version (`"2.1.337"`, the
/// `<main>-<platform>` package) or an npm alias
/// (`"npm:@openai/codex@0.175.0-win32-x64"`). Builds of another package are
/// refused, so the metadata cannot point the install at something else.
fn platform_package(main: &str, optional: &Value, key: &str) -> Result<(String, String), String> {
    let name = format!("{main}-{key}");
    let spec = optional
        .get(&name)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("最新版没有 {key} 平台的程序"))?;
    let (package, version) = match spec.strip_prefix("npm:") {
        Some(alias) => {
            // The version follows the last '@'; a scoped name starts with one.
            let at = alias
                .rfind('@')
                .filter(|&index| index > 0)
                .ok_or_else(|| format!("无法识别的平台包：{spec}"))?;
            (alias[..at].to_string(), alias[at + 1..].to_string())
        }
        None => (name.clone(), spec.to_string()),
    };
    if package != main && package != name {
        return Err(format!("平台包指向了其他软件包：{package}"));
    }
    let version = safe_version(&version)
        .ok_or_else(|| format!("无法识别的版本号：{version}"))?
        .to_string();
    Ok((package, version))
}

/// The SHA-512 digest of an SRI `dist.integrity` (`sha512-<base64>`; the
/// field may list several hashes).
fn sha512_from_integrity(integrity: &str) -> Option<Vec<u8>> {
    integrity.split_whitespace().find_map(|part| {
        let encoded = part.strip_prefix("sha512-")?.split('?').next()?;
        let digest = base64::engine::general_purpose::STANDARD.decode(encoded).ok()?;
        (digest.len() == 64).then_some(digest)
    })
}

/// The bytes of a hex digest that is exactly `len` bytes long.
fn hex_bytes(text: &str, len: usize) -> Option<Vec<u8>> {
    let text = text.trim();
    if text.len() != len * 2 || !text.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    (0..len)
        .map(|index| u8::from_str_radix(&text[index * 2..index * 2 + 2], 16).ok())
        .collect()
}

/// A download URL must point back at the origin its metadata came from, or —
/// over https — at one of the channel's own download hosts.
fn check_download_url(origin: &str, url: &str, extra_hosts: &[&str]) -> Result<reqwest::Url, String> {
    let parsed = reqwest::Url::parse(url).map_err(|_| format!("下载地址无效：{url}"))?;
    let base = reqwest::Url::parse(origin).map_err(|_| format!("下载源地址无效：{origin}"))?;
    let same_origin = parsed.scheme() == base.scheme()
        && parsed.host_str() == base.host_str()
        && parsed.port_or_known_default() == base.port_or_known_default();
    let listed = parsed.scheme() == "https"
        && parsed
            .host_str()
            .is_some_and(|host| extra_hosts.contains(&host));
    if same_origin || listed {
        Ok(parsed)
    } else {
        Err(format!(
            "下载地址不在允许的来源内：{}",
            parsed.host_str().unwrap_or_default()
        ))
    }
}

/// The Antigravity feed's name for this machine, e.g. `darwin_arm64`.
fn agy_platform(platform: Platform) -> String {
    format!("{}_{}", platform.go_os(), platform.go_arch())
}

fn resolve_release(
    client: &reqwest::blocking::Client,
    origin: &str,
    dist: &Dist,
    platform: Platform,
) -> Result<Release, String> {
    match dist.source {
        Source::Npm { package } => resolve_npm(client, origin, package, platform),
        Source::AgyManifest { .. } => resolve_agy(client, origin, platform),
        Source::QoderManifest { .. } => resolve_qoder(client, origin, platform),
        Source::ChecksumList { .. } => resolve_checksum_list(client, origin, platform),
    }
}

fn resolve_npm(
    client: &reqwest::blocking::Client,
    registry: &str,
    package: &str,
    platform: Platform,
) -> Result<Release, String> {
    let latest = get_json(client, &format!("{registry}/{package}/latest"))?;
    let version = latest
        .get("version")
        .and_then(Value::as_str)
        .and_then(safe_version)
        .ok_or("最新版信息里没有版本号")?
        .to_string();
    let (build, build_version) = platform_package(
        package,
        latest.get("optionalDependencies").unwrap_or(&Value::Null),
        platform.npm_key(),
    )?;
    let manifest = get_json(client, &format!("{registry}/{build}/{build_version}"))?;
    let info = manifest.get("dist").ok_or("平台包信息里没有下载地址")?;
    let tarball = info
        .get("tarball")
        .and_then(Value::as_str)
        .ok_or("平台包信息里没有下载地址")?;
    let url = check_download_url(registry, tarball, &EXTRA_TARBALL_HOSTS)?;
    let sha512 = info
        .get("integrity")
        .and_then(Value::as_str)
        .and_then(sha512_from_integrity)
        .ok_or("平台包没有 SHA-512 校验值，不安装")?;
    Ok(Release {
        version,
        url,
        checksum: Checksum::Sha512(sha512),
    })
}

fn resolve_agy(
    client: &reqwest::blocking::Client,
    releases: &str,
    platform: Platform,
) -> Result<Release, String> {
    let manifest = get_json(
        client,
        &format!("{releases}/manifests/{}.json", agy_platform(platform)),
    )?;
    let version = manifest
        .get("version")
        .and_then(Value::as_str)
        .and_then(safe_version)
        .ok_or("发布信息里没有版本号")?
        .to_string();
    let url = manifest
        .get("url")
        .and_then(Value::as_str)
        .ok_or("发布信息里没有下载地址")?;
    let url = check_download_url(releases, url, &AGY_DOWNLOAD_HOSTS)?;
    let sha512 = manifest
        .get("sha512")
        .and_then(Value::as_str)
        .and_then(|hex| hex_bytes(hex, 64))
        .ok_or("发布信息没有 SHA-512 校验值，不安装")?;
    Ok(Release {
        version,
        url,
        checksum: Checksum::Sha512(sha512),
    })
}

/// Qoder lists a legacy Windows build (Node SEA) beside the standard one for
/// Windows versions the standard build no longer starts on.
fn is_legacy_qoder_build(file: &Value) -> bool {
    file.get("variant").and_then(Value::as_str) == Some("legacy")
        || file.get("runtime").and_then(Value::as_str) == Some("node-sea")
}

fn resolve_qoder(
    client: &reqwest::blocking::Client,
    releases: &str,
    platform: Platform,
) -> Result<Release, String> {
    let manifest = get_json(client, &format!("{releases}/channels/manifest.json"))?;
    let version = manifest
        .get("latest")
        .and_then(Value::as_str)
        .and_then(safe_version)
        .ok_or("发布信息里没有版本号")?
        .to_string();
    let files = manifest
        .get("files")
        .and_then(Value::as_array)
        .ok_or("发布信息里没有安装包列表")?;
    let (os, arch) = (platform.go_os(), platform.go_arch());
    let builds: Vec<&Value> = files
        .iter()
        .filter(|file| {
            file.get("os").and_then(Value::as_str) == Some(os)
                && file.get("arch").and_then(Value::as_str) == Some(arch)
        })
        .collect();
    let build = builds
        .iter()
        .find(|file| !is_legacy_qoder_build(file))
        .or_else(|| builds.first())
        .ok_or_else(|| format!("发布信息里没有 {os}/{arch} 的安装包"))?;
    let url = build
        .get("url")
        .and_then(Value::as_str)
        .ok_or("发布信息里没有下载地址")?;
    let url = check_download_url(releases, url, &[])?;
    let sha256 = build
        .get("sha256")
        .and_then(Value::as_str)
        .and_then(|hex| hex_bytes(hex, 32))
        .ok_or("安装包没有 SHA-256 校验值，不安装")?;
    Ok(Release {
        version,
        url,
        checksum: Checksum::Sha256(sha256),
    })
}

/// CodeBuddy's archive for this machine. Its Windows build is x86_64 only;
/// Windows on Arm runs it emulated, as the official installer does.
fn codebuddy_archive(platform: Platform) -> String {
    let os = match platform.os {
        Os::Windows => "Windows",
        Os::MacOs => "Darwin",
        Os::Linux => "Linux",
    };
    let arch = match (platform.os, platform.cpu) {
        (Os::Windows, _) | (_, Cpu::X64) => "x86_64",
        (_, Cpu::Arm64) => "arm64",
    };
    let ext = if platform.os == Os::Windows {
        "zip"
    } else {
        "tar.gz"
    };
    format!("codebuddy-code_{os}_{arch}.{ext}")
}

fn resolve_checksum_list(
    client: &reqwest::blocking::Client,
    releases: &str,
    platform: Platform,
) -> Result<Release, String> {
    let latest = get_text(client, &format!("{releases}/latest"))?;
    let version = safe_version(&latest)
        .ok_or("发布信息里没有版本号")?
        .to_string();
    let archive = codebuddy_archive(platform);
    let checksums = get_text(
        client,
        &format!("{releases}/download/{version}/checksums.txt"),
    )?;
    let sha256 = checksums
        .lines()
        .find_map(|line| {
            let mut fields = line.split_whitespace();
            let hash = fields.next()?;
            (fields.next()? == archive).then_some(hash)
        })
        .and_then(|hex| hex_bytes(hex, 32))
        .ok_or_else(|| format!("校验清单里没有 {archive}"))?;
    let url = check_download_url(
        releases,
        &format!("{releases}/download/{version}/{archive}"),
        &[],
    )?;
    Ok(Release {
        version,
        url,
        checksum: Checksum::Sha256(sha256),
    })
}

/// Streams a download through the digest its release channel published.
enum Hasher {
    Sha512(Sha512),
    Sha256(Sha256),
}

impl Hasher {
    fn new(checksum: &Checksum) -> Self {
        match checksum {
            Checksum::Sha512(_) => Self::Sha512(Sha512::new()),
            Checksum::Sha256(_) => Self::Sha256(Sha256::new()),
        }
    }

    fn update(&mut self, data: &[u8]) {
        match self {
            Self::Sha512(hasher) => hasher.update(data),
            Self::Sha256(hasher) => hasher.update(data),
        }
    }

    fn matches(self, checksum: &Checksum) -> bool {
        match (self, checksum) {
            (Self::Sha512(hasher), Checksum::Sha512(expected)) => {
                hasher.finalize().as_slice() == expected.as_slice()
            }
            (Self::Sha256(hasher), Checksum::Sha256(expected)) => {
                hasher.finalize().as_slice() == expected.as_slice()
            }
            _ => false,
        }
    }
}

/// Stream the build to `dest`, hashing as it goes; the file only counts
/// when its digest matches the release channel's record.
fn download(
    client: &reqwest::blocking::Client,
    release: &Release,
    dest: &Path,
    report: &mut dyn FnMut(Event),
) -> Result<(), String> {
    let mut response = client
        .get(release.url.clone())
        .send()
        .map_err(|e| format!("下载失败：{e}"))?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("下载失败：HTTP {}", status.as_u16()));
    }
    let total = response.content_length();
    if total.is_some_and(|total| total > MAX_TARBALL_BYTES) {
        return Err("安装包大小异常，已停止下载".to_string());
    }
    let mut file =
        std::fs::File::create(dest).map_err(|e| format!("无法写入 {}：{e}", dest.display()))?;
    let mut hasher = Hasher::new(&release.checksum);
    let mut buffer = vec![0u8; 256 * 1024];
    let mut done = 0u64;
    let started = Instant::now();
    let mut reported_at: Option<Instant> = None;
    loop {
        let read = response
            .read(&mut buffer)
            .map_err(|e| format!("下载中断：{e}"))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
        file.write_all(&buffer[..read])
            .map_err(|e| format!("无法写入 {}：{e}", dest.display()))?;
        done += read as u64;
        if done > MAX_TARBALL_BYTES {
            return Err("安装包大小异常，已停止下载".to_string());
        }
        if started.elapsed() > DOWNLOAD_LIMIT {
            return Err("下载超过 30 分钟仍未完成，已停止".to_string());
        }
        if reported_at.is_none_or(|at| at.elapsed() >= PROGRESS_INTERVAL) {
            report(Event::Bytes { done, total });
            reported_at = Some(Instant::now());
        }
    }
    file.flush()
        .map_err(|e| format!("无法写入 {}：{e}", dest.display()))?;
    drop(file);
    report(Event::Bytes { done, total });
    if total.is_some_and(|total| total != done) {
        return Err("下载不完整，请重试".to_string());
    }
    if !hasher.matches(&release.checksum) {
        return Err(format!(
            "安装包校验失败（{} 与发布记录不一致），已丢弃",
            release.checksum.algorithm()
        ));
    }
    Ok(())
}

/// What a downloaded build is, by the name it was published under.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Archive {
    TarGz,
    Zip,
    /// The download is the program itself (Antigravity on Windows).
    Plain,
}

fn archive_kind(url: &reqwest::Url) -> Archive {
    let path = url.path().to_ascii_lowercase();
    if path.ends_with(".tgz") || path.ends_with(".tar.gz") {
        Archive::TarGz
    } else if path.ends_with(".zip") {
        Archive::Zip
    } else {
        Archive::Plain
    }
}

/// Plain relative names only: no `..`, root, drive, `.`, or `:` (an NTFS
/// alternate data stream).
fn is_safe_relative(path: &Path) -> bool {
    let mut components = path.components().peekable();
    components.peek().is_some()
        && components.all(|component| match component {
            Component::Normal(name) => !name.to_string_lossy().contains(':'),
            _ => false,
        })
}

/// Unpack the program files of a downloaded build into `dest`. A path that
/// would leave `dest`, or a link, aborts the whole install rather than being
/// skipped: either means the package is not what it claims to be.
fn unpack(payload: &Path, archive: Archive, dist: &Dist, dest: &Path) -> Result<(), String> {
    match archive {
        Archive::TarGz => unpack_tar(payload, dist, dest)?,
        Archive::Zip => unpack_zip(payload, dist, dest)?,
        Archive::Plain => {
            let out = dest.join(&dist.program);
            if let Some(parent) = out.parent() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("无法创建 {}：{e}", parent.display()))?;
            }
            std::fs::copy(payload, &out).map_err(|e| format!("无法写入 {}：{e}", out.display()))?;
        }
    }
    let program = dest.join(&dist.program);
    if !program.is_file() {
        return Err(format!("安装包里没有 {}", dist.program));
    }
    // The program has to start even when its entry carried no exec bit
    // (Grok's is Brotli-compressed, so its tar mode is a plain file's).
    mark_executable(&program, Some(0o755));
    Ok(())
}

fn unpack_tar(tgz: &Path, dist: &Dist, dest: &Path) -> Result<(), String> {
    let broken = |e: std::io::Error| format!("安装包无法解压：{e}");
    let file = std::fs::File::open(tgz).map_err(broken)?;
    let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(BufReader::new(file)));
    let mut written = 0u64;
    for entry in archive.entries().map_err(broken)? {
        let mut entry = entry.map_err(broken)?;
        let path = entry.path().map_err(broken)?.into_owned();
        let Some((target, brotli)) = dist.entry_target(&path) else {
            continue;
        };
        if !is_safe_relative(&target) {
            return Err(format!("安装包里有不安全的路径：{}", path.display()));
        }
        let kind = entry.header().entry_type();
        if kind.is_dir() {
            continue;
        }
        if !kind.is_file() {
            return Err(format!("安装包里有不支持的文件类型：{}", path.display()));
        }
        let mode = entry.header().mode().ok();
        let out = dest.join(&target);
        written += write_entry(&mut entry, brotli, &out, written)?;
        if written > MAX_UNPACKED_BYTES {
            return Err("安装包解压后大小异常，已停止".to_string());
        }
        mark_executable(&out, mode);
    }
    Ok(())
}

fn unpack_zip(path: &Path, dist: &Dist, dest: &Path) -> Result<(), String> {
    let broken = |e: zip::result::ZipError| format!("安装包无法解压：{e}");
    let file = std::fs::File::open(path).map_err(|e| format!("安装包无法解压：{e}"))?;
    let mut archive = zip::ZipArchive::new(BufReader::new(file)).map_err(broken)?;
    let mut written = 0u64;
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).map_err(broken)?;
        let name = entry.name().to_string();
        // None for an absolute name or one that climbs out of the archive.
        let Some(relative) = entry.enclosed_name() else {
            return Err(format!("安装包里有不安全的路径：{name}"));
        };
        let Some((target, brotli)) = dist.entry_target(&relative) else {
            continue;
        };
        if !is_safe_relative(&target) {
            return Err(format!("安装包里有不安全的路径：{name}"));
        }
        if entry.is_dir() {
            continue;
        }
        if entry.is_symlink() {
            return Err(format!("安装包里有不支持的文件类型：{name}"));
        }
        let mode = entry.unix_mode();
        let out = dest.join(&target);
        written += write_entry(&mut entry, brotli, &out, written)?;
        if written > MAX_UNPACKED_BYTES {
            return Err("安装包解压后大小异常，已停止".to_string());
        }
        mark_executable(&out, mode);
    }
    Ok(())
}

/// Write one archive entry to `out` (Brotli-decoded when `brotli`), within
/// what is left of the unpacked-size budget after `written` bytes; returns
/// the bytes written.
fn write_entry(entry: &mut dyn Read, brotli: bool, out: &Path, written: u64) -> Result<u64, String> {
    if let Some(parent) = out.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("无法创建 {}：{e}", parent.display()))?;
    }
    let mut file =
        std::fs::File::create(out).map_err(|e| format!("无法写入 {}：{e}", out.display()))?;
    let budget = MAX_UNPACKED_BYTES.saturating_sub(written) + 1;
    let copied = if brotli {
        let mut decoder = brotli_decompressor::Decompressor::new(entry, 64 * 1024);
        std::io::copy(&mut Read::take(&mut decoder, budget), &mut file)
    } else {
        std::io::copy(&mut Read::take(entry, budget), &mut file)
    };
    copied.map_err(|e| format!("无法写入 {}：{e}", out.display()))
}

/// Keep the exec bit a tar entry had (unix); Windows has none to keep.
#[cfg(unix)]
fn mark_executable(path: &Path, mode: Option<u32>) {
    use std::os::unix::fs::PermissionsExt;
    if mode.is_some_and(|mode| mode & 0o111 != 0) {
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755));
    }
}

#[cfg(not(unix))]
fn mark_executable(_path: &Path, _mode: Option<u32>) {}

/// One install per managed root at a time: a second click while a download
/// runs must not unpack into the same versions directory.
static INSTALLING: LazyLock<Mutex<HashSet<PathBuf>>> = LazyLock::new(Default::default);

struct InstallLock(PathBuf);

impl InstallLock {
    fn acquire(root: &Path) -> Result<Self, String> {
        if INSTALLING.lock().insert(root.to_path_buf()) {
            Ok(Self(root.to_path_buf()))
        } else {
            Err("正在安装中，请等这一次完成".to_string())
        }
    }
}

impl Drop for InstallLock {
    fn drop(&mut self) {
        INSTALLING.lock().remove(&self.0);
    }
}

/// A downloaded and unpacked build that is not the active one yet: it sits
/// in its final `versions/<version>` directory, and only
/// [`Staged::commit`] points `current` at it. Dropping it uncommitted
/// removes the files.
pub(crate) struct Staged {
    pub(crate) version: String,
    /// The unpacked program, for the launch check before committing.
    pub(crate) program: PathBuf,
    root: PathBuf,
    /// The version directory; emptied once committed so Drop keeps it.
    dir: PathBuf,
    _lock: InstallLock,
}

impl Drop for Staged {
    fn drop(&mut self) {
        if !self.dir.as_os_str().is_empty() {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }
}

pub(crate) enum StageOutcome {
    /// The newest version is already the active one.
    UpToDate(String),
    Ready(Staged),
}

fn host_of(origin: &str) -> String {
    reqwest::Url::parse(origin)
        .ok()
        .and_then(|url| url.host_str().map(str::to_string))
        .unwrap_or_else(|| origin.to_string())
}

/// Where a channel's metadata is asked for, in order: the npm registries
/// (official, then mirror), or the publisher's own release server.
fn origins(source: Source) -> Vec<String> {
    match source {
        Source::Npm { .. } => REGISTRIES.iter().map(|registry| registry.to_string()).collect(),
        Source::AgyManifest { releases }
        | Source::QoderManifest { releases }
        | Source::ChecksumList { releases } => vec![releases.to_string()],
    }
}

/// Hosts `engine` is downloaded from, in the order they are tried — what the
/// install dialog lists as the download sources.
pub(crate) fn source_hosts(engine: &str) -> Vec<String> {
    let Some(dist) = current_platform().and_then(|platform| dist_for(engine, platform)) else {
        return Vec::new();
    };
    origins(dist.source)
        .iter()
        .map(|origin| host_of(origin))
        .collect()
}

/// Remove what an earlier install left behind: version trees that are not
/// the active one (superseded, or unpacked by an install that never
/// finished) and partial downloads. The install lock guarantees none of them
/// belongs to a live install; a tree an old chat still runs from fails to
/// delete and simply stays until the next time.
fn sweep_leftovers(root: &Path) {
    let current = current_dir_name(root);
    if let Ok(entries) = std::fs::read_dir(root.join("versions")) {
        for entry in entries.flatten() {
            if current.as_deref() != Some(&*entry.file_name().to_string_lossy()) {
                let _ = std::fs::remove_dir_all(entry.path());
            }
        }
    }
    let _ = std::fs::remove_dir_all(root.join("downloads"));
}

/// Download and unpack the newest build of `engine` beside the active one.
/// Blocking (network + disk): run it on a blocking thread.
pub(crate) fn stage(engine: &str, report: &mut dyn FnMut(Event)) -> Result<StageOutcome, String> {
    let platform = current_platform().ok_or("这台电脑不支持在应用内安装")?;
    let dist = dist_for(engine, platform).ok_or_else(|| format!("{engine} 不支持在应用内安装"))?;
    stage_from(
        &origins(dist.source),
        &managed_root(engine),
        &dist,
        platform,
        report,
    )
}

/// A directory name for `version` under `versions` that is free: the version
/// itself, or with a suffix when a tree of that name could not be removed.
fn free_version_dir(versions: &Path, version: &str) -> PathBuf {
    let plain = versions.join(version);
    if !plain.exists() || std::fs::remove_dir_all(&plain).is_ok() {
        return plain;
    }
    versions.join(format!(
        "{version}-{}",
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    ))
}

fn stage_from(
    origins: &[String],
    root: &Path,
    dist: &Dist,
    platform: Platform,
    report: &mut dyn FnMut(Event),
) -> Result<StageOutcome, String> {
    let lock = InstallLock::acquire(root)?;
    sweep_leftovers(root);
    let versions = root.join("versions");
    let downloads = root.join("downloads");
    for dir in [&versions, &downloads] {
        std::fs::create_dir_all(dir).map_err(|e| format!("无法创建 {}：{e}", dir.display()))?;
    }
    let client = http_client()?;
    let mut failures = Vec::new();
    for origin in origins {
        let host = host_of(origin);
        report(Event::Line(format!("正在从 {host} 查询 {} 的最新版本…", dist.name)));
        let release = match resolve_release(&client, origin, dist, platform) {
            Ok(release) => release,
            Err(error) => {
                report(Event::Line(format!("{host}：{error}")));
                failures.push(format!("{host}：{error}"));
                continue;
            }
        };
        if current_dir_name(root).as_deref() == Some(release.version.as_str())
            && managed_program_in(root, dist).is_some()
        {
            report(Event::Line(format!("已是最新版 {}", release.version)));
            return Ok(StageOutcome::UpToDate(release.version));
        }
        report(Event::Line(format!(
            "开始下载 {} {}（来源 {host}）",
            dist.name, release.version
        )));
        let payload = downloads.join(format!("{}.download", uuid::Uuid::new_v4().simple()));
        let archive = archive_kind(&release.url);
        let downloaded = download(&client, &release, &payload, report);
        let unpacked = downloaded.and_then(|()| {
            report(Event::Line("校验通过，正在解压…".to_string()));
            let dir = free_version_dir(&versions, &release.version);
            std::fs::create_dir_all(&dir)
                .map_err(|e| format!("无法创建 {}：{e}", dir.display()))?;
            match unpack(&payload, archive, dist, &dir) {
                Ok(()) => Ok(dir),
                Err(error) => {
                    let _ = std::fs::remove_dir_all(&dir);
                    Err(error)
                }
            }
        });
        let _ = std::fs::remove_file(&payload);
        match unpacked {
            Ok(dir) => {
                return Ok(StageOutcome::Ready(Staged {
                    program: dir.join(&dist.program),
                    version: release.version,
                    root: root.to_path_buf(),
                    dir,
                    _lock: lock,
                }))
            }
            Err(error) => {
                report(Event::Line(format!("{host}：{error}")));
                failures.push(format!("{host}：{error}"));
            }
        }
    }
    Err(format!("{} 下载失败（{}）", dist.name, failures.join("；")))
}

impl Staged {
    /// Make the staged build the active one and return its program path.
    /// Nothing is renamed: the build already sits in its final directory
    /// (a just-launched program, or one the antivirus is still scanning,
    /// would make a rename fail on Windows); only `current` changes.
    pub(crate) fn commit(mut self) -> Result<PathBuf, String> {
        let name = self
            .dir
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .ok_or("安装目录无效")?;
        crate::settings::atomic_write(&self.root.join("current"), &name)?;
        let versions = self.root.join("versions");
        if let Ok(entries) = std::fs::read_dir(&versions) {
            for entry in entries.flatten() {
                if entry.file_name().to_string_lossy() != name {
                    // Best effort: a version a running chat still uses stays
                    // until the next install sweeps it.
                    let _ = std::fs::remove_dir_all(entry.path());
                }
            }
        }
        // The resolver caches its search dirs; the new bin dir must count now.
        crate::engine::resolve::clear_search_paths_cache();
        let program = self.program.clone();
        self.dir = PathBuf::new();
        Ok(program)
    }
}

fn probe_client() -> Option<reqwest::Client> {
    reqwest::Client::builder()
        .connect_timeout(LATEST_PROBE_TIMEOUT)
        .timeout(LATEST_PROBE_TIMEOUT)
        .user_agent(concat!("ccgui-next/", env!("CARGO_PKG_VERSION")))
        .build()
        .ok()
}

async fn fetch_json(url: &str) -> Option<Value> {
    let response = probe_client()?
        .get(url)
        .header(reqwest::header::ACCEPT, "application/json")
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    response.json::<Value>().await.ok()
}

async fn fetch_text(url: &str) -> Option<String> {
    let response = probe_client()?.get(url).send().await.ok()?;
    if !response.status().is_success() {
        return None;
    }
    response.text().await.ok()
}

/// Newest published version of `engine`, for the settings page's version
/// badge and download button; asked of the same channel the install uses.
pub(crate) async fn latest_version(engine: &str) -> Option<String> {
    let platform = current_platform()?;
    let dist = dist_for(engine, platform)?;
    match dist.source {
        Source::Npm { package } => latest_package_version(package).await,
        Source::AgyManifest { releases } => {
            let manifest = fetch_json(&format!(
                "{releases}/manifests/{}.json",
                agy_platform(platform)
            ))
            .await?;
            manifest
                .get("version")
                .and_then(Value::as_str)
                .and_then(safe_version)
                .map(str::to_string)
        }
        Source::QoderManifest { releases } => {
            let manifest = fetch_json(&format!("{releases}/channels/manifest.json")).await?;
            manifest
                .get("latest")
                .and_then(Value::as_str)
                .and_then(safe_version)
                .map(str::to_string)
        }
        Source::ChecksumList { releases } => {
            let latest = fetch_text(&format!("{releases}/latest")).await?;
            safe_version(&latest).map(str::to_string)
        }
    }
}

/// Newest published version of an npm package (`<registry>/<package>/latest`),
/// asked of the registries in install order — official first, mirror as the
/// fallback. Every npm-published CLI's update badge uses it, npm-installed
/// ones included: a direct request instead of spawning `npm view`, so the
/// version check the app runs after startup starts no extra processes.
pub(crate) async fn latest_package_version(package: &str) -> Option<String> {
    for registry in REGISTRIES {
        let Some(manifest) = fetch_json(&format!("{registry}/{package}/latest")).await else {
            continue;
        };
        if let Some(version) = manifest
            .get("version")
            .and_then(Value::as_str)
            .and_then(safe_version)
        {
            return Some(version.to_string());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufWriter};
    use std::net::TcpListener;

    const WIN_X64: Platform = Platform {
        os: Os::Windows,
        cpu: Cpu::X64,
    };
    const MAC_ARM64: Platform = Platform {
        os: Os::MacOs,
        cpu: Cpu::Arm64,
    };
    const LINUX_X64: Platform = Platform {
        os: Os::Linux,
        cpu: Cpu::X64,
    };

    /// "grok 1", Brotli-compressed (Node's `zlib.brotliCompressSync`).
    const GROK_1_BROTLI: [u8; 10] = [139, 2, 128, 103, 114, 111, 107, 32, 49, 3];

    fn scratch(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "ccgui-cli-download-{tag}-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A gzipped tarball holding `files` at exactly the given paths.
    fn tgz(files: &[(&str, &[u8])]) -> Vec<u8> {
        let encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        let mut builder = tar::Builder::new(encoder);
        for (path, data) in files {
            let mut header = tar::Header::new_gnu();
            // Written raw: the builder refuses `..`, and the unpack check has
            // to see exactly what a hostile package could contain.
            header.as_old_mut().name[..path.len()].copy_from_slice(path.as_bytes());
            header.set_size(data.len() as u64);
            header.set_mode(0o755);
            header.set_entry_type(tar::EntryType::Regular);
            header.set_cksum();
            builder.append(&header, *data).unwrap();
        }
        builder.into_inner().unwrap().finish().unwrap()
    }

    /// A zip archive (deflated, like the Windows builds) holding `files`.
    fn zip_archive(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        for (name, data) in files {
            writer.start_file(*name, options).unwrap();
            writer.write_all(data).unwrap();
        }
        writer.finish().unwrap().into_inner()
    }

    fn integrity(bytes: &[u8]) -> String {
        format!(
            "sha512-{}",
            base64::engine::general_purpose::STANDARD.encode(Sha512::digest(bytes))
        )
    }

    fn hex_digest(bytes: &[u8], sha512: bool) -> String {
        let digest = if sha512 {
            Sha512::digest(bytes).to_vec()
        } else {
            Sha256::digest(bytes).to_vec()
        };
        digest.iter().map(|byte| format!("{byte:02x}")).collect()
    }

    /// Serve fixed bodies by request path on 127.0.0.1 (404 otherwise) for
    /// the rest of the test run. `routes_for` gets the server's base URL, so
    /// a manifest can name the server itself as its download origin.
    fn serve(routes_for: impl FnOnce(&str) -> Vec<(String, Vec<u8>)>) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let routes = routes_for(&base);
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(stream) = stream else { break };
                let Ok(read_half) = stream.try_clone() else { continue };
                let mut reader = std::io::BufReader::new(read_half);
                let mut request_line = String::new();
                if reader.read_line(&mut request_line).is_err() {
                    continue;
                }
                loop {
                    let mut header = String::new();
                    if reader.read_line(&mut header).is_err() || header.trim().is_empty() {
                        break;
                    }
                }
                let path = request_line.split_whitespace().nth(1).unwrap_or("/");
                let mut out = BufWriter::new(stream);
                match routes.iter().find(|(route, _)| route == path) {
                    Some((_, body)) => {
                        let _ = write!(
                            out,
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        );
                        let _ = out.write_all(body);
                    }
                    None => {
                        let _ = write!(
                            out,
                            "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        );
                    }
                }
                let _ = out.flush();
            }
        });
        base
    }

    /// A registry publishing `tarball` as Claude Code `version`'s win32-x64
    /// build, with `sri` as its recorded integrity.
    fn claude_registry(version: &str, tarball: Vec<u8>, sri: String) -> String {
        let version = version.to_string();
        serve(move |base| {
            let latest = serde_json::json!({
                "name": "@anthropic-ai/claude-code",
                "version": version,
                "optionalDependencies": { "@anthropic-ai/claude-code-win32-x64": version },
            });
            let manifest = serde_json::json!({
                "name": "@anthropic-ai/claude-code-win32-x64",
                "version": version,
                "dist": { "tarball": format!("{base}/claude-{version}.tgz"), "integrity": sri },
            });
            vec![
                (
                    "/@anthropic-ai/claude-code/latest".to_string(),
                    latest.to_string().into_bytes(),
                ),
                (
                    format!("/@anthropic-ai/claude-code-win32-x64/{version}"),
                    manifest.to_string().into_bytes(),
                ),
                (format!("/claude-{version}.tgz"), tarball),
            ]
        })
    }

    fn good_registry(version: &str, program: &[u8]) -> String {
        let tarball = tgz(&[("package/claude.exe", program), ("package/README.md", b"readme")]);
        let sri = integrity(&tarball);
        claude_registry(version, tarball, sri)
    }

    fn claude_win() -> Dist {
        dist_for("claude", WIN_X64).unwrap()
    }

    fn stage_claude(
        registries: &[String],
        root: &Path,
        events: &mut Vec<Event>,
    ) -> Result<StageOutcome, String> {
        stage_from(registries, root, &claude_win(), WIN_X64, &mut |event| {
            events.push(event)
        })
    }

    fn ready(outcome: Result<StageOutcome, String>) -> Staged {
        match outcome {
            Ok(StageOutcome::Ready(staged)) => staged,
            Ok(StageOutcome::UpToDate(version)) => panic!("unexpectedly up to date at {version}"),
            Err(error) => panic!("stage failed: {error}"),
        }
    }

    fn version_dirs(root: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(root.join("versions"))
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn platform_builds_follow_the_main_package_manifest() {
        let optional = serde_json::json!({
            "@anthropic-ai/claude-code-win32-x64": "2.1.337",
            "@openai/codex-win32-x64": "npm:@openai/codex@0.175.0-win32-x64",
            "@openai/codex-win32-arm64": "npm:@evil/pkg@1.0.0",
            "@anthropic-ai/claude-code-win32-arm64": "^2.1.0",
        });
        assert_eq!(
            platform_package("@anthropic-ai/claude-code", &optional, "win32-x64").unwrap(),
            (
                "@anthropic-ai/claude-code-win32-x64".to_string(),
                "2.1.337".to_string()
            )
        );
        assert_eq!(
            platform_package("@openai/codex", &optional, "win32-x64").unwrap(),
            ("@openai/codex".to_string(), "0.175.0-win32-x64".to_string())
        );
        // An alias to another package, a version range, or a missing build
        // is refused rather than guessed.
        assert!(platform_package("@openai/codex", &optional, "win32-arm64").is_err());
        assert!(platform_package("@anthropic-ai/claude-code", &optional, "win32-arm64").is_err());
        assert!(platform_package("@anthropic-ai/claude-code", &optional, "linux-x64").is_err());
    }

    #[test]
    fn integrity_and_download_origin_are_checked() {
        let digest = Sha512::digest(b"payload").to_vec();
        let sri = integrity(b"payload");
        assert_eq!(sha512_from_integrity(&sri).unwrap(), digest);
        assert_eq!(sha512_from_integrity(&format!("sha1-abc {sri}")).unwrap(), digest);
        assert!(sha512_from_integrity("sha1-qUqP5cyxm6YcTAhz05Hph5gvu9M=").is_none());

        let mirror = "https://registry.npmmirror.com";
        let npm = &EXTRA_TARBALL_HOSTS;
        assert!(check_download_url(mirror, "https://registry.npmmirror.com/@a/b/-/b-1.0.0.tgz", npm).is_ok());
        assert!(check_download_url(mirror, "https://cdn.npmmirror.com/packages/b-1.0.0.tgz", npm).is_ok());
        assert!(check_download_url(mirror, "https://evil.example.com/b-1.0.0.tgz", npm).is_err());
        assert!(check_download_url(mirror, "http://registry.npmmirror.com/@a/b/-/b-1.0.0.tgz", npm).is_err());
        assert!(check_download_url("https://registry.npmjs.org", "https://cdn.npmmirror.com/x.tgz", npm).is_ok());

        // Antigravity's builds live on its storage host, over https only;
        // Qoder's must come from the feed's own host.
        let storage = "https://storage.googleapis.com/antigravity-public/antigravity-cli/x/cli.tar.gz";
        assert!(check_download_url(AGY_RELEASES, storage, &AGY_DOWNLOAD_HOSTS).is_ok());
        assert!(check_download_url(AGY_RELEASES, &storage.replace("https", "http"), &AGY_DOWNLOAD_HOSTS).is_err());
        assert!(check_download_url(AGY_RELEASES, "https://evil.example.com/cli.tar.gz", &AGY_DOWNLOAD_HOSTS).is_err());
        assert!(check_download_url(QODER_RELEASES, &format!("{QODER_RELEASES}/releases/1.0.0/q.zip"), &[]).is_ok());
        assert!(check_download_url(QODER_RELEASES, "https://storage.googleapis.com/q.zip", &[]).is_err());

        assert_eq!(hex_bytes("0aFF", 2), Some(vec![0x0a, 0xff]));
        assert_eq!(hex_bytes(" 0aff\n", 2), Some(vec![0x0a, 0xff]));
        for bad in ["0aff", "+aff", "0afg", "0aff00"] {
            assert_eq!(hex_bytes(bad, if bad == "0aff" { 3 } else { 2 }), None, "{bad:?}");
        }
    }

    #[test]
    fn the_official_registry_is_asked_first() {
        // 镜像同步会落后：先问镜像可能装到（并报成「最新」）已经落后的版本。
        // 官方源先，连不上时才用国内镜像；版本号探测与安装用同一顺序。
        assert_eq!(
            REGISTRIES,
            ["https://registry.npmjs.org", "https://registry.npmmirror.com"]
        );
        let npm = Source::Npm {
            package: "@openai/codex",
        };
        assert_eq!(origins(npm), REGISTRIES.map(str::to_string));
        assert_eq!(
            origins(Source::QoderManifest {
                releases: QODER_CN_RELEASES
            }),
            [QODER_CN_RELEASES.to_string()]
        );
    }

    #[test]
    fn versions_and_paths_must_be_plain() {
        assert_eq!(safe_version(" 2.1.337\n"), Some("2.1.337"));
        assert_eq!(safe_version("0.175.0-win32-x64"), Some("0.175.0-win32-x64"));
        for bad in ["", "..", "../x", "1.0/2", "1.0\\2", ".hidden", "C:1", "^2.1.0"] {
            assert_eq!(safe_version(bad), None, "{bad:?}");
        }
        assert!(is_safe_relative(Path::new("bin/codex.exe")));
        for bad in ["", "../evil.exe", "bin/../../evil.exe", "/abs", "bin/codex.exe:stream"] {
            assert!(!is_safe_relative(Path::new(bad)), "{bad:?}");
        }
    }

    #[test]
    fn managed_paths_are_recognized_by_their_root() {
        let root = managed_root("claude");
        let program = root
            .join("versions")
            .join("2.1.337")
            .join("bin")
            .join("claude.exe");
        assert!(path_is_within(&program, &root));
        assert!(!path_is_within(&root, &root));
        assert!(!path_is_within(
            &root.with_file_name("claude-other").join("claude.exe"),
            &root
        ));
        assert!(!path_is_within(Path::new("claude"), &root));
        if cfg!(windows) {
            let upper = PathBuf::from(program.to_string_lossy().to_uppercase());
            assert!(path_is_within(&upper, &root));
        }
    }

    #[test]
    fn every_platform_installs_its_own_build() {
        assert_eq!(MAC_ARM64.npm_key(), "darwin-arm64");
        assert_eq!(LINUX_X64.npm_key(), "linux-x64");
        assert_eq!(agy_platform(WIN_X64), "windows_amd64");
        assert_eq!(agy_platform(MAC_ARM64), "darwin_arm64");
        assert_eq!(codebuddy_archive(LINUX_X64), "codebuddy-code_Linux_x86_64.tar.gz");
        assert_eq!(codebuddy_archive(MAC_ARM64), "codebuddy-code_Darwin_arm64.tar.gz");
        let windows_on_arm = Platform {
            os: Os::Windows,
            cpu: Cpu::Arm64,
        };
        assert_eq!(codebuddy_archive(windows_on_arm), "codebuddy-code_Windows_x86_64.zip");

        let claude_mac = dist_for("claude", MAC_ARM64).unwrap();
        assert_eq!(claude_mac.program, "bin/claude");
        assert_eq!(
            claude_mac.entry_target(Path::new("package/claude")),
            Some((PathBuf::from("bin/claude"), false))
        );
        assert_eq!(claude_win().program, "bin/claude.exe");
        let codex_linux = dist_for("codex", LINUX_X64).unwrap();
        assert_eq!(
            codex_linux.entry_target(Path::new("package/vendor/x86_64-unknown-linux-musl/codex-path/rg")),
            Some((PathBuf::from("codex-path/rg"), false))
        );
        assert_eq!(
            codex_linux.entry_target(Path::new("package/vendor/x86_64-apple-darwin/bin/codex")),
            None
        );
        let grok = dist_for("grok", WIN_X64).unwrap();
        assert_eq!(
            grok.entry_target(Path::new("package/bin/grok.exe.br")),
            Some((PathBuf::from("bin/grok.exe"), true))
        );
        let qoder = dist_for("qoder", MAC_ARM64).unwrap();
        assert_eq!(
            qoder.entry_target(Path::new("./qodercli")),
            Some((PathBuf::from("bin/qodercli"), false))
        );
        // macOS resource-fork leftovers and notices stay out.
        assert_eq!(qoder.entry_target(Path::new("./._qodercli")), None);
        assert_eq!(qoder.entry_target(Path::new("./LICENSE")), None);
        assert_eq!(dist_for("qoder-cn", WIN_X64).unwrap().program, "bin/qoderclicn.exe");
        assert_eq!(dist_for("agy", WIN_X64).unwrap().program, "bin/agy.exe");
        let codebuddy = dist_for("codebuddy", LINUX_X64).unwrap();
        assert_eq!(codebuddy.program, "codebuddy");
        assert_eq!(
            codebuddy.entry_target(Path::new("vendor/genie-trash/linux-x64")),
            Some((PathBuf::from("vendor/genie-trash/linux-x64"), false))
        );
        // MiniMax installs through its official script (it brings its own
        // Node.js); npm-only CLIs are installed by npm.
        assert!(dist_for("minimax", WIN_X64).is_none());
        assert!(dist_for("kimi", MAC_ARM64).is_none());
        assert_eq!(
            archive_kind(&reqwest::Url::parse("https://h/x/cli_windows_x64.exe").unwrap()),
            Archive::Plain
        );
        assert_eq!(
            archive_kind(&reqwest::Url::parse("https://h/x/cli_mac_arm64.tar.gz").unwrap()),
            Archive::TarGz
        );
        assert_eq!(
            archive_kind(&reqwest::Url::parse("https://h/x/q.ZIP").unwrap()),
            Archive::Zip
        );
    }

    #[test]
    fn only_the_program_files_are_unpacked() {
        let codex = dist_for("codex", WIN_X64).unwrap();
        let dir = scratch("unpack");
        let archive = dir.join("codex.tgz");
        std::fs::write(
            &archive,
            tgz(&[
                ("package/package.json", b"{}"),
                ("package/vendor/x86_64-pc-windows-msvc/bin/codex.exe", b"exe"),
                ("package/vendor/x86_64-pc-windows-msvc/codex-path/rg.exe", b"rg"),
                (
                    "package/vendor/x86_64-pc-windows-msvc/codex-package.json",
                    b"{\"layoutVersion\":1}",
                ),
                ("package/vendor/aarch64-pc-windows-msvc/bin/codex.exe", b"other"),
            ]),
        )
        .unwrap();
        let out = dir.join("out");
        unpack(&archive, Archive::TarGz, &codex, &out).unwrap();
        assert_eq!(std::fs::read(out.join("bin").join("codex.exe")).unwrap(), b"exe");
        assert_eq!(std::fs::read(out.join("codex-path").join("rg.exe")).unwrap(), b"rg");
        assert!(out.join("codex-package.json").is_file());
        assert!(!out.join("package.json").exists());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_hostile_or_incomplete_package_is_refused() {
        let codex = dist_for("codex", WIN_X64).unwrap();
        let dir = scratch("hostile");
        let escape = dir.join("escape.tgz");
        std::fs::write(
            &escape,
            tgz(&[
                ("package/vendor/x86_64-pc-windows-msvc/bin/codex.exe", b"exe"),
                ("package/vendor/x86_64-pc-windows-msvc/../../../evil.txt", b"x"),
            ]),
        )
        .unwrap();
        let error = unpack(&escape, Archive::TarGz, &codex, &dir.join("out")).unwrap_err();
        assert!(error.contains("不安全"), "{error}");
        assert!(!dir.join("evil.txt").exists());

        let empty = dir.join("empty.tgz");
        std::fs::write(&empty, tgz(&[("package/package.json", b"{}")])).unwrap();
        let error = unpack(&empty, Archive::TarGz, &codex, &dir.join("out2")).unwrap_err();
        assert!(error.contains("bin/codex.exe"), "{error}");

        // CodeBuddy keeps its whole archive: a climbing entry still aborts.
        let codebuddy = dist_for("codebuddy", LINUX_X64).unwrap();
        let climb = dir.join("climb.tgz");
        std::fs::write(&climb, tgz(&[("codebuddy", b"cb"), ("../evil.txt", b"x")])).unwrap();
        let error = unpack(&climb, Archive::TarGz, &codebuddy, &dir.join("out3")).unwrap_err();
        assert!(error.contains("不安全"), "{error}");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn grok_builds_are_brotli_decoded() {
        let grok = dist_for("grok", MAC_ARM64).unwrap();
        let dir = scratch("grok");
        let archive = dir.join("grok.tgz");
        std::fs::write(
            &archive,
            tgz(&[
                ("package/bin/grok.br", &GROK_1_BROTLI),
                ("package/README.md", b"readme"),
            ]),
        )
        .unwrap();
        let out = dir.join("out");
        unpack(&archive, Archive::TarGz, &grok, &out).unwrap();
        let program = out.join("bin").join("grok");
        assert_eq!(std::fs::read(&program).unwrap(), b"grok 1");
        assert!(!out.join("README.md").exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&program).unwrap().permissions().mode();
            assert_eq!(mode & 0o111, 0o111);
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn antigravity_installs_from_its_release_manifest() {
        // macOS / Linux: a tarball holding `antigravity`, installed as `agy`.
        let tarball = tgz(&[("antigravity", b"agy mac")]);
        let sha512 = hex_digest(&tarball, true);
        let base = serve(move |base| {
            let manifest = serde_json::json!({
                "version": "1.5.32",
                "url": format!("{base}/darwin-arm/cli_mac_arm64.tar.gz"),
                "sha512": sha512,
            });
            vec![
                (
                    "/manifests/darwin_arm64.json".to_string(),
                    manifest.to_string().into_bytes(),
                ),
                ("/darwin-arm/cli_mac_arm64.tar.gz".to_string(), tarball),
            ]
        });
        let root = scratch("agy");
        let dist = dist_for("agy", MAC_ARM64).unwrap();
        let staged = ready(stage_from(&[base], &root, &dist, MAC_ARM64, &mut |_| {}));
        assert_eq!(staged.version, "1.5.32");
        assert!(staged.program.ends_with(Path::new("bin").join("agy")));
        assert_eq!(std::fs::read(&staged.program).unwrap(), b"agy mac");
        drop(staged);
        let _ = std::fs::remove_dir_all(root);

        // Windows: the download is the program itself.
        let exe = b"agy windows".to_vec();
        let sha512 = hex_digest(&exe, true);
        let base = serve(move |base| {
            let manifest = serde_json::json!({
                "version": "1.5.33",
                "url": format!("{base}/windows-x64/cli_windows_x64.exe"),
                "sha512": sha512,
            });
            vec![
                (
                    "/manifests/windows_amd64.json".to_string(),
                    manifest.to_string().into_bytes(),
                ),
                ("/windows-x64/cli_windows_x64.exe".to_string(), exe),
            ]
        });
        let root = scratch("agy-windows");
        let dist = dist_for("agy", WIN_X64).unwrap();
        let staged = ready(stage_from(&[base], &root, &dist, WIN_X64, &mut |_| {}));
        assert!(staged.program.ends_with(Path::new("bin").join("agy.exe")));
        assert_eq!(std::fs::read(&staged.program).unwrap(), b"agy windows");
        drop(staged);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn qoder_installs_the_standard_windows_build_after_its_sha256_check() {
        let standard = zip_archive(&[("qodercli.exe", b"qoder standard"), ("LICENSE", b"license")]);
        let legacy = zip_archive(&[("qodercli.exe", b"qoder legacy")]);
        let (standard_sha, legacy_sha) = (hex_digest(&standard, false), hex_digest(&legacy, false));
        let base = serve(move |base| {
            let manifest = serde_json::json!({
                "latest": "1.1.113",
                "files": [
                    {
                        "os": "windows", "arch": "amd64", "url": format!("{base}/legacy.zip"),
                        "sha256": legacy_sha, "runtime": "node-sea", "variant": "legacy",
                    },
                    {
                        "os": "windows", "arch": "amd64", "url": format!("{base}/standard.zip"),
                        "sha256": standard_sha, "runtime": "bun", "variant": "standard",
                    },
                    { "os": "linux", "arch": "amd64", "url": format!("{base}/linux.tar.gz"), "sha256": "00" },
                ],
            });
            vec![
                (
                    "/channels/manifest.json".to_string(),
                    manifest.to_string().into_bytes(),
                ),
                ("/legacy.zip".to_string(), legacy),
                ("/standard.zip".to_string(), standard),
            ]
        });
        let root = scratch("qoder");
        let dist = dist_for("qoder", WIN_X64).unwrap();
        let staged = ready(stage_from(&[base.clone()], &root, &dist, WIN_X64, &mut |_| {}));
        assert_eq!(staged.version, "1.1.113");
        assert_eq!(std::fs::read(&staged.program).unwrap(), b"qoder standard");
        assert!(!staged.program.parent().unwrap().join("LICENSE").exists());
        drop(staged);

        // A build whose bytes do not match the published SHA-256 is dropped.
        let tampered = serve(move |own| {
            let manifest = serde_json::json!({
                "latest": "1.1.114",
                "files": [{
                    "os": "windows", "arch": "amd64", "url": format!("{own}/standard.zip"),
                    "sha256": hex_digest(b"something else", false),
                }],
            });
            vec![
                (
                    "/channels/manifest.json".to_string(),
                    manifest.to_string().into_bytes(),
                ),
                (
                    "/standard.zip".to_string(),
                    zip_archive(&[("qodercli.exe", b"tampered")]),
                ),
            ]
        });
        let mut events = Vec::new();
        let error = match stage_from(&[tampered], &root, &dist, WIN_X64, &mut |event| {
            events.push(event)
        }) {
            Err(error) => error,
            Ok(_) => panic!("installed a build that failed its checksum"),
        };
        assert!(error.contains("SHA-256"), "{error}");
        assert!(managed_program_in(&root, &dist).is_none());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn codebuddy_installs_its_tree_from_the_checksum_list() {
        let archive = tgz(&[
            ("codebuddy", b"codebuddy"),
            ("vendor/tool/run", b"tool"),
        ]);
        let checksums = format!(
            "{}  codebuddy-code_Linux_x86_64.tar.gz\n{}  codebuddy-code_Darwin_arm64.tar.gz\n",
            "0".repeat(64),
            hex_digest(&archive, false),
        );
        let base = serve(move |_| {
            vec![
                ("/latest".to_string(), b"2.191.3\n".to_vec()),
                (
                    "/download/2.191.3/checksums.txt".to_string(),
                    checksums.into_bytes(),
                ),
                (
                    "/download/2.191.3/codebuddy-code_Darwin_arm64.tar.gz".to_string(),
                    archive,
                ),
            ]
        });
        let root = scratch("codebuddy");
        let dist = dist_for("codebuddy", MAC_ARM64).unwrap();
        let staged = ready(stage_from(&[base], &root, &dist, MAC_ARM64, &mut |_| {}));
        assert_eq!(staged.version, "2.191.3");
        let dir = staged.program.parent().unwrap().to_path_buf();
        assert_eq!(std::fs::read(&staged.program).unwrap(), b"codebuddy");
        assert_eq!(
            std::fs::read(dir.join("vendor").join("tool").join("run")).unwrap(),
            b"tool"
        );
        drop(staged);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn install_downloads_verifies_and_switches_versions() {
        let root = scratch("install");
        let v1 = vec![good_registry("1.0.0", b"claude 1")];
        let mut events = Vec::new();
        let staged = ready(stage_claude(&v1, &root, &mut events));
        assert_eq!(staged.version, "1.0.0");
        assert_eq!(std::fs::read(&staged.program).unwrap(), b"claude 1");
        // Not active until committed.
        assert!(managed_program_in(&root, &claude_win()).is_none());
        let program = staged.commit().unwrap();
        assert_eq!(
            program,
            root.join("versions").join("1.0.0").join("bin").join("claude.exe")
        );
        assert_eq!(std::fs::read_to_string(root.join("current")).unwrap(), "1.0.0");
        assert_eq!(managed_program_in(&root, &claude_win()), Some(program.clone()));
        // Progress reached the whole tarball, and the steps were reported.
        assert!(events.iter().any(|event| matches!(
            event,
            Event::Bytes { done, total: Some(total) } if done == total
        )));
        assert!(events
            .iter()
            .any(|event| matches!(event, Event::Line(line) if line.contains("1.0.0"))));
        // Neither the download nor a staging tree is left behind.
        let downloads = root.join("downloads");
        assert!(std::fs::read_dir(&downloads).map_or(true, |mut entries| entries.next().is_none()));
        assert_eq!(version_dirs(&root), ["1.0.0"]);

        // The active version again: nothing is downloaded.
        match stage_claude(&v1, &root, &mut Vec::new()) {
            Ok(StageOutcome::UpToDate(version)) => assert_eq!(version, "1.0.0"),
            Ok(StageOutcome::Ready(_)) => panic!("re-downloaded the active version"),
            Err(error) => panic!("{error}"),
        }

        // A newer version unpacks beside the active one, then replaces it.
        let v2 = vec![good_registry("2.0.0", b"claude 2")];
        let staged = ready(stage_claude(&v2, &root, &mut Vec::new()));
        assert_eq!(managed_program_in(&root, &claude_win()), Some(program));
        let program = staged.commit().unwrap();
        assert_eq!(std::fs::read(&program).unwrap(), b"claude 2");
        assert_eq!(std::fs::read_to_string(root.join("current")).unwrap(), "2.0.0");
        assert_eq!(version_dirs(&root), ["2.0.0"]);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn a_corrupt_download_falls_back_to_the_next_registry() {
        let root = scratch("fallback");
        let genuine = tgz(&[("package/claude.exe", b"genuine")]);
        // The first registry serves bytes that do not match its own record.
        let corrupt = claude_registry(
            "3.0.0",
            tgz(&[("package/claude.exe", b"tampered")]),
            integrity(&genuine),
        );
        let good = good_registry("3.0.0", b"genuine");
        let mut events = Vec::new();
        let staged = ready(stage_claude(&[corrupt, good], &root, &mut events));
        assert_eq!(std::fs::read(&staged.program).unwrap(), b"genuine");
        assert!(events
            .iter()
            .any(|event| matches!(event, Event::Line(line) if line.contains("校验失败"))));
        // Dropping an uncommitted build removes its files.
        let staged_dir = staged.program.parent().unwrap().parent().unwrap().to_path_buf();
        drop(staged);
        assert!(!staged_dir.exists());
        assert!(managed_program_in(&root, &claude_win()).is_none());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn every_registry_failing_names_each_failure() {
        let root = scratch("unreachable");
        let missing = serve(|_| Vec::new());
        let error = match stage_claude(&[missing.clone(), missing], &root, &mut Vec::new()) {
            Err(error) => error,
            Ok(_) => panic!("staged from an empty registry"),
        };
        assert!(error.contains("HTTP 404"), "{error}");
        assert!(error.contains("Claude Code"), "{error}");
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn one_install_per_root_at_a_time() {
        let root = scratch("lock");
        let held = InstallLock::acquire(&root).unwrap();
        let registry = vec![good_registry("4.0.0", b"claude 4")];
        let error = match stage_claude(&registry, &root, &mut Vec::new()) {
            Err(error) => error,
            Ok(_) => panic!("ran beside a live install"),
        };
        assert!(error.contains("正在安装中"), "{error}");
        drop(held);
        let staged = ready(stage_claude(&registry, &root, &mut Vec::new()));
        drop(staged);
        let _ = std::fs::remove_dir_all(root);
    }
}
