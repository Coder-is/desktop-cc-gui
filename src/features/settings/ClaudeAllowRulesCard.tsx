import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import Trash2 from "lucide-react/dist/esm/icons/trash-2";
import {
  SettingsCard,
  SettingsRow,
  SettingsSectionLabel,
} from "@/components/application/settings/settings-rows";
import { Button } from "@/components/base/buttons/button";
import { ConfirmDialog } from "@/components/dialogs";
import { ipc, type ClaudeAllowRules, type Workspace } from "@/lib/ipc";
import { isWeb } from "@/lib/transport";
import { ROW_ACTION } from "./WorkspaceGroupRow";

const REVOKE_ERROR_CODES = ["conflict", "not_found", "format", "invalid"] as const;
const READ_ERROR_CODES = ["too_large", "not_file", "read", "encoding", "format"] as const;

/** Error code of a rejected `claude_allow_rules_*` call (`internal` when the
 *  payload is not the backend's `{ code, message }`). */
export function allowRulesErrorCode(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return "internal";
}

function errorMessage(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string") return message;
  }
  return String(error);
}

/** Workspaces worth a block: rules to revoke, or a file we could not read. */
export function visibleAllowRules(list: ClaudeAllowRules[] | null): ClaudeAllowRules[] {
  return (list ?? []).filter((item) => item.rules.length > 0 || Boolean(item.error));
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

type Pending = { target: ClaudeAllowRules; rules: string[]; all: boolean };

/**
 * 「始终允许」的规则：Claude Code 在各已注册工作区的
 * `.claude/settings.local.json` → `permissions.allow` 里记下的规则（对话里的
 * 「始终允许」与 CLI 里的「不再询问」都写这里），按工作区列出，逐条或整个
 * 工作区撤销（二次确认）。只读这一个数组、按条删除，文件其余内容不动；文件
 * 在两次操作之间被改过时后端拒绝（`conflict`），这里重新读取后让用户再点一次。
 * 桌面端专用：Web 访问端不渲染（后端 dispatch 也不路由这两个命令）。
 */
export function ClaudeAllowRulesCard({ workspaces }: { workspaces: Workspace[] }) {
  const { t } = useTranslation();
  const [list, setList] = useState<ClaudeAllowRules[] | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const names = useMemo(() => {
    const map = new Map<string, string>();
    for (const workspace of workspaces) map.set(workspace.path, workspace.name);
    return map;
  }, [workspaces]);

  const reload = useCallback(async () => {
    const rows = await ipc.listClaudeAllowRules();
    setList(Array.isArray(rows) ? rows : []);
  }, []);

  useEffect(() => {
    if (isWeb) return;
    let cancelled = false;
    ipc
      .listClaudeAllowRules()
      .then((rows) => {
        if (!cancelled) setList(Array.isArray(rows) ? rows : []);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(t("settings.allowRules.loadFailed", { message: errorMessage(e) }));
      });
    return () => {
      cancelled = true;
    };
  }, [t]);

  if (isWeb) return null;

  const shown = visibleAllowRules(list);
  const label = (target: ClaudeAllowRules) =>
    names.get(target.workspace) ?? baseName(target.workspace);

  const revoke = async ({ target, rules }: Pending) => {
    setError(null);
    setBusy(true);
    try {
      const updated = await ipc.revokeClaudeAllowRules(target.workspace, rules, target.version);
      setList((rows) =>
        rows ? rows.map((row) => (row.workspace === updated.workspace ? updated : row)) : rows,
      );
    } catch (e: unknown) {
      const code = allowRulesErrorCode(e);
      setError(
        (REVOKE_ERROR_CODES as readonly string[]).includes(code)
          ? t(`settings.allowRules.revokeError.${code}`)
          : t("settings.allowRules.revokeError.internal", { message: errorMessage(e) }),
      );
      // The file moved under us: show what is on disk now so the next click
      // carries a fresh version.
      if (code === "conflict" || code === "not_found") {
        await reload().catch(() => undefined);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex w-full flex-col gap-2">
      <SettingsSectionLabel anchor="claudeAllowRules">
        {t("settings.allowRules.title")}
        <span className="ml-2 text-body-2-regular font-normal text-text-tertiary">
          {t("settings.allowRules.desc")}
        </span>
      </SettingsSectionLabel>

      {error && (
        <p role="alert" className="px-3 text-body-2-regular text-text-error-primary">
          {error}
        </p>
      )}

      {list !== null && shown.length === 0 ? (
        <p className="px-3 text-body-2-regular text-text-secondary">
          {t("settings.allowRules.empty")}
        </p>
      ) : null}

      {shown.map((target) => {
        const unique = [...new Set(target.rules)];
        return (
          <div key={target.workspace} className="flex w-full flex-col gap-1.5">
            <div className="flex items-center justify-between gap-3 px-3">
              <div className="flex min-w-0 flex-col">
                <p className="truncate text-body-2-medium text-text-primary" title={target.workspace}>
                  {label(target)}
                </p>
                <p className="truncate text-caption-1-regular text-text-tertiary" title={target.path}>
                  {target.path}
                </p>
              </div>
              {unique.length > 1 ? (
                <Button
                  variant="ghost"
                  size="small"
                  disabled={busy}
                  onClick={() => setPending({ target, rules: unique, all: true })}
                  className="shrink-0"
                >
                  {t("settings.allowRules.revokeAll")}
                </Button>
              ) : null}
            </div>
            {target.error ? (
              <p role="alert" className="px-3 text-body-2-regular text-text-error-primary">
                {(READ_ERROR_CODES as readonly string[]).includes(target.error)
                  ? t(`settings.allowRules.readError.${target.error}`)
                  : target.error}
              </p>
            ) : (
              <SettingsCard>
                {unique.map((rule) => (
                  <SettingsRow key={rule} label={rule}>
                    <button
                      type="button"
                      aria-label={t("settings.allowRules.revoke", { rule })}
                      title={t("settings.allowRules.revoke", { rule })}
                      disabled={busy}
                      onClick={() => setPending({ target, rules: [rule], all: false })}
                      className={`${ROW_ACTION} hover:text-text-error-primary`}
                    >
                      <Trash2 className="size-4" aria-hidden />
                    </button>
                  </SettingsRow>
                ))}
              </SettingsCard>
            )}
          </div>
        );
      })}

      {pending && (
        <ConfirmDialog
          danger
          message={
            pending.all
              ? t("settings.allowRules.revokeAllConfirm", {
                  workspace: label(pending.target),
                  count: pending.rules.length,
                })
              : t("settings.allowRules.revokeConfirm", {
                  rule: pending.rules[0],
                  workspace: label(pending.target),
                })
          }
          confirmLabel={t("settings.allowRules.revokeConfirmButton")}
          onCancel={() => setPending(null)}
          onConfirm={() => {
            const next = pending;
            setPending(null);
            void revoke(next);
          }}
        />
      )}
    </div>
  );
}
