import i18n from "@/lib/i18n";
import { notifyInterrupted } from "@/lib/notifications";
import { isWeb } from "@/lib/platform";
import { largeRequestOf, refreshRequestSize } from "./request-size";
import { useChatStore } from "./store";
import {
  getStallAutoStopMinutes,
  readStall,
  refreshStallSettings,
  STALL_WARN_MS,
  stallAutoStopMs,
} from "./store/stall-watch";
import {
  describeNetworkCheck,
  dropNetworkCheck,
  networkCheckFor,
  networkCheckKeys,
  startNetworkCheck,
} from "./store/stall-network";

/** Check cadence. Also the resolution of the quiet clock's pause stamps
 *  (stall-watch.ts), so it must stay well under the warning time. */
export const STALL_WATCH_INTERVAL_MS = 1000;

/** The auto-stop notice: what happened, what the 网络检查 found when one
 *  finished for this spell, and what to do next. */
export function stallStopNotice(key: string, since: number, minutes: number): string {
  const check = networkCheckFor(key, since);
  if (check?.status !== "done") return i18n.t("chat.stallStoppedNotice", { minutes });
  const finding = describeNetworkCheck(check.result, i18n.t.bind(i18n), largeRequestOf(key));
  return i18n.t("chat.stallStoppedNoticeChecked", { minutes, finding: finding.detail });
}

/**
 * App-wide stall watchdog: every second, reads the stall state of each
 * streaming session (store/stall-watch.ts). When a run starts to look stalled
 * (`STALL_WARN_MS` without data while waiting on the model) it runs one 网络检查
 * for that quiet spell (store/stall-network.ts), and it stops a turn that has
 * waited for the auto-stop time the user picked (设置 → 通用 → 行为 →
 * 无响应自动停止; a compaction and a large request get longer, see
 * `stallAutoStopMs`). The stop is the Stop button's (`stopStalledTurn`),
 * followed by an error-banner notice in the session — with the check's finding
 * — and the 会话中断 system notification, which honors the user's notification
 * switches.
 *
 * Runs at the app root rather than in the tail indicator: the turn that hangs
 * is often in a background tab, or the window is hidden while the user waits
 * elsewhere — exactly when the indicator is not ticking.
 *
 * Only the desktop app stops turns: it hosts every run, so it is the one
 * client that always sees them from their first event. A web-access client
 * (often attached mid-turn) only shows the warning and the check (which runs
 * on the host either way); it would otherwise stop the desktop's run on a
 * partial view of the turn.
 *
 * Returns the cleanup that stops the timer.
 */
export function startStallWatchdog(): () => void {
  void refreshStallSettings();
  /** Sessions with a stop in flight: the next ticks must not stop them again. */
  const stopping = new Set<string>();
  /** Quiet spell (its `since`) each session last started its stall handling for. */
  const refreshedFor = new Map<string, number>();

  const tick = () => {
    const now = Date.now();
    const { bySession, streamingByKey } = useChatStore.getState();
    for (const key of refreshedFor.keys()) {
      if (!streamingByKey[key]) refreshedFor.delete(key);
    }
    // A check outlives nothing: once its turn ended, the stop notice (if
    // any) already carries what it found.
    for (const key of networkCheckKeys()) {
      if (!streamingByKey[key]) dropNetworkCheck(key);
    }
    for (const key of Object.keys(streamingByKey)) {
      const session = bySession[key];
      const stall = readStall(key, session, now);
      if (!stall || stall.quietMs < STALL_WARN_MS) continue;
      // Once per quiet spell, when it starts to look like a stall: check the
      // network, see how large the request is (the turn's own tool results
      // are in it), and re-read the setting (another client of this host may
      // have changed it).
      if (refreshedFor.get(key) !== stall.since) {
        refreshedFor.set(key, stall.since);
        void refreshStallSettings();
        void refreshRequestSize(key);
        startNetworkCheck(key, stall.since, session?.activeProvider ?? null);
      }
      const minutes = getStallAutoStopMinutes();
      if (isWeb || minutes <= 0 || stopping.has(key)) continue;
      if (stall.quietMs < stallAutoStopMs(key, session, minutes)) continue;
      stopping.add(key);
      const notice = stallStopNotice(key, stall.since, Math.floor(stall.quietMs / 60_000));
      void useChatStore
        .getState()
        .stopStalledTurn(key, notice)
        .then((stopped) => {
          if (stopped) void notifyInterrupted(key, notice);
        })
        .catch((error: unknown) => {
          console.warn("[chat] stopping a stalled turn failed", error);
        })
        .finally(() => stopping.delete(key));
    }
  };

  const id = window.setInterval(tick, STALL_WATCH_INTERVAL_MS);
  return () => window.clearInterval(id);
}
