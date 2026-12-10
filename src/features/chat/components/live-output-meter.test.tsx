import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/lib/i18n";
import { noteRunActivity, noteRunOutput, resetLiveOutput } from "../store/live-output";
import { runRouting } from "../store/stream";
import { describeLiveOutput, LiveOutputMeter } from "./live-output-meter";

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
    runRouting.clear();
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
});
