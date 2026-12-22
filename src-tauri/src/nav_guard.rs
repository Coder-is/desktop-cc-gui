//! Keeps the main window on the app's own page.
//!
//! The whole UI is one web page in the main webview. A link nobody intercepts
//! makes the webview load that address in the UI's place: tabs and buttons are
//! gone, nothing leads back, and even the window X stops working — the app
//! intercepts it to ask first (`src/lib/close-confirm.ts`), and that dialog was
//! part of the page that is gone. Killing the process was the only way out.
//!
//! Renderers hand the links they know about to the system browser themselves.
//! This is the backstop for the ones they miss: an anchor without a click
//! handler (release notes, nodes of a Mermaid diagram), or the webview's own
//! "Open Link" menu.
//!
//! Requests for a new window stay refused, which is the default. Opening those
//! addresses outside would also serve a middle click on a link inside the HTML
//! preview, and a previewed page must have no way to call out
//! (`preview_protocol.rs`).
//!
//! In-app browser tabs are child webviews of their own (`browser.rs`) and are
//! meant to navigate; they do not go through here.

use tauri::{App, Config, Url, WebviewWindowBuilder, Wry};

use crate::preview_protocol;

/// Carries an outside address from `OUTSIDE_SCRIPT` to `Guard::verdict`.
const OUTSIDE_SCHEME: &str = "ccgui-outside";

/// WebView2 sends the request before it hears our answer, and when the other
/// side's certificate is bad, its error page takes the window whatever the
/// answer was. So there the page itself stops the navigation, before any
/// request, and starts one that has no network side in its place. WebView2 runs
/// this in frames as well, but asks us about the page only, so a frame cannot
/// use it.
const OUTSIDE_SCRIPT: &str = r#"
if (window === window.top) {
  window.navigation?.addEventListener("navigate", (event) => {
    const url = new URL(event.destination.url);
    if (/^https?:$/.test(url.protocol) && url.origin !== location.origin) {
      event.preventDefault();
      location.href = `ccgui-outside:${url.href}`;
    }
  });
}
"#;

/// What to do with an address the main webview is about to load.
#[derive(Debug, PartialEq, Eq)]
enum Verdict {
    /// The app itself, or something it shows or saves from inside its page.
    Stay,
    /// A page for the user's browser, not for this window.
    OpenOutside(Url),
    /// Neither loaded here nor handed to another program.
    Refuse,
}

struct Guard {
    /// Where this build serves its own UI from.
    home: Vec<Url>,
    /// Windows. Elsewhere the webview is WebKit, which asks about the frames
    /// inside the page too, without saying so.
    webview2: bool,
}

impl Guard {
    /// `dev_server` must be `None` in a release build: its config still carries
    /// `devUrl`, but there that address is just some page on this computer.
    fn new(webview2: bool, dev_server: Option<Url>) -> Self {
        // WebView2 gets a custom protocol as `http(s)://<scheme>.localhost`.
        let served: &[&str] = if webview2 {
            &["http://tauri.localhost", "https://tauri.localhost"]
        } else {
            &["tauri://localhost"]
        };
        let served = served.iter().filter_map(|url| Url::parse(url).ok());
        Self {
            home: served.chain(dev_server).collect(),
            webview2,
        }
    }

    fn is_home(&self, url: &Url) -> bool {
        self.home.iter().any(|home| {
            home.scheme() == url.scheme()
                && home.host_str() == url.host_str()
                && home.port_or_known_default() == url.port_or_known_default()
        })
    }

    fn verdict(&self, url: &Url) -> Verdict {
        if self.is_home(url) {
            return Verdict::Stay;
        }
        match url.scheme() {
            "http" | "https" | "mailto" => Verdict::OpenOutside(url.clone()),
            OUTSIDE_SCHEME if self.webview2 => {
                let target = &url.as_str()[OUTSIDE_SCHEME.len() + 1..];
                match Url::parse(target).map(|target| self.verdict(&target)) {
                    Ok(Verdict::OpenOutside(target)) => Verdict::OpenOutside(target),
                    _ => Verdict::Refuse,
                }
            }
            // The HTML preview, and the blank document a frame starts from. The
            // app CSP's `frame-src` stops a frame that heads anywhere else
            // before WebKit asks here.
            "about" | preview_protocol::PROTOCOL if !self.webview2 => Verdict::Stay,
            // Export and download buttons click an `<a download>` on a blob the
            // page has just made, and Linux asks about that as well.
            "blob" if Url::parse(url.path()).is_ok_and(|maker| self.is_home(&maker)) => {
                Verdict::Stay
            }
            _ => Verdict::Refuse,
        }
    }
}

/// Make the main window refuse to leave the app's page; web and mail links go
/// to the system browser instead.
pub fn install<'a>(
    mut builder: WebviewWindowBuilder<'a, Wry, App>,
    config: &Config,
) -> WebviewWindowBuilder<'a, Wry, App> {
    let dev_server = config.build.dev_url.clone().filter(|_| tauri::is_dev());
    let guard = Guard::new(cfg!(windows), dev_server);
    if guard.webview2 {
        builder = builder.initialization_script(OUTSIDE_SCRIPT);
    }
    builder.on_navigation(move |url| match guard.verdict(url) {
        Verdict::Stay => true,
        Verdict::OpenOutside(target) => {
            open_outside(target);
            false
        }
        Verdict::Refuse => {
            // The address may carry a file path or a token: name the scheme only.
            eprintln!("[nav] refused a {}: link in the app window", url.scheme());
            false
        }
    })
}

/// Off the UI thread: the webview is waiting for its answer, and starting a
/// browser can take a moment.
fn open_outside(url: Url) {
    tauri::async_runtime::spawn_blocking(move || {
        if let Err(error) = tauri_plugin_opener::open_url(url, None::<&str>) {
            eprintln!("[nav] could not hand a link to the system browser: {error}");
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn webview2() -> Guard {
        Guard::new(true, None)
    }

    fn webkit() -> Guard {
        Guard::new(false, None)
    }

    fn dev(webview2: bool) -> Guard {
        Guard::new(webview2, Url::parse("http://localhost:1420").ok())
    }

    fn verdict(guard: &Guard, url: &str) -> Verdict {
        guard.verdict(&Url::parse(url).unwrap())
    }

    fn outside(url: &str) -> Verdict {
        Verdict::OpenOutside(Url::parse(url).unwrap())
    }

    #[test]
    fn the_apps_own_page_loads() {
        for url in [
            "http://tauri.localhost/",
            "http://tauri.localhost/index.html#/settings?page=skills",
            "https://tauri.localhost/",
        ] {
            assert_eq!(verdict(&webview2(), url), Verdict::Stay, "{url}");
        }
        for url in ["tauri://localhost", "tauri://localhost/index.html#/"] {
            assert_eq!(verdict(&webkit(), url), Verdict::Stay, "{url}");
        }
        for guard in [dev(true), dev(false)] {
            assert_eq!(verdict(&guard, "http://localhost:1420/#/"), Verdict::Stay);
        }
    }

    #[test]
    fn web_and_mail_links_open_outside() {
        for guard in [webview2(), webkit(), dev(true), dev(false)] {
            for url in [
                "https://github.com/a/b?tab=readme#install",
                "http://example.com/",
                // A page the user is developing on this computer.
                "http://localhost:5173/",
                "http://127.0.0.1:3000/",
                "mailto:someone@example.com",
                // Names that only look like the app's own.
                "http://tauri.localhost.example.com/",
                "http://tauri.localhost:8080/",
                "http://tauri.localhost@example.com/",
            ] {
                assert_eq!(verdict(&guard, url), outside(url), "{url}");
            }
        }
    }

    /// A release build must not mistake the user's own dev server for itself.
    #[test]
    fn the_dev_server_is_an_ordinary_page_in_a_release_build() {
        let url = "http://localhost:1420/";
        for guard in [webview2(), webkit()] {
            assert_eq!(verdict(&guard, url), outside(url));
        }
    }

    #[test]
    fn an_address_the_page_passes_on_arrives_unchanged() {
        assert!(OUTSIDE_SCRIPT.contains(&format!("`{OUTSIDE_SCHEME}:${{url.href}}`")));
        for url in [
            "https://example.com/",
            "https://example.com/a%20b/%E4%B8%AD?q=1&next=https://x.example/?y#frag?z",
            "http://user:secret@example.com:8080/",
        ] {
            let carried = format!("{OUTSIDE_SCHEME}:{url}");
            assert_eq!(verdict(&webview2(), &carried), outside(url), "{url}");
            assert_eq!(verdict(&webkit(), &carried), Verdict::Refuse, "{url}");
        }
        for target in [
            "",
            "http://tauri.localhost/",
            "file:///C:/a.html",
            "vscode://a",
        ] {
            let carried = format!("{OUTSIDE_SCHEME}:{target}");
            assert_eq!(verdict(&webview2(), &carried), Verdict::Refuse, "{carried}");
        }
    }

    #[test]
    fn downloads_the_page_makes_keep_working() {
        const ID: &str = "7d1c1c1e-0000-4000-8000-000000000001";
        for (guard, maker) in [
            (webkit(), "tauri://localhost"),
            (webview2(), "http://tauri.localhost"),
            (dev(true), "http://localhost:1420"),
            (dev(false), "http://localhost:1420"),
        ] {
            let url = format!("blob:{maker}/{ID}");
            assert_eq!(verdict(&guard, &url), Verdict::Stay, "{url}");
        }
    }

    /// WebKit asks about frames, so they have to load. WebView2 does not, so
    /// there such an address can only mean the window itself.
    #[test]
    fn frames_load_where_the_webview_asks_about_them() {
        for url in [
            "ccgui-preview://localhost/0123456789abcdef/index.html",
            "about:blank",
            "about:srcdoc",
        ] {
            assert_eq!(verdict(&webkit(), url), Verdict::Stay, "{url}");
            assert_eq!(verdict(&webview2(), url), Verdict::Refuse, "{url}");
        }
    }

    #[test]
    fn anything_else_is_neither_loaded_nor_started() {
        for guard in [webview2(), webkit(), dev(true), dev(false)] {
            for url in [
                "file:///C:/Users/me/secret.html",
                "data:text/html,<h1>hi</h1>",
                "javascript:alert(1)",
                "vscode://file/C:/a.txt",
                "ms-settings:privacy",
                "ftp://example.com/a",
                "blob:https://example.com/7d1c1c1e-0000-4000-8000-000000000001",
                "blob:null/7d1c1c1e-0000-4000-8000-000000000001",
            ] {
                assert_eq!(verdict(&guard, url), Verdict::Refuse, "{url}");
            }
        }
    }
}
