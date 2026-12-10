import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClaudeAllowRules, Workspace } from "@/lib/ipc";

const listClaudeAllowRules = vi.fn();
const revokeClaudeAllowRules = vi.fn();
vi.mock("@/lib/ipc", () => ({
  ipc: {
    listClaudeAllowRules: () => listClaudeAllowRules(),
    revokeClaudeAllowRules: (workspace: string, rules: string[], version: string) =>
      revokeClaudeAllowRules(workspace, rules, version),
  },
}));
// jsdom looks like the web bridge; the card is desktop-only.
vi.mock("@/lib/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/transport")>()),
  isWeb: false,
}));

import i18n from "@/lib/i18n";
import { ClaudeAllowRulesCard, allowRulesErrorCode, visibleAllowRules } from "./ClaudeAllowRulesCard";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const WORKSPACES: Workspace[] = [
  { id: "w1", path: "/repo/app", name: "我的应用", lastOpenedAt: null, sortOrder: null, groupId: null },
];

function rules(overrides: Partial<ClaudeAllowRules> = {}): ClaudeAllowRules {
  return {
    workspace: "/repo/app",
    path: "/repo/app/.claude/settings.local.json",
    exists: true,
    rules: ["Bash(git status:*)", "Read", "Bash(git status:*)"],
    version: "v1",
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  listClaudeAllowRules.mockReset();
  revokeClaudeAllowRules.mockReset();
  await i18n.changeLanguage("zh");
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
    root.render(<ClaudeAllowRulesCard workspaces={WORKSPACES} />);
  });
}

async function click(element: Element) {
  await act(async () => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

function button(label: string): HTMLButtonElement {
  const found = [...document.body.querySelectorAll("button")].find(
    (candidate) =>
      candidate.getAttribute("aria-label") === label || candidate.textContent?.trim() === label,
  );
  if (!found) throw new Error(`button not rendered: ${label}`);
  return found;
}

describe("ClaudeAllowRulesCard", () => {
  it("shows the heading and an empty state when no workspace has rules", async () => {
    listClaudeAllowRules.mockResolvedValue([
      rules({ rules: [], exists: false, version: "" }),
    ]);
    await render();
    expect(container.querySelector("[data-setting-anchor='claudeAllowRules']")).not.toBeNull();
    expect(container.textContent).toContain(i18n.t("settings.allowRules.empty"));
  });

  it("lists each workspace's unique rules under its name, and read errors in words", async () => {
    listClaudeAllowRules.mockResolvedValue([
      rules(),
      rules({ workspace: "/other/second-proj", path: "/other/second-proj/.claude/settings.local.json", rules: [], error: "format" }),
    ]);
    await render();
    const text = container.textContent ?? "";
    expect(text).toContain("我的应用");
    expect(text.split("Bash(git status:*)").length - 1).toBe(1);
    expect(text).toContain("Read");
    // Not a registered name → falls back to the folder name.
    expect(text).toContain("second-proj");
    expect(text).toContain(i18n.t("settings.allowRules.readError.format"));
  });

  it("revokes one rule after confirming, sending the file version", async () => {
    listClaudeAllowRules.mockResolvedValue([rules()]);
    revokeClaudeAllowRules.mockResolvedValue(rules({ rules: ["Read"], version: "v2" }));
    await render();
    await click(button(i18n.t("settings.allowRules.revoke", { rule: "Bash(git status:*)" })));
    expect(revokeClaudeAllowRules).not.toHaveBeenCalled();
    await click(button(i18n.t("settings.allowRules.revokeConfirmButton")));
    expect(revokeClaudeAllowRules).toHaveBeenCalledWith("/repo/app", ["Bash(git status:*)"], "v1");
    expect(container.textContent).not.toContain("Bash(git status:*)");
    expect(container.textContent).toContain("Read");
  });

  it("revokes every rule of a workspace at once", async () => {
    listClaudeAllowRules.mockResolvedValue([rules()]);
    revokeClaudeAllowRules.mockResolvedValue(rules({ rules: [], version: "v2" }));
    await render();
    await click(button(i18n.t("settings.allowRules.revokeAll")));
    await click(button(i18n.t("settings.allowRules.revokeConfirmButton")));
    expect(revokeClaudeAllowRules).toHaveBeenCalledWith(
      "/repo/app",
      ["Bash(git status:*)", "Read"],
      "v1",
    );
    expect(container.textContent).toContain(i18n.t("settings.allowRules.empty"));
  });

  it("cancelling the confirmation changes nothing", async () => {
    listClaudeAllowRules.mockResolvedValue([rules()]);
    await render();
    await click(button(i18n.t("settings.allowRules.revoke", { rule: "Read" })));
    await click(button(i18n.t("common.cancel")));
    expect(revokeClaudeAllowRules).not.toHaveBeenCalled();
  });

  it("on a conflict says so and re-reads the file", async () => {
    listClaudeAllowRules
      .mockResolvedValueOnce([rules()])
      .mockResolvedValueOnce([rules({ rules: ["Read", "Write"], version: "v3" })]);
    revokeClaudeAllowRules.mockRejectedValue({ code: "conflict", message: "changed on disk" });
    await render();
    await click(button(i18n.t("settings.allowRules.revoke", { rule: "Read" })));
    await click(button(i18n.t("settings.allowRules.revokeConfirmButton")));
    expect(container.textContent).toContain(i18n.t("settings.allowRules.revokeError.conflict"));
    expect(listClaudeAllowRules).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Write");
  });

  it("helpers: error codes and visible workspaces", () => {
    expect(allowRulesErrorCode({ code: "conflict", message: "x" })).toBe("conflict");
    expect(allowRulesErrorCode(new Error("boom"))).toBe("internal");
    expect(visibleAllowRules(null)).toEqual([]);
    expect(visibleAllowRules([rules({ rules: [] }), rules({ workspace: "/b" })]).map((r) => r.workspace)).toEqual(["/b"]);
  });
});
