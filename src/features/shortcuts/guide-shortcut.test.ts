import { describe, expect, it } from "vitest";
import { matchesShortcutForPlatform, parseShortcut } from "./shortcuts";
import { shortcutActions } from "./actions";

describe("shortcuts guide binding", () => {
  it("binds ⌘/Ctrl+/ to the existing guide command", () => {
    const action = shortcutActions.find((a) => a.id === "shortcutsGuide")!;
    expect(action.commandId).toBe("builtin:openShortcutsGuide");
    expect(action.defaultMac).toBe("cmd+/");
    expect(parseShortcut("cmd+/")).not.toBeNull();
  });

  it("matches the slash key with the platform modifier", () => {
    const event = (init: KeyboardEventInit) => new KeyboardEvent("keydown", init);
    expect(matchesShortcutForPlatform(event({ key: "/", metaKey: true }), "cmd+/", true)).toBe(true);
    expect(matchesShortcutForPlatform(event({ key: "/", ctrlKey: true }), "cmd+/", false)).toBe(true);
    expect(matchesShortcutForPlatform(event({ key: "/" }), "cmd+/", false)).toBe(false);
  });
});
