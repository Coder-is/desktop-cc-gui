import { useCallback, useEffect, useSyncExternalStore } from "react";
import i18n from "@/lib/i18n";
import { ipc, type CliVersionStatus } from "@/lib/ipc";
import { hasTerminalSession, terminalBacklog } from "@/features/terminal/sessions";
import { terminalInstallOutcome } from "./cliInstallMarker";
import { notifyCliConfigChanged, type EngineId } from "./providers";

/**
 * Store for managed-CLI version status, one entry per engine. The CLI 管理
 * header, the DSH host card, the composer's engine menu, the account menu and
 * the settings rail all read it, so probes are deduped: switching engine pages
 * repaints from cache instantly and only soft-refreshes in the background,
 * and concurrent consumers share one in-flight probe. No polling — a probe
 * runs on settings page mount, on explicit user action, and once per session
 * after startup for statuses older than {@link CLI_VERSION_RECHECK_MS} (see
 * cliLifecycle.ts). Each probe is one `<bin> --version` spawn plus a registry
 * request; successful results persist in localStorage, so the install /
 * update red dots show right after a restart without asking again.
 */

interface Entry {
  status: CliVersionStatus | null;
  /** When `status` was probed (ms since epoch); null until a probe lands. */
  checkedAt: number | null;
  /** A probe is in flight; a cached status stays visible meanwhile. */
  loading: boolean;
  error: string | null;
  /** An install / update of this CLI is running, from whichever entry point
   *  started it (settings header, composer menu, banners, DSH card). */
  updating: boolean;
  /** That run is the CLI's official installer in a built-in terminal tab
   *  (no byte progress; its output is in the tab). */
  terminal: boolean;
  inflight: Promise<void> | null;
}

/** Bytes downloaded so far by the app's own install of a CLI. */
export interface CliDownloadProgress {
  done: number;
  /** Null when the server sent no length. */
  total: number | null;
}

const EMPTY: Entry = {
  status: null,
  checkedAt: null,
  loading: false,
  error: null,
  updating: false,
  terminal: false,
  inflight: null,
};

/** A stored status older than this is re-checked by the after-startup check. */
export const CLI_VERSION_RECHECK_MS = 6 * 60 * 60 * 1000;

const STORAGE_KEY = "ccgui.cliVersionStatus.v1";

interface StoredStatus {
  status: CliVersionStatus;
  checkedAt: number;
}

function readStored(): Record<string, StoredStatus> {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, StoredStatus> = {};
    for (const [engine, value] of Object.entries(parsed as Record<string, unknown>)) {
      const stored = value as Partial<StoredStatus> | null;
      if (
        stored &&
        typeof stored.checkedAt === "number" &&
        stored.status &&
        typeof stored.status === "object" &&
        typeof stored.status.installed === "boolean"
      ) {
        out[engine] = { status: stored.status, checkedAt: stored.checkedAt };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeStored(engine: string, status: CliVersionStatus, checkedAt: number) {
  try {
    const all = readStored();
    all[engine] = { status, checkedAt };
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(all));
  } catch {
    // Storage full or unavailable: the badge just re-checks next session.
  }
}

const entries = new Map<string, Entry>();
for (const [engine, stored] of Object.entries(readStored())) {
  entries.set(engine, { ...EMPTY, status: stored.status, checkedAt: stored.checkedAt });
}
/** Immutable view of every entry for whole-app consumers (red dots); replaced
 *  on each change so `useSyncExternalStore` sees a stable snapshot. */
let snapshot: ReadonlyMap<string, Entry> = new Map(entries);
const listeners = new Set<() => void>();

function patch(engine: EngineId, partial: Partial<Entry>) {
  entries.set(engine, { ...(entries.get(engine) ?? EMPTY), ...partial });
  snapshot = new Map(entries);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Probe (or share the in-flight probe for) an engine's version status. */
function refresh(engine: EngineId): Promise<void> {
  const current = entries.get(engine) ?? EMPTY;
  if (current.inflight) return current.inflight;
  const task = (async () => {
    try {
      const status = await ipc.cliVersionStatus(engine);
      const checkedAt = Date.now();
      patch(engine, { status, checkedAt, loading: false, error: null });
      writeStored(engine, status, checkedAt);
    } catch (e) {
      patch(engine, {
        loading: false,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  })();
  patch(engine, { loading: true, inflight: task });
  return task.finally(() => patch(engine, { inflight: null }));
}

/** Probe one engine now (shares an in-flight probe). */
export function refreshCliVersion(engine: EngineId): Promise<void> {
  return refresh(engine);
}

/** The engine's current entry (status, when it was checked, probe state). */
export function cliVersionEntry(engine: string): Readonly<Entry> {
  return entries.get(engine) ?? EMPTY;
}

/** Every engine's entry, re-rendering on any change (red dots, banners). */
export function useCliVersionStatuses(): ReadonlyMap<string, Readonly<Entry>> {
  return useSyncExternalStore(subscribe, () => snapshot);
}

/** Follow every change outside React (the CLI 管理 overview's 全部升级 waits
 *  on runs with it). Returns the unsubscribe. */
export function subscribeCliVersions(listener: () => void): () => void {
  return subscribe(listener);
}

/** A status the CLI 管理 overview probed itself (`cli_installations` runs the
 *  same `--version` on the copy in use): store it like a probe of our own, so
 *  the header, red dots and banners agree with the overview. A failed run's
 *  error stays (the header keeps it after a re-probe too). */
export function setCliVersionStatus(engine: EngineId, status: CliVersionStatus) {
  const checkedAt = Date.now();
  patch(engine, { status, checkedAt });
  writeStored(engine, status, checkedAt);
}

/** Test hook: forget every entry and the persisted statuses. */
export function resetCliVersionStoreForTests() {
  entries.clear();
  snapshot = new Map();
  progressByEngine.clear();
  try {
    globalThis.localStorage?.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
  for (const listener of listeners) listener();
  for (const listener of progressListeners) listener();
}

// ---- one-click runs --------------------------------------------------------

/** Start a one-click install / update of `engine` unless one is already
 *  running, whoever started it. Returns whether this call started it; the
 *  caller then ends it through {@link update}, {@link watchTerminal} or
 *  {@link releaseCliRun}. */
export function claimCliRun(engine: EngineId): boolean {
  if ((entries.get(engine) ?? EMPTY).updating) return false;
  setCliRunProgress(engine, null);
  patch(engine, { updating: true, terminal: false, error: null });
  return true;
}

/** End a claimed run that never got to install anything (no plan, blocked,
 *  terminal unavailable). */
export function releaseCliRun(engine: EngineId, error: string | null = null) {
  setCliRunProgress(engine, null);
  patch(engine, { updating: false, error });
}

/** Download progress lives apart from the entries: it changes several times
 *  a second during a download, and the entry snapshot feeds whole-app
 *  consumers (the chat composer, the account menu, the settings rail). Only
 *  the controls that print a percentage subscribe to it. */
const progressByEngine = new Map<string, CliDownloadProgress>();
const progressListeners = new Set<() => void>();

function subscribeProgress(listener: () => void) {
  progressListeners.add(listener);
  return () => {
    progressListeners.delete(listener);
  };
}

export function setCliRunProgress(engine: string, progress: CliDownloadProgress | null) {
  if (progress === null && !progressByEngine.has(engine)) return;
  if (progress === null) progressByEngine.delete(engine);
  else progressByEngine.set(engine, progress);
  for (const listener of progressListeners) listener();
}

/** Download progress of `engine`'s running install, if it reports bytes. */
export function useCliRunProgress(engine: string): CliDownloadProgress | null {
  return useSyncExternalStore(subscribeProgress, () => progressByEngine.get(engine) ?? null);
}

/** The version number of a `--version` line ("2.1.352 (Claude Code)" →
 *  "2.1.352"), falling back to the line. */
export function cliShortVersion(text: string): string {
  return text.match(/\d+(?:\.\d+)+(?:[-+][0-9A-Za-z.-]+)?/)?.[0] ?? text;
}

/** Whole percent of a download, when its size is known. */
export function cliProgressPercent(progress: CliDownloadProgress | null): number | null {
  if (!progress || progress.total === null || progress.total <= 0) return null;
  return Math.min(100, Math.floor((progress.done / progress.total) * 100));
}

/** Megabytes downloaded so far (one decimal) when the size is not known —
 *  an npm install reports the bytes it has fetched but never a total. */
export function cliProgressMegabytes(progress: CliDownloadProgress | null): string | null {
  if (!progress || progress.done <= 0 || cliProgressPercent(progress) !== null) return null;
  return (progress.done / (1024 * 1024)).toFixed(1);
}

/** Install/update an engine, then re-probe so badges reflect the result.
 *  `runId` scopes the streamed `cli://update-progress` events to this run.
 *  The run counts as going until the re-probe lands: ending it earlier showed
 *  the old version with 更新至 x.y.z for a moment, and the run card would
 *  vanish before the "updated" notice could name the new version. */
async function update(engine: EngineId, runId: string): Promise<void> {
  patch(engine, { updating: true, error: null });
  try {
    await ipc.cliUpdate(engine, runId);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    setCliRunProgress(engine, null);
    patch(engine, { updating: false, error: message });
    throw e;
  }
  // A first install makes the engine available: let the chat re-list
  // engines and models instead of waiting for a restart.
  notifyCliConfigChanged();
  try {
    await refresh(engine);
  } finally {
    setCliRunProgress(engine, null);
    patch(engine, { updating: false });
  }
}

/** Terminal installs report through their tab's output (see
 * cliInstallTerminal.ts): poll for the completion marker. */
const TERMINAL_POLL_MS = 1000;
/** Bound the watch: an installer left sitting at a prompt must not keep a
 * timer alive for the whole session. */
const TERMINAL_WATCH_LIMIT_MS = 30 * 60 * 1000;
const terminalWatches = new Map<string, ReturnType<typeof setInterval>>();

/** Track an official installer typed into the built-in terminal: the engine
 * shows 更新中… until the line's completion marker arrives, the tab goes
 * away (closed, Ctrl+C then closed, PTY lost) or the watch times out; every
 * end re-probes the version, and a non-zero exit is surfaced as an error. */
function watchTerminal(engine: EngineId, terminalId: string): void {
  const previous = terminalWatches.get(engine);
  if (previous !== undefined) clearInterval(previous);
  patch(engine, { updating: true, terminal: true, error: null });
  const startedAt = Date.now();
  const finish = (error: string | null) => {
    clearInterval(timer);
    if (terminalWatches.get(engine) === timer) terminalWatches.delete(engine);
    patch(engine, { updating: false, terminal: false, error });
    void refresh(engine).then(() => {
      // A successful probe clears the error; keep the failed run's.
      if (error) patch(engine, { error });
    });
  };
  const timer = setInterval(() => {
    const outcome = terminalInstallOutcome(terminalBacklog(terminalId));
    if (outcome === "succeeded") return finish(null);
    if (outcome === "failed") return finish(i18n.t("settings.cliUpdateTerminalFailed"));
    if (!hasTerminalSession(terminalId) || Date.now() - startedAt > TERMINAL_WATCH_LIMIT_MS) {
      finish(null);
    }
  }, TERMINAL_POLL_MS);
  terminalWatches.set(engine, timer);
}

/** What the hook hands to components: latest probe state + actions. */
export interface CliVersionStatusView {
  status: CliVersionStatus | null;
  loading: boolean;
  error: string | null;
  /** An install / update is running (see {@link claimCliRun}). */
  updating: boolean;
  refresh: () => void;
  update: (runId: string) => Promise<void>;
  /** Follow an official installer running in a built-in terminal tab. */
  watchTerminal: (terminalId: string) => void;
}

export function useCliVersionStatus(engine: EngineId): CliVersionStatusView {
  useEffect(() => {
    void refresh(engine);
  }, [engine]);
  const entry = useSyncExternalStore(subscribe, () => entries.get(engine) ?? EMPTY);
  return {
    status: entry.status,
    loading: entry.loading,
    error: entry.error,
    updating: entry.updating,
    refresh: useCallback(() => void refresh(engine), [engine]),
    update: useCallback((runId: string) => update(engine, runId), [engine]),
    watchTerminal: useCallback(
      (terminalId: string) => watchTerminal(engine, terminalId),
      [engine],
    ),
  };
}
