import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/lib/i18n";
import { QuotaRefreshButton, QuotaSummary } from "./QuotaSummary";
import type { QuotaData, QuotaView } from "./format";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = Date.now();

function data(over: Partial<QuotaData>): QuotaView {
  return {
    kind: "data",
    data: {
      plan: null,
      windows: [],
      balances: [],
      extra: null,
      daily: null,
      fetchedAt: NOW,
      failure: null,
      retryAt: null,
      ...over,
    },
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  await i18n.changeLanguage("zh");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

async function render(node: React.ReactNode) {
  await act(async () => root.render(node));
}

const summary = () => container.querySelector<HTMLElement>("[data-testid='quota-summary']");

describe("QuotaSummary on a channel row", () => {
  it("shows the remaining share in at most two lines with the details on hover", async () => {
    await render(
      <QuotaSummary
        view={data({
          plan: "Max 20x",
          windows: [
            { id: "five_hour", kind: "session", label: null, usedPercent: 6, windowSeconds: 18_000, resetsAt: NOW + 3 * 3_600_000 + 12 * 60_000 },
            { id: "seven_day", kind: "weekly", label: null, usedPercent: 59, windowSeconds: 604_800, resetsAt: null },
          ],
        })}
      />,
    );
    const node = summary()!;
    expect(node.dataset.state).toBe("data");
    expect(node.textContent).toBe("5 小时剩余 94% · 每周 41%");
    expect(node.querySelector("[data-low]")).toBeNull();
    const title = node.getAttribute("title") ?? "";
    expect(title).toContain("套餐：Max 20x");
    expect(title).toContain("5 小时：剩余 94%，3 小时 12 分后重置");
    expect(title).toMatch(/查询于 \d{2}:\d{2}/);
  });

  it("a balance, and 10% or less left in the error colour", async () => {
    await render(<QuotaSummary view={data({ balances: [{ currency: "CNY", amount: 8.99, total: null }] })} />);
    expect(summary()!.textContent).toBe("余额 ¥8.99");

    await render(
      <QuotaSummary
        view={data({
          windows: [
            { id: "five_hour", kind: "session", label: null, usedPercent: 92, windowSeconds: 18_000, resetsAt: null },
            { id: "weekly", kind: "weekly", label: null, usedPercent: 40, windowSeconds: 604_800, resetsAt: null },
          ],
        })}
      />,
    );
    const low = summary()!.querySelectorAll<HTMLElement>("[data-low]");
    expect(low).toHaveLength(1);
    expect(low[0].textContent).toBe("5 小时剩余 8%");
    expect(low[0].className).toContain("text-text-error-primary");
  });

  it("the ccpl daily quota", async () => {
    await render(
      <QuotaSummary view={data({ daily: { spent: 6.8, limit: 10, pending: false, resetsAt: NOW + 3_600_000 } })} />,
    );
    expect(summary()!.textContent).toBe("今日剩余 $3.20 / $10");
    expect(summary()!.getAttribute("title")).toContain("北京时间 0 点重置");
  });

  it("a failure is a quiet 查询失败 with the reason on hover", async () => {
    await render(
      <QuotaSummary view={{ kind: "failed", reason: "服务商不认这个密钥（HTTP 401）", retryAt: NOW + 60_000 }} />,
    );
    const node = summary()!;
    expect(node.dataset.state).toBe("failed");
    expect(node.textContent).toBe("查询失败");
    expect(node.className).toContain("text-text-tertiary");
    expect(node.getAttribute("title")).toBe("查询失败：服务商不认这个密钥（HTTP 401）\n1 分钟后才会再查询");
  });

  it("stale numbers stay readable and say the latest lookup failed", async () => {
    await render(
      <QuotaSummary
        view={data({ balances: [{ currency: "USD", amount: 3, total: null }], failure: "网络不通或超时" })}
      />,
    );
    expect(summary()!.dataset.state).toBe("stale");
    expect(summary()!.getAttribute("title")).toContain("最近一次查询失败：网络不通或超时");
  });

  it("loading is a small spinner", async () => {
    await render(<QuotaSummary view={{ kind: "loading" }} />);
    const node = summary()!;
    expect(node.getAttribute("role")).toBe("status");
    expect(node.getAttribute("aria-label")).toBe("正在查询额度");
    expect(node.querySelector(".animate-spin")).not.toBeNull();
  });

  it("a channel with nothing to show renders nothing", async () => {
    await render(<QuotaSummary view={{ kind: "none" }} />);
    expect(container.innerHTML).toBe("");
    // The offer needs a handler; without one there is nothing to click.
    await render(<QuotaSummary view={{ kind: "offer" }} />);
    expect(container.innerHTML).toBe("");
  });

  it("查看额度 runs the lookup without activating the row", async () => {
    const onOffer = vi.fn();
    const onRow = vi.fn();
    await render(
      <div onClick={onRow}>
        <QuotaSummary view={{ kind: "offer" }} onOffer={onOffer} />
      </div>,
    );
    const button = summary() as HTMLButtonElement;
    expect(button.tagName).toBe("BUTTON");
    expect(button.textContent).toBe("查看额度");
    await act(async () => button.click());
    expect(onOffer).toHaveBeenCalledTimes(1);
    expect(onRow).not.toHaveBeenCalled();
  });

  it("declined and signed-out states are quiet text", async () => {
    await render(<QuotaSummary view={{ kind: "declined" }} />);
    expect(summary()!.textContent).toBe("未授权");
    await render(<QuotaSummary view={{ kind: "unavailable", label: "未登录", reason: "CLI 未登录官方账号" }} />);
    expect(summary()!.textContent).toBe("未登录");
    expect(summary()!.getAttribute("title")).toBe("CLI 未登录官方账号");
  });
});

describe("QuotaRefreshButton", () => {
  it("spins while every source re-reads; a failed source skips the check", async () => {
    let finish: (ok: boolean) => void = () => {};
    const onRefresh = vi.fn(() => new Promise<boolean>((resolve) => (finish = resolve)));
    await render(<QuotaRefreshButton onRefresh={onRefresh} />);
    const button = container.querySelector<HTMLButtonElement>("[data-testid='quota-refresh']")!;
    expect(button.getAttribute("aria-label")).toBe("刷新额度");
    await act(async () => button.click());
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(button.disabled).toBe(true);
    expect(button.querySelector(".animate-refresh-spin")).not.toBeNull();
    await act(async () => finish(false));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 700));
    });
    // Failure: back to the plain icon, no check.
    expect(button.disabled).toBe(false);
    expect(button.querySelector(".animate-refresh-spin")).toBeNull();
    expect(button.querySelector(".scale-100.opacity-100.text-notification-success-foreground")).toBeNull();
  });
});
