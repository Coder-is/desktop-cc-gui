import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import "@/lib/i18n";
import { PromptDialog } from "./dialogs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
});

it("PromptDialog opens with the name focused and selected, so typing replaces it", async () => {
  await act(async () => {
    root.render(<PromptDialog title="重命名" initial="first.txt" onSubmit={vi.fn()} onCancel={vi.fn()} />);
  });
  const input = document.querySelector<HTMLInputElement>("form input")!;
  expect(document.activeElement).toBe(input);
  expect([input.selectionStart, input.selectionEnd]).toEqual([0, "first.txt".length]);
  // react-aria focuses the dialog itself once more after half a second.
  await act(async () => vi.advanceTimersByTime(600));
  expect(document.activeElement).toBe(input);
});
