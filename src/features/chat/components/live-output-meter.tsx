import { useEffect, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { MetaItem } from "@/components/application/agent-thinking/agent-thinking";
import { RATE_WINDOW_MS, readLiveOutput } from "../store/live-output";
import { largeRequestOf } from "../request-size";
import { useChatStore } from "../store";
import {
  getStallAutoStopMinutes,
  readStall,
  STALL_WARN_MS,
  stallAutoStopMs,
  type StallReading,
} from "../store/stall-watch";
import {
  describeNetworkCheck,
  networkCheckFor,
  startNetworkCheck,
  type StallNetworkCheck,
} from "../store/stall-network";

/** Same cadence as the elapsed timer beside it. */
const TICK_MS = 500;
/** Quiet shorter than this is the gap between chunks, not worth a readout. */
const QUIET_SHOWN_AFTER_MS = 1000;

export interface LiveOutputLabel {
  text: string;
  hint: string;
  /** "warning": the run looks stalled (no data while waiting on the model). */
  tone?: "warning";
  /** A finished 网络检查 for this stall can be run again. */
  recheck?: boolean;
}

/** What the stall warning needs besides the clock: see `readStall`. */
export interface StallContext {
  /** The session's stall reading; null while its clock is paused. */
  reading: StallReading | null;
  /** Quiet time after which the turn stops by itself; null = never. */
  autoStopMs: number | null;
  /** The OS reports no network connection (`navigator.onLine === false`). */
  offline: boolean;
  /** 网络检查 of this quiet spell, once the watchdog started one. */
  network?: StallNetworkCheck;
  /** Bytes of the session's next request when it is large. */
  largeRequest?: number | null;
  /** When the compaction that runs began. */
  compactingSince?: number | null;
}

/** Whole seconds: "12s", "2m5s", "1h3m" (the elapsed timer's units). */
function formatQuiet(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h${minutes % 60}m`;
}

/**
 * What the meter says at `now`: the estimated output speed while output
 * flows ("≈103 tok/s"), how long the run has been quiet once it stops
 * ("等待输出 12s", counted from its last report or, before any, from the
 * turn's start), nothing within the first second of quiet. When the run has
 * waited on the model past `STALL_WARN_MS` (`stall`, see stall-watch.ts) the
 * quiet readout turns into a warning that names the likely cause, with the
 * auto-stop countdown in its hint. A compaction is expected to be quiet: until
 * it looks stalled, only how long it has been running.
 */
export function describeLiveOutput(
  sessionKey: string,
  turnStartedAt: number | null,
  now: number,
  t: TFunction,
  stall: StallContext | null = null,
): LiveOutputLabel | null {
  const live = readLiveOutput(sessionKey, now);
  const compactingSince = stall?.compactingSince ?? null;
  const rate = live.tokensPerSecond === null ? 0 : Math.round(live.tokensPerSecond);
  if (rate > 0 && compactingSince === null) {
    return {
      text: t("chat.metaSpeed", { rate }),
      hint: t("chat.metaSpeedHint", { seconds: RATE_WINDOW_MS / 1000 }),
    };
  }
  const reading = stall?.reading;
  if (stall && reading && reading.quietMs >= STALL_WARN_MS) {
    const duration = formatQuiet(reading.quietMs);
    const network = stall.network;
    const finding =
      network?.status === "done" ? describeNetworkCheck(network.result, t, stall.largeRequest) : null;
    let text: string;
    if (stall.offline) text = t("chat.metaStalledOffline", { duration });
    else if (network?.status === "checking") text = t("chat.metaStalledChecking", { duration });
    else if (finding?.short) text = t("chat.metaStalledFinding", { duration, finding: finding.short });
    else text = t("chat.metaStalled", { duration });
    const hint = [
      t("chat.metaStalledHint"),
      finding ? t("chat.metaStalledNetwork", { finding: finding.detail }) : "",
      stall.autoStopMs === null
        ? ""
        : t("chat.metaStalledAutoStop", {
            remaining: formatQuiet(Math.max(0, stall.autoStopMs - reading.quietMs)),
          }),
    ]
      .filter(Boolean)
      .join("\n");
    return { text, hint, tone: "warning", recheck: network?.status === "done" };
  }
  if (compactingSince !== null) {
    return {
      text: t("chat.metaDuration", { duration: formatQuiet(Math.max(0, now - compactingSince)) }),
      hint: t("chat.metaCompactingHint"),
    };
  }
  // A stall reading already restarts after pauses (a card answered); without
  // one (paused now, or no context) count from the last report.
  const since = reading ? reading.since : Math.max(live.lastActivityAt ?? 0, turnStartedAt ?? 0);
  if (since <= 0 || now - since < QUIET_SHOWN_AFTER_MS) return null;
  return {
    text: t("chat.metaIdle", { duration: formatQuiet(now - since) }),
    hint: t("chat.metaIdleHint"),
  };
}

/** The stall context of session `key` right now, read from the store. */
function currentStall(key: string, now: number): StallContext {
  const session = useChatStore.getState().bySession[key];
  const reading = readStall(key, session, now);
  const minutes = getStallAutoStopMinutes();
  return {
    reading,
    autoStopMs: minutes > 0 ? stallAutoStopMs(key, session, minutes) : null,
    offline: typeof navigator !== "undefined" && navigator.onLine === false,
    network: reading ? networkCheckFor(key, reading.since) : undefined,
    largeRequest: largeRequestOf(key),
    compactingSince: session?.compaction?.startedAt ?? null,
  };
}

/** 重新检查: run the 网络检查 of the session's current quiet spell again. */
function recheckNetwork(key: string) {
  const session = useChatStore.getState().bySession[key];
  const reading = readStall(key, session, Date.now());
  if (reading) startNetworkCheck(key, reading.since, session?.activeProvider ?? null, true);
}

/**
 * Live output readout of the running turn, for the tail indicator's meta
 * row: tells "still writing, this fast" apart from "nothing for a while"
 * (upstream queueing, hidden reasoning, a long tool call, a stalled stream),
 * and flags the last one once it looks like a stall. Polls the client-side
 * meter (store/live-output.ts) on its own clock and re-renders only when the
 * words change; stops while paused (hidden keep-alive tab) or while the
 * window is hidden. Stopping a stalled turn is not its job: the app-level
 * watchdog (stall-watchdog.ts) does that, visible or not.
 *
 * `alone`: nothing stands before it, so it goes without the "·".
 */
export function LiveOutputMeter({
  sessionKey,
  turnStartedAt,
  paused = false,
  alone = false,
}: {
  sessionKey: string;
  turnStartedAt: number | null;
  paused?: boolean;
  alone?: boolean;
}) {
  const { t } = useTranslation();
  const [label, setLabel] = useState(() => {
    const now = Date.now();
    return describeLiveOutput(sessionKey, turnStartedAt, now, t, currentStall(sessionKey, now));
  });

  useEffect(() => {
    if (paused) return;
    let id: number | null = null;
    const tick = () => {
      const now = Date.now();
      const next = describeLiveOutput(sessionKey, turnStartedAt, now, t, currentStall(sessionKey, now));
      setLabel((prev) =>
        prev?.text === next?.text &&
        prev?.hint === next?.hint &&
        prev?.tone === next?.tone &&
        prev?.recheck === next?.recheck
          ? prev
          : next,
      );
    };
    const start = () => {
      if (id !== null || document.hidden) return;
      tick();
      id = window.setInterval(tick, TICK_MS);
    };
    const stop = () => {
      if (id === null) return;
      window.clearInterval(id);
      id = null;
    };
    const onVisibility = () => {
      if (document.hidden) stop();
      else start();
    };
    start();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      stop();
    };
  }, [sessionKey, turnStartedAt, paused, t]);

  if (!label) return null;
  const readout = (
    <>
      <span
        title={label.hint}
        className={label.tone === "warning" ? "text-text-warning-primary" : undefined}
      >
        {label.text}
      </span>
      {label.recheck && (
        <button
          type="button"
          onClick={() => {
            recheckNetwork(sessionKey);
            // Show 正在检查网络… right away instead of on the next tick.
            const now = Date.now();
            setLabel(describeLiveOutput(sessionKey, turnStartedAt, now, t, currentStall(sessionKey, now)));
          }}
          className="ml-1 cursor-pointer rounded px-1 whitespace-nowrap text-text-secondary underline-offset-2 hover:text-text-primary hover:underline"
        >
          {t("chat.netCheckRecheck")}
        </button>
      )}
    </>
  );
  if (alone) return readout;
  // The warning is a sentence with a button: it takes the line below, so the
  // short entries keep their place and nothing moves when it appears.
  if (label.tone === "warning") return <div className="order-last basis-full">{readout}</div>;
  return <MetaItem>{readout}</MetaItem>;
}
