import { useCallback, useEffect, useMemo, useState } from "react";
import type { Key } from "react";
import { useTranslation } from "react-i18next";
import ArchiveRestore from "lucide-react/dist/esm/icons/archive-restore";
import Trash2 from "lucide-react/dist/esm/icons/trash-2";
import { Button } from "@/components/base/buttons/button";
import { Checkbox } from "@/components/base/checkbox/checkbox";
import { Select, SelectItem } from "@/components/base/select/select";
import {
  SettingsCard,
  SettingsSectionLabel,
} from "@/components/application/settings/settings-rows";
import { ConfirmDialog } from "@/components/dialogs";
import { EngineIcon } from "@/components/foundations/icons/engine-icon";
import { listenSessionsChanged } from "@/lib/events";
import { ipc, type SessionMeta } from "@/lib/ipc";
import { useChatStore } from "@/features/chat/store";

const ALL_WORKSPACES = "*";
/** Failures named one by one in a bulk summary; the rest are counted. */
const BULK_FAILURES_LISTED = 3;

const sessionTitle = (session: SessionMeta) =>
  session.customTitle || session.title || session.sessionId.slice(0, 8);

const sessionKeyOf = (session: SessionMeta) => `${session.engine}/${session.sessionId}`;

const pathName = (path: string) =>
  path.split(/[\\/]/).filter(Boolean).at(-1) || path;

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Unarchive one session: the same call the row's 「恢复」 makes. */
const restoreArchived = (session: SessionMeta) =>
  ipc.restoreSession(session.engine, session.sessionId);

/** Permanently delete one archived session: the same path the row's 「删除」
 *  takes (remote rows go through the remote delete, then lose the marker). */
async function deleteArchived(session: SessionMeta) {
  if (session.remote && session.remotePath) {
    await ipc.deleteRemoteSession(
      session.workspacePath,
      session.engine,
      session.sessionId,
      session.remotePath,
    );
    // Remote rows have no local sessions-table record, so their archive
    // marker is cleared explicitly after the original remote delete path.
    await ipc.restoreSession(session.engine, session.sessionId);
  } else {
    // Local deletion also removes the archive marker in the same DB tx.
    await ipc.deleteSession(session.engine, session.sessionId);
  }
}

/** Settings archive manager: app-owned markers hide sessions without moving
 * native CLI files. The archived snapshot keeps remote/plugin sessions
 * restorable and deletable even though they have no local history row.
 * Rows can be ticked to unarchive or delete several at once; each one still
 * goes through the single-row call, one after another. */
export function ArchivedSessionsSection() {
  const { t, i18n } = useTranslation();
  const workspaces = useChatStore((s) => s.workspaces);
  const [sessions, setSessions] = useState<SessionMeta[]>([]);
  const [workspacePath, setWorkspacePath] = useState(ALL_WORKSPACES);
  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<SessionMeta | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [confirmBulkDelete, setConfirmBulkDelete] = useState(false);

  const refresh = useCallback(async () => {
    try {
      setSessions(await ipc.listArchivedSessions());
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const unlisten = listenSessionsChanged(() => void refresh());
    return () => {
      void unlisten.then((off) => off());
    };
  }, [refresh]);

  // Building an Intl formatter is slow; do it once per locale, not per row.
  const dateFormatter = useMemo(
    () =>
      new Intl.DateTimeFormat(i18n.language, {
        dateStyle: "medium",
        timeStyle: "short",
      }),
    [i18n.language],
  );
  const workspaceLabels = useMemo(
    () => new Map(workspaces.map((workspace) => [workspace.path, workspace.name])),
    [workspaces],
  );
  const workspacePaths = useMemo(
    () => [...new Set(sessions.map((session) => session.workspacePath))],
    [sessions],
  );
  const visible = useMemo(
    () =>
      workspacePath === ALL_WORKSPACES
        ? sessions
        : sessions.filter((session) => session.workspacePath === workspacePath),
    [sessions, workspacePath],
  );
  const grouped = useMemo(() => {
    const groups = new Map<string, SessionMeta[]>();
    for (const session of visible) {
      const list = groups.get(session.workspacePath) ?? [];
      list.push(session);
      groups.set(session.workspacePath, list);
    }
    return [...groups.entries()];
  }, [visible]);
  // Only ticked rows that are still listed and shown count: a row that left
  // the archive (restored elsewhere) or sits behind the workspace filter is
  // never acted on.
  const chosen = useMemo(
    () => visible.filter((session) => selected.has(sessionKeyOf(session))),
    [visible, selected],
  );
  const allChosen = visible.length > 0 && chosen.length === visible.length;
  const busy = bulkBusy || busyKey !== null;

  const toggle = (session: SessionMeta, on: boolean) =>
    setSelected((previous) => {
      const next = new Set(previous);
      if (on) next.add(sessionKeyOf(session));
      else next.delete(sessionKeyOf(session));
      return next;
    });
  const toggleAll = (on: boolean) =>
    setSelected(on ? new Set(visible.map(sessionKeyOf)) : new Set());

  const run = async (session: SessionMeta, action: () => Promise<void>) => {
    const key = sessionKeyOf(session);
    setBusyKey(key);
    setError(null);
    try {
      await action();
      await refresh();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusyKey(null);
    }
  };

  const restore = (session: SessionMeta) => run(session, () => restoreArchived(session));

  const permanentlyDelete = (session: SessionMeta) => run(session, () => deleteArchived(session));

  /** One call per ticked row, in order; the failures are summed up at the end
   *  and stay ticked so they can be retried. */
  const runBulk = async (
    targets: SessionMeta[],
    action: (session: SessionMeta) => Promise<void>,
    partialKey: "sessionKit.restoreSelectedPartial" | "sessionKit.deleteSelectedPartial",
  ) => {
    if (targets.length === 0) return;
    setBulkBusy(true);
    setError(null);
    try {
      const failures: { session: SessionMeta; error: string }[] = [];
      for (const session of targets) {
        try {
          await action(session);
        } catch (e) {
          failures.push({ session, error: errorMessage(e) });
        }
      }
      const failed = new Set(failures.map(({ session }) => sessionKeyOf(session)));
      setSelected((previous) => {
        const next = new Set(previous);
        for (const session of targets) {
          if (!failed.has(sessionKeyOf(session))) next.delete(sessionKeyOf(session));
        }
        return next;
      });
      await refresh();
      if (failures.length > 0) {
        const listed = failures
          .slice(0, BULK_FAILURES_LISTED)
          .map(({ session, error }) => t("sessionKit.failureDetail", { name: sessionTitle(session), error }));
        if (failures.length > BULK_FAILURES_LISTED) listed.push("…");
        setError(
          t(partialKey, {
            done: targets.length - failures.length,
            failed: failures.length,
            details: listed.join(t("sessionKit.failureSeparator")),
          }),
        );
      }
    } finally {
      setBulkBusy(false);
    }
  };

  return (
    <div className="flex w-full flex-col gap-4">
      <div className="flex items-end justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <SettingsSectionLabel className="px-0">
            {t("settings.archivedSessions")}
          </SettingsSectionLabel>
          <p className="text-body-2-regular text-text-secondary">
            {t("settings.archivedSessionsDesc")}
          </p>
        </div>
        <Select
          aria-label={t("settings.archivedWorkspaceFilter")}
          size="sm"
          selectedKey={workspacePath}
          onSelectionChange={(key: Key | null) => {
            if (key == null) return;
            setWorkspacePath(String(key));
            // Ticks belong to the list they were made in.
            setSelected(new Set());
          }}
          triggerClassName="min-w-44"
        >
          <SelectItem id={ALL_WORKSPACES}>
            {t("settings.archivedAllWorkspaces")}
          </SelectItem>
          {workspacePaths.map((path) => (
            <SelectItem key={path} id={path}>
              {workspaceLabels.get(path) || pathName(path)}
            </SelectItem>
          ))}
        </Select>
      </div>

      {visible.length > 0 && (
        <div className="flex min-h-8 flex-wrap items-center gap-x-3 gap-y-2" data-archived-bulk-bar="">
          <Checkbox
            size="sm"
            isSelected={allChosen}
            isIndeterminate={chosen.length > 0 && !allChosen}
            isDisabled={busy}
            onChange={toggleAll}
          >
            {t("sessionKit.selectAll")}
          </Checkbox>
          {chosen.length > 0 && (
            <span className="text-body-2-regular tabular-nums text-text-secondary">
              {t("sessionKit.selectedCount", { count: chosen.length })}
            </span>
          )}
          <div className="ml-auto flex items-center gap-2">
            <Button
              size="small"
              variant="secondary"
              leadingIcon={ArchiveRestore}
              disabled={busy || chosen.length === 0}
              onClick={() => void runBulk(chosen, restoreArchived, "sessionKit.restoreSelectedPartial")}
            >
              {t("sessionKit.restoreSelected")}
            </Button>
            <Button
              size="small"
              variant="danger"
              leadingIcon={Trash2}
              disabled={busy || chosen.length === 0}
              onClick={() => setConfirmBulkDelete(true)}
            >
              {t("sessionKit.deleteSelected")}
            </Button>
          </div>
        </div>
      )}

      {error && (
        <p role="alert" className="text-body-2-regular text-text-error-primary">
          {t("common.error")}: {error}
        </p>
      )}

      {!loading && grouped.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-border-button-default px-4 py-8 text-center text-body-regular text-text-secondary">
          {t("settings.archivedEmpty")}
        </div>
      ) : (
        grouped.map(([path, rows]) => (
          <div key={path} className="flex w-full flex-col gap-2">
            <SettingsSectionLabel>
              {workspaceLabels.get(path) || pathName(path) || t("settings.archivedUnknownWorkspace")}
            </SettingsSectionLabel>
            <SettingsCard>
              {rows.map((session) => {
                const key = sessionKeyOf(session);
                const rowBusy = busyKey === key || bulkBusy;
                const when = session.updatedAt
                  ? dateFormatter.format(new Date(session.updatedAt))
                  : "";
                return (
                  <div
                    key={key}
                    className="flex min-h-[60px] items-center gap-3 border-b border-separator-border py-2.5 pr-2.5 last:border-b-0"
                  >
                    <Checkbox
                      size="sm"
                      isSelected={selected.has(key)}
                      isDisabled={bulkBusy}
                      onChange={(on) => toggle(session, on)}
                      aria-label={t("sessionKit.selectSession", { name: sessionTitle(session) })}
                    />
                    <EngineIcon
                      engine={session.engine}
                      size={18}
                      className="shrink-0 text-foreground-icon-secondary"
                    />
                    <div className="min-w-0 flex-1">
                      <p
                        className="truncate text-body-regular text-text-primary"
                        title={sessionTitle(session)}
                      >
                        {sessionTitle(session)}
                      </p>
                      <p className="truncate text-body-2-regular text-text-secondary">
                        {session.engine}{when ? ` · ${when}` : ""}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <Button
                        size="small"
                        variant="secondary"
                        leadingIcon={ArchiveRestore}
                        disabled={rowBusy}
                        onClick={() => void restore(session)}
                      >
                        {t("settings.restoreSession")}
                      </Button>
                      <Button
                        size="small"
                        variant="danger"
                        leadingIcon={Trash2}
                        disabled={rowBusy}
                        onClick={() => setDeleting(session)}
                      >
                        {t("common.delete")}
                      </Button>
                    </div>
                  </div>
                );
              })}
            </SettingsCard>
          </div>
        ))
      )}

      {deleting && (
        <ConfirmDialog
          danger
          message={t("settings.confirmDeleteArchivedSession", {
            name: sessionTitle(deleting),
          })}
          onCancel={() => setDeleting(null)}
          onConfirm={() => {
            const session = deleting;
            setDeleting(null);
            void permanentlyDelete(session);
          }}
        />
      )}

      {confirmBulkDelete && (
        <ConfirmDialog
          danger
          message={t("sessionKit.confirmDeleteSelected", { count: chosen.length })}
          confirmLabel={t("sessionKit.deleteSelected")}
          onCancel={() => setConfirmBulkDelete(false)}
          onConfirm={() => {
            const targets = chosen;
            setConfirmBulkDelete(false);
            void runBulk(targets, deleteArchived, "sessionKit.deleteSelectedPartial");
          }}
        />
      )}
    </div>
  );
}
