import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ipc, type AppSettings, type NetworkCheckResult } from "@/lib/ipc";
import i18n from "@/lib/i18n";
import { notifyInterrupted } from "@/lib/notifications";
import { useRequestSizes } from "./request-size";
import { useChatStore } from "./store";
import { handleEngineEvents, settledRuns, type EngineEventDeps } from "./store/engine-events";
import { resetLiveOutput } from "./store/live-output";
import { resetStallWatch, setStallAutoStopMinutes } from "./store/stall-watch";
import { networkCheckFor, resetStallNetwork } from "./store/stall-network";
import { runRouting } from "./store/stream";
import { startStallWatchdog } from "./stall-watchdog";

/** The host's answer when everything is reachable. Hoisted: the IPC mock below uses it. */
const { FINE } = vi.hoisted(() => ({
  FINE: {
    outcome: "ok",
    target: "relay.example.com",
    targetSource: "channel",
    proxy: null,
    proxyReachable: null,
    status: 401,
    elapsedMs: 230,
    detail: null,
  } as NetworkCheckResult,
}));
vi.mock("@/lib/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ipc")>()),
  ipc: {
    sendMessage: vi.fn(async () => ({ runId: "run-1", sessionId: null })),
    interruptSession: vi.fn(async () => true),
    rememberSessionModel: vi.fn(async () => {}),
    rememberSessionEffort: vi.fn(async () => {}),
    rememberSessionProvider: vi.fn(async () => {}),
    resolveEnabledBuiltInAgent: vi.fn(),
    loadSessionPage: vi.fn(async () => ({ messages: [], nextBefore: null, subagentHistory: [] })),
    getAppSettings: vi.fn(async () => ({})),
    updateAppSettings: vi.fn(async () => {}),
    rescanSessions: vi.fn(async () => {}),
    getCliConfig: vi.fn(async () => null),
    readSessionUsage: vi.fn(async () => null),
    networkCheck: vi.fn(async () => FINE),
    sessionRequestSize: vi.fn(async () => null),
  },
}));
vi.mock("@/lib/events", () => ({
  listenEngineEvents: vi.fn(async () => () => {}),
  listenSessionsChanged: vi.fn(async () => () => {}),
  listenComputerUseEscape: vi.fn(async () => () => {}),
  listenScanProgress: vi.fn(async () => () => {}),
}));
vi.mock("@/lib/notifications", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/notifications")>()),
  notifyInterrupted: vi.fn(async () => {}),
  notifyTurnComplete: vi.fn(async () => {}),
  notifyTurnError: vi.fn(async () => {}),
}));
// The real isWeb is true under jsdom (no Tauri host); the desktop is the one
// that stops turns, so flip it per test.
const platform = vi.hoisted(() => ({ isWeb: false }));
vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform")>()),
  get isWeb() {
    return platform.isWeb;
  },
}));

const WS = "/tmp/ws";
const TAB = { engine: "omp", sessionId: "sess-1", workspacePath: WS };
const KEY = "omp/sess-1";
const T0 = Date.UTC(2026, 11, 11, 4, 0, 0);

function deps(): EngineEventDeps {
  return {
    set: (fn) => useChatStore.setState(fn),
    get: () => useChatStore.getState(),
    drainQueue: () => {},
    markUnseenIfBackground: () => {},
    upsertSessionMeta: () => {},
  };
}

/** Settings as the backend returns them; only the auto-stop field matters here. */
function settingsWith(stallAutoStopMinutes: number | undefined): AppSettings {
  return { stallAutoStopMinutes } as unknown as AppSettings;
}

/** A report from the run, delivered at the current fake time. */
function report(kind: string, data: unknown) {
  handleEngineEvents(
    [{ runId: "run-1", sessionId: "sess-1", engine: "omp", kind, data } as never],
    deps(),
  );
}

async function advance(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
}

/** How the zh copy words FINE in the notice. */
const OK_FINDING =
  "能连上 relay.example.com（渠道地址，HTTP 401，230 毫秒）：本机到请求地址是通的。检查只发了一个很小的请求，看不出这一轮的内容有没有传完、上游有没有开始处理；一直这样可以重试或换个渠道。";

let stopWatchdog: (() => void) | null = null;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  platform.isWeb = false;
  localStorage.clear();
  resetLiveOutput();
  resetStallWatch();
  resetStallNetwork();
  runRouting.clear();
  // Every test reuses run-1: a terminal event an earlier test delivered
  // would make this test's reports read as late ones.
  settledRuns.clear();
  vi.mocked(ipc.interruptSession).mockClear();
  vi.mocked(ipc.networkCheck).mockReset().mockResolvedValue(FINE);
  vi.mocked(notifyInterrupted).mockClear();
  vi.mocked(ipc.getAppSettings).mockResolvedValue(settingsWith(undefined));
  useChatStore.setState({
    activeEngine: "omp",
    openTabs: [TAB],
    active: TAB,
    bySession: {},
    streamingByKey: {},
    retryingByKey: {},
    models: {},
    efforts: {},
    providers: {},
  });
  await useChatStore.getState().send("hello", []);
  expect(useChatStore.getState().bySession[KEY]?.streaming).toBe(true);
});

afterEach(() => {
  stopWatchdog?.();
  stopWatchdog = null;
  vi.useRealTimers();
  runRouting.clear();
  resetLiveOutput();
  resetStallWatch();
  resetStallNetwork();
});

describe("stall watchdog", () => {
  it("stops a turn that gets no data for the auto-stop time and says why", async () => {
    setStallAutoStopMinutes(2);
    stopWatchdog = startStallWatchdog();
    vi.mocked(ipc.getAppSettings).mockResolvedValue(settingsWith(2));

    report("delta", "部分回复");
    await advance(119_000);
    expect(useChatStore.getState().bySession[KEY]?.streaming).toBe(true);
    expect(ipc.interruptSession).not.toHaveBeenCalled();

    await advance(2000);
    const session = useChatStore.getState().bySession[KEY];
    expect(session?.streaming).toBe(false);
    expect(session?.interrupted).toBe(true);
    expect(ipc.interruptSession).toHaveBeenCalledWith("run-1");
    const notice = i18n.t("chat.stallStoppedNoticeChecked", { minutes: 2, finding: OK_FINDING });
    expect(session?.error).toBe(notice);
    expect(notifyInterrupted).toHaveBeenCalledWith(KEY, notice);
    // The streamed text stays: stopping settles it, nothing is dropped.
    expect(session?.messages.some((m) => m.role === "assistant" && m.text.includes("部分回复"))).toBe(true);

    // One stop per stall: later ticks do nothing more.
    await advance(10_000);
    expect(vi.mocked(notifyInterrupted)).toHaveBeenCalledTimes(1);
  });

  it("keeps a turn whose output keeps arriving, however long it runs", async () => {
    setStallAutoStopMinutes(2);
    stopWatchdog = startStallWatchdog();
    vi.mocked(ipc.getAppSettings).mockResolvedValue(settingsWith(2));
    for (let i = 0; i < 10; i++) {
      await advance(60_000);
      report("delta", `段落 ${i}`);
    }
    expect(useChatStore.getState().bySession[KEY]?.streaming).toBe(true);
    expect(ipc.interruptSession).not.toHaveBeenCalled();
  });

  it("does not count a long-running tool as silence", async () => {
    setStallAutoStopMinutes(2);
    stopWatchdog = startStallWatchdog();
    vi.mocked(ipc.getAppSettings).mockResolvedValue(settingsWith(2));
    report("message", { role: "tool", text: "bash", args: { command: "cargo build" } });
    await advance(10 * 60_000);
    expect(useChatStore.getState().bySession[KEY]?.streaming).toBe(true);
    expect(ipc.interruptSession).not.toHaveBeenCalled();

    // The tool finishes, then the model goes silent: the clock starts there.
    report("message", { role: "tool", text: "bash", result: "ok", patch: true });
    await advance(119_000);
    expect(useChatStore.getState().bySession[KEY]?.streaming).toBe(true);
    await advance(2000);
    expect(useChatStore.getState().bySession[KEY]?.streaming).toBe(false);
  });

  it("does not stop while the CLI says it is retrying", async () => {
    setStallAutoStopMinutes(2);
    stopWatchdog = startStallWatchdog();
    vi.mocked(ipc.getAppSettings).mockResolvedValue(settingsWith(2));
    report("retry", { attempt: 1, max: 10, message: "HTTP 529" });
    await advance(5 * 60_000);
    expect(useChatStore.getState().bySession[KEY]?.streaming).toBe(true);
    expect(ipc.interruptSession).not.toHaveBeenCalled();
  });

  it("never stops when auto-stop is off", async () => {
    setStallAutoStopMinutes(0);
    vi.mocked(ipc.getAppSettings).mockResolvedValue(settingsWith(0));
    stopWatchdog = startStallWatchdog();
    await advance(30 * 60_000);
    expect(useChatStore.getState().bySession[KEY]?.streaming).toBe(true);
    expect(ipc.interruptSession).not.toHaveBeenCalled();
  });

  it("picks up a setting changed by another client once the run looks stalled", async () => {
    stopWatchdog = startStallWatchdog();
    // Another client turned auto-stop off after this one cached the default.
    vi.mocked(ipc.getAppSettings).mockResolvedValue(settingsWith(0));
    await advance(30 * 60_000);
    expect(useChatStore.getState().bySession[KEY]?.streaming).toBe(true);
    expect(ipc.interruptSession).not.toHaveBeenCalled();
  });

  it("leaves the stopping to the desktop: a web-access client only warns", async () => {
    platform.isWeb = true;
    setStallAutoStopMinutes(2);
    vi.mocked(ipc.getAppSettings).mockResolvedValue(settingsWith(2));
    stopWatchdog = startStallWatchdog();
    await advance(10 * 60_000);
    expect(useChatStore.getState().bySession[KEY]?.streaming).toBe(true);
    expect(ipc.interruptSession).not.toHaveBeenCalled();
  });

  it("clears the notice with the next send", async () => {
    setStallAutoStopMinutes(2);
    vi.mocked(ipc.getAppSettings).mockResolvedValue(settingsWith(2));
    stopWatchdog = startStallWatchdog();
    await advance(121_000);
    expect(useChatStore.getState().bySession[KEY]?.error).toBeTruthy();
    vi.mocked(ipc.sendMessage).mockResolvedValueOnce({ runId: "run-2", sessionId: null });
    await useChatStore.getState().send("继续", []);
    expect(useChatStore.getState().bySession[KEY]?.error).toBeNull();
  });

  it("keeps the explanation when the stopped process reports its stderr afterwards", async () => {
    setStallAutoStopMinutes(2);
    vi.mocked(ipc.getAppSettings).mockResolvedValue(settingsWith(2));
    stopWatchdog = startStallWatchdog();
    await advance(121_000);
    const notice = i18n.t("chat.stallStoppedNoticeChecked", { minutes: 2, finding: OK_FINDING });
    // The killed CLI exits non-zero: the backend's EOF path reports the
    // stderr tail, then done — both after the stop settled the run.
    report("warn", "engine stderr: socket hang up");
    report("done", { usage: null });
    const session = useChatStore.getState().bySession[KEY];
    expect(session?.error).toBe(`${notice}\nengine stderr: socket hang up`);
    expect(session?.streaming).toBe(false);
  });

  it("leaves a manual stop's late diagnostics as they were", async () => {
    stopWatchdog = startStallWatchdog();
    await useChatStore.getState().interrupt();
    report("warn", "engine stderr: socket hang up");
    expect(useChatStore.getState().bySession[KEY]?.error).toBe("engine stderr: socket hang up");
  });
});

describe("turns that are quiet for longer", () => {
  const CLAUDE_TAB = { engine: "claude", sessionId: "big-1", workspacePath: WS };
  const CLAUDE_KEY = "claude/big-1";
  const session = () => useChatStore.getState().bySession[CLAUDE_KEY];

  beforeEach(async () => {
    // The turn every test of this file starts with is not the subject here.
    report("done", { usage: null });
    vi.mocked(ipc.sendMessage).mockResolvedValue({ runId: "run-2", sessionId: null });
    useChatStore.setState({ activeEngine: "claude", openTabs: [CLAUDE_TAB], active: CLAUDE_TAB });
    await advance(1000);
    vi.mocked(ipc.interruptSession).mockClear();
    stopWatchdog = startStallWatchdog();
  });

  afterEach(() => {
    vi.mocked(ipc.sendMessage).mockResolvedValue({ runId: "run-1", sessionId: null });
    vi.mocked(ipc.sessionRequestSize).mockResolvedValue(null);
    useRequestSizes.setState({ byKey: {}, dismissed: {} });
  });

  it("waits for a large request to be sent, and says how large it was", async () => {
    await useChatStore.getState().send("继续", []);
    // Small when the turn began: its own screenshots made it grow.
    vi.mocked(ipc.sessionRequestSize).mockResolvedValue({ bytes: 28 * 1024 * 1024, images: 34, imageBytes: 1 });
    await advance(9 * 60_000);
    expect(session()?.streaming).toBe(true);
    await advance(41_000);
    expect(session()?.streaming).toBe(false);
    expect(session()?.error).toContain("已 9 分钟没有收到模型的任何数据，已自动停止本轮");
    expect(session()?.error).toContain("这次请求约 28.0 MB，网络慢时光传完就要几分钟");
  });

  it("lets a compaction finish, and stops one that never does", async () => {
    void useChatStore.getState().compactContext(CLAUDE_KEY);
    await advance(5 * 60_000 - 2000);
    expect(session()).toMatchObject({ streaming: true, compaction: { automatic: false } });
    expect(ipc.networkCheck).not.toHaveBeenCalled();
    // Past what one takes: checked and warned about first, then stopped.
    await advance(3000);
    expect(ipc.networkCheck).toHaveBeenCalledTimes(1);
    await advance(4 * 60_000);
    expect(session()?.streaming).toBe(true);
    await advance(62_000);
    expect(session()?.streaming).toBe(false);
    expect(session()?.error).toContain("已 10 分钟没有收到模型的任何数据");
  });
});

describe("network check of a stalled turn", () => {
  it("runs once when the warning starts, for the session's engine and channel", async () => {
    useChatStore.setState((s) => ({
      bySession: { ...s.bySession, [KEY]: { ...s.bySession[KEY]!, activeProvider: "relay-a" } },
    }));
    setStallAutoStopMinutes(0);
    vi.mocked(ipc.getAppSettings).mockResolvedValue(settingsWith(0));
    stopWatchdog = startStallWatchdog();
    await advance(59_000);
    expect(ipc.networkCheck).not.toHaveBeenCalled();
    await advance(2000);
    expect(ipc.networkCheck).toHaveBeenCalledTimes(1);
    expect(ipc.networkCheck).toHaveBeenCalledWith("omp", "relay-a");
    // The same stall does not check again, however long it lasts.
    await advance(10 * 60_000);
    expect(ipc.networkCheck).toHaveBeenCalledTimes(1);
    expect(networkCheckFor(KEY)?.status).toBe("done");
  });

  it("checks again for a new stall after output resumed", async () => {
    setStallAutoStopMinutes(0);
    vi.mocked(ipc.getAppSettings).mockResolvedValue(settingsWith(0));
    stopWatchdog = startStallWatchdog();
    await advance(61_000);
    report("delta", "恢复了");
    await advance(30_000);
    expect(ipc.networkCheck).toHaveBeenCalledTimes(1);
    await advance(31_000);
    expect(ipc.networkCheck).toHaveBeenCalledTimes(2);
  });

  it("does not check while a tool runs", async () => {
    stopWatchdog = startStallWatchdog();
    report("message", { role: "tool", text: "bash", args: { command: "cargo build" } });
    await advance(4 * 60_000);
    expect(ipc.networkCheck).not.toHaveBeenCalled();
  });

  it("puts what it found into the auto-stop notice", async () => {
    vi.mocked(ipc.networkCheck).mockResolvedValue({
      outcome: "proxy_unreachable",
      target: "relay.example.com",
      targetSource: "channel",
      proxy: "http://127.0.0.1:7890",
      proxyReachable: false,
      status: null,
      elapsedMs: null,
      detail: "connection refused",
    });
    setStallAutoStopMinutes(2);
    vi.mocked(ipc.getAppSettings).mockResolvedValue(settingsWith(2));
    stopWatchdog = startStallWatchdog();
    await advance(121_000);
    const error = useChatStore.getState().bySession[KEY]?.error ?? "";
    expect(error).toContain("已自动停止本轮");
    expect(error).toContain("网络检查：连不上 relay.example.com（渠道地址）：本机连不上代理 http://127.0.0.1:7890（connection refused）");
    expect(notifyInterrupted).toHaveBeenCalledWith(KEY, error);
  });

  it("still stops, and says the check did not finish, when the check fails", async () => {
    vi.mocked(ipc.networkCheck).mockRejectedValue(new Error("bridge down"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    setStallAutoStopMinutes(2);
    vi.mocked(ipc.getAppSettings).mockResolvedValue(settingsWith(2));
    stopWatchdog = startStallWatchdog();
    await advance(121_000);
    const session = useChatStore.getState().bySession[KEY];
    expect(session?.streaming).toBe(false);
    expect(session?.error).toContain("网络检查没有完成");
  });

  it("forgets the check once the turn ended", async () => {
    setStallAutoStopMinutes(2);
    vi.mocked(ipc.getAppSettings).mockResolvedValue(settingsWith(2));
    stopWatchdog = startStallWatchdog();
    await advance(121_000);
    await advance(2000);
    expect(networkCheckFor(KEY)).toBeUndefined();
  });
});
