import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/lib/i18n";
import { useRequestSizes } from "../request-size";
import { useChatStore, type ActiveSession } from "../store";
import { EMPTY_SESSION } from "../store/stream";
import { LargeRequestNotice } from "./LargeRequestNotice";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const MB = 1024 * 1024;
const tab: ActiveSession = { engine: "claude", sessionId: "s-a", workspacePath: "/tmp/ws" };
const KEY = "claude/s-a";
const originalCompactContext = useChatStore.getState().compactContext;
const compactContext = vi.fn(async () => {});

let container: HTMLDivElement;
let root: Root;

const render = (active: ActiveSession | null = tab, noEnabledEngines = false) =>
  act(async () => {
    root.render(<LargeRequestNotice active={active} noEnabledEngines={noEnabledEngines} />);
  });
const size = (mb: number, images = 0, imageMb = 0) =>
  act(async () => {
    useRequestSizes.setState({ byKey: { [KEY]: { bytes: mb * MB, images, imageBytes: imageMb * MB } } });
  });
const notice = () => container.querySelector<HTMLElement>('[role="status"]');
const button = () => container.querySelector<HTMLButtonElement>('[role="status"] button')!;
const close = () => act(async () => container.querySelector<HTMLElement>('[aria-label="先不压缩"]')!.click());

beforeEach(async () => {
  await i18n.changeLanguage("zh");
  compactContext.mockClear();
  useRequestSizes.setState({ byKey: {}, dismissed: {} });
  useChatStore.setState({ bySession: { [KEY]: EMPTY_SESSION }, streamingByKey: {}, compactContext });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useChatStore.setState({ compactContext: originalCompactContext, bySession: {}, streamingByKey: {} });
});

describe("the reminder above the composer", () => {
  it("says how much every request of a large conversation sends, and what of it is images", async () => {
    await render();
    expect(notice()).toBeNull();
    await size(7.9);
    expect(notice()).toBeNull();
    await size(12.3, 18, 11);
    expect(notice()?.textContent).toContain("每次请求约 12.3 MB（其中 18 张图片占 11.0 MB），每用一次工具都要整个重传");
    // Text can add up as well.
    await size(9);
    expect(notice()?.textContent).toContain("每次请求约 9.0 MB，每用一次工具");
    // Only in that conversation.
    await render({ ...tab, sessionId: "s-b" });
    expect(notice()).toBeNull();
    await render({ ...tab, sessionId: null });
    expect(notice()).toBeNull();
    await render(null);
    expect(notice()).toBeNull();
  });

  it("names the limit in the warning colour once it comes close", async () => {
    await size(28.1, 34, 26.9);
    await render();
    expect(notice()?.textContent).toContain("每次请求约 28.1 MB（其中 34 张图片占 26.9 MB），上限是 32.0 MB，超过就发不出去");
    expect(notice()?.querySelector("span")?.className).toContain("text-text-warning-primary");
  });

  it("compacts this conversation when asked to, never by itself", async () => {
    await size(28);
    await render();
    expect(compactContext).not.toHaveBeenCalled();
    await act(async () => button().click());
    expect(compactContext).toHaveBeenCalledExactlyOnceWith(KEY, { trigger: "manual" });
  });

  it("stays while a turn or a compaction runs, with a button that says why it waits", async () => {
    await size(28);
    await render();
    await act(async () => useChatStore.setState({ streamingByKey: { [KEY]: true } }));
    expect(button().getAttribute("aria-disabled")).toBe("true");
    expect(button().title).toBe("这一轮结束后才能压缩");
    // A native `disabled` would swallow the hover that shows the reason.
    expect(button().disabled).toBe(false);
    await act(async () => button().click());
    expect(compactContext).not.toHaveBeenCalled();

    await act(async () =>
      useChatStore.setState({
        bySession: { [KEY]: { ...EMPTY_SESSION, compaction: { automatic: false, startedAt: 1 } } },
      }),
    );
    expect(button().textContent).toBe("压缩中…");
    await render(tab, true);
    expect(button().title).toBe("还没有启用任何 CLI，暂时无法发送");
  });

  it("closed, it only comes back once there is more to say", async () => {
    await size(12);
    await render();
    await close();
    expect(notice()).toBeNull();
    await size(20);
    expect(notice()).toBeNull();
    await size(25);
    expect(notice()).not.toBeNull();
    await close();
    await size(31);
    expect(notice()).toBeNull();
  });
});
