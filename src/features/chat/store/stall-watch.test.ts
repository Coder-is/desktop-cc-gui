import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@/lib/ipc";
import { useRequestSizes } from "../request-size";
import { noteRunActivity, resetLiveOutput } from "./live-output";
import { EMPTY_SESSION, runRouting, type SessionState } from "./stream";
import {
  DEFAULT_STALL_AUTO_STOP_MINUTES,
  getStallAutoStopMinutes,
  normalizeStallAutoStopMinutes,
  readStall,
  refreshStallSettings,
  resetStallWatch,
  setStallAutoStopMinutes,
  stallAutoStopMs,
  stallPause,
  turnRunsTool,
} from "./stall-watch";

const getAppSettings = vi.hoisted(() => vi.fn(async () => ({}) as Record<string, unknown>));
vi.mock("@/lib/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ipc")>()),
  ipc: { getAppSettings },
}));

const KEY = "claude/s-1";
const T0 = Date.UTC(2026, 11, 11, 4, 0, 0);

function msg(role: string, extra: Partial<Message> = {}): Message {
  return { seq: 0, role, text: role, ts: null, ...extra };
}

function session(patch: Partial<SessionState> = {}): SessionState {
  return { ...EMPTY_SESSION, streaming: true, turnStartedAt: T0, ...patch };
}

beforeEach(() => {
  resetStallWatch();
  resetLiveOutput();
  runRouting.clear();
  runRouting.set("run-1", KEY);
  getAppSettings.mockReset().mockResolvedValue({});
});

afterEach(() => {
  resetStallWatch();
  resetLiveOutput();
  runRouting.clear();
});

describe("turnRunsTool", () => {
  it("is true while the turn's latest tool call has no result", () => {
    expect(turnRunsTool([msg("user"), msg("assistant"), msg("tool")], "message")).toBe(true);
    // Several calls in a batch: any open one still runs.
    expect(
      turnRunsTool([msg("user"), msg("tool"), msg("tool", { result: "ok" })], "message"),
    ).toBe(true);
  });

  it("is false once the call has its result, or when the model wrote after it", () => {
    expect(turnRunsTool([msg("user"), msg("tool", { result: "ok" })], "message")).toBe(false);
    // An engine that never patches results must not hide a later stall.
    expect(turnRunsTool([msg("user"), msg("tool"), msg("assistant")], "delta")).toBe(false);
    expect(turnRunsTool([msg("user"), msg("tool"), msg("thinking")], "thinking")).toBe(false);
  });

  it("never reaches back into an earlier turn", () => {
    expect(turnRunsTool([msg("tool"), msg("user")], "message")).toBe(false);
  });

  it("is false when the last report was a tool-argument chunk: the call has not started", () => {
    expect(turnRunsTool([msg("user"), msg("tool")], "progress")).toBe(false);
  });
});

describe("stallPause", () => {
  it("names why a quiet run is not waiting on the model", () => {
    expect(stallPause(session({ retry: { attempt: 1, max: 5, message: "502" } }), null)).toBe("retry");
    expect(
      stallPause(
        session({
          messages: [
            msg("user"),
            msg("question", {
              question: { requestId: "q", runId: "run-1", questions: [], status: "pending" },
            }),
          ],
        }),
        null,
      ),
    ).toBe("user");
    expect(stallPause(session({ messages: [msg("user"), msg("tool")] }), "message")).toBe("tool");
    expect(stallPause(session({ messages: [msg("user"), msg("assistant")] }), "delta")).toBeNull();
  });
});

describe("readStall", () => {
  it("counts from the turn's start until the first report", () => {
    expect(readStall(KEY, session(), T0 + 30_000)).toEqual({ since: T0, quietMs: 30_000 });
  });

  it("counts from the latest report, whatever its kind", () => {
    noteRunActivity("run-1", T0 + 10_000, "usage");
    expect(readStall(KEY, session(), T0 + 70_000)).toEqual({ since: T0 + 10_000, quietMs: 60_000 });
  });

  it("is null when the session is not streaming", () => {
    expect(readStall(KEY, undefined, T0 + 90_000)).toBeNull();
    expect(readStall(KEY, session({ streaming: false }), T0 + 90_000)).toBeNull();
  });

  it("pauses while a tool runs, then restarts the clock where the pause ended", () => {
    noteRunActivity("run-1", T0 + 1000, "message");
    const running = session({ messages: [msg("user"), msg("tool")] });
    expect(readStall(KEY, running, T0 + 600_000)).toBeNull();
    // The build finished and printed nothing more yet: the ten minutes it
    // ran are not silence from the model.
    const finished = session({ messages: [msg("user"), msg("tool", { result: "ok" })] });
    expect(readStall(KEY, finished, T0 + 601_000)).toEqual({ since: T0 + 600_000, quietMs: 1000 });
  });

  it("pauses while a card waits on the user", () => {
    const asking = session({
      messages: [
        msg("user"),
        msg("question", { question: { requestId: "q", runId: "run-1", questions: [], status: "pending" } }),
      ],
    });
    expect(readStall(KEY, asking, T0 + 300_000)).toBeNull();
    const answered = session({ messages: [msg("user")] });
    expect(readStall(KEY, answered, T0 + 300_500)?.since).toBe(T0 + 300_000);
  });

  it("expects a compaction to be quiet for five minutes, then counts all of them", () => {
    for (const automatic of [true, false]) {
      const compacting = session({ compaction: { automatic, startedAt: T0 } });
      expect(readStall(KEY, compacting, T0 + 299_000)).toBeNull();
      expect(readStall(KEY, compacting, T0 + 300_000)).toEqual({ since: T0, quietMs: 300_000 });
    }
    // The CLI reports the end, and the wait on the model starts there.
    noteRunActivity("run-1", T0 + 200_000, "compaction");
    expect(readStall(KEY, session(), T0 + 230_000)).toEqual({ since: T0 + 200_000, quietMs: 30_000 });
  });

  it("forgets a pause once the session stops streaming", () => {
    readStall(KEY, session({ messages: [msg("user"), msg("tool")] }), T0 + 50_000);
    readStall(KEY, session({ streaming: false }), T0 + 51_000);
    // A new turn starts clean: no stale pause stamp from the last one.
    expect(readStall(KEY, session({ turnStartedAt: T0 + 40_000 }), T0 + 100_000)).toEqual({
      since: T0 + 40_000,
      quietMs: 60_000,
    });
  });

  it("counts a stall that started mid tool-argument stream", () => {
    noteRunActivity("run-1", T0 + 5000, "progress");
    const writing = session({ messages: [msg("user"), msg("tool")] });
    expect(readStall(KEY, writing, T0 + 65_000)).toEqual({ since: T0 + 5000, quietMs: 60_000 });
  });
});

describe("stallAutoStopMs", () => {
  const MB = 1024 * 1024;
  const sized = (bytes: number) =>
    useRequestSizes.setState({ byKey: { [KEY]: { bytes, images: 0, imageBytes: 0 } } });

  afterEach(() => useRequestSizes.setState({ byKey: {}, dismissed: {} }));

  it("is the time the user picked for an ordinary request", () => {
    expect(stallAutoStopMs(KEY, session(), 5)).toBe(300_000);
    sized(8 * MB - 1);
    expect(stallAutoStopMs(KEY, session(), 5)).toBe(300_000);
  });

  it("adds what sending a large request and compacting take", () => {
    sized(27.2 * MB);
    expect(stallAutoStopMs(KEY, session(), 5)).toBe(300_000 + 280_000);
    const compacting = session({ compaction: { automatic: false, startedAt: T0 } });
    expect(stallAutoStopMs(KEY, compacting, 2)).toBe(120_000 + 280_000 + 300_000);
    // Another conversation's size does not count.
    expect(stallAutoStopMs("claude/s-2", session(), 5)).toBe(300_000);
  });
});

describe("auto-stop setting", () => {
  it("normalizes stored values: 0 is never, anything not offered is the default", () => {
    expect(normalizeStallAutoStopMinutes(0)).toBe(0);
    expect(normalizeStallAutoStopMinutes(3)).toBe(3);
    expect(normalizeStallAutoStopMinutes(undefined)).toBe(DEFAULT_STALL_AUTO_STOP_MINUTES);
    expect(normalizeStallAutoStopMinutes(null)).toBe(DEFAULT_STALL_AUTO_STOP_MINUTES);
    expect(normalizeStallAutoStopMinutes(7)).toBe(DEFAULT_STALL_AUTO_STOP_MINUTES);
    expect(normalizeStallAutoStopMinutes("3")).toBe(DEFAULT_STALL_AUTO_STOP_MINUTES);
  });

  it("uses the default before the first read, then what settings say", async () => {
    expect(getStallAutoStopMinutes()).toBe(DEFAULT_STALL_AUTO_STOP_MINUTES);
    getAppSettings.mockResolvedValue({ stallAutoStopMinutes: 0 });
    expect(await refreshStallSettings()).toBe(0);
    setStallAutoStopMinutes(10);
    expect(getStallAutoStopMinutes()).toBe(10);
  });

  it("keeps the cached value when the settings read fails", async () => {
    setStallAutoStopMinutes(2);
    getAppSettings.mockRejectedValue(new Error("ipc down"));
    expect(await refreshStallSettings()).toBe(2);
  });
});
