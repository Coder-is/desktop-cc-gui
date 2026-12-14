import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EngineInfo } from "@/lib/ipc";

let engines: EngineInfo[] = [];
vi.mock("../store", () => ({
  useChatStore: (select: (s: unknown) => unknown) => select({ engines }),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
const requestCliLifecycle = vi.fn();
vi.mock("@/features/settings/CliLifecycleDialogHost", () => ({
  requestCliLifecycle: (engine: string) => requestCliLifecycle(engine),
}));

import i18n from "@/lib/i18n";
import { resetCliLifecycleForTests } from "@/features/settings/cliLifecycle";
import { CliOnboardingBanner } from "./CliOnboardingBanner";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function engine(id: string, available: boolean, enabled = true): EngineInfo {
  return { id, available, enabled, supportsImages: false, permissions: [] } as EngineInfo;
}

let container: HTMLDivElement;
let root: Root;

async function render() {
  await act(async () => root.render(<CliOnboardingBanner />));
}

const button = (label: string) =>
  [...container.querySelectorAll("button")].find((b) => b.textContent === label);

beforeEach(() => {
  resetCliLifecycleForTests();
  requestCliLifecycle.mockClear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("CliOnboardingBanner", () => {
  it("first run: one 安装 button per missing CLI, each opening its install dialog", async () => {
    engines = [engine("claude", false), engine("codex", false), engine("kimi", false)];
    await render();
    expect(container.textContent).toContain(
      i18n.t("chat.cliOnboardingText", { engines: `Claude Code${i18n.t("chat.cliOnboardingJoiner")}Codex CLI` }),
    );
    await act(async () => button(i18n.t("chat.cliOnboardingInstall", { engine: "Codex CLI" }))!.click());
    expect(requestCliLifecycle).toHaveBeenCalledWith("codex");
  });

  it("以后再说 hides it for good", async () => {
    engines = [engine("claude", false), engine("codex", false)];
    await render();
    await act(async () => button(i18n.t("chat.cliOnboardingLater"))!.click());
    expect(container.textContent).toBe("");
    await render();
    expect(container.textContent).toBe("");
  });

  it("stays away once one of them is installed (the menu row covers the other)", async () => {
    engines = [engine("claude", true), engine("codex", false)];
    await render();
    expect(container.textContent).toBe("");
  });

  it("a CLI the user turned off does not count as missing", async () => {
    engines = [engine("claude", false, false), engine("codex", false)];
    await render();
    expect(container.textContent).toContain(i18n.t("chat.cliOnboardingInstall", { engine: "Codex CLI" }));
    expect(button(i18n.t("chat.cliOnboardingInstall", { engine: "Claude Code" }))).toBeUndefined();
  });
});
