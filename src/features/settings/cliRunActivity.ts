import { useSyncExternalStore } from "react";
import type { EngineId } from "./providers";

/**
 * What the app-wide run cards (CliRunToasts) need from the one-click runs the
 * root host (CliLifecycleDialogHost) owns: a way to bring a running engine's
 * dialog up (详情: plan + live log), and the notice a successful run leaves
 * once its host entry is gone. Progress and the running state itself come
 * from the version store (useCliVersionStatus), which every entry point
 * already shares.
 */

export interface CliRunNotice {
  /** Distinguishes notices; a newer run of the same engine replaces its own. */
  id: number;
  engine: EngineId;
  /** A first install, not an update. */
  install: boolean;
  /** The version now in use, when the re-probe after the run found one. */
  version: string | null;
}

let notices: readonly CliRunNotice[] = [];
let nextNoticeId = 1;
/** Engine → open its run dialog; registered while the host runs it. */
let openers: ReadonlyMap<string, () => void> = new Map();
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

/** The host offers `open` for `engine`'s run; returns the withdrawal. */
export function registerCliRunDetails(engine: EngineId, open: () => void): () => void {
  openers = new Map(openers).set(engine, open);
  emit();
  return () => {
    if (openers.get(engine) !== open) return;
    const next = new Map(openers);
    next.delete(engine);
    openers = next;
    emit();
  };
}

/** Bring up `engine`'s run dialog; false when no run of it is hosted. */
export function openCliRunDetails(engine: string): boolean {
  const open = openers.get(engine);
  if (!open) return false;
  open();
  return true;
}

/** Whether `engine`'s run can show its dialog (the DSH card's own runs and
 *  installers handed to the terminal after their dialog closed cannot). */
export function useCliRunDetailsAvailable(engine: string): boolean {
  return useSyncExternalStore(subscribe, () => openers.has(engine));
}

/** A run finished well: leave a notice until it is dismissed (or a newer
 *  one of the same engine replaces it). */
export function announceCliRunSucceeded(notice: Omit<CliRunNotice, "id">) {
  const next: CliRunNotice = { ...notice, id: nextNoticeId++ };
  notices = [...notices.filter((n) => n.engine !== notice.engine), next];
  emit();
}

export function dismissCliRunNotice(id: number) {
  if (!notices.some((n) => n.id === id)) return;
  notices = notices.filter((n) => n.id !== id);
  emit();
}

export function useCliRunNotices(): readonly CliRunNotice[] {
  return useSyncExternalStore(subscribe, () => notices);
}

/** Test hook: forget every notice and opener. */
export function resetCliRunActivityForTests() {
  notices = [];
  openers = new Map();
  emit();
}
