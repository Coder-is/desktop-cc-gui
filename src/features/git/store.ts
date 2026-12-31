import { create } from "zustand";
import { ipc, type BranchInfo, type GitReviewScope, type GitStatus } from "@/lib/ipc";
import { errorText } from "@/lib/errors";
import i18n from "@/lib/i18n";
import { openExternal } from "@/lib/platform";

const TTL_MS = 30_000;

/** A file whose diff is shown: staged (index vs HEAD) or unstaged/untracked. */
export interface DiffTarget {
  file: string;
  staged: boolean;
  /** The slot shows the workspace's multi-model review instead of a file
   *  diff (features/review); `file` is unused then. */
  review?: boolean;
  /** The file's change within a branch or one commit; `staged` is unused then. */
  scope?: GitReviewScope;
  /** Opened from a review's finding: going back returns to the review. */
  fromReview?: boolean;
}

function isNotARepo(err: unknown): boolean {
  return errorText(err).includes("NOT_A_REPO");
}

/** Partial state marking a workspace as a non-repo after a NOT_A_REPO error. */
function notRepoPatch(workspacePath: string) {
  return (s: GitStore) => ({
    notRepoByWorkspace: { ...s.notRepoByWorkspace, [workspacePath]: true },
    statusByWorkspace: { ...s.statusByWorkspace, [workspacePath]: undefined },
  });
}

interface GitStore {
  statusByWorkspace: Record<string, GitStatus | undefined>;
  notRepoByWorkspace: Record<string, boolean>;
  errorByWorkspace: Record<string, string | null>;
  branchesByWorkspace: Record<string, BranchInfo[] | undefined>;
  /** epoch ms of last successful/failed fetch per workspace (TTL bookkeeping) */
  fetchedAtByWorkspace: Record<string, number>;
  /** Diff open in the center area; null = center shows chat/files. */
  diffView: { workspacePath: string; target: DiffTarget } | null;
  openDiff: (workspacePath: string, target: DiffTarget) => void;
  closeDiff: () => void;
  /** Dismiss the surfaced refresh error for one workspace. */
  clearError: (workspacePath: string) => void;

  /** Refreshes status; skipped when fetched < 30s ago unless `force`, and
   *  joined to a read that is already running unless "replace": what that one
   *  reports predates the change the caller just made. */
  refresh: (workspacePath: string, force?: boolean | "replace") => Promise<void>;
  loadBranches: (workspacePath: string) => Promise<void>;

  // Mutating actions — each force-refreshes status afterwards. Errors are
  // re-thrown so callers can surface them inline.
  stage: (workspacePath: string, files: string[]) => Promise<void>;
  unstage: (workspacePath: string, files: string[]) => Promise<void>;
  discard: (workspacePath: string, files: string[]) => Promise<void>;
  commit: (workspacePath: string, message: string) => Promise<string>;
  push: (workspacePath: string) => Promise<void>;
  /** Push the branch if origin is behind, then open the platform's new-PR
   *  page in the browser. Throws a readable reason when there is no PR to make. */
  openPullRequest: (workspacePath: string) => Promise<void>;
  pull: (workspacePath: string) => Promise<void>;
  checkout: (workspacePath: string, branch: string) => Promise<void>;
  createBranch: (workspacePath: string, name: string) => Promise<void>;
  /** `git init`; resolves once status has refreshed out of the non-repo state. */
  init: (workspacePath: string) => Promise<void>;
}

/** In-flight refresh dedup per workspace. */
const inflight = new Map<string, Promise<void>>();

export const useGitStore = create<GitStore>((set, get) => {
  const runMutation = async (
    workspacePath: string,
    action: () => Promise<unknown>,
  ) => {
    try {
      return await action();
    } catch (err) {
      if (isNotARepo(err)) {
        set(notRepoPatch(workspacePath));
      }
      throw err;
    } finally {
      // Status changed (or may have): drop the TTL and refetch.
      set((s) => ({
        fetchedAtByWorkspace: { ...s.fetchedAtByWorkspace, [workspacePath]: 0 },
      }));
      get()
        .refresh(workspacePath, "replace")
        .catch(() => undefined);
      // The file tree's git badges/colors are stale after any mutation
      // (commit/stage/checkout); refreshTree re-walks every loaded level.
      // 动态引入避免与 files/store 的模块环：文件抢到中心时也要关差异页签。
      void import("@/features/files/store")
        .then((m) => m.useFilesStore.getState().refreshTree())
        .catch(() => undefined);
    }
  };

  return {
    statusByWorkspace: {},
    notRepoByWorkspace: {},
    errorByWorkspace: {},
    branchesByWorkspace: {},
    fetchedAtByWorkspace: {},
    diffView: null,

    openDiff: (workspacePath, target) => set({ diffView: { workspacePath, target } }),
    closeDiff: () => {
      if (get().diffView === null) return;
      set({ diffView: null });
    },
    clearError: (workspacePath) =>
      set((s) => ({
        errorByWorkspace: { ...s.errorByWorkspace, [workspacePath]: null },
      })),

    refresh: (workspacePath, force = false) => {
      const last = get().fetchedAtByWorkspace[workspacePath];
      if (!force && last && Date.now() - last < TTL_MS) return Promise.resolve();
      const pending = inflight.get(workspacePath);
      if (pending && force !== "replace") return pending;

      // A replaced read publishes nothing, and whoever waits for it waits for
      // the one that took its place.
      const replaced = () => inflight.get(workspacePath) !== task;
      const task: Promise<void> = ipc
        .gitStatus(workspacePath)
        .then((status) => {
          if (replaced()) return inflight.get(workspacePath);
          set((s) => ({
            statusByWorkspace: { ...s.statusByWorkspace, [workspacePath]: status },
            notRepoByWorkspace: { ...s.notRepoByWorkspace, [workspacePath]: false },
            errorByWorkspace: { ...s.errorByWorkspace, [workspacePath]: null },
            fetchedAtByWorkspace: {
              ...s.fetchedAtByWorkspace,
              [workspacePath]: Date.now(),
            },
          }));
        })
        .catch((err: unknown) => {
          if (replaced()) return inflight.get(workspacePath);
          set((s) => ({
            statusByWorkspace: { ...s.statusByWorkspace, [workspacePath]: undefined },
            notRepoByWorkspace: {
              ...s.notRepoByWorkspace,
              [workspacePath]: isNotARepo(err),
            },
            errorByWorkspace: {
              ...s.errorByWorkspace,
              [workspacePath]: isNotARepo(err) ? null : errorText(err),
            },
            fetchedAtByWorkspace: {
              ...s.fetchedAtByWorkspace,
              [workspacePath]: Date.now(),
            },
          }));
        })
        .finally(() => {
          if (!replaced()) inflight.delete(workspacePath);
        });
      inflight.set(workspacePath, task);
      return task;
    },

    loadBranches: async (workspacePath) => {
      if (get().notRepoByWorkspace[workspacePath]) return;
      try {
        const branches = await ipc.gitBranches(workspacePath);
        set((s) => ({
          branchesByWorkspace: { ...s.branchesByWorkspace, [workspacePath]: branches },
        }));
      } catch (err) {
        if (isNotARepo(err)) {
          set(notRepoPatch(workspacePath));
        }
      }
    },

    stage: (workspacePath, files) =>
      runMutation(workspacePath, () => ipc.gitStage(workspacePath, files)) as Promise<void>,
    unstage: (workspacePath, files) =>
      runMutation(workspacePath, () => ipc.gitUnstage(workspacePath, files)) as Promise<void>,
    discard: (workspacePath, files) =>
      runMutation(workspacePath, () => ipc.gitDiscard(workspacePath, files)) as Promise<void>,
    commit: (workspacePath, message) =>
      runMutation(workspacePath, () => ipc.gitCommit(workspacePath, message)) as Promise<string>,
    push: (workspacePath) =>
      runMutation(workspacePath, () => ipc.gitPush(workspacePath)) as Promise<void>,
    openPullRequest: async (workspacePath) => {
      let target: Awaited<ReturnType<typeof ipc.gitPullRequestTarget>>;
      try {
        target = await ipc.gitPullRequestTarget(workspacePath);
      } catch (error) {
        throw new Error(pullRequestReason(error));
      }
      if (!target.pushed) await get().push(workspacePath);
      openExternal(target.url);
    },
    pull: (workspacePath) =>
      runMutation(workspacePath, () => ipc.gitPull(workspacePath)) as Promise<void>,
    checkout: async (workspacePath, branch) => {
      await runMutation(workspacePath, () => ipc.gitCheckout(workspacePath, branch));
      await get().loadBranches(workspacePath);
    },
    createBranch: async (workspacePath, name) => {
      await runMutation(workspacePath, () => ipc.gitCreateBranch(workspacePath, name));
      await get().loadBranches(workspacePath);
    },
    init: async (workspacePath) => {
      await runMutation(workspacePath, () => ipc.gitInit(workspacePath));
      // runMutation's refresh is fire-and-forget; join it (the in-flight map
      // dedups) so the caller stays busy until the panel leaves NOT_A_REPO.
      await get().refresh(workspacePath, true);
    },
  };
});

const PR_REASONS: Record<string, string> = {
  NO_ORIGIN: "git.prNoOrigin",
  UNSUPPORTED_REMOTE: "git.prUnsupportedRemote",
  NO_BASE_BRANCH: "git.prNoBase",
  ON_BASE_BRANCH: "git.prOnBase",
  "detached HEAD": "git.prDetached",
};

function pullRequestReason(error: unknown): string {
  const text = errorText(error);
  const key = PR_REASONS[text.trim()];
  return key ? i18n.t(key) : text;
}
