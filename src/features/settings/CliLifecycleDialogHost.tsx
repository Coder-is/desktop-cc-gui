import { useEffect, useRef, useSyncExternalStore } from "react";
import { CliUpdateDialog } from "./CliUpdateDialog";
import type { EngineId } from "./providers";
import { useCliUpdateFlow } from "./useCliUpdateFlow";

/**
 * The install / update dialog of the CLI 管理 header, reachable from outside
 * settings: the composer's engine menu, the first-run banner and the session
 * error banner open it through {@link requestCliLifecycle}. Mounted once at the
 * app root. Opening it only fetches the plan; nothing downloads or runs until
 * the user confirms in the dialog — the same flow as the settings page.
 */

let requested: EngineId | null = null;
/** An install / update is running in the open dialog: a request for another
 *  engine must not tear that dialog down mid-run. */
let busy = false;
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

/** Open the install / update dialog for `engine`. Ignored while another
 *  engine's run is in progress (its dialog stays up until it ends). */
export function requestCliLifecycle(engine: EngineId) {
  if (requested === engine) return;
  if (requested !== null && busy) return;
  requested = engine;
  emit();
}

/** Test hook: close whatever was requested. */
export function resetCliLifecycleDialogForTests() {
  requested = null;
  busy = false;
  emit();
}

export function CliLifecycleDialogHost() {
  const engine = useSyncExternalStore(subscribe, () => requested);
  if (!engine) return null;
  // Keyed: a different engine gets a fresh flow (and plan).
  return <EngineLifecycleDialog key={engine} engine={engine} />;
}

function EngineLifecycleDialog({ engine }: { engine: EngineId }) {
  const flow = useCliUpdateFlow(engine);
  const { begin } = flow;
  const status = flow.state.status;
  /** The dialog has been open: going back to idle afterwards means closed. */
  const opened = useRef(false);

  useEffect(() => {
    void begin();
  }, [begin]);

  useEffect(() => {
    busy = status === "running" || status === "launching";
    if (status !== "idle") {
      opened.current = true;
      return;
    }
    if (opened.current && requested === engine) {
      busy = false;
      requested = null;
      emit();
    }
  }, [status, engine]);

  useEffect(
    () => () => {
      busy = false;
    },
    [],
  );

  return <CliUpdateDialog engine={engine} flow={flow} />;
}
