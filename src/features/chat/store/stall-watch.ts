import { ipc, type Message } from "@/lib/ipc";
import { largeRequestOf } from "../request-size";
import { readLiveOutput } from "./live-output";
import type { SessionState } from "./stream";
import { turnAwaitsUser } from "./turn-notice";

/**
 * Stall check for the turn in flight: how long a run that waits on the model
 * has gone without a single report. A stream that dies mid-reply (a proxy or
 * relay dropping the connection, the local network going away, an upstream
 * that accepted the request and never answers) leaves the CLI waiting on a
 * socket with no error for many minutes; the tail indicator only showed the
 * quiet time growing. Read here, the indicator turns that into a warning
 * after `STALL_WARN_MS`, and the desktop's watchdog (stall-watchdog.ts) stops
 * the turn once it reaches the auto-stop time the user picked.
 *
 * Only a wait on the model counts. The clock is paused (and restarts from
 * the end of the pause) while the CLI says it is retrying, while a card waits
 * on the user, and while a tool runs — a long build or test run is quiet but
 * healthy. A context compaction can be quiet from start to end too, but one
 * that hangs must still come to a stop, so it only gets longer to answer.
 */

/** Quiet time after which the tail indicator flags the run as stalled. */
export const STALL_WARN_MS = 60_000;
/** Quiet time that is normal for a compaction: the whole conversation is sent
 *  once more and a long summary written. Only Claude Code's automatic ones tell
 *  in between that the summary is growing; most say nothing until they are done.
 *  The longest of 162 real ones took 4m21s. */
export const COMPACTION_QUIET_MS = 5 * 60_000;
/** What a large request adds, per MB: the slowest line measured takes about 8
 *  seconds to send one. */
const LARGE_REQUEST_MS_PER_MB = 10_000;
/** Auto-stop times offered in settings, in minutes. 0 (never) is offered
 *  separately. */
export const STALL_AUTO_STOP_CHOICES = [2, 3, 5, 10] as const;
/** Auto-stop time when the user never chose one. */
export const DEFAULT_STALL_AUTO_STOP_MINUTES = 5;

/** The stored auto-stop setting as minutes: 0 = never; absent, malformed or
 *  not one of the offered choices = the default. */
export function normalizeStallAutoStopMinutes(value: unknown): number {
  if (value === 0) return 0;
  return typeof value === "number" &&
    (STALL_AUTO_STOP_CHOICES as readonly number[]).includes(value)
    ? value
    : DEFAULT_STALL_AUTO_STOP_MINUTES;
}

/** Auto-stop setting as last read; null = not read yet (the default applies). */
let cachedAutoStopMinutes: number | null = null;

export function getStallAutoStopMinutes(): number {
  return cachedAutoStopMinutes ?? DEFAULT_STALL_AUTO_STOP_MINUTES;
}

/** The settings page changed the value: apply it without a settings read. */
export function setStallAutoStopMinutes(value: unknown): void {
  cachedAutoStopMinutes = normalizeStallAutoStopMinutes(value);
}

/** Re-read the setting (another client of this host may have changed it). A
 *  failed read keeps the cached value. */
export async function refreshStallSettings(): Promise<number> {
  try {
    const settings = await ipc.getAppSettings();
    cachedAutoStopMinutes = normalizeStallAutoStopMinutes(settings.stallAutoStopMinutes);
  } catch {
    // Keep what we have: a failed read must not switch auto-stop on or off.
  }
  return getStallAutoStopMinutes();
}

/**
 * Whether the turn waits on a tool the CLI is running rather than on the
 * model: a tool call after the model's last text or thinking row that has no
 * result yet. Rows the model wrote after the call end the search — an engine
 * that never reports results must not hide a later stall. One exception: a
 * run whose last report was a `progress` chunk went quiet while the model was
 * still streaming the call's arguments (Claude, pi / omp send them that way),
 * so the call has not started and the wait is on the model.
 */
export function turnRunsTool(messages: readonly Message[], lastKind: string | null): boolean {
  if (lastKind === "progress") return false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === "user" || message.role === "assistant" || message.role === "thinking") {
      return false;
    }
    if (message.role === "tool" && message.result == null) return true;
  }
  return false;
}

/** Why a quiet run is not waiting on the model right now. */
export type StallPause = "retry" | "user" | "tool";

export function stallPause(
  session: Pick<SessionState, "messages" | "retry">,
  lastKind: string | null,
): StallPause | null {
  // The CLI reports a retry itself, and the retry chip says why nothing arrives.
  if (session.retry) return "retry";
  if (turnAwaitsUser(session.messages)) return "user";
  if (turnRunsTool(session.messages, lastKind)) return "tool";
  return null;
}

/** Last time each streaming session was seen paused: the quiet clock restarts
 *  there, so answering a card or a tool finishing does not count the time
 *  spent before as silence. Cleared once the session stops streaming. */
const pausedAt = new Map<string, number>();

export interface StallReading {
  /** Epoch ms the run went quiet while waiting on the model. */
  since: number;
  quietMs: number;
}

/**
 * The stall reading of session `key` at `now`: since when the run streaming
 * into it has been waiting on the model without a report. Null when the
 * session is not streaming, its clock is paused (see `stallPause`), or it is
 * compacting and no quieter than that normally is. The tail indicator and the
 * watchdog both read through here, so either one seeing a pause restarts the
 * clock for both.
 */
export function readStall(
  key: string,
  session: SessionState | undefined,
  now = Date.now(),
): StallReading | null {
  if (!session?.streaming) {
    pausedAt.delete(key);
    return null;
  }
  const live = readLiveOutput(key, now);
  if (stallPause(session, live.lastKind)) {
    pausedAt.set(key, now);
    return null;
  }
  const since = Math.max(
    live.lastActivityAt ?? 0,
    session.turnStartedAt ?? 0,
    pausedAt.get(key) ?? 0,
  );
  if (since <= 0) return null;
  const quietMs = Math.max(0, now - since);
  if (session.compaction && quietMs < COMPACTION_QUIET_MS) return null;
  return { since, quietMs };
}

/**
 * Quiet time after which session `key`'s turn is stopped: the time the user
 * picked (`minutes`), on top of what a compaction or sending a large request
 * takes. Nothing can come back before that, and a turn stopped halfway starts
 * over from the first byte with the next message.
 */
export function stallAutoStopMs(
  key: string,
  session: Pick<SessionState, "compaction"> | undefined,
  minutes: number,
): number {
  const compaction = session?.compaction ? COMPACTION_QUIET_MS : 0;
  const largeMb = Math.ceil((largeRequestOf(key) ?? 0) / (1024 * 1024));
  return minutes * 60_000 + compaction + largeMb * LARGE_REQUEST_MS_PER_MB;
}

/** Runs the watchdog stopped, with the notice it posted. A stopped process
 *  can still report a shutdown diagnostic (the backend's "engine stderr: …"
 *  for a child that exits non-zero); for these runs it goes under the notice
 *  instead of replacing it. Run ids never repeat, so a later turn is never
 *  affected; the bound only keeps the table small. */
const stoppedRunNotices = new Map<string, string>();
const MAX_STOPPED_RUN_NOTICES = 32;

export function rememberStallStop(runIds: readonly string[], notice: string): void {
  for (const runId of runIds) {
    stoppedRunNotices.delete(runId);
    stoppedRunNotices.set(runId, notice);
  }
  while (stoppedRunNotices.size > MAX_STOPPED_RUN_NOTICES) {
    stoppedRunNotices.delete(stoppedRunNotices.keys().next().value!);
  }
}

/** The banner text for a late diagnostic `detail` of run `runId`: the stall
 *  notice first when the watchdog stopped that run, undefined otherwise. */
export function stallStopBanner(runId: string, detail: unknown): string | undefined {
  const notice = stoppedRunNotices.get(runId);
  if (notice === undefined) return undefined;
  const text = typeof detail === "string" ? detail.trim() : "";
  return text ? `${notice}\n${text}` : notice;
}

/** Test hook: forget pauses, stopped runs and the cached setting. */
export function resetStallWatch(): void {
  pausedAt.clear();
  stoppedRunNotices.clear();
  cachedAutoStopMinutes = null;
}
