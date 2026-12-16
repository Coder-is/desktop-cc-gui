import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import ChevronDown from "lucide-react/dist/esm/icons/chevron-down";
import ChevronRight from "lucide-react/dist/esm/icons/chevron-right";
import RefreshCw from "lucide-react/dist/esm/icons/refresh-cw";
import { ActionFeedbackIcon, useActionFeedback } from "@/components/base/action-feedback";
import { Select, SelectItem } from "@/components/base/select/select";
import type { Message } from "@/lib/ipc";
import { useChatStore } from "../store";
import { sessionKey as toSessionKey } from "../store/persistence";
import { DiffBlock } from "./DiffBlock";
import type { FileChangeView } from "./reconstruct";
import { LineStats, PathLabel, TurnActionButton, TurnNoticeLine } from "./TurnChangesCard";
import { refreshTurnView, turnsSignature, useTurnChangesStore, useTurnView } from "./store";
import { createTurnEditsBuilder, displayPath, type TurnEdits, type TurnFile } from "./turns";

const EMPTY: Message[] = [];

function promptSnippet(text: string): string {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > 40 ? `${line.slice(0, 40)}…` : line;
}

function timeOf(ts: string | null): string {
  if (!ts) return "";
  const ms = /^\d+$/.test(ts) ? Number(ts) : Date.parse(ts);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function FileSection({
  file,
  view,
  workspacePath,
  focused,
}: {
  file: TurnFile;
  view: FileChangeView | undefined;
  workspacePath: string;
  focused: number;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(true);
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (focused === 0) return;
    setOpen(true);
    ref.current?.scrollIntoView({ block: "start" });
  }, [focused]);
  const note = !view
    ? t("turnChanges.reading")
    : view.pathOnly
      ? t("turnChanges.pathOnly")
      : !view.rebuilt
        ? t("turnChanges.recordsOnly")
        : null;
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <section ref={ref} data-file-key={file.key} className="border-b border-border-secondary">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="sticky top-0 z-10 flex h-8 w-full cursor-pointer items-center gap-1.5 bg-background-secondary-default px-2 text-left text-caption-1-medium hover:bg-background-secondary-hover"
      >
        <Chevron className="size-3.5 shrink-0 text-text-tertiary" aria-hidden />
        <PathLabel path={displayPath(file.path, workspacePath)} />
        {view?.created && <span className="shrink-0 text-caption-2-medium text-emerald-600">{t("turnChanges.created")}</span>}
        {view?.deleted && <span className="shrink-0 text-caption-2-medium text-red-600">{t("turnChanges.deleted")}</span>}
        <LineStats added={view?.added ?? file.added} removed={view?.removed ?? file.removed} />
      </button>
      {open && (
        <>
          {note && <p className="px-3 py-1.5 text-caption-1-regular text-text-tertiary">{note}</p>}
          {view && view.items.length > 0 && <DiffBlock items={view.items} />}
        </>
      )}
    </section>
  );
}

/** Side-panel tab: the diff of one turn of the active session (the last turn
 *  that edited files unless a card picked another), file by file. */
export function TurnChangesPanel({ workspacePath: panelWorkspace }: { workspacePath: string; visible?: boolean }) {
  const { t } = useTranslation();
  const active = useChatStore((s) => s.active);
  const key = active ? toSessionKey(active.engine, active.sessionId, active.workspacePath) : "";
  const workspacePath = active?.workspacePath ?? panelWorkspace;
  const messages = useChatStore((s) => (key ? (s.bySession[key]?.messages ?? EMPTY) : EMPTY));
  const streaming = useChatStore((s) => (key ? (s.bySession[key]?.streaming ?? false) : false));
  const build = useMemo(createTurnEditsBuilder, [key]);
  const turns = useMemo(() => build(messages, workspacePath), [build, messages, workspacePath]);
  const signature = turnsSignature(turns);
  const selection = useTurnChangesStore((s) => (key ? s.selection[key] : undefined));
  const select = useTurnChangesStore((s) => s.select);
  const refreshAction = useActionFeedback({ spin: true });
  const turn: TurnEdits | null =
    turns.find((tr) => tr.key === selection?.turnKey) ?? turns[turns.length - 1] ?? null;
  const view = useTurnView(key, workspacePath, turns, turn, signature);

  if (!active) {
    return <p className="p-4 text-caption-1-regular text-text-tertiary">{t("turnChanges.noSession")}</p>;
  }
  if (!turn) {
    return <p className="p-4 text-caption-1-regular text-text-tertiary">{t("turnChanges.empty")}</p>;
  }
  const latest = turns[turns.length - 1];
  const labelOf = (tr: TurnEdits) =>
    tr === latest
      ? t("turnChanges.lastTurn")
      : [timeOf(tr.userTs), promptSnippet(tr.userText)].filter(Boolean).join(" · ") || t("turnChanges.earlierTurn");
  const viewOf = (file: TurnFile) => view?.files.find((f) => f.key === file.key);
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="turn-changes-panel">
      <div className="flex items-center gap-2 border-b border-border-secondary px-2 py-1.5">
        <Select
          aria-label={t("turnChanges.pickTurn")}
          selectedKey={turn.key}
          onSelectionChange={(k) => select(key, String(k))}
          size="sm"
          className="min-w-0 max-w-[60%] shrink"
          triggerClassName="h-7 rounded-md px-2 py-0 text-caption-1-medium shadow-none"
          popoverClassName="w-[320px]"
        >
          {[...turns].reverse().map((tr) => (
            <SelectItem key={tr.key} id={tr.key} textValue={labelOf(tr)}>
              <span className="truncate">{labelOf(tr)}</span>
            </SelectItem>
          ))}
        </Select>
        <LineStats added={view?.added ?? turn.added} removed={view?.removed ?? turn.removed} />
        {view?.state === "undone" && (
          <span className="shrink-0 rounded bg-background-tertiary-default px-1.5 text-caption-2-medium text-text-secondary">
            {t("turnChanges.undoneBadge")}
          </span>
        )}
        <div className="flex-1" />
        <button
          type="button"
          onClick={() => {
            if (refreshAction.feedback === "running") return;
            void refreshAction
              .start(() => refreshTurnView({ sessionKey: key, workspacePath, turns, turn, signature }))
              .catch(() => undefined);
          }}
          title={t("turnChanges.refresh")}
          aria-label={t("turnChanges.refresh")}
          className="grid size-7 shrink-0 cursor-pointer place-items-center rounded-md text-foreground-icon-secondary hover:bg-background-secondary-hover hover:text-foreground-icon-primary"
        >
          <ActionFeedbackIcon icon={RefreshCw} feedback={refreshAction.feedback} spin iconClassName="size-3.5" />
        </button>
        <TurnActionButton
          sessionKey={key}
          workspacePath={workspacePath}
          turn={turn}
          view={view}
          streaming={streaming}
          compact
        />
      </div>
      <TurnNoticeLine sessionKey={key} turnKey={turn.key} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        {turn.files.map((file) => (
          <FileSection
            key={`${turn.key}:${file.key}`}
            file={file}
            view={viewOf(file)}
            workspacePath={workspacePath}
            focused={selection?.turnKey === turn.key && selection.fileKey === file.key ? selection.nonce : 0}
          />
        ))}
      </div>
    </div>
  );
}
