import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import Check from "lucide-react/dist/esm/icons/check";
import ChevronRight from "lucide-react/dist/esm/icons/chevron-right";
import { cx } from "@/utils/cx";
import { useBrowserOcclusion } from "@/features/browser/occlusion";

interface ContextMenuEntryBase {
  id: string;
  label: ReactNode;
  /** Leading glyph; `null` drops the icon slot (submenu choice lists). */
  icon: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  /** Native tooltip — used to explain why a disabled entry is unavailable. */
  title?: string;
  /** Single-key accelerator shown at the row end (e.g. "P"). Pressing that
   *  key without modifiers while the menu is open selects the entry. */
  shortcut?: string;
  /** Radio-style mark for the current choice (submenu lists): the row turns
   *  into `menuitemradio` and shows a check at its end. */
  checked?: boolean;
}

interface ContextMenuActionEntry extends ContextMenuEntryBase {
  keepOpen?: boolean;
  onSelect: () => void;
  submenu?: never;
}

interface ContextMenuSubmenuEntry extends ContextMenuEntryBase {
  /** One level of nested entries, opened beside the row on hover or click
   *  (submenus do not nest further). */
  submenu: (ContextMenuEntry | "separator")[];
  keepOpen?: never;
  onSelect?: never;
}

export type ContextMenuEntry = ContextMenuActionEntry | ContextMenuSubmenuEntry;

type MenuItem = ContextMenuEntry | "separator";

/** Pointer travel from a submenu row toward its panel may cross a sibling
 *  row; closing waits this long so the panel survives the diagonal. */
const SUBMENU_CLOSE_DELAY_MS = 150;

interface SubmenuState {
  id: string;
  /** Viewport rect of the row that opened it. */
  anchor: { top: number; left: number; right: number };
}

function MenuRow({
  entry,
  expanded,
  onActivate,
  onPointerEnter,
}: {
  entry: ContextMenuEntry;
  /** Submenu rows only: their panel is open. */
  expanded?: boolean;
  onActivate: (row: HTMLButtonElement) => void;
  onPointerEnter?: (row: HTMLButtonElement) => void;
}) {
  const radio = entry.checked !== undefined;
  return (
    <button
      type="button"
      role={radio ? "menuitemradio" : "menuitem"}
      aria-checked={radio ? entry.checked : undefined}
      aria-haspopup={entry.submenu ? "menu" : undefined}
      aria-expanded={entry.submenu ? Boolean(expanded) : undefined}
      aria-keyshortcuts={entry.shortcut}
      disabled={entry.disabled}
      title={entry.title}
      onPointerEnter={(event) => onPointerEnter?.(event.currentTarget)}
      onClick={(event) => onActivate(event.currentTarget)}
      className={cx(
        "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-body-medium outline-none",
        entry.danger
          ? "text-text-error-primary hover:bg-background-primary-hover"
          : "text-text-primary hover:bg-background-primary-hover",
        expanded && "bg-background-primary-hover",
        entry.disabled && "cursor-default opacity-40 hover:bg-transparent",
      )}
    >
      {entry.icon != null && (
        <span className="shrink-0 text-foreground-icon-tertiary" aria-hidden>
          {entry.icon}
        </span>
      )}
      <span className="min-w-0 flex-1 truncate" data-menu-label>
        {entry.label}
      </span>
      {entry.checked && (
        <Check className="size-4 shrink-0 text-foreground-icon-secondary" aria-hidden />
      )}
      {entry.shortcut && (
        <kbd aria-hidden className="shrink-0 font-sans text-caption-1-regular text-text-tertiary">
          {entry.shortcut}
        </kbd>
      )}
      {entry.submenu && (
        <ChevronRight className="size-4 shrink-0 text-foreground-icon-tertiary" aria-hidden />
      )}
    </button>
  );
}

/** The nested panel of a submenu row: opens to the right of the row, flips to
 *  its left when the viewport has no room, and clamps vertically. Rendered
 *  inside the root menu element so the root's outside-press check covers it. */
function SubmenuPanel({
  anchor,
  ariaLabel,
  entries,
  onSelect,
  onPointerEnter,
}: {
  anchor: SubmenuState["anchor"];
  ariaLabel: string;
  entries: MenuItem[];
  onSelect: (entry: ContextMenuEntry) => void;
  onPointerEnter: () => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x: anchor.right + 2, y: anchor.top - 6 });
  useLayoutEffect(() => {
    const el = panelRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const fitsRight = anchor.right + 2 + rect.width <= window.innerWidth - 8;
    const x = fitsRight ? anchor.right + 2 : anchor.left - 2 - rect.width;
    const y = Math.min(anchor.top - 6, window.innerHeight - rect.height - 8);
    setPos({ x: Math.max(8, x), y: Math.max(8, y) });
  }, [anchor]);
  return (
    <div
      ref={panelRef}
      role="menu"
      aria-label={ariaLabel}
      onPointerEnter={onPointerEnter}
      className="fixed z-120 flex w-52 flex-col gap-0.5 rounded-xl border border-border-button-default bg-background-primary-default p-1.5 shadow-dropdown"
      style={{ left: pos.x, top: pos.y }}
    >
      {entries.map((entry, i) =>
        entry === "separator" ? (
          <hr key={`sep-${i}`} className="mx-1 my-1 h-px border-0 bg-separator-border" />
        ) : (
          <MenuRow key={entry.id} entry={entry} onActivate={() => onSelect(entry)} />
        ),
      )}
    </div>
  );
}

/**
 * Generic right-click menu chrome, shared by every pointer-anchored context
 * menu in the app (file tree, sidebar workspace rows, …). Rendered in a body
 * portal, anchored to the pointer and clamped into the viewport after first
 * layout. Closes on Escape, outside pointerdown, and window blur/resize.
 *
 * Feature menus (FileTreeContextMenu, WorkspaceContextMenu) own their entry
 * list and handlers; this component owns positioning, dismissal, row
 * rendering, single-key accelerators and the one-level submenu so the
 * interaction stays identical everywhere.
 */
export function ContextMenu({
  x,
  y,
  ariaLabel,
  entries,
  onClose,
}: {
  x: number;
  y: number;
  ariaLabel: string;
  entries: MenuItem[];
  onClose: () => void;
}) {
  // Only mounted while open; hides the native browser webview so menu rows
  // dropping over the browser pane stay visible.
  useBrowserOcclusion(true);
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x, y });
  const [submenu, setSubmenu] = useState<SubmenuState | null>(null);
  const closeTimerRef = useRef<number | null>(null);

  // Selecting an action entry: close first (unless keepOpen), then run it —
  // the same order for clicks, submenu picks and accelerators.
  const select = (entry: ContextMenuEntry) => {
    if (entry.submenu || entry.disabled) return;
    if (!entry.keepOpen) onClose();
    entry.onSelect();
  };

  // Latest-value refs so the global listeners below subscribe once yet
  // always see the current handlers and entries.
  const onCloseRef = useRef(onClose);
  const entriesRef = useRef(entries);
  const selectRef = useRef(select);
  useLayoutEffect(() => {
    onCloseRef.current = onClose;
    entriesRef.current = entries;
    selectRef.current = select;
  });

  const cancelSubmenuClose = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };
  const scheduleSubmenuClose = () => {
    cancelSubmenuClose();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setSubmenu(null);
    }, SUBMENU_CLOSE_DELAY_MS);
  };
  useEffect(() => cancelSubmenuClose, []);

  const openSubmenu = (entry: ContextMenuEntry, row: HTMLButtonElement) => {
    cancelSubmenuClose();
    const rect = row.getBoundingClientRect();
    setSubmenu({ id: entry.id, anchor: { top: rect.top, left: rect.left, right: rect.right } });
  };

  // Clamp into the viewport once the menu's real size is known.
  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const clampedX = Math.min(x, window.innerWidth - rect.width - 8);
    const clampedY = Math.min(y, window.innerHeight - rect.height - 8);
    setPos({ x: Math.max(8, clampedX), y: Math.max(8, clampedY) });
  }, [x, y]);

  // Global dismissal: Escape, outside press, blur/resize. Capture phase so
  // the same right-click that opened the menu can't instantly close it.
  // Accelerator keys are matched here too, before an input that kept focus
  // under the menu can take the keystroke.
  useLayoutEffect(() => {
    const close = () => onCloseRef.current();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        close();
        return;
      }
      if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey || e.key.length !== 1) return;
      const key = e.key.toUpperCase();
      const match = entriesRef.current.find(
        (entry): entry is ContextMenuEntry =>
          entry !== "separator" &&
          !entry.disabled &&
          !entry.submenu &&
          entry.shortcut?.toUpperCase() === key,
      );
      if (!match) return;
      e.preventDefault();
      e.stopPropagation();
      selectRef.current(match);
    };
    const onPointerDown = (e: PointerEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) close();
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
    };
  }, []);

  const openEntry = submenu
    ? entries.find((entry): entry is ContextMenuEntry => entry !== "separator" && entry.id === submenu.id)
    : undefined;

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label={ariaLabel}
      className="fixed z-120 flex w-52 flex-col gap-0.5 rounded-xl border border-border-button-default bg-background-primary-default p-1.5 shadow-dropdown"
      style={{ left: pos.x, top: pos.y }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {entries.map((entry, i) =>
        entry === "separator" ? (
          <hr key={`sep-${i}`} className="mx-1 my-1 h-px border-0 bg-separator-border" />
        ) : (
          <MenuRow
            key={entry.id}
            entry={entry}
            expanded={entry.submenu ? submenu?.id === entry.id : undefined}
            onPointerEnter={(row) => {
              if (entry.submenu && !entry.disabled) openSubmenu(entry, row);
              else if (submenu) scheduleSubmenuClose();
            }}
            onActivate={(row) => {
              if (!entry.submenu) {
                select(entry);
                return;
              }
              if (entry.disabled) return;
              if (submenu?.id === entry.id) setSubmenu(null);
              else openSubmenu(entry, row);
            }}
          />
        ),
      )}
      {submenu && openEntry?.submenu && (
        <SubmenuPanel
          anchor={submenu.anchor}
          ariaLabel={typeof openEntry.label === "string" ? openEntry.label : openEntry.id}
          entries={openEntry.submenu}
          onSelect={(entry) => {
            // Every submenu pick closes the whole menu unless it keeps it open.
            select(entry);
          }}
          onPointerEnter={cancelSubmenuClose}
        />
      )}
    </div>,
    document.body,
  );
}
