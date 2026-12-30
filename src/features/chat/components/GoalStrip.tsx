import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import Pencil from "lucide-react/dist/esm/icons/pencil";
import Target from "lucide-react/dist/esm/icons/target";
import { Button } from "@/components/base/buttons/button";
import { CloseButton } from "@/components/base/buttons/close-button";
import { Input } from "@/components/base/input/input";
import { TextArea } from "@/components/base/input/textarea";
import type { CodexGoal } from "@/lib/ipc";
import { cx } from "@/utils/cx";
import { formatTokens } from "@/utils/format-tokens";
import {
  MAX_GOAL_CHARS,
  closeGoalForm,
  goalInProgress,
  goalRunOf,
  goalState,
  openGoalForm,
  parseTokenLimit,
  useCodexGoals,
  writeGoalForm,
  type GoalDraft,
} from "../codex-goal";
import { clearGoal, continueGoal, editGoal, pauseGoal, startGoal } from "../goal-actions";
import { sessionKey, useChatStore, type ActiveSession } from "../store";
import { formatDuration } from "./format-duration";

const BOX =
  "min-w-0 rounded-lg border border-border-button-default bg-background-secondary-default px-3 text-body-regular text-text-secondary";

interface GoalProps {
  session: ActiveSession;
  goalKey: string;
  noEnabledEngines: boolean;
  className?: string;
}

/**
 * A Codex conversation's goal, above the composer: what it is, where it
 * stands, and what can be done about it. `/goal` and the pencil turn it into
 * the form.
 */
export function GoalStrip({
  active,
  onFormClosed,
  ...rest
}: {
  active: ActiveSession | null;
  noEnabledEngines: boolean;
  /** Where the keyboard goes next. */
  onFormClosed: () => void;
  className?: string;
}) {
  const key = active ? sessionKey(active.engine, active.sessionId, active.workspacePath) : "";
  const goal = useCodexGoals((s) => s.byKey[key]);
  const draft = useCodexGoals((s) => s.forms[key]);
  if (!active) return null;
  const props = { ...rest, session: active, goalKey: key };
  if (draft) return <GoalForm key={key} {...props} goal={goal} draft={draft} onClosed={onFormClosed} />;
  return goal ? <GoalStatus key={key} {...props} goal={goal} /> : null;
}

function GoalStatus({
  session,
  goalKey: key,
  goal,
  noEnabledEngines,
  className,
}: GoalProps & { goal: CodexGoal }) {
  const { t } = useTranslation();
  const inProgress = useCodexGoals((s) => goalInProgress(key, s));
  const reported = useCodexGoals((s) => s.runs[key]?.over === false);
  const loading = useChatStore((s) => s.bySession[key]?.loading === true);
  const queued = useChatStore((s) => s.bySession[key]?.queue.some((item) => item.goal) === true);
  // Sent on its way, but Codex has not said anything about it yet.
  const starting = useChatStore((s) => {
    if (reported || !s.streamingByKey[key]) return false;
    const asked = s.bySession[key]?.messages.findLast((message) => message.role === "user");
    return asked !== undefined && goalRunOf(asked.text, session) !== null;
  });
  const [busy, setBusy] = useState(false);
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await action();
    } finally {
      setBusy(false);
    }
  };

  const state = goalState(goal, inProgress);
  const blocked = starting || busy;
  const facts = [
    t(`chat.goal.state.${starting ? "starting" : state}`),
    inProgress
      ? t("chat.goal.round", { n: goal.rounds + 1 })
      : goal.rounds > 0 && t("chat.goal.rounds", { count: goal.rounds }),
    formatDuration(goal.timeUsedSeconds * 1000),
    goal.tokenBudget !== null
      ? t("chat.goal.tokensOf", {
          used: formatTokens(goal.tokensUsed),
          limit: formatTokens(goal.tokenBudget),
        })
      : goal.tokensUsed > 0 && t("chat.goal.tokens", { used: formatTokens(goal.tokensUsed) }),
  ].filter(Boolean);
  const done = state === "complete";
  const clearLabel = t(done ? "chat.goal.dismiss" : "chat.goal.clear");
  return (
    <div
      role="group"
      aria-label={t("chat.goal.label")}
      className={cx("flex items-center gap-2 py-1.5", BOX, className)}
    >
      <Target className="size-4 shrink-0 text-foreground-icon-secondary" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="truncate text-text-primary" title={goal.objective}>
          {goal.objective}
        </p>
        <p className="text-caption-1-regular text-text-tertiary">
          <span role="status">{facts[0]}</span>
          {facts.length > 1 && ` · ${facts.slice(1).join(" · ")}`}
        </p>
      </div>
      {state === "running" ? (
        <Button
          variant="secondary"
          size="xs"
          title={t("chat.goal.pauseHint")}
          disabled={blocked}
          onClick={() => void run(() => pauseGoal(session))}
        >
          {t("chat.goal.pause")}
        </Button>
      ) : state === "budgetLimited" ? (
        <Button
          variant="secondary"
          size="xs"
          disabled={blocked}
          onClick={() => openGoalForm(key, "limit")}
        >
          {t("chat.goal.raiseLimit")}
        </Button>
      ) : (
        !done && (
          <Button
            variant="secondary"
            size="xs"
            disabled={blocked || queued || loading || noEnabledEngines}
            onClick={() => void run(() => continueGoal(session))}
          >
            {t("chat.goal.resume")}
          </Button>
        )
      )}
      {!done && (
        <Button
          variant="secondary"
          size="xs"
          iconOnly
          leadingIcon={Pencil}
          aria-label={t("chat.goal.edit")}
          title={t("chat.goal.edit")}
          disabled={blocked}
          onClick={() => openGoalForm(key)}
        />
      )}
      <CloseButton
        size="xs"
        aria-label={clearLabel}
        title={clearLabel}
        disabled={blocked}
        onClick={() => void run(() => clearGoal(session))}
      />
    </div>
  );
}

function GoalForm({
  session,
  goalKey: key,
  goal,
  draft,
  noEnabledEngines,
  onClosed,
  className,
}: GoalProps & { goal: CodexGoal | undefined; draft: GoalDraft; onClosed: () => void }) {
  const { t } = useTranslation();
  const inProgress = useCodexGoals((s) => goalInProgress(key, s));
  const [saving, setSaving] = useState(false);
  const formRef = useRef<HTMLDivElement>(null);
  const focus = draft.focus;
  useEffect(() => {
    if (!focus) return;
    // A frame later: the composer that opened this form is emptied in the same
    // go, and putting its caret back takes the keyboard with it.
    const frame = requestAnimationFrame(() => {
      const field = formRef.current?.querySelector(focus === "limit" ? "input" : "textarea");
      field?.focus();
      field?.setSelectionRange(field.value.length, field.value.length);
      // Once: coming back to this conversation later must not grab the keyboard.
      writeGoalForm(key, { focus: null });
    });
    return () => cancelAnimationFrame(frame);
  }, [focus, key]);

  // One that is met stays what it was; the next one is a new goal.
  const current = goal && goal.status !== "complete" ? goal : undefined;
  const objective = draft.objective.trim();
  const tooLong = [...objective].length > MAX_GOAL_CHARS;
  const limit = parseTokenLimit(draft.limit);
  const limitError =
    limit === undefined
      ? t("chat.goal.limitInvalid")
      : current && limit !== null && limit <= current.tokensUsed
        ? t("chat.goal.limitUsed", { used: formatTokens(current.tokensUsed) })
        : null;
  const ready = objective !== "" && !tooLong && limitError === null && !saving;
  // Only a goal nobody works on needs the user to say whether it goes on.
  const launches = !(current && inProgress);

  const close = () => {
    closeGoalForm(key);
    onClosed();
  };
  const submit = async (goOn: boolean) => {
    if (!ready || limit === undefined || (goOn && noEnabledEngines)) return;
    if (!current) {
      if (startGoal(session, objective, limit)) close();
      return;
    }
    setSaving(true);
    const saved = await editGoal(session, current, objective, limit);
    setSaving(false);
    if (!saved) return;
    close();
    if (goOn) void continueGoal(session);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    // Enter and Escape also confirm and cancel an IME candidate.
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (
      event.key === "Enter" &&
      (event.ctrlKey || event.metaKey || event.target instanceof HTMLInputElement)
    ) {
      event.preventDefault();
      void submit(launches);
    }
  };
  const limitHint = limitError ?? t("chat.goal.limitHint");
  return (
    <div
      ref={formRef}
      role="group"
      aria-label={t("chat.goal.label")}
      className={cx("flex flex-col gap-2 py-2", BOX, className)}
      onKeyDown={onKeyDown}
    >
      <TextArea
        rows={3}
        label={t(current ? "chat.goal.edit" : "chat.goal.set")}
        placeholder={t("chat.goal.placeholder")}
        value={draft.objective}
        isInvalid={tooLong}
        hint={tooLong ? t("chat.goal.tooLong", { max: MAX_GOAL_CHARS }) : undefined}
        onChange={(value) => writeGoalForm(key, { objective: value })}
      />
      <div className="flex flex-wrap items-center gap-2">
        <span aria-hidden>{t("chat.goal.limit")}</span>
        <Input
          size="small"
          className="w-28"
          aria-label={t("chat.goal.limit")}
          placeholder={t("chat.goal.unlimited")}
          value={draft.limit}
          isInvalid={limitError !== null}
          onChange={(value) => writeGoalForm(key, { limit: value })}
        />
        <span
          className={cx(
            "min-w-0 flex-1 basis-48 text-caption-1-regular",
            limitError ? "text-text-error-primary" : "text-text-tertiary",
          )}
        >
          {limitHint}
        </span>
        <div className="ml-auto flex gap-2">
          <Button variant="secondary" size="xs" onClick={close}>
            {t("common.cancel")}
          </Button>
          {current && launches && (
            <Button variant="secondary" size="xs" disabled={!ready} onClick={() => void submit(false)}>
              {t("common.save")}
            </Button>
          )}
          <Button
            size="xs"
            disabled={!ready || (launches && noEnabledEngines)}
            onClick={() => void submit(launches)}
          >
            {launches
              ? t(current ? "chat.goal.saveAndResume" : "chat.goal.start")
              : t("common.save")}
          </Button>
        </div>
      </div>
    </div>
  );
}
