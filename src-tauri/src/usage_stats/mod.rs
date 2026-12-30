//! Read-only usage statistics built from each CLI's own session logs
//! (Claude Code, Codex, pi, oh-my-pi). Logs are read incrementally into a
//! private SQLite index (`<app home>/usage-stats.db`) of deduplicated model
//! responses; queries group them by local day/hour × engine × model × project
//! and price them from LiteLLM's public table, or list them one by one with
//! the request duration where the log allows telling (`timing`). Nothing
//! leaves the machine except the optional price-table download.
//!
//! The approach is borrowed from TokenTracker (MIT, © 2026 xiufengsun); this
//! is an independent Rust implementation, with rules that mirror it marked
//! `Mirrors TokenTracker (MIT)`.

mod parsers;
mod pricing;
mod query;
mod scan;
mod sources;
mod store;
mod time;
mod timing;
mod types;

#[cfg(test)]
mod tests;

pub use types::{
    EventsPage, EventsRequest, ModelPrices, PriceInfo, QueryRequest, QueryResponse, ScanSummary,
    SourceStatus, UsageStatRow,
};

use scan::{ScanMode, ScanProgress};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, LazyLock, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

pub const SCAN_PROGRESS_EVENT: &str = "usage-stats://scan-progress";
pub const CHANGED_EVENT: &str = "usage-stats://changed";

const STARTUP_DELAY: Duration = Duration::from_secs(3);
const BACKGROUND_INTERVAL: Duration = Duration::from_secs(120);
/// The background loop stops once no plugin has asked for usage this long
/// (plugin disabled / uninstalled / app idle); the next call restarts it.
const BACKGROUND_IDLE_STOP_MS: i64 = 10 * 60_000;
/// `query` refreshes in the background when the last scan is older.
const STALE_AFTER_MS: i64 = 60_000;
/// Opening the account page downloads the price table again once it is this
/// old: vendors change prices and release models between CC GUI versions.
const PRICES_STALE_AFTER_MS: i64 = 24 * 60 * 60_000;
/// How long a failed download (offline, blocked) is left alone.
const PRICES_RETRY_AFTER_MS: i64 = 60 * 60_000;
const PROGRESS_THROTTLE: Duration = Duration::from_millis(200);

/// One scan at a time; holders run the blocking scan to completion.
static SCAN_LOCK: LazyLock<Arc<tokio::sync::Mutex<()>>> =
    LazyLock::new(|| Arc::new(tokio::sync::Mutex::new(())));
static SCANNING: AtomicBool = AtomicBool::new(false);
static LAST_SCAN_MS: AtomicI64 = AtomicI64::new(0);
/// Last time the account page started a price table download (epoch ms).
static LAST_PRICE_TRY_MS: AtomicI64 = AtomicI64::new(0);
static BACKGROUND_STARTED: AtomicBool = AtomicBool::new(false);
/// Last time a granted plugin call asked for usage (epoch ms).
static LAST_DEMAND_MS: AtomicI64 = AtomicI64::new(0);
/// Emit target for scans started without a handle (query's refresh).
static APP: OnceLock<AppHandle> = OnceLock::new();

fn db_path() -> PathBuf {
    crate::paths::app_home().join("usage-stats.db")
}

/// Grouped usage for a local date range. Returns current data at once; if
/// the index is older than a minute an incremental scan starts in the
/// background and the response says `scanning: true`.
pub async fn query(req: QueryRequest) -> Result<QueryResponse, String> {
    let valid = query::validate(&req)?;
    let db = db_path();
    let mut response = tokio::task::spawn_blocking(move || {
        let conn = store::open(&db)?;
        let scanned_at = store::get_meta_i64(&conn, "last_scan_at").ok().flatten();
        let mut response = query::run(&conn, &valid, &pricing::current())?;
        response.scanned_at = scanned_at;
        Ok::<_, String>(response)
    })
    .await
    .map_err(|e| format!("usage query task: {e}"))??;
    if let Some(at) = response.scanned_at {
        LAST_SCAN_MS.fetch_max(at, Ordering::SeqCst);
    }
    refresh_if_stale();
    response.scanning = SCANNING.load(Ordering::SeqCst);
    Ok(response)
}

/// `query` for a host page the user opened (设置 → 账号). Remembers the app
/// handle so the stale-refresh scan `query` may start emits `CHANGED_EVENT`
/// when it lands, but does NOT start the plugin background loop: the page
/// asks again on its own refresh, nothing keeps walking the logs after it.
/// Answers with the price table at hand; if that is over a day old, a fresh
/// one is downloaded meanwhile and `CHANGED_EVENT` makes the page ask again.
pub async fn query_for_page(app: &AppHandle, req: QueryRequest) -> Result<QueryResponse, String> {
    remember_app(app);
    let response = query(req).await?;
    refresh_prices_if_stale(app);
    Ok(response)
}

/// One page of individual responses, newest first, with cost and duration.
/// Reads the index as it is: the page's `query_for_page` call already keeps
/// it fresh, so this never starts a scan.
pub async fn events(req: EventsRequest) -> Result<EventsPage, String> {
    let valid = query::validate_events(&req)?;
    let db = db_path();
    let mut page = tokio::task::spawn_blocking(move || {
        let conn = store::open(&db)?;
        let scanned_at = store::get_meta_i64(&conn, "last_scan_at").ok().flatten();
        let mut page = query::run_events(&conn, &valid, &pricing::current())?;
        page.scanned_at = scanned_at;
        Ok::<_, String>(page)
    })
    .await
    .map_err(|e| format!("usage events task: {e}"))??;
    page.scanning = SCANNING.load(Ordering::SeqCst);
    Ok(page)
}

/// Unit prices each of `models` is costed with, and the table in use.
pub async fn model_prices(models: Vec<String>) -> Result<ModelPrices, String> {
    if models.len() > query::MAX_PRICE_MODELS {
        return Err(format!("at most {} models per call", query::MAX_PRICE_MODELS));
    }
    tokio::task::spawn_blocking(move || {
        let table = pricing::current();
        ModelPrices {
            info: table.info(),
            models: query::model_prices(&models, &table),
        }
    })
    .await
    .map_err(|e| format!("model prices task: {e}"))
}

/// Each source's roots, file count and readability (readdir only).
pub async fn sources() -> Result<Vec<SourceStatus>, String> {
    let db = db_path();
    tokio::task::spawn_blocking(move || {
        let last_scans = last_scan_times(&db);
        sources::default_specs()
            .iter()
            .map(|spec| {
                let discovery = sources::discover(spec);
                let last = last_scans.get(spec.engine.id()).copied();
                sources::status_of(spec, &discovery, last)
            })
            .collect()
    })
    .await
    .map_err(|e| format!("usage sources task: {e}"))
}

/// Incremental scan now (waits for a running scan to finish first).
pub async fn refresh(app: AppHandle) -> Result<ScanSummary, String> {
    remember_app(&app);
    let permit = ScanPermit::acquire().await;
    run_scan(permit, ScanMode::Incremental, Some(app)).await
}

/// Forget the index and rebuild it from the logs. Readers keep the old
/// numbers until the rebuild commits.
pub async fn rescan(app: AppHandle) -> Result<ScanSummary, String> {
    remember_app(&app);
    let permit = ScanPermit::acquire().await;
    run_scan(permit, ScanMode::Full, Some(app)).await
}

pub async fn prices() -> Result<PriceInfo, String> {
    tokio::task::spawn_blocking(|| pricing::current().info())
        .await
        .map_err(|e| format!("price table task: {e}"))
}

/// Download LiteLLM's public price table and switch to it.
pub async fn update_prices() -> Result<PriceInfo, String> {
    pricing::update().await
}

fn refresh_prices_if_stale(app: &AppHandle) {
    let now = time::now_ms();
    let last_try = LAST_PRICE_TRY_MS.load(Ordering::SeqCst);
    if !prices_due(now, pricing::current().fetched_at(), last_try) {
        return;
    }
    // The page sends two queries at once; only one of them downloads.
    if LAST_PRICE_TRY_MS
        .compare_exchange(last_try, now, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        match pricing::update().await {
            Ok(_) => emit(
                &app,
                CHANGED_EVENT,
                &ChangedPayload {
                    scanned_at: LAST_SCAN_MS.load(Ordering::SeqCst),
                },
            ),
            Err(error) => {
                eprintln!("[usage-stats] price table not refreshed, keeping the current one: {error}")
            }
        }
    });
}

fn prices_due(now_ms: i64, fetched_at_ms: i64, last_try_ms: i64) -> bool {
    now_ms - fetched_at_ms >= PRICES_STALE_AFTER_MS && now_ms - last_try_ms >= PRICES_RETRY_AFTER_MS
}

/// Called on every granted `usage.read` call: scan ~3 s after the first one,
/// then every 2 minutes while plugins keep asking. Stops after
/// `BACKGROUND_IDLE_STOP_MS` without a call so a disabled or uninstalled
/// plugin does not leave CC GUI walking the CLIs' logs. Never panics the
/// app — failures are logged with context only.
pub fn start_background(app: AppHandle) {
    remember_app(&app);
    LAST_DEMAND_MS.store(time::now_ms(), Ordering::SeqCst);
    if BACKGROUND_STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(STARTUP_DELAY).await;
        loop {
            if let Some(permit) = ScanPermit::try_acquire() {
                if let Err(error) = run_scan(permit, ScanMode::Incremental, Some(app.clone())).await
                {
                    eprintln!("[usage-stats] background scan failed: {error}");
                }
            }
            tokio::time::sleep(BACKGROUND_INTERVAL).await;
            if background_idle(time::now_ms(), LAST_DEMAND_MS.load(Ordering::SeqCst)) {
                BACKGROUND_STARTED.store(false, Ordering::SeqCst);
                // A call that raced the decision restarts the loop itself.
                if !background_idle(time::now_ms(), LAST_DEMAND_MS.load(Ordering::SeqCst))
                    && !BACKGROUND_STARTED.swap(true, Ordering::SeqCst)
                {
                    continue;
                }
                break;
            }
        }
    });
}

fn background_idle(now_ms: i64, last_demand_ms: i64) -> bool {
    now_ms - last_demand_ms > BACKGROUND_IDLE_STOP_MS
}

fn remember_app(app: &AppHandle) {
    let _ = APP.set(app.clone());
}

fn refresh_if_stale() {
    if time::now_ms() - LAST_SCAN_MS.load(Ordering::SeqCst) < STALE_AFTER_MS {
        return;
    }
    let Some(permit) = ScanPermit::try_acquire() else {
        return; // already scanning
    };
    let app = APP.get().cloned();
    tauri::async_runtime::spawn(async move {
        if let Err(error) = run_scan(permit, ScanMode::Incremental, app).await {
            eprintln!("[usage-stats] refresh scan failed: {error}");
        }
    });
}

/// Held for the whole scan; `SCANNING` mirrors it.
struct ScanPermit {
    _guard: tokio::sync::OwnedMutexGuard<()>,
}

impl ScanPermit {
    fn new(guard: tokio::sync::OwnedMutexGuard<()>) -> Self {
        SCANNING.store(true, Ordering::SeqCst);
        Self { _guard: guard }
    }

    fn try_acquire() -> Option<Self> {
        Arc::clone(&SCAN_LOCK).try_lock_owned().ok().map(Self::new)
    }

    async fn acquire() -> Self {
        Self::new(Arc::clone(&SCAN_LOCK).lock_owned().await)
    }
}

impl Drop for ScanPermit {
    fn drop(&mut self) {
        SCANNING.store(false, Ordering::SeqCst);
    }
}

async fn run_scan(
    permit: ScanPermit,
    mode: ScanMode,
    app: Option<AppHandle>,
) -> Result<ScanSummary, String> {
    let db = db_path();
    let task_app = app.clone();
    // The permit moves into the blocking task: a caller that stops waiting
    // does not release the lock while the scan is still writing.
    let summary = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let mut conn = store::open(&db)?;
        let mut reporter = ProgressReporter::new(task_app);
        let summary = scan::run(&mut conn, &sources::default_specs(), mode, &mut |p| {
            reporter.report(p)
        })?;
        LAST_SCAN_MS.fetch_max(summary.scanned_at, Ordering::SeqCst);
        Ok::<_, String>(summary)
    })
    .await
    .map_err(|e| format!("usage scan task: {e}"))??;
    if summary.events_added > 0 || mode == ScanMode::Full {
        if let Some(app) = &app {
            emit(
                app,
                CHANGED_EVENT,
                &ChangedPayload {
                    scanned_at: summary.scanned_at,
                },
            );
        }
    }
    Ok(summary)
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ChangedPayload {
    scanned_at: i64,
}

/// Progress events at most every 200 ms; the final event always goes out.
struct ProgressReporter {
    app: Option<AppHandle>,
    last: Option<Instant>,
}

impl ProgressReporter {
    fn new(app: Option<AppHandle>) -> Self {
        Self { app, last: None }
    }

    fn report(&mut self, progress: &ScanProgress) {
        let Some(app) = &self.app else {
            return;
        };
        let due = self.last.is_none_or(|at| at.elapsed() >= PROGRESS_THROTTLE);
        if due || progress.finished {
            self.last = Some(Instant::now());
            emit(app, SCAN_PROGRESS_EVENT, progress);
        }
    }
}

/// Through the app's broadcaster when present, so LAN web clients see the
/// same events as the webview.
fn emit(app: &AppHandle, name: &str, payload: &impl serde::Serialize) {
    if let Some(state) = app.try_state::<crate::AppState>() {
        if let Ok(json) = serde_json::to_string(payload) {
            use crate::event_sink::Emit;
            state.emitters.emit_json(name, &json);
        }
        return;
    }
    let _ = app.emit(name, payload);
}

fn last_scan_times(db: &std::path::Path) -> HashMap<String, i64> {
    let Ok(conn) = store::open(db) else {
        return HashMap::new();
    };
    types::Engine::ALL
        .iter()
        .filter_map(|engine| {
            let key = format!("last_scan_at:{}", engine.id());
            let at = store::get_meta_i64(&conn, &key).ok().flatten()?;
            Some((engine.id().to_string(), at))
        })
        .collect()
}
