import { useTranslation } from "react-i18next";
import { Button } from "@/components/base/buttons/button";
import { CloseButton } from "@/components/base/buttons/close-button";
import { cx } from "@/utils/cx";
import { formatFileSize } from "@/utils/image-meta";
import { sessionKey, useChatStore, type ActiveSession } from "../store";
import {
  dismissLargeRequest,
  REQUEST_LIMIT_BYTES,
  requestSizeLevel,
  useRequestSizes,
} from "../request-size";

/**
 * Above the composer of a conversation that sends a lot with every request:
 * how much, what of it is images, and the way out (compacting). Also there
 * while a turn runs, when it explains the wait.
 */
export function LargeRequestNotice({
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
  const size = useRequestSizes((s) => s.byKey[key]);
  const dismissed = useRequestSizes((s) => s.dismissed[key] ?? 0);
  const running = useChatStore((s) => s.streamingByKey[key] === true);
  const compacting = useChatStore((s) => Boolean(s.bySession[key]?.compaction));
  const compactContext = useChatStore((s) => s.compactContext);
  const level = requestSizeLevel(size?.bytes ?? 0);
  if (!size || level <= dismissed) return null;
  const images = size.images
    ? t("chat.requestSizeImages", { count: size.images, size: formatFileSize(size.imageBytes) })
    : "";
  const blocked = noEnabledEngines
    ? t("chat.sendBlockedNoEngine")
    : running || compacting
      ? t("chat.largeRequestBusy")
      : undefined;
  return (
    <div
      role="status"
      className={cx(
        "flex min-w-0 items-center gap-2 rounded-lg border border-border-button-default bg-background-secondary-default px-3 py-1.5 text-body-regular text-text-secondary",
        className,
      )}
    >
      <span className={cx("min-w-0 flex-1", level === 2 && "text-text-warning-primary")}>
        {t(level === 2 ? "chat.hugeRequest" : "chat.largeRequest", {
          size: formatFileSize(size.bytes),
          images,
          limit: formatFileSize(REQUEST_LIMIT_BYTES),
        })}
      </span>
      <Button
        variant="secondary"
        size="xs"
        // Not `disabled`: the reason must stay readable on hover.
        aria-disabled={blocked ? true : undefined}
        title={blocked}
        onClick={() => {
          // A failed compaction shows its own error above the composer.
          if (!blocked) void compactContext(key, { trigger: "manual" }).catch(() => {});
        }}
      >
        {compacting ? t("chat.compacting") : t("chat.largeRequestCompact")}
      </Button>
      <CloseButton
        size="xs"
        aria-label={t("chat.largeRequestDismiss")}
        title={t("chat.largeRequestDismiss")}
        onClick={() => dismissLargeRequest(key)}
      />
    </div>
  );
}
