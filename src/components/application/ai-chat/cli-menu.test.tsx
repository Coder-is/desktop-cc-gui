import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@/lib/i18n";
import i18n from "@/lib/i18n";
import { CliMenu } from "./cli-menu";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

const OPTIONS = [
  { id: "claude", label: "Claude Code", available: true },
  { id: "codex", label: "Codex", available: true },
  { id: "omp", label: "OMP", available: true },
];

const MODELS = {
  claude: [{ id: "default", label: "Default" }],
  codex: [{ id: "gpt-6-astra", label: "gpt-6-astra" }],
  omp: [{ id: "openai/gpt-5", label: "gpt-5" }],
};

const CHANNELS = {
  codex: [
    { id: "c1", label: "codex-one" },
    { id: "c2", label: "codex-two" },
  ],
};

function Harness({ initialEngine = "claude" }: { initialEngine?: string }) {
  const [engine, setEngine] = useState(initialEngine);
  const [selectedChannels, setSelectedChannels] = useState({ codex: "c1" });
  return (
    <CliMenu
      options={OPTIONS}
      value={engine}
      onChange={setEngine}
      modelsByEngine={MODELS}
      models={{}}
      onModelChange={() => {}}
      efforts={{}}
      onEffortChange={() => {}}
      channelsByEngine={CHANNELS}
      selectedChannels={selectedChannels}
      onChannelChange={(engine, id) => {
        setSelectedChannels((channels) => ({ ...channels, [engine]: id }));
      }}
      ompServiceTier={null}
      onOmpServiceTierChange={async () => {}}
      codexServiceTier={null}
      onCodexServiceTierChange={async () => {}}
    />
  );
}

describe("CliMenu flyout switching", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    // jsdom has no matchMedia; desktop (no match) is the branch under test.
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  const render = (initialEngine?: string) =>
    act(() => {
      root.render(<Harness initialEngine={initialEngine} />);
    });

  /** The flyout is the panel carrying the engine header. */
  const flyoutTitle = () =>
    [...document.querySelectorAll("span")]
      .map((span) => span.textContent ?? "")
      .find((text) => text.endsWith("引擎")) ?? null;

  /** Engine rows live in the popover's dialog; the composer chip is a button
   *  too and shares the engine's display name, so scope the lookup. */
  const engineRow = (label: string) => {
    const dialog = document.querySelector('[role="dialog"]');
    return (
      [...(dialog?.querySelectorAll("button") ?? [])].find((button) =>
        button.textContent?.trim().startsWith(label),
      ) ?? null
    );
  };

  const openMenu = async () => {
    const chip = container.querySelector<HTMLButtonElement>("button")!;
    await act(async () => {
      chip.click();
    });
  };

  const enter = async (element: Element) => {
    await act(async () => {
      element.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
  };
  const leave = async (element: Element) => {
    await act(async () => {
      element.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
    });
  };
  /** Let the hover-intent timer (and then some) elapse. */
  const settleHover = async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 400);
    await act(async () => {
      await promise;
    });
  };

  const click = async (element: Element) => {
    await act(async () => {
      (element as HTMLElement).click();
    });
  };

  it("底部入口提示保留完整模型名称和不同的模型 ID", async () => {
    act(() => root.render(
      <CliMenu
        options={OPTIONS} value="claude" onChange={() => {}}
        modelsByEngine={{ claude: [{ id: "relay/deepseek-v4.1-flash", label: "deepseek-v4.1-flash" }] }}
        models={{ claude: "relay/deepseek-v4.1-flash" }} onModelChange={() => {}}
        efforts={{}} onEffortChange={() => {}}
        ompServiceTier={null} onOmpServiceTierChange={async () => {}}
        codexServiceTier={null} onCodexServiceTierChange={async () => {}}
      />,
    ));
    const chip = container.querySelector("button")!;
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
      chip.focus();
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)); });
    const tooltip = document.querySelector('[role="tooltip"]');
    expect(tooltip?.textContent).toContain("Claude Code / deepseek-v4.1-flash");
    expect(tooltip?.textContent).toContain("relay/deepseek-v4.1-flash");
  });

  it("点击菜单外关闭后清空模型搜索", async () => {
    render();
    await openMenu();
    const search = () =>
      document.querySelector<HTMLInputElement>('[data-engine-flyout] input:not([type="range"])')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search(), "gpt");
      search().dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(search().value).toBe("gpt");
    // 外部点击走 close()，不经过 onOpenChange。
    await act(async () => {
      document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    expect(document.querySelector("[data-engine-flyout]")).toBeNull();
    await openMenu();
    expect(search().value).toBe("");
  });

  it("切换 Codex 渠道后保留面板并将焦点交回渠道按钮", async () => {
    render("codex");
    await openMenu();
    await click(engineRow("Codex")!);
    const trigger = document.querySelector<HTMLButtonElement>(
      "[data-engine-flyout] button[aria-expanded]",
    )!;
    await click(trigger);
    const list = document.getElementById(trigger.getAttribute("aria-controls")!)!;
    const row = [...list.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(
      (button) => button.textContent?.trim() === "codex-two",
    )!;

    // A real pointer/keyboard activation focuses the row before selecting it.
    // A bare .click() misses the focus loss when the dropdown unmounts it.
    await act(async () => {
      row.focus();
      row.click();
    });

    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.textContent).toContain("codex-two");
    expect(document.activeElement).toBe(trigger);
    expect(flyoutTitle()).toBe("Codex CLI 引擎");
    expect(engineRow("Codex")?.getAttribute("aria-pressed")).toBe("true");
  });

  it("指针掠过引擎行不触发切换", async () => {
    render();
    await openMenu();
    await click(engineRow("Codex")!);
    expect(flyoutTitle()).toBe("Codex CLI 引擎");

    // A pointer crossing Claude's row on its way into the panel leaves
    // before the hover-intent delay, so the panel must stay put.
    await enter(engineRow("Claude")!);
    await leave(engineRow("Claude")!);
    await settleHover();
    expect(flyoutTitle()).toBe("Codex CLI 引擎");
  });

  it("悬停停留后打开对应引擎面板", async () => {
    render();
    await openMenu();
    await click(engineRow("Codex")!);
    expect(flyoutTitle()).toBe("Codex CLI 引擎");

    // Dwelling on a row past the intent delay pre-opens its flyout.
    await enter(engineRow("Claude")!);
    await settleHover();
    expect(flyoutTitle()).toBe("Claude Code 引擎");
  });

  it("面板搜索框输入期间悬停不换面板", async () => {
    render();
    await openMenu();
    await click(engineRow("Codex")!);
    expect(flyoutTitle()).toBe("Codex CLI 引擎");

    // While the user is typing in the panel's search field, a dwelling
    // hover must not yank the panel away; the click path still works.
    const search = document.querySelector<HTMLInputElement>(
      "[data-engine-flyout] input",
    )!;
    await act(async () => {
      search.focus();
    });
    await enter(engineRow("Claude")!);
    await settleHover();
    expect(flyoutTitle()).toBe("Codex CLI 引擎");
  });

  it("点击引擎行切换面板", async () => {
    render();
    await openMenu();
    await click(engineRow("Codex")!);
    expect(flyoutTitle()).toBe("Codex CLI 引擎");

    await click(engineRow("Claude")!);
    expect(flyoutTitle()).toBe("Claude Code 引擎");
  });

  it("reports which engine's model list is on screen (so an old catalog can be refreshed)", async () => {
    const onShowModels = vi.fn();
    act(() =>
      root.render(
        <CliMenu
          options={OPTIONS}
          value="claude"
          onChange={() => {}}
          modelsByEngine={MODELS}
          models={{}}
          onModelChange={() => {}}
          efforts={{}}
          onEffortChange={() => {}}
          ompServiceTier={null}
          onOmpServiceTierChange={async () => {}}
          codexServiceTier={null}
          onCodexServiceTierChange={async () => {}}
          onShowModels={onShowModels}
        />,
      ),
    );
    expect(onShowModels).not.toHaveBeenCalled();
    // Opening the menu shows the active engine's list.
    await openMenu();
    expect(onShowModels).toHaveBeenLastCalledWith("claude");
    // Switching the panel to another engine shows that engine's list.
    await click(engineRow("Codex")!);
    expect(onShowModels).toHaveBeenLastCalledWith("codex");
    expect(onShowModels).toHaveBeenCalledTimes(2);
  });

  it("picking another engine's model switches engines first, then applies the model", async () => {
    // 在已有对话里点另一个引擎的模型 = 换引擎接着聊：先切过去，模型要落在切过去之后的会话上
    // （先设模型会设到原对话上，那里另一个引擎的模型没意义，选择就丢了）。
    const calls: string[] = [];
    act(() =>
      root.render(
        <CliMenu
          options={OPTIONS}
          value="claude"
          onChange={(engine) => calls.push(`engine:${engine}`)}
          modelsByEngine={MODELS}
          models={{}}
          onModelChange={(engine, id) => calls.push(`model:${engine}:${id}`)}
          efforts={{}}
          onEffortChange={() => {}}
          ompServiceTier={null}
          onOmpServiceTierChange={async () => {}}
          codexServiceTier={null}
          onCodexServiceTierChange={async () => {}}
        />,
      ),
    );
    await openMenu();
    await click(engineRow("Codex")!);
    const model = [...document.querySelectorAll<HTMLElement>('[role="dialog"] [role="option"], [role="dialog"] button')].find(
      (element) => element.textContent?.trim() === "gpt-6-astra",
    );
    expect(model).toBeTruthy();
    await click(model!);
    expect(calls).toEqual(["engine:codex", "model:codex:gpt-6-astra"]);
  });

  describe("install / update prompts", () => {
    const LIFECYCLE_OPTIONS = [
      { id: "codex", label: "Codex", available: true, lifecycle: { kind: "update" as const, version: "0.177.4", attention: true } },
      { id: "claude", label: "Claude Code", available: false, lifecycle: { kind: "install" as const, version: null, attention: false } },
    ];

    function LifecycleHarness({ onLifecycle, onChange }: { onLifecycle: (id: string) => void; onChange: (id: string) => void }) {
      return (
        <CliMenu
          options={LIFECYCLE_OPTIONS}
          value="codex"
          onChange={onChange}
          modelsByEngine={{ codex: MODELS.codex }}
          models={{}}
          onModelChange={() => {}}
          efforts={{}}
          onEffortChange={() => {}}
          ompServiceTier={null}
          onOmpServiceTierChange={async () => {}}
          codexServiceTier={null}
          onCodexServiceTierChange={async () => {}}
          onEngineLifecycle={onLifecycle}
        />
      );
    }

    const buttonByText = (text: string) =>
      [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === text) ?? null;

    it("the trigger carries a red dot (and says why) while a prompt is not dismissed", async () => {
      act(() => root.render(<LifecycleHarness onLifecycle={() => {}} onChange={() => {}} />));
      const chip = container.querySelector("button")!;
      expect(chip.getAttribute("aria-label")).toContain(i18n.t("chat.cliLifecycleAttention"));
    });

    it("the update button opens the update, without switching engines or opening the flyout", async () => {
      const onLifecycle = vi.fn();
      const onChange = vi.fn();
      act(() => root.render(<LifecycleHarness onLifecycle={onLifecycle} onChange={onChange} />));
      await openMenu();
      await click(buttonByText(i18n.t("chat.cliLifecycleUpdate", { version: "0.177.4" }))!);
      expect(onLifecycle).toHaveBeenCalledWith("codex");
      expect(onChange).not.toHaveBeenCalled();
      // The menu closed for the dialog.
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    });

    it("a not-installed row is the way in to installing it", async () => {
      const onLifecycle = vi.fn();
      const onChange = vi.fn();
      act(() => root.render(<LifecycleHarness onLifecycle={onLifecycle} onChange={onChange} />));
      await openMenu();
      expect(engineRow("Claude")?.textContent).toContain(i18n.t("chat.cliLifecycleNotInstalled"));
      await click(engineRow("Claude")!);
      expect(onLifecycle).toHaveBeenCalledWith("claude");
      expect(onChange).not.toHaveBeenCalled();
    });
  });
});
