import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/base/buttons/button";
import { useChatStore } from "@/features/chat/store";
import { sessionKey } from "@/features/chat/store/persistence";
import { dismissCenterSurfaces } from "@/features/chat/center-surfaces";
import { focusComposerWhenVisible } from "@/features/chat/focus-composer";
import { composerBridgeRef } from "@/features/chat/split/composer-bridge";
import { formatPageNotes, pickLabel, usePageNotes, useTabNotes, type PagePick } from "./page-notes";

/** Where the note about the picked element is written. It sits below the page
 *  and belongs to the app, so the page cannot read what is typed. */
function NoteComposer({ tabId, pick, text }: { tabId: string; pick: PagePick; text: string }) {
  const { t } = useTranslation();
  const { write, save, cancel } = usePageNotes.getState();
  return (
    <div className="flex shrink-0 flex-col gap-1.5 border-t border-separator-border bg-background-secondary-default px-3 py-2">
      <span className="truncate text-caption-1-medium text-text-secondary" title={pick.selector}>
        {t("browser.notes.noteOn", { target: pickLabel(t, pick) })}
      </span>
      <textarea
        autoFocus
        aria-label={t("browser.notes.placeholder")}
        placeholder={t("browser.notes.placeholder")}
        value={text}
        rows={3}
        onChange={(event) => write(tabId, event.target.value)}
        onKeyDown={(event) => {
          // Enter and Escape also confirm and cancel an IME candidate.
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            save(tabId);
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            cancel(tabId);
          }
        }}
        className="w-full resize-y rounded-md border border-border-button-default bg-background-primary-default px-2 py-1.5 text-body-2-regular text-text-primary outline-none placeholder:text-text-tertiary focus:border-border-focus-ring"
      />
      <div className="flex justify-end gap-2">
        <Button size="xs" variant="ghost" onClick={() => cancel(tabId)}>
          {t("common.cancel")}
        </Button>
        <Button size="xs" variant="primary" disabled={!text.trim()} onClick={() => save(tabId)}>
          {t("browser.notes.add")}
        </Button>
      </div>
    </div>
  );
}

/** The notes on this tab, and「发给 Agent」: writes them into the current
 *  conversation's composer as one message (not sent, so the user can add to
 *  it). */
function NotesBar({ tabId }: { tabId: string }) {
  const { t } = useTranslation();
  const { notes } = useTabNotes(tabId);
  const hasConversation = useChatStore((s) => s.active !== null);
  const [expanded, setExpanded] = useState(false);
  const { remove, clear, save, stop } = usePageNotes.getState();
  if (notes.length === 0) return null;
  const send = () => {
    const { active, drafts, setDraft } = useChatStore.getState();
    if (!active) return;
    // A note that is typed but not added yet is meant to go along.
    save(tabId);
    const all = usePageNotes.getState().byTab[tabId]?.notes ?? notes;
    const message = formatPageNotes(t, all, active.workspacePath);
    const key = sessionKey(active.engine, active.sessionId, active.workspacePath);
    const previous = drafts[key] ?? "";
    setDraft(key, previous ? `${previous}\n\n${message}` : message);
    clear(tabId);
    stop(tabId);
    dismissCenterSurfaces();
    focusComposerWhenVisible(composerBridgeRef);
  };
  return (
    <div className="flex shrink-0 flex-col border-t border-separator-border bg-background-secondary-default">
      {expanded && (
        <ol className="max-h-48 overflow-auto px-3 pt-2">
          {notes.map((note, index) => (
            <li key={note.id} className="flex items-start gap-2 py-1 text-caption-1-regular">
              <span className="shrink-0 text-text-tertiary tabular-nums">{index + 1}</span>
              <span className="min-w-0 flex-1 break-words">
                <span className="text-text-tertiary">{pickLabel(t, note.pick)}</span>{" "}
                <span className="whitespace-pre-wrap text-text-primary">{note.text}</span>
              </span>
              <button
                type="button"
                className="shrink-0 cursor-pointer text-text-tertiary hover:text-text-error-primary"
                onClick={() => remove(tabId, note.id)}
              >
                {t("browser.notes.remove")}
              </button>
            </li>
          ))}
        </ol>
      )}
      <div className="flex items-center gap-2 px-3 py-2">
        <button
          type="button"
          aria-expanded={expanded}
          className="shrink-0 cursor-pointer text-caption-1-medium text-text-secondary hover:text-text-primary"
          onClick={() => setExpanded((value) => !value)}
        >
          {t("browser.notes.count", { count: notes.length })}
        </button>
        <span className="min-w-0 flex-1 truncate text-caption-1-regular text-text-tertiary">
          {hasConversation ? "" : t("browser.notes.noSession")}
        </span>
        <Button size="xs" variant="ghost" onClick={() => clear(tabId)}>
          {t("browser.notes.discard")}
        </Button>
        <Button size="xs" variant="primary" disabled={!hasConversation} onClick={send}>
          {t("browser.notes.send")}
        </Button>
      </div>
    </div>
  );
}

/** Everything「标注页面」shows below the page. Native webviews cover any HTML
 *  put over them, so nothing here can float above it. */
export function PageNotes({ tabId }: { tabId: string }) {
  const { t } = useTranslation();
  const { picking, error, draft } = useTabNotes(tabId);
  const stop = usePageNotes((s) => s.stop);
  return (
    <>
      {error !== null && (
        <p
          role="alert"
          className="shrink-0 border-t border-separator-border px-3 py-2 text-caption-1-regular break-words text-text-error-primary"
        >
          {t("browser.notes.failed", { error })}
        </p>
      )}
      {draft ? (
        <NoteComposer tabId={tabId} pick={draft.pick} text={draft.text} />
      ) : (
        picking && (
          <div className="flex shrink-0 items-center gap-2 border-t border-separator-border bg-background-secondary-default px-3 py-1.5">
            <span role="status" className="min-w-0 flex-1 text-caption-1-regular text-text-secondary">
              {t("browser.notes.hint")}
            </span>
            <Button size="xs" variant="ghost" onClick={() => stop(tabId)}>
              {t("browser.notes.done")}
            </Button>
          </div>
        )
      )}
      <NotesBar tabId={tabId} />
    </>
  );
}
