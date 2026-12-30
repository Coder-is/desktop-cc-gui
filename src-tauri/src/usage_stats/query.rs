//! `query` validation and aggregation: local-day range → UTC ms window,
//! SQL grouping, then per-row cost from the price table. Also the paged list
//! of individual responses and the unit prices behind each model's cost.

use super::pricing::PriceTable;
use super::store::{self, EventFilter};
use super::time::{format_day, local_day, parse_day, DAY_MS};
use super::types::{
    EventsPage, EventsRequest, LongContextPrice, ModelPriceRow, QueryRequest, QueryResponse,
    UsageEventRow, UsageStatRow,
};
use rusqlite::Connection;
use std::collections::BTreeSet;

const MAX_RANGE_DAYS: i64 = 3700;
/// Real UTC offsets span −12:00…+14:00; leave headroom, reject nonsense.
const MAX_TZ_OFFSET_MINUTES: i32 = 18 * 60;
/// Largest page of individual responses one call returns.
pub(crate) const MAX_EVENTS_LIMIT: i64 = 500;
/// Far beyond any real index; only rejects nonsense.
const MAX_EVENTS_OFFSET: i64 = 100_000_000;
/// Engine and model ids are short; anything longer is not a filter value.
const MAX_FILTER_LEN: usize = 256;
/// Models one price lookup may ask about.
pub(crate) const MAX_PRICE_MODELS: usize = 1000;

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ValidQuery {
    pub from_ms: i64,
    pub to_ms: i64,
    pub hourly: bool,
    pub tz_offset_minutes: i32,
    pub timing: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ValidEvents {
    pub filter: EventFilter,
    pub offset: i64,
    pub limit: i64,
}

/// Local inclusive `from..=to` days → `[from_ms, to_ms)` in UTC.
fn day_window(from: &str, to: &str, tz_offset_minutes: i32) -> Result<(i64, i64), String> {
    if tz_offset_minutes.abs() > MAX_TZ_OFFSET_MINUTES {
        return Err(format!("tzOffsetMinutes {tz_offset_minutes} is out of range"));
    }
    let first = parse_day(from.trim())?;
    let last = parse_day(to.trim())?;
    if first > last {
        return Err(format!("from {from} is after to {to}"));
    }
    if last - first + 1 > MAX_RANGE_DAYS {
        return Err(format!("range exceeds {MAX_RANGE_DAYS} days"));
    }
    let offset_ms = i64::from(tz_offset_minutes) * 60_000;
    Ok((first * DAY_MS - offset_ms, (last + 1) * DAY_MS - offset_ms))
}

pub(crate) fn validate(req: &QueryRequest) -> Result<ValidQuery, String> {
    if req.tz_offset_minutes.abs() > MAX_TZ_OFFSET_MINUTES {
        return Err(format!(
            "tzOffsetMinutes {} is out of range",
            req.tz_offset_minutes
        ));
    }
    let hourly = match req.bucket.as_deref().map(str::trim) {
        None | Some("") | Some("day") => false,
        Some("hour") => true,
        Some(other) => return Err(format!("unknown bucket \"{other}\" (expected day or hour)")),
    };
    let (from_ms, to_ms) = day_window(&req.from, &req.to, req.tz_offset_minutes)?;
    Ok(ValidQuery {
        from_ms,
        to_ms,
        hourly,
        tz_offset_minutes: req.tz_offset_minutes,
        timing: req.include_timing,
    })
}

/// Optional exact-match filter: blank = none; overlong is rejected.
fn filter_value(value: Option<&str>, name: &str) -> Result<Option<String>, String> {
    let Some(value) = value.map(str::trim).filter(|v| !v.is_empty()) else {
        return Ok(None);
    };
    if value.len() > MAX_FILTER_LEN {
        return Err(format!("{name} is too long"));
    }
    Ok(Some(value.to_string()))
}

pub(crate) fn validate_events(req: &EventsRequest) -> Result<ValidEvents, String> {
    let (from_ms, to_ms) = day_window(&req.from, &req.to, req.tz_offset_minutes)?;
    if !(1..=MAX_EVENTS_LIMIT).contains(&req.limit) {
        return Err(format!("limit must be 1–{MAX_EVENTS_LIMIT}"));
    }
    if !(0..=MAX_EVENTS_OFFSET).contains(&req.offset) {
        return Err("offset is out of range".to_string());
    }
    Ok(ValidEvents {
        filter: EventFilter {
            from_ms,
            to_ms,
            engine: filter_value(req.engine.as_deref(), "engine")?,
            model: filter_value(req.model.as_deref(), "model")?,
        },
        offset: req.offset,
        limit: req.limit,
    })
}

/// Rows plus history start; `scanned_at` / `scanning` are filled in by the
/// caller, which owns the scan state.
pub(crate) fn run(
    conn: &Connection,
    query: &ValidQuery,
    prices: &PriceTable,
) -> Result<QueryResponse, String> {
    let groups = store::aggregate(
        conn,
        query.from_ms,
        query.to_ms,
        query.hourly,
        query.tz_offset_minutes,
        prices.limits(),
    )
    .map_err(|e| format!("query usage: {e}"))?;
    let mut unknown = BTreeSet::new();
    let rows = groups
        .into_iter()
        .map(|g| {
            // The group's sums cannot tell a long prompt from many short ones:
            // price each size on its own. `prices.limits()` includes this
            // model's, so all prompts of one size are in the same tier.
            let cost = prices.price(&g.model).map(|price| {
                g.by_prompt
                    .iter()
                    .map(|(limit, tokens)| price.rates(limit + 1).cost(tokens))
                    .sum::<f64>()
            });
            if cost.is_none() {
                unknown.insert(g.model.clone());
            }
            let timed = |value: i64| query.timing.then_some(value);
            UsageStatRow {
                bucket: g.bucket,
                engine: g.engine,
                model: g.model,
                project: g.project,
                sessions: g.sessions,
                requests: g.requests,
                input: g.input,
                output: g.output,
                cache_read: g.cache_read,
                cache_write: g.cache_write,
                reasoning: g.reasoning,
                cost,
                timed_requests: timed(g.timed_requests),
                timed_output: timed(g.timed_output),
                timed_ms: timed(g.timed_ms),
            }
        })
        .collect();
    let first_day = store::first_event_ms(conn)
        .map_err(|e| format!("query first day: {e}"))?
        .map(|ms| format_day(local_day(ms, query.tz_offset_minutes)));
    Ok(QueryResponse {
        rows,
        first_day,
        scanned_at: None,
        scanning: false,
        unknown_models: unknown.into_iter().collect(),
    })
}

/// One page of responses with cost; `scanned_at` / `scanning` are filled in
/// by the caller.
pub(crate) fn run_events(
    conn: &Connection,
    query: &ValidEvents,
    prices: &PriceTable,
) -> Result<EventsPage, String> {
    let (records, total) = store::events_page(conn, &query.filter, query.offset, query.limit)
        .map_err(|e| format!("query usage events: {e}"))?;
    let rows = records
        .into_iter()
        .map(|r| UsageEventRow {
            cost: prices.price(&r.model).map(|p| p.request_cost(&r.tokens)),
            ts_ms: r.ts_ms,
            engine: r.engine,
            model: r.model,
            project: r.project,
            input: r.tokens.input,
            output: r.tokens.output,
            cache_read: r.tokens.cache_read,
            cache_write: r.tokens.cache_write,
            reasoning: r.tokens.reasoning,
            duration_ms: r.duration_ms,
        })
        .collect();
    Ok(EventsPage {
        rows,
        total,
        offset: query.offset,
        limit: query.limit,
        scanned_at: None,
        scanning: false,
    })
}

/// Unit prices for each distinct model, in the order asked.
pub(crate) fn model_prices(models: &[String], prices: &PriceTable) -> Vec<ModelPriceRow> {
    let mut seen = BTreeSet::new();
    models
        .iter()
        .filter(|model| seen.insert(model.as_str()))
        .map(|model| match prices.lookup(model) {
            Some((matched, price)) => ModelPriceRow {
                model: model.clone(),
                matched: Some(matched),
                input: Some(price.base.input),
                output: Some(price.base.output),
                cache_read: price.base.cache_read,
                cache_write: price.base.cache_write,
                long_context: price
                    .long
                    .iter()
                    .map(|(above, rates)| LongContextPrice {
                        above: *above,
                        input: rates.input,
                        output: rates.output,
                        cache_read: rates.cache_read,
                        cache_write: rates.cache_write,
                    })
                    .collect(),
            },
            None => ModelPriceRow {
                model: model.clone(),
                matched: None,
                input: None,
                output: None,
                cache_read: None,
                cache_write: None,
                long_context: Vec::new(),
            },
        })
        .collect()
}
