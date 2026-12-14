import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Flow stand-in: the host must ask for the plan on open, show the dialog
// while the flow is busy, and forget the request once the flow is idle again.
let flowStatus = "idle";
const begin = vi.fn(async () => {
  flowStatus = "ready";
});
const flows: string[] = [];
vi.mock("./useCliUpdateFlow", () => ({
  useCliUpdateFlow: (engine: string) => {
    flows.push(engine);
    return { state: { status: flowStatus }, begin, confirm: vi.fn(), close: vi.fn() };
  },
}));
vi.mock("./CliUpdateDialog", () => ({
  CliUpdateDialog: ({ engine, flow }: { engine: string; flow: { state: { status: string } } }) =>
    flow.state.status === "idle" ? null : <div data-testid="dialog">{`${engine}:${flow.state.status}`}</div>,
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
  flowStatus = "idle";
  flows.length = 0;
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

const dialog = () => container.querySelector('[data-testid="dialog"]')?.textContent ?? null;

describe("CliLifecycleDialogHost", () => {
  it("opens the engine's dialog on request and fetches its plan", async () => {
    await act(async () => root.render(<CliLifecycleDialogHost />));
    expect(dialog()).toBeNull();
    await act(async () => requestCliLifecycle("codex"));
    // begin() moved the stand-in flow to ready; re-render to show it.
    await act(async () => root.render(<CliLifecycleDialogHost />));
    expect(begin).toHaveBeenCalledTimes(1);
    expect(dialog()).toBe("codex:ready");
  });

  it("forgets the request when the dialog closes, so the next request reopens it", async () => {
    await act(async () => root.render(<CliLifecycleDialogHost />));
    await act(async () => requestCliLifecycle("codex"));
    await act(async () => root.render(<CliLifecycleDialogHost />));
    flowStatus = "idle";
    await act(async () => root.render(<CliLifecycleDialogHost />));
    expect(dialog()).toBeNull();
    await act(async () => requestCliLifecycle("codex"));
    await act(async () => root.render(<CliLifecycleDialogHost />));
    expect(begin).toHaveBeenCalledTimes(2);
    expect(dialog()).toBe("codex:ready");
  });

  it("a running install keeps its dialog: another engine's request waits", async () => {
    await act(async () => root.render(<CliLifecycleDialogHost />));
    await act(async () => requestCliLifecycle("claude"));
    flowStatus = "running";
    await act(async () => root.render(<CliLifecycleDialogHost />));
    expect(dialog()).toBe("claude:running");
    await act(async () => requestCliLifecycle("codex"));
    await act(async () => root.render(<CliLifecycleDialogHost />));
    expect(dialog()).toBe("claude:running");
  });
});
