//! Request durations recovered from log timestamps, and the output-speed rule.
//!
//! No CLI log records how long a model response took, so each parser derives
//! it from two timestamps the CLI writes around the request (see the parser
//! docs for which ones). The result includes the wait for the first token, so
//! speed reads as end-to-end throughput. Gaps outside a plausible window are
//! dropped rather than guessed: shorter than any real round trip means the
//! start was picked wrong (a forked rollout replays its whole history within
//! milliseconds), longer than an hour means the gap holds something else (a
//! sleeping laptop, a long retry back-off).

/// Shortest gap accepted as a request duration.
pub(crate) const MIN_DURATION_MS: i64 = 100;
/// Longest gap accepted as a request duration.
pub(crate) const MAX_DURATION_MS: i64 = 60 * 60 * 1000;
/// Speed counts only for responses at least this long and this large: below
/// that the figure is dominated by latency, not generation. The 账号 page
/// applies the same rule per row (`outputSpeed` in account-usage.ts); here it
/// selects the requests behind the average speed.
pub(crate) const SPEED_MIN_DURATION_MS: i64 = 1_000;
pub(crate) const SPEED_MIN_OUTPUT: i64 = 50;

/// `end − start` when it is a plausible request duration, else None.
pub(crate) fn duration_between(start_ms: i64, end_ms: i64) -> Option<i64> {
    let duration = end_ms.checked_sub(start_ms)?;
    (MIN_DURATION_MS..=MAX_DURATION_MS)
        .contains(&duration)
        .then_some(duration)
}
