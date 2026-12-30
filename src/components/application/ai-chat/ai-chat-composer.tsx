"use client";

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from "react";
import { useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import GitMerge from "lucide-react/dist/esm/icons/git-merge";
import Globe from "lucide-react/dist/esm/icons/globe";
import {
  Button as AriaButton,
  Dialog as AriaDialog,
  DialogTrigger as AriaDialogTrigger,
  Popover as AriaPopover,
} from "react-aria-components";
import {
  AgentLimitsCard,
  type AgentLimitsCardProps,
  type ContextSegment,
  type UsageLimit,
} from "@/components/application/agent-limits/agent-limits-card";
import { Kbd } from "@/components/base/kbd";
import { Tooltip, TooltipContent } from "@/components/base/tooltip/tooltip";
import { ProjectFolderMenu } from "@/components/application/ai-chat/project-folder-menu";
import {
  BranchMenu,
  type BranchMenuItem,
} from "@/components/application/ai-chat/branch-menu";
import { ComposerResizeHandle } from "@/components/application/ai-chat/composer-resize-handle";
import { ComposerEditable } from "@/components/application/ai-chat/composer-editable";
import { ComposerToolbar } from "@/components/application/ai-chat/composer-toolbar";
import { ComposerPickerMenus } from "@/components/application/ai-chat/composer-picker-menus";
import { SelectedBotChip } from "@/components/application/ai-chat/composer-bot-chip";
import { useComposerPickers } from "@/components/application/ai-chat/use-composer-pickers";
import { useComposerInputHandle } from "@/components/application/ai-chat/use-composer-input-handle";
import { useResizableComposer } from "@/components/application/ai-chat/use-resizable-composer";
import { getProxyQuickToggleAction, type ProxyQuickToggleState } from "@/components/application/ai-chat/proxy-toggle";
import {
  FILE_TAG_CLASS,
  PASTE_TAG_CLASS,
  expandPasteChip,
  extractText,
  htmlFromText,
  removeChip,
  renderFileTags,
  sanitizeEditableHtml,
  setCaretOffset,
  withoutMacFunctionKeys,
} from "@/components/application/ai-chat/file-tags";
import { ipc } from "@/lib/ipc";
import { listenSettingsChanged } from "@/lib/events";
import { currentCredentialConsent } from "@/lib/credential-consent";
import { useTauriEvent } from "@/hooks/use-tauri-event";
import { ASSUMED_CONTEXT_WINDOW } from "@/features/chat/usage";
import type { AutoCompactSettings } from "@/features/chat/auto-compact-context";
import {
  usePromptCompletion,
  usePromptHistoryNav,
} from "@/components/application/ai-chat/use-prompt-history";
import { cx } from "@/utils/cx";
import { useDismissOnOutsidePress, useTriggerToggle } from "@/utils/use-dismiss-on-outside-press";
import {
  compareByOrder,
  composerStatusRegistry,
  pluginIdFromRegistryKey,
  useRegistry,
} from "@ccgui/plugin-sdk";
import { PluginBoundary } from "@/features/plugins/boundary/PluginBoundary";

/**
 * Board UI → "ai_chat" composer + status bar, adapted to live data. The pill
 * keeps the template visual (add menu, model menu, send control); the field
 * is a textarea so Shift+Enter inserts a newline; while a turn streams the
 * send button becomes a stop control. The status bar renders real branch /
 * workspace / token usage.
 */

/** Imperative handle on the composer's editable field. */
export interface ComposerInputHandle {
  focus: () => void;
  /** Insert plain text at the caret; `@/abs/path` mentions render as chips. */
  insertText: (text: string) => void;
  /** Append a Markdown quote as its own paragraph and put the caret below it. */
  insertQuote: (quote: string) => void;
  /** Focus the field and open the `/` picker, appending a line-start `/`
   *  when the caret is not already inside a slash trigger. */
  openSlashPicker: () => void;
}

export interface ComposerProps {
  className?: string;
  /** Controlled field value. */
  value?: string;
  onValueChange?: (value: string) => void;
  /** Fires on the send button and on the configured send gesture (sendShortcut). */
  onSubmit?: (value: string) => void;
  /** Send gesture: "enter" = Enter sends, Shift+Enter newline (default);
   *  "cmdEnter" = ⌘/Ctrl+Enter sends, plain Enter newline. */
  sendShortcut?: "enter" | "cmdEnter";
  /** Fires on the stop button while streaming. */
  onStop?: () => void;
  /** A turn is in flight: send becomes stop while the field is empty. */
  streaming?: boolean;
  /** Pictures are attached (they live outside the field): like typed text,
   *  they keep the send button — which queues — while a turn streams. */
  hasAttachments?: boolean;
  /** Greys out send. */
  disabled?: boolean;
  /** Why send is inert ("prerequisite not met"). Carried to the send control as
   *  a tooltip + `aria-disabled` instead of a bare grey button: a native
   *  `disabled` receives neither hover nor focus, so the reason could never be
   *  read (same rule as the auto-compact switch in agent-limits-card). */
  disabledReason?: string;
  /** Slot for the add-attachment menu (template AddMenu). */
  addMenu?: ReactNode;
  /** Slot for the CLI + model switcher (CliMenu). */
  cliMenu?: ReactNode;
  /** Slot for the permission-mode picker (PermissionMenu). */
  permissionMenu?: ReactNode;
  /** The field itself, for focus management and mention insertion. */
  inputRef?: MutableRefObject<ComposerInputHandle | null>;
  /** Clipboard images pasted into the field; absent = paste stays text-only. */
  onPasteImages?: (files: File[]) => void;
  /** Clipboard files resolved to paths (native clipboard read): routed like
   *  a drop. Absent = pasted files stay ignored. */
  onPastePaths?: (paths: string[]) => void;
  /** Active workspace root: enables the `@` file-mention picker. */
  workspacePath?: string;
  /** Active session's engine. The `/` picker only lists engine-advertised
   *  (`kind: "cli"`) rows for the engine that reported them. */
  engine?: string;
  /** Overrides the input's placeholder. Set when the send gesture is blocked by
   *  a missing prerequisite, so the field stops advertising an Enter that is
   *  swallowed in that state. */
  placeholder?: string;
  /** A guess at the next message, shown greyed out in place of the placeholder
   *  while the field is empty. Tab or its button puts it into the field. */
  suggestion?: string;
  /** Escape in the empty field: the user does not want the suggestion. */
  onDismissSuggestion?: () => void;
}

export function Composer({
  className,
  value,
  onValueChange,
  onSubmit,
  sendShortcut = "enter",
  onStop,
  streaming = false,
  hasAttachments = false,
  disabled = false,
  disabledReason,
  addMenu,
  cliMenu,
  permissionMenu,
  inputRef,
  onPasteImages,
  onPastePaths,
  workspacePath,
  engine,
  placeholder,
  suggestion,
  onDismissSuggestion,
}: ComposerProps = {}) {
  const { t } = useTranslation();
  const editableRef = useRef<HTMLDivElement>(null);
  // Track active IME composition synchronously; ComposerEditable also checks
  // keyCode 229 for WebKit's candidate-confirming Enter after compositionend.
  const isComposingRef = useRef(false);
  // Reactive mirror of isComposingRef: gates the ghost completion so IME
  // candidates never produce a suggestion.
  const [isComposing, setIsComposing] = useState(false);

  // Top-edge drag resize (desktop-cc-gui parity): the handle fixes the field
  // at an explicit height; without a manual size the field keeps auto-growing.
  const { isResizing, isCollapsed, manualHeightPx, getHandleProps, nudge } =
    useResizableComposer({ editableRef });

  /** Last text we emitted upward; the value-sync effect skips our own echoes. */
  const lastEmittedRef = useRef("");

  const emitChange = useCallback(() => {
    const el = editableRef.current;
    if (!el) return;
    // Keep the DOM truly empty when the text is, so the :empty placeholder
    // shows (browsers like to leave a stray <br> behind).
    // Never pass on macOS function-key characters some IMEs insert for arrow
    // presses (see composer-editable); the DOM is cleaned once composition ends.
    // A lone <br> is no line: Chromium leaves it when the last text is deleted.
    const emptied = el.childNodes.length === 1 && el.firstChild?.nodeName === "BR";
    const text = emptied ? "" : withoutMacFunctionKeys(extractText(el));
    if (text === "" && el.innerHTML !== "" && !isComposingRef.current) el.innerHTML = "";
    lastEmittedRef.current = text;
    onValueChange?.(text);
  }, [onValueChange]);

  const syncTags = useCallback(() => {
    const el = editableRef.current;
    if (el && !isComposingRef.current) renderFileTags(el);
  }, []);

  // `@` mention / `/` slash / `#` bot / `!` prompt pickers: trigger
  // tracking, priority arbitration, and select actions live in
  // useComposerPickers. The parent owns the wrapper ref (root div + popover
  // anchor).
  const wrapperRef = useRef<HTMLDivElement>(null);
  const pickers = useComposerPickers({
    editableRef,
    wrapperRef,
    workspacePath,
    value,
    lastEmittedRef,
    emitChange,
    syncTags,
  });
  const {
    mention,
    slash,
    bot,
    prompt,
    mentionMenuRef,
    slashMenuRef,
    botMenuRef,
    promptMenuRef,
    updateSlashTrigger,
    updateTriggers,
    selectedBot,
    clearSelectedBot,
  } = pickers;

  // Ghost-text completion from prompt history (desktop-cc-gui parity):
  // suffix is painted via data-completion-suffix and accepted with Tab.
  const completion = usePromptCompletion(isComposing ? "" : (value ?? ""));

  // Replace the field's content programmatically: rebuild DOM from text and
  // put the caret at its end. Shared by the external-value sync (draft
  // restore) and by history recall / Tab accept below.
  const replaceEditableText = useCallback((text: string) => {
    const el = editableRef.current;
    if (!el) return;
    el.innerHTML = sanitizeEditableHtml(htmlFromText(text));
    setCaretOffset(el, text.length);
  }, []);

  // Replace the field's content and emit upward (history recall, Tab accept).
  const setEditableText = useCallback(
    (text: string) => {
      replaceEditableText(text);
      emitChange();
      syncTags();
    },
    [replaceEditableText, emitChange, syncTags],
  );

  const shownSuggestion = !value && !isComposing ? suggestion : undefined;
  const suggestionId = useId();
  const acceptSuggestion = () => {
    if (!shownSuggestion) return;
    editableRef.current?.focus();
    setEditableText(shownSuggestion);
  };

  // ArrowUp/ArrowDown recall of previously submitted prompts.
  const {
    handleKeyDown: handleHistoryKeyDown,
    resetNavigation: resetHistoryNavigation,
  } = usePromptHistoryNav({
    editableRef,
    setText: setEditableText,
  });

  // External value changes (draft restore on tab switch, clear on submit,
  // 插件中心「创建插件」预填命令): the effect below rebuilds the DOM from text;
  // the mention picker resets itself on the same signal (see useMentionPicker).
  // Own emissions are already in the DOM and skip both paths through
  // lastEmittedRef.
  //
  // 光标必须我们自己落位：DOM 一重建，浏览器手里的插入点就没了，随后的
  // focus()（例如 creator flow 的 focusComposerWhenVisible）会把光标放到
  // 内容开头。落到文本末尾，用户可以直接接着敲需求。
  useEffect(() => {
    const v = value ?? "";
    if (v === lastEmittedRef.current) return;
    lastEmittedRef.current = v;
    replaceEditableText(v);
  }, [value, replaceEditableText]);

  // Expose the field handle (focus + mention insertion from the file tree).
  useComposerInputHandle({
    inputRef,
    editableRef,
    emitChange,
    syncTags,
    updateSlashTrigger,
  });

  // Chip clicks via delegation (chips are raw DOM, not React): × removes the
  // chip, anywhere else on a pasted-text card puts its text into the field.
  useEffect(() => {
    const el = editableRef.current;
    if (!el) return;
    const onClick = (event: MouseEvent) => {
      const target = event.target as HTMLElement;
      const chip = target.closest?.(`.${FILE_TAG_CLASS}`);
      if (!chip) return;
      const remove = target.closest(`.${FILE_TAG_CLASS}-close`) !== null;
      if (!remove && !chip.classList.contains(PASTE_TAG_CLASS)) return;
      event.preventDefault();
      event.stopPropagation();
      if (remove) removeChip(el, chip);
      else expandPasteChip(el, chip);
      emitChange();
      syncTags();
    };
    el.addEventListener("click", onClick);
    return () => el.removeEventListener("click", onClick);
  }, [emitChange, syncTags]);

  return (
    <div
      ref={wrapperRef}
      className={cx(
        "relative flex w-full flex-col gap-1 rounded-2xl border p-2 shadow-xs",
        isCollapsed
          ? "h-2 gap-0 border-transparent bg-transparent p-0 shadow-none"
          : "border-separator-border bg-background-primary-default",
        className,
      )}
    >
      <ComposerResizeHandle
        getHandleProps={getHandleProps}
        nudge={nudge}
        isResizing={isResizing}
        isCollapsed={isCollapsed}
      />
      <ComposerPickerMenus
        isCollapsed={isCollapsed}
        workspacePath={workspacePath}
        engine={engine}
        pickers={pickers}
      />

      {/* Pinned-bot chip above the input, styled after the attachment
          chips (ConversationFooter); × clears the selection. */}
      {!isCollapsed && selectedBot && (
        <SelectedBotChip bot={selectedBot} onClear={clearSelectedBot} />
      )}

      {!isCollapsed && (
        <div className="flex items-start gap-1">
          <ComposerEditable
            editableRef={editableRef}
            sendShortcut={sendShortcut}
            mentionOpen={mention != null}
            slashOpen={slash != null}
            botOpen={bot != null}
            promptOpen={prompt != null}
            completionSuffix={completion.suffix}
            acceptCompletion={completion.accept}
            setEditableText={setEditableText}
            handleHistoryKeyDown={handleHistoryKeyDown}
            resetHistoryNavigation={resetHistoryNavigation}
            mentionMenuRef={mentionMenuRef}
            slashMenuRef={slashMenuRef}
            botMenuRef={botMenuRef}
            promptMenuRef={promptMenuRef}
            isComposingRef={isComposingRef}
            setIsComposing={setIsComposing}
            emitChange={emitChange}
            syncTags={syncTags}
            updateTriggers={updateTriggers}
            disabled={disabled}
            onSubmit={onSubmit}
            onPasteImages={onPasteImages}
            onPastePaths={onPastePaths}
            manualHeightPx={manualHeightPx}
            placeholder={placeholder}
            suggestion={
              shownSuggestion
                ? {
                    text: shownSuggestion,
                    buttonId: suggestionId,
                    accept: acceptSuggestion,
                    dismiss: onDismissSuggestion,
                  }
                : undefined
            }
          />
          {shownSuggestion && (
            <button
              id={suggestionId}
              type="button"
              aria-label={t("chat.nextPromptLabel", { text: shownSuggestion })}
              // The field keeps the caret (and a phone its keyboard state).
              onMouseDown={(event) => event.preventDefault()}
              onClick={acceptSuggestion}
              className={cx(
                "mt-0.5 flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1 select-none",
                "text-caption-1-regular text-text-tertiary transition-colors duration-150 ease hover:text-text-primary",
                "outline-none focus-visible:ring-2 focus-visible:ring-border-focus-ring",
                // Without the key cap it has to look like a button by itself.
                "pointer-coarse:h-8 pointer-coarse:bg-background-tertiary-default pointer-coarse:px-2.5 pointer-coarse:text-text-secondary",
              )}
            >
              <Kbd className="pointer-coarse:hidden">Tab</Kbd>
              {t("chat.nextPromptFill")}
            </button>
          )}
        </div>
      )}

      {!isCollapsed && (
        <ComposerToolbar
          addMenu={addMenu}
          cliMenu={cliMenu}
          permissionMenu={permissionMenu}
          streaming={streaming}
          // Same rule as submit's guard: whitespace alone is not a message.
          hasPendingInput={(value ?? "").trim() !== "" || hasAttachments}
          disabled={disabled}
          disabledReason={disabledReason}
          onStop={onStop}
          onSend={() => onSubmit?.(value ?? "")}
        />
      )}
    </div>
  );
}

/* -------------------------------------------------------------- status bar */
const CONTEXT_POPOVER_CLASSES = cx(
  "w-[340px] max-w-[calc(100vw-32px)] origin-bottom-right",
  "rounded-2xl border border-border-button-default bg-background-primary-default p-2 shadow-dropdown",
  "transition duration-150 ease-out",
  "data-[entering]:opacity-0 data-[entering]:scale-95 data-[entering]:blur-[2px]",
  "data-[exiting]:opacity-0 data-[exiting]:scale-95 data-[exiting]:blur-[2px]",
);

const EMPTY_LIMITS: UsageLimit[] = [];
const EMPTY_PLAN = "";
/** The CLI-login consent prompt (lib/credential-consent.ts) is showing. Its
 *  buttons sit in a modal outside the limits popover but answer the quota
 *  lookup that popover started, so they must not dismiss it. */
const credentialConsentPending = () => currentCredentialConsent() !== null;

/**
 * One-click network-proxy switch for the composer footer: the glyph carries
 * the state (dim = off, green = on) and the click persists `systemProxyEnabled`
 * through the same read-modify-write funnel the settings page uses, so the two
 * surfaces can never clobber each other.
 *
 * When off without a usable proxy URL, clicking the visible glyph opens the
 * proxy settings instead of attempting an invalid enable operation.
 */
function ProxyQuickToggle() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [state, setState] = useState<ProxyQuickToggleState | null>(null);
  const [busy, setBusy] = useState(false);

  const read = useCallback(() => {
    void ipc
      .getAppSettings()
      .then((s) =>
        setState({ enabled: s.systemProxyEnabled ?? false, url: s.systemProxyUrl ?? null }),
      )
      .catch(() => {});
  }, []);

  useEffect(() => read(), [read]);
  // The settings page (desktop or phone) writes the same field.
  useTauriEvent(() => listenSettingsChanged(read));

  const toggle = useCallback(async () => {
    if (busy || !state) return;
    if (getProxyQuickToggleAction(state) === "settings") {
      navigate("/settings?page=proxy");
      return;
    }
    setBusy(true);
    try {
      const latest = await ipc.getAppSettings();
      const next = !(latest.systemProxyEnabled ?? false);
      await ipc.updateAppSettings({ ...latest, systemProxyEnabled: next });
      setState({ enabled: next, url: latest.systemProxyUrl ?? null });
    } catch {
      // Persist failed: keep the old glyph, the settings page is where the
      // reason is shown.
    } finally {
      setBusy(false);
    }
  }, [busy, navigate, state]);

  if (!state) return null;
  const { enabled } = state;
  const action = getProxyQuickToggleAction(state);
  const label =
    action === "settings" ? t("chat.proxyConfigure") : enabled ? t("chat.proxyOn") : t("chat.proxyOff");
  const tip =
    action === "settings"
      ? t("chat.proxyTipConfigure")
      : enabled
        ? t("chat.proxyTipOn")
        : t("chat.proxyTipOff");
  // Mirror the context-meter button exactly: react-aria AriaButton, the same
  // shape/focus classes, colour carries the state. That control never shows
  // a stray circle, so this one should not either.
  return (
    <Tooltip>
      <AriaButton
        aria-label={label}
        aria-pressed={action === "toggle" ? enabled : undefined}
        isDisabled={busy}
        onPress={() => void toggle()}
        className={cx(
          "flex cursor-pointer items-center rounded-full p-1.5 outline-none transition-colors duration-150 ease focus-visible:ring-2 focus-visible:ring-border-focus-ring",
          enabled ? "text-notification-success-foreground" : "text-foreground-icon-tertiary",
        )}
      >
        <Globe className="size-4 shrink-0" strokeWidth={1.75} aria-hidden />
      </AriaButton>
      <TooltipContent>{tip}</TooltipContent>
    </Tooltip>
  );
}

/** 16px circular context meter at `pct` percent. */
function ContextRing({ pct }: { pct: number }) {
  const r = 6;
  const c = 2 * Math.PI * r;
  return (
    <svg aria-hidden width="16" height="16" viewBox="0 0 16 16" className="shrink-0 -rotate-90">
      <circle cx="8" cy="8" r={r} fill="none" stroke="var(--color-agent-progress-ring)" strokeWidth="2.5" />
      <circle
        cx="8"
        cy="8"
        r={r}
        fill="none"
        stroke="var(--color-foreground-icon-tertiary)"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeDasharray={`${(pct / 100) * c} ${c}`}
      />
    </svg>
  );
}

export function StatusBar({
  branch,
  branches,
  branchRepoName,
  onBranchSelect,
  folders,
  selectedFolder,
  onFolderSelect,
  usagePct,
  contextMax,
  contextSegments,
  requestSize,
  onCompactContext,
  onRefreshUsage,
  compacting,
  refreshing,
  canCompact,
  autoCompact,
  autoCompactDisabled,
  onAutoCompactEnabledChange,
  onAutoCompactThresholdChange,
  planTitle,
  planName,
  planNote,
  planLimits,
  onLimitsOpen,
}: {
  branch?: string;
  branches?: BranchMenuItem[];
  branchRepoName?: string;
  onBranchSelect?: (name: string) => void;
  folders?: string[];
  selectedFolder?: string;
  onFolderSelect?: (index: number) => void;
  usagePct?: number;
  contextMax?: number;
  contextSegments?: ContextSegment[];
  /** The card's row on how large the next request is. */
  requestSize?: AgentLimitsCardProps["requestSize"];
  onCompactContext?: () => void;
  onRefreshUsage?: () => void;
  compacting?: boolean;
  refreshing?: boolean;
  canCompact?: boolean;
  autoCompact?: AutoCompactSettings;
  /** No active session: keep the controls visible but inert. */
  autoCompactDisabled?: boolean;
  onAutoCompactEnabledChange?: (enabled: boolean) => void;
  onAutoCompactThresholdChange?: (threshold: number) => void;
  /** Plan section of the limits card for the session's engine + channel
   *  (features/quota): header override, plan / service name, a quiet note
   *  line, and the limit rows. */
  planTitle?: string;
  planName?: string;
  planNote?: string;
  planLimits?: UsageLimit[];
  /** The limits popover opened — the moment the plan quota is looked up. */
  onLimitsOpen?: () => void;
}) {
  const { t } = useTranslation();
  // `isNonModal` popovers don't dismiss on outside press (react-aria couples
  // the two); restore it manually — same fix as Select (see the hook doc).
  const [contextOpen, setContextOpen] = useState(false);
  const contextTriggerRef = useRef<HTMLButtonElement>(null);
  const contextPopoverRef = useRef<HTMLElement>(null);
  useDismissOnOutsidePress(
    contextOpen,
    () => setContextOpen(false),
    [contextTriggerRef, contextPopoverRef],
    { ignore: credentialConsentPending },
  );
  const allowContextOpenChange = useTriggerToggle(contextOpen, contextTriggerRef);
  // Plugin chips (SDK 0.3.9, permission ui:composer-status) render in the
  // left group after the branch switcher, each behind its own boundary.
  const pluginItems = useRegistry(composerStatusRegistry);
  const limitsContext = useMemo(
    () => ({ max: contextMax ?? ASSUMED_CONTEXT_WINDOW, segments: contextSegments ?? [] }),
    [contextMax, contextSegments],
  );
  // With a plan section the card's refresh re-reads that quota too.
  const hasPlan = Boolean(planNote) || (planLimits?.length ?? 0) > 0;
  const limitsText = useMemo(
    () => ({
      contextWindow: t("chat.contextWindow"),
      freeSpace: t("chat.freeSpace"),
      planUsageLimits: t("chat.planUsageLimits"),
      managePlan: t("chat.managePlan"),
      compactContext: t("chat.compactContext"),
      compactContextTooltip: t("chat.compactContextTooltip"),
      compacting: t("chat.compacting"),
      refreshUsage: t("chat.refreshUsage"),
      refreshUsageTooltip: hasPlan ? t("quota.refreshCardTooltip") : t("chat.refreshUsageTooltip"),
      refreshing: t("chat.refreshing"),
      autoCompactThreshold: t("chat.autoCompactThreshold"),
      autoCompactEnable: t("chat.autoCompactEnable"),
      autoCompactDisable: t("chat.autoCompactDisable"),
      autoCompactNoSession: t("chat.autoCompactNoSession"),
    }),
    [hasPlan, t],
  );
  return (
    <div className="flex h-[26px] w-full items-center justify-between select-none">
      <div className="flex min-w-0 items-center gap-3">
        {folders && folders.length > 0 && (
          <ProjectFolderMenu
            folders={folders}
            selectedName={selectedFolder}
            onSelect={onFolderSelect}
          />
        )}
        {branch &&
          (onBranchSelect ? (
            <BranchMenu
              branches={branches ?? []}
              currentName={branch}
              repoName={branchRepoName}
              onSelect={onBranchSelect}
            />
          ) : (
            <span className="flex items-center gap-1">
              <GitMerge
                className="size-3.5 shrink-0 -scale-y-100 text-foreground-icon-tertiary"
                aria-hidden
              />
              <span className="text-caption-1-regular whitespace-nowrap text-text-tertiary">
                {branch}
              </span>
            </span>
          ))}
        {[...pluginItems].sort(compareByOrder).map((def) => {
          const pluginId = pluginIdFromRegistryKey(def.id);
          const Chip = def.component;
          return (
            <PluginBoundary key={def.id} pluginId={pluginId}>
              <Chip />
            </PluginBoundary>
          );
        })}
      </div>
      <div className="flex shrink-0 items-center gap-3">
        <ProxyQuickToggle />
        {/* Context meter is always on: 0% until the first usage report. */}
        <AriaDialogTrigger
          isOpen={contextOpen}
          onOpenChange={(o) => {
            if (!allowContextOpenChange(o)) return;
            setContextOpen(o);
            if (o) onLimitsOpen?.();
          }}
        >
          <AriaButton
            ref={contextTriggerRef}
            aria-label={t("chat.contextWindow")}
            className="flex cursor-pointer items-center gap-1 rounded-[40px] py-1 pr-2 pl-1.5 outline-none transition-colors duration-150 ease focus-visible:ring-2 focus-visible:ring-border-focus-ring"
          >
            <ContextRing pct={usagePct ?? 0} />
            <span className="text-body-2-medium whitespace-nowrap text-text-secondary">
              {usagePct ?? 0}%
            </span>
          </AriaButton>
          <AriaPopover
            ref={contextPopoverRef}
            isNonModal
            // Non-modal popovers still close when focus leaves them; clicking
            // the consent prompt this popover's quota lookup raised moves focus
            // there — keep the popover open so the quota shows once answered.
            shouldCloseOnInteractOutside={() => !credentialConsentPending()}
            placement="top end"
            offset={8}
            className={CONTEXT_POPOVER_CLASSES}
          >
            <AriaDialog aria-label={t("chat.contextWindow")} className="outline-none">
              <AgentLimitsCard
                context={limitsContext}
                requestSize={requestSize}
                plan={planName ?? EMPTY_PLAN}
                planTitle={planTitle}
                planNote={planNote}
                limits={planLimits ?? EMPTY_LIMITS}
                text={limitsText}
                onCompact={onCompactContext}
                onRefresh={onRefreshUsage}
                compacting={compacting}
                refreshing={refreshing}
                canCompact={canCompact}
                autoCompact={
                  autoCompact
                    ? {
                        ...autoCompact,
                        disabled: autoCompactDisabled === true,
                        onEnabledChange: onAutoCompactEnabledChange ?? (() => {}),
                        onThresholdChange: onAutoCompactThresholdChange ?? (() => {}),
                      }
                    : undefined
                }
              />
            </AriaDialog>
          </AriaPopover>
        </AriaDialogTrigger>
      </div>
    </div>
  );
}
