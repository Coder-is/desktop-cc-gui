import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/lib/i18n";
import type { Message } from "@/lib/ipc";
import { ProcessDisclosure } from "../components/ProcessDisclosure";
import { MessageAnchorRail } from "../components/MessageAnchorRail";
import { createAnchorRowsBuilder } from "../components/timeline-anchors";
import { buildRows, type ProcessItem } from "../components/timeline-rows";
import { processStats, rowStepCounts } from "./process-stats";

// Chip clicks resolve files through IPC, which has no backend under jsdom.
vi.mock("@/features/chat/file-link-resolution", () => ({ resolveChatFileLink: vi.fn(async (path: string) => path) }));

const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  await i18n.changeLanguage("zh");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

const OK_BASH: ProcessItem = { type: "tool", text: "Bash", args: { command: "git status" }, result: { stdout: "clean", stderr: "" } };
const FAILED_BASH: ProcessItem = {
  type: "tool",
  text: "Bash",
  args: { command: "npm test" },
  result: { text: "Exit code 1\nFAIL src/a.test.ts", isError: true },
  durationMs: 2600,
};
const READ: ProcessItem = { type: "tool", text: "Read", path: "src/a.ts", args: { file_path: "src/a.ts" }, result: "x" };
const NO_MATCH: ProcessItem = { type: "tool", text: "rg TODO", args: { command: "rg TODO" }, result: { aggregatedOutput: "", exitCode: 1 } };

async function render(items: ProcessItem[], expand = false) {
  await act(async () => {
    root.render(
      <ProcessDisclosure items={items} turnLive={false} processId={1} seenTools={new Set()} />,
    );
  });
  // A settled run mounts folded; open it the way the user does.
  if (expand) await act(async () => header().click());
}

function header(): HTMLButtonElement {
  return container.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
}

describe("process summary line", () => {
  it("adds the command and failure counts after the existing label, the failures in the error color", async () => {
    await render([{ type: "thinking", text: "想一想" }, OK_BASH, FAILED_BASH, READ]);
    expect(header().textContent).toBe("思考 1 次 工具调用 3 次· 2 个命令· 1 个失败");
    const failed = header().querySelector('[data-process-summary-segment="error"]');
    expect(failed?.textContent).toBe("· 1 个失败");
    expect(failed?.className).toContain("text-text-error-primary");
  });

  it("shows no segment for what is not there", async () => {
    await render([READ, { type: "tool", text: "Grep", args: { pattern: "x" }, result: "" }]);
    expect(header().textContent).toBe("工具调用 2 次");
    await render([{ type: "thinking", text: "只有思考" }]);
    expect(header().textContent).toBe("思考过程");
  });

  it("does not count a lone search's no-match exit as a failure", async () => {
    await render([NO_MATCH]);
    expect(header().textContent).toBe("工具调用 1 次· 1 个命令");
    expect(processStats([NO_MATCH])).toEqual({ thinking: 0, tools: 1, commands: 1, failures: 0 });
  });
});

describe("failed tool rows", () => {
  it("mark the call with a red dot, 失败, its exit code and run time, and open its result in one click", async () => {
    await render([OK_BASH, FAILED_BASH], true);
    const toggles = container.querySelectorAll<HTMLButtonElement>("[data-tool-failed]");
    expect(toggles).toHaveLength(1);
    const toggle = toggles[0];
    expect(toggle.textContent).toBe("失败· 退出码 1· 2.6s");
    expect(toggle.querySelector(".rounded-full.bg-text-error-primary")).not.toBeNull();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("aria-label")).toBe("失败 · 退出码 1 · 2.6s · 展开失败的调用");
    expect(container.textContent).not.toContain("FAIL src/a.test.ts");

    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    // The result opens as an error, with the text the engine reported.
    expect(container.textContent).toContain("FAIL src/a.test.ts");
    const output = [...container.querySelectorAll("pre")].find((pre) => pre.textContent?.includes("FAIL src/a.test.ts"));
    expect(output?.className).toContain("text-red-600");

    await act(async () => toggle.click());
    expect(container.textContent).not.toContain("FAIL src/a.test.ts");
  });

  it("show the error text of a failed edit instead of the diff it meant to apply", async () => {
    await render(
      [
        {
          type: "tool",
          text: "Edit",
          path: "src/a.ts",
          args: { file_path: "src/a.ts", old_string: "const a = 1;", new_string: "const a = 2;" },
          result: { text: "<tool_use_error>String to replace not found</tool_use_error>", isError: true },
        },
      ],
      true,
    );
    const toggle = container.querySelector<HTMLButtonElement>("[data-tool-failed]")!;
    expect(toggle.textContent).toBe("失败");
    await act(async () => toggle.click());
    expect(container.textContent).toContain("String to replace not found");
    // No added / removed diff lines: the edit never happened.
    expect(container.querySelector('[class*="bg-emerald-500/10"]')).toBeNull();
    expect(container.querySelector('[class*="bg-red-500/10"]')).toBeNull();
  });

  it("keep the plain 参数 toggle on calls that did not fail", async () => {
    await render([OK_BASH], true);
    expect(container.querySelector("[data-tool-failed]")).toBeNull();
    expect(container.querySelector('button[aria-label="展开工具参数"]')).not.toBeNull();
  });
});

describe("anchor rail", () => {
  let seq = 0;
  const m = (role: string, text: string, extra: Partial<Message> = {}): Message => ({ seq: ++seq, role, text, ts: null, ...extra });

  it("counts each turn's tool steps and failures from its process rows", () => {
    const messages = [
      m("user", "第一问"),
      m("tool", "Bash", { args: { command: "ls" }, result: "a" }),
      m("thinking", "嗯"),
      m("tool", "Bash", { args: { command: "make" }, result: { text: "Exit code 2", isError: true } }),
      m("assistant", "答一"),
      m("tool", "Read", { result: "x" }),
      m("user", "第二问"),
      m("assistant", "答二"),
    ];
    const rows = buildRows(messages);
    const anchors = createAnchorRowsBuilder()(rows);
    expect(anchors.map(({ title, steps, failures }) => ({ title, steps, failures }))).toEqual([
      { title: "第一问", steps: 3, failures: 1 },
      { title: "第二问", steps: undefined, failures: undefined },
    ]);
    const process = rows.find((row) => row.kind === "process")!;
    expect(rowStepCounts(process)).toBe(rowStepCounts(process));
  });

  it("keeps anchor identity while counts hold, and updates them as a running turn adds steps", () => {
    const build = createAnchorRowsBuilder();
    const user = m("user", "问");
    const first = build(buildRows([user, m("tool", "Read", { result: "x" })]));
    expect(build(buildRows([user, ...[]]))).not.toBe(first);
    const tool = m("tool", "Bash", { args: { command: "ls" } });
    const running = build(buildRows([user, tool]));
    expect(build(buildRows([user, tool]))).toBe(running);
    const failed = build(buildRows([user, { ...tool, result: { text: "boom", isError: true } }]));
    expect(failed[0]).toMatchObject({ steps: 1, failures: 1 });
  });

  it("shows a red dot on a failed turn's dash and the steps in its preview", async () => {
    const onScroll = vi.fn();
    await act(async () => {
      root.render(
        <MessageAnchorRail
          activeAnchorId={null}
          anchors={[
            { id: "u-1", title: "第一问", steps: 12, failures: 2 },
            { id: "u-2", title: "第二问", steps: 3 },
            { id: "u-3", title: "第三问" },
          ]}
          navigationLabel="消息导航"
          getFallbackTitle={(index) => `第 ${index + 1} 条`}
          onScrollToAnchor={onScroll}
          formatStats={(anchor) => (anchor.steps ? `${anchor.steps} 步${anchor.failures ? ` · ${anchor.failures} 个失败` : ""}` : null)}
        />,
      );
    });
    const dashes = container.querySelectorAll<HTMLButtonElement>("button[data-anchor-id]");
    expect([...dashes].map((dash) => dash.querySelector("[data-anchor-failed]") !== null)).toEqual([true, false, false]);

    await act(async () => dashes[0].dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
    expect(container.querySelector('[role="tooltip"]')?.textContent).toContain("12 步 · 2 个失败");
    await act(async () => dashes[2].dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
    const tooltip = container.querySelector('[role="tooltip"]');
    expect(tooltip?.textContent).toBe("3. 第三问");
  });
});
