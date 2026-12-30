import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppSettings } from "@/lib/ipc";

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

import { useNextPrompts } from "@/features/chat/next-prompt";
import i18n from "@/lib/i18n";
import { builtinSearchEntries } from "./builtin-search";
import { GeneralSection } from "./GeneralSection";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** What the host has on disk: writes land here, reads come from here. */
let stored: Partial<AppSettings>;
let container: HTMLDivElement;
let root: Root;

const guesses = { "claude/s-1": { runId: "run-1", text: "now step 2" } };
const label = () => i18n.t("settings.guessNextPrompt");
const toggle = () =>
  container.querySelector<HTMLInputElement>(`input[role="switch"][aria-label="${label()}"]`)!;
const flip = () => act(async () => toggle().click());

beforeEach(async () => {
  await i18n.changeLanguage("en");
  stored = { theme: "system", language: "en", sidebarThreadLimit: 10 };
  getAppSettings.mockReset().mockImplementation(async () => ({ ...stored }));
  updateAppSettings.mockReset().mockImplementation(async (next: AppSettings) => {
    stored = next;
  });
  useNextPrompts.setState({ byKey: guesses });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <MemoryRouter>
        <GeneralSection />
      </MemoryRouter>,
    );
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("guessing the next message (设置 → 通用 → 行为)", () => {
  it("is off until the user turns it on, says what it costs, and can be searched for", () => {
    expect(toggle().checked).toBe(false);
    const entry = builtinSearchEntries.find((e) => e.anchor === "guessNextPrompt");
    expect(entry).toMatchObject({ page: "general", labelKey: "settings.guessNextPrompt" });
    const row = container.querySelector("[data-setting-anchor='guessNextPrompt']");
    expect(row?.textContent).toContain("one more request per turn");
  });

  it("is saved, and turning it off also takes back what is on show", async () => {
    await flip();
    expect(stored).toMatchObject({ guessNextPrompt: true });
    expect(useNextPrompts.getState().byKey).toEqual(guesses);
    await flip();
    expect(stored).toMatchObject({ guessNextPrompt: false });
    expect(useNextPrompts.getState().byKey).toEqual({});
  });

  it("goes back and says so when saving failed", async () => {
    updateAppSettings.mockRejectedValue(new Error("disk full"));
    await flip();
    expect(toggle().checked).toBe(false);
    expect(container.querySelector("[role='alert']")?.textContent).toContain("disk full");
  });
});
