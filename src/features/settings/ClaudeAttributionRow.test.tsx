import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const getAppSettings = vi.hoisted(() => vi.fn());
const updateAppSettings = vi.hoisted(() => vi.fn());
vi.mock("@/lib/ipc", () => ({
  ipc: new Proxy(
    { getAppSettings, updateAppSettings },
    { get: (target, prop) => (prop in target ? Reflect.get(target, prop) : async () => null) },
  ),
}));

import i18n from "@/lib/i18n";
import { ClaudeAttributionRow } from "./ClaudeAttributionRow";
import { CliEngineSettingsCard } from "./CliEngineSettingsCard";
import type { EngineId } from "./providers";
import type { CliConfigState } from "./useCliConfig";

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const LABEL = "提交和 PR 不带 Claude 署名";

function makeCli(engine: EngineId): CliConfigState {
  return {
    t: i18n.t,
    config: null,
    engine,
    error: null,
    busy: false,
    dialog: null,
    setDialog: () => {},
    pendingDelete: null,
    setPendingDelete: () => {},
    currentId: "",
    enabled: true,
    entries: [],
    officialActive: true,
    officialEditing: false,
    setOfficialEditing: () => {},
    saveOfficialConfig: () => Promise.resolve(null),
    mutate: vi.fn(),
    activate: () => {},
    saveProvider: () => {},
    confirmDelete: () => {},
  } as CliConfigState;
}

let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  getAppSettings.mockReset();
  updateAppSettings.mockReset();
  getAppSettings.mockResolvedValue({ theme: "light", customModels: {}, appendSystemPrompt: "keep me" });
  updateAppSettings.mockResolvedValue(undefined);
  await i18n.changeLanguage("zh");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function render(node: React.ReactNode) {
  await act(async () => {
    root.render(node);
  });
}

function toggle(): HTMLInputElement | null {
  return container.querySelector<HTMLInputElement>(`input[role="switch"][aria-label="${LABEL}"]`);
}

async function click(element: Element) {
  await act(async () => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

describe("ClaudeAttributionRow", () => {
  it("is off by default and turning it on saves only this key onto the latest settings", async () => {
    await render(<ClaudeAttributionRow />);
    const input = toggle()!;
    expect(input.checked).toBe(false);
    expect(input.disabled).toBe(false);
    expect(container.textContent).toContain("Co-Authored-By");
    await click(input);
    expect(updateAppSettings).toHaveBeenCalledWith({
      theme: "light",
      customModels: {},
      appendSystemPrompt: "keep me",
      claudeHideAttribution: true,
    });
    expect(toggle()!.checked).toBe(true);
  });

  it("shows the stored state and turns it back off", async () => {
    getAppSettings.mockResolvedValue({ claudeHideAttribution: true });
    await render(<ClaudeAttributionRow />);
    expect(toggle()!.checked).toBe(true);
    await click(toggle()!);
    expect(updateAppSettings).toHaveBeenCalledWith({ claudeHideAttribution: false });
    expect(toggle()!.checked).toBe(false);
  });

  it("rolls back and explains when saving fails", async () => {
    updateAppSettings.mockRejectedValue(new Error("disk full"));
    await render(<ClaudeAttributionRow />);
    await click(toggle()!);
    expect(toggle()!.checked).toBe(false);
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("保存失败");
    expect(alert?.textContent).toContain("disk full");
  });

  it("only appears on the Claude Code engine card", async () => {
    await render(<CliEngineSettingsCard cli={makeCli("claude")} onEditOfficial={() => {}} />);
    expect(toggle()).toBeTruthy();
    await render(<CliEngineSettingsCard cli={makeCli("codex")} onEditOfficial={() => {}} />);
    expect(toggle()).toBeNull();
  });
});
