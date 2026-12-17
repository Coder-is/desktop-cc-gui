/**
 * 设置 → CLI 管理 → Claude Code 的「提交和 PR 不带 Claude 署名」开关（默认关）。
 *
 * 只存本应用的设置（`AppSettings.claudeHideAttribution`），不改 `~/.claude/settings.json`：
 * 开着时，本应用发起的每次 Claude 发送都在 `--settings` 覆盖层里带上
 * `attribution: { commit: "", pr: "" }`（后端 `engine/claude_channel.rs`），选了渠道与
 * 用官方配置都生效；在终端里直接运行的 claude 不受影响。
 */
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Switch } from "@/components/base/switch/switch";
import { InfoTip } from "@/components/base/tooltip/tooltip";
import { ipc } from "@/lib/ipc";
import { ROW } from "./CliChannelRow";

export function ClaudeAttributionRow() {
  const { t } = useTranslation();
  // null = 还没读到设置：开关先禁用，不显示一个可能不对的状态。
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    ipc
      .getAppSettings()
      .then((settings) => {
        if (!cancelled) setEnabled(settings.claudeHideAttribution === true);
      })
      .catch(() => {
        if (!cancelled) setEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const toggle = async (on: boolean) => {
    if (saving) return;
    const previous = enabled;
    setSaving(true);
    setError(null);
    setEnabled(on);
    try {
      // 读最新一份再改这一项，不拿旧快照覆盖别处刚保存的设置。
      const latest = await ipc.getAppSettings();
      await ipc.updateAppSettings({ ...latest, claudeHideAttribution: on });
    } catch (saveError) {
      setEnabled(previous);
      setError(t("claudeAttribution.saveFailed", { message: String(saveError) }));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className={ROW}>
      <div className="flex min-w-0 flex-1 flex-col">
        <p className="flex items-center gap-1.5 text-body-regular text-text-primary">
          <span className="truncate">{t("claudeAttribution.title")}</span>
          <InfoTip label={t("claudeAttribution.detail")} />
        </p>
        {error ? (
          <p role="alert" className="truncate text-body-2-regular text-text-error-primary" title={error}>
            {error}
          </p>
        ) : (
          <p className="truncate text-body-2-regular text-text-secondary">
            {t("claudeAttribution.desc")}
          </p>
        )}
      </div>
      <Switch
        size="sm"
        aria-label={t("claudeAttribution.title")}
        isSelected={enabled === true}
        isDisabled={enabled === null || saving}
        onChange={(on) => void toggle(on)}
      />
    </div>
  );
}
