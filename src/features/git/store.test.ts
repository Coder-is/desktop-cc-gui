import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ipcMock = vi.hoisted(() => ({
  gitInit: vi.fn(),
  gitStage: vi.fn(),
  gitStatus: vi.fn(),
  gitPush: vi.fn(),
  gitPullRequestTarget: vi.fn(),
}));
const opened = vi.hoisted(() => vi.fn());

vi.mock("@/lib/ipc", () => ({ ipc: ipcMock }));
vi.mock("@/lib/platform", async (original) => ({
  ...(await original<typeof import("@/lib/platform")>()),
  openExternal: opened,
}));
vi.mock("@/features/files/store", () => ({
  useFilesStore: { getState: () => ({ refreshTree: vi.fn().mockResolvedValue(undefined) }) },
}));

import i18n from "@/lib/i18n";
import { useGitStore } from "./store";

const freshStatus = { branch: "main", staged: [], unstaged: [], untracked: [] };

describe("git store init", () => {
  beforeEach(() => {
    useGitStore.setState({
      statusByWorkspace: {},
      notRepoByWorkspace: { "/plain": true },
      errorByWorkspace: {},
      fetchedAtByWorkspace: { "/plain": Date.now() },
    });
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  it("leaves the non-repo state with fresh status by the time it resolves", async () => {
    let resolveStatus!: (status: typeof freshStatus) => void;
    ipcMock.gitInit.mockResolvedValue(undefined);
    ipcMock.gitStatus.mockReturnValue(new Promise((done) => { resolveStatus = done; }));

    let settled = false;
    const pending = useGitStore.getState().init("/plain").then(() => { settled = true; });
    await vi.waitFor(() => expect(ipcMock.gitStatus).toHaveBeenCalled());
    // Still busy while status is in flight: the panel would otherwise
    // re-enable the init button over a not-yet-refreshed NOT_A_REPO body.
    expect(settled).toBe(false);
    resolveStatus(freshStatus);
    await pending;

    expect(ipcMock.gitInit).toHaveBeenCalledWith("/plain");
    // The TTL from the NOT_A_REPO probe must not short-circuit the refresh,
    // and the follow-up join must reuse runMutation's request.
    expect(ipcMock.gitStatus).toHaveBeenCalledTimes(1);
    const state = useGitStore.getState();
    expect(state.notRepoByWorkspace["/plain"]).toBe(false);
    expect(state.statusByWorkspace["/plain"]).toEqual(freshStatus);
  });

  it("does not trust a refresh from before init that answers NOT_A_REPO", async () => {
    let rejectStale!: (error: unknown) => void;
    ipcMock.gitInit.mockResolvedValue(undefined);
    ipcMock.gitStatus
      .mockReturnValueOnce(new Promise((_, reject) => { rejectStale = reject; }))
      .mockResolvedValue(freshStatus);

    // e.g. a window-focus refresh already in flight when the user clicks.
    const stale = useGitStore.getState().refresh("/plain", true);
    const pending = useGitStore.getState().init("/plain");
    // Let init reach its refresh while the stale request is still in flight.
    await new Promise((done) => setTimeout(done, 0));
    rejectStale("NOT_A_REPO");
    await stale;
    await pending;

    expect(ipcMock.gitStatus).toHaveBeenCalledTimes(2);
    expect(useGitStore.getState().notRepoByWorkspace["/plain"]).toBe(false);
    expect(useGitStore.getState().statusByWorkspace["/plain"]).toEqual(freshStatus);
  });

  it("rethrows a failed init and keeps the non-repo state", async () => {
    ipcMock.gitInit.mockRejectedValue("not a directory: /plain");
    ipcMock.gitStatus.mockRejectedValue("NOT_A_REPO");

    await expect(useGitStore.getState().init("/plain")).rejects.toBe("not a directory: /plain");

    await vi.waitFor(() => expect(ipcMock.gitStatus).toHaveBeenCalled());
    expect(useGitStore.getState().notRepoByWorkspace["/plain"]).toBe(true);
  });
});

describe("git store status after an action", () => {
  const before = { ...freshStatus, unstaged: [{ path: "a.ts", status: "modified" }] };
  const after = { ...freshStatus, staged: [{ path: "a.ts", status: "modified" }] };

  beforeEach(() => {
    useGitStore.setState({ statusByWorkspace: {}, notRepoByWorkspace: {}, errorByWorkspace: {}, fetchedAtByWorkspace: {} });
    ipcMock.gitStage.mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.resetAllMocks();
  });

  it.each(["answers", "fails"])("shows what a new read found when one from before the action %s late", async (how) => {
    const ws = `/late-${how}`;
    const old = Promise.withResolvers<typeof before>();
    const current = Promise.withResolvers<typeof after>();
    ipcMock.gitStatus.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
    const { refresh, stage } = useGitStore.getState();

    // e.g. the turn-end refresh of a large repository is still running.
    const stale = refresh(ws, true);
    await stage(ws, ["a.ts"]);
    expect(ipcMock.gitStatus).toHaveBeenCalledTimes(2);
    const waiting = vi.fn();
    void stale.then(waiting);
    if (how === "answers") old.resolve(before);
    else old.reject("NOT_A_REPO");
    await new Promise((done) => setTimeout(done, 0));

    // Nothing of the old read shows, and it does not end the new one.
    expect(useGitStore.getState().statusByWorkspace[ws]).toBeUndefined();
    expect(useGitStore.getState().notRepoByWorkspace[ws]).toBeFalsy();
    expect(waiting).not.toHaveBeenCalled();
    void refresh(ws, true);
    expect(ipcMock.gitStatus).toHaveBeenCalledTimes(2);

    current.resolve(after);
    await stale;
    expect(useGitStore.getState().statusByWorkspace[ws]).toEqual(after);
    // Fresh for the next 30 seconds, and finished: a later refresh asks again.
    await refresh(ws);
    expect(ipcMock.gitStatus).toHaveBeenCalledTimes(2);
    ipcMock.gitStatus.mockResolvedValue(freshStatus);
    await refresh(ws, true);
    expect(useGitStore.getState().statusByWorkspace[ws]).toEqual(freshStatus);
  });

  it("keeps the new result when the old read answers last", async () => {
    const old = Promise.withResolvers<typeof before>();
    ipcMock.gitStatus.mockReturnValueOnce(old.promise).mockResolvedValue(after);
    const stale = useGitStore.getState().refresh("/last", true);
    await useGitStore.getState().stage("/last", ["a.ts"]);
    await vi.waitFor(() => expect(useGitStore.getState().statusByWorkspace["/last"]).toEqual(after));
    old.resolve(before);
    await stale;
    expect(useGitStore.getState().statusByWorkspace["/last"]).toEqual(after);
  });
});

describe("git store pull request", () => {
  beforeEach(() => {
    useGitStore.setState({ statusByWorkspace: {}, notRepoByWorkspace: {}, errorByWorkspace: {}, fetchedAtByWorkspace: {} });
    ipcMock.gitStatus.mockResolvedValue(freshStatus);
  });
  afterEach(() => {
    vi.resetAllMocks();
  });

  it("pushes an unpushed branch first, then opens the platform page", async () => {
    const order: string[] = [];
    ipcMock.gitPullRequestTarget.mockResolvedValue({ url: "https://github.com/o/r/compare/main...f?expand=1", branch: "f", base: "main", pushed: false });
    ipcMock.gitPush.mockImplementation(async () => { order.push("push"); });
    opened.mockImplementation(() => order.push("open"));
    await useGitStore.getState().openPullRequest("/ws");
    expect(order).toEqual(["push", "open"]);
    expect(opened).toHaveBeenCalledWith("https://github.com/o/r/compare/main...f?expand=1");
  });

  it("skips the push when origin already has the branch, and never opens after a failed push", async () => {
    ipcMock.gitPullRequestTarget.mockResolvedValue({ url: "u", branch: "f", base: "main", pushed: true });
    await useGitStore.getState().openPullRequest("/ws");
    expect(ipcMock.gitPush).not.toHaveBeenCalled();
    expect(opened).toHaveBeenCalledTimes(1);

    opened.mockClear();
    ipcMock.gitPullRequestTarget.mockResolvedValue({ url: "u", branch: "f", base: "main", pushed: false });
    ipcMock.gitPush.mockRejectedValue("auth failed");
    await expect(useGitStore.getState().openPullRequest("/ws")).rejects.toBeTruthy();
    expect(opened).not.toHaveBeenCalled();
  });

  it("explains why there is no PR to make", async () => {
    ipcMock.gitPullRequestTarget.mockRejectedValue("ON_BASE_BRANCH");
    await expect(useGitStore.getState().openPullRequest("/ws")).rejects.toThrow(i18n.t("git.prOnBase"));
    expect(opened).not.toHaveBeenCalled();
  });
});
