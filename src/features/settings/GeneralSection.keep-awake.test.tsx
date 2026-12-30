import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppSettings } from "@/lib/ipc";

const host = vi.hoisted(() => ({ canKeepAwake: true }));
const { getAppSettings, updateAppSettings } = vi.hoisted(() => ({
  getAppSettings: vi.fn(),
  updateAppSettings: vi.fn(),
}));
vi.mock("@/lib/ipc", () => ({
  ipc: new Proxy(
    { getAppSettings, updateAppSettings },
    {
      get: (target, prop) =>
        prop in target ? Reflect.get(target, prop) : async () => null,
    },
  ),
}));
vi.mock("./keep-awake", () => ({
  get CAN_KEEP_AWAKE() {
    return host.canKeepAwake;
  },
}));

import i18n from "@/lib/i18n";
import { builtinSearchEntries } from "./builtin-search";
import { GeneralSection } from "./GeneralSection";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** What the host has on disk: writes land here, reads come from here. */
let stored: Partial<AppSettings>;
let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  await i18n.changeLanguage("en");
  host.canKeepAwake = true;
  stored = { theme: "system", language: "en", sidebarThreadLimit: 10 };
  getAppSettings.mockReset().mockImplementation(async () => ({ ...stored }));
  updateAppSettings.mockReset().mockImplementation(async (next: AppSettings) => {
    stored = next;
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function render() {
  await act(async () => {
    root.render(
      <MemoryRouter>
        <GeneralSection />
      </MemoryRouter>,
    );
  });
}

function findSwitch() {
  return container.querySelector<HTMLInputElement>(
    `input[role="switch"][aria-label="${i18n.t("settings.keepAwakeWhileRunning")}"]`,
  );
}

async function click(element: HTMLElement | null) {
  if (!element) throw new Error("switch not rendered");
  await act(async () => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

describe("keeping the computer awake (设置 → 通用 → 行为)", () => {
  it("is off until the user turns it on", async () => {
    await render();
    expect(findSwitch()?.checked).toBe(false);
    expect(updateAppSettings).not.toHaveBeenCalled();
  });

  it("is found by the settings search, on the row it renders", async () => {
    await render();
    const entry = builtinSearchEntries.find((e) => e.anchor === "keepAwakeWhileRunning");
    expect(entry).toMatchObject({ page: "general", labelKey: "settings.keepAwakeWhileRunning" });
    expect(container.querySelector(`[data-setting-anchor='${entry?.anchor}']`)).not.toBeNull();
  });

  it("saves the choice onto the latest settings, both ways", async () => {
    await render();
    // Changed elsewhere after this page read its copy.
    stored = { ...stored, claudeHideAttribution: true };
    await click(findSwitch());
    expect(stored).toMatchObject({ keepAwakeWhileRunning: true, claudeHideAttribution: true });
    expect(findSwitch()?.checked).toBe(true);

    await click(findSwitch());
    expect(stored).toMatchObject({ keepAwakeWhileRunning: false, claudeHideAttribution: true });
    expect(findSwitch()?.checked).toBe(false);
  });

  it("goes back and says so when saving failed", async () => {
    updateAppSettings.mockRejectedValue(new Error("disk full"));
    await render();
    await click(findSwitch());
    expect(findSwitch()?.checked).toBe(false);
    expect(container.querySelector("[role='alert']")?.textContent).toContain("disk full");
  });

  it("is not offered where the host cannot do it", async () => {
    host.canKeepAwake = false;
    stored = { ...stored, keepAwakeWhileRunning: true };
    await render();
    expect(container.querySelector("[data-setting-anchor='alwaysShowReplyDetails']")).not.toBeNull();
    expect(findSwitch()).toBeNull();
  });
});
