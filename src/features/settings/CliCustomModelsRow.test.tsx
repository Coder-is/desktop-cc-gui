import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({ settings: { customModels: { claude: ["claude-opus-4-8", "my-model"] } } as Record<string, unknown> }));
vi.mock("@/lib/ipc", () => ({
  ipc: {
    getAppSettings: vi.fn(() => Promise.resolve(structuredClone(store.settings))),
    updateAppSettings: vi.fn((next: Record<string, unknown>) => {
      store.settings = next;
      return Promise.resolve();
    }),
  },
}));

import { ipc } from "@/lib/ipc";
import i18n from "@/lib/i18n";
import { CliEngineSettingsCard } from "./CliEngineSettingsCard";
import { CLI_CONFIG_CHANGED_EVENT } from "./providers";
import type { CliConfigState } from "./useCliConfig";

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

describe("custom models row", () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("lists added models on the row and deletes one in place", async () => {
    await i18n.changeLanguage("zh");
    const cli = { t: i18n.t, engine: "claude" } as unknown as CliConfigState;
    await act(async () => root.render(<CliEngineSettingsCard cli={cli} onEditOfficial={() => {}} />));
    const row = container.querySelector('[data-setting-anchor="cliCustomModels"]')!;
    expect(row.textContent).toContain("claude-opus-4-8");
    expect(row.textContent).toContain("my-model");
    const changed = vi.fn();
    window.addEventListener(CLI_CONFIG_CHANGED_EVENT, changed);
    const del = row.querySelector<HTMLButtonElement>('button[aria-label="删除 my-model"]')!;
    await act(async () => del.click());
    window.removeEventListener(CLI_CONFIG_CHANGED_EVENT, changed);
    expect(ipc.updateAppSettings).toHaveBeenCalledWith(expect.objectContaining({ customModels: { claude: ["claude-opus-4-8"] } }));
    expect(changed).toHaveBeenCalledOnce();
    expect(row.textContent).not.toContain("my-model");
    // Deleting must not also open the edit dialog behind it.
    expect(document.body.textContent).not.toContain("添加的模型会出现在该 CLI 的模型选择列表中");
  });
});
