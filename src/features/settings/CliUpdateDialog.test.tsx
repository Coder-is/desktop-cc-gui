import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/lib/i18n";
import type { CliUpdatePlan } from "@/lib/ipc";
import { CliUpdateDialog } from "./CliUpdateDialog";
import type { CliUpdateFlow, CliUpdateFlowState } from "./useCliUpdateFlow";

void i18n;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LINE = 'curl -fsSL https://claude.ai/install.sh | bash; echo "__CCGUI_CLI_DONE__$?"';

const terminalPlan: CliUpdatePlan = {
  engine: "claude",
  action: "update",
  kind: "native",
  command: [LINE],
  manualCommand: "curl -fsSL https://claude.ai/install.sh | bash",
  terminalCommand: LINE,
  canRun: true,
  blockers: [],
  platform: "macos",
};

let container: HTMLDivElement;
let root: Root | null;

function flow(state: Partial<CliUpdateFlowState>): CliUpdateFlow {
  return {
    state: {
      status: "terminal",
      visible: true,
      plan: terminalPlan,
      error: null,
      notice: null,
      runId: null,
      logs: [],
      progress: null,
      ...state,
    },
    begin: vi.fn(async () => true),
    close: vi.fn(),
    show: vi.fn(),
  };
}

async function render(value: CliUpdateFlow) {
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <MemoryRouter>
        <CliUpdateDialog engine="claude" flow={value} />
      </MemoryRouter>,
    ),
  );
}

const text = () => document.body.textContent ?? "";
const button = (label: string) =>
  [...document.body.querySelectorAll("button")].find((b) => b.textContent === label);

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  container.remove();
});

describe("CliUpdateDialog", () => {
  it("stays out of the way while a one-click run is going", async () => {
    await render(flow({ status: "running", visible: false, runId: "claude-1" }));
    expect(text()).toBe("");
  });
});

describe("CliUpdateDialog terminal installs", () => {
  it("says the installer is running in the terminal and offers the way there", async () => {
    await render(flow({}));
    expect(text()).toContain(i18n.t("settings.cliUpdateTerminalDesc"));
    expect(text()).toContain(i18n.t("settings.cliUpdateTerminalHint"));
    expect(text()).toContain(LINE);
    expect(text()).toContain(i18n.t("settings.cliUpdateInTerminal"));
    expect(text()).toContain(i18n.t("settings.cliUpdateGoToTerminal"));
    // Output lives in the terminal tab: no in-app log box.
    expect(container.ownerDocument.querySelector("pre.max-h-56")).toBeNull();
    expect(text()).not.toContain(i18n.t("settings.cliUpdateWaitingOutput"));
  });

  it("renders the no-workspace notice from i18n, with a retry", async () => {
    const value = flow({ status: "error", notice: "no-workspace" });
    await render(value);
    expect(text()).toContain(i18n.t("settings.cliUpdateFailedDesc"));
    expect(text()).toContain(i18n.t("settings.cliUpdateNoWorkspace"));
    await act(async () => button(i18n.t("settings.cliUpdateRetry"))!.click());
    expect(value.begin).toHaveBeenCalledWith({ fromDialog: true });
  });
});

const downloadPlan: CliUpdatePlan = {
  engine: "claude",
  action: "install",
  kind: "download",
  command: [],
  manualCommand: "",
  terminalCommand: null,
  download: {
    sources: ["registry.npmjs.org", "registry.npmmirror.com"],
    installDir: "C:\\Users\\me\\.ccgui-next\\cli\\claude",
  },
  canRun: true,
  blockers: [],
  platform: "windows",
};

describe("CliUpdateDialog in-app download installs", () => {
  it("on failure, describes the download, the reason and the log", async () => {
    await render(
      flow({
        plan: downloadPlan,
        status: "error",
        runId: "claude-1",
        error: "Claude Code 下载失败（registry.npmjs.org：返回 HTTP 404）",
        logs: [{ stream: "stdout", text: "正在从 registry.npmjs.org 查询 Claude Code 的最新版本…" }],
      }),
    );
    expect(text()).toContain(i18n.t("settings.cliUpdateDownloadHint"));
    expect(text()).toContain("registry.npmjs.org → registry.npmmirror.com");
    expect(text()).toContain("C:\\Users\\me\\.ccgui-next\\cli\\claude");
    expect(text()).toContain(i18n.t("settings.cliUpdateKindDownload"));
    expect(text()).toContain("返回 HTTP 404");
    expect(text()).toContain("正在从 registry.npmjs.org 查询");
    // Nothing to copy: no manual command, no terminal line.
    expect(text()).not.toContain(i18n.t("settings.cliUpdateManualCommand"));
    expect(text()).not.toContain(i18n.t("settings.cliUpdateTerminalCommand"));
  });

  it("a retry started here shows the download as a progress bar above the live log", async () => {
    const mib = 1024 * 1024;
    await render(
      flow({
        plan: downloadPlan,
        status: "running",
        runId: "claude-1",
        logs: [{ stream: "stdout", text: "开始下载 Claude Code 2.1.337（来源 registry.npmjs.org）" }],
        progress: { done: 41 * mib, total: 164 * mib },
      }),
    );
    expect(text()).toContain(i18n.t("settings.cliUpdateRunningDesc"));
    const bar = document.body.querySelector('[role="progressbar"]');
    expect(bar?.getAttribute("aria-valuenow")).toBe("25");
    expect(text()).toContain(
      i18n.t("settings.cliUpdateDownloadProgress", { done: "41.0", total: "164.0", percent: 25 }),
    );
    expect(text()).toContain("开始下载 Claude Code 2.1.337");
  });

  it("shows only the amount when the server sent no size", async () => {
    await render(
      flow({
        plan: downloadPlan,
        status: "running",
        runId: "claude-1",
        progress: { done: 3 * 1024 * 1024, total: null },
      }),
    );
    const bar = document.body.querySelector('[role="progressbar"]');
    expect(bar?.hasAttribute("aria-valuenow")).toBe(false);
    expect(text()).toContain(i18n.t("settings.cliUpdateDownloadProgressUnknown", { done: "3.0" }));
  });
});
