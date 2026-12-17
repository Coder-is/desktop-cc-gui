import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentLimitsCard, type AgentLimitsCardProps } from "./agent-limits-card";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const text: AgentLimitsCardProps["text"] = {
  contextWindow: "上下文窗口",
  freeSpace: "空闲",
  planUsageLimits: "套餐用量上限",
  managePlan: "管理套餐",
};

describe("AgentLimitsCard plan section", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  async function renderCard(props: Partial<AgentLimitsCardProps>) {
    await act(async () => {
      root.render(<AgentLimitsCard context={{ max: 200_000, segments: [] }} text={text} {...props} />);
    });
  }

  it("rate windows keep their bar; little left takes the error colour", async () => {
    await renderCard({
      plan: "Max 20x",
      limits: [
        { label: "5 小时", used: 0.52, resets: "2 小时后重置" },
        { label: "每周 · Fable", used: 0.95, resets: "", danger: true },
      ],
    });
    expect(container.textContent).toContain("套餐用量上限 · Max 20x");
    expect(container.textContent).toContain("52%");
    const figure = Array.from(container.querySelectorAll("span.tabular-nums")).find(
      (s) => s.textContent === "95%",
    );
    expect(figure?.className).toContain("text-text-error-primary");
    const fills = container.querySelectorAll<HTMLElement>("[style*='width: 95%']");
    expect(fills[0]?.style.backgroundColor).toBe("var(--color-text-error-primary)");
  });

  it("an amount row shows its value without a bar, under its own header", async () => {
    await renderCard({
      planTitle: "账户余额",
      plan: "DeepSeek",
      planNote: "查询于 14:00",
      limits: [{ label: "余额", resets: "", value: "¥8.99" }],
    });
    expect(container.textContent).toContain("账户余额 · DeepSeek");
    expect(container.textContent).not.toContain("套餐用量上限");
    expect(container.querySelector("[data-testid='plan-limits-note']")?.textContent).toBe("查询于 14:00");
    const label = Array.from(container.querySelectorAll("span")).find((s) => s.textContent === "余额");
    const row = label?.closest("div.flex-col") as HTMLElement | null;
    expect(row?.textContent).toBe("余额¥8.99");
    expect(row?.querySelector(".bg-chart-track")).toBeNull();
  });

  it("a note alone still shows the section (loading, failed)", async () => {
    await renderCard({ plan: "Kimi Coding", planNote: "查询失败：网络不通或超时", limits: [] });
    expect(container.textContent).toContain("套餐用量上限 · Kimi Coding");
    expect(container.textContent).toContain("查询失败：网络不通或超时");
  });

  it("no limits and no note: no plan section", async () => {
    await renderCard({ plan: "", limits: [] });
    expect(container.textContent).not.toContain("套餐用量上限");
  });
});
