import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const git = vi.hoisted(() => ({ commit: vi.fn(), push: vi.fn() }));
vi.mock("./store", () => ({ useGitStore: { getState: () => git } }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import { CommitFooter } from "./CommitFooter";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.resetAllMocks();
});

/** Same contract as ChangesPanel's run(): awaits the action, records failures. */
function harness(props: Partial<Parameters<typeof CommitFooter>[0]> = {}) {
  const errors: unknown[] = [];
  const run = (_key: string, action: () => Promise<unknown>) => {
    void action().catch((error) => errors.push(error));
  };
  act(() =>
    root.render(
      <CommitFooter
        workspacePath="/ws"
        stagedCount={1}
        busy={false}
        commitMsg="fix"
        onCommitMsgChange={() => {}}
        run={run}
        {...props}
      />,
    ),
  );
  return errors;
}

const button = (label: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === label)!;

describe("CommitFooter", () => {
  it("commit & push pushes only after the commit succeeded", async () => {
    const order: string[] = [];
    git.commit.mockImplementation(async () => order.push("commit"));
    git.push.mockImplementation(async () => order.push("push"));
    harness();
    await act(async () => button("git.commitAndPush").click());
    expect(order).toEqual(["commit", "push"]);
  });

  it("does not push when the commit failed", async () => {
    git.commit.mockRejectedValue("hook rejected");
    const errors = harness();
    await act(async () => button("git.commitAndPush").click());
    expect(git.push).not.toHaveBeenCalled();
    expect(errors).toEqual(["hook rejected"]);
  });

  it("plain commit never pushes; selected-file commits hand the push flag to the panel", async () => {
    git.commit.mockResolvedValue("sha");
    harness();
    await act(async () => button("git.commit").click());
    expect(git.push).not.toHaveBeenCalled();

    const onCommitSelected = vi.fn(async () => {});
    harness({ selectedCount: 2, onCommitSelected });
    await act(async () => button("git.commitAndPush").click());
    expect(onCommitSelected).toHaveBeenCalledWith(true);
  });
});
