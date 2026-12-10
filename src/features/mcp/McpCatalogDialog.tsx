/**
 * 推荐 MCP：一份固定版本的开源 MCP 服务清单（后端 `mcp/catalog.rs`），一键写进
 * 当前引擎的用户级配置。只对写入格式已确认的目标开放（Claude Code 用户级
 * `~/.claude.json`、Codex 用户级 `config.toml`）；其余引擎只展示清单并说明原因。
 *
 * 添加前先就地展开确认：写进哪个文件、写什么（后端生成的同一份片段）。同名服务
 * 已存在时后端拒绝、不覆盖。添加本身不运行任何命令；CLI 在新会话里按需启动。
 */
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/base/buttons/button";
import { ModalShell } from "@/components/dialogs";
import { openExternal } from "@/lib/platform";
import { mcpApi, McpHubError } from "./api";
import { engineLabel } from "./labels";
import type { McpCatalogEntry, McpCatalogTarget, McpEngineId } from "./types";

/** Engines whose user config the catalog can write. */
export const CATALOG_ENGINES: readonly McpEngineId[] = ["claude", "codex"];

const BADGE =
  "shrink-0 rounded-full bg-background-tertiary-default px-1.5 py-0.5 text-[10px] text-text-secondary";

export function catalogTarget(
  entry: McpCatalogEntry,
  engineId: McpEngineId,
): McpCatalogTarget | null {
  return entry.targets.find((target) => target.engine === engineId) ?? null;
}

function TargetStatus({
  target,
  engine,
  pending,
  onAdd,
}: {
  target: McpCatalogTarget;
  engine: string;
  pending: boolean;
  onAdd: () => void;
}) {
  const { t } = useTranslation();
  switch (target.status) {
    case "available":
      return (
        <Button variant="secondary" size="small" disabled={pending} onClick={onAdd}>
          {t("mcp.catalog.add", { engine })}
        </Button>
      );
    case "installed":
      return <span className={BADGE}>{t("mcp.catalog.status.installed")}</span>;
    case "conflict":
      return (
        <span className="text-caption-1-regular text-text-tertiary">
          {t("mcp.catalog.status.conflict")}
        </span>
      );
    case "missing_config":
      return (
        <span className="text-caption-1-regular text-text-tertiary">
          {t("mcp.catalog.status.missing_config", { engine })}
        </span>
      );
    default:
      return (
        <span className="text-caption-1-regular text-text-error-primary" title={target.message}>
          {t("mcp.catalog.status.unreadable")}
        </span>
      );
  }
}

function CatalogItem({
  entry,
  engineId,
  confirming,
  installing,
  error,
  onAdd,
  onCancel,
  onConfirm,
}: {
  entry: McpCatalogEntry;
  engineId: McpEngineId;
  confirming: boolean;
  installing: boolean;
  error: string | null;
  onAdd: () => void;
  onCancel: () => void;
  onConfirm: (target: McpCatalogTarget) => void;
}) {
  const { t } = useTranslation();
  const target = catalogTarget(entry, engineId);
  const engine = engineLabel(engineId);
  return (
    <li className="flex flex-col gap-2 rounded-2lg border border-separator-border px-3 py-2.5">
      <div className="flex items-start gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-body-medium text-text-primary">
              {t(`mcp.catalog.items.${entry.id}.name`)}
            </span>
            <span className={`${BADGE} font-mono`}>
              {entry.package}@{entry.version}
            </span>
          </div>
          <p className="text-body-2-regular text-text-secondary">
            {t(`mcp.catalog.items.${entry.id}.desc`)}
          </p>
          <div className="flex flex-wrap items-center gap-1.5">
            {entry.needs.map((need) => (
              <span key={need} className={BADGE}>
                {t(`mcp.catalog.need.${need}`)}
              </span>
            ))}
            <span className={BADGE}>{t(`mcp.catalog.runtime.${entry.runtime}`)}</span>
          </div>
          <p className="text-caption-1-regular text-text-tertiary">
            <button
              type="button"
              className="underline-offset-2 hover:text-text-primary hover:underline"
              title={entry.homepage}
              onClick={() => openExternal(entry.homepage)}
            >
              {t("mcp.catalog.upstream")}
            </button>
            {" · "}
            {t("mcp.catalog.license", { license: entry.license })}
          </p>
        </div>
        {target && !confirming ? (
          <div className="shrink-0">
            <TargetStatus target={target} engine={engine} pending={installing} onAdd={onAdd} />
          </div>
        ) : null}
      </div>
      {target && confirming ? (
        <div className="flex flex-col gap-2 rounded-lg bg-background-secondary-default p-2">
          <p className="text-caption-1-regular text-text-secondary">
            {t("mcp.catalog.confirmWrite", { path: target.path })}
          </p>
          <pre className="max-h-48 overflow-auto whitespace-pre rounded-lg bg-background-tertiary-default p-2 font-mono text-caption-1-regular text-text-primary">
            {target.snippet}
          </pre>
          <p className="text-caption-1-regular text-text-tertiary">
            {t("mcp.catalog.confirmNote")}
          </p>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" size="small" disabled={installing} onClick={onCancel}>
              {t("common.cancel")}
            </Button>
            <Button
              variant="primary"
              size="small"
              disabled={installing}
              onClick={() => onConfirm(target)}
            >
              {t("mcp.catalog.confirmAdd")}
            </Button>
          </div>
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="text-caption-1-regular text-text-error-primary">
          {error}
        </p>
      ) : null}
    </li>
  );
}

export function McpCatalogDialog({
  engineId,
  onClose,
  onInstalled,
}: {
  engineId: McpEngineId;
  onClose: () => void;
  /** Called after a successful write so the inventory re-reads the file. */
  onInstalled: () => void;
}) {
  const { t } = useTranslation();
  const [entries, setEntries] = useState<McpCatalogEntry[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [installing, setInstalling] = useState<string | null>(null);
  const [installError, setInstallError] = useState<{ id: string; message: string } | null>(
    null,
  );
  const supported = CATALOG_ENGINES.includes(engineId);
  const engine = engineLabel(engineId);

  useEffect(() => {
    let cancelled = false;
    mcpApi
      .catalog()
      .then((rows) => {
        if (!cancelled) setEntries(rows);
      })
      .catch((error: unknown) => {
        if (!cancelled) setLoadError(error instanceof Error ? error.message : String(error));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const install = async (entry: McpCatalogEntry, target: McpCatalogTarget) => {
    setInstalling(entry.id);
    setInstallError(null);
    try {
      setEntries(await mcpApi.catalogInstall(entry.id, target.source));
      setConfirming(null);
      onInstalled();
    } catch (error: unknown) {
      const code = error instanceof McpHubError ? error.code : "internal";
      const message = error instanceof Error ? error.message : String(error);
      setInstallError({
        id: entry.id,
        message:
          code === "conflict" || code === "not_found"
            ? t(`mcp.catalog.error.${code}`, { engine })
            : t("mcp.catalog.error.internal", { message }),
      });
      setConfirming(null);
      // The file changed under us: show what is on disk now.
      await mcpApi
        .catalog()
        .then(setEntries)
        .catch(() => undefined);
    } finally {
      setInstalling(null);
    }
  };

  return (
    <ModalShell
      onClose={onClose}
      label={t("mcp.catalog.title")}
      className="flex max-h-[85vh] w-[600px] max-w-[94vw] flex-col"
      dialogClassName="flex min-h-0 flex-col gap-3"
    >
      <div className="flex shrink-0 items-center gap-2">
        <h3 className="min-w-0 flex-1 truncate text-title-3-medium text-text-primary">
          {t("mcp.catalog.title")}
        </h3>
        <Button variant="secondary" size="small" onClick={onClose}>
          {t("common.close")}
        </Button>
      </div>
      <p className="shrink-0 text-body-2-regular text-text-secondary">
        {supported
          ? t("mcp.catalog.intro", { engine })
          : t("mcp.catalog.unsupportedEngine", { engine })}
      </p>
      {loadError ? (
        <p role="alert" className="text-body-2-regular text-text-error-primary">
          {t("mcp.catalog.error.load", { message: loadError })}
        </p>
      ) : null}
      {entries === null && !loadError ? (
        <p className="text-body-2-regular text-text-tertiary">{t("mcp.catalog.loading")}</p>
      ) : null}
      {entries && entries.length > 0 ? (
        <ul className="flex min-h-0 flex-col gap-2 overflow-y-auto">
          {entries.map((entry) => (
            <CatalogItem
              key={entry.id}
              entry={supported ? entry : { ...entry, targets: [] }}
              engineId={engineId}
              confirming={confirming === entry.id}
              installing={installing === entry.id}
              error={installError?.id === entry.id ? installError.message : null}
              onAdd={() => {
                setInstallError(null);
                setConfirming(entry.id);
              }}
              onCancel={() => setConfirming(null)}
              onConfirm={(target) => void install(entry, target)}
            />
          ))}
        </ul>
      ) : null}
    </ModalShell>
  );
}
