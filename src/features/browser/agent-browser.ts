import { useCallback, useEffect, useSyncExternalStore } from "react";
import { create } from "zustand";
import { ipc, type EngineInfo } from "@/lib/ipc";
import { isWeb } from "@/lib/platform";
import { readStoredJson, writeStored } from "@/lib/storage";
import { listen } from "@/lib/transport";
import { closeBrowserWebview } from "./webview";

/**
 * 让 Agent 使用浏览器: agent-driven browser pages.
 *
 * A conversation (or a routine) that turns it on gets its own native browser
 * webview, shown in the right side panel's「浏览器」tab. A send from such a
 * conversation carries the tab id (`browserTab`); the backend issues a run
 * token bound to exactly that tab (src-tauri/src/browser_agent). The user can
 * take control at any time, which makes the backend refuse every agent
 * action on the tab.
 *
 * Settings persist per conversation session key (migrated like auto-compact
 * settings when a pending tab adopts its native id) and per routine id.
 */

export const AGENT_BROWSER_STORAGE_KEY = "ccgui-next.chat.agentBrowserBySession";
export const ROUTINE_BROWSER_STORAGE_KEY = "ccgui-next.botTeam.routineBrowser";
/** Right side panel tab id (registered in chat/panel-tabs.tsx). */
export const AGENT_BROWSER_PANEL_TAB = "agent-browser";
/** The side panel widens to at least this when the browser tab opens (a
 *  300px panel cannot show a real page). */
export const AGENT_BROWSER_PANEL_MIN_WIDTH = 560;
export const AGENT_BROWSER_DEFAULT_URL = "https://www.google.com/";
/** Backend event: one per agent action, payload {id, action}. */
export const AGENT_BROWSER_ACTIVITY_EVENT = "browser-agent-activity";
/** Backend event: a request waiting for the user opened or went away. */
export const AGENT_BROWSER_GATE_EVENT = "browser-agent-gate";
/** Backend event: the page's test server changed state. */
export const AGENT_BROWSER_SERVER_EVENT = "browser-agent-server";
/** How long an action counts as "the agent is working on this page". */
export const AGENT_ACTIVITY_WINDOW_MS = 4000;

/** What the backend is waiting for the user to do on one page. */
export type AgentGateKind = "fill_in" | "payment" | "destructive" | "send" | "remote_submit" | "start_server";

/** The local test server the user allowed for a page. */
export interface AgentServer {
  command: string;
  status: "starting" | "running" | "exited";
  url: string | null;
  exitCode: number | null;
}

export interface AgentGate {
  gateId: string;
  kind: AgentGateKind;
  /** fill_in: password / code / card. */
  field: string | null;
  /** Element label as the page shows it — untrusted page text, shown as text only. */
  label: string;
  url: string;
}

export interface AgentBrowserSettings {
  enabled: boolean;
  /** Native webview id; assigned the first time the browser is turned on
   *  and kept across off/on so the page can be reopened where it was. */
  tabId: string | null;
  /** Last known URL, restored when the webview is recreated (app restart). */
  url: string;
}

const DEFAULT_SETTINGS: AgentBrowserSettings = Object.freeze({
  enabled: false,
  tabId: null,
  url: AGENT_BROWSER_DEFAULT_URL,
});

/** Same safe alphabet as the backend's browser id check. */
const TAB_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function newAgentTabId(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${Math.random().toString(16).slice(2, 8)}`;
}

function isWebUrl(value: unknown): value is string {
  return typeof value === "string" && /^https?:\/\//i.test(value);
}

type StoredSettings = Record<string, AgentBrowserSettings>;

/** One persisted map key → settings, with a useSyncExternalStore snapshot. */
function createSettingsStore(storageKey: string, tabPrefix: string) {
  const changedEvent = `ccgui-next:${storageKey}:changed`;

  const read = (): StoredSettings => {
    const raw = readStoredJson(storageKey, (value) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return null;
      const result: StoredSettings = {};
      for (const [key, entry] of Object.entries(value)) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const record = entry as Record<string, unknown>;
        const tabId =
          typeof record.tabId === "string" && TAB_ID_PATTERN.test(record.tabId) ? record.tabId : null;
        result[key] = {
          enabled: record.enabled === true && tabId !== null,
          tabId,
          url: isWebUrl(record.url) ? record.url : AGENT_BROWSER_DEFAULT_URL,
        };
      }
      return result;
    });
    return raw ?? {};
  };

  let snapshot = read();
  const listeners = new Set<() => void>();
  const refresh = () => {
    snapshot = read();
    for (const listener of listeners) listener();
  };
  if (typeof window !== "undefined") {
    window.addEventListener(changedEvent, refresh);
    window.addEventListener("storage", refresh);
  }
  const write = (next: StoredSettings) => {
    writeStored(storageKey, JSON.stringify(next));
    snapshot = next;
    if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(changedEvent));
    else for (const listener of listeners) listener();
  };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const get = (key: string): AgentBrowserSettings => (key ? snapshot[key] ?? DEFAULT_SETTINGS : DEFAULT_SETTINGS);

  return {
    get,
    /** Turn on/off; returns the tab id (assigned on first use). */
    setEnabled(key: string, enabled: boolean): string | null {
      if (!key) return null;
      const current = read();
      const previous = current[key] ?? DEFAULT_SETTINGS;
      const tabId = previous.tabId ?? newAgentTabId(tabPrefix);
      write({ ...current, [key]: { ...previous, enabled, tabId } });
      return tabId;
    },
    setUrlForTab(tabId: string, url: string): void {
      if (!isWebUrl(url)) return;
      const current = read();
      const entry = Object.entries(current).find(([, value]) => value.tabId === tabId);
      if (!entry || entry[1].url === url) return;
      write({ ...current, [entry[0]]: { ...entry[1], url } });
    },
    migrate(fromKey: string, toKey: string): void {
      if (!fromKey || !toKey || fromKey === toKey) return;
      const current = read();
      const pending = current[fromKey];
      if (!pending) return;
      const next = { ...current, [toKey]: current[toKey] ?? pending };
      delete next[fromKey];
      write(next);
    },
    useSettings(key: string): AgentBrowserSettings {
      const getSnapshot = useCallback(() => get(key), [key]);
      return useSyncExternalStore(subscribe, getSnapshot, () => DEFAULT_SETTINGS);
    },
    resetForTests(): void {
      snapshot = read();
    },
  };
}

const conversations = createSettingsStore(AGENT_BROWSER_STORAGE_KEY, "ab");
const routines = createSettingsStore(ROUTINE_BROWSER_STORAGE_KEY, "ar");

// ---- Conversations ----

export function getAgentBrowser(sessionKey: string): AgentBrowserSettings {
  return conversations.get(sessionKey);
}

/** The tab a send from this conversation may drive, or null when off. */
export function agentBrowserTabFor(sessionKey: string): string | null {
  const settings = conversations.get(sessionKey);
  return settings.enabled && settings.tabId ? settings.tabId : null;
}

/** Turn the agent browser on/off for one conversation. Turning it off closes
 * the native webview, which also revokes any run token bound to it, so an
 * in-flight run loses the page immediately. */
export function setAgentBrowserEnabled(sessionKey: string, enabled: boolean): void {
  const tabId = conversations.setEnabled(sessionKey, enabled);
  if (!enabled && tabId) {
    useAgentBrowserRuntime.getState().forget(tabId);
    void closeBrowserWebview(tabId);
  }
}

/** Remember where a conversation's page is (address bar, restart). */
export function setAgentBrowserUrl(tabId: string, url: string): void {
  conversations.setUrlForTab(tabId, url);
}

/** Carry a pending tab's browser onto the native session id it adopted (key
 * changes from `new:<engine>:<ws>` to `<engine>/<id>` on the first send). A
 * native key that already has settings wins. */
export function migrateAgentBrowser(fromKey: string, toKey: string): void {
  conversations.migrate(fromKey, toKey);
}

export function useAgentBrowser(sessionKey: string): AgentBrowserSettings {
  return conversations.useSettings(sessionKey);
}

// ---- Routines ----

export function getRoutineBrowser(routineId: string): AgentBrowserSettings {
  return routines.get(routineId);
}

export function setRoutineBrowserEnabled(routineId: string, enabled: boolean): void {
  const tabId = routines.setEnabled(routineId, enabled);
  // A routine page left open from an earlier run goes away with the switch.
  if (!enabled && tabId) endRoutineBrowser(tabId, { close: true });
}

export function setRoutineBrowserUrl(tabId: string, url: string): void {
  routines.setUrlForTab(tabId, url);
}

export function useRoutineBrowser(routineId: string): AgentBrowserSettings {
  return routines.useSettings(routineId);
}

/** A routine run the user allowed to use the browser is starting: list its
 * page in the panel's source switcher, show it, and return its tab id. */
export function beginRoutineBrowser(routineId: string, label: string): string | null {
  const tabId = routines.setEnabled(routineId, true);
  if (!tabId) return null;
  useAgentBrowserRuntime.getState().addRoutineRun(tabId, {
    routineId,
    label,
    url: routines.get(routineId).url,
    finished: false,
  });
  useAgentBrowserRuntime.getState().showSource(tabId);
  return tabId;
}

/** The run ended: its token is revoked at once. The page stays open (marked
 * finished) so the user can look at the result, unless `close`. */
export function endRoutineBrowser(tabId: string, options: { close?: boolean } = {}): void {
  void ipc.browserAgentRevoke(tabId).catch((error) => {
    console.warn("[agent-browser] revoke failed", error);
  });
  const runtime = useAgentBrowserRuntime.getState();
  if (options.close) {
    runtime.removeRoutineRun(tabId);
    runtime.forget(tabId);
    void closeBrowserWebview(tabId);
  } else {
    runtime.finishRoutineRun(tabId);
  }
}

// ---- Engine support ----

/**
 * Why a browser-enabled send cannot happen here (an i18n key), or null.
 * Like computer use, refusing beats a silent text-only turn: the user turned
 * the browser on and expects the agent to have it.
 */
export function agentBrowserRefusalKey(engines: EngineInfo[], engine: string): string | null {
  if (isWeb) return "browser.agentDesktopOnly";
  if (engines.find((entry) => entry.id === engine)?.supportsBrowserUse !== true) {
    return "browser.agentUnsupportedEngine";
  }
  return null;
}

// ---- Runtime state (not persisted) ----

export interface RoutineBrowserRun {
  routineId: string;
  /** "<bot> · <routine>" */
  label: string;
  url: string;
  finished: boolean;
}

/** What the panel shows: the active conversation's page, or a routine's. */
export type AgentBrowserSource = { kind: "conversation" } | { kind: "routine"; tabId: string };

interface AgentBrowserRuntime {
  /** Tabs the user has taken over (agent actions refused by the backend). */
  userControl: Record<string, boolean>;
  /** Last agent action per tab, for the「Agent 正在操作」indicator. */
  activity: Record<string, { action: string; at: number }>;
  /** The request waiting for the user, per tab (at most one). */
  gates: Record<string, AgentGate>;
  /** The test server per tab, while one exists. */
  servers: Record<string, AgentServer>;
  setServer: (tabId: string, server: AgentServer | null) => void;
  /** Routine pages currently listed in the panel, by tab id. */
  routineRuns: Record<string, RoutineBrowserRun>;
  source: AgentBrowserSource;
  setUserControl: (tabId: string, active: boolean) => Promise<void>;
  recordActivity: (tabId: string, action: string, at?: number) => void;
  openGate: (tabId: string, gate: AgentGate) => void;
  clearGate: (tabId: string, gateId: string) => void;
  /** Answer the open request. The backend settles it first; the card only
   *  goes away once it did (a failure leaves it in place). */
  resolveGate: (tabId: string, gateId: string, decision: "approve" | "deny" | "done") => Promise<void>;
  forget: (tabId: string) => void;
  addRoutineRun: (tabId: string, run: RoutineBrowserRun) => void;
  finishRoutineRun: (tabId: string) => void;
  removeRoutineRun: (tabId: string) => void;
  /** Show a routine page (tab id) or, with null, the active conversation. */
  showSource: (tabId: string | null) => void;
}

export const useAgentBrowserRuntime = create<AgentBrowserRuntime>((set) => ({
  userControl: {},
  activity: {},
  gates: {},
  servers: {},
  routineRuns: {},
  source: { kind: "conversation" },
  setServer: (tabId, server) =>
    set((state) => {
      const servers = { ...state.servers };
      if (server) servers[tabId] = server;
      else delete servers[tabId];
      return { servers };
    }),
  setUserControl: async (tabId, active) => {
    // Backend first: the indicator must never claim control the backend
    // does not enforce. A failure leaves the previous state in place.
    await ipc.browserAgentSetUserControl(tabId, active);
    set((state) => ({ userControl: { ...state.userControl, [tabId]: active } }));
  },
  recordActivity: (tabId, action, at = Date.now()) =>
    set((state) => ({ activity: { ...state.activity, [tabId]: { action, at } } })),
  openGate: (tabId, gate) => set((state) => ({ gates: { ...state.gates, [tabId]: gate } })),
  clearGate: (tabId, gateId) =>
    set((state) => {
      if (state.gates[tabId]?.gateId !== gateId) return state;
      const gates = { ...state.gates };
      delete gates[tabId];
      return { gates };
    }),
  resolveGate: async (tabId, gateId, decision) => {
    await ipc.browserAgentResolveGate(tabId, gateId, decision);
    set((state) => {
      const gates = { ...state.gates };
      if (gates[tabId]?.gateId === gateId) delete gates[tabId];
      // Settling a fill-in hands the page back (the backend did the same).
      const kind = state.gates[tabId]?.kind;
      const userControl =
        kind === "fill_in" ? { ...state.userControl, [tabId]: false } : state.userControl;
      return { gates, userControl };
    });
  },
  forget: (tabId) =>
    set((state) => {
      const userControl = { ...state.userControl };
      const activity = { ...state.activity };
      const gates = { ...state.gates };
      const servers = { ...state.servers };
      delete userControl[tabId];
      delete activity[tabId];
      delete gates[tabId];
      delete servers[tabId];
      return { userControl, activity, gates, servers };
    }),
  addRoutineRun: (tabId, run) =>
    set((state) => ({ routineRuns: { ...state.routineRuns, [tabId]: run } })),
  finishRoutineRun: (tabId) =>
    set((state) => {
      const run = state.routineRuns[tabId];
      if (!run) return state;
      // Takeover ends with the run: there is no agent left to pause.
      const userControl = { ...state.userControl };
      delete userControl[tabId];
      return { routineRuns: { ...state.routineRuns, [tabId]: { ...run, finished: true } }, userControl };
    }),
  removeRoutineRun: (tabId) =>
    set((state) => {
      const routineRuns = { ...state.routineRuns };
      delete routineRuns[tabId];
      const source =
        state.source.kind === "routine" && state.source.tabId === tabId
          ? ({ kind: "conversation" } as const)
          : state.source;
      return { routineRuns, source };
    }),
  showSource: (tabId) =>
    set((state) => ({
      source:
        tabId && state.routineRuns[tabId] ? { kind: "routine", tabId } : { kind: "conversation" },
    })),
}));

/** Subscribe to agent actions and requests (desktop only). Mounted once by
 * ChatPage; `onActivity` lets the page bring the panel into view — also when
 * a request starts waiting for the user, who must see it to answer. */
export function useAgentBrowserActivity(onActivity?: (tabId: string) => void): void {
  useEffect(() => {
    if (isWeb) return;
    let disposed = false;
    const unlisteners: Array<() => void> = [];
    const keep = (un: () => void) => {
      if (disposed) un();
      else unlisteners.push(un);
    };
    void listen<{ id: string; action: string }>(AGENT_BROWSER_ACTIVITY_EVENT, (event) => {
      if (disposed) return;
      const { id, action } = event.payload;
      useAgentBrowserRuntime.getState().recordActivity(id, action);
      onActivity?.(id);
    }).then(keep);
    void listen<{ id: string; cleared?: boolean } & Partial<AgentGate>>(AGENT_BROWSER_GATE_EVENT, (event) => {
      if (disposed) return;
      const { id, gateId, cleared } = event.payload;
      if (!id || !gateId) return;
      const runtime = useAgentBrowserRuntime.getState();
      if (cleared) {
        runtime.clearGate(id, gateId);
        return;
      }
      const { kind, field, label, url } = event.payload;
      if (!kind) return;
      runtime.openGate(id, { gateId, kind, field: field ?? null, label: label ?? "", url: url ?? "" });
      onActivity?.(id);
    }).then(keep);
    void listen<{ id: string; command?: string; status?: string; url?: string | null; exitCode?: number | null }>(
      AGENT_BROWSER_SERVER_EVENT,
      (event) => {
        if (disposed) return;
        const { id, command, status, url, exitCode } = event.payload;
        if (!id) return;
        const runtime = useAgentBrowserRuntime.getState();
        if (status === "starting" || status === "running" || status === "exited") {
          runtime.setServer(id, { command: command ?? "", status, url: url ?? null, exitCode: exitCode ?? null });
        } else {
          runtime.setServer(id, null);
        }
      },
    ).then(keep);
    return () => {
      disposed = true;
      for (const un of unlisteners) un();
    };
  }, [onActivity]);
}

export function resetAgentBrowserForTests(): void {
  conversations.resetForTests();
  routines.resetForTests();
  useAgentBrowserRuntime.setState({
    userControl: {},
    activity: {},
    gates: {},
    servers: {},
    routineRuns: {},
    source: { kind: "conversation" },
  });
}
