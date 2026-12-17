import { useSyncExternalStore } from "react";
import { ipc, type CliInstallReport, type CliVersionStatus } from "@/lib/ipc";
import { errorText } from "@/lib/errors";
import { ENGINE_IDS, type EngineId } from "./providers";
import { requestCliLifecycle } from "./CliLifecycleDialogHost";
import {
  cliVersionEntry,
  setCliVersionStatus,
  subscribeCliVersions,
} from "./useCliVersionStatus";

/**
 * State behind 设置 → CLI 管理 → 全部 CLI: every copy of every CLI
 * (`cli_installations`) and the 全部升级 run.
 *
 * Probes run only when the page opens (a check from the last
 * {@link OVERVIEW_REUSE_MS} is reused) and on 检查更新 — never at startup, on
 * focus or on a timer. A check asks for {@link CHECK_CONCURRENCY} engines at
 * a time; the backend bounds the `--version` runs themselves. Each report
 * carries the header's version status too, which goes into the shared
 * version store so the CLI pages, red dots and banners agree with the page.
 *
 * 全部升级 runs the engines one after another through the same one-click
 * flow as every other entry point (requestCliLifecycle → the app-root host),
 * so each row's button shows its own progress; a failed or skipped engine
 * never stops the rest, and the outcome of each is kept for the summary.
 */

/** Engines asked about at once during a check. */
const CHECK_CONCURRENCY = 4;
/** Reopening the page within this window shows the last check. */
export const OVERVIEW_REUSE_MS = 3 * 60 * 1000;
/** A started run claims its engine within a render or two; past this the
 *  request never turned into a run. */
const RUN_START_TIMEOUT_MS = 10_000;

export interface OverviewEntry {
  report: CliInstallReport | null;
  /** When `report` landed (ms since epoch). */
  checkedAt: number | null;
  /** A probe of this engine is in flight (the last report stays shown). */
  loading: boolean;
  error: string | null;
}

/** "skipped": the run never started (that CLI's install window was still up,
 *  or a run of it was already going). "stale": the run finished without an
 *  error but the CLI in use still reports the old version (the update landed
 *  in another copy). */
export type UpgradeOutcome = "ok" | "failed" | "skipped" | "stale";

export interface UpgradeBatch {
  engines: EngineId[];
  /** The engine running now; null before the first and after the last. */
  current: EngineId | null;
  results: Partial<Record<EngineId, UpgradeOutcome>>;
  done: boolean;
}

export interface CliOverviewState {
  entries: Readonly<Partial<Record<EngineId, OverviewEntry>>>;
  /** A full check (every engine) is running. */
  checking: boolean;
  /** When the last full check finished (ms since epoch). */
  checkedAt: number | null;
  batch: UpgradeBatch | null;
}

const EMPTY_ENTRY: OverviewEntry = { report: null, checkedAt: null, loading: false, error: null };
const INITIAL: CliOverviewState = { entries: {}, checking: false, checkedAt: null, batch: null };

let state: CliOverviewState = INITIAL;
const listeners = new Set<() => void>();

function setState(partial: Partial<CliOverviewState>) {
  state = { ...state, ...partial };
  for (const listener of listeners) listener();
}

function patchEntry(engine: EngineId, partial: Partial<OverviewEntry>) {
  const previous = state.entries[engine] ?? EMPTY_ENTRY;
  setState({ entries: { ...state.entries, [engine]: { ...previous, ...partial } } });
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useCliOverview(): CliOverviewState {
  return useSyncExternalStore(subscribe, () => state);
}

/** The current state outside React. */
export function cliOverviewState(): CliOverviewState {
  return state;
}

// ---- checks ---------------------------------------------------------------

const engineChecks = new Map<string, Promise<void>>();

/** Probe every copy of one CLI (shares a probe already in flight). */
export function checkCliInstallations(engine: EngineId): Promise<void> {
  const running = engineChecks.get(engine);
  if (running) return running;
  patchEntry(engine, { loading: true });
  const task = (async () => {
    try {
      const report = await ipc.cliInstallations(engine);
      // A copy in use that was not run (a PowerShell script) says nothing
      // about its version: keep the header's own probe result.
      const active = report.installs.find((install) => install.active);
      if (!active || active.runnable !== null) setCliVersionStatus(engine, report.status);
      patchEntry(engine, { report, loading: false, error: null, checkedAt: Date.now() });
    } catch (e) {
      patchEntry(engine, { loading: false, error: errorText(e) });
    }
  })().finally(() => {
    engineChecks.delete(engine);
  });
  engineChecks.set(engine, task);
  return task;
}

let fullCheck: Promise<void> | null = null;

/** Check these engines, {@link CHECK_CONCURRENCY} at a time. */
function checkPool(engines: readonly EngineId[]): Promise<void> {
  const queue = [...engines];
  const worker = async () => {
    for (let engine = queue.shift(); engine; engine = queue.shift()) {
      await checkCliInstallations(engine);
    }
  };
  return Promise.all(
    Array.from({ length: Math.min(CHECK_CONCURRENCY, queue.length) }, worker),
  ).then(() => undefined);
}

/** Probe every engine, {@link CHECK_CONCURRENCY} at a time. Opening the page
 *  reuses a check younger than {@link OVERVIEW_REUSE_MS} — except for CLIs
 *  probed elsewhere since (their CLI page refreshed, an install / update
 *  ran): those are checked again. 检查更新 forces a full check. */
export function checkAllClis(
  engines: readonly EngineId[],
  options: { force?: boolean } = {},
): Promise<void> {
  if (fullCheck) return fullCheck;
  if (
    !options.force &&
    state.checkedAt !== null &&
    Date.now() - state.checkedAt < OVERVIEW_REUSE_MS
  ) {
    return checkPool(
      engines.filter((engine) => {
        const probedAt = cliVersionEntry(engine).checkedAt;
        const reportedAt = state.entries[engine]?.checkedAt ?? null;
        return reportedAt === null || (probedAt !== null && probedAt > reportedAt);
      }),
    );
  }
  setState({ checking: true });
  fullCheck = checkPool(engines)
    .then(() => setState({ checking: false, checkedAt: Date.now() }))
    .finally(() => {
      fullCheck = null;
    });
  return fullCheck;
}

/** While the page is open: re-check a CLI whenever an install / update of it
 *  ends (from this page or any other entry point) — a first install adds a
 *  copy, an update may land beside the old one. Returns the unsubscribe. */
export function watchOverviewRuns(): () => void {
  const running = new Set<string>(ENGINE_IDS.filter((engine) => cliVersionEntry(engine).updating));
  return subscribeCliVersions(() => {
    for (const engine of ENGINE_IDS) {
      if (cliVersionEntry(engine).updating) running.add(engine);
      else if (running.delete(engine)) void checkCliInstallations(engine);
    }
  });
}

// ---- 全部升级 --------------------------------------------------------------

/** What 全部升级 needs from the one-click flow (injected by tests). */
export interface UpgradeDeps {
  /** Start the run; false when the request was not taken. */
  start: (engine: EngineId) => boolean;
  entry: (engine: EngineId) => {
    updating: boolean;
    error: string | null;
    status: CliVersionStatus | null;
    checkedAt: number | null;
    inflight: Promise<void> | null;
  };
  subscribe: (listener: () => void) => () => void;
  startTimeoutMs: number;
}

const DEFAULT_DEPS: UpgradeDeps = {
  start: requestCliLifecycle,
  entry: cliVersionEntry,
  subscribe: subscribeCliVersions,
  startTimeoutMs: RUN_START_TIMEOUT_MS,
};

/** Follow one run from its claim to its end, through one subscription so no
 *  transition falls between two listeners. `began` stays false when the run
 *  never claimed the engine within the start timeout. */
function followRun(
  engine: EngineId,
  deps: UpgradeDeps,
): Promise<{ began: boolean; error: string | null }> {
  return new Promise((resolve) => {
    let began = false;
    let settled = false;
    const finish = (result: { began: boolean; error: string | null }) => {
      if (settled) return;
      settled = true;
      unsubscribe();
      clearTimeout(timer);
      resolve(result);
    };
    const check = () => {
      const entry = deps.entry(engine);
      if (entry.updating) {
        began = true;
        clearTimeout(timer);
      } else if (began) {
        // Read the error now: a later re-probe must not hide this run's.
        finish({ began: true, error: entry.error });
      }
    };
    const unsubscribe = deps.subscribe(check);
    const timer = setTimeout(() => {
      if (!began) finish({ began: false, error: null });
    }, deps.startTimeoutMs);
    check();
  });
}

/** One engine of the batch. Success means the run ended without an error
 *  and the fresh status shows no newer version. */
export async function upgradeOne(engine: EngineId, deps: UpgradeDeps = DEFAULT_DEPS): Promise<UpgradeOutcome> {
  if (deps.entry(engine).updating) return "skipped";
  const probedBefore = deps.entry(engine).checkedAt;
  if (!deps.start(engine)) return "skipped";
  const run = await followRun(engine, deps);
  if (!run.began) return "skipped";
  if (run.error) return "failed";
  // A finished run re-probes the version (update / terminal watch): wait
  // for that probe before reading the result.
  await deps.entry(engine).inflight?.catch(() => undefined);
  const after = deps.entry(engine);
  if (after.error) return "failed";
  // No re-probe: the run stopped before installing anything (its plan was
  // blocked; the install window says why).
  if (after.checkedAt === probedBefore) return "failed";
  return after.status?.installed && !after.status.updateAvailable ? "ok" : "stale";
}

/** 全部升级: the given engines one after another; a failure never stops the
 *  rest. Ignored while a batch is still running. */
export async function upgradeAllClis(
  engines: readonly EngineId[],
  deps: UpgradeDeps = DEFAULT_DEPS,
): Promise<void> {
  if (state.batch && !state.batch.done) return;
  let batch: UpgradeBatch = { engines: [...engines], current: null, results: {}, done: false };
  const update = (partial: Partial<UpgradeBatch>) => {
    batch = { ...batch, ...partial };
    setState({ batch });
  };
  update({});
  for (const engine of engines) {
    update({ current: engine });
    let outcome: UpgradeOutcome;
    try {
      outcome = await upgradeOne(engine, deps);
    } catch {
      outcome = "failed";
    }
    update({ results: { ...batch.results, [engine]: outcome } });
  }
  update({ current: null, done: true });
}

/** Close the summary of a finished batch. */
export function dismissUpgradeSummary() {
  if (state.batch?.done) setState({ batch: null });
}

/** Engines 全部升级 takes: enabled, installed, a newer version out, and an
 *  update the app runs itself (npm / its own download). Official installer
 *  scripts run in the built-in terminal and wait for the user there, so
 *  those keep their own 升级 button. */
export function batchUpgradeEngines(
  order: readonly EngineId[],
  statuses: ReadonlyMap<string, { status: CliVersionStatus | null; updating?: boolean }>,
  enabled: (engine: EngineId) => boolean,
): EngineId[] {
  return order.filter((engine) => {
    const entry = statuses.get(engine);
    const status = entry?.status;
    return (
      enabled(engine) &&
      entry?.updating !== true &&
      status?.installed === true &&
      status.updateAvailable &&
      (status.updateKind === "npm" || status.updateKind === "download")
    );
  });
}

/** Test hook: forget every report, check and batch. */
export function resetCliOverviewForTests() {
  engineChecks.clear();
  fullCheck = null;
  state = INITIAL;
  for (const listener of listeners) listener();
}
