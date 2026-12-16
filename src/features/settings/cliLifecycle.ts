import { useMemo, useSyncExternalStore } from "react";
import type { CliVersionStatus, EngineInfo } from "@/lib/ipc";
import type { EngineId } from "./providers";
import {
  CLI_VERSION_RECHECK_MS,
  cliVersionEntry,
  refreshCliVersion,
  useCliVersionStatuses,
} from "./useCliVersionStatus";

/**
 * Install / update prompts for the CLIs the app can install or update with one
 * click: which engines need one, whether it still deserves a red dot, and the
 * once-per-session version check after startup.
 *
 * Nothing here downloads anything by itself: a prompt starts the one-click
 * install / update only when the user clicks it (CliLifecycleDialogHost). The
 * startup check reads versions only (one `<bin> --version` plus a registry
 * request per installed engine, results cached for
 * {@link CLI_VERSION_RECHECK_MS}).
 */

/** Engines with a one-click install / update channel — mirrors the backend's
 *  `cli_lifecycle::update_kind`: the app's own download (Claude Code, Codex,
 *  Grok, Antigravity, Qoder, CodeBuddy), the official installer (MiniMax, and
 *  Claude Code / Codex installs made with it) or npm (the rest). */
export const CLI_LIFECYCLE_ENGINES: readonly EngineId[] = [
  "claude",
  "codex",
  "kimi",
  "pi",
  "omp",
  "dsh",
  "opencode",
  "grok",
  "agy",
  "qoder",
  "qoder-cn",
  "minimax",
  "codebuddy",
];

/** Missing installs worth prompting for: the two CLIs nearly everyone starts
 *  with. Other engines that are not installed stay out of the picker, as
 *  before — prompting for every CLI the app knows would be noise. */
export const INSTALL_PROMPT_ENGINES: readonly EngineId[] = ["claude", "codex"];

export interface CliLifecycleState {
  kind: "install" | "update";
  /** Target version of an update; null for an install. */
  version: string | null;
  /** Show the red dot: not dismissed for this install / this version. */
  attention: boolean;
  /** The install / update is running right now. */
  running: boolean;
}

// ---- dismissals ("以后再说" / 「这个版本先不提醒」) ------------------------

const DISMISS_KEY = "ccgui.cliLifecycleDismissed.v1";
/** Dismissal value for an install prompt; an update stores its version. */
const DISMISSED_INSTALL = "install";
const ONBOARDING_KEY = "__onboarding__";

function readDismissed(): Record<string, string> {
  try {
    const raw = globalThis.localStorage?.getItem(DISMISS_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== "object") return {};
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
  } catch {
    return {};
  }
}

let dismissed: Readonly<Record<string, string>> = readDismissed();
const listeners = new Set<() => void>();

function setDismissed(next: Record<string, string>) {
  dismissed = next;
  try {
    globalThis.localStorage?.setItem(DISMISS_KEY, JSON.stringify(next));
  } catch {
    // Storage unavailable: the dismissal lasts for this session only.
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function useDismissed(): Readonly<Record<string, string>> {
  return useSyncExternalStore(subscribe, () => dismissed);
}

/** Stop the red dot for this prompt: an install until the user installs, an
 *  update until a newer version than this one is published. */
export function dismissCliLifecycle(engine: string, state: CliLifecycleState) {
  const value = state.kind === "install" ? DISMISSED_INSTALL : state.version;
  if (!value || dismissed[engine] === value) return;
  setDismissed({ ...dismissed, [engine]: value });
}

/** 「以后再说」 on the first-run banner: hide the banner and the install red
 *  dots of these engines. The picker rows keep their 安装 button. */
export function dismissCliOnboarding(engines: readonly string[]) {
  const next: Record<string, string> = { ...dismissed, [ONBOARDING_KEY]: "1" };
  for (const engine of engines) next[engine] = DISMISSED_INSTALL;
  setDismissed(next);
}

export function useCliOnboardingDismissed(): boolean {
  return useDismissed()[ONBOARDING_KEY] === "1";
}

// ---- states --------------------------------------------------------------

/**
 * Per engine, the install / update prompt it needs (engines needing none are
 * absent). Installs come from the engine list (`available` is re-detected on
 * every CLI config change, so an install made outside the app clears it);
 * updates from the version store, so they wait for a probe.
 */
export function cliLifecycleStates(
  engines: readonly EngineInfo[],
  statuses: ReadonlyMap<string, { status: CliVersionStatus | null; updating?: boolean }>,
  dismissedMap: Readonly<Record<string, string>>,
): Record<string, CliLifecycleState> {
  const out: Record<string, CliLifecycleState> = {};
  for (const engine of engines) {
    if (!engine.enabled) continue;
    if (!(CLI_LIFECYCLE_ENGINES as readonly string[]).includes(engine.id)) continue;
    const running = statuses.get(engine.id)?.updating === true;
    if (!engine.available) {
      if ((INSTALL_PROMPT_ENGINES as readonly string[]).includes(engine.id)) {
        out[engine.id] = {
          kind: "install",
          version: null,
          attention: dismissedMap[engine.id] !== DISMISSED_INSTALL,
          running,
        };
      }
      continue;
    }
    const status = statuses.get(engine.id)?.status;
    if (
      status &&
      status.installed &&
      status.updateAvailable &&
      status.updateKind !== null &&
      status.latestVersion
    ) {
      out[engine.id] = {
        kind: "update",
        version: status.latestVersion,
        attention: dismissedMap[engine.id] !== status.latestVersion,
        running,
      };
    }
  }
  return out;
}

/** Live {@link cliLifecycleStates} for these engines. */
export function useCliLifecycle(engines: readonly EngineInfo[]): Record<string, CliLifecycleState> {
  const statuses = useCliVersionStatuses();
  const dismissedMap = useDismissed();
  return useMemo(
    () => cliLifecycleStates(engines, statuses, dismissedMap),
    [engines, statuses, dismissedMap],
  );
}

/** Engines whose prompt still deserves a red dot, in engine-list order. */
export function attentionEngines(
  engines: readonly EngineInfo[],
  states: Record<string, CliLifecycleState>,
): string[] {
  return engines.filter((engine) => states[engine.id]?.attention).map((engine) => engine.id);
}

// ---- after-startup version check ----------------------------------------

/** Installed lifecycle engines whose stored status is missing or older than
 *  {@link CLI_VERSION_RECHECK_MS}. Not-installed engines need no probe: their
 *  install prompt comes from the engine list. */
export function startupCheckTargets(engines: readonly EngineInfo[], now: number): EngineId[] {
  return engines
    .filter(
      (engine) =>
        engine.enabled &&
        engine.available &&
        (CLI_LIFECYCLE_ENGINES as readonly string[]).includes(engine.id),
    )
    .filter((engine) => {
      const checkedAt = cliVersionEntry(engine.id).checkedAt;
      return checkedAt === null || now - checkedAt > CLI_VERSION_RECHECK_MS;
    })
    .map((engine) => engine.id as EngineId);
}

let startupChecked = false;

/** Once per session: probe the stale engines one after another (sequential,
 *  so startup never spawns a burst of processes). */
export async function checkCliVersionsAfterStartup(engines: readonly EngineInfo[]): Promise<void> {
  if (startupChecked) return;
  startupChecked = true;
  for (const engine of startupCheckTargets(engines, Date.now())) {
    await refreshCliVersion(engine);
  }
}

/** Test hook: forget dismissals and the once-per-session flag. */
export function resetCliLifecycleForTests() {
  startupChecked = false;
  try {
    globalThis.localStorage?.removeItem(DISMISS_KEY);
  } catch {
    // ignore
  }
  dismissed = {};
  for (const listener of listeners) listener();
}
