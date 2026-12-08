import Globe from "lucide-react/dist/esm/icons/globe";
import Hand from "lucide-react/dist/esm/icons/hand";
import Play from "lucide-react/dist/esm/icons/play";
import FlaskConical from "lucide-react/dist/esm/icons/flask-conical";
import X from "lucide-react/dist/esm/icons/x";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/base/buttons/button";
import { Switch } from "@/components/base/switch/switch";
import { ipc } from "@/lib/ipc";
import { isWeb } from "@/lib/platform";
import { cx } from "@/utils/cx";
import { useChatStore } from "@/features/chat/store";
import { sessionKey } from "@/features/chat/store/persistence";
import { dismissCenterSurfaces } from "@/features/chat/center-surfaces";
import { focusComposerWhenVisible } from "@/features/chat/focus-composer";
import { composerBridgeRef } from "@/features/chat/split/composer-bridge";
import { BrowserPane } from "./BrowserPane";
import {
  AGENT_ACTIVITY_WINDOW_MS,
  agentBrowserRefusalKey,
  endRoutineBrowser,
  setAgentBrowserEnabled,
  setAgentBrowserUrl,
  setRoutineBrowserUrl,
  useAgentBrowser,
  useAgentBrowserRuntime,
} from "./agent-browser";

/** True while the agent acted on `tabId` within the activity window. */
function useAgentWorking(tabId: string | null): boolean {
  const activity = useAgentBrowserRuntime((s) => (tabId ? s.activity[tabId] : undefined));
  const [now, setNow] = useState(() => Date.now());
  const working = activity !== undefined && now - activity.at < AGENT_ACTIVITY_WINDOW_MS;
  useEffect(() => {
    if (!activity) return;
    setNow(Date.now());
    const remaining = AGENT_ACTIVITY_WINDOW_MS - (Date.now() - activity.at);
    if (remaining <= 0) return;
    // One timer per action: re-render once when the indicator should lapse.
    const timer = setTimeout(() => setNow(Date.now()), remaining + 50);
    return () => clearTimeout(timer);
  }, [activity]);
  return working;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** The request the backend is holding for the user on this page: fill in a
 *  sensitive field themselves, or approve / decline a risky step. The agent
 *  is blocked on it until answered. Page labels are untrusted text. */
function GateCard({ tabId }: { tabId: string }) {
  const { t } = useTranslation();
  const gate = useAgentBrowserRuntime((s) => s.gates[tabId]);
  const resolveGate = useAgentBrowserRuntime((s) => s.resolveGate);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setError(null);
  }, [gate?.gateId]);
  if (!gate) return null;

  const answer = async (decision: "approve" | "deny" | "done") => {
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      await resolveGate(tabId, gate.gateId, decision);
    } catch (reason) {
      setError(t("browser.gateFailed", { error: String(reason) }));
    } finally {
      setPending(false);
    }
  };

  const fillIn = gate.kind === "fill_in";
  const startServer = gate.kind === "start_server";
  const field =
    gate.field === "code"
      ? t("browser.gateFieldCode")
      : gate.field === "card"
        ? t("browser.gateFieldCard")
        : t("browser.gateFieldPassword");
  const action =
    gate.kind === "payment"
      ? t("browser.gateKindPayment")
      : gate.kind === "destructive"
        ? t("browser.gateKindDestructive")
        : gate.kind === "send"
          ? t("browser.gateKindSend")
          : startServer
            ? t("browser.gateKindStartServer", { folder: gate.url })
            : t("browser.gateKindRemoteSubmit", { host: hostOf(gate.url) });

  return (
    <section
      role="alert"
      aria-label={fillIn ? t("browser.gateFillTitle") : t("browser.gateConfirmTitle")}
      className="flex shrink-0 flex-col gap-2 border-b border-separator-border bg-background-tertiary-warning px-3 py-2.5"
    >
      <p className="text-body-2-medium text-text-primary">
        {fillIn ? t("browser.gateFillTitle") : t("browser.gateConfirmTitle")}
      </p>
      <p className="text-caption-1-regular text-text-secondary">
        {fillIn ? t("browser.gateFillBody", { field }) : action}
        {gate.label && !startServer && <span className="text-text-primary">{t("browser.gateLabel", { label: gate.label })}</span>}
      </p>
      {startServer && (
        <code className="code-typography rounded bg-background-primary-default px-2 py-1 font-mono text-caption-1-regular break-all text-text-primary">
          {gate.label}
        </code>
      )}
      <div className="flex flex-wrap gap-2">
        <Button size="small" variant="primary" disabled={pending} onClick={() => void answer(fillIn ? "done" : "approve")}>
          {fillIn ? t("browser.gateFillDone") : startServer ? t("browser.gateRunServer") : t("browser.gateApprove")}
        </Button>
        <Button size="small" variant="secondary" disabled={pending} onClick={() => void answer("deny")}>
          {fillIn ? t("browser.gateFillDecline") : t("browser.gateDeny")}
        </Button>
      </div>
      {error && <p className="text-caption-1-regular text-text-error-primary">{error}</p>}
    </section>
  );
}

/** The test server the user allowed for this page: status, URL, log, stop. */
function ServerStrip({ tabId }: { tabId: string }) {
  const { t } = useTranslation();
  const server = useAgentBrowserRuntime((s) => s.servers[tabId]);
  const [log, setLog] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!server) return null;
  const status =
    server.status === "running"
      ? t("browser.serverRunning")
      : server.status === "starting"
        ? t("browser.serverStarting")
        : t("browser.serverExited", { code: server.exitCode ?? "?" });
  const toggleLog = async () => {
    if (log !== null) {
      setLog(null);
      return;
    }
    try {
      setLog(await ipc.browserAgentServerLog(tabId));
    } catch (reason) {
      setError(String(reason));
    }
  };
  const stop = async () => {
    try {
      await ipc.browserAgentStopServer(tabId);
      useAgentBrowserRuntime.getState().setServer(tabId, null);
    } catch (reason) {
      setError(String(reason));
    }
  };
  return (
    <div className="flex shrink-0 flex-col gap-1 border-b border-separator-border px-3 py-1.5" aria-label={t("browser.serverLabel")}>
      <div className="flex items-center gap-2 text-caption-1-regular">
        <span
          aria-hidden
          className={cx(
            "size-1.5 shrink-0 rounded-full",
            server.status === "running" ? "bg-state-success-text" : server.status === "starting" ? "animate-pulse bg-accent-500" : "bg-text-error-primary",
          )}
        />
        <span className="shrink-0 text-text-secondary">{status}</span>
        <code className="min-w-0 flex-1 truncate font-mono text-text-tertiary" title={server.command}>
          {server.url ?? server.command}
        </code>
        <Button size="xs" variant="ghost" onClick={() => void toggleLog()}>
          {log === null ? t("browser.serverShowLog") : t("browser.serverHideLog")}
        </Button>
        <Button size="xs" variant="ghost" onClick={() => void stop()}>
          {t("browser.serverStop")}
        </Button>
      </div>
      {log !== null && (
        <pre className="code-typography max-h-40 overflow-auto rounded bg-background-secondary-default px-2 py-1 font-mono text-caption-1-regular whitespace-pre-wrap text-text-secondary">
          {log || t("browser.serverNoOutput")}
        </pre>
      )}
      {error && <p className="text-caption-1-regular text-text-error-primary">{error}</p>}
    </div>
  );
}

/** Status bar (ready / working / you have control) + 接管控制 / 交还, then
 *  the page. `finished` = a routine run that has ended: no agent to pause. */
function AgentPage({
  tabId,
  url,
  visible,
  finished = false,
  notice,
  onUrlChange,
}: {
  tabId: string;
  url: string;
  visible: boolean;
  finished?: boolean;
  notice?: string | null;
  onUrlChange: (id: string, url: string) => void;
}) {
  const { t } = useTranslation();
  const userControl = useAgentBrowserRuntime((s) => s.userControl[tabId] === true);
  const setUserControl = useAgentBrowserRuntime((s) => s.setUserControl);
  const working = useAgentWorking(tabId) && !finished;
  const [controlError, setControlError] = useState<string | null>(null);
  const [controlPending, setControlPending] = useState(false);

  const toggleControl = async () => {
    if (controlPending) return;
    setControlPending(true);
    setControlError(null);
    try {
      await setUserControl(tabId, !userControl);
    } catch (error) {
      setControlError(t("browser.agentControlFailed", { error: String(error) }));
    } finally {
      setControlPending(false);
    }
  };

  const status = finished
    ? t("browser.agentRoutineFinished")
    : userControl
      ? t("browser.agentUserControl")
      : working
        ? t("browser.agentWorking")
        : t("browser.agentReady");

  return (
    <>
      <div
        className={cx(
          "flex shrink-0 items-center justify-between gap-2 border-b border-separator-border px-3 py-1.5",
          userControl && !finished && "bg-background-tertiary-warning",
        )}
      >
        <span
          role="status"
          aria-live="polite"
          className="flex min-w-0 items-center gap-1.5 text-caption-1-medium text-text-secondary"
        >
          <span
            aria-hidden
            className={cx(
              "size-1.5 shrink-0 rounded-full",
              userControl && !finished
                ? "bg-text-warning-primary"
                : working
                  ? "animate-pulse bg-accent-500"
                  : "bg-foreground-icon-tertiary",
            )}
          />
          <span className="truncate">{status}</span>
        </span>
        {!finished && (
          <Button
            size="small"
            variant="secondary"
            leadingIcon={userControl ? Play : Hand}
            disabled={controlPending}
            onClick={() => void toggleControl()}
          >
            {userControl ? t("browser.agentHandBack") : t("browser.agentTakeOver")}
          </Button>
        )}
      </div>
      {!finished && <GateCard tabId={tabId} />}
      <ServerStrip tabId={tabId} />
      {notice && (
        <p className="shrink-0 border-b border-separator-border px-3 py-1.5 text-caption-1-regular text-text-warning-primary">
          {notice}
        </p>
      )}
      {controlError && (
        <p role="alert" className="shrink-0 px-3 py-1.5 text-caption-1-regular text-text-error-primary">
          {controlError}
        </p>
      )}
      <BrowserPane key={tabId} tab={{ id: tabId, url, title: "" }} active={visible} onUrlChange={onUrlChange} />
    </>
  );
}

/** Chips to switch between the active conversation's page and running /
 *  finished routine pages. Hidden when no routine page exists. */
function SourceSwitcher() {
  const { t } = useTranslation();
  const routineRuns = useAgentBrowserRuntime((s) => s.routineRuns);
  const source = useAgentBrowserRuntime((s) => s.source);
  const showSource = useAgentBrowserRuntime((s) => s.showSource);
  const entries = Object.entries(routineRuns);
  if (entries.length === 0) return null;
  const chip = (selected: boolean) =>
    cx(
      "flex h-6 max-w-48 shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 text-caption-1-medium transition-colors",
      selected
        ? "bg-background-secondary-hover text-text-primary"
        : "text-text-secondary hover:bg-background-secondary-hover",
    );
  return (
    <div
      role="tablist"
      aria-label={t("browser.agentSourceLabel")}
      className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-separator-border px-2 py-1"
    >
      <button
        type="button"
        role="tab"
        aria-selected={source.kind === "conversation"}
        className={chip(source.kind === "conversation")}
        onClick={() => showSource(null)}
      >
        {t("browser.agentSourceConversation")}
      </button>
      {entries.map(([tabId, run]) => {
        const selected = source.kind === "routine" && source.tabId === tabId;
        return (
          <button
            key={tabId}
            type="button"
            role="tab"
            aria-selected={selected}
            title={run.label}
            className={chip(selected)}
            onClick={() => showSource(tabId)}
          >
            <span
              aria-hidden
              className={cx(
                "size-1.5 shrink-0 rounded-full",
                run.finished ? "bg-foreground-icon-tertiary" : "bg-accent-500",
              )}
            />
            <span className="truncate">{t("browser.agentSourceRoutine", { name: run.label })}</span>
          </button>
        );
      })}
    </div>
  );
}

function RoutineSource({ tabId, visible }: { tabId: string; visible: boolean }) {
  const { t } = useTranslation();
  const run = useAgentBrowserRuntime((s) => s.routineRuns[tabId]);
  if (!run) return null;
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-separator-border px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <Globe className="size-4 shrink-0 text-foreground-icon-secondary" aria-hidden />
          <span className="truncate text-body-2-medium text-text-primary" title={run.label}>
            {t("browser.agentSourceRoutine", { name: run.label })}
          </span>
        </div>
        {run.finished && (
          <Button
            size="small"
            variant="secondary"
            leadingIcon={X}
            onClick={() => endRoutineBrowser(tabId, { close: true })}
          >
            {t("browser.agentRoutineClose")}
          </Button>
        )}
      </div>
      <AgentPage
        tabId={tabId}
        url={run.url}
        visible={visible}
        finished={run.finished}
        onUrlChange={setRoutineBrowserUrl}
      />
    </div>
  );
}

/** 「让 Agent 测试」: put the test workflow into the conversation's composer
 *  (appended, not sent) so the user can add what to check, then send. */
export function prefillTestRequest(key: string, prompt: string): void {
  const { drafts, setDraft } = useChatStore.getState();
  const previous = (drafts[key] ?? "").trim();
  setDraft(key, previous ? `${previous}

${prompt}` : prompt);
  dismissCenterSurfaces();
  focusComposerWhenVisible(composerBridgeRef);
}

function ConversationSource({ visible }: { visible: boolean }) {
  const { t } = useTranslation();
  const active = useChatStore((s) => s.active);
  const engines = useChatStore((s) => s.engines);
  const key = active ? sessionKey(active.engine, active.sessionId, active.workspacePath) : "";
  const settings = useAgentBrowser(key);
  if (!active) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-center text-body-2-regular text-text-tertiary">
        {t("browser.agentNoSession")}
      </div>
    );
  }
  const refusal = agentBrowserRefusalKey(engines, active.engine);
  const tabId = settings.enabled ? settings.tabId : null;
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-separator-border px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <Globe className="size-4 shrink-0 text-foreground-icon-secondary" aria-hidden />
          <span className="truncate text-body-2-medium text-text-primary">{t("browser.agentToggle")}</span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {!refusal && (
            <Button
              size="xs"
              variant="secondary"
              leadingIcon={FlaskConical}
              title={t("browser.testRequestHint")}
              onClick={() => {
                // Turning the browser on is part of asking for a test.
                if (!settings.enabled) setAgentBrowserEnabled(key, true);
                prefillTestRequest(key, t("browser.testRequestPrompt"));
              }}
            >
              {t("browser.testRequest")}
            </Button>
          )}
          <Switch
            size="sm"
            aria-label={t("browser.agentToggle")}
            isSelected={settings.enabled}
            onChange={(on) => setAgentBrowserEnabled(key, on)}
          />
        </div>
      </div>
      {tabId ? (
        <AgentPage
          tabId={tabId}
          url={settings.url}
          visible={visible}
          notice={refusal ? t(refusal) : null}
          onUrlChange={setAgentBrowserUrl}
        />
      ) : (
        <div className="flex flex-col gap-2 p-4 text-body-2-regular text-text-secondary">
          <p>{t("browser.agentOffDescription")}</p>
          <p className="text-caption-1-regular text-text-tertiary">{t("browser.agentRiskNote")}</p>
          {refusal && <p className="text-caption-1-regular text-text-warning-primary">{t(refusal)}</p>}
        </div>
      )}
    </div>
  );
}

/**
 * Side-panel「浏览器」tab: the active conversation's agent browser, plus any
 * routine page a confirmed routine run opened. The native webview only shows
 * while this tab is visible and its source is selected; other pages stay
 * alive but hidden.
 */
export function AgentBrowserPanel({ visible }: { visible: boolean }) {
  const { t } = useTranslation();
  const source = useAgentBrowserRuntime((s) => s.source);
  if (isWeb) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-text-tertiary">
        <Globe className="size-6" aria-hidden />
        <span className="text-body-medium">{t("browser.agentDesktopOnly")}</span>
      </div>
    );
  }
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <SourceSwitcher />
      {source.kind === "routine" ? (
        <RoutineSource key={source.tabId} tabId={source.tabId} visible={visible} />
      ) : (
        <ConversationSource visible={visible} />
      )}
    </div>
  );
}
