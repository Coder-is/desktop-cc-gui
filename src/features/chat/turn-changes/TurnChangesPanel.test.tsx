import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@/lib/ipc";
import i18n from "@/lib/i18n";
import { EMPTY_SESSION } from "../store/stream";

const fs = vi.hoisted(() => ({ files: new Map<string, string>() }));

vi.mock("@/lib/transport", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/transport")>();
  return {
    ...actual,
    invoke: async (cmd: string, args: { path: string }) => {
      if (cmd === "read_file") {
        const text = fs.files.get(args.path);
        if (text === undefined) throw `stat ${args.path}: No such file or directory (os error 2)`;
        return { kind: "text", text, dataUrl: null, truncated: false, encoding: "utf-8", bom: false, lineEnding: "lf" };
      }
      return actual.invoke(cmd as never, args as never);
    },
  };
});

const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;

const { useChatStore } = await import("../store");
const { TurnChangesPanel } = await import("./TurnChangesPanel");
const { resetTurnChangesCacheForTests, useTurnChangesStore } = await import("./store");

let seq = 0;
const msg = (role: string, text: string, extra: Partial<Message> = {}): Message => ({ seq: ++seq, role, text, ts: null, ...extra });

const flush = async () => {
  for (let i = 0; i < 5; i++) await act(async () => new Promise((r) => setTimeout(r, 0)));
};

describe("turn changes panel", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    await i18n.changeLanguage("zh");
    resetTurnChangesCacheForTests();
    useTurnChangesStore.setState({ selection: {}, revision: 0, pending: {}, notice: {} });
    fs.files.clear();
    seq = 0;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("shows the last turn's rebuilt diff with unchanged lines folded", async () => {
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
    const after = [...lines];
    after[14] = "LINE 15";
    fs.files.set("/ws/a.txt", after.join("\n") + "\n");
    const messages = [
      msg("user", "改第 15 行"),
      msg("tool", "Edit", {
        path: "/ws/a.txt",
        args: { file_path: "/ws/a.txt" },
        result: {
          filePath: "/ws/a.txt",
          structuredPatch: [{ oldStart: 14, oldLines: 3, newStart: 14, newLines: 3, lines: [" line 14", "-line 15", "+LINE 15", " line 16"] }],
        },
      }),
      msg("assistant", "改好了"),
    ];
    useChatStore.setState({
      active: { engine: "claude", sessionId: "s1", workspacePath: "/ws" },
      bySession: { "claude/s1": { ...EMPTY_SESSION, messages } },
    } as never);
    await act(async () => root.render(<TurnChangesPanel workspacePath="/ws" />));
    await flush();
    const panel = container.querySelector('[data-testid="turn-changes-panel"]')!;
    expect(panel.textContent).toContain("a.txt");
    const diff = panel.querySelector('[data-testid="turn-diff"]')!;
    expect(diff.textContent).toContain("line 15");
    expect(diff.textContent).toContain("LINE 15");
    // 3 lines of context each side; the rest folds into two gaps.
    expect(diff.textContent).toContain(i18n.t("turnChanges.unchangedLines", { count: 11 }));
    expect(diff.textContent).toContain(i18n.t("turnChanges.unchangedLines", { count: 12 }));
    // A gap expands in place.
    const gap = [...diff.querySelectorAll("button")].find((b) => b.textContent === i18n.t("turnChanges.unchangedLines", { count: 11 }))!;
    await act(async () => gap.click());
    expect(diff.textContent).toContain("line 1");
  });

  it("says so when the session has not changed files", async () => {
    useChatStore.setState({
      active: { engine: "claude", sessionId: "s2", workspacePath: "/ws" },
      bySession: { "claude/s2": { ...EMPTY_SESSION, messages: [msg("user", "hi"), msg("assistant", "hello")] } },
    } as never);
    await act(async () => root.render(<TurnChangesPanel workspacePath="/ws" />));
    expect(container.textContent).toContain(i18n.t("turnChanges.empty"));
  });
});
