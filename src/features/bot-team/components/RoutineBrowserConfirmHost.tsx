import { useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { ConfirmDialog } from "@/components/dialogs";
import {
  answerRoutineBrowserConfirm,
  currentRoutineBrowserConfirm,
  subscribeRoutineBrowserConfirm,
} from "../browser-confirm";

/**
 * Per-run confirmation before a routine may drive the browser
 * (browser-confirm.ts). Mounted once at the app root. Opens without focusing
 * the allow button: it can appear while the user is typing elsewhere, and a
 * stray Enter must not hand their logged-in browser to a background run.
 */
export function RoutineBrowserConfirmHost() {
  const { t } = useTranslation();
  const request = useSyncExternalStore(subscribeRoutineBrowserConfirm, currentRoutineBrowserConfirm);
  if (!request) return null;
  return (
    <ConfirmDialog
      message={t("botTeam.browserConfirmTitle", { bot: request.botName, routine: request.routineName })}
      confirmLabel={t("botTeam.browserConfirmAllow")}
      initialFocus="none"
      onConfirm={() => answerRoutineBrowserConfirm(true)}
      onCancel={() => answerRoutineBrowserConfirm(false)}
    >
      <p className="mt-2 text-body-2-regular text-text-secondary">{t("botTeam.browserConfirmDetail")}</p>
    </ConfirmDialog>
  );
}
