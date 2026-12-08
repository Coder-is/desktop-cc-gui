import { useTranslation } from "react-i18next";
import { Button } from "@/components/base/buttons/button";
import { cx } from "@/utils/cx";
import { useGitStore } from "./store";

interface CommitFooterProps {
  workspacePath: string;
  stagedCount: number;
  /** A commit is already in flight. */
  busy: boolean;
  commitMsg: string;
  onCommitMsgChange: (msg: string) => void;
  run: (key: string, action: () => Promise<unknown>) => void;
  /** Total files currently selected for commit */
  selectedCount?: number;
  /** Custom handler when committing selected files (auto-stages selected before commit) */
  onCommitSelected?: (push: boolean) => Promise<void>;
}

/** Commit message box + commit button pinned to the bottom of the panel. */
export function CommitFooter({
  workspacePath,
  stagedCount,
  busy,
  commitMsg,
  onCommitMsgChange,
  run,
  selectedCount,
  onCommitSelected,
}: CommitFooterProps) {
  const { t } = useTranslation();
  const disabled =
    (selectedCount !== undefined ? selectedCount === 0 : stagedCount === 0) ||
    commitMsg.trim().length === 0 ||
    busy;
  const commit = (andPush: boolean) => {
    if (onCommitSelected) {
      // The panel's commit plan pushes once the commit (and any confirmation) is done.
      void onCommitSelected(andPush);
      return;
    }
    const message = commitMsg.trim();
    run("commit", async () => {
      await useGitStore.getState().commit(workspacePath, message);
      onCommitMsgChange("");
      if (andPush) await useGitStore.getState().push(workspacePath);
    });
  };
  return (
    <div className="flex flex-col gap-2 border-t border-separator-border p-3">
      <textarea
        value={commitMsg}
        onChange={(e) => onCommitMsgChange(e.target.value)}
        placeholder={t("git.commitMessage")}
        rows={2}
        className={cx(
          "w-full resize-none rounded-lg border border-border-button-default px-2 py-1.5",
          "text-body-medium text-text-primary placeholder:text-text-placeholder",
          "outline-none focus:border-border-focus-ring",
        )}
      />
      <div className="flex gap-2">
      <Button
        className="flex-1"
        disabled={disabled}
        onClick={() => commit(false)}
      >
        {selectedCount !== undefined && selectedCount > 0
          ? t("git.commitWithCount", { count: selectedCount })
          : t("git.commit")}
      </Button>
      <Button variant="secondary" disabled={disabled} title={t("git.commitAndPushHint")} onClick={() => commit(true)}>
        {t("git.commitAndPush")}
      </Button>
      </div>
    </div>
  );
}
