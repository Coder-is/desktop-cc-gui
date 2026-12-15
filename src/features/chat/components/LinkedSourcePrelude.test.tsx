import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@/lib/ipc";
import i18n from "@/lib/i18n";
import { useChatStore } from "../store";
import { EMPTY_SESSION } from "../store/stream";
import { sessionKey } from "../store/persistence";
import type { SessionLink } from "../store/session-links";
import { ContinuedElsewhereNotice, LinkedSourcePrelude } from "./LinkedSourcePrelude";
import { MessageTimeline } from "./MessageTimeline";

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: (options: { count: number }) => ({
    getVirtualItems: () => Array.from({ length: options.count }, (_, index) => ({ index, key: index, start: index * 72 })),
    getTotalSize: () => options.count * 72,
    measureElement: () => {},
    scrollToIndex: () => {},
  }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
class ObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal("ResizeObserver", ObserverStub);
vi.stubGlobal("IntersectionObserver", ObserverStub);

const WS = "/ws";
const CUT = Date.parse("2026-12-15T08:30:00Z");
const link: SessionLink = { source: { engine: "codex", sessionId: "s-codex", workspacePath: WS }, cutAt: CUT };
const sourceKey = sessionKey("codex", "s-codex", WS);

const sourceMessages: Message[] = [
  { seq: 1, role: "user", text: "第一个问题", ts: "2026-12-15T08:00:00Z" },
  { seq: 2, role: "assistant", text: "第一个回答", ts: "2026-12-15T08:00:05Z" },
  { seq: 3, role: "user", text: "第二个问题", ts: "2026-12-15T08:10:00Z" },
  { seq: 4, role: "assistant", text: "第二个回答", ts: "2026-12-15T08:10:05Z" },
  // 切换之后有人在原会话里另外接着聊：不属于这个窗口。
  { seq: 5, role: "user", text: "切换之后在原会话里问的", ts: "2026-12-15T09:00:00Z" },
];

let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  await i18n.changeLanguage("zh");
  localStorage.clear();
  useChatStore.setState({ bySession: {}, sessionLinks: {}, sessions: [] });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

async function render(node: React.ReactNode) {
  await act(async () => {
    root.render(node);
  });
}

function button(text: string): HTMLButtonElement {
  const found = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes(text));
  expect(found, text).toBeTruthy();
  return found!;
}

describe("LinkedSourcePrelude", () => {
  it("collapses the earlier conversation to one line and shows it up to the switch when expanded", async () => {
    useChatStore.setState({ bySession: { [sourceKey]: { ...EMPTY_SESSION, messages: sourceMessages } } });
    await render(<LinkedSourcePrelude link={link} targetEngine="claude" />);

    const summary = i18n.t("chat.linkedSourceSummary", { engine: "Codex CLI", count: 2 });
    const toggle = button(summary);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(container.textContent).not.toContain("第一个问题");
    expect(container.textContent).toContain(i18n.t("chat.linkedSourceDivider", { engine: "Claude Code" }));
    // 收起时那块不可聚焦、读屏不进入。
    const rows = container.querySelector('[data-testid="linked-source-rows"]')!;
    expect(rows.getAttribute("aria-hidden")).toBe("true");
    expect(rows.hasAttribute("inert")).toBe(true);

    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(rows.hasAttribute("inert")).toBe(false);
    expect(container.textContent).toContain("第一个问题");
    expect(container.textContent).toContain("第二个回答");
    expect(container.textContent).not.toContain("切换之后在原会话里问的");
    // 只读：前面那段没有分叉入口。
    expect(container.querySelector('[aria-label="' + i18n.t("chat.forkConversation") + '"]')).toBeNull();
  });

  it("reads the earlier conversation again when it was dropped from memory", async () => {
    const loadLinkedSource = vi.fn(async () => {});
    useChatStore.setState({ loadLinkedSource, bySession: { [sourceKey]: { ...EMPTY_SESSION, messages: sourceMessages } } });
    await render(<LinkedSourcePrelude link={link} targetEngine="claude" />);
    expect(loadLinkedSource).not.toHaveBeenCalled();
    // 关闭缓存清掉了原会话：显示「正在读取」，并重新读。
    await act(async () => {
      useChatStore.setState({ bySession: {} });
    });
    expect(container.textContent).toContain(i18n.t("chat.linkedSourceLoading"));
    expect(loadLinkedSource).toHaveBeenCalledWith({ engine: "codex", sessionId: "s-codex", workspacePath: WS });
  });

  it("says the earlier conversation is gone instead of failing when it cannot be read", async () => {
    useChatStore.setState({ bySession: { [sourceKey]: { ...EMPTY_SESSION, error: "session not found" } } });
    await render(<LinkedSourcePrelude link={link} targetEngine="claude" />);
    expect(container.textContent).toContain(i18n.t("chat.linkedSourceMissing", { engine: "Codex CLI" }));
    expect(container.querySelector("button[aria-expanded]")).toBeNull();
    // 分隔线照常显示，下面的对话不受影响。
    expect(container.textContent).toContain(i18n.t("chat.linkedSourceDivider", { engine: "Claude Code" }));
  });

  it("opens the original conversation in its own tab", async () => {
    useChatStore.setState({ bySession: { [sourceKey]: { ...EMPTY_SESSION, messages: sourceMessages } } });
    const selectSession = vi.fn(async () => {});
    useChatStore.setState({ selectSession });
    await render(<LinkedSourcePrelude link={link} targetEngine="claude" />);
    await act(async () => button(i18n.t("chat.linkedSourceOpen")).click());
    expect(selectSession).toHaveBeenCalledWith("codex", "s-codex", WS);
  });

  it("sits above the new engine's rows in the same timeline", async () => {
    useChatStore.setState({ bySession: { [sourceKey]: { ...EMPTY_SESSION, messages: sourceMessages } } });
    const current: Message[] = [
      { seq: 1, role: "user", text: "新引擎里的问题", ts: null },
      { seq: 2, role: "assistant", text: "新引擎的回答", ts: null },
    ];
    await render(
      <MessageTimeline
        session={{ ...EMPTY_SESSION, messages: current }}
        streaming={false}
        onLoadEarlier={() => {}}
        workspacePath={WS}
        prelude={<LinkedSourcePrelude link={link} targetEngine="claude" />}
      />,
    );
    const text = container.textContent ?? "";
    const divider = i18n.t("chat.linkedSourceDivider", { engine: "Claude Code" });
    expect(text.indexOf(divider)).toBeGreaterThanOrEqual(0);
    expect(text.indexOf(divider)).toBeLessThan(text.indexOf("新引擎里的问题"));
  });
});

describe("ContinuedElsewhereNotice", () => {
  it("points the original conversation at its continuation", async () => {
    const selectSession = vi.fn(async () => {});
    useChatStore.setState({
      selectSession,
      sessionLinks: {
        "claude/s-next": link,
        // 还没发出第一条的不算。
        "new:omp:/ws": { ...link, cutAt: CUT + 1 },
      },
    });
    await render(<ContinuedElsewhereNotice engine="codex" sessionId="s-codex" />);
    expect(container.textContent).toContain(i18n.t("chat.continuedElsewhere", { engine: "Claude Code" }));
    await act(async () => button(i18n.t("chat.continuedElsewhereOpen")).click());
    expect(selectSession).toHaveBeenCalledWith("claude", "s-next", WS);
  });

  it("shows nothing for a conversation that was not continued", async () => {
    useChatStore.setState({ sessionLinks: { "claude/s-next": link } });
    await render(<ContinuedElsewhereNotice engine="codex" sessionId="s-other" />);
    expect(container.textContent).toBe("");
    await render(<ContinuedElsewhereNotice engine="codex" sessionId={null} />);
    expect(container.textContent).toBe("");
  });
});
