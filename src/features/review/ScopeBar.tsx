import { useEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import ChevronDown from "lucide-react/dist/esm/icons/chevron-down";
import GitBranch from "lucide-react/dist/esm/icons/git-branch";
import GitCommit from "lucide-react/dist/esm/icons/git-commit-horizontal";
import Search from "lucide-react/dist/esm/icons/search";
import { Dropdown, DropdownItem, DropdownPopover, DropdownTrigger } from "@/components/base/dropdown/dropdown";
import { Select, SelectItem } from "@/components/base/select/select";
import { relativeTime } from "@/features/chat/time";
import { useGitStore } from "@/features/git/store";
import { errorText } from "@/lib/errors";
import { ipc, type GitCommitInfo } from "@/lib/ipc";
import { cx } from "@/utils/cx";
import { DEFAULT_CHOICE, useReviewStore, type ScopeChoice } from "./review-runner";

const KINDS = ["uncommitted", "branch", "commit"] as const;
const SEARCH_DELAY_MS = 200;

/** What the next review covers: the uncommitted changes, the whole branch
 *  compared with another one, or one commit. */
export function ScopeBar({ workspacePath, disabled }: { workspacePath: string; disabled: boolean }) {
  const { t } = useTranslation();
  const choice = useReviewStore((s) => s.choices[workspacePath]) ?? DEFAULT_CHOICE;
  const pickKind = (kind: ScopeChoice["kind"]) => {
    const { choose } = useReviewStore.getState();
    const current = () => useReviewStore.getState().choices[workspacePath] ?? DEFAULT_CHOICE;
    choose(workspacePath, { kind });
    // Start from the likely answer. A failure leaves the picker empty, and
    // opening it asks again; a pick made meanwhile stays.
    if (kind === "branch" && choice.base === null) {
      ipc.gitReviewBase(workspacePath).then(
        (base) => base !== null && current().base === null && choose(workspacePath, { base }),
        () => undefined,
      );
    }
    if (kind === "commit" && choice.commit === null) {
      ipc.gitCommits(workspacePath, "").then(
        ([newest]) =>
          newest && current().commit === null && choose(workspacePath, { commit: { sha: newest.sha, subject: newest.subject } }),
        () => undefined,
      );
    }
  };
  const picked = choice.kind === "branch" ? choice.base : choice.commit;
  return (
    <div className="flex flex-col gap-1.5 border-b border-separator-border px-4 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <Select
          size="sm"
          aria-label={t("review.scope.label")}
          isDisabled={disabled}
          selectedKey={choice.kind}
          onSelectionChange={(key) => pickKind(key as ScopeChoice["kind"])}
        >
          {KINDS.map((kind) => (
            <SelectItem key={kind} id={kind} textValue={t(`review.scope.${kind}`)}>
              {t(`review.scope.${kind}`)}
            </SelectItem>
          ))}
        </Select>
        {choice.kind === "branch" && <BasePicker workspacePath={workspacePath} base={choice.base} disabled={disabled} />}
        {choice.kind === "commit" && <CommitPicker workspacePath={workspacePath} commit={choice.commit} disabled={disabled} />}
      </div>
      <p className="text-caption-1-regular text-text-tertiary">
        {t(`review.scope.${choice.kind}Hint${choice.kind === "uncommitted" || picked ? "" : "Empty"}`, {
          base: choice.base ?? undefined,
        })}
      </p>
    </div>
  );
}

function BasePicker({ workspacePath, base, disabled }: { workspacePath: string; base: string | null; disabled: boolean }) {
  const { t } = useTranslation();
  const branches = useGitStore((s) => s.branchesByWorkspace[workspacePath]);
  const checkedOut = useGitStore((s) => s.statusByWorkspace[workspacePath]?.branch);
  return (
    <Picker
      icon={GitBranch}
      label={t("review.scope.pickBase")}
      value={base && t("review.scope.against", { base })}
      searchPlaceholder={t("git.searchBranches")}
      disabled={disabled}
      // Branches change outside the app, so every opening reads them again.
      onOpen={() => void useGitStore.getState().loadBranches(workspacePath)}
    >
      {(query, close) => {
        const found = (branches ?? []).filter(
          (branch) => branch.name !== checkedOut && branch.name.toLowerCase().includes(query.toLowerCase()),
        );
        if (found.length === 0) return <Note>{t(branches ? "git.noMatchingBranches" : "common.loading")}</Note>;
        return found.map((branch) => (
          <DropdownItem
            key={branch.name}
            selected={branch.name === base}
            className="px-2 py-1.5"
            onSelect={() => {
              useReviewStore.getState().choose(workspacePath, { base: branch.name });
              close();
            }}
          >
            <span className="truncate text-body-medium text-text-primary">{branch.name}</span>
          </DropdownItem>
        ));
      }}
    </Picker>
  );
}

function CommitPicker({
  workspacePath,
  commit,
  disabled,
}: {
  workspacePath: string;
  commit: ScopeChoice["commit"];
  disabled: boolean;
}) {
  const { t } = useTranslation();
  return (
    <Picker
      icon={GitCommit}
      label={t("review.scope.pickCommit")}
      value={commit && `${commit.sha.slice(0, 7)} ${commit.subject}`}
      searchPlaceholder={t("review.scope.searchCommits")}
      disabled={disabled}
      wide
    >
      {(query, close) => (
        <CommitRows
          workspacePath={workspacePath}
          query={query}
          selected={commit?.sha}
          onPick={({ sha, subject }) => {
            useReviewStore.getState().choose(workspacePath, { commit: { sha, subject } });
            close();
          }}
        />
      )}
    </Picker>
  );
}

/** Mounted while the picker is open, so every opening shows new commits. */
function CommitRows({
  workspacePath,
  query,
  selected,
  onPick,
}: {
  workspacePath: string;
  query: string;
  selected: string | undefined;
  onPick: (commit: GitCommitInfo) => void;
}) {
  const { t } = useTranslation();
  const [found, setFound] = useState<GitCommitInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let stale = false;
    const timer = window.setTimeout(
      () =>
        ipc.gitCommits(workspacePath, query).then(
          (commits) => {
            if (stale) return;
            setFound(commits);
            setError(null);
          },
          (err: unknown) => {
            if (!stale) setError(errorText(err));
          },
        ),
      query ? SEARCH_DELAY_MS : 0,
    );
    return () => {
      stale = true;
      window.clearTimeout(timer);
    };
  }, [workspacePath, query]);
  if (error) return <Note error>{error}</Note>;
  if (found === null) return <Note>{t("common.loading")}</Note>;
  if (found.length === 0) return <Note>{t(query ? "review.scope.noMatchingCommits" : "review.scope.noCommits")}</Note>;
  return found.map((commit) => (
    <DropdownItem key={commit.sha} selected={commit.sha === selected} className="px-2 py-1.5" onSelect={() => onPick(commit)}>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-body-medium text-text-primary">{commit.subject || commit.sha.slice(0, 7)}</span>
        <span className="truncate text-caption-1-regular text-text-tertiary">
          <span className="font-mono">{commit.sha.slice(0, 7)}</span> · {commit.author} · {relativeTime(commit.time)}
        </span>
      </span>
    </DropdownItem>
  ));
}

function Note({ error = false, children }: { error?: boolean; children: ReactNode }) {
  return (
    <span className={cx("px-2 py-1.5 text-body-medium", error ? "text-text-error-primary" : "text-text-tertiary")}>
      {children}
    </span>
  );
}

/** A button showing the current pick, with a searchable list behind it. */
function Picker({
  icon: Icon,
  label,
  value,
  searchPlaceholder,
  disabled,
  wide = false,
  onOpen,
  children,
}: {
  icon: ComponentType<{ className?: string; "aria-hidden"?: boolean | "true" | "false" }>;
  label: string;
  value: string | null;
  searchPlaceholder: string;
  disabled: boolean;
  wide?: boolean;
  onOpen?: () => void;
  /** The rows for what is typed. */
  children: (query: string, close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  // Focus the filter as the popover opens (autoFocus would move focus on
  // load, which the a11y rules reject).
  useEffect(() => {
    if (open) searchRef.current?.focus();
  }, [open]);
  return (
    <Dropdown
      isOpen={open}
      onOpenChange={(next) => {
        setOpen(next);
        setQuery("");
        if (next) onOpen?.();
      }}
    >
      <DropdownTrigger
        isDisabled={disabled}
        aria-label={value ? `${label}: ${value}` : label}
        className={cx(
          "flex max-w-72 min-w-0 items-center gap-1 rounded-2lg border border-border-button-default px-[7px] py-1 text-body-2-medium shadow-xs",
          "hover:border-border-button-hover hover:bg-background-primary-hover disabled:cursor-not-allowed disabled:text-text-tertiary disabled:shadow-none",
          value ? "text-text-primary" : "text-text-secondary",
        )}
      >
        <Icon aria-hidden className="size-3.5 shrink-0 text-foreground-icon-secondary" />
        <span className="truncate">{value ?? label}</span>
        <ChevronDown aria-hidden className="size-3.5 shrink-0 text-foreground-icon-tertiary" />
      </DropdownTrigger>
      <DropdownPopover aria-label={label} className={cx("max-h-80!", wide && "w-90")}>
        {/* The popover is the only scroller; the filter stays pinned above the
            rows (see BranchPicker in the changes panel). */}
        <div className="sticky -top-2.5 z-10 -mx-2.5 -mt-2.5 bg-background-primary-default px-2.5 pt-2.5 pb-1">
          <div className="flex h-8 items-center gap-1.5 rounded-lg border border-border-button-default px-2">
            <Search aria-hidden className="size-4 shrink-0 text-foreground-icon-secondary" />
            <input
              ref={searchRef}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={searchPlaceholder}
              aria-label={searchPlaceholder}
              className="min-w-0 flex-1 bg-transparent text-body-medium text-text-primary outline-none placeholder:text-text-placeholder"
            />
          </div>
        </div>
        {children(query.trim(), () => setOpen(false))}
      </DropdownPopover>
    </Dropdown>
  );
}
