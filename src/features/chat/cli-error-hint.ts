import type { CliVersionStatus } from "@/lib/ipc";
import { EFFORT_LEVELS, type EffortLevel } from "@/components/application/ai-chat/effort-levels";

/**
 * Turns a CLI error the user cannot act on into one they can. The case this
 * exists for: Codex with a ChatGPT login rejects a model its CLI version is
 * too old to use with the same sentence a plan without that model gets —
 * Codex CLI 0.171.0 asking for gpt-6.3-astra answers
 *   "The 'gpt-6.3-astra' model is not supported when using Codex with a
 *    ChatGPT account."
 * while 0.177 lists the model. The local / latest CLI version tells the two
 * apart: behind → update the CLI; already newest → the account cannot use it.
 */
const CODEX_MODEL_UNSUPPORTED =
  /The\s+['"`‘’“”]?([^'"`‘’“”\s]+)['"`‘’“”]?\s+model is not supported when using Codex with a ChatGPT account/i;

export type CliErrorHint =
  /** The CLI is behind the newest release: updating it is the fix to try. */
  | { kind: "needs-update"; engine: string; model: string; localVersion: string; latestVersion: string }
  /** The CLI is already the newest: the account / plan cannot use the model. */
  | { kind: "not-in-plan"; engine: string; model: string; localVersion: string }
  /** Versions unknown (not checked yet, or the check failed). */
  | { kind: "unknown-version"; engine: string; model: string };

/** "codex-cli 0.171.0" → "0.171.0" (a CLI's `--version` line, or a bare
 *  registry version); null when there is no version in it. */
export function versionNumber(text: string | null | undefined): string | null {
  const match = /\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?/.exec(text ?? "");
  return match ? match[0] : null;
}

export function classifyCliError(
  engine: string,
  message: string,
  status: CliVersionStatus | null,
): CliErrorHint | null {
  if (engine !== "codex") return null;
  const match = CODEX_MODEL_UNSUPPORTED.exec(message);
  if (!match) return null;
  const model = match[1];
  const localVersion = versionNumber(status?.localVersion);
  const latestVersion = versionNumber(status?.latestVersion);
  if (status?.installed && localVersion && latestVersion) {
    return status.updateAvailable
      ? { kind: "needs-update", engine, model, localVersion, latestVersion }
      : { kind: "not-in-plan", engine, model, localVersion };
  }
  return { kind: "unknown-version", engine, model };
}

/** A model to offer instead of the failing one: the first listed other model. */
export function fallbackModel(modelIds: readonly string[], failing: string): string | null {
  return modelIds.find((id) => id && id !== failing) ?? null;
}

/**
 * The provider has no capacity for the model right now. OpenAI (Codex) says
 * "Selected model is at capacity. Please try a different model." — on 12-15,
 * the day gpt-6.3-astra launched, about half of one user's requests through
 * ccpl got it for an hour, and switching accounts does not help (capacity is
 * per model on OpenAI's side). Antigravity reports MODEL_CAPACITY_EXHAUSTED.
 * Nothing in the user's setup causes it: another model, or the same one
 * later, is the way out.
 */
const MODEL_AT_CAPACITY =
  /selected model is at capacity|model[_ ]?(?:is[_ ]?)?at[_ ]?capacity|model[_ ]?capacity[_ ]?exhausted/i;

export function isModelAtCapacity(message: string): boolean {
  return MODEL_AT_CAPACITY.test(message);
}

/**
 * Antigravity (agy) ran 帮我批准 as `--mode auto`, but Google does not offer
 * Auto to the signed-in account — measured on a Gemini API key channel such as
 * ccpl: "warning: --mode auto is not available for this account; continuing in
 * the default mode." The run went on as 自动 (accept-edits), so commands were
 * denied instead of reviewed. Not an error: the banner says what happened and
 * what to pick instead.
 */
const AGY_AUTO_MODE_UNAVAILABLE = /--mode auto is not available/i;

export function isAgyAutoModeUnavailable(engine: string, message: string): boolean {
  return engine === "agy" && AGY_AUTO_MODE_UNAVAILABLE.test(message);
}

/**
 * Codex's Windows sandbox never finished setting up this workspace
 * (codex_app.rs `SANDBOX_SETUP_STALLED`). Under the unelevated sandbox, the
 * first command of a workspace-write run gives the sandbox write access to
 * every file below the workspace — minutes on a large folder — and no command
 * runs until that is done. Which way out (a smaller folder, 全部跳过, another
 * sandbox in Codex's own config) is the user's call.
 */
const CODEX_SANDBOX_SETUP_STALLED = /Codex Windows sandbox setup did not finish/;

export function isCodexSandboxSetupStalled(engine: string, message: string): boolean {
  return engine === "codex" && CODEX_SANDBOX_SETUP_STALLED.test(message);
}

/**
 * agy refused a reasoning level the chosen model does not have:
 *   invalid model selection (--model "gemini-4-carbon" --effort "max"):
 *   gemini-4-carbon has no "max" effort (available: low, medium, high)
 * The send path translates the slider's level for every model agy 1.5.30
 * lists (agy.rs `MODEL_EFFORTS`), so this is a model newer than that table.
 * `available` keeps the app's levels only, lowest first.
 */
const AGY_EFFORT_UNAVAILABLE =
  /(\S+) has no ["'“”]?([\w-]+)["'“”]? effort \(available: ([^)]+)\)/i;

export interface AgyEffortHint {
  model: string;
  effort: string;
  available: EffortLevel[];
}

export function agyEffortUnavailable(engine: string, message: string): AgyEffortHint | null {
  if (engine !== "agy") return null;
  const match = AGY_EFFORT_UNAVAILABLE.exec(message);
  if (!match) return null;
  const listed = match[3].split(",").map((level) => level.trim().toLowerCase());
  const available = EFFORT_LEVELS.filter((level) => listed.includes(level));
  if (available.length === 0) return null;
  return { model: match[1], effort: match[2], available };
}
