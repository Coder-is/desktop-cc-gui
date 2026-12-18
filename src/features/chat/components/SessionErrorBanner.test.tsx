import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CliVersionStatus } from "@/lib/ipc";

// Version store stand-in: the test sets what the probe "knows".
let entries = new Map<string, { status: CliVersionStatus | null; checkedAt: number | null; loading: boolean }>();
const refreshCliVersion = vi.fn(async (_engine: string) => {});
vi.mock("@/features/settings/useCliVersionStatus", () => ({
  useCliVersionStatuses: () => entries,
  refreshCliVersion: (engine: string) => refreshCliVersion(engine),
}));
const requestCliLifecycle = vi.fn();
vi.mock("@/features/settings/CliLifecycleDialogHost", () => ({
  requestCliLifecycle: (engine: string) => requestCliLifecycle(engine),
}));
const setModel = vi.fn(async () => {});
const setEffort = vi.fn(async (_engine: string, _effort: string) => {});
const resendLastUser = vi.fn(async () => {});
// The session the banner belongs to ("k1"), as the store holds it.
let bySession: Record<string, { activeModel?: string | null }> = {};
vi.mock("../store", () => ({
  useChatStore: (select: (s: unknown) => unknown) =>
    select({ setModel, setEffort, resendLastUser, bySession }),
}));
// Desktop: the banner may offer to install / update the CLI.
vi.mock("@/lib/transport", () => ({ isWeb: false }));

import i18n from "@/lib/i18n";
import { SessionErrorBanner } from "./SessionErrorBanner";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CODEX_ERROR = "The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account.";
const MODELS = ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra"];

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

let container: HTMLDivElement;
let root: Root;
const onDismiss = vi.fn();

function setStatus(s: CliVersionStatus | null, loading = false) {
  entries = new Map([["codex", { status: s, checkedAt: Date.now(), loading }]]);
}

async function render(message: string, engine = "codex") {
  await act(async () => {
    root.render(
      <SessionErrorBanner engine={engine} sessionKey="k1" message={message} modelIds={MODELS} onDismiss={onDismiss} />,
    );
  });
}

const button = (label: string) =>
  [...container.querySelectorAll("button")].find((b) => b.textContent === label);

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  entries = new Map();
  refreshCliVersion.mockClear();
  requestCliLifecycle.mockClear();
  setModel.mockClear();
  setEffort.mockClear();
  bySession = {};
  resendLastUser.mockClear();
  onDismiss.mockClear();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("SessionErrorBanner", () => {
  it("explains a model at capacity and offers another model of the engine", async () => {
    // What OpenAI sent through ccpl for gpt-6.3-astra on 12-15 (about half the
    // requests for an hour); switching accounts does not help.
    const capacity = "Selected model is at capacity. Please try a different model.";
    bySession = { k1: { activeModel: "gpt-6.3-astra" } };
    await render(capacity);
    expect(container.textContent).toContain(i18n.t("chat.modelAtCapacity", { model: "gpt-6.3-astra" }));
    // Not a CLI version problem: no probe, no update button.
    expect(refreshCliVersion).not.toHaveBeenCalled();
    expect(button(i18n.t("chat.cliErrorUpdate", { engine: "Codex CLI" }))).toBeUndefined();
    // The CLI's own words stay one click away.
    expect(container.querySelector("pre")).toBeNull();
    await act(async () => button(i18n.t("chat.cliErrorDetails"))!.click());
    expect(container.querySelector("pre")?.textContent).toBe(capacity);
    await act(async () => button(i18n.t("chat.cliErrorSwitchModel", { model: "gpt-6.2-sol" }))!.click());
    expect(setModel).toHaveBeenCalledWith("codex", "gpt-6.2-sol");
    expect(onDismiss).toHaveBeenCalled();
  });

  it("without a known model, explains the capacity error and offers no switch", async () => {
    await render("upstream error: MODEL_CAPACITY_EXHAUSTED (code 503)", "agy");
    expect(container.textContent).toContain(i18n.t("chat.modelAtCapacityGeneric"));
    expect(container.textContent).not.toContain(i18n.t("chat.cliErrorSwitchModel", { model: "gpt-6.3-astra" }));
  });

  it("offers the model's top reasoning level when agy refuses the chosen one", async () => {
    // The exact line agy 1.5.30 prints (measured): a model newer than the
    // send path's table can still land here.
    const refusal =
      'invalid model selection (--model "gemini-4-carbon" --effort "max"): gemini-4-carbon has no "max" effort (available: low, medium, high)';
    await render(refusal, "agy");
    expect(container.textContent).toContain(
      i18n.t("chat.agyEffortUnavailable", { model: "gemini-4-carbon", effort: "max", available: "low / medium / high" }),
    );
    expect(refreshCliVersion).not.toHaveBeenCalled();
    await act(async () => button(i18n.t("chat.agyEffortSwitch", { effort: "high" }))!.click());
    expect(setEffort).toHaveBeenCalledWith("agy", "high");
    expect(onDismiss).toHaveBeenCalled();
  });

  it("explains an Antigravity 帮我批准 run that fell back from Auto mode", async () => {
    const notice = "warning: --mode auto is not available for this account; continuing in the default mode.";
    await render(notice, "agy");
    const text = container.textContent ?? "";
    expect(text).toContain(i18n.t("chat.agyAutoModeUnavailable"));
    // The CLI's own words stay available.
    expect(text).toContain(notice);
    // Not a Codex/version problem: no version probe, no update button.
    expect(refreshCliVersion).not.toHaveBeenCalled();
    // The same line from another engine is shown as-is.
    await render(notice, "codex");
    expect(container.textContent).not.toContain(i18n.t("chat.agyAutoModeUnavailable"));
  });

  it("explains a Codex sandbox setup that never finished, with the run's words one click away", async () => {
    // How codex_app.rs ends the run (SANDBOX_SETUP_STALLED + the app-server's stderr).
    const stalled =
      "Codex Windows sandbox setup did not finish within 20 minutes: Codex is still giving its sandbox write access to every file under D:\\work (workspace-write; [windows] sandbox in ~/.codex/config.toml). No command can run until it finishes.";
    await render(stalled);
    expect(container.textContent).toContain(i18n.t("chat.codexSandboxSetupStalled"));
    // Not a CLI version problem: no probe, no update button.
    expect(refreshCliVersion).not.toHaveBeenCalled();
    expect(button(i18n.t("chat.cliErrorUpdate", { engine: "Codex CLI" }))).toBeUndefined();
    expect(container.querySelector("pre")).toBeNull();
    await act(async () => button(i18n.t("chat.cliErrorDetails"))!.click());
    expect(container.querySelector("pre")?.textContent).toBe(stalled);
  });

  it("restates an outdated-Codex rejection with the update as the way out", async () => {
    setStatus(status());
    await render(CODEX_ERROR);
    expect(container.textContent).toContain(
      i18n.t("chat.cliErrorNeedsUpdate", { engine: "Codex CLI", model: "gpt-6.3-astra", local: "0.171.0", latest: "0.177.4" }),
    );
    // The raw text stays out of the way until asked for.
    expect(container.querySelector("pre")).toBeNull();
    await act(async () => button(i18n.t("chat.cliErrorUpdate", { engine: "Codex CLI" }))!.click());
    expect(requestCliLifecycle).toHaveBeenCalledWith("codex");
    await act(async () => button(i18n.t("chat.cliErrorDetails"))!.click());
    expect(container.querySelector("pre")?.textContent).toBe(CODEX_ERROR);
  });

  it("switching to another model sets it and closes the banner", async () => {
    setStatus(status());
    await render(CODEX_ERROR);
    await act(async () => button(i18n.t("chat.cliErrorSwitchModel", { model: "gpt-6.2-sol" }))!.click());
    expect(setModel).toHaveBeenCalledWith("codex", "gpt-6.2-sol");
    expect(onDismiss).toHaveBeenCalled();
  });

  it("says it is the account when the newest Codex still refuses", async () => {
    setStatus(status({ localVersion: "codex-cli 0.177.4", updateAvailable: false }));
    await render(CODEX_ERROR);
    expect(container.textContent).toContain(
      i18n.t("chat.cliErrorNotInPlan", { engine: "Codex CLI", model: "gpt-6.3-astra", local: "0.177.4" }),
    );
    expect(button(i18n.t("chat.cliErrorUpdate", { engine: "Codex CLI" }))).toBeUndefined();
  });

  it("checks the version once when it does not know it", async () => {
    await render(CODEX_ERROR);
    expect(refreshCliVersion).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain(
      i18n.t("chat.cliErrorUnknownVersion", { engine: "Codex CLI", model: "gpt-6.3-astra" }),
    );
  });

  it("after the CLI is updated, offers to resend the message", async () => {
    setStatus(status());
    await render(CODEX_ERROR);
    setStatus(status({ localVersion: "codex-cli 0.177.4", updateAvailable: false }));
    await render(CODEX_ERROR);
    expect(container.textContent).toContain(
      i18n.t("chat.cliErrorUpdated", { engine: "Codex CLI", version: "0.177.4" }),
    );
    await act(async () => button(i18n.t("chat.cliErrorResend"))!.click());
    expect(onDismiss).toHaveBeenCalled();
    expect(resendLastUser).toHaveBeenCalledWith("k1");
  });

  it("other errors keep the plain banner", async () => {
    setStatus(status());
    await render("stream disconnected before completion");
    expect(container.textContent).toContain("stream disconnected before completion");
    expect(button(i18n.t("chat.cliErrorDetails"))).toBeUndefined();
    expect(refreshCliVersion).not.toHaveBeenCalled();
  });
});
