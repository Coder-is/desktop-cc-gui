import { useEffect, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { MetaItem } from "@/components/application/agent-thinking/agent-thinking";
import { RATE_WINDOW_MS, readLiveOutput } from "../store/live-output";

/** Same cadence as the elapsed timer beside it. */
const TICK_MS = 500;
/** Quiet shorter than this is the gap between chunks, not worth a readout. */
const QUIET_SHOWN_AFTER_MS = 1000;

export interface LiveOutputLabel {
  text: string;
  hint: string;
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
 * turn's start), nothing within the first second of quiet.
 */
export function describeLiveOutput(
  sessionKey: string,
  turnStartedAt: number | null,
  now: number,
  t: TFunction,
): LiveOutputLabel | null {
  const live = readLiveOutput(sessionKey, now);
  const rate = live.tokensPerSecond === null ? 0 : Math.round(live.tokensPerSecond);
  if (rate > 0) {
    return {
      text: t("chat.metaSpeed", { rate }),
      hint: t("chat.metaSpeedHint", { seconds: RATE_WINDOW_MS / 1000 }),
    };
  }
  const since = Math.max(live.lastActivityAt ?? 0, turnStartedAt ?? 0);
  if (since <= 0 || now - since < QUIET_SHOWN_AFTER_MS) return null;
  return {
    text: t("chat.metaIdle", { duration: formatQuiet(now - since) }),
    hint: t("chat.metaIdleHint"),
  };
}

/**
 * Live output readout of the running turn, for the tail indicator's meta
 * row: tells "still writing, this fast" apart from "nothing for a while"
 * (upstream queueing, hidden reasoning, a long tool call, a stalled stream).
 * Polls the client-side meter (store/live-output.ts) on its own clock and
 * re-renders only when the words change; stops while paused (hidden
 * keep-alive tab) or while the window is hidden.
 */
export function LiveOutputMeter({
  sessionKey,
  turnStartedAt,
  paused = false,
}: {
  sessionKey: string;
  turnStartedAt: number | null;
  paused?: boolean;
}) {
  const { t } = useTranslation();
  const [label, setLabel] = useState(() =>
    describeLiveOutput(sessionKey, turnStartedAt, Date.now(), t),
  );

  useEffect(() => {
    if (paused) return;
    let id: number | null = null;
    const tick = () => {
      const next = describeLiveOutput(sessionKey, turnStartedAt, Date.now(), t);
      setLabel((prev) =>
        prev?.text === next?.text && prev?.hint === next?.hint ? prev : next,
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
  return (
    <MetaItem>
      <span title={label.hint}>{label.text}</span>
    </MetaItem>
  );
}
