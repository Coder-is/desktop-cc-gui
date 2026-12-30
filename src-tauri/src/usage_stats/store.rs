//! `usage-stats.db`: per-file read cursors, deduplicated usage events and the
//! Codex fork lineage. Own file (not app.db) so a full rebuild is a cheap
//! table wipe and never touches session data.

use super::timing::{SPEED_MIN_DURATION_MS, SPEED_MIN_OUTPUT};
use super::types::{Tokens, UsageEvent};
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::HashMap;
use std::path::Path;

/// Bump only when existing rows cannot be kept: an older DB is wiped and
/// rebuilt from the logs on next open, and that loses the usage whose logs
/// the CLIs already deleted. New nullable columns go in `ADDED_COLUMNS`
/// instead — added in place, version unchanged, so an older CC GUI still
/// opens the file and simply ignores them.
const SCHEMA_VERSION: &str = "1";

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS files (
    path      TEXT PRIMARY KEY,
    engine    TEXT NOT NULL,
    size      INTEGER NOT NULL,
    mtime_ms  INTEGER NOT NULL,
    offset    INTEGER NOT NULL,
    head_len  INTEGER NOT NULL,
    head_hash TEXT NOT NULL,
    state     TEXT
);
CREATE TABLE IF NOT EXISTS events (
    key         TEXT PRIMARY KEY,
    ts_ms       INTEGER NOT NULL,
    engine      TEXT NOT NULL,
    model       TEXT NOT NULL,
    project     TEXT,
    session_id  TEXT,
    input       INTEGER NOT NULL,
    output      INTEGER NOT NULL,
    cache_read  INTEGER NOT NULL,
    cache_write INTEGER NOT NULL,
    reasoning   INTEGER NOT NULL,
    duration_ms INTEGER
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS events_ts ON events(ts_ms);
CREATE TABLE IF NOT EXISTS codex_lineage (
    session_id TEXT PRIMARY KEY,
    root_id    TEXT NOT NULL
);
";

/// `events` columns added after the first release, with their type. Rows
/// scanned before a column existed read NULL there.
const ADDED_COLUMNS: [(&str, &str); 1] = [
    // Request duration (ms); NULL = unknown.
    ("duration_ms", "INTEGER"),
];

const DROP_ALL: &str = "
DROP TABLE IF EXISTS meta;
DROP TABLE IF EXISTS files;
DROP TABLE IF EXISTS events;
DROP TABLE IF EXISTS codex_lineage;
";

/// Read position and identity of one log file.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Cursor {
    pub path: String,
    pub engine: String,
    /// File length when last read (the read stops there).
    pub size: i64,
    pub mtime_ms: i64,
    /// Byte offset after the last complete line consumed.
    pub offset: i64,
    /// Length and hash of the file head, to detect a replaced file.
    pub head_len: i64,
    pub head_hash: String,
    /// Parser carry-over state (JSON).
    pub state: Option<String>,
}

/// One aggregated group before pricing.
#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct AggRow {
    pub bucket: String,
    pub engine: String,
    pub model: String,
    pub project: Option<String>,
    pub sessions: i64,
    pub requests: i64,
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_write: i64,
    pub reasoning: i64,
    /// The same tokens by prompt size: the highest of the asked limits the
    /// requests pass (0 = none), and their sums.
    pub by_prompt: Vec<(i64, Tokens)>,
    /// Requests meeting the speed rule, their output and summed duration.
    pub timed_requests: i64,
    pub timed_output: i64,
    pub timed_ms: i64,
}

/// One stored response, as listed on the 请求明细 page.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct EventRecord {
    pub ts_ms: i64,
    pub engine: String,
    pub model: String,
    pub project: Option<String>,
    pub tokens: Tokens,
    pub duration_ms: Option<i64>,
}

/// Which stored responses a page lists: `[from_ms, to_ms)`, optionally one
/// engine and one model.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct EventFilter {
    pub from_ms: i64,
    pub to_ms: i64,
    pub engine: Option<String>,
    pub model: Option<String>,
}

pub(crate) fn open(path: &Path) -> Result<Connection, String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("create {}: {e}", parent.display()))?;
    }
    // Holds project paths: keep it owner-only, like app.db.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path);
        if let Err(e) = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)) {
            eprintln!("[usage-stats] chmod 0600 {}: {e}", path.display());
        }
    }
    let conn = Connection::open(path).map_err(|e| format!("open usage-stats db: {e}"))?;
    configure(&conn).map_err(|e| format!("configure usage-stats db: {e}"))?;
    migrate(&conn).map_err(|e| format!("migrate usage-stats db: {e}"))?;
    Ok(conn)
}

fn configure(conn: &Connection) -> rusqlite::Result<()> {
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "synchronous", "NORMAL")?;
    conn.busy_timeout(std::time::Duration::from_secs(5))
}

fn migrate(conn: &Connection) -> rusqlite::Result<()> {
    // Pure read first: a query must not need the write lock a full rebuild
    // holds for its whole duration.
    let version: Option<String> = conn
        .query_row(
            "SELECT value FROM meta WHERE key = 'schema_version'",
            [],
            |r| r.get(0),
        )
        .optional()
        .unwrap_or(None);
    if version.as_deref() == Some(SCHEMA_VERSION) {
        return add_missing_columns(conn);
    }
    // Only a fresh or pre-release database lands here. Never route a
    // released schema through this wipe: events whose logs the CLI already
    // deleted cannot be rebuilt (see `reset_cursors`); extend `ADDED_COLUMNS`.
    conn.execute_batch(DROP_ALL)?;
    conn.execute_batch(SCHEMA)?;
    set_meta(conn, "schema_version", SCHEMA_VERSION)
}

/// Add each `ADDED_COLUMNS` entry the `events` table lacks, in place. Reads
/// the table info first, so an up-to-date file needs no write lock.
fn add_missing_columns(conn: &Connection) -> rusqlite::Result<()> {
    for (name, kind) in ADDED_COLUMNS {
        if has_column(conn, name)? {
            continue;
        }
        if let Err(error) = conn.execute_batch(&format!("ALTER TABLE events ADD COLUMN {name} {kind}")) {
            // Another connection may have added it in between.
            if !has_column(conn, name)? {
                return Err(error);
            }
        }
    }
    Ok(())
}

fn has_column(conn: &Connection, name: &str) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT COUNT(*) FROM pragma_table_info('events') WHERE name = ?1",
        [name],
        |r| r.get::<_, i64>(0),
    )
    .map(|n| n > 0)
}

/// Full rescan: forget every cursor and lineage pair so every log on disk is
/// read again from byte 0. Events are kept on purpose — the CLIs delete their
/// own logs (Claude Code after 30 days by default), so wiping events would
/// permanently lose usage that can no longer be rebuilt. Re-read events
/// upsert onto their stable keys, which corrects them in place.
pub(crate) fn reset_cursors(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "DELETE FROM files; DELETE FROM codex_lineage;
         DELETE FROM meta WHERE key <> 'schema_version';",
    )
}

pub(crate) fn get_meta(conn: &Connection, key: &str) -> rusqlite::Result<Option<String>> {
    conn.query_row("SELECT value FROM meta WHERE key = ?1", [key], |r| r.get(0))
        .optional()
}

pub(crate) fn set_meta(conn: &Connection, key: &str, value: &str) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO meta(key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )
    .map(|_| ())
}

pub(crate) fn get_meta_i64(conn: &Connection, key: &str) -> rusqlite::Result<Option<i64>> {
    Ok(get_meta(conn, key)?.and_then(|v| v.parse().ok()))
}

pub(crate) fn cursors_for(
    conn: &Connection,
    engine: &str,
) -> rusqlite::Result<HashMap<String, Cursor>> {
    let mut stmt = conn.prepare(
        "SELECT path, engine, size, mtime_ms, offset, head_len, head_hash, state
         FROM files WHERE engine = ?1",
    )?;
    let rows = stmt.query_map([engine], |r| {
        Ok(Cursor {
            path: r.get(0)?,
            engine: r.get(1)?,
            size: r.get(2)?,
            mtime_ms: r.get(3)?,
            offset: r.get(4)?,
            head_len: r.get(5)?,
            head_hash: r.get(6)?,
            state: r.get(7)?,
        })
    })?;
    rows.map(|row| row.map(|c| (c.path.clone(), c))).collect()
}

pub(crate) fn save_cursor(conn: &Connection, cursor: &Cursor) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO files(path, engine, size, mtime_ms, offset, head_len, head_hash, state)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT(path) DO UPDATE SET engine = excluded.engine, size = excluded.size,
           mtime_ms = excluded.mtime_ms, offset = excluded.offset, head_len = excluded.head_len,
           head_hash = excluded.head_hash, state = excluded.state",
        params![
            cursor.path,
            cursor.engine,
            cursor.size,
            cursor.mtime_ms,
            cursor.offset,
            cursor.head_len,
            cursor.head_hash,
            cursor.state
        ],
    )
    .map(|_| ())
}

/// Drop cursors of files no longer on disk. Their events stay: usage
/// outlives the CLI's own log cleanup.
pub(crate) fn prune_cursors(
    conn: &Connection,
    engine: &str,
    keep: &[String],
) -> rusqlite::Result<usize> {
    let existing = cursors_for(conn, engine)?;
    let keep: std::collections::HashSet<&str> = keep.iter().map(String::as_str).collect();
    let mut removed = 0;
    for path in existing.keys().filter(|p| !keep.contains(p.as_str())) {
        removed += conn.execute("DELETE FROM files WHERE path = ?1", [path])?;
    }
    Ok(removed)
}

/// Upsert one event. Usage numbers and model follow the latest line (last
/// write wins); the earliest timestamp and the first known session/project
/// are kept so a resumed or forked copy does not move history. The duration
/// keeps the longest one seen: later blocks of one response extend it, and a
/// replayed copy (re-stamped within milliseconds, so no duration) never
/// shortens it. Returns true when a row was inserted or actually changed.
pub(crate) fn upsert_event(conn: &Connection, event: &UsageEvent) -> rusqlite::Result<bool> {
    let mut stmt = conn.prepare_cached(
        "INSERT INTO events(key, ts_ms, engine, model, project, session_id,
                            input, output, cache_read, cache_write, reasoning, duration_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
         ON CONFLICT(key) DO UPDATE SET
           ts_ms = MIN(events.ts_ms, excluded.ts_ms),
           model = excluded.model,
           project = COALESCE(events.project, excluded.project),
           session_id = COALESCE(events.session_id, excluded.session_id),
           input = excluded.input, output = excluded.output,
           cache_read = excluded.cache_read, cache_write = excluded.cache_write,
           reasoning = excluded.reasoning,
           duration_ms = CASE
             WHEN excluded.duration_ms IS NULL THEN events.duration_ms
             WHEN events.duration_ms IS NULL THEN excluded.duration_ms
             ELSE MAX(events.duration_ms, excluded.duration_ms) END
         WHERE excluded.ts_ms < events.ts_ms
            OR events.model IS NOT excluded.model
            OR (events.project IS NULL AND excluded.project IS NOT NULL)
            OR (events.session_id IS NULL AND excluded.session_id IS NOT NULL)
            OR events.input <> excluded.input OR events.output <> excluded.output
            OR events.cache_read <> excluded.cache_read
            OR events.cache_write <> excluded.cache_write
            OR events.reasoning <> excluded.reasoning
            OR (excluded.duration_ms IS NOT NULL
                AND (events.duration_ms IS NULL OR excluded.duration_ms > events.duration_ms))",
    )?;
    let t = &event.tokens;
    let changed = stmt.execute(params![
        event.key,
        event.ts_ms,
        event.engine,
        event.model,
        event.project,
        event.session_id,
        t.input,
        t.output,
        t.cache_read,
        t.cache_write,
        t.reasoning,
        event.duration_ms
    ])?;
    Ok(changed > 0)
}

pub(crate) fn load_lineage(conn: &Connection) -> rusqlite::Result<HashMap<String, String>> {
    let mut stmt = conn.prepare("SELECT session_id, root_id FROM codex_lineage")?;
    let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
    rows.collect()
}

pub(crate) fn save_lineage(conn: &Connection, pairs: &[(String, String)]) -> rusqlite::Result<()> {
    let mut stmt = conn.prepare_cached(
        "INSERT INTO codex_lineage(session_id, root_id) VALUES (?1, ?2)
         ON CONFLICT(session_id) DO UPDATE SET root_id = excluded.root_id",
    )?;
    for (session, root) in pairs {
        stmt.execute(params![session, root])?;
    }
    Ok(())
}

/// Group events in `[from_ms, to_ms)` by local bucket × engine × model ×
/// project. Buckets are computed in SQL from the fixed UTC offset. `limits`
/// (ascending) are the prompt sizes that change a price: they only split the
/// tokens in `by_prompt`. All of it in one pass over the events — on a large
/// index that pass is what the page waits for.
pub(crate) fn aggregate(
    conn: &Connection,
    from_ms: i64,
    to_ms: i64,
    hourly: bool,
    tz_offset_minutes: i32,
    limits: &[i64],
) -> rusqlite::Result<Vec<AggRow>> {
    let format = if hourly { "%Y-%m-%dT%H" } else { "%Y-%m-%d" };
    let offset_ms = i64::from(tz_offset_minutes) * 60_000;
    // Numbers from the price table, so they can go into the text.
    let size = limits.iter().fold("0".to_string(), |below, limit| {
        format!("CASE WHEN prompt > {limit} THEN {limit} ELSE {below} END")
    });
    let mut stmt = conn.prepare(&format!(
        "SELECT strftime(?1, (ts_ms + ?2) / 1000, 'unixepoch') AS bucket,
                engine, model, project, session_id, {size} AS size, COUNT(*),
                SUM(input), SUM(output), SUM(cache_read), SUM(cache_write), SUM(reasoning),
                SUM(timed), SUM(timed * output), SUM(timed * duration_ms)
         FROM (SELECT *, input + cache_read + cache_write AS prompt,
                      (duration_ms >= ?5 AND output >= ?6) IS 1 AS timed
               FROM events WHERE ts_ms >= ?3 AND ts_ms < ?4)
         GROUP BY bucket, engine, model, project, session_id, size
         ORDER BY bucket, engine, model, project, session_id, size"
    ))?;
    let mut rows = stmt.query(params![
        format,
        offset_ms,
        from_ms,
        to_ms,
        SPEED_MIN_DURATION_MS,
        SPEED_MIN_OUTPUT
    ])?;
    let mut groups: Vec<AggRow> = Vec::new();
    let mut last_session: Option<String> = None;
    while let Some(r) = rows.next()? {
        let (bucket, engine, model): (String, String, String) = (r.get(0)?, r.get(1)?, r.get(2)?);
        let project: Option<String> = r.get(3)?;
        let session: Option<String> = r.get(4)?;
        let same_group = groups.last().is_some_and(|g| {
            g.bucket == bucket && g.engine == engine && g.model == model && g.project == project
        });
        if !same_group {
            groups.push(AggRow {
                bucket,
                engine,
                model,
                project,
                ..AggRow::default()
            });
        }
        let Some(group) = groups.last_mut() else {
            continue;
        };
        // Sorted by session, so a new one is one the row before did not have.
        if session.is_some() && !(same_group && session == last_session) {
            group.sessions += 1;
        }
        last_session = session;
        let size: i64 = r.get(5)?;
        let tokens = Tokens {
            input: r.get(7)?,
            output: r.get(8)?,
            cache_read: r.get(9)?,
            cache_write: r.get(10)?,
            reasoning: r.get(11)?,
        };
        group.requests += r.get::<_, i64>(6)?;
        group.input += tokens.input;
        group.output += tokens.output;
        group.cache_read += tokens.cache_read;
        group.cache_write += tokens.cache_write;
        group.reasoning += tokens.reasoning;
        match group.by_prompt.iter_mut().find(|(limit, _)| *limit == size) {
            Some((_, sum)) => sum.add(&tokens),
            None => group.by_prompt.push((size, tokens)),
        }
        group.timed_requests += r.get::<_, i64>(12)?;
        group.timed_output += r.get::<_, i64>(13)?;
        // NULL × 0 is NULL: untimed rows add nothing.
        group.timed_ms += r.get::<_, Option<i64>>(14)?.unwrap_or(0);
    }
    Ok(groups)
}

/// Responses matching `filter`, newest first (`offset` / `limit` page), plus
/// how many match in total.
pub(crate) fn events_page(
    conn: &Connection,
    filter: &EventFilter,
    offset: i64,
    limit: i64,
) -> rusqlite::Result<(Vec<EventRecord>, i64)> {
    const WHERE: &str = "ts_ms >= ?1 AND ts_ms < ?2
                         AND (?3 IS NULL OR engine = ?3) AND (?4 IS NULL OR model = ?4)";
    let total: i64 = conn.query_row(
        &format!("SELECT COUNT(*) FROM events WHERE {WHERE}"),
        params![filter.from_ms, filter.to_ms, filter.engine, filter.model],
        |r| r.get(0),
    )?;
    // `key` breaks ties so pages never overlap; the ts index carries the
    // primary key, so this order still walks the index.
    let mut stmt = conn.prepare(&format!(
        "SELECT ts_ms, engine, model, project, input, output, cache_read, cache_write,
                reasoning, duration_ms
         FROM events WHERE {WHERE}
         ORDER BY ts_ms DESC, key DESC
         LIMIT ?5 OFFSET ?6"
    ))?;
    let rows = stmt.query_map(
        params![
            filter.from_ms,
            filter.to_ms,
            filter.engine,
            filter.model,
            limit,
            offset
        ],
        |r| {
            Ok(EventRecord {
                ts_ms: r.get(0)?,
                engine: r.get(1)?,
                model: r.get(2)?,
                project: r.get(3)?,
                tokens: Tokens {
                    input: r.get(4)?,
                    output: r.get(5)?,
                    cache_read: r.get(6)?,
                    cache_write: r.get(7)?,
                    reasoning: r.get(8)?,
                },
                duration_ms: r.get(9)?,
            })
        },
    )?;
    Ok((rows.collect::<rusqlite::Result<_>>()?, total))
}

pub(crate) fn first_event_ms(conn: &Connection) -> rusqlite::Result<Option<i64>> {
    conn.query_row("SELECT MIN(ts_ms) FROM events", [], |r| r.get(0))
}

#[cfg(test)]
pub(crate) fn event_count(conn: &Connection) -> i64 {
    conn.query_row("SELECT COUNT(*) FROM events", [], |r| r.get(0))
        .unwrap_or(-1)
}
