import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/base/buttons/button";
import { CLI_DISPLAY_NAMES } from "@/components/foundations/icons/engine-brands";
import { requestCliLifecycle } from "@/features/settings/CliLifecycleDialogHost";
import type { EngineId } from "@/features/settings/providers";
import { refreshCliVersion, useCliVersionStatuses } from "@/features/settings/useCliVersionStatus";
import { isWeb } from "@/lib/platform";
import { cx } from "@/utils/cx";
import {
  agyEffortUnavailable,
  classifyCliError,
  fallbackModel,
  isAgyAutoModeUnavailable,
  isCodexSandboxSetupStalled,
  isModelAtCapacity,
  versionNumber,
} from "../cli-error-hint";
import { useChatStore } from "../store";
import { ErrorBanner } from "./ErrorBanner";

/** A version older than this is re-checked before the banner concludes
 *  "needs an update" or "your plan cannot use it". */
const FRESH_STATUS_MS = 10 * 60 * 1000;

/** The recognized-error layout without the CLI version machinery: the plain
 *  explanation, its actions, and (when given) the CLI's own words folded
 *  under 详细信息. */
function HintAlert({
  text,
  details,
  onDismiss,
  className,
  children,
}: {
  text: string;
  details?: string;
  onDismiss: () => void;
  className?: string;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const [showDetails, setShowDetails] = useState(false);
  return (
    <div
      role="alert"
      className={cx(
        "flex min-w-0 shrink-0 flex-col gap-2 rounded-lg border border-border-error-default bg-background-tertiary-error px-3 py-2 text-body-regular",
        className,
      )}
    >
      <div className="flex min-w-0 items-start gap-2">
        <span className="min-w-0 flex-1 text-text-error-primary">{text}</span>
        <button
          type="button"
          aria-label={t("common.close")}
          onClick={onDismiss}
          className="shrink-0 cursor-pointer rounded p-0.5 text-text-error-primary hover:bg-background-tertiary-hover"
        >
          ×
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {children}
        {details && (
          <button
            type="button"
            aria-expanded={showDetails}
            onClick={() => setShowDetails((open) => !open)}
            className="cursor-pointer rounded px-1 text-caption-1-regular text-text-tertiary underline-offset-2 hover:underline"
          >
            {showDetails ? t("chat.cliErrorHideDetails") : t("chat.cliErrorDetails")}
          </button>
        )}
      </div>
      {details && showDetails && (
        <pre className="max-h-32 min-w-0 overflow-y-auto overscroll-contain whitespace-pre-wrap break-all text-caption-1-regular text-text-secondary">
          {details}
        </pre>
      )}
    </div>
  );
}

/**
 * The session error banner. Errors the app recognizes (cli-error-hint.ts) are
 * restated in plain words with the action that fixes them — update the CLI,
 * switch the model, resend after updating — and the original text folded
 * under 详细信息; every other error keeps the plain ErrorBanner.
 */
export function SessionErrorBanner({
  engine,
  sessionKey,
  message,
  modelIds,
  onDismiss,
  className,
}: {
  engine: string;
  sessionKey: string;
  message: string;
  /** The engine's model ids, for the 「换成」 suggestion. */
  modelIds: readonly string[];
  onDismiss: () => void;
  className?: string;
}) {
  const { t } = useTranslation();
  const statuses = useCliVersionStatuses();
  const entry = statuses.get(engine);
  const status = entry?.status ?? null;
  const hint = classifyCliError(engine, message, status);
  const hintKind = hint?.kind ?? null;
  // The web client explains too, but cannot install or probe the desktop's CLI.
  const canManageCli = !isWeb;
  const currentVersion = versionNumber(status?.localVersion);
  const setModel = useChatStore((s) => s.setModel);
  const setEffort = useChatStore((s) => s.setEffort);
  const resendLastUser = useChatStore((s) => s.resendLastUser);
  // The model this session runs: the one a capacity error is about.
  const activeModel = useChatStore((s) => s.bySession?.[sessionKey]?.activeModel ?? null);
  const [showDetails, setShowDetails] = useState(false);
  // The CLI version the error was raised under. Once the CLI changes (updated
  // from this banner or anywhere else), the next send runs the new one.
  const [baseline, setBaseline] = useState<{ message: string; version: string | null } | null>(null);

  useEffect(() => {
    if (!hintKind) return;
    setBaseline((prev) => {
      if (!prev || prev.message !== message) return { message, version: currentVersion };
      if (prev.version === null && currentVersion !== null) return { message, version: currentVersion };
      return prev;
    });
  }, [hintKind, message, currentVersion]);

  // A stale or missing version would make the verdict a guess: check once
  // when the error shows up.
  const checkedAt = entry?.checkedAt ?? null;
  useEffect(() => {
    if (!hintKind || !canManageCli) return;
    if (checkedAt !== null && Date.now() - checkedAt < FRESH_STATUS_MS) return;
    void refreshCliVersion(engine as EngineId);
    // Once per error: a failed check must not loop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hintKind, message, engine]);

  if (!hint) {
    // agy refused a reasoning level the model does not have (a model newer
    // than the send path's table): name the levels it has and offer the top one.
    const effortHint = agyEffortUnavailable(engine, message);
    if (effortHint) {
      const top = effortHint.available[effortHint.available.length - 1];
      return (
        <HintAlert
          className={className}
          text={t("chat.agyEffortUnavailable", {
            model: effortHint.model,
            effort: effortHint.effort,
            available: effortHint.available.join(" / "),
          })}
          onDismiss={onDismiss}
        >
          <Button
            size="xs"
            onClick={() => {
              void setEffort(engine, top);
              onDismiss();
            }}
          >
            {t("chat.agyEffortSwitch", { effort: top })}
          </Button>
        </HintAlert>
      );
    }
    // The provider has no capacity for this model right now: not the user's
    // setup. Say so, and offer another model of the same engine.
    if (isModelAtCapacity(message)) {
      const capacityFallback = activeModel ? fallbackModel(modelIds, activeModel) : null;
      return (
        <HintAlert
          className={className}
          text={
            activeModel
              ? t("chat.modelAtCapacity", { model: activeModel })
              : t("chat.modelAtCapacityGeneric")
          }
          details={message}
          onDismiss={onDismiss}
        >
          {capacityFallback && (
            <Button
              size="xs"
              onClick={() => {
                void setModel(engine, capacityFallback);
                onDismiss();
              }}
            >
              {t("chat.cliErrorSwitchModel", { model: capacityFallback })}
            </Button>
          )}
        </HintAlert>
      );
    }
    // agy fell back from 帮我批准 (Auto mode not offered to this account):
    // say so in plain words; the CLI's own line stays under 详细信息.
    if (isAgyAutoModeUnavailable(engine, message)) {
      return (
        <ErrorBanner
          className={className}
          message={`${t("chat.agyAutoModeUnavailable")}\n${t("chat.cliErrorDetails")}：${message}`}
          onDismiss={onDismiss}
        />
      );
    }
    // Codex's Windows sandbox never finished granting itself write access to
    // this workspace, so no command could run: say why and what to change.
    if (isCodexSandboxSetupStalled(engine, message)) {
      return (
        <HintAlert
          className={className}
          text={t("chat.codexSandboxSetupStalled")}
          details={message}
          onDismiss={onDismiss}
        />
      );
    }
    return <ErrorBanner className={className} message={message} onDismiss={onDismiss} />;
  }

  const name = CLI_DISPLAY_NAMES[engine] ?? engine;
  const fallback = fallbackModel(modelIds, hint.model);
  const updated =
    baseline !== null &&
    baseline.message === message &&
    baseline.version !== null &&
    currentVersion !== null &&
    baseline.version !== currentVersion;
  const checking = entry?.loading === true && !updated;

  let text: string;
  let primary: { label: string; onPress: () => void } | null = null;
  if (updated) {
    text = t("chat.cliErrorUpdated", { engine: name, version: currentVersion });
    primary = {
      label: t("chat.cliErrorResend"),
      onPress: () => {
        onDismiss();
        void resendLastUser(sessionKey);
      },
    };
  } else if (entry?.updating) {
    // The one-click update runs (started here or anywhere else).
    text = t("chat.cliErrorUpdating", { engine: name });
  } else if (checking) {
    text = t("chat.cliErrorChecking", { engine: name, model: hint.model });
  } else if (hint.kind === "needs-update") {
    text = t("chat.cliErrorNeedsUpdate", {
      engine: name,
      model: hint.model,
      local: hint.localVersion,
      latest: hint.latestVersion,
    });
    primary = canManageCli
      ? {
          label: t("chat.cliErrorUpdate", { engine: name }),
          onPress: () => requestCliLifecycle(engine as EngineId),
        }
      : null;
  } else if (hint.kind === "not-in-plan") {
    text = t("chat.cliErrorNotInPlan", { engine: name, model: hint.model, local: hint.localVersion });
  } else {
    text = t("chat.cliErrorUnknownVersion", { engine: name, model: hint.model });
    // Check, not install: a newer version turns this into 更新 above.
    primary = canManageCli
      ? {
          label: t("chat.cliErrorCheckUpdate", { engine: name }),
          onPress: () => void refreshCliVersion(engine as EngineId),
        }
      : null;
  }

  return (
    <div
      role="alert"
      className={cx(
        "flex min-w-0 shrink-0 flex-col gap-2 rounded-lg border border-border-error-default bg-background-tertiary-error px-3 py-2 text-body-regular",
        className,
      )}
    >
      <div className="flex min-w-0 items-start gap-2">
        <span className="min-w-0 flex-1 text-text-error-primary">{text}</span>
        <button
          type="button"
          aria-label={t("common.close")}
          onClick={onDismiss}
          className="shrink-0 cursor-pointer rounded p-0.5 text-text-error-primary hover:bg-background-tertiary-hover"
        >
          ×
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {primary && (
          <Button size="xs" onClick={primary.onPress}>
            {primary.label}
          </Button>
        )}
        {fallback && !updated && (
          <Button
            size="xs"
            variant="secondary"
            onClick={() => {
              void setModel(engine, fallback);
              onDismiss();
            }}
          >
            {t("chat.cliErrorSwitchModel", { model: fallback })}
          </Button>
        )}
        <button
          type="button"
          aria-expanded={showDetails}
          onClick={() => setShowDetails((open) => !open)}
          className="cursor-pointer rounded px-1 text-caption-1-regular text-text-tertiary underline-offset-2 hover:underline"
        >
          {showDetails ? t("chat.cliErrorHideDetails") : t("chat.cliErrorDetails")}
        </button>
      </div>
      {showDetails && (
        <pre className="max-h-32 min-w-0 overflow-y-auto overscroll-contain whitespace-pre-wrap break-all text-caption-1-regular text-text-secondary">
          {message}
        </pre>
      )}
    </div>
  );
}
