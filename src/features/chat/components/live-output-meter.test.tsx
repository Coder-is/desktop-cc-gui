import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/lib/i18n";
import type { NetworkCheckResult } from "@/lib/ipc";
import { useRequestSizes } from "../request-size";
import { useChatStore } from "../store";
import { noteRunActivity, noteRunOutput, resetLiveOutput } from "../store/live-output";
import { resetStallNetwork, startNetworkCheck } from "../store/stall-network";
import { resetStallWatch } from "../store/stall-watch";
import { EMPTY_SESSION, runRouting } from "../store/stream";
import { describeLiveOutput, LiveOutputMeter } from "./live-output-meter";

const networkCheck = vi.hoisted(() => vi.fn());
vi.mock("@/lib/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ipc")>();
  return { ...actual, ipc: { ...actual.ipc, networkCheck } };
});

const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;

const KEY = "claude/s-1";
const T0 = Date.UTC(2026, 11, 10, 8, 0, 0);

/** Chunks of `tokens` every 100ms over [from, to]. */
function stream(runId: string, from: number, to: number, tokens: number) {
  for (let at = from; at <= to; at += 100) noteRunOutput(runId, tokens, at);
}

describe("describeLiveOutput", () => {
  const t = i18n.t.bind(i18n);

  beforeEach(async () => {
    await i18n.changeLanguage("zh");
    runRouting.set("run-1", KEY);
  });

  afterEach(() => {
    resetLiveOutput();
    runRouting.clear();
  });

  it("shows the estimated speed while output flows", () => {
    stream("run-1", T0, T0 + 3000, 10);
    expect(describeLiveOutput(KEY, T0 - 1000, T0 + 3000, t)).toEqual({
      text: "≈103 tok/s",
      hint: "按最近 3 秒收到的正文、思考和工具参数估算的生成速度，不是计费用量",
    });
  });

  it("switches to the quiet time once output stops", () => {
    stream("run-1", T0, T0 + 1000, 10);
    expect(describeLiveOutput(KEY, T0, T0 + 1000 + 2500, t)?.text).toBe("等待输出 2s");
    expect(describeLiveOutput(KEY, T0, T0 + 1000 + 12_400, t)?.text).toBe("等待输出 12s");
    expect(describeLiveOutput(KEY, T0, T0 + 1000 + 125_000, t)?.text).toBe("等待输出 2m5s");
    expect(describeLiveOutput(KEY, T0, T0 + 1000 + 3_725_000, t)?.text).toBe("等待输出 1h2m");
  });

  it("counts the wait for the first output from the turn's start", () => {
    runRouting.clear();
    expect(describeLiveOutput(KEY, T0, T0 + 400, t)).toBeNull();
    expect(describeLiveOutput(KEY, T0, T0 + 8000, t)?.text).toBe("等待输出 8s");
    // Neither a report nor a start time: nothing to count from.
    expect(describeLiveOutput(KEY, null, T0 + 8000, t)).toBeNull();
  });

  it("counts from the latest report, output or not", () => {
    noteRunActivity("run-1", T0 + 20_000);
    expect(describeLiveOutput(KEY, T0, T0 + 20_500, t)).toBeNull();
    expect(describeLiveOutput(KEY, T0, T0 + 23_000, t)?.text).toBe("等待输出 3s");
  });

  it("turns the quiet time into a network warning after a minute waiting on the model", () => {
    const stall = (quietMs: number, autoStopMs: number | null = 300_000, offline = false) => ({
      reading: { since: T0, quietMs },
      autoStopMs,
      offline,
    });
    // Under a minute: still the plain readout.
    expect(describeLiveOutput(KEY, T0, T0 + 59_000, t, stall(59_000))?.text).toBe("等待输出 59s");

    const warned = describeLiveOutput(KEY, T0, T0 + 75_000, t, stall(75_000));
    expect(warned).toMatchObject({ text: "1m15s 未收到数据，可能是网络或上游问题", tone: "warning" });
    // The hint says what to do and when the turn stops by itself.
    expect(warned?.hint).toContain("继续");
    expect(warned?.hint).toContain("约 3m45s 后自动停止");

    // Auto-stop off: the warning stays, the countdown goes.
    expect(describeLiveOutput(KEY, T0, T0 + 75_000, t, stall(75_000, null))?.hint).not.toContain("自动停止");
    // The OS says there is no network at all.
    expect(describeLiveOutput(KEY, T0, T0 + 75_000, t, stall(75_000, 300_000, true))?.text).toBe(
      "1m15s 未收到数据，本机网络已断开",
    );
  });

  it("does not warn while the stall clock is paused (a tool runs, a card waits)", () => {
    const paused = { reading: null, autoStopMs: 300_000, offline: false };
    expect(describeLiveOutput(KEY, T0, T0 + 600_000, t, paused)?.text).toBe("等待输出 10m0s");
  });

  it("counts the quiet time from the end of the last pause", () => {
    // The run's last report was long ago (a tool ran), but the stall clock
    // restarted when the tool finished 3 seconds ago.
    noteRunActivity("run-1", T0);
    const resumed = { reading: { since: T0 + 300_000, quietMs: 3000 }, autoStopMs: 300_000, offline: false };
    expect(describeLiveOutput(KEY, T0, T0 + 303_000, t, resumed)?.text).toBe("等待输出 3s");
  });

  it("only says how long a compaction has been running, from its first second", () => {
    const compacting = { reading: null, autoStopMs: 600_000, offline: false, compactingSince: T0 };
    expect(describeLiveOutput(KEY, T0, T0 + 400, t, compacting)?.text).toBe("耗时 0s");
    // The reply before it was still flowing a moment ago.
    stream("run-1", T0 - 3000, T0, 10);
    const label = describeLiveOutput(KEY, T0 - 60_000, T0 + 100_000, t, compacting);
    expect(label).toMatchObject({ text: "耗时 1m40s" });
    expect(label?.tone).toBeUndefined();
    expect(label?.hint).toContain("写完才有结果");
    expect(describeLiveOutput(KEY, T0 - 60_000, T0 + 500, t, compacting)?.text).toBe("耗时 0s");
    // Longer than any compaction takes: a stall like any other.
    const stuck = { ...compacting, reading: { since: T0, quietMs: 301_000 } };
    expect(describeLiveOutput(KEY, T0, T0 + 301_000, t, stuck)).toMatchObject({
      text: "5m1s 未收到数据，可能是网络或上游问题",
      tone: "warning",
    });
  });
});

describe("LiveOutputMeter", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    await i18n.changeLanguage("zh");
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    runRouting.set("run-1", KEY);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    resetLiveOutput();
    resetStallWatch();
    resetStallNetwork();
    runRouting.clear();
    useChatStore.setState({ bySession: {} });
  });

  it("follows the stream on its own clock: speed, then quiet time", () => {
    // 21 chunks of 20 tokens over the last 2s.
    stream("run-1", T0 - 2000, T0, 20);
    act(() => {
      root.render(<LiveOutputMeter sessionKey={KEY} turnStartedAt={T0 - 5000} />);
    });
    expect(container.textContent).toBe("·≈210 tok/s");
    expect(container.querySelector("span[title]")?.getAttribute("title")).toContain("估算");

    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(container.textContent).toBe("·等待输出 5s");
    expect(container.querySelector("span[title]")?.getAttribute("title")).toContain("工具执行");
  });

  it("renders nothing, not a dangling separator, inside the first second of quiet", () => {
    noteRunActivity("run-1", T0);
    act(() => {
      root.render(<LiveOutputMeter sessionKey={KEY} turnStartedAt={T0 - 5000} />);
    });
    expect(container.textContent).toBe("");
  });

  it("holds still while paused (hidden keep-alive tab)", () => {
    act(() => {
      root.render(<LiveOutputMeter sessionKey={KEY} turnStartedAt={T0 - 3000} paused />);
    });
    expect(container.textContent).toBe("·等待输出 3s");
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(container.textContent).toBe("·等待输出 3s");
  });

  it("warns in the warning color once the streaming session stalls", () => {
    useChatStore.setState({
      bySession: {
        [KEY]: { ...EMPTY_SESSION, streaming: true, turnStartedAt: T0 - 50_000, messages: [] },
      },
    });
    act(() => {
      root.render(<LiveOutputMeter sessionKey={KEY} turnStartedAt={T0 - 50_000} />);
    });
    expect(container.textContent).toBe("·等待输出 50s");
    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    const label = container.querySelector("span[title]");
    // On a line of its own, below the row's short entries: no "·" before it.
    expect(container.textContent).toBe("1m5s 未收到数据，可能是网络或上游问题");
    expect(label?.parentElement?.className).toBe("order-last basis-full");
    expect(label?.className).toContain("text-text-warning-primary");
    expect(label?.getAttribute("title")).toContain("自动停止");
  });

  it("stands without the separator where nothing precedes it", () => {
    useChatStore.setState({
      bySession: {
        [KEY]: { ...EMPTY_SESSION, streaming: true, compaction: { automatic: true, startedAt: T0 - 5000 } },
      },
    });
    act(() => {
      root.render(<LiveOutputMeter sessionKey={KEY} turnStartedAt={T0 - 60_000} alone />);
    });
    expect(container.textContent).toBe("耗时 5s");
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(container.textContent).toBe("耗时 1m5s");
  });

  it("counts down to a later stop for a large request", () => {
    const session = { ...EMPTY_SESSION, streaming: true, turnStartedAt: T0 - 65_000, messages: [] };
    useChatStore.setState({ bySession: { [KEY]: session } });
    useRequestSizes.setState({ byKey: { [KEY]: { bytes: 28 * 1024 * 1024, images: 34, imageBytes: 1 } } });
    try {
      act(() => {
        root.render(<LiveOutputMeter sessionKey={KEY} turnStartedAt={T0 - 65_000} />);
      });
      // 5 minutes picked by default, plus 10 seconds per MB.
      expect(container.querySelector("span[title]")?.getAttribute("title")).toContain("约 8m35s 后自动停止");
    } finally {
      useRequestSizes.setState({ byKey: {}, dismissed: {} });
    }
  });

  it("shows the network check: checking, what it found, and 重新检查", async () => {
    useChatStore.setState({
      bySession: {
        [KEY]: {
          ...EMPTY_SESSION,
          streaming: true,
          turnStartedAt: T0 - 65_000,
          messages: [],
          activeProvider: "relay-a",
        },
      },
    });
    let answer: (value: NetworkCheckResult) => void = () => {};
    networkCheck.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    startNetworkCheck(KEY, T0 - 65_000, "relay-a");
    act(() => {
      root.render(<LiveOutputMeter sessionKey={KEY} turnStartedAt={T0 - 65_000} />);
    });
    expect(container.textContent).toBe("1m5s 未收到数据，正在检查网络…");
    expect(container.querySelector("button")).toBeNull();

    await act(async () => {
      answer({
        outcome: "proxy_unreachable",
        target: "relay.example.com",
        targetSource: "channel",
        proxy: "http://127.0.0.1:7890",
        proxyReachable: false,
        status: null,
        elapsedMs: null,
        detail: "connection refused",
      });
      await Promise.resolve();
      vi.advanceTimersByTime(500);
    });
    const label = container.querySelector("span[title]");
    expect(label?.textContent).toBe("1m5s 未收到数据 · 连不上 relay.example.com：代理 http://127.0.0.1:7890 没有响应");
    expect(label?.getAttribute("title")).toContain("网络检查：连不上 relay.example.com（渠道地址）：本机连不上代理 http://127.0.0.1:7890（connection refused）");

    const recheck = container.querySelector("button");
    expect(recheck?.textContent).toBe("重新检查");
    networkCheck.mockResolvedValueOnce({
      outcome: "ok",
      target: "relay.example.com",
      targetSource: "channel",
      proxy: "http://127.0.0.1:7890",
      proxyReachable: true,
      status: 401,
      elapsedMs: 120,
      detail: null,
    });
    await act(async () => recheck!.click());
    expect(networkCheck).toHaveBeenLastCalledWith("claude", "relay-a");
    await act(async () => {
      await Promise.resolve();
      vi.advanceTimersByTime(500);
    });
    expect(container.querySelector("span[title]")?.textContent).toBe("1m6s 未收到数据 · 能连上 relay.example.com，还没收到回复");

    // The size is read when the stall starts and may arrive after the check.
    act(() => {
      useRequestSizes.setState({ byKey: { [KEY]: { bytes: 28 * 1024 * 1024, images: 34, imageBytes: 1 } } });
      vi.advanceTimersByTime(500);
    });
    expect(container.querySelector("span[title]")?.textContent).toBe(
      "1m6s 未收到数据 · 能连上 relay.example.com，请求约 28.0 MB，可能还在传",
    );
    useRequestSizes.setState({ byKey: {}, dismissed: {} });
  });
});
