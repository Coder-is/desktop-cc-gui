import { act, useRef } from "react";
import type { ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDismissOnOutsidePress } from "./use-dismiss-on-outside-press";

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

function Harness({ onDismiss, ignore }: { onDismiss: () => void; ignore?: () => boolean }) {
  const inside = useRef<HTMLDivElement>(null);
  useDismissOnOutsidePress(true, onDismiss, [inside], ignore ? { ignore } : undefined);
  return <div ref={inside} data-testid="inside" />;
}

function mount(element: ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(element);
  });
  return {
    container,
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

function pressOn(target: Element) {
  // jsdom has no PointerEvent constructor; the hook only reads `target`.
  target.dispatchEvent(new Event("pointerdown", { bubbles: true }));
}

describe("useDismissOnOutsidePress", () => {
  let outside: HTMLButtonElement;

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    outside = document.createElement("button");
    document.body.appendChild(outside);
  });

  afterEach(() => {
    outside.remove();
  });

  it("dismisses on a press outside every ref, not inside", () => {
    const onDismiss = vi.fn();
    const view = mount(<Harness onDismiss={onDismiss} />);
    pressOn(view.container.querySelector("[data-testid=inside]")!);
    expect(onDismiss).not.toHaveBeenCalled();
    pressOn(outside);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it("keeps the popover open while ignore() is true, and dismisses again after", () => {
    const onDismiss = vi.fn();
    let pending = true;
    const view = mount(<Harness onDismiss={onDismiss} ignore={() => pending} />);
    // A press in the prompt the popover raised (a modal elsewhere in the DOM).
    pressOn(outside);
    expect(onDismiss).not.toHaveBeenCalled();
    // Prompt answered: an outside press closes the popover as usual.
    pending = false;
    pressOn(outside);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    view.unmount();
  });
});
