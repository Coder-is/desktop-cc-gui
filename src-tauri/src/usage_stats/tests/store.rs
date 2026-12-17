//! `usage-stats.db` migrations: an index written before request durations
//! were kept must open in place, keep every row (usage whose log the CLI
//! already deleted cannot be rebuilt) and gain the column.

use super::*;
use crate::usage_stats::store;
use crate::usage_stats::time::parse_iso_ms;
use crate::usage_stats::types::Tokens;
use rusqlite::{params, Connection};

/// The `events` / `files` / `codex_lineage` schema as first released.
const V1_SCHEMA: &str = "
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE files (
    path TEXT PRIMARY KEY, engine TEXT NOT NULL, size INTEGER NOT NULL,
    mtime_ms INTEGER NOT NULL, offset INTEGER NOT NULL, head_len INTEGER NOT NULL,
    head_hash TEXT NOT NULL, state TEXT
);
CREATE TABLE events (
    key TEXT PRIMARY KEY, ts_ms INTEGER NOT NULL, engine TEXT NOT NULL,
    model TEXT NOT NULL, project TEXT, session_id TEXT, input INTEGER NOT NULL,
    output INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL,
    reasoning INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX events_ts ON events(ts_ms);
CREATE TABLE codex_lineage (session_id TEXT PRIMARY KEY, root_id TEXT NOT NULL);
INSERT INTO meta(key, value) VALUES ('schema_version', '1'), ('last_scan_at', '1793000000000');
";

fn columns(conn: &Connection) -> Vec<String> {
    conn.prepare("SELECT name FROM pragma_table_info('events') ORDER BY cid")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap()
}

/// A v1 index holding 1000 events (their logs long gone), a cursor and a
/// lineage pair — written with a raw connection, as the old build did.
fn write_v1_index(path: &std::path::Path) {
    let conn = Connection::open(path).unwrap();
    conn.execute_batch(V1_SCHEMA).unwrap();
    let mut insert = conn
        .prepare(
            "INSERT INTO events(key, ts_ms, engine, model, project, session_id,
                                input, output, cache_read, cache_write, reasoning)
             VALUES (?1, ?2, 'claude', 'claude-opus-4-5', '/old', 's', ?3, ?4, 0, 0, 0)",
        )
        .unwrap();
    for i in 0..1000i64 {
        insert
            .execute(params![format!("claude:old-{i}:r"), 1_780_000_000_000 + i * 60_000, i, 2 * i])
            .unwrap();
    }
    conn.execute(
        "INSERT INTO files VALUES ('/logs/a.jsonl', 'claude', 10, 20, 10, 10, 'abc', NULL)",
        [],
    )
    .unwrap();
    conn.execute("INSERT INTO codex_lineage VALUES ('child', 'root')", []).unwrap();
}

#[test]
fn v1_index_gains_duration_in_place_and_keeps_every_row() {
    let scratch = Scratch::new("store-migrate");
    let path = scratch.path("usage-stats.db");
    write_v1_index(&path);

    let conn = store::open(&path).unwrap();
    assert!(columns(&conn).contains(&"duration_ms".to_string()));
    assert_eq!(store::event_count(&conn), 1000, "no row lost");
    let (input, output, duration): (i64, i64, Option<i64>) = conn
        .query_row(
            "SELECT input, output, duration_ms FROM events WHERE key = 'claude:old-999:r'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap();
    assert_eq!((input, output, duration), (999, 1998, None), "old rows read as unknown duration");
    // Cursors, lineage and scan time survive too: no forced re-scan.
    assert_eq!(store::cursors_for(&conn, "claude").unwrap().len(), 1);
    assert_eq!(store::load_lineage(&conn).unwrap().get("child").map(String::as_str), Some("root"));
    assert_eq!(store::get_meta_i64(&conn, "last_scan_at").unwrap(), Some(1_793_000_000_000));
    // Version unchanged: an older CC GUI (which wipes on any other version)
    // still opens this file and simply ignores the new column.
    assert_eq!(store::get_meta(&conn, "schema_version").unwrap().as_deref(), Some("1"));

    // New scans write durations next to the old rows.
    let event = UsageEvent {
        key: "claude:new:r".into(),
        ts_ms: parse_iso_ms("2026-12-17T08:00:00Z").unwrap(),
        engine: "claude",
        model: "claude-opus-4-5".into(),
        project: Some("/new".into()),
        session_id: Some("s2".into()),
        tokens: Tokens { input: 1, output: 500, ..Tokens::default() },
        duration_ms: Some(5_000),
    };
    assert!(store::upsert_event(&conn, &event).unwrap());
    drop(conn);

    // Reopening is a no-op: same rows, one duration column.
    let conn = store::open(&path).unwrap();
    assert_eq!(store::event_count(&conn), 1001);
    assert_eq!(columns(&conn).iter().filter(|c| *c == "duration_ms").count(), 1);
    let stored: Option<i64> = conn
        .query_row("SELECT duration_ms FROM events WHERE key = 'claude:new:r'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(stored, Some(5_000));
}

#[test]
fn an_older_build_can_still_write_the_migrated_file() {
    let scratch = Scratch::new("store-downgrade");
    let path = scratch.path("usage-stats.db");
    write_v1_index(&path);
    drop(store::open(&path).unwrap());
    // What the previous release's upsert does: name its 11 columns only.
    let old = Connection::open(&path).unwrap();
    old.execute(
        "INSERT INTO events(key, ts_ms, engine, model, project, session_id,
                            input, output, cache_read, cache_write, reasoning)
         VALUES ('claude:from-old-build:r', 1, 'claude', 'm', NULL, NULL, 1, 1, 0, 0, 0)",
        [],
    )
    .unwrap();
    let conn = store::open(&path).unwrap();
    assert_eq!(store::event_count(&conn), 1001);
}

#[test]
fn fresh_index_has_the_duration_column() {
    let scratch = Scratch::new("store-fresh");
    let conn = scratch.db();
    assert!(columns(&conn).contains(&"duration_ms".to_string()));
    assert_eq!(store::get_meta(&conn, "schema_version").unwrap().as_deref(), Some("1"));
}

fn event_with(key: &str, ts: &str, output: i64, duration_ms: Option<i64>) -> UsageEvent {
    UsageEvent {
        key: key.into(),
        ts_ms: parse_iso_ms(ts).unwrap(),
        engine: "claude",
        model: "m".into(),
        project: None,
        session_id: None,
        tokens: Tokens { input: 1, output, ..Tokens::default() },
        duration_ms,
    }
}

fn duration_of(conn: &Connection, key: &str) -> Option<i64> {
    conn.query_row("SELECT duration_ms FROM events WHERE key = ?1", [key], |r| r.get(0))
        .unwrap()
}

#[test]
fn duration_upsert_keeps_the_longest_and_never_forgets_one() {
    let scratch = Scratch::new("store-duration");
    let conn = scratch.db();
    // Blocks of one response: each later block extends the duration.
    store::upsert_event(&conn, &event_with("k", "2026-12-17T08:00:01Z", 10, Some(1_000))).unwrap();
    assert!(store::upsert_event(&conn, &event_with("k", "2026-12-17T08:00:03Z", 90, Some(3_000))).unwrap());
    assert_eq!(duration_of(&conn, "k"), Some(3_000));
    // A copy without timing (old scan, re-stamped replay) keeps it.
    assert!(!store::upsert_event(&conn, &event_with("k", "2026-12-17T08:00:03Z", 90, None)).unwrap());
    assert!(!store::upsert_event(&conn, &event_with("k", "2026-12-17T08:00:03Z", 90, Some(200))).unwrap());
    assert_eq!(duration_of(&conn, "k"), Some(3_000));
    // A row stored before durations were kept gains one on re-read.
    store::upsert_event(&conn, &event_with("old", "2026-12-17T07:00:00Z", 50, None)).unwrap();
    assert!(
        store::upsert_event(&conn, &event_with("old", "2026-12-17T07:00:00Z", 50, Some(2_500))).unwrap(),
        "filling a duration counts as a change"
    );
    assert_eq!(duration_of(&conn, "old"), Some(2_500));
}
