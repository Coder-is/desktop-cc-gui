/** 「标注页面」in the pane: when the picking layer goes up and comes down, and
 *  what happens to the notes. The page side is a stand-in that answers the
 *  way browser_notes.js does; the script itself has its own test. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/lib/i18n";

const mocks = vi.hoisted(() => ({ notes: vi.fn(), dismiss: vi.fn(), focus: vi.fn() }));

vi.mock("@/lib/transport", () => ({ invoke: vi.fn(), isWeb: false, listen: vi.fn() }));
vi.mock("./webview", () => ({
  createBrowserWebview: vi.fn(() => Promise.resolve()),
  setBrowserWebviewBounds: vi.fn(() => Promise.resolve()),
  setBrowserWebviewVisible: vi.fn(() => Promise.resolve()),
  browserCurrentUrl: vi.fn(() => Promise.resolve(null)),
  browserGoBack: vi.fn(),
  browserGoForward: vi.fn(),
  browserReload: vi.fn(),
  browserNotes: mocks.notes,
  navigateBrowserWebview: vi.fn(),
  closeBrowserWebview: vi.fn(),
  listenBrowserNav: vi.fn(),
  listenBrowserTitle: vi.fn(),
}));
vi.mock("@/features/chat/center-surfaces", () => ({ dismissCenterSurfaces: mocks.dismiss }));
vi.mock("@/features/chat/focus-composer", () => ({ focusComposerWhenVisible: mocks.focus }));

import { useChatStore } from "@/features/chat/store";
import { sessionKey } from "@/features/chat/store/persistence";
import { BrowserPane } from "./BrowserPane";
import { useOcclusionStore } from "./occlusion";
import { usePageNotes, type PageMark } from "./page-notes";
import type { PageNotesRequest } from "./webview";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** Stand-in for the page: one layer, one pick at a time. */
const page = {
  on: false,
  left: false,
  seq: 0,
  picked: null as unknown,
  marks: [] as PageMark[],
  error: null as string | null,
  log: [] as string[],
  answer(request: PageNotesRequest) {
    page.log.push(request.action);
    if (page.error) throw new Error(page.error);
    if (request.action === "start") {
      Object.assign(page, { on: true, left: false, picked: null, marks: request.marks });
    } else if (request.action === "stop") {
      Object.assign(page, { on: false, picked: null, marks: [] });
    } else if (page.on && request.marks) page.marks = request.marks;
    const fresh = request.action === "poll" && page.seq > request.seen ? page.picked : null;
    return { ok: true, on: page.on, left: page.left, seq: page.seq, picked: fresh };
  },
  click(label: string) {
    page.seq += 1;
    page.picked = {
      kind: "element",
      url: "http://localhost:5173/",
      title: "",
      selector: `button.${label}`,
      tag: "<button>",
      rect: { x: 1, y: 2, width: 3, height: 4 },
      viewport: { width: 800, height: 600 },
      scroll: { x: 0, y: 0 },
      source: null,
      components: [],
      role: "button",
      label,
      text: label,
      within: null,
    };
  },
  reset() {
    Object.assign(page, { on: false, left: false, seq: 0, picked: null, marks: [], error: null, log: [] });
  },
};

const CHAT = { engine: "claude", sessionId: "s1", workspacePath: "/w" };
const KEY = sessionKey(CHAT.engine, CHAT.sessionId, CHAT.workspacePath);
const TAB = { id: "b1", url: "http://localhost:5173/", title: "" };

let container: HTMLDivElement;
let root: Root;

const render = (active = true) => act(async () => root.render(<BrowserPane tab={TAB} active={active} />));
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const button = (text: string) =>
  [...container.querySelectorAll("button")].find(
    (el) => el.textContent?.trim() === text || el.getAttribute("aria-label") === text,
  )!;
const press = (text: string) => act(async () => button(text).click());
const field = () => container.querySelector("textarea");
const key = (target: Element, init: KeyboardEventInit) =>
  act(async () => void target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })));

function write(text: string) {
  const area = field()!;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, text);
  return act(async () => void area.dispatchEvent(new Event("input", { bubbles: true })));
}

async function startAndClick(label: string) {
  await press("标注页面");
  await pass(10);
  page.click(label);
  await pass(250);
}

beforeEach(async () => {
  vi.useFakeTimers();
  page.reset();
  mocks.notes.mockReset().mockImplementation(async (_id: string, request: PageNotesRequest) => page.answer(request));
  mocks.dismiss.mockReset();
  mocks.focus.mockReset();
  usePageNotes.setState({ byTab: {} });
  useOcclusionStore.setState({ openIds: new Set() });
  useChatStore.setState({ active: CHAT as never, drafts: {} });
  await i18n.changeLanguage("zh");
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as never;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe("annotating a page", () => {
  it("touches the page only after the button is pressed, and stops asking when it is released", async () => {
    await render();
    await pass(2000);
    expect(page.log).toEqual([]);
    await press("标注页面");
    await pass(500);
    expect(page.log.slice(0, 2)).toEqual(["start", "poll"]);
    expect(button("标注页面").getAttribute("aria-pressed")).toBe("true");
    await press("标注页面");
    await pass(50);
    expect(page.log.at(-1)).toBe("stop");
    const calls = page.log.length;
    await pass(2000);
    expect(page.log).toHaveLength(calls);
    expect(page.on).toBe(false);
  });

  it("a click on the page opens the note; saving numbers it on the page and goes on", async () => {
    await render();
    await startAndClick("save");
    expect(container.textContent).toContain("标注 button「save」");
    expect(document.activeElement).toBe(field());
    await write("改成红色");
    await key(field()!, { key: "Enter", ctrlKey: true });
    expect(field()).toBeNull();
    expect(container.textContent).toContain("1 条标注");
    await pass(250);
    expect(page.on).toBe(true);
    expect(page.marks).toEqual([{ number: 1, url: TAB.url, selector: "button.save", offset: null }]);
    expect(JSON.stringify(mocks.notes.mock.calls)).not.toContain("改成红色");
  });

  it("hands all notes to the composer without sending, the one being typed too", async () => {
    useChatStore.setState({ drafts: { [KEY]: "先看这个" } });
    const sent = vi.fn();
    useChatStore.setState({ sendMessage: sent } as never);
    await render();
    await startAndClick("save");
    await write("第一条");
    await press("添加标注");
    page.click("cancel");
    await pass(250);
    await write("第二条");
    await press("发给 Agent");
    const draft = useChatStore.getState().drafts[KEY];
    expect(draft.startsWith("先看这个\n\n请按下面的页面标注修改")).toBe(true);
    expect(draft).toContain("1. button「save」");
    expect(draft).toContain("2. button「cancel」");
    expect(draft.indexOf("第一条")).toBeLessThan(draft.indexOf("第二条"));
    expect(sent).not.toHaveBeenCalled();
    expect(mocks.dismiss).toHaveBeenCalledTimes(1);
    expect(mocks.focus).toHaveBeenCalledTimes(1);
    expect(usePageNotes.getState().byTab.b1).toMatchObject({ picking: false, draft: null, notes: [] });
    await pass(50);
    expect(page.on).toBe(false);
  });

  it("says why it cannot send without a conversation, and keeps the notes", async () => {
    useChatStore.setState({ active: null });
    await render();
    await startAndClick("save");
    await write("第一条");
    await press("添加标注");
    expect(container.textContent).toContain("打开一个对话后才能发送");
    expect(button("发给 Agent").disabled).toBe(true);
    expect(usePageNotes.getState().byTab.b1.notes).toHaveLength(1);
  });

  it("Escape on the page ends it, Escape in the note only drops the note", async () => {
    await render();
    await startAndClick("save");
    await write("半句");
    await key(field()!, { key: "Escape", isComposing: true });
    expect(field()?.value).toBe("半句");
    await key(field()!, { key: "Escape" });
    expect(field()).toBeNull();
    expect(usePageNotes.getState().byTab.b1.picking).toBe(true);
    page.on = false;
    page.left = true;
    await pass(250);
    expect(usePageNotes.getState().byTab.b1.picking).toBe(false);
  });

  it("Escape in the app ends it, but not when it was meant for another field", async () => {
    await render();
    await press("标注页面");
    const other = document.createElement("input");
    document.body.append(other);
    await key(other, { key: "Escape" });
    expect(usePageNotes.getState().byTab.b1.picking).toBe(true);
    await key(document.body, { key: "Escape" });
    expect(usePageNotes.getState().byTab.b1.picking).toBe(false);
    other.remove();
  });

  it("puts the layer back when the page navigates", async () => {
    await render();
    await press("标注页面");
    await pass(300);
    page.on = false;
    page.seq = 0;
    await pass(500);
    expect(page.on).toBe(true);
    expect(page.log.filter((action) => action === "start")).toHaveLength(2);
    page.click("after");
    await pass(250);
    expect(container.textContent).toContain("button「after」");
  });

  it("a dialog of the app pauses it, leaving the tab ends it; both take the layer away", async () => {
    await render();
    await startAndClick("save");
    await write("写了一半");
    await act(async () => useOcclusionStore.getState().register("dialog"));
    await pass(50);
    expect(page.on).toBe(false);
    expect(usePageNotes.getState().byTab.b1.picking).toBe(true);
    await act(async () => useOcclusionStore.getState().unregister("dialog"));
    await pass(50);
    expect(page.on).toBe(true);
    await render(false);
    await pass(50);
    expect(page.on).toBe(false);
    expect(usePageNotes.getState().byTab.b1).toMatchObject({ picking: false, draft: { text: "写了一半" } });
  });

  it("closing the pane while a call is on its way still takes the layer away", async () => {
    let answer!: () => void;
    mocks.notes.mockImplementationOnce(
      (_id: string, request: PageNotesRequest) =>
        new Promise((resolve) => (answer = () => resolve(page.answer(request)))),
    );
    await render();
    await press("标注页面");
    await act(async () => root.render(null));
    expect(page.log).toEqual([]);
    await act(async () => answer());
    expect(page.log).toEqual(["start", "stop"]);
    expect(page.on).toBe(false);
  });

  it("waits for a page that is loading, and gives up with the reason after ten seconds", async () => {
    await render();
    page.error = "the page did not answer in time";
    await press("标注页面");
    await pass(5000);
    page.error = null;
    await pass(300);
    expect(page.on).toBe(true);
    page.error = "the page did not answer in time";
    await pass(11_000);
    expect(usePageNotes.getState().byTab.b1.picking).toBe(false);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("the page did not answer in time");
    page.error = null;
    await press("标注页面");
    await pass(50);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(page.on).toBe(true);
  });

  it("ignores a pick that makes no sense", async () => {
    await render();
    await press("标注页面");
    await pass(10);
    page.seq = 5;
    page.picked = { kind: "element", label: "<script>" };
    await pass(250);
    expect(field()).toBeNull();
    expect(usePageNotes.getState().byTab.b1).toMatchObject({ picking: true, draft: null });
  });

  it("notes can be listed, removed one by one and discarded", async () => {
    await render();
    await startAndClick("save");
    await write("第一条");
    await press("添加标注");
    page.click("cancel");
    await pass(250);
    await write("第二条");
    await press("添加标注");
    await press("2 条标注");
    expect(container.querySelectorAll("li")).toHaveLength(2);
    await press("删除");
    expect(container.querySelector("li")?.textContent).toContain("第二条");
    await pass(250);
    expect(page.marks.map((mark) => [mark.number, mark.selector])).toEqual([[1, "button.cancel"]]);
    await press("全部丢弃");
    expect(container.querySelector("li")).toBeNull();
    expect(container.textContent).not.toContain("条标注");
  });
});
