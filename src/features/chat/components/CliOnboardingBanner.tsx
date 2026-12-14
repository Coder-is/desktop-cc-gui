import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/base/buttons/button";
import { CLI_DISPLAY_NAMES } from "@/components/foundations/icons/engine-brands";
import { requestCliLifecycle } from "@/features/settings/CliLifecycleDialogHost";
import {
  dismissCliOnboarding,
  INSTALL_PROMPT_ENGINES,
  useCliOnboardingDismissed,
} from "@/features/settings/cliLifecycle";
import { cx } from "@/utils/cx";
import { useChatStore } from "../store";

/**
 * First run: none of the CLIs most users start with (Claude Code, Codex) is
 * installed. One line with a 安装 button per missing CLI — the button opens
 * the install dialog, nothing downloads before the user confirms there — and
 * 以后再说, which hides this line for good (the composer's engine menu keeps
 * its 安装 rows). With one of them installed the menu row is enough.
 */
export function CliOnboardingBanner({ className }: { className?: string }) {
  const { t } = useTranslation();
  const engines = useChatStore((s) => s.engines);
  const dismissed = useCliOnboardingDismissed();
  const { missing, enabled } = useMemo(() => {
    const enabledIds = INSTALL_PROMPT_ENGINES.filter((id) =>
      engines.some((engine) => engine.id === id && engine.enabled),
    );
    const missingIds = enabledIds.filter((id) =>
      engines.some((engine) => engine.id === id && !engine.available),
    );
    return { missing: missingIds, enabled: enabledIds };
  }, [engines]);

  if (dismissed || missing.length === 0 || missing.length !== enabled.length) return null;

  const names = missing.map((id) => CLI_DISPLAY_NAMES[id] ?? id).join(t("chat.cliOnboardingJoiner"));
  return (
    <div
      role="status"
      className={cx(
        "flex min-w-0 shrink-0 flex-wrap items-center gap-2 rounded-lg border border-border-secondary bg-background-secondary-default px-3 py-2",
        className,
      )}
    >
      <span className="min-w-0 flex-1 text-body-2-regular text-text-primary">
        {t("chat.cliOnboardingText", { engines: names })}
      </span>
      {missing.map((id) => (
        <Button key={id} size="xs" onClick={() => requestCliLifecycle(id)}>
          {t("chat.cliOnboardingInstall", { engine: CLI_DISPLAY_NAMES[id] ?? id })}
        </Button>
      ))}
      <Button size="xs" variant="ghost" onClick={() => dismissCliOnboarding(missing)}>
        {t("chat.cliOnboardingLater")}
      </Button>
    </div>
  );
}
