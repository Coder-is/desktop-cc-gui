import { act, createElement, Fragment, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/ipc", () => ({ ipc: { cliVersionStatus: vi.fn(), cliUpdate: vi.fn() } }));
// The cards' enter / exit animation is the library's business: render them
// in place so the test sees exactly what is mounted.
vi.mock("motion/react", () => ({
  AnimatePresence: ({ children }: { children: ReactNode }) => createElement(Fragment, null, children),
  m: {
    div: ({
      initial: _initial,
      animate: _animate,
      exit: _exit,
      transition: _transition,
      ...rest
    }: Record<string, unknown>) => createElement("div", rest),
  },
}));

import "@/lib/i18n";
import type { CliVersionStatus } from "@/lib/ipc";
import type { EngineId } from "./providers";
import { CLI_RUN_NOTICE_MS, CliRunToasts } from "./CliRunToasts";
import {
  announceCliRunSucceeded,
  registerCliRunDetails,
  resetCliRunActivityForTests,
} from "./cliRunActivity";
import {
  claimCliRun,
  releaseCliRun,
  resetCliVersionStoreForTests,
  setCliRunProgress,
  setCliVersionStatus,
} from "./useCliVersionStatus";

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const MIB = 1024 * 1024;

function versionStatus(engine: EngineId, over: Partial<CliVersionStatus> = {}): CliVersionStatus {
  return {
    engine,
    installed: true,
    localVersion: "2.1.351 (Claude Code)",
    latestVersion: "2.1.352",
    updateAvailable: true,
    updateKind: "npm",
    ...over,
  };
}

describe("CliRunToasts", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    resetCliVersionStoreForTests();
    resetCliRunActivityForTests();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(<CliRunToasts />));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  const text = () => container.textContent ?? "";
  const buttonNamed = (label: string) =>
    [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === label || b.getAttribute("aria-label") === label,
    );
  const bar = () => container.querySelector('[role="progressbar"]');

  it("shows nothing while no CLI is installing", () => {
    expect(container.childElementCount).toBe(0);
  });

  it("follows an npm update from any page: preparing, then the megabytes fetched", async () => {
    await act(async () => {
      setCliVersionStatus("claude", versionStatus("claude"));
      claimCliRun("claude");
    });
    expect(text()).toContain("正在更新 Claude Code");
    expect(text()).toContain("正在准备…");
    expect(text()).toContain("不用停在这里等");
    // No size: the bar slides instead of filling.
    expect(bar()?.hasAttribute("aria-valuenow")).toBe(false);
    expect(bar()?.querySelector("[data-indeterminate]")).not.toBeNull();

    await act(async () => setCliRunProgress("claude", { done: 85.34 * MIB, total: null }));
    expect(text()).toContain("已下载 85.3 MB");

    await act(async () => releaseCliRun("claude"));
    expect(container.childElementCount).toBe(0);
  });

  it("a download with a size fills the bar, and says when it is unpacking", async () => {
    await act(async () => {
      setCliVersionStatus("codex", versionStatus("codex", { installed: false, localVersion: null }));
      claimCliRun("codex");
      setCliRunProgress("codex", { done: 41 * MIB, total: 164 * MIB });
    });
    expect(text()).toContain("正在安装 Codex CLI");
    expect(text()).toContain("已下载 41.0 / 164.0 MB（25%）");
    expect(bar()?.getAttribute("aria-valuenow")).toBe("25");

    await act(async () => setCliRunProgress("codex", { done: 164 * MIB, total: 164 * MIB }));
    expect(text()).toContain("下载完成，正在安装…");
    expect(bar()?.querySelector("[data-indeterminate]")).not.toBeNull();
  });

  it("详情 opens the run's dialog when the host runs it", async () => {
    await act(async () => {
      setCliVersionStatus("kimi", versionStatus("kimi"));
      claimCliRun("kimi");
    });
    // The DSH card's own runs have no dialog to open here.
    expect(buttonNamed("详情")).toBeUndefined();

    const open = vi.fn();
    let withdraw = () => {};
    await act(async () => {
      withdraw = registerCliRunDetails("kimi", open);
    });
    await act(async () => buttonNamed("详情")!.click());
    expect(open).toHaveBeenCalledTimes(1);

    await act(async () => withdraw());
    expect(buttonNamed("详情")).toBeUndefined();
  });

  it("hiding a card lasts for that run only", async () => {
    await act(async () => {
      setCliVersionStatus("pi", versionStatus("pi"));
      claimCliRun("pi");
    });
    await act(async () => buttonNamed("隐藏（安装会继续）")!.click());
    expect(text()).not.toContain("正在更新");

    // The next run shows again.
    await act(async () => releaseCliRun("pi"));
    await act(async () => claimCliRun("pi"));
    expect(text()).toContain("正在更新 PI CLI");
  });

  it("a finished run says which version is now in use, then goes by itself", async () => {
    vi.useFakeTimers();
    await act(async () =>
      announceCliRunSucceeded({ engine: "claude", install: false, version: "2.1.352 (Claude Code)" }),
    );
    expect(text()).toContain("Claude Code 已更新到 2.1.352");
    expect(text()).not.toContain("(Claude Code)");

    await act(async () => {
      vi.advanceTimersByTime(CLI_RUN_NOTICE_MS - 1);
    });
    expect(text()).toContain("已更新到");
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(container.childElementCount).toBe(0);
  });

  it("a notice can be closed, and a new run of the same CLI replaces it", async () => {
    await act(async () =>
      announceCliRunSucceeded({ engine: "grok", install: true, version: null }),
    );
    expect(text()).toContain("Grok CLI 已安装");
    await act(async () => buttonNamed("关闭")!.click());
    expect(container.childElementCount).toBe(0);

    await act(async () =>
      announceCliRunSucceeded({ engine: "grok", install: false, version: "0.9.0" }),
    );
    await act(async () => {
      setCliVersionStatus("grok", versionStatus("grok", { updateKind: "download" }));
      claimCliRun("grok");
    });
    // While it runs again, only the running card shows.
    expect(text()).toContain("正在更新 Grok CLI");
    expect(text()).not.toContain("已更新到");
  });
});
