import type { CliVersionStatus } from "@/lib/ipc";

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
