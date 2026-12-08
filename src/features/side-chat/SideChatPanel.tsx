import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import Send from "lucide-react/dist/esm/icons/send";
import { Button } from "@/components/base/buttons/button";
import { useChatStore } from "@/features/chat/store";
import { sessionKey } from "@/features/chat/store/persistence";
import { reviewEngines } from "@/features/review/review-runner";
import { cx } from "@/utils/cx";
import { SIDE_CHAT_FOCUS_EVENT, useSideChat, type SideEntry } from "./side-chat";

const Markdown = lazy(() => import("@/features/chat/components/Markdown"));
const EMPTY: SideEntry[] = [];

/** Right panel「旁问」: questions about the active conversation, answered
 *  read-only without touching it. */
export function SideChatPanel() {
  const { t } = useTranslation();
  const active = useChatStore((s) => s.active);
  const engines = useChatStore((s) => s.engines);
  const key = active ? sessionKey(active.engine, active.sessionId, active.workspacePath) : "";
  const entries = useSideChat((s) => s.threads[key]?.entries) ?? EMPTY;
  const pending = useSideChat((s) => s.threads[key]?.pending ?? false);
  const [question, setQuestion] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  const bottom = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const focus = () => input.current?.focus();
    window.addEventListener(SIDE_CHAT_FOCUS_EVENT, focus);
    return () => window.removeEventListener(SIDE_CHAT_FOCUS_EVENT, focus);
  }, []);
  useEffect(() => {
    bottom.current?.scrollIntoView?.({ block: "end" });
  }, [entries.length, pending]);

  if (!active) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-center text-body-2-regular text-text-tertiary">
        {t("sideChat.noSession")}
      </div>
    );
  }
  const supported = reviewEngines(engines).some((e) => e.id === active.engine);
  const send = () => {
    if (!question.trim() || pending || !supported) return;
    useSideChat.getState().ask(key, {
      engine: active.engine,
      workspacePath: active.workspacePath,
      messages: useChatStore.getState().bySession[key]?.messages ?? [],
      question,
    });
    setQuestion("");
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 overflow-auto px-3 py-2">
        {entries.length === 0 ? (
          <p className="text-caption-1-regular text-text-tertiary">{t("sideChat.intro")}</p>
        ) : (
          <div className="flex flex-col gap-3">
            {entries.map((entry, index) => (
              <div
                key={index}
                className={cx(
                  "text-body-2-regular",
                  entry.role === "user" && "self-end rounded-lg bg-background-secondary-default px-2.5 py-1.5 text-text-primary",
                  entry.role === "error" && "text-caption-1-regular text-text-error-primary",
                )}
              >
                {entry.role === "assistant" ? (
                  <Suspense fallback={<p className="whitespace-pre-wrap">{entry.text}</p>}>
                    <Markdown text={entry.text} workspacePath={active.workspacePath} />
                  </Suspense>
                ) : (
                  <p className="whitespace-pre-wrap">{entry.text}</p>
                )}
              </div>
            ))}
            {pending && <p className="text-caption-1-regular text-text-tertiary">{t("sideChat.thinking")}</p>}
          </div>
        )}
        <div ref={bottom} />
      </div>
      <div className="flex shrink-0 flex-col gap-1.5 border-t border-separator-border p-2">
        {!supported && <p className="text-caption-1-regular text-text-warning-primary">{t("sideChat.unsupported")}</p>}
        <textarea
          ref={input}
          aria-label={t("sideChat.placeholder")}
          placeholder={t("sideChat.placeholder")}
          value={question}
          rows={2}
          disabled={!supported}
          onChange={(event) => setQuestion(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              send();
            }
          }}
          className="w-full resize-none rounded-md border border-border-secondary bg-background-primary-default px-2 py-1.5 text-body-2-regular text-text-primary outline-none focus:border-border-focus-ring"
        />
        <div className="flex items-center justify-between gap-2">
          <span className="text-caption-1-regular text-text-tertiary">{t("sideChat.note")}</span>
          <div className="flex gap-1">
            {entries.length > 0 && (
              <Button size="xs" variant="ghost" onClick={() => useSideChat.getState().clear(key)}>
                {t("sideChat.clear")}
              </Button>
            )}
            {pending ? (
              <Button size="xs" variant="ghost" onClick={() => useSideChat.getState().cancel(key)}>
                {t("sideChat.stop")}
              </Button>
            ) : (
              <Button size="xs" variant="primary" leadingIcon={Send} disabled={!question.trim() || !supported} onClick={send}>
                {t("sideChat.ask")}
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
