use super::*;
use crate::usage_stats::pricing::parse_snapshot;
use crate::usage_stats::query::{model_prices, run, run_events, validate, validate_events};
use crate::usage_stats::store;
use crate::usage_stats::time::parse_iso_ms;
use crate::usage_stats::types::{EventsRequest, QueryRequest, Tokens};

fn request(from: &str, to: &str, bucket: Option<&str>, tz: i32) -> QueryRequest {
    QueryRequest {
        from: from.to_string(),
        to: to.to_string(),
        bucket: bucket.map(str::to_string),
        tz_offset_minutes: tz,
        include_timing: false,
    }
}

fn event(
    key: &str,
    ts: &str,
    model: &str,
    session: &str,
    project: &str,
    tokens: Tokens,
) -> UsageEvent {
    UsageEvent {
        key: key.to_string(),
        ts_ms: parse_iso_ms(ts).unwrap(),
        engine: "claude",
        model: model.to_string(),
        project: Some(project.to_string()),
        session_id: Some(session.to_string()),
        tokens,
        duration_ms: None,
    }
}

fn tokens(input: i64, output: i64, cache_read: i64, cache_write: i64) -> Tokens {
    Tokens {
        input,
        output,
        cache_read,
        cache_write,
        reasoning: 0,
    }
}

fn seeded(scratch: &Scratch, events: &[UsageEvent]) -> rusqlite::Connection {
    let conn = scratch.db();
    for e in events {
        store::upsert_event(&conn, e).unwrap();
    }
    conn
}

fn prices() -> crate::usage_stats::pricing::PriceTable {
    parse_snapshot(
        r#"{"source":"litellm","snapshotDate":"2026-10-01","models":{
            "claude-opus-4-5":[0.000005,0.000025,5e-7,0.00000625]}}"#,
        "bundled",
        None,
    )
    .unwrap()
}

#[test]
fn local_day_buckets_follow_the_offset_across_midnight() {
    let scratch = Scratch::new("query-tz");
    // UTC 15:30 / 16:30 on the 27th = 23:30 on the 27th / 00:30 on the 28th at UTC+8.
    let conn = seeded(
        &scratch,
        &[
            event(
                "a",
                "2026-10-27T15:30:00Z",
                "claude-opus-4-5",
                "s1",
                "/w",
                tokens(10, 1, 0, 0),
            ),
            event(
                "b",
                "2026-10-27T16:30:00Z",
                "claude-opus-4-5",
                "s1",
                "/w",
                tokens(20, 2, 0, 0),
            ),
        ],
    );
    let table = prices();
    let both = run(
        &conn,
        &validate(&request("2026-10-27", "2026-10-28", None, 480)).unwrap(),
        &table,
    )
    .unwrap();
    let buckets: Vec<(&str, i64)> = both
        .rows
        .iter()
        .map(|r| (r.bucket.as_str(), r.input))
        .collect();
    assert_eq!(buckets, [("2026-10-27", 10), ("2026-10-28", 20)]);
    assert_eq!(both.first_day.as_deref(), Some("2026-10-27"));

    let only_28 = run(
        &conn,
        &validate(&request("2026-10-28", "2026-10-28", None, 480)).unwrap(),
        &table,
    )
    .unwrap();
    assert_eq!(only_28.rows.len(), 1);
    assert_eq!(only_28.rows[0].input, 20);

    let hourly = run(
        &conn,
        &validate(&request("2026-10-27", "2026-10-28", Some("hour"), 480)).unwrap(),
        &table,
    )
    .unwrap();
    let hours: Vec<&str> = hourly.rows.iter().map(|r| r.bucket.as_str()).collect();
    assert_eq!(hours, ["2026-10-27T23", "2026-10-28T00"]);

    // Same data in UTC: one day, and UTC−5 moves the first day back.
    let utc = run(
        &conn,
        &validate(&request("2026-10-27", "2026-10-27", None, 0)).unwrap(),
        &table,
    )
    .unwrap();
    assert_eq!(utc.rows.len(), 1);
    assert_eq!(utc.rows[0].requests, 2);
    let west = run(
        &conn,
        &validate(&request("2026-10-27", "2026-10-27", None, -300)).unwrap(),
        &table,
    )
    .unwrap();
    assert_eq!(west.first_day.as_deref(), Some("2026-10-27"));
}

#[test]
fn rows_group_by_engine_model_and_project_with_session_counts() {
    let scratch = Scratch::new("query-group");
    let conn = seeded(
        &scratch,
        &[
            event(
                "a",
                "2026-10-27T01:00:00Z",
                "claude-opus-4-5",
                "s1",
                "/w",
                tokens(1, 10, 100, 1000),
            ),
            event(
                "b",
                "2026-10-27T02:00:00Z",
                "claude-opus-4-5",
                "s1",
                "/w",
                tokens(2, 20, 200, 2000),
            ),
            event(
                "c",
                "2026-10-27T03:00:00Z",
                "claude-opus-4-5",
                "s2",
                "/w",
                tokens(3, 30, 300, 3000),
            ),
            event(
                "d",
                "2026-10-27T04:00:00Z",
                "claude-opus-4-5",
                "s3",
                "/other",
                tokens(4, 40, 0, 0),
            ),
        ],
    );
    let response = run(
        &conn,
        &validate(&request("2026-10-27", "2026-10-27", Some("day"), 0)).unwrap(),
        &prices(),
    )
    .unwrap();
    assert_eq!(response.rows.len(), 2);
    let other = &response.rows[0];
    assert_eq!(
        (other.project.as_deref(), other.sessions, other.requests),
        (Some("/other"), 1, 1)
    );
    let w = &response.rows[1];
    assert_eq!(
        (w.project.as_deref(), w.sessions, w.requests),
        (Some("/w"), 2, 3)
    );
    assert_eq!(
        (w.input, w.output, w.cache_read, w.cache_write),
        (6, 60, 600, 6000)
    );
    let expected = 6.0 * 0.000005 + 60.0 * 0.000025 + 600.0 * 5e-7 + 6000.0 * 0.00000625;
    assert!((w.cost.unwrap() - expected).abs() < 1e-12);
    assert!(response.unknown_models.is_empty());
}

#[test]
fn unknown_model_has_no_cost_and_is_listed() {
    let scratch = Scratch::new("query-unknown");
    let conn = seeded(
        &scratch,
        &[
            event(
                "a",
                "2026-10-27T01:00:00Z",
                "claude-opus-4-5",
                "s1",
                "/w",
                tokens(1, 1, 0, 0),
            ),
            event(
                "b",
                "2026-10-27T01:00:00Z",
                "k3.1-pro",
                "s1",
                "/w",
                tokens(5, 5, 0, 0),
            ),
        ],
    );
    let response = run(
        &conn,
        &validate(&request("2026-10-27", "2026-10-27", None, 0)).unwrap(),
        &prices(),
    )
    .unwrap();
    let unknown = response
        .rows
        .iter()
        .find(|r| r.model == "k3.1-pro")
        .unwrap();
    assert_eq!(unknown.cost, None, "never priced with another model's rate");
    assert_eq!(response.unknown_models, ["k3.1-pro"]);
}

/// What one group must add up to, counted request by request.
#[derive(Default)]
struct OneByOne {
    cost: f64,
    sessions: std::collections::BTreeSet<String>,
    requests: i64,
    timed: (i64, i64, i64),
}

/// Groups hold sums, but a long prompt is a property of one request: every
/// grouping must cost what its requests cost one by one, and splitting it by
/// prompt size must not change any other figure.
#[test]
fn long_prompts_are_costed_per_request_in_every_grouping() {
    let scratch = Scratch::new("query-long-prompts");
    let table = parse_snapshot(
        r#"{"snapshotDate":"2026-12-29","models":{
            "gpt-6.2-sol": [0.000002, 0.00001, 1e-7, 0.0000025],
            "dashscope/qwen3.7-flash": [3e-8, 1.3e-7, 6e-9, null],
            "claude-opus-5-6": [0.000004, 0.00002, 2e-7, 0.000005]
        },"longContext":{
            "gpt-6.2-sol": [[272000, 0.000004, 0.000015, 2e-7, 0.000005]],
            "dashscope/qwen3.7-flash": [[32000, 1e-7, 4e-7, 2e-8, null], [256000, 2e-7, 8e-7, 4e-8, null]]
        }}"#,
        "bundled",
        None,
    )
    .unwrap();
    let models = ["gpt-6.2-sol", "qwen3.7-flash", "claude-opus-5-6", "codex-auto-review"];
    // Below, at and past every limit, plus sums that would pass one together.
    let prompts = [1_000, 32_000, 32_001, 150_000, 256_001, 272_000, 272_001, 900_000];
    let days = ["2026-12-27", "2026-12-28"];
    let mut events = Vec::new();
    for (d, day) in days.iter().enumerate() {
        for (m, model) in models.iter().enumerate() {
            for (p, prompt) in prompts.iter().enumerate() {
                let id = format!("{d}-{m}-{p}");
                let mut e = event(
                    &id,
                    &format!("{day}T{:02}:30:00Z", p + 4),
                    model,
                    &format!("session-{}", p % 3),
                    if p % 2 == 0 { "/even" } else { "/odd" },
                    tokens(prompt / 10, 500 + p as i64, prompt - prompt / 10 - 7, 7),
                );
                if p == 3 {
                    e.project = None;
                }
                if p == 4 {
                    e.session_id = None;
                }
                // Known speed, too short to count, unknown.
                e.duration_ms = [Some(2_000 + p as i64), Some(900), None][p / 2 % 3];
                events.push(e);
            }
        }
    }
    let conn = seeded(&scratch, &events);
    let one_by_one = |bucket_len: usize| {
        let mut groups: std::collections::BTreeMap<(String, String, Option<String>), OneByOne> =
            Default::default();
        for e in &events {
            let day = days[usize::from(e.key.starts_with("1-"))];
            let hour = e.key.rsplit('-').next().unwrap().parse::<usize>().unwrap() + 4;
            let bucket = format!("{day}T{hour:02}")[..bucket_len].to_string();
            let group = groups
                .entry((bucket, e.model.clone(), e.project.clone()))
                .or_default();
            if let Some(price) = table.price(&e.model) {
                group.cost += price.request_cost(&e.tokens);
            }
            group.sessions.extend(e.session_id.clone());
            group.requests += 1;
            if let Some(ms) = e.duration_ms.filter(|ms| *ms >= 1_000) {
                group.timed.0 += 1;
                group.timed.1 += e.tokens.output;
                group.timed.2 += ms;
            }
        }
        groups
    };
    for (bucket, bucket_len) in [(None, 10), (Some("hour"), 13)] {
        let valid = validate(&QueryRequest {
            include_timing: true,
            ..request("2026-12-27", "2026-12-28", bucket, 0)
        })
        .unwrap();
        let response = run(&conn, &valid, &table).unwrap();
        let mut expected = one_by_one(bucket_len);
        for row in &response.rows {
            let key = (row.bucket.clone(), row.model.clone(), row.project.clone());
            let expected = expected.remove(&key).unwrap_or_else(|| panic!("{key:?}"));
            assert_eq!(row.cost.is_none(), row.model == "codex-auto-review", "{key:?}");
            let cost = row.cost.unwrap_or_default();
            assert!((cost - expected.cost).abs() < 1e-9, "{key:?}: {cost} instead of {}", expected.cost);
            assert_eq!(row.sessions, expected.sessions.len() as i64, "sessions of {key:?}");
            assert_eq!(row.requests, expected.requests, "requests of {key:?}");
            assert_eq!(
                (row.timed_requests, row.timed_output, row.timed_ms),
                (Some(expected.timed.0), Some(expected.timed.1), Some(expected.timed.2)),
                "speed of {key:?}"
            );
        }
        assert!(expected.is_empty(), "every group is listed");
        assert_eq!(response.unknown_models, ["codex-auto-review"]);
    }
    // Only the 28th: long requests of other days stay out.
    let valid = validate(&request("2026-12-28", "2026-12-28", None, 0)).unwrap();
    let day_cost: f64 = run(&conn, &valid, &table).unwrap().rows.iter().filter_map(|r| r.cost).sum();
    let expected: f64 =
        one_by_one(10).iter().filter(|(k, _)| k.0 == days[1]).map(|(_, group)| group.cost).sum();
    assert!((day_cost - expected).abs() < 1e-9);
    // The single-response list uses the same rates.
    let page = run_events(
        &conn,
        &validate_events(&EventsRequest {
            from: "2026-12-28".into(),
            to: "2026-12-28".into(),
            ..events_request(0, 100)
        })
        .unwrap(),
        &table,
    )
    .unwrap();
    let listed: f64 = page.rows.iter().filter_map(|r| r.cost).sum();
    assert!((listed - expected).abs() < 1e-9);
}

#[test]
fn empty_index_answers_with_no_rows() {
    let scratch = Scratch::new("query-empty");
    let conn = scratch.db();
    let response = run(
        &conn,
        &validate(&request("2026-01-01", "2026-12-31", None, 480)).unwrap(),
        &prices(),
    )
    .unwrap();
    assert!(response.rows.is_empty());
    assert_eq!(response.first_day, None);
}

#[test]
fn invalid_requests_are_rejected() {
    let bad = [
        request("2026-02-30", "2026-03-01", None, 0),
        request("2026-1-01", "2026-01-02", None, 0),
        request("2026-01-02", "2026-01-01", None, 0),
        request("2026-01-01", "2026-01-02", Some("week"), 0),
        request("2026-01-01", "2026-01-02", None, 2000),
        request("2026-01-01T00", "2026-01-02", None, 0),
    ];
    for req in bad {
        assert!(validate(&req).is_err(), "{req:?} should be rejected");
    }
    // 3700 days inclusive is the limit.
    assert!(validate(&request("2016-01-01", "2026-02-17", None, 0)).is_err());
    let ok = validate(&request("2016-01-01", "2026-02-16", Some("hour"), -720)).unwrap();
    assert!(ok.hourly);
    assert_eq!(ok.from_ms, parse_iso_ms("2016-01-01T12:00:00Z").unwrap());
    assert_eq!(ok.to_ms, parse_iso_ms("2026-02-17T12:00:00Z").unwrap());
}

#[test]
fn iso_timestamps_parse_with_zones_and_fractions() {
    assert_eq!(parse_iso_ms("1970-01-01T00:00:00Z"), Some(0));
    assert_eq!(
        parse_iso_ms("2026-10-26T08:47:30.952Z"),
        Some(1_793_004_450_952)
    );
    assert_eq!(
        parse_iso_ms("2026-10-26T16:47:30.952123+08:00"),
        Some(1_793_004_450_952)
    );
    assert_eq!(
        parse_iso_ms("2026-10-26T03:47:30.952-0500"),
        Some(1_793_004_450_952)
    );
    assert_eq!(parse_iso_ms("2026-10-26T08:47:30"), Some(1_793_004_450_000));
    for bad in [
        "",
        "2026-10-26",
        "2026-13-01T00:00:00Z",
        "2026-10-26T08:47:30.Z",
        "2026-10-26T08:47:30Zjunk",
    ] {
        assert_eq!(parse_iso_ms(bad), None, "{bad}");
    }
}

// ── per-model / per-project groups with timing ─────────────────────────────

fn timed(mut event: UsageEvent, engine: &'static str, duration_ms: Option<i64>) -> UsageEvent {
    event.engine = engine;
    event.duration_ms = duration_ms;
    event
}

/// Seven responses over two models, two projects and two engines; some
/// with a speed-eligible duration, some too short / too small / unknown.
fn timing_fixture(scratch: &Scratch) -> rusqlite::Connection {
    seeded(
        scratch,
        &[
            // opus @ /a: 2 timed (200 tok / 4 s, 100 tok / 1 s), 1 untimed.
            timed(event("a1", "2026-10-27T01:00:00Z", "claude-opus-4-5", "s1", "/a", tokens(10, 200, 1000, 0)), "claude", Some(4_000)),
            timed(event("a2", "2026-10-27T02:00:00Z", "claude-opus-4-5", "s1", "/a", tokens(10, 100, 3000, 0)), "claude", Some(1_000)),
            timed(event("a3", "2026-10-27T03:00:00Z", "claude-opus-4-5", "s2", "/a", tokens(10, 300, 0, 0)), "claude", None),
            // opus @ /b: below the speed rule (999 ms; 49 tokens).
            timed(event("b1", "2026-10-27T04:00:00Z", "claude-opus-4-5", "s3", "/b", tokens(5, 500, 0, 0)), "claude", Some(999)),
            timed(event("b2", "2026-10-27T05:00:00Z", "claude-opus-4-5", "s3", "/b", tokens(5, 49, 0, 0)), "claude", Some(9_000)),
            // codex model @ /b: timed 600 tok / 10 s; another day.
            timed(event("c1", "2026-10-27T06:00:00Z", "gpt-6", "s4", "/b", tokens(100, 600, 900, 0)), "codex", Some(10_000)),
            timed(event("c2", "2026-10-28T06:00:00Z", "gpt-6", "s4", "/b", tokens(100, 60, 0, 0)), "codex", Some(2_000)),
        ],
    )
}

fn timing_request(from: &str, to: &str) -> QueryRequest {
    QueryRequest {
        include_timing: true,
        ..request(from, to, Some("day"), 0)
    }
}

#[test]
fn timed_sums_follow_the_speed_rule_per_model_and_project_group() {
    let scratch = Scratch::new("query-timed");
    let conn = timing_fixture(&scratch);
    let response = run(
        &conn,
        &validate(&timing_request("2026-10-27", "2026-10-28")).unwrap(),
        &prices(),
    )
    .unwrap();
    let groups: Vec<(&str, &str, Option<&str>, i64, Option<i64>, Option<i64>, Option<i64>)> = response
        .rows
        .iter()
        .map(|r| {
            (
                r.bucket.as_str(),
                r.model.as_str(),
                r.project.as_deref(),
                r.requests,
                r.timed_requests,
                r.timed_output,
                r.timed_ms,
            )
        })
        .collect();
    assert_eq!(
        groups,
        [
            ("2026-10-27", "claude-opus-4-5", Some("/a"), 3, Some(2), Some(300), Some(5_000)),
            ("2026-10-27", "claude-opus-4-5", Some("/b"), 2, Some(0), Some(0), Some(0)),
            ("2026-10-27", "gpt-6", Some("/b"), 1, Some(1), Some(600), Some(10_000)),
            ("2026-10-28", "gpt-6", Some("/b"), 1, Some(1), Some(60), Some(2_000)),
        ]
    );
}

#[test]
fn plugin_queries_keep_their_published_row_shape() {
    let scratch = Scratch::new("query-plugin-shape");
    let conn = timing_fixture(&scratch);
    let response = run(
        &conn,
        &validate(&request("2026-10-27", "2026-10-28", None, 0)).unwrap(),
        &prices(),
    )
    .unwrap();
    let row = serde_json::to_value(&response.rows[0]).unwrap();
    let mut keys: Vec<&str> = row.as_object().unwrap().keys().map(String::as_str).collect();
    keys.sort_unstable();
    assert_eq!(
        keys,
        [
            "bucket", "cacheRead", "cacheWrite", "cost", "engine", "input", "model", "output",
            "project", "reasoning", "requests", "sessions"
        ],
        "no timing fields unless asked: plugins see the 0.3.25 shape"
    );
    let timed = run(
        &conn,
        &validate(&timing_request("2026-10-27", "2026-10-28")).unwrap(),
        &prices(),
    )
    .unwrap();
    let row = serde_json::to_value(&timed.rows[0]).unwrap();
    assert_eq!(row["timedRequests"], 2);
    assert_eq!(row["timedOutput"], 300);
    assert_eq!(row["timedMs"], 5_000);
    // Wire field from the page: `includeTiming`.
    let req: QueryRequest =
        serde_json::from_str(r#"{"from":"2026-10-27","to":"2026-10-27","includeTiming":true}"#)
            .unwrap();
    assert!(req.include_timing);
    let req: QueryRequest = serde_json::from_str(r#"{"from":"2026-10-27","to":"2026-10-27"}"#).unwrap();
    assert!(!req.include_timing);
}

// ── 请求明细 pages ───────────────────────────────────────────────────────────

fn events_request(offset: i64, limit: i64) -> EventsRequest {
    EventsRequest {
        from: "2026-10-27".into(),
        to: "2026-10-28".into(),
        tz_offset_minutes: 0,
        engine: None,
        model: None,
        offset,
        limit,
    }
}

#[test]
fn event_pages_list_newest_first_without_overlap() {
    let scratch = Scratch::new("query-events");
    let conn = timing_fixture(&scratch);
    let table = prices();
    let first = run_events(&conn, &validate_events(&events_request(0, 3)).unwrap(), &table).unwrap();
    let second = run_events(&conn, &validate_events(&events_request(3, 3)).unwrap(), &table).unwrap();
    let third = run_events(&conn, &validate_events(&events_request(6, 3)).unwrap(), &table).unwrap();
    assert_eq!((first.total, second.total, third.total), (7, 7, 7));
    let times: Vec<i64> = [&first, &second, &third]
        .iter()
        .flat_map(|page| page.rows.iter().map(|r| r.ts_ms))
        .collect();
    assert_eq!(times.len(), 7, "every response exactly once");
    assert!(times.windows(2).all(|w| w[0] >= w[1]), "newest first: {times:?}");
    assert_eq!(times[0], parse_iso_ms("2026-10-28T06:00:00Z").unwrap());
    assert_eq!(third.rows.len(), 1);

    let newest = &first.rows[0];
    assert_eq!((newest.engine.as_str(), newest.model.as_str()), ("codex", "gpt-6"));
    assert_eq!((newest.output, newest.duration_ms), (60, Some(2_000)));
    assert_eq!(newest.cost, None, "gpt-6 is not in the test price table");

    // Ties on the timestamp are ordered too: same-ms responses never repeat.
    let tied = Scratch::new("query-events-tied");
    let same_ms: Vec<UsageEvent> = (0..5)
        .map(|i| event(&format!("t{i}"), "2026-10-27T01:00:00Z", "claude-opus-4-5", "s", "/a", tokens(i + 1, 1, 0, 0)))
        .collect();
    let conn = seeded(&tied, &same_ms);
    let mut seen: Vec<i64> = Vec::new();
    for offset in [0, 2, 4] {
        let page = run_events(&conn, &validate_events(&events_request(offset, 2)).unwrap(), &table).unwrap();
        seen.extend(page.rows.iter().map(|r| r.input));
        assert_eq!(page.total, 5);
    }
    assert_eq!(seen, [5, 4, 3, 2, 1], "stable order across pages");
}

#[test]
fn event_rows_carry_their_duration_and_cost() {
    let scratch = Scratch::new("query-events-duration");
    let conn = timing_fixture(&scratch);
    let page = run_events(&conn, &validate_events(&events_request(0, 500)).unwrap(), &prices()).unwrap();
    let duration_of = |output: i64| page.rows.iter().find(|r| r.output == output).unwrap().duration_ms;
    assert_eq!(duration_of(200), Some(4_000));
    assert_eq!(duration_of(300), None, "scanned before durations were kept");
    assert_eq!(duration_of(500), Some(999), "short ones are listed as they are");
    let opus = page.rows.iter().find(|r| r.output == 200).unwrap();
    let expected = 10.0 * 0.000005 + 200.0 * 0.000025 + 1000.0 * 5e-7;
    assert!((opus.cost.unwrap() - expected).abs() < 1e-12);
    assert_eq!(opus.project.as_deref(), Some("/a"));
    let wire = serde_json::to_value(opus).unwrap();
    assert_eq!(wire["durationMs"], 4_000);
    assert_eq!(wire["cacheRead"], 1_000);
    assert!(wire["tsMs"].is_i64());
}

#[test]
fn event_filters_narrow_by_engine_model_and_local_days() {
    let scratch = Scratch::new("query-events-filter");
    let conn = timing_fixture(&scratch);
    let table = prices();
    let run_with = |engine: Option<&str>, model: Option<&str>, from: &str, to: &str| {
        let req = EventsRequest {
            from: from.into(),
            to: to.into(),
            engine: engine.map(str::to_string),
            model: model.map(str::to_string),
            ..events_request(0, 100)
        };
        run_events(&conn, &validate_events(&req).unwrap(), &table).unwrap()
    };
    assert_eq!(run_with(Some("codex"), None, "2026-10-27", "2026-10-28").total, 2);
    assert_eq!(run_with(None, Some("claude-opus-4-5"), "2026-10-27", "2026-10-28").total, 5);
    assert_eq!(run_with(Some("claude"), Some("gpt-6"), "2026-10-27", "2026-10-28").total, 0);
    assert_eq!(run_with(Some("  "), None, "2026-10-28", "2026-10-28").total, 1, "blank = no filter");
    assert_eq!(run_with(None, None, "2026-10-29", "2026-10-30").total, 0);
}

#[test]
fn event_pages_reject_oversized_or_bad_requests() {
    for (offset, limit) in [(0, 0), (0, 501), (0, 10_000), (-1, 10)] {
        assert!(validate_events(&events_request(offset, limit)).is_err(), "{offset}/{limit}");
    }
    assert!(validate_events(&events_request(0, 500)).is_ok(), "500 is the largest page");
    let bad_day = EventsRequest {
        from: "2026-02-30".into(),
        ..events_request(0, 10)
    };
    assert!(validate_events(&bad_day).is_err());
    let long_model = EventsRequest {
        model: Some("m".repeat(300)),
        ..events_request(0, 10)
    };
    assert!(validate_events(&long_model).is_err());
    let req: EventsRequest = serde_json::from_str(
        r#"{"from":"2026-10-27","to":"2026-10-28","tzOffsetMinutes":480,"engine":"claude","limit":50}"#,
    )
    .unwrap();
    assert_eq!((req.offset, req.limit, req.engine.as_deref()), (0, 50, Some("claude")));
}

#[test]
fn model_prices_resolve_each_distinct_model_once() {
    let rows = model_prices(
        &[
            "claude-opus-4-5-20251101".to_string(),
            "k3.1-pro".to_string(),
            "claude-opus-4-5-20251101".to_string(),
        ],
        &prices(),
    );
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].matched.as_deref(), Some("claude-opus-4-5"));
    assert_eq!((rows[0].input, rows[0].output), (Some(0.000005), Some(0.000025)));
    assert_eq!((rows[0].cache_read, rows[0].cache_write), (Some(5e-7), Some(0.00000625)));
    assert!(rows[0].long_context.is_empty());
    assert_eq!(rows[1].model, "k3.1-pro");
    assert_eq!((rows[1].matched.as_deref(), rows[1].input), (None, None), "unknown stays unknown");
}

#[test]
fn model_prices_list_the_long_prompt_rates() {
    let table = parse_snapshot(
        r#"{"snapshotDate":"2026-12-29","models":{"gpt-6.2-sol":[0.000002,0.00001,1e-7,0.0000025]},
            "longContext":{"gpt-6.2-sol":[[272000,0.000004,0.000015,2e-7,0.000005]]}}"#,
        "bundled",
        None,
    )
    .unwrap();
    let rows = model_prices(&["gpt-6.2-sol".to_string()], &table);
    assert_eq!(
        serde_json::to_value(&rows).unwrap(),
        json!([{
            "model": "gpt-6.2-sol", "matched": "gpt-6.2-sol",
            "input": 0.000002, "output": 0.00001, "cacheRead": 1e-7, "cacheWrite": 0.0000025,
            "longContext": [{
                "above": 272000,
                "input": 0.000004, "output": 0.000015, "cacheRead": 2e-7, "cacheWrite": 0.000005,
            }],
        }])
    );
}
