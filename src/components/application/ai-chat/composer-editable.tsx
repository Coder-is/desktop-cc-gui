import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
} from "react";
import { useTranslation } from "react-i18next";
import {
  COMPOSER_INSERTING_ATTR,
  extractText,
  insertPastedText,
  macFunctionKeyMove,
  MAC_FUNCTION_KEY_RE,
  stripMacFunctionKeys,
  withoutMacFunctionKeys,
} from "@/components/application/ai-chat/file-tags";
import { readClipboardFiles } from "@/components/application/ai-chat/clipboard-files";
import { ipc } from "@/lib/ipc";
import { isWeb } from "@/lib/transport";
import { type FileMentionMenuHandle } from "@/components/application/ai-chat/file-mention-menu";
import { type SlashCommandMenuHandle } from "@/components/application/ai-chat/slash-command-menu";
import { type BotMenuHandle } from "@/components/application/ai-chat/bot-menu";
import { type PromptMenuHandle } from "@/components/application/ai-chat/prompt-menu";
import { cx } from "@/utils/cx";

/**
 * ComposerEditable — the composer's contentEditable field and its event
 * wiring: IME composition gating (WKWebView fires `compositionend` BEFORE
 * the Enter keydown that commits the candidate, so Enter is gated on a sync
 * ref plus the IME keyCode 229), mention-picker key
 * delegation, ghost-text and suggestion Tab accept, ArrowUp/ArrowDown history recall, the
 * configured send gesture, and file/text paste. All state lives in
 * the composer and arrives as props.
 */
export function ComposerEditable({
  editableRef,
  sendShortcut,
  mentionOpen,
  slashOpen,
  botOpen,
  promptOpen,
  completionSuffix,
  acceptCompletion,
  setEditableText,
  handleHistoryKeyDown,
  resetHistoryNavigation,
  mentionMenuRef,
  slashMenuRef,
  botMenuRef,
  promptMenuRef,
  isComposingRef,
  setIsComposing,
  emitChange,
  syncTags,
  updateTriggers,
  disabled,
  onSubmit,
  onPasteImages,
  onPastePaths,
  manualHeightPx,
  placeholder,
  suggestion,
}: {
  editableRef: RefObject<HTMLDivElement>;
  sendShortcut: "enter" | "cmdEnter";
  /** A mention trigger is active: gates the ghost completion + key delegation. */
  mentionOpen: boolean;
  /** A `/` command trigger is active: same gating as mentionOpen. */
  slashOpen: boolean;
  /** A `#` bot trigger is active: same gating as mentionOpen. */
  botOpen: boolean;
  /** A `!` prompt trigger is active: same gating as mentionOpen. */
  promptOpen: boolean;
  /** Ghost-text history suffix painted after the caret ("" = none). */
  completionSuffix: string;
  /** Accept the ghost suggestion: returns the full text, or null. */
  acceptCompletion: () => string | null;
  setEditableText: (text: string) => void;
  handleHistoryKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => boolean;
  /** Editing a recalled prompt ends history navigation without changing text. */
  resetHistoryNavigation: () => void;
  mentionMenuRef: MutableRefObject<FileMentionMenuHandle | null>;
  slashMenuRef: MutableRefObject<SlashCommandMenuHandle | null>;
  botMenuRef: MutableRefObject<BotMenuHandle | null>;
  promptMenuRef: MutableRefObject<PromptMenuHandle | null>;
  isComposingRef: MutableRefObject<boolean>;
  setIsComposing: (composing: boolean) => void;
  emitChange: () => void;
  syncTags: () => void;
  /** Re-derive completion triggers (`/` first, then `@`) after real input. */
  updateTriggers: () => void;
  disabled: boolean;
  onSubmit?: (value: string) => void;
  onPasteImages?: (files: File[]) => void;
  /** Clipboard files with a resolvable path: routed exactly like a drop
   *  (images become attachments, other files `@path` mentions at the caret).
   *  Absent = no active session: pasted files stay ignored. */
  onPastePaths?: (paths: string[]) => void;
  /** Explicit editable-area height; null = auto-grow layout. */
  manualHeightPx: number | null;
  /** 覆盖占位提示。发送被前置条件挡住时用它说明缺什么——默认文案写着
   *  「Enter 发送」，而那种状态下 Enter 会被丢弃（见 onKeyDown 的守卫）。 */
  placeholder?: string;
  /** A guess at the next message, in place of the placeholder; only ever set
   *  while the field is empty. */
  suggestion?: {
    text: string;
    /** The button beside the field that accepts it, too. */
    buttonId: string;
    accept: () => void;
    dismiss?: () => void;
  };
}) {
  const { t } = useTranslation();
  /** Resolve pasted files to absolute paths and hand them over: the webview
   *  hides Finder / Explorer paths behind opaque blobs, so the host reads the
   *  OS clipboard. `text/uri-list` is used only after a successful empty
   *  native read; a failed read must not resurrect stale event paths. */
  const routePastedFiles = useCallback(
    (uriPaths: string[], fallback?: () => void) => {
      if (!onPastePaths) return;
      const native = isWeb
        ? Promise.resolve({ paths: [] as string[], changeCount: null })
        : ipc.clipboardFileSnapshot();
      void native.then(
        ({ paths: nativePaths }) => {
          const paths = nativePaths.length > 0 ? nativePaths : uriPaths;
          if (paths.length > 0) onPastePaths(paths);
          else fallback?.();
        },
        () => {
          // Image bytes belong to this paste event and remain a valid
          // fallback; uri-list paths do not prove the current OS contents.
          fallback?.();
        },
      );
    },
    [onPastePaths],
  );
  /** The last key press was the plain-paste gesture (Ctrl/⌘+Shift+V): a long
   *  text then goes into the field as it is instead of becoming a card. */
  const pasteAsIsRef = useRef(false);
  // Send gesture labels name the real modifier: ⌘ on macOS, Ctrl elsewhere.
  const isMac = navigator.platform.includes("Mac");

  // Some macOS IMEs (Baidu Pinyin) deliver arrow / Home / End presses as
  // text: U+F702 for ←, U+F703 for → … Without this an arrow press inserts
  // an invisible character (a box on screen, sent to the model as-is) and the
  // caret does not move. Cancel such an insert and make the move it stands
  // for. Inserts that cannot be cancelled (IME commits) are cleaned up in
  // onInput / onCompositionEnd.
  useEffect(() => {
    const el = editableRef.current;
    if (!el) return;
    const onBeforeInput = (event: InputEvent) => {
      const data = event.data;
      if (!data || !event.inputType.startsWith("insert")) return;
      MAC_FUNCTION_KEY_RE.lastIndex = 0;
      if (!MAC_FUNCTION_KEY_RE.test(data) || withoutMacFunctionKeys(data) !== "") return;
      if (!event.cancelable) return;
      event.preventDefault();
      const selection = window.getSelection();
      for (const ch of data) {
        const move = macFunctionKeyMove(ch);
        if (move && selection) selection.modify?.("move", move[0], move[1]);
      }
    };
    el.addEventListener("beforeinput", onBeforeInput);
    return () => el.removeEventListener("beforeinput", onBeforeInput);
  }, [editableRef]);

  return (
    <div
      ref={editableRef}
      contentEditable
      role="textbox"
      aria-multiline="true"
      aria-label={t("chat.send")}
      aria-describedby={suggestion?.buttonId}
      data-suggested={suggestion && ""}
      data-placeholder={suggestion?.text ?? placeholder ?? (sendShortcut === "cmdEnter"
        ? t(isMac ? "chat.inputPlaceholderCmdEnter" : "chat.inputPlaceholderCmdEnterCtrl")
        : t("chat.inputPlaceholder"))}
      data-completion-suffix={mentionOpen || slashOpen || botOpen || promptOpen ? undefined : completionSuffix || undefined}
      onInput={() => {
        // insertTextAtCaret's editing command fires input mid-insert. Acting
        // on it (especially syncTags → innerHTML) wipes the undo step the
        // command just opened. The caller emits once the insert returns.
        if (editableRef.current?.hasAttribute(COMPOSER_INSERTING_ATTR)) return;
        if (!isComposingRef.current && editableRef.current) stripMacFunctionKeys(editableRef.current);
        emitChange();
        syncTags();
        if (!isComposingRef.current) updateTriggers();
      }}
      onCompositionStart={() => {
        isComposingRef.current = true;
        setIsComposing(true);
        // IME keydowns bypass shortcuts, including the key that normally
        // leaves history navigation. Reset now so later arrows keep edits.
        resetHistoryNavigation();
      }}
      onCompositionEnd={() => {
        isComposingRef.current = false;
        setIsComposing(false);
        if (editableRef.current) stripMacFunctionKeys(editableRef.current);
        // Composition commits text without an input event in WKWebView.
        emitChange();
        syncTags();
        updateTriggers();
      }}
      onKeyDown={(event) => {
        pasteAsIsRef.current =
          event.code === "KeyV" && event.shiftKey && (event.ctrlKey || event.metaKey);
        // Leave active composition to the IME. WebKit can report the final
        // candidate-confirming Enter after compositionend; keyCode 229 still
        // identifies it. Preserve IME default behavior and let the next
        // independent Enter send immediately.
        if (event.nativeEvent.isComposing || isComposingRef.current) return;
        if (event.nativeEvent.keyCode === 229) return;
        // An open mention picker owns arrows/Enter/Tab/Escape (never
        // mid-IME: those keys belong to the candidate window).
        if (mentionOpen && mentionMenuRef.current?.handleKey(event.key)) {
          event.preventDefault();
          return;
        }
        // An open `/` picker owns the same keys (same IME gating).
        if (slashOpen && slashMenuRef.current?.handleKey(event.key)) {
          event.preventDefault();
          return;
        }
        // An open `#` bot picker owns the same keys (same IME gating).
        if (botOpen && botMenuRef.current?.handleKey(event.key)) {
          event.preventDefault();
          return;
        }
        // An open `!` prompt picker owns the same keys (same IME gating).
        if (promptOpen && promptMenuRef.current?.handleKey(event.key)) {
          event.preventDefault();
          return;
        }
        // Tab accepts the ghost-text history completion (never mid-IME).
        if (event.key === "Tab" && completionSuffix) {
          event.preventDefault();
          const full = acceptCompletion();
          if (full !== null) setEditableText(full);
          return;
        }
        // Same for the guess at the next message. Enter never takes it: what
        // is sent has to be in the field first.
        if (suggestion && event.key === "Tab" && !event.shiftKey) {
          event.preventDefault();
          suggestion.accept();
          return;
        }
        if (suggestion?.dismiss && event.key === "Escape") {
          event.preventDefault();
          suggestion.dismiss();
          return;
        }
        // ArrowUp/ArrowDown recall submitted prompts from history.
        if (handleHistoryKeyDown(event)) return;
        if (event.key !== "Enter") return;
        // "cmdEnter": only ⌘/Ctrl+Enter sends; bare Enter falls through to
        // the contentEditable default and inserts a newline.
        const meta = event.metaKey || event.ctrlKey;
        if (sendShortcut === "cmdEnter" ? !meta : event.shiftKey) return;
        event.preventDefault();
        // Fires while streaming too: the host queues the message behind the
        // active turn instead of dropping it.
        const el = editableRef.current;
        if (!disabled && el) onSubmit?.(withoutMacFunctionKeys(extractText(el)));
      }}
      onPaste={(event) => {
        const { imageFiles, otherFiles, uriPaths } = readClipboardFiles(
          event.clipboardData,
        );
        const text = event.clipboardData?.getData("text/plain") ?? "";
        // Files copied in the OS: image bytes keep the data-URL pipeline (a
        // screenshot has no path), every other file resolves to a path and is
        // routed like a drop — attachment for images, `@path` otherwise.
        if (imageFiles.length > 0 || otherFiles.length > 0 || uriPaths.length > 0) {
          event.preventDefault();
          if (otherFiles.length > 0 || uriPaths.length > 0) {
            routePastedFiles(uriPaths, () => {
              if (imageFiles.length > 0) onPasteImages?.(imageFiles);
            });
          } else {
            onPasteImages?.(imageFiles);
          }
          return;
        }
        // No text to insert: a Finder copy may hide every file flavor from
        // the event. The probe is a no-op when the clipboard holds no file.
        if (text === "") {
          event.preventDefault();
          routePastedFiles([]);
          return;
        }
        // Plain text only: clipboard HTML must not leak markup (spans,
        // styles) into the editable — chips are the only allowed markup.
        event.preventDefault();
        const el = editableRef.current;
        if (!el) return;
        insertPastedText(el, text, pasteAsIsRef.current);
        pasteAsIsRef.current = false;
        emitChange();
        syncTags();
      }}
      style={manualHeightPx != null ? { height: manualHeightPx } : undefined}
      className={cx(
        "composer-editable w-full min-w-0 overflow-y-auto bg-transparent px-1.5 py-1 text-body-regular text-text-primary caret-accent-500 outline-none",
        manualHeightPx == null && "max-h-40 min-h-[52px]",
      )}
    />
  );
}
