import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContextMenu, type ContextMenuEntry } from "./context-menu";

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
  vi.useRealTimers();
});

function rows(scope: ParentNode = document): HTMLButtonElement[] {
  return [...scope.querySelectorAll<HTMLButtonElement>("[role^='menuitem']")];
}

function row(label: string): HTMLButtonElement {
  const match = rows().find((el) => el.querySelector("[data-menu-label]")?.textContent === label);
  if (!match) throw new Error(`no menu row ${label}`);
  return match;
}

function press(key: string, init: KeyboardEventInit = {}) {
  act(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
  });
}

/** React derives onPointerEnter from a bubbling `pointerover` (relatedTarget
 *  outside the element), the same way it derives mouseenter. */
function hover(el: Element) {
  act(() => {
    el.dispatchEvent(new MouseEvent("pointerover", { bubbles: true, relatedTarget: null }));
  });
}

function render(entries: (ContextMenuEntry | "separator")[], onClose = vi.fn()) {
  act(() => root.render(<ContextMenu x={10} y={10} ariaLabel="menu" entries={entries} onClose={onClose} />));
  return onClose;
}

describe("ContextMenu", () => {
  it("renders plain entries exactly as before: icon slot + label, nothing trailing", () => {
    render([{ id: "copy", label: "复制", icon: <svg data-icon />, onSelect: () => {} }]);
    const copy = row("复制");
    expect(copy.getAttribute("role")).toBe("menuitem");
    expect(copy.textContent).toBe("复制");
    expect(copy.querySelector("kbd")).toBeNull();
    expect(copy.hasAttribute("aria-haspopup")).toBe(false);
  });

  it("shows the key hint and selects the entry on that key alone", () => {
    const onPin = vi.fn();
    const onClose = render([
      { id: "pin", label: "置顶", icon: null, shortcut: "P", onSelect: onPin },
      { id: "edit", label: "编辑", icon: null, shortcut: "E", disabled: true, onSelect: vi.fn() },
    ]);
    expect(row("置顶").querySelector("kbd")?.textContent).toBe("P");
    expect(row("置顶").getAttribute("aria-keyshortcuts")).toBe("P");

    // Modified presses belong to the app's own shortcuts, not the menu.
    press("p", { ctrlKey: true });
    press("p", { metaKey: true });
    expect(onPin).not.toHaveBeenCalled();

    press("p");
    expect(onPin).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("never fires a disabled entry from its key", () => {
    const onEdit = vi.fn();
    const onClose = render([
      { id: "edit", label: "编辑", icon: null, shortcut: "E", disabled: true, onSelect: onEdit },
    ]);
    press("e");
    expect(onEdit).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("opens a submenu on hover and on click, marks the current choice, and picks from it", () => {
    const onPick = vi.fn();
    const onClose = render([
      {
        id: "move",
        label: "移到分组",
        icon: null,
        submenu: [
          { id: "none", label: "未分组", icon: null, checked: true, onSelect: vi.fn() },
          { id: "g1", label: "开源项目", icon: null, checked: false, onSelect: onPick },
        ],
      },
      { id: "copy", label: "复制路径", icon: null, onSelect: vi.fn() },
    ]);
    const trigger = row("移到分组");
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    hover(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const menus = document.querySelectorAll("[role='menu']");
    expect(menus).toHaveLength(2);
    const current = row("未分组");
    expect(current.getAttribute("role")).toBe("menuitemradio");
    expect(current.getAttribute("aria-checked")).toBe("true");
    expect(row("开源项目").getAttribute("aria-checked")).toBe("false");

    act(() => row("开源项目").click());
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("toggles the submenu with clicks and never runs the parent row as an action", () => {
    const onClose = render([
      {
        id: "move",
        label: "移到分组",
        icon: null,
        submenu: [{ id: "g1", label: "开源项目", icon: null, onSelect: vi.fn() }],
      },
    ]);
    const trigger = row("移到分组");
    act(() => trigger.click());
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    act(() => trigger.click());
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("keeps the submenu open while the pointer crosses into it, closes it on a sibling row", () => {
    vi.useFakeTimers();
    render([
      {
        id: "move",
        label: "移到分组",
        icon: null,
        submenu: [{ id: "g1", label: "开源项目", icon: null, onSelect: vi.fn() }],
      },
      { id: "copy", label: "复制路径", icon: null, onSelect: vi.fn() },
    ]);
    act(() => row("移到分组").click());
    expect(row("移到分组").getAttribute("aria-expanded")).toBe("true");

    // Diagonal travel crosses the sibling row, then lands on the panel.
    hover(row("复制路径"));
    const panel = document.querySelectorAll<HTMLElement>("[role='menu']")[1]!;
    hover(panel);
    act(() => vi.advanceTimersByTime(500));
    expect(row("移到分组").getAttribute("aria-expanded")).toBe("true");

    // Resting on the sibling closes it once the grace period passes.
    hover(row("复制路径"));
    act(() => vi.advanceTimersByTime(500));
    expect(row("移到分组").getAttribute("aria-expanded")).toBe("false");
  });
});
