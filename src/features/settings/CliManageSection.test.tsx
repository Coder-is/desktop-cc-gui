import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CliInstallReport, CliInstallation, CliVersionStatus, EngineInfo } from "@/lib/ipc";

const mocks = vi.hoisted(() => ({
  cliInstallations: vi.fn(),
  setEngineEnabled: vi.fn(async () => undefined),
  revealInFileManager: vi.fn(async () => undefined),
}));
vi.mock("@/lib/ipc", () => ({
  ipc: new Proxy(mocks, {
    get: (target, prop) => (prop in target ? Reflect.get(target, prop) : async () => null),
  }),
}));
const host = vi.hoisted(() => ({ requestCliLifecycle: vi.fn((_engine: string) => true) }));
vi.mock("./CliLifecycleDialogHost", () => ({ requestCliLifecycle: host.requestCliLifecycle }));
// jsdom looks like the web bridge; the page is a desktop page first.
vi.mock("@/lib/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/transport")>()),
  isWeb: false,
}));

import i18n from "@/lib/i18n";
import { useChatStore } from "@/features/chat/store";
import { CliManageHeaderActions, CliManageSection } from "./CliManageSection";
import {
  batchUpgradeEngines,
  cliOverviewState,
  resetCliOverviewForTests,
  upgradeAllClis,
  type UpgradeDeps,
} from "./cliOverview";
import type { EngineId } from "./providers";
import {
  claimCliRun,
  cliVersionEntry,
  releaseCliRun,
  resetCliVersionStoreForTests,
  setCliVersionStatus,
} from "./useCliVersionStatus";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const engine = (id: string, available: boolean, enabled: boolean): EngineInfo => ({
  id,
  available,
  enabled,
  supportsImages: false,
  permissions: [],
});

function status(engine: string, over: Partial<CliVersionStatus> = {}): CliVersionStatus {
  return {
    engine,
    installed: true,
    localVersion: "1.0.0",
    latestVersion: "1.0.0",
    updateAvailable: false,
    updateKind: "npm",
    ...over,
  };
}

function copy(path: string, over: Partial<CliInstallation> = {}): CliInstallation {
  return {
    path,
    source: "npm",
    version: "1.0.0",
    runnable: true,
    failure: null,
    detail: null,
    active: false,
    onSearchPath: true,
    uninstallCommand: null,
    ...over,
  };
}

/** A report for one installed copy in use (plus any others). */
function report(
  engine: string,
  over: Partial<CliInstallReport> & { status?: CliVersionStatus } = {},
): CliInstallReport {
  const activePath = over.activePath === undefined ? `/usr/local/bin/${engine}` : over.activePath;
  return {
    engine,
    status: status(engine),
    activePath,
    activeSource: activePath ? "npm" : null,
    installs: activePath ? [copy(activePath, { active: true })] : [],
    conflict: false,
    updateTarget: activePath
      ? { kind: "npm", dir: "/usr/local/bin", inPlace: true, takesEffect: true }
      : null,
    ...over,
  };
}

const notInstalled = (engine: string) =>
  report(engine, {
    activePath: null,
    status: status(engine, { installed: false, localVersion: null, updateKind: null, latestVersion: null }),
  });

let reports: Record<string, CliInstallReport>;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  resetCliOverviewForTests();
  resetCliVersionStoreForTests();
  reports = {};
  mocks.cliInstallations.mockReset();
  mocks.cliInstallations.mockImplementation(async (id: string) => reports[id] ?? notInstalled(id));
  mocks.setEngineEnabled.mockClear();
  mocks.revealInFileManager.mockClear();
  host.requestCliLifecycle.mockReset();
  host.requestCliLifecycle.mockImplementation(() => true);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useChatStore.setState({ engines: [] });
  localStorage.clear();
});

async function render(engines: EngineInfo[]) {
  useChatStore.setState({ engines });
  await act(async () => {
    root.render(
      <>
        <CliManageHeaderActions />
        <CliManageSection />
      </>,
    );
  });
  // Let the page-open check land.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** The card row of one CLI (the row's outer element). */
function row(name: string): HTMLElement {
  const label = [...container.querySelectorAll("span")].find((el) => el.textContent === name);
  const element = label?.closest("div.border-b");
  if (!(element instanceof HTMLElement)) throw new Error(`row not rendered: ${name}`);
  return element;
}

function button(scope: ParentNode, text: string): HTMLButtonElement | undefined {
  return [...scope.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
    b.textContent?.includes(text),
  );
}

describe("CliManageSection", () => {
  it("lists every CLI with the copy in use, its source, version and action", async () => {
    reports.claude = report("claude", {
      activePath: "/home/me/.local/bin/claude",
      activeSource: "native",
      status: status("claude", {
        localVersion: "2.1.287 (Claude Code)",
        latestVersion: "2.1.289",
        updateAvailable: true,
        updateKind: "native",
      }),
      installs: [
        copy("/home/me/.local/bin/claude", { active: true, source: "native", version: "2.1.287 (Claude Code)" }),
        copy("/home/me/.nvm/versions/node/v22.3.0/bin/claude", { version: "2.0.1 (Claude Code)" }),
      ],
      conflict: true,
      updateTarget: { kind: "native", dir: "/home/me/.local/bin", inPlace: true, takesEffect: true },
    });
    reports.codex = report("codex", {
      status: status("codex", { localVersion: "codex-cli 0.175.2", latestVersion: "0.175.2" }),
    });
    reports.kimi = report("kimi", {
      status: status("kimi", { localVersion: "1.2.0", latestVersion: "1.3.0", updateAvailable: true }),
    });
    reports.grok = report("grok", {
      activePath: null,
      status: status("grok", {
        installed: false,
        localVersion: null,
        latestVersion: "1.0.46",
        updateKind: "download",
      }),
    });
    await render([
      engine("claude", true, true),
      engine("codex", true, true),
      engine("kimi", true, false),
      engine("grok", false, true),
    ]);

    // Every engine is probed once on open, and nothing more.
    expect(mocks.cliInstallations).toHaveBeenCalledTimes(13);

    const claude = row("Claude Code");
    expect(claude.textContent).toContain("/home/me/.local/bin/claude");
    expect(claude.textContent).toContain(i18n.t("cliManage.sourceNative"));
    expect(claude.textContent).toContain("2.1.287");
    expect(claude.textContent).toContain(i18n.t("cliManage.newVersion", { version: "2.1.289" }));
    expect(button(claude, i18n.t("cliManage.upgrade"))).toBeDefined();
    const others = button(claude, i18n.t("cliManage.otherInstalls", { count: 1 }));
    expect(others?.getAttribute("aria-expanded")).toBe("false");
    // Another copy is orange; versions differ, so it also carries the
    // conflict warning.
    expect(others?.className).toContain("text-text-warning-primary");
    expect(others?.getAttribute("title")).toBe(i18n.t("cliManage.conflictTitle"));
    // The full path stays readable on hover.
    expect(claude.querySelector('[title="/home/me/.local/bin/claude"]')).not.toBeNull();

    const codex = row("Codex CLI");
    expect(codex.textContent).toContain("0.175.2");
    expect(codex.textContent).not.toContain(i18n.t("cliManage.newVersion", { version: "0.175.2" }));
    expect(button(codex, i18n.t("cliManage.upgrade"))).toBeUndefined();
    expect(button(codex, i18n.t("cliManage.otherInstalls", { count: 0 }))).toBeUndefined();

    // A disabled engine is listed, marked, and its switch is off.
    const kimi = row("Kimi CLI");
    expect(kimi.textContent).toContain(i18n.t("cliManage.disabled"));
    const kimiSwitch = kimi.querySelector<HTMLInputElement>(
      `input[aria-label="${i18n.t("cliManage.enableLabel", { name: "Kimi CLI" })}"]`,
    );
    expect(kimiSwitch?.checked).toBe(false);

    // Missing and installable: the one-click download names the version.
    const grok = row("Grok CLI");
    expect(grok.textContent).toContain(i18n.t("cliManage.notInstalled"));
    const download = button(grok, i18n.t("settings.cliDownloadVersion", { version: "1.0.46" }));
    expect(download).toBeDefined();
    await act(async () => download?.click());
    expect(host.requestCliLifecycle).toHaveBeenCalledWith("grok");

    // Missing with no in-app install: the docs, no fake button.
    expect(button(row("PI CLI"), i18n.t("cliManage.installGuide"))).toBeDefined();

    // The header knows when it checked.
    expect(container.textContent).toMatch(/上次检查 \d\d:\d\d/);
  });

  it("folds out every copy, marks the one in use and offers removal hints only", async () => {
    const npmCopy = "/home/me/.nvm/versions/node/v18.20.0/bin/codex";
    reports.codex = report("codex", {
      activePath: "/home/me/.local/bin/codex",
      activeSource: "native",
      status: status("codex", { localVersion: "codex-cli 0.171.0", updateKind: "native" }),
      installs: [
        copy("/home/me/.local/bin/codex", { active: true, source: "native", version: "codex-cli 0.171.0" }),
        copy(npmCopy, {
          version: "codex-cli 0.175.2",
          uninstallCommand: 'npm uninstall -g @openai/codex --prefix "/home/me/.nvm/versions/node/v18.20.0"',
        }),
        copy("/opt/old/codex", {
          source: "native",
          version: null,
          runnable: false,
          failure: "exit",
          detail: "exit 1: Error: Cannot find module",
          onSearchPath: false,
        }),
      ],
      conflict: true,
    });
    await render([engine("codex", true, true)]);

    const codex = row("Codex CLI");
    const toggle = button(codex, i18n.t("cliManage.otherInstalls", { count: 2 }));
    expect(toggle).toBeDefined();
    await act(async () => toggle?.click());
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");

    const items = [...codex.querySelectorAll<HTMLElement>("li[data-install-path]")];
    expect(items.map((item) => item.dataset.installPath)).toEqual([
      "/home/me/.local/bin/codex",
      npmCopy,
      "/opt/old/codex",
    ]);
    expect(items[0].textContent).toContain(i18n.t("cliManage.activeInUse"));
    expect(items[1].textContent).not.toContain(i18n.t("cliManage.activeInUse"));
    // The command line runs the older copy: the advice says so.
    expect(codex.textContent).toContain(
      i18n.t("cliManage.adviceActiveOlder", { name: "Codex CLI", active: "0.171.0", newest: "0.175.2" }),
    );
    // npm copy: the exact removal command to copy, never an uninstall button.
    expect(items[1].textContent).toContain("npm uninstall -g @openai/codex");
    expect(button(items[1], i18n.t("cliManage.copyCommand"))).toBeUndefined();
    expect(items[1].querySelector(`[aria-label="${i18n.t("cliManage.copyCommand")}"]`)).not.toBeNull();
    expect(codex.textContent).not.toMatch(/卸载此|删除此/);
    // A copy that fails says so, and one off the search path is flagged.
    expect(items[2].textContent).toContain(i18n.t("cliManage.notRunnable"));
    expect(items[2].textContent).toContain(i18n.t("cliManage.offSearchPath"));

    const reveal = items[1].querySelector<HTMLButtonElement>(
      `[aria-label="${i18n.t("cliManage.reveal")}"]`,
    );
    await act(async () => reveal?.click());
    expect(mocks.revealInFileManager).toHaveBeenCalledWith(npmCopy);
  });

  function codexWithOlderCopies(paths: string[]) {
    return report("codex", {
      activePath: "/home/me/.local/bin/codex",
      activeSource: "native",
      status: status("codex", { localVersion: "codex-cli 0.177.0", updateKind: "native" }),
      installs: [
        copy("/home/me/.local/bin/codex", { active: true, source: "native", version: "codex-cli 0.177.0" }),
        ...paths.map((path) => copy(path, { version: "codex-cli 0.168.0" })),
      ],
      conflict: true,
    });
  }

  it("words the advice for a single older copy as one copy", async () => {
    reports.codex = codexWithOlderCopies(["/home/me/.nvm/versions/node/v20.18.0/bin/codex"]);
    await render([engine("codex", true, true)]);
    const toggle = button(row("Codex CLI"), i18n.t("cliManage.otherInstalls", { count: 1 }));
    await act(async () => toggle?.click());
    expect(row("Codex CLI").textContent).toContain(i18n.t("cliManage.adviceOtherOlder"));
    expect(row("Codex CLI").textContent).toContain("另一处");
    expect(row("Codex CLI").textContent).not.toContain("其他几处");
  });

  it("counts several older copies in the advice", async () => {
    reports.codex = codexWithOlderCopies([
      "/home/me/.nvm/versions/node/v20.18.0/bin/codex",
      "/home/me/.nvm/versions/node/v18.20.0/bin/codex",
    ]);
    await render([engine("codex", true, true)]);
    const toggle = button(row("Codex CLI"), i18n.t("cliManage.otherInstalls", { count: 2 }));
    await act(async () => toggle?.click());
    expect(row("Codex CLI").textContent).toContain(i18n.t("cliManage.adviceOthersOlder", { n: "2" }));
    expect(row("Codex CLI").textContent).toContain("另外 2 处");
  });

  it("asks first when an upgrade would not replace the copy in use", async () => {
    reports.dsh = report("dsh", {
      activePath: "/home/me/.hermes/node/bin/dsh",
      status: status("dsh", { localVersion: "0.4.0", latestVersion: "0.5.0", updateAvailable: true }),
      updateTarget: { kind: "npm", dir: "/usr/local/bin", inPlace: false, takesEffect: false },
    });
    await render([engine("dsh", true, true)]);
    await act(async () => button(row("DeepSeek Harness"), i18n.t("cliManage.upgrade"))?.click());
    expect(host.requestCliLifecycle).not.toHaveBeenCalled();
    const text = document.body.textContent ?? "";
    expect(text).toContain(i18n.t("cliManage.confirmTitle", { name: "DeepSeek Harness" }));
    expect(text).toContain(i18n.t("cliManage.confirmTarget", { dir: "/usr/local/bin" }));
    expect(text).toContain(i18n.t("cliManage.confirmStays"));
    await act(async () => button(document.body, i18n.t("cliManage.confirmUpgrade"))?.click());
    expect(host.requestCliLifecycle).toHaveBeenCalledWith("dsh");
  });

  it("probes on open and on 检查更新 only; a recent check is reused except for CLIs that changed", async () => {
    reports.kimi = report("kimi");
    await render([engine("kimi", true, true)]);
    expect(mocks.cliInstallations).toHaveBeenCalledTimes(13);

    // Reopened within the reuse window: nothing runs again.
    await act(async () => root.render(<></>));
    mocks.cliInstallations.mockClear();
    await render([engine("kimi", true, true)]);
    expect(mocks.cliInstallations).not.toHaveBeenCalled();

    // Kimi's own page re-probed it since: only Kimi is checked again.
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 1000);
    try {
      setCliVersionStatus("kimi", status("kimi", { localVersion: "1.0.1" }));
      await act(async () => root.render(<></>));
      await render([engine("kimi", true, true)]);
      expect(mocks.cliInstallations.mock.calls.map(([id]) => id)).toEqual(["kimi"]);
    } finally {
      clock.mockRestore();
    }

    // 检查更新 re-probes every CLI.
    mocks.cliInstallations.mockClear();
    await act(async () => button(container, i18n.t("cliManage.checkUpdates"))?.click());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(mocks.cliInstallations).toHaveBeenCalledTimes(13);
  });

  it("全部升级 takes only what the app can upgrade, one at a time, and a failure does not stop the rest", async () => {
    const outdated = (id: string, kind: "npm" | "download") =>
      report(id, {
        status: status(id, { localVersion: "1.0.0", latestVersion: "2.0.0", updateAvailable: true, updateKind: kind }),
      });
    reports.claude = report("claude", {
      status: status("claude", { localVersion: "1.0.0", latestVersion: "2.0.0", updateAvailable: true, updateKind: "native" }),
    });
    reports.kimi = outdated("kimi", "npm");
    reports.codex = outdated("codex", "download");
    reports.pi = outdated("pi", "npm");
    reports.omp = outdated("omp", "npm"); // disabled below
    reports.opencode = outdated("opencode", "npm");
    reports.dsh = report("dsh"); // up to date
    const order: string[] = [];
    let overlap = false;
    host.requestCliLifecycle.mockImplementation((id: string) => {
      order.push(id);
      if (["claude", "kimi", "codex", "pi", "omp", "opencode"].some((other) => other !== id && cliVersionEntry(other).updating)) {
        overlap = true;
      }
      claimCliRun(id as EngineId);
      setTimeout(() => {
        if (id === "pi") {
          releaseCliRun(id as EngineId, "npm 安装失败");
          return;
        }
        const done = { ...reports[id].status, localVersion: "2.0.0", updateAvailable: false };
        reports[id] = { ...reports[id], status: done };
        setCliVersionStatus(id as EngineId, done);
        releaseCliRun(id as EngineId);
      }, 5);
      return true;
    });
    await render([
      engine("claude", true, true),
      engine("kimi", true, true),
      engine("codex", true, true),
      engine("pi", true, true),
      engine("omp", true, false),
      engine("opencode", true, true),
      engine("dsh", true, true),
    ]);

    const all = button(container, i18n.t("cliManage.upgradeAll", { count: 4 }));
    expect(all).toBeDefined();
    await act(async () => all?.click());
    await act(async () => {
      await vi.waitFor(() => expect(container.textContent).toContain(i18n.t("cliManage.summaryOk", { count: 3 })), {
        timeout: 3000,
      });
    });
    // Rail order, native-installer and disabled CLIs left out, never two at once.
    expect(order).toEqual(["kimi", "codex", "pi", "opencode"]);
    expect(overlap).toBe(false);
    expect(container.textContent).toContain(
      i18n.t("cliManage.summaryFailed", { count: 1, names: "PI CLI" }),
    );
  });
});

describe("cliOverview batch", () => {
  /** A stand-in for the version store and the app-root host. */
  function fakeDeps(script: Record<string, "ok" | "fail" | "stale" | "block" | "refuse" | "stall">) {
    type FakeEntry = {
      updating: boolean;
      error: string | null;
      status: CliVersionStatus | null;
      checkedAt: number | null;
      inflight: Promise<void> | null;
    };
    const entries = new Map<string, FakeEntry>();
    const listeners = new Set<() => void>();
    const emit = () => listeners.forEach((listener) => listener());
    const running: string[] = [];
    let concurrent = 0;
    let maxConcurrent = 0;
    const entry = (id: string): FakeEntry =>
      entries.get(id) ?? {
        updating: false,
        error: null,
        status: status(id, { updateAvailable: true }),
        checkedAt: 1,
        inflight: null,
      };
    const deps: UpgradeDeps = {
      startTimeoutMs: 30,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      entry,
      start: (id) => {
        const outcome = script[id];
        if (outcome === "refuse") return false;
        running.push(id);
        if (outcome === "stall") return true;
        setTimeout(() => {
          concurrent += 1;
          maxConcurrent = Math.max(maxConcurrent, concurrent);
          entries.set(id, { ...entry(id), updating: true, error: null });
          emit();
          setTimeout(() => {
            concurrent -= 1;
            if (outcome === "block") {
              // Plan refused: the run ends with no error and no re-probe.
              entries.set(id, { ...entry(id), updating: false });
            } else {
              entries.set(id, {
                updating: false,
                error: outcome === "fail" ? "boom" : null,
                // "stale": the run succeeded, the copy in use still reports the old version.
                status: status(id, { updateAvailable: outcome !== "ok" }),
                checkedAt: 2,
                inflight: null,
              });
            }
            emit();
          }, 5);
        }, 1);
        return true;
      },
    };
    return { deps, running, maxConcurrent: () => maxConcurrent };
  }

  it("runs sequentially and records every outcome without stopping", async () => {
    const { deps, running, maxConcurrent } = fakeDeps({
      kimi: "ok",
      pi: "fail",
      omp: "refuse",
      dsh: "stall",
      grok: "stale",
      agy: "block",
      opencode: "ok",
    });
    await upgradeAllClis(["kimi", "pi", "omp", "dsh", "grok", "agy", "opencode"], deps);
    // The refused one never ran; the one that never started timed out and
    // the batch went on.
    expect(running).toEqual(["kimi", "pi", "dsh", "grok", "agy", "opencode"]);
    expect(maxConcurrent()).toBe(1);
    const batch = cliOverviewState().batch;
    expect(batch?.done).toBe(true);
    expect(batch?.current).toBeNull();
    expect(batch?.results).toEqual({
      kimi: "ok",
      pi: "failed",
      omp: "skipped",
      dsh: "skipped",
      grok: "stale",
      agy: "failed",
      opencode: "ok",
    });
  });

  it("only offers enabled, installed CLIs the app updates itself", () => {
    const statuses = new Map<string, { status: CliVersionStatus | null; updating?: boolean }>([
      ["claude", { status: status("claude", { updateAvailable: true, updateKind: "native" }) }],
      ["kimi", { status: status("kimi", { updateAvailable: true }) }],
      ["codex", { status: status("codex", { updateAvailable: true, updateKind: "download" }) }],
      ["pi", { status: status("pi", { updateAvailable: true }), updating: true }],
      ["omp", { status: status("omp", { updateAvailable: true }) }],
      ["dsh", { status: status("dsh") }],
      ["grok", { status: status("grok", { installed: false, updateAvailable: false, updateKind: "download" }) }],
      ["agy", { status: null }],
    ]);
    const enabled = (id: EngineId) => id !== "omp";
    expect(
      batchUpgradeEngines(
        ["claude", "kimi", "codex", "pi", "omp", "dsh", "grok", "agy"],
        statuses,
        enabled,
      ),
    ).toEqual(["kimi", "codex"]);
  });
});
