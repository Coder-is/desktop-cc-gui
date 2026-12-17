import { afterEach, describe, expect, it, vi } from "vitest";
import { appendToolMessages, EMPTY_SESSION, type BySessionSlice } from "../store/stream";

function harness() {
  let state: BySessionSlice = { bySession: { k: { ...EMPTY_SESSION, messages: [] } } };
  const set = (fn: (s: BySessionSlice) => Partial<BySessionSlice>) => {
    state = { ...state, ...fn(state) };
  };
  return { set, messages: () => state.bySession.k.messages };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("live tool run time", () => {
  it("stamps how long a call ran when its first result arrives, and only then", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-17T03:00:00.000Z"));
    const h = harness();
    appendToolMessages(h.set, "k", [{ text: "Bash", args: { command: "npm test" }, toolCallId: "c1" }], null);
    expect(h.messages()[0].durationMs).toBeUndefined();

    vi.setSystemTime(new Date("2026-12-17T03:00:02.400Z"));
    appendToolMessages(h.set, "k", [{ text: "Bash", patch: true, result: { text: "Exit code 1", isError: true }, toolCallId: "c1" }], null);
    expect(h.messages()[0]).toMatchObject({ result: { text: "Exit code 1", isError: true }, durationMs: 2400 });

    // A repeated copy of the same result changes nothing (no restamp, same rows).
    const before = h.messages();
    vi.setSystemTime(new Date("2026-12-17T03:00:09.000Z"));
    appendToolMessages(h.set, "k", [{ text: "Bash", patch: true, result: { text: "Exit code 1", isError: true }, toolCallId: "c1" }], null);
    expect(h.messages()).toBe(before);
    expect(h.messages()[0].durationMs).toBe(2400);
  });

  it("leaves rows without a usable stamp, or reloaded long ago, unstamped", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-17T03:00:00.000Z"));
    let state: BySessionSlice = {
      bySession: {
        k: {
          ...EMPTY_SESSION,
          messages: [
            { seq: 1, role: "tool", text: "Read", ts: null, toolCallId: "a" },
            { seq: 2, role: "tool", text: "Read", ts: "2026-12-10T00:00:00.000Z", toolCallId: "b" },
          ],
        },
      },
    };
    const set = (fn: (s: BySessionSlice) => Partial<BySessionSlice>) => {
      state = { ...state, ...fn(state) };
    };
    appendToolMessages(set, "k", [
      { text: "Read", patch: true, result: "x", toolCallId: "a" },
      { text: "Read", patch: true, result: "y", toolCallId: "b" },
    ], null);
    expect(state.bySession.k.messages.map((m) => m.durationMs)).toEqual([undefined, undefined]);
    expect(state.bySession.k.messages.map((m) => m.result)).toEqual(["x", "y"]);
  });
});
