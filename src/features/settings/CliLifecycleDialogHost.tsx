import { useEffect, useRef, useSyncExternalStore } from "react";
import { CliUpdateDialog } from "./CliUpdateDialog";
import { announceCliRunSucceeded, registerCliRunDetails } from "./cliRunActivity";
import type { EngineId } from "./providers";
import { useCliUpdateFlow } from "./useCliUpdateFlow";
import { cliVersionEntry } from "./useCliVersionStatus";

/**
 * One-click install / update, started from anywhere: the CLI 管理 header, the
 * composer's engine menu, the first-run banner and the session error banner
 * call {@link requestCliLifecycle}. Mounted once at the app root, it runs each
 * requested engine's install right away — the clicked control and the
 * app-wide run card (CliRunToasts) show the progress from the shared version
 * store, so no page has to stay open — and shows the dialog only when the run
 * fails or hands the official installer to the terminal, or when the card's
 * 详情 asks for it. A successful run leaves the card's "updated" notice. An
 * engine's request ends when its run does (and its dialog, if any, is closed).
 */

let requested: readonly EngineId[] = [];
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function release(engine: EngineId) {
  if (!requested.includes(engine)) return;
  requested = requested.filter((id) => id !== engine);
  emit();
}

/** Install / update `engine` now. Ignored while that engine's run (from any
 *  entry point) is still going or its dialog is still up; returns whether
 *  the request was taken (the CLI 管理 overview's 全部升级 reports the rest
 *  as not started). */
export function requestCliLifecycle(engine: EngineId): boolean {
  if (requested.includes(engine)) return false;
  if (cliVersionEntry(engine).updating) return false;
  requested = [...requested, engine];
  emit();
  return true;
}

/** Test hook: drop every request. */
export function resetCliLifecycleDialogForTests() {
  requested = [];
  emit();
}

export function CliLifecycleDialogHost() {
  const engines = useSyncExternalStore(subscribe, () => requested);
  return (
    <>
      {engines.map((engine) => (
        <EngineLifecycleRun key={engine} engine={engine} />
      ))}
    </>
  );
}

function EngineLifecycleRun({ engine }: { engine: EngineId }) {
  /** The CLI was missing when this run started: the notice says installed. */
  const install = useRef(cliVersionEntry(engine).status?.installed === false);
  const flow = useCliUpdateFlow(engine, {
    // Runs after the re-probe, so the version is the one now in use.
    onSuccess: () =>
      announceCliRunSucceeded({
        engine,
        install: install.current,
        version: cliVersionEntry(engine).status?.localVersion ?? null,
      }),
  });
  const { begin, show } = flow;
  const status = flow.state.status;
  /** Started once, even when effects run twice (StrictMode). */
  const started = useRef(false);
  /** The run has left idle: back at idle means it ended (or was closed). */
  const active = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void begin().then((began) => {
      if (!began) release(engine);
    });
  }, [begin, engine]);

  useEffect(() => registerCliRunDetails(engine, show), [engine, show]);

  useEffect(() => {
    if (status !== "idle") {
      active.current = true;
      return;
    }
    if (active.current) release(engine);
  }, [status, engine]);

  return <CliUpdateDialog engine={engine} flow={flow} />;
}
