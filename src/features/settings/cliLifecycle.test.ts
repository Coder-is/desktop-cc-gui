import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CliVersionStatus, EngineInfo } from "@/lib/ipc";

const cliVersionStatus = vi.fn();
vi.mock("@/lib/ipc", () => ({
  ipc: { cliVersionStatus: (engine: string) => cliVersionStatus(engine) },
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import {
  attentionEngines,
  checkCliVersionsAfterStartup,
  cliLifecycleStates,
  dismissCliLifecycle,
  dismissCliOnboarding,
  resetCliLifecycleForTests,
  startupCheckTargets,
} from "./cliLifecycle";
import {
  CLI_VERSION_RECHECK_MS,
  cliVersionEntry,
  refreshCliVersion,
  resetCliVersionStoreForTests,
} from "./useCliVersionStatus";

function engine(id: string, over: Partial<EngineInfo> = {}): EngineInfo {
  return { id, enabled: true, available: true, supportsImages: false, permissions: [], ...over } as EngineInfo;
}

function status(over: Partial<CliVersionStatus> = {}): CliVersionStatus {
  return {
    engine: "codex",
    installed: true,
    localVersion: "codex-cli 0.171.0",
    latestVersion: "0.177.4",
    updateAvailable: true,
    updateKind: "npm",
    ...over,
  };
}

const statuses = (entries: Record<string, CliVersionStatus>) =>
  new Map(Object.entries(entries).map(([id, s]) => [id, { status: s }]));

beforeEach(() => {
  resetCliLifecycleForTests();
  resetCliVersionStoreForTests();
  cliVersionStatus.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("cliLifecycleStates", () => {
  it("prompts to install only Claude Code and Codex when they are missing", () => {
    const states = cliLifecycleStates(
      [engine("claude", { available: false }), engine("codex", { available: false }), engine("kimi", { available: false })],
      new Map(),
      {},
    );
    expect(states).toEqual({
      claude: { kind: "install", version: null, attention: true, running: false },
      codex: { kind: "install", version: null, attention: true, running: false },
    });
  });

  it("offers an update once the probe says a newer version is out", () => {
    const states = cliLifecycleStates([engine("codex"), engine("kimi")], statuses({ codex: status() }), {});
    expect(states).toEqual({
      codex: { kind: "update", version: "0.177.4", attention: true, running: false },
    });
  });

  it("marks an install that is running, from whichever entry point started it", () => {
    const states = cliLifecycleStates(
      [engine("claude", { available: false })],
      new Map([["claude", { status: null, updating: true }]]),
      {},
    );
    expect(states.claude).toEqual({ kind: "install", version: null, attention: true, running: true });
  });

  it("knows every CLI the app can download or install", () => {
    for (const id of ["grok", "agy", "qoder", "qoder-cn", "minimax", "codebuddy"]) {
      const states = cliLifecycleStates(
        [engine(id)],
        statuses({ [id]: status({ engine: id, updateKind: "download" }) }),
        {},
      );
      expect(states[id]?.kind).toBe("update");
    }
  });

  it("stays quiet for disabled engines, engines without a channel and up-to-date ones", () => {
    const states = cliLifecycleStates(
      [engine("claude", { enabled: false, available: false }), engine("grok", { available: false }), engine("codex")],
      statuses({ codex: status({ updateAvailable: false, latestVersion: "0.171.0" }) }),
      {},
    );
    expect(states).toEqual({});
  });

  it("drops the red dot for a dismissed version and brings it back for a newer one", () => {
    const engines = [engine("codex")];
    const dismissed = { codex: "0.177.4" };
    expect(cliLifecycleStates(engines, statuses({ codex: status() }), dismissed).codex?.attention).toBe(false);
    expect(
      cliLifecycleStates(engines, statuses({ codex: status({ latestVersion: "0.178.0" }) }), dismissed).codex?.attention,
    ).toBe(true);
  });

  it("dismissals persist and only the red dot goes, never the prompt itself", () => {
    const engines = [engine("claude", { available: false }), engine("codex")];
    const map = statuses({ codex: status() });
    dismissCliLifecycle("codex", { kind: "update", version: "0.177.4", attention: true, running: false });
    dismissCliOnboarding(["claude"]);
    const stored = JSON.parse(localStorage.getItem("ccgui.cliLifecycleDismissed.v1") ?? "{}");
    expect(stored).toEqual({ codex: "0.177.4", claude: "install", __onboarding__: "1" });
    const states = cliLifecycleStates(engines, map, stored);
    expect(states.claude).toEqual({ kind: "install", version: null, attention: false, running: false });
    expect(states.codex).toEqual({ kind: "update", version: "0.177.4", attention: false, running: false });
    expect(attentionEngines(engines, states)).toEqual([]);
  });
});

describe("after-startup version check", () => {
  it("probes installed lifecycle engines without a fresh status, one after another", async () => {
    let inflight = 0;
    let maxInflight = 0;
    cliVersionStatus.mockImplementation(async (id: string) => {
      inflight += 1;
      maxInflight = Math.max(maxInflight, inflight);
      await Promise.resolve();
      inflight -= 1;
      return status({ engine: id });
    });
    const engines = [
      engine("claude"),
      engine("codex"),
      engine("kimi", { available: false }),
      engine("omp", { enabled: false }),
      engine("grok"),
      // An engine without a one-click channel is never probed here.
      engine("future-cli"),
    ];
    await checkCliVersionsAfterStartup(engines);
    expect(cliVersionStatus.mock.calls.map((call) => call[0])).toEqual(["claude", "codex", "grok"]);
    expect(maxInflight).toBe(1);
    // Once per session.
    await checkCliVersionsAfterStartup(engines);
    expect(cliVersionStatus).toHaveBeenCalledTimes(3);
  });

  it("keeps a probed status for hours and re-checks it after that", async () => {
    cliVersionStatus.mockResolvedValue(status());
    await refreshCliVersion("codex");
    const checkedAt = cliVersionEntry("codex").checkedAt!;
    const stored = JSON.parse(localStorage.getItem("ccgui.cliVersionStatus.v1") ?? "{}");
    expect(stored.codex.status.latestVersion).toBe("0.177.4");
    expect(startupCheckTargets([engine("codex")], checkedAt + 60_000)).toEqual([]);
    expect(startupCheckTargets([engine("codex")], checkedAt + CLI_VERSION_RECHECK_MS + 1)).toEqual(["codex"]);
  });
});
