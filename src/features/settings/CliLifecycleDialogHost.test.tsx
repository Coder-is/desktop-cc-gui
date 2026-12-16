import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Flow stand-in: the host must start each requested engine's run right away,
// keep it mounted while the run is going, and forget the request once the run
// is back at idle. Status is per engine.
const flowStatus = new Map<string, string>();
const began = new Map<string, boolean>();
const begin = vi.fn();
vi.mock("./useCliUpdateFlow", () => ({
  useCliUpdateFlow: (engine: string) => ({
    state: { status: flowStatus.get(engine) ?? "idle" },
    begin: async () => {
      begin(engine);
      const ok = began.get(engine) ?? true;
      if (ok) flowStatus.set(engine, "running");
      return ok;
    },
    close: vi.fn(),
  }),
}));
vi.mock("./CliUpdateDialog", () => ({
  CliUpdateDialog: ({ engine, flow }: { engine: string; flow: { state: { status: string } } }) =>
    flow.state.status === "idle" ? null : <div data-testid="run">{`${engine}:${flow.state.status}`}</div>,
}));
const updating = new Set<string>();
vi.mock("./useCliVersionStatus", () => ({
  cliVersionEntry: (engine: string) => ({ updating: updating.has(engine) }),
}));

import {
  CliLifecycleDialogHost,
  requestCliLifecycle,
  resetCliLifecycleDialogForTests,
} from "./CliLifecycleDialogHost";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  flowStatus.clear();
  began.clear();
  updating.clear();
  begin.mockClear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  act(() => resetCliLifecycleDialogForTests());
});

const runs = () =>
  [...container.querySelectorAll('[data-testid="run"]')].map((el) => el.textContent ?? "");

const rerender = () => act(async () => root.render(<CliLifecycleDialogHost />));

describe("CliLifecycleDialogHost", () => {
  it("starts the engine's install as soon as it is requested — no confirm step", async () => {
    await rerender();
    expect(runs()).toEqual([]);
    await act(async () => requestCliLifecycle("codex"));
    await rerender();
    expect(begin).toHaveBeenCalledTimes(1);
    expect(begin).toHaveBeenCalledWith("codex");
    expect(runs()).toEqual(["codex:running"]);
  });

  it("forgets the request when the run ends, so the next request starts a new one", async () => {
    await rerender();
    await act(async () => requestCliLifecycle("codex"));
    await rerender();
    flowStatus.set("codex", "idle");
    await rerender();
    expect(runs()).toEqual([]);
    await act(async () => requestCliLifecycle("codex"));
    await rerender();
    expect(begin).toHaveBeenCalledTimes(2);
    expect(runs()).toEqual(["codex:running"]);
  });

  it("two CLIs can install at the same time", async () => {
    await rerender();
    await act(async () => requestCliLifecycle("claude"));
    await act(async () => requestCliLifecycle("codex"));
    await rerender();
    expect(runs()).toEqual(["claude:running", "codex:running"]);
  });

  it("ignores a request while that CLI is already installing from elsewhere", async () => {
    updating.add("claude");
    await rerender();
    await act(async () => requestCliLifecycle("claude"));
    await rerender();
    expect(begin).not.toHaveBeenCalled();
    expect(runs()).toEqual([]);
  });

  it("drops a request whose run could not start", async () => {
    began.set("grok", false);
    await rerender();
    await act(async () => requestCliLifecycle("grok"));
    await rerender();
    expect(begin).toHaveBeenCalledTimes(1);
    expect(runs()).toEqual([]);
    // A later click asks again.
    began.set("grok", true);
    await act(async () => requestCliLifecycle("grok"));
    await rerender();
    expect(begin).toHaveBeenCalledTimes(2);
  });
});
