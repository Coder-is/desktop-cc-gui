import { afterEach, describe, expect, it } from "vitest";
import {
  FLOW_GAP_MS,
  RATE_WINDOW_MS,
  dropRunOutput,
  estimateTextTokens,
  estimateTokens,
  noteRunActivity,
  noteRunOutput,
  readLiveOutput,
  resetLiveOutput,
} from "./live-output";
import { runRouting } from "./stream";

const KEY = "claude:/ws:s-1";
const T0 = 1_000_000;

afterEach(() => {
  resetLiveOutput();
  runRouting.clear();
});

describe("estimateTokens", () => {
  it("counts ASCII at four characters a token and other characters at one each", () => {
    expect(estimateTokens(8, 0)).toBe(2);
    expect(estimateTokens(6, 2)).toBe(3);
    // Inconsistent input never goes negative or counts more than it got.
    expect(estimateTokens(2, 5)).toBe(2);
    expect(estimateTokens(-4, 0)).toBe(0);
  });

  it("counts a text chunk in code points, emoji included", () => {
    expect(estimateTextTokens("abcd")).toBe(1);
    expect(estimateTextTokens("中文")).toBe(2);
    // One code point in two UTF-16 units: counted once.
    expect(estimateTextTokens("🐎")).toBe(1);
    expect(estimateTextTokens("ok 好的")).toBe(0.75 + 2);
    expect(estimateTextTokens("")).toBe(0);
  });
});

describe("live output of a session's run", () => {
  it("reports nothing for a session with no routed run", () => {
    noteRunOutput("run-1", 10, T0);
    expect(readLiveOutput(KEY, T0)).toEqual({ tokensPerSecond: null, lastActivityAt: null, lastKind: null });
  });

  it("turns chunks inside the window into a rate", () => {
    runRouting.set("run-1", KEY);
    for (let i = 0; i <= 10; i++) noteRunOutput("run-1", 10, T0 + i * 200);
    // 11 chunks of 10 tokens over the 2s since the first one.
    const live = readLiveOutput(KEY, T0 + 2000);
    expect(live.tokensPerSecond).toBeCloseTo(55, 5);
    expect(live.lastActivityAt).toBe(T0 + 2000);
  });

  it("rates only the trailing window of a long stream", () => {
    runRouting.set("run-1", KEY);
    // 20 tokens every 100ms for 10s: 200 tok/s throughout.
    for (let t = 0; t <= 10_000; t += 100) noteRunOutput("run-1", 20, T0 + t);
    const live = readLiveOutput(KEY, T0 + 10_000);
    // Chunks within RATE_WINDOW_MS of now, over that span.
    const chunks = RATE_WINDOW_MS / 100 + 1;
    expect(live.tokensPerSecond).toBeCloseTo((chunks * 20 * 1000) / RATE_WINDOW_MS, 5);
  });

  it("does not call one or two chunks a rate (a whole snapshot is not a speed)", () => {
    runRouting.set("run-1", KEY);
    noteRunOutput("run-1", 500, T0);
    noteRunOutput("run-1", 300, T0 + 10);
    expect(readLiveOutput(KEY, T0 + 500).tokensPerSecond).toBeNull();
    noteRunOutput("run-1", 5, T0 + 20);
    expect(readLiveOutput(KEY, T0 + 500).tokensPerSecond).not.toBeNull();
  });

  it("floors the time base so a burst's first chunks do not read as a spike", () => {
    runRouting.set("run-1", KEY);
    noteRunOutput("run-1", 100, T0);
    noteRunOutput("run-1", 100, T0 + 10);
    noteRunOutput("run-1", 100, T0 + 20);
    // 300 tokens within 20ms: rated over one second, not 20ms.
    expect(readLiveOutput(KEY, T0 + 20).tokensPerSecond).toBe(300);
  });

  it("stops rating once output pauses, and a resumed burst starts fresh", () => {
    runRouting.set("run-1", KEY);
    for (let i = 0; i < 5; i++) noteRunOutput("run-1", 50, T0 + i * 100);
    expect(readLiveOutput(KEY, T0 + 400 + FLOW_GAP_MS).tokensPerSecond).not.toBeNull();
    expect(readLiveOutput(KEY, T0 + 401 + FLOW_GAP_MS).tokensPerSecond).toBeNull();

    // Back after the pause: the earlier chunks must not dilute the new rate.
    const resumed = T0 + 400 + FLOW_GAP_MS + 100;
    for (let i = 0; i < 3; i++) noteRunOutput("run-1", 4, resumed + i * 100);
    expect(readLiveOutput(KEY, resumed + 200).tokensPerSecond).toBe(12);
  });

  it("restarts the quiet clock on any report, output or not", () => {
    runRouting.set("run-1", KEY);
    noteRunActivity("run-1", T0);
    expect(readLiveOutput(KEY, T0 + 5000)).toEqual({ tokensPerSecond: null, lastActivityAt: T0, lastKind: null });
    noteRunOutput("run-1", 0, T0 + 6000);
    expect(readLiveOutput(KEY, T0 + 7000).lastActivityAt).toBe(T0 + 6000);
  });

  it("speaks for the most recently active run routed to the session", () => {
    runRouting.set("run-old", KEY);
    runRouting.set("run-new", KEY);
    runRouting.set("run-elsewhere", "codex:/ws:s-2");
    noteRunActivity("run-old", T0);
    noteRunActivity("run-new", T0 + 3000);
    noteRunActivity("run-elsewhere", T0 + 9000);
    expect(readLiveOutput(KEY, T0 + 9000).lastActivityAt).toBe(T0 + 3000);

    dropRunOutput("run-new");
    expect(readLiveOutput(KEY, T0 + 9000).lastActivityAt).toBe(T0);
  });
});
