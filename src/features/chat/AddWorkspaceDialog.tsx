import { useState } from "react";
import { useTranslation } from "react-i18next";
import Folder from "lucide-react/dist/esm/icons/folder";
import FolderPlus from "lucide-react/dist/esm/icons/folder-plus";
import X from "lucide-react/dist/esm/icons/x";
import { ModalShell } from "@/components/dialogs";
import { Button } from "@/components/base/buttons/button";
import { Input } from "@/components/base/input/input";
import { pickDirectories } from "@/lib/platform";
import { addWorkspacesWithName } from "./add-workspace";

/** Last path segment for the folder row title (either separator, trailing
 *  separators ignored); the full path stays on the second line. */
function folderName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  return trimmed.split(/[\\/]/).pop() || path;
}

/**
 * Sidebar 工作区 › add button, laid out after Codex's "Create project": an
 * optional name, then the source folders picked on this computer (the native
 * picker allows several at once; picking again adds to the list, duplicates
 * collapse), then 添加. Registration and the name rule live in
 * `addWorkspacesWithName`. Registration errors surface in the page error
 * banner like the old direct-picker path, so the dialog always closes.
 */
export function AddWorkspaceDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const [name, setName] = useState("");
  const [folders, setFolders] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  const pickFolders = async () => {
    let picked: string[] = [];
    try {
      picked = await pickDirectories(t("chat.addWorkspace"));
    } catch {
      return;
    }
    const cleaned = picked.map((path) => path.trim()).filter(Boolean);
    if (cleaned.length > 0) setFolders((prev) => [...new Set([...prev, ...cleaned])]);
  };

  const submit = async () => {
    if (folders.length === 0 || busy) return;
    setBusy(true);
    try {
      await addWorkspacesWithName(folders, name, (error) =>
        t("chat.addWorkspaceNameFailed", { error }),
      );
    } finally {
      onClose();
    }
  };

  return (
    <ModalShell
      onClose={onClose}
      label={t("chat.addWorkspace")}
      className="w-[460px] max-w-[calc(100vw-32px)] p-5"
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
        className="flex flex-col gap-4"
      >
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-title-3-semibold text-text-primary">{t("chat.addWorkspace")}</h2>
          <button
            type="button"
            aria-label={t("common.close")}
            title={t("common.close")}
            onClick={onClose}
            className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-foreground-icon-secondary transition-colors duration-150 hover:bg-background-primary-hover hover:text-foreground-icon-primary"
          >
            <X className="size-4" aria-hidden />
          </button>
        </div>
        <Input
          autoFocus
          value={name}
          onChange={setName}
          leadingIcon={Folder}
          placeholder={t("chat.addWorkspaceNamePlaceholder")}
          hint={t("chat.addWorkspaceNameHint")}
        />
        <div className="flex flex-col gap-2">
          <span className="text-body-2-semibold text-text-primary">{t("chat.addWorkspaceFolders")}</span>
          <div className="flex flex-col gap-2 rounded-xl border border-border-button-default p-3">
            {folders.length === 0 ? (
              <p className="py-2 text-center text-body-2-regular text-text-tertiary">
                {t("chat.addWorkspaceFoldersEmpty")}
              </p>
            ) : (
              <ul className="flex max-h-48 flex-col gap-1 overflow-y-auto" aria-label={t("chat.addWorkspaceFolders")}>
                {folders.map((path) => {
                  const label = folderName(path);
                  return (
                    <li
                      key={path}
                      className="flex items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-background-primary-hover"
                    >
                      <Folder className="size-4 shrink-0 text-foreground-icon-secondary" aria-hidden />
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate text-body-2-medium text-text-primary">{label}</span>
                        <span className="truncate text-caption-1-regular text-text-tertiary" title={path}>
                          {path}
                        </span>
                      </span>
                      <button
                        type="button"
                        aria-label={t("chat.addWorkspaceRemoveFolder", { name: label })}
                        title={t("chat.addWorkspaceRemoveFolder", { name: label })}
                        onClick={() => setFolders((prev) => prev.filter((item) => item !== path))}
                        className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-foreground-icon-secondary transition-colors duration-150 hover:bg-background-tertiary-hover/55 hover:text-foreground-icon-primary"
                      >
                        <X className="size-3.5" aria-hidden />
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            <div className="flex justify-center">
              <Button
                type="button"
                variant="secondary"
                size="small"
                leadingIcon={FolderPlus}
                onClick={() => void pickFolders()}
              >
                {t("chat.addWorkspacePickFolders")}
              </Button>
            </div>
          </div>
        </div>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" size="small" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button type="submit" variant="primary" size="small" disabled={folders.length === 0 || busy}>
            {t("chat.addWorkspaceSubmit")}
          </Button>
        </div>
      </form>
    </ModalShell>
  );
}
