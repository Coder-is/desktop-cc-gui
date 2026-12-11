import { runRouting } from "./stream";

/**
 * Live output meter for the reply in flight: how fast model output is
 * arriving right now, and since when the run has been silent. Measured on
 * this client from the stream itself (chunk sizes and arrival times), so it
 * works for every streaming engine, including Claude, which reports tokens
 * only when the turn ends. Token counts are estimates (`estimateTokens`): the
 * indicator marks the speed with "≈", and nothing here feeds billing or the
 * ↑/↓ usage figures, which stay engine-reported.
 *
 * Module-level and keyed by run id, like the turn usage totals: handlers
 * record in O(1) without a store write per streamed chunk, and the indicator
 * polls on its own clock (`LiveOutputMeter`).
 */

/** Rate window: long enough to smooth chunky upstream batches, short enough
 *  for the number to fall as soon as the stream slows. */
export const RATE_WINDOW_MS = 3000;
/** Silence after which output no longer counts as flowing: the readout turns
 *  from speed to quiet time, and the next chunk starts a fresh burst. */
export const FLOW_GAP_MS = 2000;
/** A rate needs a few chunks: one whole snapshot (engines that report a
 *  message at once) is not a speed. */
const MIN_RATE_CHUNKS = 3;
/** Floor for the rate's time base, so the first chunks of a burst (or a few
 *  chunks a proxy flushed together) do not read as a spike. */
const MIN_RATE_SPAN_MS = 1000;

interface RunOutput {
  /** Arrival times (epoch ms) of this burst's chunks inside the window, oldest first. */
  at: number[];
  /** Estimated tokens of each chunk in `at`. */
  tokens: number[];
  /** Last time the run reported anything at all (output, rows, cards). */
  lastActivityAt: number;
  /** Wire kind of that last report ("delta", "progress", "message", …);
   *  null when it was recorded without one. The stall check reads it: a run
   *  that went quiet right after a `progress` chunk stopped mid tool call,
   *  while the model was still writing the call's arguments. */
  lastKind: string | null;
}

const runs = new Map<string, RunOutput>();

/** Rough token count of streamed output, for the live speed readout only.
 *  ASCII prose and code average about four characters a token in current
 *  tokenizers, while CJK and other non-ASCII characters run close to one
 *  token each. Characters are code points, as the backend counts them. */
export function estimateTokens(chars: number, nonAscii: number): number {
  const other = Math.min(Math.max(nonAscii, 0), Math.max(chars, 0));
  return (Math.max(chars, 0) - other) / 4 + other;
}

/** `estimateTokens` for a streamed text chunk. */
export function estimateTextTokens(text: string): number {
  let chars = 0;
  let nonAscii = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    // A surrogate pair is one character: count it at its high half.
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    chars++;
    if (code > 0x7f) nonAscii++;
  }
  return estimateTokens(chars, nonAscii);
}

function runOf(runId: string, now: number): RunOutput {
  let run = runs.get(runId);
  if (!run) {
    run = { at: [], tokens: [], lastActivityAt: now, lastKind: null };
    runs.set(runId, run);
  }
  return run;
}

function prune(run: RunOutput, now: number) {
  let stale = 0;
  while (stale < run.at.length && now - run.at[stale] > RATE_WINDOW_MS) stale++;
  if (stale > 0) {
    run.at.splice(0, stale);
    run.tokens.splice(0, stale);
  }
}

/** The run reported something: restart its quiet clock. `kind` is the
 *  report's wire kind, kept for the stall check (see `RunOutput.lastKind`). */
export function noteRunActivity(runId: string, now = Date.now(), kind: string | null = null): void {
  const run = runOf(runId, now);
  run.lastActivityAt = now;
  run.lastKind = kind;
}

/** The run streamed model output worth about `tokens`. */
export function noteRunOutput(runId: string, tokens: number, now = Date.now()): void {
  const run = runOf(runId, now);
  run.lastActivityAt = now;
  if (!(tokens > 0)) return;
  const last = run.at[run.at.length - 1];
  // Output resuming after a pause is a new burst: the pause must not dilute
  // its rate.
  if (last !== undefined && now - last > FLOW_GAP_MS) {
    run.at.length = 0;
    run.tokens.length = 0;
  }
  run.at.push(now);
  run.tokens.push(tokens);
  prune(run, now);
}

/** Forget a run (settled, interrupted or swept). */
export function dropRunOutput(runId: string): void {
  runs.delete(runId);
}

/** Test hook: forget every run. */
export function resetLiveOutput(): void {
  runs.clear();
}

export interface LiveOutput {
  /** Estimated output tokens per second while output flows; null when it does
   *  not, or when too few chunks arrived to call it a rate. */
  tokensPerSecond: number | null;
  /** Epoch ms of the run's last report; null before its first. */
  lastActivityAt: number | null;
  /** Wire kind of that report; null before the first or when unknown. */
  lastKind: string | null;
}

function rateOf(run: RunOutput, now: number): number | null {
  prune(run, now);
  const count = run.at.length;
  if (count < MIN_RATE_CHUNKS || now - run.at[count - 1] > FLOW_GAP_MS) return null;
  let tokens = 0;
  for (const chunk of run.tokens) tokens += chunk;
  return (tokens * 1000) / Math.max(MIN_RATE_SPAN_MS, now - run.at[0]);
}

/** Live output of the run streaming into session `key`. Runs are found
 *  through the routing table, which follows a new chat's move from its
 *  pending key to the native one; when several runs route to the key (an
 *  observed run and a lingering one), the most recently active speaks. */
export function readLiveOutput(key: string, now = Date.now()): LiveOutput {
  let latest: RunOutput | undefined;
  for (const [runId, routedKey] of runRouting) {
    if (routedKey !== key) continue;
    const run = runs.get(runId);
    if (run && (!latest || run.lastActivityAt > latest.lastActivityAt)) latest = run;
  }
  if (!latest) return { tokensPerSecond: null, lastActivityAt: null, lastKind: null };
  return {
    tokensPerSecond: rateOf(latest, now),
    lastActivityAt: latest.lastActivityAt,
    lastKind: latest.lastKind,
  };
}
