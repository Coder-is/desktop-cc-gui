import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useChatStore } from "./store";
import {
  handleEngineEvents,
  settledRuns,
  type ChatEngineEvent,
  type EngineEventDeps,
} from "./store/engine-events";
import { readLiveOutput, resetLiveOutput } from "./store/live-output";
import { sessionKey } from "./store/persistence";
import { readStall } from "./store/stall-watch";
import { EMPTY_SESSION, runRouting } from "./store/stream";

vi.mock("@/lib/ipc", () => ({
  ipc: {
    rescanSessions: vi.fn(async () => {}),
  },
}));
vi.mock("@/lib/events", () => ({
  listenEngineEvents: vi.fn(async () => () => {}),
  listenSessionsChanged: vi.fn(async () => () => {}),
  listenComputerUseEscape: vi.fn(async () => () => {}),
}));

const KEY = sessionKey("claude", "s-1", "/tmp/ws");
const T0 = Date.UTC(2026, 11, 10, 8, 0, 0);
let seq = 0;

function deps(): EngineEventDeps {
  return {
    set: useChatStore.setState,
    get: useChatStore.getState,
    drainQueue: () => {},
    markUnseenIfBackground: () => {},
    upsertSessionMeta: () => {},
  };
}

function ev(kind: ChatEngineEvent["kind"], data: unknown): ChatEngineEvent {
  seq += 1;
  return { runId: "run-w", sessionId: "s-1", engine: "claude", seq, kind, data };
}

/** Deliver events the way the IPC batches arrive, at a given clock. */
function deliverAt(at: number, events: ChatEngineEvent[]) {
  vi.setSystemTime(at);
  handleEngineEvents(events, deps());
}

const session = () => useChatStore.getState().bySession[KEY]!;

describe("live output of a turn writing a file", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    localStorage.clear();
    runRouting.clear();
    settledRuns.clear();
    resetLiveOutput();
    useChatStore.setState({
      openTabs: [],
      active: null,
      unseen: {},
      bySession: {
        [KEY]: {
          ...EMPTY_SESSION,
          streaming: true,
          turnStartedAt: T0,
          messages: [{ seq: 1, role: "user", text: "写个文件", ts: null }],
        },
      },
      streamingByKey: { [KEY]: true },
      retryingByKey: {},
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("rates streamed tool arguments without rendering them", () => {
    deliverAt(T0 + 100, [ev("message", { role: "tool", text: "Write" })]);
    const rowsBefore = session().messages;
    for (let i = 1; i <= 10; i++) {
      // ~100 tokens of ASCII code per chunk, plus a little Chinese.
      deliverAt(T0 + 100 + i * 100, [ev("progress", { chars: 404, nonAscii: 4 })]);
    }
    const live = readLiveOutput(KEY, T0 + 1100);
    expect(live.lastActivityAt).toBe(T0 + 1100);
    // 10 chunks of 104 tokens over the 900ms since the first, floored to 1s.
    expect(live.tokensPerSecond).toBeCloseTo(1040, 5);
    // Size only: no text, no args, the tool row untouched.
    expect(session().messages).toBe(rowsBefore);
  });

  it("keeps the clock of a compaction whose summary keeps growing", () => {
    deliverAt(T0 + 1000, [ev("compaction", { active: true, reason: null })]);
    for (const minute of [1, 2, 3, 4, 5, 6]) {
      deliverAt(T0 + minute * 60_000, [ev("compaction", { active: true, reason: null })]);
    }
    // Six minutes in and still at it: neither restarted nor stalled.
    expect(session().compaction).toEqual({ automatic: true, startedAt: T0 + 1000 });
    expect(readStall(KEY, session(), T0 + 380_000)).toBeNull();
    // Five minutes without any more of it is another matter.
    expect(readStall(KEY, session(), T0 + 660_000)).toEqual({ since: T0 + 360_000, quietMs: 300_000 });
    deliverAt(T0 + 661_000, [ev("compaction", { active: false, reason: null })]);
    expect(session().compaction).toBeNull();
  });

  it("counts streamed text and reasoning, and every report restarts the quiet clock", () => {
    deliverAt(T0 + 200, [ev("thinking", "先看看目录结构。")]);
    deliverAt(T0 + 300, [ev("delta", "Reading the file now")]);
    deliverAt(T0 + 400, [ev("delta", "，然后修改。")]);
    expect(readLiveOutput(KEY, T0 + 400).tokensPerSecond).not.toBeNull();

    // A tool row (no output tokens) still proves the run alive.
    deliverAt(T0 + 9000, [ev("message", { role: "tool", text: "Bash" })]);
    const live = readLiveOutput(KEY, T0 + 9000);
    expect(live.tokensPerSecond).toBeNull();
    expect(live.lastActivityAt).toBe(T0 + 9000);
  });

  it("drops the retry chip once tool arguments stream again", () => {
    deliverAt(T0 + 100, [ev("retry", { attempt: 2, max: 10, message: "HTTP 529" })]);
    expect(session().retry).toEqual({ attempt: 2, max: 10, message: "HTTP 529" });
    deliverAt(T0 + 5000, [ev("progress", { chars: 40, nonAscii: 0 })]);
    expect(session().retry).toBeNull();
  });

  it("forgets the run when it settles, and late reports do not revive it", () => {
    deliverAt(T0 + 100, [ev("progress", { chars: 40, nonAscii: 0 })]);
    expect(readLiveOutput(KEY, T0 + 100).lastActivityAt).toBe(T0 + 100);
    // The report's kind rides along for the stall check (stall-watch.ts).
    expect(readLiveOutput(KEY, T0 + 100).lastKind).toBe("progress");
    deliverAt(T0 + 200, [ev("done", { usage: null })]);
    expect(readLiveOutput(KEY, T0 + 200)).toEqual({ tokensPerSecond: null, lastActivityAt: null, lastKind: null });

    // Even if something routed the run to the session again, a straggler
    // after done must not have recorded anything.
    deliverAt(T0 + 300, [ev("usage", { output_tokens: 3 }), ev("progress", { chars: 40, nonAscii: 0 })]);
    runRouting.set("run-w", KEY);
    expect(readLiveOutput(KEY, T0 + 300)).toEqual({ tokensPerSecond: null, lastActivityAt: null, lastKind: null });
  });
});
