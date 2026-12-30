import { ipc, type Message, type Workspace } from "@/lib/ipc";
import {
  AGENT_BROWSER_PANEL_MIN_WIDTH,
  AGENT_BROWSER_PANEL_TAB,
  agentBrowserRefusalKey,
  agentBrowserTabFor,
} from "@/features/browser/agent-browser";
import { requestPanelTab } from "../use-layout-panels";
import { errorText } from "@/lib/errors";
import { newId } from "@/lib/id";
import i18n from "@/lib/i18n";
import {
  dedupeTabs,
  persistTabs,
  sessionKey,
  type ActiveSession,
} from "./persistence";
import {
  EMPTY_SESSION,
  applyStreamParts,
  cancelPendingQuestions,
  cancelRefreshCheck,
  drainPending,
  moveRetryingFlag,
  moveStreamingFlag,
  patchSession,
  resolveLaunchModel,
  resolveSessionEffort,
  resolveSessionProvider,
  routeRun,
  rememberSettledRun,
  runRouting,
  setRetryingFlag,
  setStreamingFlag,
  settleLiveRows,
  stoppingRuns,
  trackUnackedSend,
  untrackRun,
} from "./stream";
import { mergeUsage, parseUsage } from "../usage";
import { moveComposerState } from "./attachments";
import {
  bindRunLifecycle,
  finishRunLifecycle,
  handleEngineEvents,
  interruptingRunTerminals,
  type ChatEngineEvent,
  dropRunUsage,
  firstLineTitle,
  optimisticMeta,
  patchGrantBySeq,
  registerPendingRunLifecycle,
  replayBufferedEngineEvents,
  rememberModelForRun,
  rememberEffortForRun,
  patchQuestionByRequestId,
  reapOrphanedRuns,
  rememberProviderForRun,
  upsertSessionMetaInto,
} from "./engine-events";
import { ASK_OTHER_OPTION, askLoops, beginAskSubmit, revertAskSubmit } from "./ask-loop";
import { computerUseRefusalKey } from "../computer-use";
import { GOAL_RESUME_TEXT } from "../internal-rows";
import {
  goalErrorText,
  goalInProgress,
  goalRanLast,
  goalRefusal,
  goalRunOf,
} from "../codex-goal";
import type { SendOptions } from "./types";
import { patchPlanReview } from "./plan-review";
import { effectivePermission } from "./permissions";
import {
  buildBotBlock,
  hasAgentBlock,
} from "../components/agent-block";
import {
  clearSelectedBot,
  freezeSelectedBotBlock,
  getSelectedBot,
  migrateSelectedBot,
  type SelectedBot,
} from "@/features/bots/selected-bot";
import { buildBotPromptBlock } from "@/features/bots/bot-block";
import { engineSupportsMemory } from "@/features/bots/memory";
import { botById } from "@/features/bots/bot-store";
import { assembleBotPrompt, builtInBotShell } from "@/features/bots/bot-prompt";
import { appendCommittedRows, insertUserRow } from "./session-utils";
import { rememberStallStop } from "./stall-watch";
import { refreshRequestSize } from "../request-size";
import { forgetNextPrompt } from "../next-prompt";
import {
  prepareSessionContributions,
  sessionContributionScope,
} from "./session-contributions";
import {
  adoptNativeContributions,
  sessionLifecycleBase,
  workspaceMetadata,
} from "./lifecycle";
import {
  collectBeforeTurnContributions,
  confirmPromptContributions,
  dispatchAfterSwitch,
  dispatchSessionCreated,
  dispatchTurnStarted,
  isInternalMessageCaptureActive,
  runBeforeSwitch,
} from "@/features/plugins/runtime/hooks";
import { emitSessionActivated } from "@/features/plugins/runtime/events";
import { sessionSelection } from "./selection";
import type { RuntimeSwitchEvent } from "@ccgui/plugin-sdk";
import type { ChatStore } from "./types";
import type { QueuedMessage, SessionState } from "./stream";
import {
  buildHandoffContext,
  buildHandoffTranscript,
  handoffContribution,
  hasHandoffContent,
  type HandoffSegment,
} from "./engine-handoff";
import {
  messagesBeforeCut,
  migrateSessionLink,
  persistSessionLinks,
  sourceKeyOf,
  withSessionLink,
  type SessionLink,
} from "./session-links";
import type {
  LoadHistoryPage,
  StoreGet,
  StoreSet,
  StoreSubscribe,
} from "./context";

/** 换引擎接着聊时写前文记录文件的引擎：Codex 的沙箱能读任意路径，Claude 启动时带上这个目录
 *  （src-tauri engine/handoff.rs）。别的引擎读工作区外文件的规则不统一，只带背景。 */
const HANDOFF_FILE_ENGINES = new Set(["claude", "codex"]);
/** 每段最多读这么多条历史来整理前文。 */
const HANDOFF_HISTORY_MAX_MESSAGES = 5000;
/** 接续关系最多往前走这么多段。 */
const HANDOFF_MAX_SEGMENTS = 12;

/** WSL 远程工作区：CLI 在发行版里跑，读不到本机 App 目录里的前文记录文件。 */
function isRemoteWorkspace(workspaces: readonly Workspace[] | undefined, path: string): boolean {
  const meta = workspaces?.find((workspace) => workspace.path === path)?.meta;
  return !!meta && typeof meta === "object" && "wsl" in meta;
}

/**
 * Messaging: sending prompts (optimistic turn, native-id adoption, queue
 * drain), the message queue, interrupt, grant/question replies, compaction,
 * and the post-turn usage refresh. drainQueue and markUnseenIfBackground are
 * returned alongside the actions — init wires them into engine-event handling.
 */

export interface MessagingDeps {
  set: StoreSet;
  get: StoreGet;
  loadHistoryPage: LoadHistoryPage;
  subscribe: StoreSubscribe;
}

/** 会话 key：调用方给了目标就用它，否则回退到当前激活会话。
 *  分屏后每个格子都有自己的输入框与队列，不能再无脑用全局 active。 */
function keyOfTarget(
  target: ActiveSession | null | undefined,
  active: ActiveSession | null,
): string {
  const session = target ?? active;
  return session
    ? sessionKey(session.engine, session.sessionId, session.workspacePath)
    : "";
}

/** 已经算好 key 的调用点直接用 key，没给就回退到激活会话。 */
function resolveKey(key: string | undefined, active: ActiveSession | null): string {
  return key ?? keyOfTarget(null, active);
}

/** The one answer value a question card sends. A multi-select pick arrives as
 * labels and travels as the text the CLI's free-form editor would have given. */
function answerText(answers: Record<string, string | string[]>): string {
  const value = Object.values(answers)[0];
  return Array.isArray(value) ? value.join(", ") : value ?? "";
}

export function createMessagingActions(
  deps: MessagingDeps,
): Pick<
  ChatStore,
  | "send"
  | "respondToGrant"
  | "respondToToolPermission"
  | "respondToPlanReview"
  | "resumePlanReview"
  | "respondToQuestion"
  | "resendLastUser"
  | "queueMessage"
  | "removeQueued"
  | "moveQueued"
  | "clearQueue"
  | "sendQueuedNow"
  | "interrupt"
  | "stopStalledTurn"
  | "compactContext"
  | "refreshSessionUsage"
> & {
  /** After a turn ends, send the oldest queued message for that session. */
  drainQueue: (key: string) => void;
  /** Between two rounds of a goal: the queued messages go along. */
  deliverToGoal: (key: string) => void;
  /** Flag a finished background session for the sidebar's unseen dot. */
  markUnseenIfBackground: (key: string) => void;
} {
  const { set, get, loadHistoryPage, subscribe } = deps;
  // A replacement turn can reset the session's shared interrupted flag.
  // Keep cancellation attached to the send waiting on hooks or its ACK.
  const pendingSends = new Map<string, { cancelled: boolean; runId: string }>();

  /** 一段会话的全部历史（换引擎接着聊要把整段交过去）：已经整段读进来的直接用，否则按页读完，
   *  最多读 HANDOFF_HISTORY_MAX_MESSAGES 条。读不到时退回已经读进来的部分。 */
  async function wholeHistory(source: SessionLink["source"]): Promise<Message[]> {
    const key = sessionKey(source.engine, source.sessionId, source.workspacePath);
    const cached = get().bySession[key];
    if (cached && cached.messages.length > 0 && !cached.nextBefore) return cached.messages;
    try {
      const pages: Message[][] = [];
      let before: number | null | undefined = undefined;
      let total = 0;
      do {
        const page = await loadHistoryPage(source.engine, source.sessionId, source.workspacePath, 500, before);
        pages.push(page.messages);
        total += page.messages.length;
        before = page.nextBefore;
        if (page.messages.length === 0) break;
      } while (before != null && total < HANDOFF_HISTORY_MAX_MESSAGES);
      return pages.reverse().flat();
    } catch {
      return cached?.messages ?? [];
    }
  }

  /** 沿着接续关系一直往前，按从早到晚整理前面各段（每段只取切换之前的部分）。没有接续关系时
   *  （startNewChat 的老路径：选了别的引擎再新建）只有原会话一段。 */
  async function collectHandoffSegments(
    tab: ActiveSession,
    pendingSwitch: NonNullable<ChatStore["pendingRuntimeSwitch"]>,
  ): Promise<HandoffSegment[]> {
    const links = get().sessionLinks ?? {};
    const chain: Array<{ source: SessionLink["source"]; cutAt: number | null }> = [];
    let link: SessionLink | undefined = links[sessionKey(tab.engine, tab.sessionId, tab.workspacePath)];
    const seen = new Set<string>();
    while (link && chain.length < HANDOFF_MAX_SEGMENTS) {
      const key = sourceKeyOf(link);
      if (seen.has(key)) break;
      seen.add(key);
      chain.unshift({ source: link.source, cutAt: link.cutAt });
      link = links[key];
    }
    if (chain.length === 0 && pendingSwitch.sourceSessionId) {
      chain.push({
        source: {
          engine: pendingSwitch.sourceEngine,
          sessionId: pendingSwitch.sourceSessionId,
          workspacePath: pendingSwitch.workspacePath,
        },
        cutAt: null,
      });
    }
    const segments: HandoffSegment[] = [];
    for (const { source, cutAt } of chain) {
      const messages = await wholeHistory(source);
      segments.push({
        engine: source.engine,
        messages: cutAt === null ? messages : messagesBeforeCut(messages, cutAt),
      });
    }
    return segments;
  }

  /** 换引擎接着聊的第一条消息：整理前面整段，写前文记录文件（只给本机工作区的 Claude Code /
   *  Codex），返回隐藏背景。读不到、写不了都降级为只带背景，不挡发送。 */
  async function prepareHandoff(
    tab: ActiveSession,
    pendingSwitch: NonNullable<ChatStore["pendingRuntimeSwitch"]>,
  ): Promise<string> {
    const segments = await collectHandoffSegments(tab, pendingSwitch);
    if (!hasHandoffContent(segments)) return "";
    let transcriptPath: string | null = null;
    if (
      HANDOFF_FILE_ENGINES.has(tab.engine) &&
      !isRemoteWorkspace(get().workspaces, tab.workspacePath)
    ) {
      const transcript = buildHandoffTranscript(segments, {
        workspacePath: tab.workspacePath,
        generatedAt: new Date(),
      });
      const id = newId();
      try {
        transcriptPath = await ipc.writeHandoffTranscript(id, transcript);
        // 记下文件 id：这个对话删除时一起删（sessions.ts 的 deleteSession）。
        const key = sessionKey(tab.engine, tab.sessionId, tab.workspacePath);
        set((s) => {
          const current = s.sessionLinks?.[key];
          if (!current) return {};
          const sessionLinks = withSessionLink(s.sessionLinks, key, { ...current, handoffId: id });
          persistSessionLinks(sessionLinks);
          return { sessionLinks };
        });
      } catch {
        transcriptPath = null;
      }
    }
    return buildHandoffContext(segments, { targetEngine: tab.engine, transcriptPath });
  }

  /** Tools of the pinned bot this send can mount. 记忆工具每次发送都要重新挂载
   *  （每次发送都是一个新进程）；冻结的只是提示词。能挂的条件：选中了自定义 Bot、
   *  它开着记忆、这个引擎支持 MCP。 */
  function memoryBotFor(tab: ActiveSession, selectedBot: SelectedBot | null) {
    const pinnedBot = selectedBot ? botById(selectedBot.id) : null;
    return pinnedBot !== null &&
      pinnedBot.memory.enabled !== false &&
      engineSupportsMemory(get().engines, tab.engine)
      ? pinnedBot
      : null;
  }

  /** Assemble the pinned bot's prompt for its first message here, and freeze
   *  it. A bot that is gone is unpinned, and `error` says so. */
  async function assembleBotBlock(
    tab: ActiveSession,
    selectedBot: SelectedBot,
  ): Promise<{ block: string } | { error: string }> {
    let block: string;
    if (selectedBot.source === "builtIn") {
      // Built-in picks store no prompt: resolve the current catalog prompt
      // at send time. A since-disabled catalog entry fails the resolve —
      // drop the stale pin, surface the session error banner, and still
      // send the bare text.
      try {
        const resolved = await ipc.resolveEnabledBuiltInAgent(selectedBot.id);
        block = buildBotBlock({
          name: resolved.name,
          icon: resolved.icon ?? undefined,
          body: assembleBotPrompt({
            bot: builtInBotShell(resolved.name, resolved.prompt),
          }).text,
        });
      } catch {
        clearSelectedBot(tab.workspacePath, tab.sessionId);
        return { error: i18n.t("chat.agentUnavailable") };
      }
    } else {
      const bot = botById(selectedBot.id);
      if (!bot) {
        // The bot was deleted between picking and sending. Say so instead
        // of silently sending a bare prompt the user did not ask for.
        clearSelectedBot(tab.workspacePath, tab.sessionId);
        return { error: i18n.t("chat.botUnavailable") };
      }
      block = await buildBotPromptBlock(bot, {
        memoryToolAvailable: memoryBotFor(tab, selectedBot) !== null,
      });
    }
    freezeSelectedBotBlock(tab.workspacePath, tab.sessionId, block);
    return { block };
  }

  /**
   * Send a prompt to a specific tab. Unlike the public `send` action this is
   * not bound to the active session, so the queue can drain on a background
   * tab after its turn finishes there.
   */
  async function sendPrompt(
    tab: ActiveSession,
    prompt: string,
    images: string[],
    options?: SendOptions,
  ) {
    if (!prompt.trim() && images.length === 0) return;
    // A pinned bot's assembled prompt rides along as a tail block the
    // transcript keeps (the bubble strips it back out for display). Slash
    // prompts ("/compact") never get it, and a re-sent committed message
    // already carries its block, so re-injecting would duplicate it.
    //
    // The block is frozen on first send: the rest of this session reuses that
    // exact text, so editing the bot mid-conversation cannot change a prompt
    // the model has already been primed with (and the prefix cache holds).
    //
    // `/goal …` starts or continues a goal. That is a request to Codex, not a
    // text, so whatever a message would have carried travels beside it.
    const goal = options?.nativeCompact ? null : (options?.goal ?? goalRunOf(prompt, tab));
    const selectedBot = getSelectedBot(tab.workspacePath, tab.sessionId);
    const memoryBot = memoryBotFor(tab, selectedBot);
    // Built-in resolve failures are re-flagged after the optimistic-turn
    // patch below (which resets `error` for the new turn).
    let agentResolveError: string | null = null;
    let botBlock: string | null = null;
    if (selectedBot && (goal || !prompt.startsWith("/")) && !hasAgentBlock(prompt)) {
      const resolved = selectedBot.block
        ? { block: selectedBot.block }
        : await assembleBotBlock(tab, selectedBot);
      if ("error" in resolved) agentResolveError = resolved.error;
      else botBlock = resolved.block;
    }
    if (botBlock && !goal) prompt += `\n\n${botBlock}`;
    const engine = tab.engine;
    const key = sessionKey(engine, tab.sessionId, tab.workspacePath);
    if (options?.onStarted && tab.sessionId && (get().streamingByKey[key] || get().bySession[key]?.loading)) {
      throw new Error("session_busy: the session is already running or loading");
    }
    // Computer use asks for the driver; a web-access client or an engine
    // without an MCP-mount path would run the prompt text-only while the user
    // believes the machine is under agent control. Refuse loudly instead of
    // downgrading silently.
    const cuaRefusal = options?.computerUse
      ? computerUseRefusalKey(get().engines, engine)
      : null;
    if (cuaRefusal) {
      patchSession(set, key, { error: i18n.t(cuaRefusal) });
      return;
    }
    // The composer asks this before it clears the draft; a queued goal meets
    // whatever changed since.
    const goalRefused =
      goal &&
      goalRefusal(goal, tab, {
        images: images.length,
        engines: get().engines,
        permission: get().permission,
      });
    if (goalRefused) {
      patchSession(set, key, { error: goalRefused });
      return;
    }
    // 让 Agent 使用浏览器: read from the conversation's toggle at send time,
    // so queued and re-sent messages follow the current setting. Same rule as
    // computer use: refuse rather than run a turn without the browser the
    // user turned on. Native compaction is housekeeping, never a browser turn.
    const browserTab = options?.nativeCompact ? null : agentBrowserTabFor(key);
    const browserRefusal = browserTab ? agentBrowserRefusalKey(get().engines, engine) : null;
    if (browserRefusal) {
      patchSession(set, key, { error: i18n.t(browserRefusal) });
      return;
    }
    // Resolve BEFORE the optimistic rows land: the patch below writes
    // requestedModel, and a resolver reading it afterwards would see its own
    // write instead of the session's own record.
    // The session's own model, not the engine default: continuing a
    // conversation keeps running the model that conversation uses. Only the
    // request side is read here — what the engine reported running is response
    // evidence and must never become the next `--model` (#1554).
    const model =
      resolveLaunchModel(tab, get().bySession[key], get().models[engine]) ||
      null;
    // Remember what this session runs, spelled as the picker spells it: the
    // engine's own transcript keeps only the bare model name, so this record
    // is what a restart or another client reads back (see
    // ipc.rememberSessionModel). A brand-new session has no id yet — its
    // `session` event carries the model instead.
    if (model) {
      if (tab.sessionId) {
        void ipc
          .rememberSessionModel(engine, tab.sessionId, model)
          .catch(() => {});
      } else {
        rememberModelForRun(key, model);
      }
    }
    const effort =
      resolveSessionEffort(tab, get().bySession[key], get().efforts[engine]) ??
      null;
    // Remember the level the way the model is remembered: the picker follows
    // the session, so a reopened session — here, in another window, or on the
    // phone — keeps running the level it ran instead of the engine default.
    if (effort) {
      if (tab.sessionId) {
        void ipc
          .rememberSessionEffort?.(engine, tab.sessionId, effort)
          ?.catch(() => {});
      } else {
        rememberEffortForRun(key, effort);
      }
    }
    // 只有会话自己选过的渠道（输入框的渠道选择器）才固定下来。没选过的会话每次发送都跟随引擎的当前渠道：
    // 以前把当时的引擎默认值也记成了这个会话的渠道，引擎还没有渠道时记成「官方配置」，之后用户登录 ccpl、
    // 切了当前渠道，这些会话照样走官方配置，本机没登录就报 "Not logged in"。providerId 传 null 时由后端取当前渠道。
    const provider =
      resolveSessionProvider(tab, get().bySession[key]) ?? null;
    if (provider) {
      if (tab.sessionId) {
        void ipc
          .rememberSessionProvider?.(engine, tab.sessionId, provider)
          ?.catch(() => {});
      } else {
        rememberProviderForRun(key, provider);
      }
    }
    // Optimistic user message.
    const workspace = workspaceMetadata(get().workspaces, tab.workspacePath);
    const hookRunId = newId();
    const previousSend = pendingSends.get(key);
    if (previousSend) previousSend.cancelled = true;
    const pendingSend = { cancelled: false, runId: hookRunId };
    pendingSends.set(key, pendingSend);
    // Until the host acknowledges the send, it does not know this run, and a
    // refresh must not read an empty liveRuns answer as "the turn is gone".
    const releaseUnacked = trackUnackedSend(key, hookRunId);
    // Optimistic user message, right away: the hooks below can take up to
    // their timeout, and the turn must be visible (and stoppable) meanwhile.
    forgetNextPrompt(key);
    set((s) => ({
      streamingByKey: setStreamingFlag(s.streamingByKey, key, true),
    }));
    appendCommittedRows(
      set,
      key,
      [
        {
          role: "user",
          text: prompt,
          ts: new Date().toISOString(),
          images: images.length ? [...images] : undefined,
        },
      ],
      {
        streaming: true,
        error: null,
        interrupted: false,
        turnStartedAt: Date.now(),
        activeModel: model,
        // The launch record: this is what the next send starts from.
        requestedModel: model,
        activeEffort: effort,
        activeProvider: provider,
        // 电脑操控 is per-send opt-in (never sticky: a later ordinary
        // message must not silently regain machine control). The record only
        // feeds resendLastUser, which repeats this very message.
        activeComputerUse: options?.computerUse === true,
        // The tail indicator counts this reply, not the one before it.
        turnUsage: null,
        // The check belongs to this run: the launch event reopens it.
        responseCheck: null,
      },
    );
    // A pending switch prepares its handoff in beforeSwitch, which must run
    // before the turn's contributions are collected so the first target turn
    // carries the handoff (and not the second one).
    const pendingSwitch = get().pendingRuntimeSwitch;
    let switchEvent: RuntimeSwitchEvent | null = null;
    if (
      pendingSwitch &&
      pendingSwitch.targetEngine === engine &&
      pendingSwitch.workspacePath === tab.workspacePath
    ) {
      switchEvent = {
        switchId: hookRunId,
        sourceEngine: pendingSwitch.sourceEngine,
        targetEngine: pendingSwitch.targetEngine,
        sourceSessionId: pendingSwitch.sourceSessionId,
        targetSessionId: tab.sessionId,
        workspace,
        occurredAt: new Date().toISOString(),
      };
      await runBeforeSwitch(switchEvent);
      if (pendingSend.cancelled) {
        releaseUnacked();
        return;
      }
    }
    const scope = sessionContributionScope(engine, tab.sessionId, tab.workspacePath);
    const beforeTurn = await collectBeforeTurnContributions({
      runId: hookRunId,
      turnId: hookRunId,
      engine,
      sessionId: tab.sessionId,
      workspace,
      occurredAt: new Date().toISOString(),
    });
    if (pendingSend.cancelled) {
      releaseUnacked();
      return;
    }
    // Retire old owners and withdraw their native-history instructions once.
    const prepared = prepareSessionContributions(
      get().sessionContributions,
      scope,
      beforeTurn.promptContributions,
      tab.sessionId !== null,
    );
    if (prepared.next) set({ sessionContributions: prepared.next });
    let promptContributions = prepared.promptContributions;
    // 换引擎接着聊的第一条：带上前面整段（见 engine-handoff.ts）。
    if (switchEvent && pendingSwitch) {
      const context = await prepareHandoff(tab, pendingSwitch);
      if (pendingSend.cancelled) {
        releaseUnacked();
        return;
      }
      if (context) promptContributions = [...promptContributions, handoffContribution(context)];
    }
    if (goal && botBlock) {
      promptContributions = [
        ...promptContributions,
        {
          id: "ccgui:bot",
          content: botBlock,
          placement: "request-tail",
          visibility: "internal",
          persistence: "turn",
        },
      ];
    }
    // Register the run lifecycle BEFORE the send: a fast engine's
    // session/delta/done events may outrun the send result, and unregistered
    // events would lose their runtime and afterTurn delivery.
    const settleLaunch = registerPendingRunLifecycle(hookRunId, {
      turnId: hookRunId,
      engine,
      sessionId: tab.sessionId,
      workspace,
      captures: beforeTurn.internalMessageCaptures.filter(isInternalMessageCaptureActive),
    });
    // Refresh independently: a slow history read must not delay sending or Stop.
    void get().refreshSessionUsage(key);
    // Stop and early events must address the same lifecycle registered above.
    const requestedRunId = hookRunId;
    void reapOrphanedRuns(set, routeRun(requestedRunId, key));
    if (agentResolveError) {
      patchSession(set, key, { error: agentResolveError });
    }
    if (options?.computerUse) {
      // Arm the global Esc-to-stop for this run: the escape hatch out of a
      // machine-driving turn. Disarmed when the turn settles (onDone / a
      // failed spawn), so the system-wide hotkey never outlives the run.
      void ipc.computerUseSetActive?.(true)?.catch(() => {});
    }
    try {
      // Read-only launch observation, after the lifecycle registration so a
      // fast engine's events cannot precede it, and before the send so the
      // hook sees the turn start rather than its result. Same turnId as
      // beforeTurn/afterTurn.
      dispatchTurnStarted({
        runId: hookRunId,
        turnId: hookRunId,
        engine,
        sessionId: tab.sessionId,
        workspace,
        occurredAt: new Date().toISOString(),
      });
      // Bring the browser into view when the agent of the conversation the
      // user is looking at gets it; a background send leaves the panel alone.
      const activeTab = get().active;
      if (
        browserTab &&
        activeTab &&
        sessionKey(activeTab.engine, activeTab.sessionId, activeTab.workspacePath) === key
      ) {
        requestPanelTab(AGENT_BROWSER_PANEL_TAB, { minWidth: AGENT_BROWSER_PANEL_MIN_WIDTH });
      }
      const result = await ipc.sendMessage({
        runId: requestedRunId,
        engine,
        workspacePath: tab.workspacePath,
        sessionId: tab.sessionId,
        prompt,
        promptContributions,
        nativeCompact: options?.nativeCompact === true,
        ...(goal ? { goal } : {}),
        imagePaths: images.length ? images : null,
        model,
        effort,
        permission: effectivePermission(
          get().engines,
          engine,
          get().permission,
        ),
        providerId: provider,
        computerUse: options?.computerUse === true,
        memoryBot: memoryBot?.id ?? null,
        browserTab,
      });
      confirmPromptContributions(promptContributions);
      if (switchEvent) {
        set((s) => ({
          pendingRuntimeSwitch:
            s.pendingRuntimeSwitch === pendingSwitch ? null : s.pendingRuntimeSwitch,
        }));
        dispatchAfterSwitch({ ...switchEvent, occurredAt: new Date().toISOString() });
      }
      // Rekey the pre-registered lifecycle to the real run id (a no-op when an
      // early event already bound it) and adopt the native session id.
      bindRunLifecycle(hookRunId, result.runId, result.sessionId ?? tab.sessionId);
      settleLaunch(result.sessionId ?? tab.sessionId);
      // Older backends choose their own id. Retire the provisional route.
      if (result.runId !== requestedRunId) {
        runRouting.delete(requestedRunId);
        untrackRun(requestedRunId);
      }
      // 宿主能力（插件轮次）靠这个钩子在 spawn 成功后拿到轮次身份；
      // 聊天发送不传，行为不变。
      pendingSend.runId = result.runId;
      options?.onStarted?.({ runId: result.runId, sessionId: result.sessionId ?? null });
      // A whole turn can finish while invoke is still pending. Its session
      // event has then moved the state and done has removed the routing entry.
      const knownKey = runRouting.get(result.runId) ?? Object.keys(get().bySession).find(
        (candidate) => get().bySession[candidate]?.settledRunIds?.includes(result.runId),
      );
      const settled = knownKey && get().bySession[knownKey]?.settledRunIds?.includes(result.runId);
      // A turn that settled while invoke was pending still needs the adoption
      // when its session announcement never arrived (an older backend, or a
      // done that carried the id silently): without it the tab stays pending
      // forever and no one clears its streaming flag. If onSession already
      // migrated the state, bySession[key] is gone and this stays a no-op.
      const stillPending = get().bySession[key] !== undefined;
      if (result.sessionId && !tab.sessionId
          && (!settled || (knownKey && get().bySession[knownKey]?.interrupted) || stillPending)) {
        // Preassigned native id (grok): adopt immediately.
        migrateSelectedBot(tab.workspacePath, result.sessionId);
        const newKey = sessionKey(
          engine,
          result.sessionId,
          tab.workspacePath,
        );
        adoptNativeContributions(set, engine, tab.workspacePath, result.sessionId);
        if (model) {
          void ipc
            .rememberSessionModel?.(engine, result.sessionId, model)
            ?.catch(() => {});
        }
        if (effort) {
          void ipc
            .rememberSessionEffort?.(engine, result.sessionId, effort)
            ?.catch(() => {});
        }
        if (provider) {
          void ipc
            .rememberSessionProvider?.(engine, result.sessionId, provider)
            ?.catch(() => {});
        }
        void reapOrphanedRuns(set, routeRun(result.runId, newKey));
        // Whether this set is the one that hands the active tab its native
        // id: when the session event beat this response, onSession already
        // adopted it and announced the activation.
        const before = get().active;
        const activeWasPending =
          before?.engine === engine &&
          before.sessionId === null &&
          before.workspacePath === tab.workspacePath;
        set((s) => {
          const bySession = { ...s.bySession };
          if (bySession[key]) {
            bySession[newKey] = bySession[key];
            if (newKey !== key) delete bySession[key];
          }
          // Stamp only the tab that owns this run; blanketing every pending
          // tab of this engine+workspace would create duplicate session tabs.
          let stamped = false;
          const openTabs = dedupeTabs(
            s.openTabs.map((t) => {
              if (
                stamped ||
                t.engine !== engine ||
                t.sessionId !== null ||
                t.workspacePath !== tab.workspacePath
              ) {
                return t;
              }
              stamped = true;
              return { ...t, sessionId: result.sessionId, effort: undefined };
            }),
          );
          // Only the active tab adopts the native id on `active`; a
          // background drain leaves the user's current tab untouched.
          const active =
            s.active &&
            s.active.engine === engine &&
            s.active.sessionId === null &&
            s.active.workspacePath === tab.workspacePath
              ? { ...s.active, sessionId: result.sessionId, effort: undefined }
              : s.active;
          // The draft typed while the CLI was starting follows the tab to the
          // native key: the composer reads the native key afterwards, so a
          // draft left under `new:` would read back as "" and wipe the field.
          const drafts = { ...s.drafts };
          if (newKey !== key && drafts[key] !== undefined) {
            if (drafts[newKey] === undefined) drafts[newKey] = drafts[key];
            delete drafts[key];
          }
          // Un-sent attachments ride along too (see the draft note above):
          // a picture attached before the CLI assigned the session id is
          // still waiting in the composer of THIS conversation — or still
          // being saved, which the recorded move redirects. Only when this
          // set is the migration: if the session event beat this response,
          // onSession already moved them, and recording the move again would
          // pull a picture pasted since into the next new chat (same key)
          // over to this session.
          const attachments =
            s.bySession[key] !== undefined ? moveComposerState(s, key, newKey) : {};
          // 换引擎接着聊的关系跟着这个标签页改到原生键（只在这次认领了待发标签页时）。
          const pendingKey = sessionKey(engine, null, tab.workspacePath);
          const sessionLinks =
            stamped && s.sessionLinks?.[pendingKey]
              ? migrateSessionLink(s.sessionLinks, pendingKey, newKey)
              : s.sessionLinks;
          if (sessionLinks !== s.sessionLinks) persistSessionLinks(sessionLinks);
          return {
            bySession,
            openTabs,
            active,
            drafts,
            ...attachments,
            ...(sessionLinks !== s.sessionLinks ? { sessionLinks } : {}),
            streamingByKey: moveStreamingFlag(s.streamingByKey, key, newKey),
            retryingByKey: moveRetryingFlag(s.retryingByKey, key, newKey),
          };
        });
        persistTabs(get().openTabs, get().active);
        // The adopting tab may be the active one: its sessionId just went
        // null → native id, so the retained activation (emitted when the
        // pending tab was focused) is stale and can never be repaired by
        // emitSessionSelectionChanged, which matches on engine+sessionId.
        // Re-emit with the current selection.
        const adoptedActive = get().active;
        if (
          activeWasPending &&
          adoptedActive?.engine === engine &&
          adoptedActive.sessionId === result.sessionId &&
          adoptedActive.workspacePath === tab.workspacePath
        ) {
          emitSessionActivated(
            engine,
            result.sessionId,
            sessionSelection(get(), engine, result.sessionId, tab.workspacePath),
          );
        }
        // Sidebar row + tab title pick the new session up immediately
        // instead of waiting for the post-turn rescan.
        upsertSessionMetaInto(
          set,
          optimisticMeta(
            engine,
            result.sessionId,
            tab.workspacePath,
            firstLineTitle(prompt),
          ),
        );
        const createdTab = { ...tab, sessionId: result.sessionId };
        const createdKey = sessionKey(engine, result.sessionId, tab.workspacePath);
        if (!get().createdSessionKeys[createdKey]) {
          set((s) => ({
            createdSessionKeys: { ...s.createdSessionKeys, [createdKey]: true },
          }));
          dispatchSessionCreated(sessionLifecycleBase(get, createdTab));
        }
      } else if (!runRouting.has(result.runId) && !settled && get().bySession[key]) {
        // The engine can announce its session id while the invoke is in
        // flight; onSession rekeys the run to the native key then, and
        // routing it back to the pre-send key would strand the live turn
        // there while the tab renders the native key. If the pending state
        // is already gone the turn migrated (and possibly settled): routing
        // the id back would resurrect a dead pending key on the next event.
        void reapOrphanedRuns(set, routeRun(result.runId, key));
      }
      replayBufferedEngineEvents(result.runId, {
        set,
        get,
        drainQueue,
        markUnseenIfBackground,
        upsertSessionMeta: (meta) => upsertSessionMetaInto(set, meta),
        refreshSessionUsage: (sessionKey) => get().refreshSessionUsage(sessionKey),
      });
      // Stop can precede native spawn while invoke is still in flight; retry
      // the interrupt now that the backend has registered the child.
      // Session adoption may have moved the state, so read the live key.
      const liveKey = runRouting.get(result.runId) ?? knownKey ?? (
        result.sessionId && !tab.sessionId
          ? sessionKey(engine, result.sessionId, tab.workspacePath)
          : key);
      if (pendingSend.cancelled || get().bySession[liveKey]?.interrupted) {
        finishRunLifecycle(result.runId, "cancelled");
        patchSession(set, liveKey, { settledRunIds: rememberSettledRun(get().bySession[liveKey], result.runId) });
        runRouting.delete(result.runId);
        untrackRun(result.runId);
        dropRunUsage(result.runId);
        // A replacement may already own the same native session. Only the
        // immutable run id belongs to this late acknowledgement.
        await ipc.interruptSession(result.runId).catch(() => false);
      }
    } catch (error) {
      finishRunLifecycle(hookRunId, "failed", String(error));
      settleLaunch();
      const failedKey = runRouting.get(requestedRunId) ?? key;
      runRouting.delete(requestedRunId);
      untrackRun(requestedRunId);
      dropRunUsage(requestedRunId);
      if (options?.computerUse) {
        void ipc.computerUseSetActive?.(false)?.catch(() => {});
      }
      set((s) => ({
        streamingByKey: setStreamingFlag(s.streamingByKey, failedKey, false),
      }));
      patchSession(set, failedKey, {
        error: goalErrorText(String(error)) ?? String(error),
        streaming: false,
        turnStartedAt: null,
      });
      // The send never became a turn, so no engine event will report one:
      // without this the rest of the queue waits for a settle that is not
      // coming. Each drain consumes one item, so a run of failures empties
      // the queue instead of looping.
      void get().refreshSessionUsage(failedKey);
      if (!get().bySession[failedKey]?.interrupted) drainQueue(failedKey);
    } finally {
      releaseUnacked();
      if (pendingSends.get(key) === pendingSend) pendingSends.delete(key);
    }
  }

  /** Flag a finished background session as unseen so the sidebar shows the
   * green dot until the user opens it; the watched active tab never flags. */
  function markUnseenIfBackground(key: string) {
    const active = get().active;
    const activeKey = active
      ? sessionKey(active.engine, active.sessionId, active.workspacePath)
      : null;
    if (key === activeKey) return;
    set((s) => (s.unseen[key] ? {} : { unseen: { ...s.unseen, [key]: true } }));
  }

  /** After a turn ends, send the oldest queued message for that session. */
  function drainQueue(key: string) {
    const s = get();
    const session = s.bySession[key];
    if (!session || session.streaming || session.queue.length === 0) return;
    const tab = s.openTabs.find(
      (t) => sessionKey(t.engine, t.sessionId, t.workspacePath) === key,
    );
    if (!tab) return;
    const [head, ...rest] = session.queue;
    set((prev) => ({
      bySession: {
        ...prev.bySession,
        [key]: { ...(prev.bySession[key] ?? EMPTY_SESSION), queue: rest },
      },
    }));
    void sendPrompt(tab, head.text, head.images, {
      computerUse: head.computerUse,
      goal: head.goal,
    });
  }

  function replaceQueue(key: string, change: (queue: QueuedMessage[]) => QueuedMessage[]) {
    set((s) => {
      const prev = s.bySession[key] ?? EMPTY_SESSION;
      return { bySession: { ...s.bySession, [key]: { ...prev, queue: change(prev.queue) } } };
    });
  }

  /** The conversation whose goal in progress can take this message. Null = it
   *  waits for the run to end like any other: computer use is mounted at
   *  launch, and a `/goal …` is no message. */
  function goalTaking(key: string, item: QueuedMessage) {
    if (item.computerUse || item.goal || !goalInProgress(key)) return null;
    const tab = get().openTabs.find(
      (t) => sessionKey(t.engine, t.sessionId, t.workspacePath) === key,
    );
    return tab?.sessionId ? { ...tab, sessionId: tab.sessionId } : null;
  }

  /** Give one queued message to the goal in progress: Codex adds it to the
   *  turn that runs, or to the next one, and goes on. */
  async function tellGoal(
    key: string,
    tab: ActiveSession & { sessionId: string },
    item: QueuedMessage,
  ): Promise<boolean> {
    // Out of the queue first: the run may end, and drain it, meanwhile.
    replaceQueue(key, (queue) => queue.filter((entry) => entry.id !== item.id));
    try {
      const selectedBot = getSelectedBot(tab.workspacePath, tab.sessionId);
      const bot =
        selectedBot?.block !== undefined
          ? { block: selectedBot.block }
          : selectedBot && (await assembleBotBlock(tab, selectedBot));
      const text = bot && "block" in bot ? `${item.text}\n\n${bot.block}` : item.text;
      await ipc.tellCodexGoal(
        tab.sessionId,
        tab.workspacePath,
        text,
        item.images.length ? item.images : null,
      );
      insertUserRow(set, key, text, item.images);
      return true;
    } catch (error) {
      replaceQueue(key, (queue) => [item, ...queue]);
      const message = String(error);
      if (!get().streamingByKey[key]) drainQueue(key);
      // Gone = the run just ended; its own report drains the queue.
      else if (!message.startsWith("CCGUI_GOAL_GONE")) patchSession(set, key, { error: message });
      return false;
    }
  }

  const delivering = new Set<string>();
  /** Everything typed during a round goes along with the next one, in order. */
  async function deliverToGoal(key: string) {
    if (delivering.has(key)) return;
    delivering.add(key);
    try {
      for (;;) {
        const head = get().bySession[key]?.queue[0];
        const tab = head && goalTaking(key, head);
        if (!tab || !(await tellGoal(key, tab, head))) return;
      }
    } finally {
      delivering.delete(key);
    }
  }

  function settleInterruptedSession(key: string) {
    // Settle locally FIRST: the killed run's done event can arrive while
    // the kill IPCs below are still in flight, and onDone drains the queue
    // whenever interrupted is still false — that would fire the next
    // queued message right after the user pressed stop.
    const pending = drainPending(key);
    set((s) => {
      const cur = s.bySession[key] ?? EMPTY_SESSION;
      const messages = settleLiveRows(
        pending
          ? applyStreamParts(cur.messages, pending.parts, pending.model)
          : cur.messages,
      );
      return {
        bySession: {
          ...s.bySession,
          [key]: {
            ...cur,
            messages: cancelPendingQuestions(messages),
            streaming: false,
            interrupted: true,
            turnStartedAt: null,
            retry: null,
          },
        },
        streamingByKey: setStreamingFlag(s.streamingByKey, key, false),
        retryingByKey: setRetryingFlag(s.retryingByKey, key, false),
      };
    });
  }

  function settleInterruptedRun(key: string, runId: string) {
    finishRunLifecycle(runId, "cancelled");
    patchSession(set, key, {
      settledRunIds: rememberSettledRun(get().bySession[key], runId),
    });
    runRouting.delete(runId);
    untrackRun(runId);
    dropRunUsage(runId);
  }

  async function interruptOwnedRun(runId: string) {
    if (!runRouting.has(runId)) return;
    if (interruptingRunTerminals.has(runId)) throw new Error("run_stop_pending");
    const stoppedKey = runRouting.get(runId);
    if (stoppedKey) cancelRefreshCheck(stoppedKey);
    const terminals: ChatEngineEvent[] = [];
    interruptingRunTerminals.set(runId, terminals);
    try {
      let stopped: boolean;
      try {
        stopped = await ipc.interruptSession(runId);
      } catch (error) {
        if (!terminals.length) throw error;
        stopped = false;
      }
      if (!stopped && !terminals.length) throw new Error("run_stop_failed");
      const key = runRouting.get(runId);
      if (!key) return;
      const pending = pendingSends.get(key);
      const shared = (pending && pending.runId !== runId)
        || [...runRouting].some(([other, route]) => other !== runId && route === key);
      if (!shared) settleInterruptedSession(key);
      else {
        const messages = get().bySession[key]?.messages;
        if (messages) patchSession(set, key, { messages: cancelPendingQuestions(messages, [runId]) });
      }
      settleInterruptedRun(key, runId);
      if (!shared) void get().refreshSessionUsage(key);
    } finally {
      interruptingRunTerminals.delete(runId);
      if (terminals.length) {
        handleEngineEvents(terminals, {
          set,
          get,
          drainQueue,
          markUnseenIfBackground,
          upsertSessionMeta: (meta) => upsertSessionMetaInto(set, meta),
          refreshSessionUsage: (key) => get().refreshSessionUsage(key),
        });
      }
    }
  }

  /** 按会话 key 中断：公共 `interrupt(target)` 与队列「立即发送」共用。
   *  key 而不是会话对象，是因为后台会话的排队项只有 key。 */
  async function interruptByKey(key: string) {
    cancelRefreshCheck(key);
    // An in-flight send is awaiting plugin beforeTurn hooks: mark it cancelled
    // so its late launch does not start a run the user already stopped.
    const pendingSend = pendingSends.get(key);
    if (pendingSend) {
      pendingSend.cancelled = true;
      pendingSends.delete(key);
    }
    // 停止范围在等待 IPC 前固定，后发轮次不在这次请求内。
    const deadRunIds: string[] = [];
    for (const [runId, routed] of runRouting) {
      if (routed === key) deadRunIds.push(runId);
    }
    for (const runId of deadRunIds) stoppingRuns.add(runId);
    settleInterruptedSession(key);
    // Registry is keyed by native session id once known; before that the
    // run id routes. Try both.
    const sessionId = key.includes("/") ? key.slice(key.indexOf("/") + 1) : "";
    if (sessionId && !key.startsWith("new:"))
      await ipc.interruptSession(sessionId).catch(() => false);
    // Independent kills, one IPC call per routed run — fired together.
    await Promise.all(
      deadRunIds.map((runId) => ipc.interruptSession(runId).catch(() => false)),
    );
    // The runs are dead: drop their routing and usage entries so the maps
    // cannot grow forever. (A late done event would also remove them.)
    for (const runId of deadRunIds) {
      // Plugins observing this turn must receive its cancelled terminal state;
      // without it a registered lifecycle never settles.
      stoppingRuns.delete(runId);
      settleInterruptedRun(key, runId);
    }
    // Refresh without holding Stop: the read can take three loads with
    // backoff, and Stop must complete immediately (every other caller
    // fires and forgets).
    void get().refreshSessionUsage(key);
  }

  return {
    drainQueue,
    deliverToGoal: (key) => void deliverToGoal(key),
    markUnseenIfBackground,

    send: async (prompt, images, options, target) => {
      const session = target === undefined ? get().active : target;
      if (session) await sendPrompt(session, prompt, images, options);
    },

    respondToGrant: async (key, seq, accept) => {
      const message = get().bySession[key]?.messages.find((m) => m.seq === seq);
      if (!message || message.role !== "grant" || message.grant?.status !== "pending") {
        return;
      }
      if (!accept) {
        patchGrantBySeq(set, key, seq, () => ({ status: "declined" }));
        return;
      }
      const path = message.path;
      if (!path) return;
      try {
        await ipc.grantRoot(path);
        patchGrantBySeq(set, key, seq, (grant) => ({
          ...grant,
          status: "granted",
        }));
      } catch (error) {
        patchSession(set, key, { error: errorText(error) });
      }
    },

    respondToPlanReview: async (key, planId, expectedRevision, decision, feedback) => {
      const row = (get().bySession[key]?.messages ?? []).find(
        (m) =>
          m.planReview?.planId === planId &&
          m.planReview?.revision === expectedRevision,
      );
      const record = row?.planReview;
      // Only an open revision can be decided; anything else (already
      // submitted, settled, unknown) is a stale click the backend CAS would
      // reject anyway.
      if (
        !record ||
        (record.status !== "awaiting_review" && record.status !== "deferred")
      ) {
        return { kind: "error", error: i18n.t("chat.planReviewNotPending") };
      }
      const text = feedback?.trim() || undefined;
      if (decision === "request_changes" && !text) {
        return { kind: "error", error: i18n.t("chat.planReviewFeedbackRequired") };
      }
      if (decision !== "defer" && !record.complete) {
        return { kind: "error", error: i18n.t("chat.planReviewIncomplete") };
      }
      const revertTo = record.status;
      patchPlanReview(set, key, planId, expectedRevision, (cur) => ({
        ...cur,
        status: "submitting",
      }));
      try {
        const outcome = await ipc.respondPlanReview(
          planId,
          expectedRevision,
          decision,
          text,
        );
        // Applied or conflict, the returned record is the backend's truth:
        // a conflict replaces the card with the current state instead of
        // pretending the submit landed.
        patchPlanReview(set, key, planId, expectedRevision, () => outcome.review);
        // A landed decision closes a dock the user reopened from the card.
        if (get().bySession[key]?.planReviewResume === `${planId}:${expectedRevision}`) {
          patchSession(set, key, { planReviewResume: null });
        }
        return outcome.outcome === "applied"
          ? { kind: "applied", record: outcome.review }
          : { kind: "conflict", record: outcome.review };
      } catch (error) {
        // Never fake success: the card returns to its pre-submit status so
        // the user can retry (or the next settled event resolves it).
        patchPlanReview(set, key, planId, expectedRevision, (cur) =>
          cur.status === "submitting" ? { ...cur, status: revertTo } : cur,
        );
        return { kind: "error", error: errorText(error) };
      }
    },

    resumePlanReview: (key, resume) => {
      patchSession(set, key, { planReviewResume: resume });
    },

    respondToToolPermission: async (key, runId, requestId, decision) => {
      const pending = () => get().bySession[key]?.messages.some(({ question }) =>
        question?.permission && question.runId === runId &&
        question.requestId === requestId && question.status === "pending",
      );
      if (!pending()) return;
      // Only the host's settlement confirms a decision, including replies
      // from another window and timeouts while this client was submitting.
      try {
        await ipc.answerQuestion(runId, requestId, decision ? { decision } : null);
      } catch (error) {
        if (pending()) patchSession(set, key, { error: errorText(error) });
      }
    },

    respondToQuestion: async (key, seq, answers) => {
      const message = get().bySession[key]?.messages.find((m) => m.seq === seq);
      const question = message?.question;
      if (
        !message ||
        message.role !== "question" ||
        !question ||
        question.permission ||
        question.status !== "pending"
      ) {
        return;
      }
      // A multi-select round is answered through the CLI's free-form row, whose
      // editor then carries the picked labels: replying to the select frame with
      // a label only toggles the CLI's own set and re-asks the same question.
      const loop = answers
        ? beginAskSubmit(key, seq, answerText(answers))
        : undefined;
      try {
        await ipc.answerQuestion(
          question.runId,
          question.requestId,
          loop ? { [loop.base]: ASK_OTHER_OPTION } : answers,
        );
        patchQuestionByRequestId(set, key, question.requestId, (cur) => ({
          ...cur,
          status: answers ? ("answered" as const) : ("dismissed" as const),
          ...(answers ? { answers } : {}),
        }));
        // Skipping abandons the round: the CLI settles it as cancelled.
        if (!answers) askLoops.delete(key);
      } catch (error) {
        // The answer never reached the process (the run is gone): surface it;
        // a later question_settled event resolves the still-pending card.
        if (loop) revertAskSubmit(key, seq);
        patchSession(set, key, { error: errorText(error) });
      }
    },

    resendLastUser: async (key) => {
      const s = get();
      if (s.streamingByKey[key]) return; // a turn is already running
      const messages = s.bySession[key]?.messages ?? [];
      const lastUser = [...messages].reverse().find((m) => m.role === "user");
      if (!lastUser) return;
      const tab =
        s.openTabs.find(
          (t) => sessionKey(t.engine, t.sessionId, t.workspacePath) === key,
        ) ?? s.active;
      if (!tab) return;
      // The run that failed was working on a goal: it goes on where it was.
      // Its text again would start it over, and a message sent into it would
      // pause it.
      if (goalRanLast(key, s.bySession[key]?.settledRunIds)) {
        await sendPrompt(tab, GOAL_RESUME_TEXT, [], { goal: { action: "resume" } });
        return;
      }
      await sendPrompt(tab, lastUser.text, lastUser.images ?? [], {
        computerUse: s.bySession[key]?.activeComputerUse === true,
      });
    },

    queueMessage: (text, images, options, target) => {
      const session = target === undefined ? get().active : target;
      if (!session || (!text.trim() && images.length === 0)) return;
      const key = sessionKey(
        session.engine,
        session.sessionId,
        session.workspacePath,
      );
      set((s) => {
        const prev = s.bySession[key] ?? EMPTY_SESSION;
        return {
          bySession: {
            ...s.bySession,
            [key]: {
              ...prev,
              queue: [
                ...prev.queue,
                {
                  id: newId(),
                  text,
                  images,
                  queuedAt: Date.now(),
                  computerUse: options?.computerUse === true,
                  ...(options?.goal ? { goal: options.goal } : {}),
                },
              ],
            },
          },
        };
      });
    },

    removeQueued: (id, key) => {
      const targetKey = resolveKey(key, get().active);
      if (!targetKey) return;
      set((s) => {
        const prev = s.bySession[targetKey];
        if (!prev) return {};
        return {
          bySession: {
            ...s.bySession,
            [targetKey]: {
              ...prev,
              queue: prev.queue.filter((item) => item.id !== id),
            },
          },
        };
      });
    },
    /** Reorder one queued message a single step. The card paints newest
     *  first, so "up" walks the row toward the end of the send order (sent
     *  later) and "down" toward the head (sent sooner); a move past either
     *  end is a no-op. */
    moveQueued: (id, direction, key) => {
      const targetKey = resolveKey(key, get().active);
      if (!targetKey) return;
      set((s) => {
        const prev = s.bySession[targetKey];
        if (!prev) return {};
        const index = prev.queue.findIndex((item) => item.id === id);
        if (index < 0) return {};
        const target = direction === "up" ? index + 1 : index - 1;
        if (target < 0 || target >= prev.queue.length) return {};
        const queue = [...prev.queue];
        [queue[index], queue[target]] = [queue[target], queue[index]];
        return {
          bySession: {
            ...s.bySession,
            [targetKey]: { ...prev, queue },
          },
        };
      });
    },
    clearQueue: (key) => {
      const targetKey = resolveKey(key, get().active);
      if (!targetKey) return;
      set((s) => {
        const prev = s.bySession[targetKey];
        if (!prev || prev.queue.length === 0) return {};
        return {
          bySession: {
            ...s.bySession,
            [targetKey]: { ...prev, queue: [] },
          },
        };
      });
    },

    /** Jump the queue with one message. A goal in progress takes it along.
     *  Otherwise an engine takes one prompt at a time,
     *  so "now" means stopping the turn in flight; the row moves to the head
     *  and the stop's own park is lifted, so the exit drain sends this message
     *  instead of waiting the turn out. The rows behind it follow on the next
     *  settle. */
    sendQueuedNow: async (id, key) => {
      const targetKey = resolveKey(key, get().active);
      if (!targetKey) return;
      const session = get().bySession[targetKey];
      const item = session?.queue.find((entry) => entry.id === id);
      if (!item || !session) return;
      const running = session.streaming;
      const goalTab = running ? goalTaking(targetKey, item) : null;
      if (goalTab) {
        await tellGoal(targetKey, goalTab, item);
        return;
      }
      set((s) => {
        const prev = s.bySession[targetKey] ?? EMPTY_SESSION;
        return {
          bySession: {
            ...s.bySession,
            [targetKey]: {
              ...prev,
              queue: [item, ...prev.queue.filter((entry) => entry.id !== id)],
              interrupted: false,
            },
          },
        };
      });
      if (running) await interruptByKey(targetKey);
      drainQueue(targetKey);
    },

    interrupt: async (target, runId) => {
      if (runId !== undefined) return interruptOwnedRun(runId);
      const key = keyOfTarget(target === undefined ? get().active : target, null);
      if (!key) return;
      await interruptByKey(key);
    },

    stopStalledTurn: async (key, notice) => {
      if (!get().bySession[key]?.streaming) return false;
      // The stopped process may still report a shutdown diagnostic (its
      // stderr) once the stop settled: remember the runs this stop covers so
      // that detail goes under the notice instead of replacing it.
      const runIds: string[] = [];
      for (const [runId, routed] of runRouting) {
        if (routed === key) runIds.push(runId);
      }
      rememberStallStop(runIds, notice);
      await interruptByKey(key);
      // After the stop settled: the stopped runs are marked settled by then,
      // so their late done event cannot clear the notice. A diagnostic that
      // landed meanwhile already carries the notice on top. A send clears it.
      if (!get().bySession[key]?.error?.startsWith(notice)) {
        patchSession(set, key, { error: notice });
      }
      return true;
    },

    compactContext: async (key?: string, options?: { trigger?: "manual" | "threshold" }) => {
      const { active, streamingByKey, openTabs } = get();
      const targetKey =
        key ??
        (active
          ? sessionKey(active.engine, active.sessionId, active.workspacePath)
          : "");
      if (!targetKey) return;
      if (streamingByKey[targetKey]) return;
      const targetTab =
        openTabs.find(
          (t) =>
            sessionKey(t.engine, t.sessionId, t.workspacePath) === targetKey,
        ) ?? active;
      if (!targetTab) return;

      // The tail status strip swaps its label for the whole run. `automatic`
      // stays false: this is a /compact turn we own, so the settle path below
      // (and the done/end handlers) clear it. The engine's own mid-turn
      // compaction events are the only producer of automatic: true, and they
      // must not take ownership of this flag. `trigger` records who asked.
      const mine: SessionState["compaction"] = {
        automatic: false,
        startedAt: Date.now(),
        trigger: options?.trigger ?? "manual",
      };
      patchSession(set, targetKey, { compaction: mine });

      // Track the compaction turn completion so callers (and UI) can await it.
      let cleanup: (() => void) | undefined;
      const completionPromise = new Promise<void>((resolve) => {
        let started = false;
        let timeoutId: ReturnType<typeof setTimeout> | null = null;
        const unsub = subscribe(() => {
          const currentStreaming = get().streamingByKey;
          const isStreaming = Boolean(
            currentStreaming[targetKey] ||
              (targetTab.sessionId &&
                currentStreaming[
                  sessionKey(
                    targetTab.engine,
                    targetTab.sessionId,
                    targetTab.workspacePath,
                  )
                ]),
          );
          if (isStreaming) {
            started = true;
            // From here on the turn's own end settles it, however long it
            // takes: 47 of 162 real compactions needed more than two minutes.
            if (timeoutId) clearTimeout(timeoutId);
          } else if (started) {
            done();
          }
        });

        const done = () => {
          if (timeoutId) clearTimeout(timeoutId);
          unsub();
          resolve();
        };

        // Only for a run that never starts: nothing would end the wait.
        timeoutId = setTimeout(done, 120_000);
        cleanup = () => {
          if (timeoutId) clearTimeout(timeoutId);
          unsub();
        };
      });

      try {
        await sendPrompt(targetTab, "/compact", [], { nativeCompact: true });
      } catch (error) {
        cleanup?.();
        patchSession(set, targetKey, { compaction: null });
        throw error;
      }

      await completionPromise;
      // After compaction turn finishes, wait briefly for engine to persist session file,
      // then refresh session usage snapshot.
      await new Promise((r) => setTimeout(r, 400));
      const latestTab =
        get().openTabs.find(
          (t) =>
            sessionKey(t.engine, t.sessionId, t.workspacePath) === targetKey,
        ) ?? get().active;
      const finalKey = latestTab
        ? sessionKey(
            latestTab.engine,
            latestTab.sessionId,
            latestTab.workspacePath,
          )
        : targetKey;
      await get().refreshSessionUsage(finalKey);
      // The settle paths clear the flag as well; this covers a run that never
      // started. Only our own: the next compaction may be running by now.
      if (get().bySession[targetKey]?.compaction === mine) {
        patchSession(set, targetKey, { compaction: null });
      }
    },

    refreshSessionUsage: async (key?: string) => {
      const { active, openTabs } = get();
      const targetKey =
        key ??
        (active
          ? sessionKey(active.engine, active.sessionId, active.workspacePath)
          : "");
      if (!targetKey) return;
      // A background/closed tab must never fall back to the active session.
      const targetTab = openTabs.find(
        (t) => sessionKey(t.engine, t.sessionId, t.workspacePath) === targetKey,
      );
      const slashIdx = targetKey.indexOf("/");
      const engine = targetTab?.engine ?? targetKey.slice(0, slashIdx);
      const sessionId = targetTab?.sessionId ?? targetKey.slice(slashIdx + 1);
      if (targetKey.startsWith("new:") || slashIdx < 1 || !engine || !sessionId) return;
      const before = get().bySession[targetKey];
      if (!before) return;
      const beforeTotal = parseUsage(before.usage)?.total ?? null;

      try {
        // The engine flushes a turn's final usage into the transcript file a
        // moment after the settle event fires, so a read that still shows the
        // pre-turn snapshot is retried briefly instead of leaving the meter
        // stale. A read that resolves *behind* a newer live report is dropped
        // outright — live data wins and the file catches up on a later
        // refresh; patching it back would resurrect the stale totals and drop
        // the live context window.
        //
        // "Newer" is decided by object identity, not by comparing totals: a
        // claude result line carries the turn's *summed* billing (every
        // request of the turn added up), so the settled value is always
        // larger than the file's occupancy snapshot. A magnitude test would
        // therefore read every claude re-read as stale and leave the meter
        // parked on the sum, far past the window it is measured against.
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const page = await loadHistoryPage(
            engine,
            sessionId,
            targetTab?.workspacePath ?? "",
            100,
          );
          const latestUsage =
            [...page.messages].reverse().find((m) => m.usage)?.usage ?? page.latestUsage ?? null;
          if (!latestUsage) return;
          const current = get().bySession[targetKey]?.usage;
          // A report that landed while this read was in flight replaced the
          // usage object; anything else left it untouched (patches spread the
          // session and pass `usage` through by reference).
          if (current !== before.usage) return;
          const latestTotal = parseUsage(latestUsage)?.total ?? null;
          if (beforeTotal !== null && latestTotal === beforeTotal && attempt < 2) {
            const wait = Promise.withResolvers<void>();
            setTimeout(wait.resolve, 300);
            await wait.promise;
            continue;
          }
          // The transcript carries the API's per-message usage and no window;
          // only the live result line reports one. Keep the window already
          // known for this session so the gauge holds its scale.
          patchSession(set, targetKey, {
            usage: mergeUsage(latestUsage, current),
          });
          return;
        }
      } catch (error) {
        console.error("Failed to refresh session usage:", error);
      } finally {
        // Last, so the engine has had the most time to write the turn down.
        void refreshRequestSize(targetKey);
      }
    },
  };
}
