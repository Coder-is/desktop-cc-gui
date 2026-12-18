import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  cliVersionStatus: vi.fn(),
  cliUpdatePlan: vi.fn(),
  cliUpdate: vi.fn(),
  listenCliUpdateProgress: vi.fn(),
}));
const terminalMocks = vi.hoisted(() => ({ launchCliInstallInTerminal: vi.fn() }));
vi.mock("@/lib/ipc", () => ({ ipc: mocks }));
vi.mock("@/lib/events", () => ({
  listenCliUpdateProgress: mocks.listenCliUpdateProgress,
}));
vi.mock("./cliInstallTerminal", () => ({
  launchCliInstallInTerminal: terminalMocks.launchCliInstallInTerminal,
}));
// The launched installer keeps its tab open for the whole test.
vi.mock("@/features/terminal/sessions", () => ({
  terminalBacklog: () => "",
  hasTerminalSession: () => true,
}));

import type { CliUpdatePlan, CliVersionStatus } from "@/lib/ipc";
import type { CliUpdateProgress } from "@/lib/events";
import type { EngineId } from "./providers";
import { useCliUpdateFlow, type CliUpdateFlow } from "./useCliUpdateFlow";
import { cliVersionEntry, resetCliVersionStoreForTests } from "./useCliVersionStatus";

// React 18's act() requires this flag to be set by the test environment.
declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function versionStatus(engine: EngineId): CliVersionStatus {
  return {
    engine,
    installed: true,
    localVersion: "1.0.0",
    latestVersion: "1.1.0",
    updateAvailable: true,
    updateKind: "npm",
  };
}

function plan(engine: EngineId): CliUpdatePlan {
  return {
    engine,
    action: "update",
    kind: "npm",
    command: ["npm", "install", "-g", "pkg@latest"],
    manualCommand: "npm install -g pkg@latest",
    terminalCommand: null,
    canRun: true,
    blockers: [],
    platform: "macos",
  };
}

/** Renders the hook and captures its latest value. */
function Probe({ engine, capture }: { engine: EngineId; capture: (v: CliUpdateFlow) => void }) {
  const value = useCliUpdateFlow(engine);
  useEffect(() => {
    capture(value);
  });
  return null;
}

describe("useCliUpdateFlow", () => {
  let container: HTMLDivElement;
  let root: Root | null;
  let latest: CliUpdateFlow;
  const capture = (v: CliUpdateFlow) => {
    latest = v;
  };
  /** The progress listener registered while a run is active. */
  let progressListener: ((events: CliUpdateProgress[]) => void) | null;
  const unlisten = vi.fn();

  beforeEach(() => {
    resetCliVersionStoreForTests();
    for (const mock of Object.values(mocks)) mock.mockReset();
    unlisten.mockReset();
    mocks.listenCliUpdateProgress.mockImplementation(
      (cb: (events: CliUpdateProgress[]) => void) => {
        progressListener = cb;
        return Promise.resolve(unlisten);
      },
    );
    progressListener = null;
    terminalMocks.launchCliInstallInTerminal.mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = null;
  });

  afterEach(async () => {
    if (root) {
      const current = root;
      await act(async () => current.unmount());
    }
    container.remove();
  });

  async function render(engine: EngineId) {
    mocks.cliVersionStatus.mockResolvedValue(versionStatus(engine));
    const nextRoot = createRoot(container);
    root = nextRoot;
    await act(async () => {
      nextRoot.render(<Probe engine={engine} capture={capture} />);
    });
  }

  it("one click plans and runs right away, without a dialog", async () => {
    mocks.cliUpdatePlan.mockResolvedValue(plan("pi"));
    const run = Promise.withResolvers<{ ok: boolean; version: string | null }>();
    mocks.cliUpdate.mockReturnValue(run.promise);
    await render("pi");
    expect(latest.state.status).toBe("idle");

    await act(async () => {
      void latest.begin();
    });
    expect(latest.state.status).toBe("running");
    expect(latest.state.visible).toBe(false);
    expect(mocks.cliUpdate).toHaveBeenCalledTimes(1);
    // The listener is in place before the backend starts emitting.
    expect(mocks.listenCliUpdateProgress.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.cliUpdate.mock.invocationCallOrder[0],
    );
    // Every entry point sees the run through the shared store.
    expect(cliVersionEntry("pi").updating).toBe(true);
    const runId = mocks.cliUpdate.mock.calls[0][1] as string;

    await act(async () => {
      progressListener?.([
        { runId: "someone-else", engine: "pi", phase: "stdout", line: "foreign", exitOk: null },
        { runId, engine: "pi", phase: "stdout", line: "downloading", exitOk: null },
        { runId, engine: "pi", phase: "stderr", line: "warn: deprecated", exitOk: null },
        { runId, engine: "pi", phase: "finished", line: null, exitOk: true },
      ]);
    });
    expect(latest.state.logs).toEqual([
      { stream: "stdout", text: "downloading" },
      { stream: "stderr", text: "warn: deprecated" },
    ]);
    // The finished event alone doesn't close the run — the invoke result does.
    expect(latest.state.status).toBe("running");

    await act(async () => {
      run.resolve({ ok: true, version: "1.1.0" });
      await run.promise;
    });
    expect(latest.state.status).toBe("idle");
    expect(latest.state.visible).toBe(false);
    expect(cliVersionEntry("pi").updating).toBe(false);
    expect(unlisten).toHaveBeenCalledTimes(1);
    // Success re-probes the version through the shared store.
    expect(mocks.cliVersionStatus).toHaveBeenCalled();
  });

  it("an in-app download publishes its byte progress for the clicked button", async () => {
    mocks.cliUpdatePlan.mockResolvedValue({
      ...plan("minimax"),
      kind: "download",
      command: [],
      manualCommand: "",
      download: { sources: ["registry.npmjs.org"], installDir: "/home/me/.ccgui-next/cli/x" },
    });
    const run = Promise.withResolvers<{ ok: boolean; version: string | null }>();
    mocks.cliUpdate.mockReturnValue(run.promise);
    await render("minimax");
    await act(async () => {
      void latest.begin();
    });
    // The download runs in the app, not in a terminal tab.
    expect(terminalMocks.launchCliInstallInTerminal).not.toHaveBeenCalled();
    expect(latest.state.status).toBe("running");
    expect(latest.state.progress).toBeNull();
    const runId = mocks.cliUpdate.mock.calls[0][1] as string;

    await act(async () => {
      progressListener?.([
        { runId, engine: "minimax", phase: "stdout", line: "开始下载", exitOk: null },
        { runId, engine: "minimax", phase: "progress", line: null, exitOk: null, done: 10, total: 100 },
        { runId: "someone-else", engine: "minimax", phase: "progress", line: null, exitOk: null, done: 99, total: 100 },
        { runId, engine: "minimax", phase: "progress", line: null, exitOk: null, done: 40, total: 100 },
      ]);
    });
    expect(latest.state.progress).toEqual({ done: 40, total: 100 });
    expect(latest.state.logs).toEqual([{ stream: "stdout", text: "开始下载" }]);

    // A size the server did not send stays unknown.
    await act(async () => {
      progressListener?.([
        { runId, engine: "minimax", phase: "progress", line: null, exitOk: null, done: 50, total: null },
      ]);
    });
    expect(latest.state.progress).toEqual({ done: 50, total: null });

    await act(async () => {
      run.resolve({ ok: true, version: "2.1.337" });
      await run.promise;
    });
    expect(latest.state.status).toBe("idle");
  });

  it("a failed run opens the dialog with the error, and a retry re-plans", async () => {
    mocks.cliUpdatePlan.mockResolvedValue(plan("omp"));
    mocks.cliUpdate.mockRejectedValueOnce(new Error("npm boom"));
    await render("omp");
    await act(async () => {
      await latest.begin();
    });
    expect(latest.state.status).toBe("error");
    expect(latest.state.visible).toBe(true);
    expect(latest.state.error).toBe("npm boom");
    expect(latest.state.plan).not.toBeNull();
    expect(cliVersionEntry("omp").updating).toBe(false);

    // A retry from the dialog keeps it up with the live log.
    const run = Promise.withResolvers<{ ok: boolean; version: string | null }>();
    mocks.cliUpdate.mockReturnValue(run.promise);
    await act(async () => {
      void latest.begin({ fromDialog: true });
    });
    expect(mocks.cliUpdatePlan).toHaveBeenCalledTimes(2);
    expect(latest.state.status).toBe("running");
    expect(latest.state.visible).toBe(true);
    await act(async () => {
      run.resolve({ ok: true, version: "1.1.0" });
      await run.promise;
    });
    expect(latest.state.status).toBe("idle");
    expect(latest.state.visible).toBe(false);
  });

  it("a plan that cannot run explains why instead of running", async () => {
    mocks.cliUpdatePlan.mockResolvedValue({
      ...plan("grok"),
      kind: "none",
      canRun: false,
      blockers: ["grok 不支持一键安装/更新。"],
    });
    await render("grok");
    await act(async () => {
      await latest.begin();
    });
    expect(mocks.cliUpdate).not.toHaveBeenCalled();
    expect(latest.state.status).toBe("error");
    expect(latest.state.visible).toBe(true);
    expect(latest.state.plan?.blockers).toEqual(["grok 不支持一键安装/更新。"]);
    expect(cliVersionEntry("grok").updating).toBe(false);
  });

  it("a second click while the CLI is installing does not start another run", async () => {
    mocks.cliUpdatePlan.mockResolvedValue(plan("claude"));
    const run = Promise.withResolvers<{ ok: boolean; version: string | null }>();
    mocks.cliUpdate.mockReturnValue(run.promise);
    await render("claude");
    await act(async () => {
      void latest.begin();
    });
    let second: boolean | undefined;
    await act(async () => {
      second = await latest.begin();
    });
    expect(second).toBe(false);
    expect(mocks.cliUpdatePlan).toHaveBeenCalledTimes(1);
    expect(mocks.cliUpdate).toHaveBeenCalledTimes(1);
    await act(async () => {
      run.resolve({ ok: true, version: "1.1.0" });
      await run.promise;
    });
  });

  it("详情 brings the dialog up over a run in progress, even one still planning", async () => {
    const planned = Promise.withResolvers<CliUpdatePlan>();
    mocks.cliUpdatePlan.mockReturnValue(planned.promise);
    const run = Promise.withResolvers<{ ok: boolean; version: string | null }>();
    mocks.cliUpdate.mockReturnValue(run.promise);
    await render("kimi");

    // Nothing running: nothing to show.
    await act(async () => latest.show());
    expect(latest.state.visible).toBe(false);

    await act(async () => {
      void latest.begin();
    });
    expect(latest.state.status).toBe("planning");
    await act(async () => latest.show());
    expect(latest.state.visible).toBe(true);

    // The plan arriving keeps the dialog the user asked for.
    await act(async () => {
      planned.resolve(plan("kimi"));
      await planned.promise;
    });
    expect(latest.state.status).toBe("running");
    expect(latest.state.visible).toBe(true);

    // Closed, it can be brought back while the run goes on; success ends it.
    await act(async () => latest.close());
    expect(latest.state.visible).toBe(false);
    expect(latest.state.status).toBe("running");
    await act(async () => latest.show());
    expect(latest.state.visible).toBe(true);
    await act(async () => {
      run.resolve({ ok: true, version: "1.1.0" });
      await run.promise;
    });
    expect(latest.state.status).toBe("idle");
    expect(latest.state.visible).toBe(false);
  });

  it("closing hides the dialog but never stops the run", async () => {
    mocks.cliUpdatePlan.mockResolvedValue(plan("kimi"));
    const run = Promise.withResolvers<{ ok: boolean; version: string | null }>();
    mocks.cliUpdate.mockReturnValue(run.promise);
    await render("kimi");
    await act(async () => {
      void latest.begin({ fromDialog: true });
    });
    expect(latest.state.visible).toBe(true);

    await act(async () => {
      latest.close();
    });
    expect(latest.state.status).toBe("running");
    expect(latest.state.visible).toBe(false);
    expect(cliVersionEntry("kimi").updating).toBe(true);

    await act(async () => {
      run.resolve({ ok: true, version: "1.1.0" });
      await run.promise;
    });
    expect(latest.state.status).toBe("idle");
  });

  it("an official installer is typed into the terminal, never run by the app", async () => {
    const line = 'curl -fsSL https://claude.ai/install.sh | bash; echo "__CCGUI_CLI_DONE__$?"';
    mocks.cliUpdatePlan.mockResolvedValue({ ...plan("codex"), kind: "native", command: [line], terminalCommand: line });
    terminalMocks.launchCliInstallInTerminal.mockResolvedValue({ ok: true, terminalId: "tab-1" });
    await render("codex");
    await act(async () => {
      await latest.begin();
    });
    expect(terminalMocks.launchCliInstallInTerminal).toHaveBeenCalledWith(line);
    expect(mocks.cliUpdate).not.toHaveBeenCalled();
    expect(mocks.listenCliUpdateProgress).not.toHaveBeenCalled();
    // The dialog points the user at the terminal the installer runs in.
    expect(latest.state.status).toBe("terminal");
    expect(latest.state.visible).toBe(true);
    // The installer's tab is followed until it finishes.
    expect(cliVersionEntry("codex").updating).toBe(true);
    await act(async () => {
      latest.close();
    });
    expect(latest.state.status).toBe("idle");
  });

  it("closing while the terminal opens does not bring the dialog back", async () => {
    const line = 'curl -fsSL https://x/install.sh | bash; echo "__CCGUI_CLI_DONE__$?"';
    mocks.cliUpdatePlan.mockResolvedValue({ ...plan("opencode"), kind: "native", command: [line], terminalCommand: line });
    const opening = Promise.withResolvers<{ ok: false; reason: "terminal-unavailable" }>();
    terminalMocks.launchCliInstallInTerminal.mockReturnValue(opening.promise);
    await render("opencode");
    await act(async () => {
      void latest.begin();
    });
    expect(latest.state.status).toBe("launching");
    await act(async () => {
      latest.close();
    });
    await act(async () => {
      opening.resolve({ ok: false, reason: "terminal-unavailable" });
    });
    expect(latest.state.status).toBe("idle");
    expect(latest.state.visible).toBe(false);
    expect(cliVersionEntry("opencode").updating).toBe(false);
  });

  it("explains a missing workspace instead of running anything", async () => {
    const line = "irm https://claude.ai/install.ps1 | iex";
    mocks.cliUpdatePlan.mockResolvedValue({ ...plan("qoder"), kind: "native", command: [line], terminalCommand: line });
    terminalMocks.launchCliInstallInTerminal.mockResolvedValue({ ok: false, reason: "no-workspace" });
    await render("qoder");
    await act(async () => {
      await latest.begin();
    });
    expect(latest.state.status).toBe("error");
    expect(latest.state.visible).toBe(true);
    expect(latest.state.notice).toBe("no-workspace");
    expect(mocks.cliUpdate).not.toHaveBeenCalled();
    expect(cliVersionEntry("qoder").updating).toBe(false);
    // The plan stays so the user can retry after opening a project.
    expect(latest.state.plan?.terminalCommand).toBe(line);
  });
});
