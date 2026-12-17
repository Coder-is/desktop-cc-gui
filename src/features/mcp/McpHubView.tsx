/**
 * 设置 → MCP →「全部引擎」：各引擎用户级配置里的 MCP 服务按名字合并成一行，显示类型
 * （stdio 命令 / 远程地址）和它出现在哪些引擎里，并提供「同步到…」「添加 MCP」与
 * 「从某个引擎移除」。
 *
 * 只看用户级配置：工作区里的项目配置可能随仓库下载，不出现在这里，也不能当同步来源
 * （后端按来源 id 拒绝）。写入只开放给格式已核实的 Claude Code / Codex 用户级配置，
 * 其余引擎只读并说明原因。命令、参数与地址由后端从源文件读取；写入前一律先出确认
 * （`McpHubDialogs.tsx`，env / 请求头的值打码），后端写入前再核对一次定义指纹。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import Plus from "lucide-react/dist/esm/icons/plus";
import RefreshCw from "lucide-react/dist/esm/icons/refresh-cw";
import Search from "lucide-react/dist/esm/icons/search";
import Trash2 from "lucide-react/dist/esm/icons/trash-2";
import { Button } from "@/components/base/buttons/button";
import { Input } from "@/components/base/input/input";
import { CenteredSpinner, EmptyState } from "@/components/base/empty-state";
import { ActionFeedbackIcon, useActionFeedback } from "@/components/base/action-feedback";
import {
  Dropdown,
  DropdownItem,
  DropdownPopover,
  DropdownTrigger,
} from "@/components/base/dropdown/dropdown";
import { ConfirmDialog } from "@/components/dialogs";
import { EngineIcon } from "@/components/foundations/icons/engine-icon";
import { cx } from "@/utils/cx";
import { mcpApi } from "./api";
import { engineLabel } from "./labels";
import { McpHubAddDialog, McpHubSyncDialog } from "./McpHubDialogs";
import { ROW_ICON_BUTTON } from "./probe-ui";
import type { McpHubList, McpHubPresence, McpHubServer, McpHubTarget } from "./types";

const BADGE =
  "shrink-0 rounded-full bg-background-tertiary-default px-1.5 py-0.5 text-[10px] text-text-secondary";

/** 一行的类型与说明：取第一条能读出来的定义。 */
function primary(server: McpHubServer): McpHubPresence | null {
  return server.presences.find((presence) => !presence.invalid) ?? null;
}

function PresenceIcons({ server }: { server: McpHubServer }) {
  const { t } = useTranslation();
  return (
    <span className="flex shrink-0 items-center gap-1">
      {server.presences.map((presence) => {
        const engine = engineLabel(presence.engine);
        const label = presence.invalid
          ? t("mcpHub.presenceInvalid", {
              engine,
              reason: t(`mcpHub.invalid.${presence.invalid}`, {
                defaultValue: presence.invalid,
              }),
            })
          : t("mcpHub.presence", { engine, path: presence.path });
        return (
          <span
            key={presence.source}
            role="img"
            aria-label={label}
            title={label}
            className={cx(
              "flex size-6 items-center justify-center rounded-md bg-background-tertiary-default",
              presence.invalid && "opacity-50 ring-1 ring-inset ring-border-error-default",
            )}
          >
            <EngineIcon engine={presence.engine} size={14} />
          </span>
        );
      })}
    </span>
  );
}

function RemoveMenu({
  server,
  onRemove,
}: {
  server: McpHubServer;
  onRemove: (presence: McpHubPresence) => void;
}) {
  const { t } = useTranslation();
  const removable = server.presences.filter((presence) => presence.removable);
  if (removable.length === 0) {
    // 只读引擎里的条目：按钮置灰但仍可悬停 / 聚焦读出原因。
    return (
      <button
        type="button"
        aria-label={t("mcpHub.remove", { name: server.name })}
        aria-disabled
        title={t("mcpHub.removeNone")}
        className={cx(ROW_ICON_BUTTON, "cursor-not-allowed opacity-40 hover:bg-transparent")}
      >
        <Trash2 className="size-3.5" aria-hidden />
      </button>
    );
  }
  return (
    <Dropdown>
      <DropdownTrigger
        aria-label={t("mcpHub.remove", { name: server.name })}
        className={ROW_ICON_BUTTON}
      >
        <Trash2 className="size-3.5" aria-hidden />
      </DropdownTrigger>
      <DropdownPopover aria-label={t("mcpHub.remove", { name: server.name })} className="w-52">
        {removable.map((presence) => (
          <DropdownItem key={presence.source} onSelect={() => onRemove(presence)}>
            <EngineIcon engine={presence.engine} size={14} />
            <span className="truncate">
              {t("mcpHub.removeFrom", { engine: engineLabel(presence.engine) })}
            </span>
          </DropdownItem>
        ))}
      </DropdownPopover>
    </Dropdown>
  );
}

function ServerRow({
  server,
  onSync,
  onRemove,
}: {
  server: McpHubServer;
  onSync: () => void;
  onRemove: (presence: McpHubPresence) => void;
}) {
  const { t } = useTranslation();
  const main = primary(server);
  const transport = main?.transport ?? "unknown";
  const meta = main
    ? main.command
      ? `${main.command}${main.argsCount > 0 ? ` +${main.argsCount}` : ""}`
      : (main.url ?? "")
    : t(`mcpHub.invalid.${server.presences[0]?.invalid ?? "missing_command"}`, {
        defaultValue: "",
      });
  return (
    <li
      data-hub-server={server.name}
      className="flex items-center gap-2 rounded-2lg border border-separator-border px-3 py-2"
    >
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex items-center gap-2">
          <span className="truncate text-body-regular text-text-primary" title={server.name}>
            {server.name}
          </span>
          <span className={BADGE}>{t(`mcpHub.transport.${transport}`)}</span>
          {!server.consistent && server.presences.length > 1 ? (
            <span className={BADGE} title={t("mcpHub.inconsistentHint")}>
              {t("mcpHub.inconsistent")}
            </span>
          ) : null}
        </span>
        <span className="truncate font-mono text-caption-1-regular text-text-secondary" title={meta}>
          {meta}
        </span>
      </span>
      <PresenceIcons server={server} />
      <Button
        variant="secondary"
        size="xs"
        aria-label={t("mcpHub.syncAria", { name: server.name })}
        aria-disabled={main === null || undefined}
        title={main === null ? t("mcpHub.syncUnavailable") : undefined}
        onClick={main === null ? undefined : onSync}
        className={cx(main === null && "cursor-not-allowed opacity-40")}
      >
        {t("mcpHub.sync")}
      </Button>
      <RemoveMenu server={server} onRemove={onRemove} />
    </li>
  );
}

/** 各引擎用户级来源的位置与可写性（只读的给原因）。 */
function TargetsNote({ targets }: { targets: McpHubTarget[] }) {
  const { t } = useTranslation();
  if (targets.length === 0) return null;
  return (
    <div className="flex flex-col gap-1 rounded-2lg bg-background-tertiary-default px-3 py-2">
      <span className="text-caption-1-medium text-text-secondary">{t("mcpHub.targetsTitle")}</span>
      {targets.map((target) => (
        <span
          key={target.source}
          className="flex flex-wrap items-baseline gap-x-2 text-caption-1-regular text-text-tertiary"
        >
          <span className="shrink-0 text-text-secondary">{engineLabel(target.engine)}</span>
          <span className="min-w-0 break-all font-mono" title={target.path}>
            {target.path}
          </span>
          <span className="shrink-0">
            {target.writable
              ? t("mcpHub.writable")
              : t(`mcpHub.reason.${target.reasonCode ?? "unverified_write"}`)}
            {target.exists ? "" : ` · ${t("mcp.sources.missing")}`}
          </span>
        </span>
      ))}
    </div>
  );
}

export function McpHubView({ onChanged }: { onChanged?: () => void }) {
  const { t } = useTranslation();
  const [list, setList] = useState<McpHubList | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [syncing, setSyncing] = useState<McpHubServer | null>(null);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<{ server: McpHubServer; presence: McpHubPresence } | null>(
    null,
  );
  const refreshAction = useActionFeedback({ spin: true });
  const sequence = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      sequence.current += 1;
    };
  }, []);

  const reload = useCallback(async () => {
    const current = ++sequence.current;
    setLoading(true);
    try {
      const payload = await mcpApi.hubList();
      if (!mounted.current || sequence.current !== current) return;
      setList(payload);
      setError(null);
    } catch (loadError) {
      if (!mounted.current || sequence.current !== current) return;
      setError(loadError instanceof Error ? loadError.message : String(loadError));
      throw loadError;
    } finally {
      if (mounted.current && sequence.current === current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload().catch(() => undefined);
  }, [reload]);

  const servers = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const all = list?.servers ?? [];
    return needle ? all.filter((server) => server.name.toLowerCase().includes(needle)) : all;
  }, [list, query]);

  const written = (message: string | null) => {
    setNotice(message);
    void reload().catch(() => undefined);
    onChanged?.();
  };

  const confirmRemove = () => {
    const target = removing;
    setRemoving(null);
    if (!target) return;
    setError(null);
    setNotice(null);
    void mcpApi
      .hubRemove(target.presence, target.server.name)
      .then(() =>
        written(
          t("mcpHub.removed", {
            engine: engineLabel(target.presence.engine),
            name: target.server.name,
          }),
        ),
      )
      .catch((removeError: unknown) => {
        setError(removeError instanceof Error ? removeError.message : String(removeError));
        void reload().catch(() => undefined);
      });
  };

  const targets = list?.targets ?? [];
  return (
    <div className="flex w-full flex-col gap-3">
      <p className="text-caption-1-regular text-text-secondary">{t("mcpHub.intro")}</p>
      <div className="flex items-center gap-2">
        <Input
          aria-label={t("mcpHub.searchPlaceholder")}
          placeholder={t("mcpHub.searchPlaceholder")}
          value={query}
          onChange={setQuery}
          leadingIcon={Search}
          size="small"
          className="flex-1"
        />
        <Button
          variant="secondary"
          size="small"
          leadingIcon={Plus}
          disabled={!list}
          onClick={() => {
            setNotice(null);
            setAdding(true);
          }}
        >
          {t("mcpHub.add")}
        </Button>
        <Button
          variant="secondary"
          size="small"
          disabled={refreshAction.feedback === "running"}
          onClick={() => {
            if (refreshAction.feedback === "running") return;
            void refreshAction.start(() => reload()).catch(() => undefined);
          }}
        >
          <span className="inline-flex items-center gap-1">
            <ActionFeedbackIcon icon={RefreshCw} feedback={refreshAction.feedback} spin />
            {t("common.refresh")}
          </span>
        </Button>
      </div>
      {notice ? (
        <p role="status" className="text-body-2-regular text-state-success-text">
          {notice}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-body-2-regular text-text-error-primary">
          {error}
        </p>
      ) : null}
      {(list?.errors ?? []).map((sourceError) => (
        <p
          key={`${sourceError.source}:${sourceError.path}`}
          role="alert"
          className="rounded-2lg border border-separator-border px-3 py-2 text-caption-1-regular"
        >
          <span className="text-text-error-primary">{sourceError.message}</span>
          <span className="ml-2 break-all font-mono text-text-tertiary">{sourceError.path}</span>
        </p>
      ))}
      {loading && !list ? (
        <CenteredSpinner className="py-10" />
      ) : servers.length === 0 ? (
        <EmptyState className="py-6">
          <p className="text-body-2-regular">
            {query.trim() ? t("mcpHub.noMatch") : t("mcpHub.empty")}
          </p>
        </EmptyState>
      ) : (
        <ul className="flex flex-col gap-1">
          {servers.map((server) => (
            <ServerRow
              key={server.name}
              server={server}
              onSync={() => {
                setNotice(null);
                setSyncing(server);
              }}
              onRemove={(presence) => setRemoving({ server, presence })}
            />
          ))}
        </ul>
      )}
      {list ? <TargetsNote targets={targets} /> : null}
      {syncing ? (
        <McpHubSyncDialog
          server={syncing}
          onClose={() => setSyncing(null)}
          onWritten={(message) => written(message)}
        />
      ) : null}
      {adding ? (
        <McpHubAddDialog
          targets={targets}
          onClose={() => setAdding(false)}
          onWritten={(message) => written(message)}
        />
      ) : null}
      {removing ? (
        <ConfirmDialog
          danger
          message={t("mcpHub.removeConfirm", {
            engine: engineLabel(removing.presence.engine),
            name: removing.server.name,
          })}
          confirmLabel={t("mcpHub.removeAction")}
          onConfirm={confirmRemove}
          onCancel={() => setRemoving(null)}
        >
          <p className="mt-2 text-caption-1-regular text-text-secondary">
            {t("mcpHub.removeDetail")}
          </p>
          <p className="mt-1 break-all font-mono text-caption-1-regular text-text-tertiary">
            {removing.presence.path}
          </p>
        </ConfirmDialog>
      ) : null}
    </div>
  );
}
