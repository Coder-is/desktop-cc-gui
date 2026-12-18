import { describe, expect, it } from "vitest";
import type { CliVersionStatus } from "@/lib/ipc";
import {
  classifyCliError,
  fallbackModel,
  isCodexSandboxSetupStalled,
  versionNumber,
} from "./cli-error-hint";

// The exact text Codex CLI 0.171.0 printed for gpt-6.3-astra with a ChatGPT
// login (12-14) — the newer CLI lists the model.
const CODEX_ERROR = "The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account.";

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

describe("classifyCliError", () => {
  it("an outdated Codex means: update it", () => {
    expect(classifyCliError("codex", CODEX_ERROR, status())).toEqual({
      kind: "needs-update",
      engine: "codex",
      model: "gpt-6.3-astra",
      localVersion: "0.171.0",
      latestVersion: "0.177.4",
    });
  });

  it("the newest Codex still refusing means the plan cannot use the model", () => {
    expect(
      classifyCliError("codex", CODEX_ERROR, status({ localVersion: "codex-cli 0.177.4", updateAvailable: false })),
    ).toEqual({ kind: "not-in-plan", engine: "codex", model: "gpt-6.3-astra", localVersion: "0.177.4" });
  });

  it("without known versions it does not guess", () => {
    expect(classifyCliError("codex", CODEX_ERROR, null)).toEqual({
      kind: "unknown-version",
      engine: "codex",
      model: "gpt-6.3-astra",
    });
    expect(classifyCliError("codex", CODEX_ERROR, status({ latestVersion: null }))?.kind).toBe("unknown-version");
  });

  it("finds the sentence inside wrapped errors, with other quote styles", () => {
    const wrapped = `{"detail":"The \`gpt-6.3-astra\` model is not supported when using Codex with a ChatGPT account."}`;
    expect(classifyCliError("codex", wrapped, status())?.kind).toBe("needs-update");
  });

  it("leaves other engines and other errors alone", () => {
    expect(classifyCliError("claude", CODEX_ERROR, status())).toBeNull();
    expect(classifyCliError("codex", "stream disconnected before completion", status())).toBeNull();
  });
});

describe("helpers", () => {
  it("reads the version out of a --version line", () => {
    expect(versionNumber("codex-cli 0.171.0")).toBe("0.171.0");
    expect(versionNumber("2.1.346 (Claude Code)")).toBe("2.1.346");
    expect(versionNumber("0.175.0-win32-x64")).toBe("0.175.0-win32-x64");
    expect(versionNumber("no version")).toBeNull();
    expect(versionNumber(null)).toBeNull();
  });

  it("suggests the first other model", () => {
    expect(fallbackModel(["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra"], "gpt-6.3-astra")).toBe("gpt-6.2-sol");
    expect(fallbackModel(["gpt-6.3-astra"], "gpt-6.3-astra")).toBeNull();
  });

  it("recognizes a Codex sandbox setup that never finished, with stderr appended", () => {
    // codex_app.rs SANDBOX_SETUP_STALLED, as the driver ends the run with it.
    const stalled =
      "Codex Windows sandbox setup did not finish within 20 minutes: Codex is still giving its sandbox write access to every file under D:\\work (workspace-write; [windows] sandbox in ~/.codex/config.toml). No command can run until it finishes.\nstderr line";
    expect(isCodexSandboxSetupStalled("codex", stalled)).toBe(true);
    expect(isCodexSandboxSetupStalled("claude", stalled)).toBe(false);
    expect(isCodexSandboxSetupStalled("codex", CODEX_ERROR)).toBe(false);
  });
});
