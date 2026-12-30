import { useTranslation } from "react-i18next";
import { Button } from "@/components/base/buttons/button";
import { CloseButton } from "@/components/base/buttons/close-button";
import { cx } from "@/utils/cx";
import { sessionKey, useChatStore, type ActiveSession } from "../store";
import { useCodexGoals } from "../codex-goal";
import { dismissUnfinishedTurn, useUnfinishedTurns } from "../unfinished-turns";

/**
 * Above the composer of a conversation whose turn was cut off when the app last
 * went away. 继续 sends an ordinary message the user can see in the transcript;
 * nothing is ever sent without that click.
 */
export function UnfinishedTurnNotice({
  active,
  noEnabledEngines,
  className,
}: {
  active: ActiveSession | null;
  noEnabledEngines: boolean;
  className?: string;
}) {
  const { t } = useTranslation();
  const key = active?.sessionId
    ? sessionKey(active.engine, active.sessionId, active.workspacePath)
    : "";
  const turn = useUnfinishedTurns((s) => (key ? s.byKey[key] : undefined));
  // Until the engine reports, the new turn only shows as the session running.
  const running = useChatStore((s) => s.streamingByKey[key] === true);
  const loading = useChatStore((s) => s.bySession[key]?.loading === true);
  const send = useChatStore((s) => s.send);
  // Cut off while it worked on a goal: the goal's own strip offers to go on. A
  // message would pause it.
  const hasGoal = useCodexGoals((s) => s.byKey[key]?.status === "active");
  if (!active || !turn || running || hasGoal) return null;
  return (
    <div
      role="status"
      className={cx(
        "flex min-w-0 items-center gap-2 rounded-lg border border-border-button-default bg-background-secondary-default px-3 py-1.5 text-body-regular text-text-secondary",
        className,
      )}
    >
      <span className="min-w-0 flex-1">{t("chat.unfinishedTurn")}</span>
      <Button
        variant="secondary"
        size="xs"
        disabled={noEnabledEngines || loading}
        onClick={() => void send(t("chat.unfinishedTurnPrompt"), [], undefined, active)}
      >
        {t("chat.unfinishedTurnContinue")}
      </Button>
      <CloseButton
        size="xs"
        aria-label={t("chat.unfinishedTurnDismiss")}
        title={t("chat.unfinishedTurnDismiss")}
        onClick={() => dismissUnfinishedTurn(turn)}
      />
    </div>
  );
}
