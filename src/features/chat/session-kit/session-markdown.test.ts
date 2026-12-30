import { beforeAll, describe, expect, it } from "vitest";
import i18n from "@/lib/i18n";
import type { Message } from "@/lib/ipc";
import { AGENT_BLOCK_HEADER } from "../components/agent-block";
import {
  buildSessionMarkdown,
  formatStamp,
  markdownFileName,
  MD_RESULT_LINES,
  type SessionMarkdownSource,
} from "./session-markdown";

const t = i18n.t.bind(i18n);

let seq = 0;
function msg(role: string, text: string, extra: Partial<Message> = {}): Message {
  seq += 1;
  return { seq, role, text, ts: null, ...extra };
}

function source(messages: Message[], extra: Partial<SessionMarkdownSource> = {}): SessionMarkdownSource {
  return {
    title: "整理发布脚本",
    engine: "claude",
    sessionId: "12345678-abcd-4000-9000-123456789abc",
    workspacePath: "/ws/app",
    messages,
    ...extra,
  };
}

const full = (messages: Message[], extra?: Partial<SessionMarkdownSource>) =>
  buildSessionMarkdown(source(messages, extra), { process: true }, t);
const qa = (messages: Message[], extra?: Partial<SessionMarkdownSource>) =>
  buildSessionMarkdown(source(messages, extra), { process: false }, t);

beforeAll(async () => {
  await i18n.changeLanguage("zh");
});

describe("buildSessionMarkdown", () => {
  it("writes the header and one section per turn, in order", () => {
    const start = "2026-12-17T02:00:00.000Z";
    const end = "2026-12-17T03:30:00.000Z";
    const md = full([
      msg("user", "第一个问题", { ts: start }),
      msg("assistant", "第一个回答", { model: "anthropic/claude-opus-4-1" }),
      msg("user", "第二个问题"),
      msg("assistant", "第二个回答", { model: "claude-sonnet-4-5", ts: end }),
    ]);
    expect(md.startsWith("# 整理发布脚本\n\n")).toBe(true);
    expect(md).toContain("- 引擎：Claude Code");
    // Models come from the replies themselves, without the relay prefix.
    expect(md).toContain("- 模型：claude-opus-4-1、claude-sonnet-4-5");
    expect(md).toContain("- 工作目录：`/ws/app`");
    expect(md).toContain("- 会话 ID：`12345678-abcd-4000-9000-123456789abc`");
    expect(md).toContain(`- 时间：${formatStamp(Date.parse(start))} → ${formatStamp(Date.parse(end))}`);
    const order = ["## 第 1 轮", "第一个问题", "**助手**", "第一个回答", "## 第 2 轮", "第二个问题", "第二个回答"];
    const positions = order.map((part) => md.indexOf(part));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(md).toContain(`## 第 1 轮 · ${formatStamp(Date.parse(start))}`);
  });

  it("prefers the session list's time range and model when given", () => {
    const md = full([msg("user", "q"), msg("assistant", "a")], {
      model: "relay/gpt-6",
      createdAt: Date.parse("2026-12-01T00:00:00Z"),
      updatedAt: Date.parse("2026-12-02T00:00:00Z"),
    });
    expect(md).toContain("- 模型：gpt-6");
    expect(md).toContain(
      `- 时间：${formatStamp(Date.parse("2026-12-01T00:00:00Z"))} → ${formatStamp(Date.parse("2026-12-02T00:00:00Z"))}`,
    );
  });

  it("folds a tool run into <details> with the timeline's summary, names, one-line args and the first result lines", () => {
    const md = full([
      msg("user", "看看测试"),
      msg("tool", "Read", { path: "src/a.ts", args: { file_path: "src/a.ts" }, result: "line 1\nline 2" }),
      msg("tool", "Bash", { args: { command: "npm test\n  --silent" }, result: { stdout: "ok\n2 passed", stderr: "" } }),
      msg("assistant", "都通过了"),
    ]);
    expect(md).toContain("<details>\n<summary>工具调用 2 次 · 1 个命令</summary>\n");
    expect(md).toContain("- `Read` · `src/a.ts`\n  ```text\n  line 1\n  line 2\n  ```");
    // The argument summary stays on one line.
    expect(md).toContain("- `Bash` · `npm test --silent`\n  ```text\n  ok\n  2 passed\n  ```");
    expect(md.indexOf("</details>")).toBeLessThan(md.indexOf("都通过了"));
  });

  it("marks failed calls with the exit code and run time, and counts them in the summary", () => {
    const md = full([
      msg("user", "跑一下"),
      msg("tool", "Bash", {
        args: { command: "npm run build" },
        result: { text: "Exit code 1\nerror TS2345: bad\nmore", isError: true },
        durationMs: 2500,
      }),
      msg("tool", "Edit", {
        path: "src/a.ts",
        args: { file_path: "src/a.ts", old_string: "a", new_string: "b" },
        result: { text: "<tool_use_error>String to replace not found</tool_use_error>", isError: true },
      }),
      msg("assistant", "构建失败了"),
    ]);
    expect(md).toContain("<summary>工具调用 2 次 · 1 个命令 · 2 个失败</summary>");
    expect(md).toContain("- `Bash` · `npm run build` · **失败** · 退出码 1 · 2.5s\n  ```text\n  Exit code 1\n  error TS2345: bad\n  more\n  ```");
    // A failed edit shows why, not the patch it meant to apply.
    expect(md).toContain("- `Edit` · `src/a.ts` · **失败**\n  ```text\n  <tool_use_error>String to replace not found</tool_use_error>\n  ```");
  });

  it("states a successful edit by its size instead of dumping the patch", () => {
    const md = full([
      msg("user", "改一下"),
      msg("tool", "Edit", {
        path: "src/a.ts",
        args: { file_path: "src/a.ts", old_string: "a\nb", new_string: "a\nc\nd" },
        result: "The file has been updated.",
      }),
    ]);
    expect(md).toContain("- `Edit` · `src/a.ts` · +2 −1");
    expect(md).not.toContain("The file has been updated.");
  });

  it("writes pictures as placeholders and never base64", () => {
    const base64 = "iVBORw0KGgo".repeat(200);
    const md = full([
      msg("user", "看这张图", {
        images: [`data:image/png;base64,${base64}`, "/Users/me/shots/screen.png", "ccgui-image:abc123.png"],
      }),
      msg("tool", "screenshot", { result: { content: [{ type: "image", data: base64, mimeType: "image/png" }] } }),
      msg("assistant", `生成好了：![预览](data:image/png;base64,${base64}) 以及 data:image/jpeg;base64,${base64}`),
    ]);
    expect(md).not.toContain(base64);
    expect(md).not.toContain("data:image");
    expect(md).toContain("[图片] [图片：screen.png] [图片]");
    expect(md).toContain("生成好了：[图片：预览] 以及 [图片]");
    // The screenshot call names its picture and leaves no payload behind.
    expect(md).toMatch(/- `screenshot`\n {2}\[图片\]\n\n<\/details>/);
    expect(md).not.toContain('"type":"image"');
  });

  it("puts thinking in the fold as a quote and keeps a stray </details> from closing it", () => {
    const md = full([
      msg("user", "想一想"),
      msg("thinking", "先看结构\n\n</details> 不应关闭折叠"),
      msg("assistant", "结论"),
    ]);
    expect(md).toContain("<details>\n<summary>思考过程</summary>\n\n> 先看结构\n>\n> &lt;/details> 不应关闭折叠\n\n</details>");
    expect(md.match(/<\/details>/g)).toHaveLength(1);
  });

  it("labels each thinking block inside a mixed run", () => {
    const md = full([
      msg("user", "q"),
      msg("thinking", "想法 A"),
      msg("tool", "Read", { path: "a.ts", result: "x" }),
      msg("thinking", "想法 B"),
    ]);
    expect(md).toContain("<summary>思考 2 次 工具调用 1 次</summary>");
    expect(md.match(/> \*\*思考过程\*\*/g)).toHaveLength(2);
  });

  it("copies only questions and answers when the process is left out", () => {
    const md = qa([
      msg("user", "问题"),
      msg("thinking", "内部思考"),
      msg("tool", "Bash", { args: { command: "rm -rf build" }, result: "done" }),
      msg("assistant", "回答"),
    ]);
    expect(md).toContain("问题");
    expect(md).toContain("回答");
    expect(md).not.toContain("<details>");
    expect(md).not.toContain("内部思考");
    expect(md).not.toContain("rm -rf build");
  });

  it("shows the user's own words: no Bot block, no internal contribution", () => {
    const md = full([
      msg("user", `帮我审查\n\n${AGENT_BLOCK_HEADER}\n\nAgent Name: 审查员\n\nAgent Icon: 🔍\n\n你是严格的审查员`),
      msg("user", "继续\n\n[CCGUI internal system-tail]\n隐藏背景"),
    ]);
    expect(md).toContain("帮我审查");
    expect(md).not.toContain("Agent Role");
    expect(md).not.toContain("隐藏背景");
  });

  it("drops what the timeline hides and keeps compaction as a marker line", () => {
    const md = full([
      msg("user", "q"),
      msg("assistant", "·"),
      msg("__agent_status__", ""),
      msg("assistant", "a1"),
      msg("user", "/compact"),
      msg("assistant", "a2"),
    ]);
    expect(md).not.toContain("·\n");
    expect(md).not.toContain("/compact");
    expect(md).toContain("*已压缩上下文*");
    expect(md.indexOf("a1")).toBeLessThan(md.indexOf("*已压缩上下文*"));
    expect(md.indexOf("*已压缩上下文*")).toBeLessThan(md.indexOf("a2"));
  });

  it("says so for an empty session and keeps the header", () => {
    const md = full([]);
    expect(md).toContain("# 整理发布脚本");
    expect(md).toContain("- 引擎：Claude Code");
    expect(md).toContain("*这个会话还没有对话内容*");
    expect(qa([])).toContain("*这个会话还没有对话内容*");
    expect(full([], { title: "   " })).toContain("# 未命名会话");
  });

  it("keeps long answers whole but bounds tool output and argument lines", () => {
    const longAnswer = `开头${"长".repeat(200_000)}结尾`;
    const manyLines = Array.from({ length: 10_000 }, (_, index) => `line ${index}`).join("\n");
    const md = full([
      msg("user", "q"),
      msg("tool", "Bash", { args: { command: `echo ${"x".repeat(1000)}` }, result: manyLines }),
      msg("tool", "Read", { path: "big.log", result: "y".repeat(5000) }),
      msg("assistant", longAnswer),
    ]);
    expect(md).toContain(longAnswer);
    expect(md).toContain(`  line ${MD_RESULT_LINES - 1}\n`);
    expect(md).not.toContain(`line ${MD_RESULT_LINES}\n`);
    expect(md).toContain(`…（还有 ${10_000 - MD_RESULT_LINES} 行）`);
    expect(md).toContain(`\`echo ${"x".repeat(155)}…\``);
    expect(md).toContain(`  ${"y".repeat(300)}…\n`);
  });

  it("fences results that contain backticks with a longer fence", () => {
    const md = full([msg("user", "q"), msg("tool", "Read", { path: "README.md", result: "```js\ncode\n```" })]);
    expect(md).toContain("  ````text\n  ```js\n  code\n  ```\n  ````");
  });

  it("keeps a goal that goes on as a line of its own", () => {
    const messages = [
      msg("user", "/goal 跑通测试"),
      msg("assistant", "先看看"),
      msg("user", "/goal resume"),
      msg("assistant", "都过了"),
    ];
    const md = full(messages);
    const order = ["/goal 跑通测试", "先看看", "*继续目标*", "**助手**\n\n都过了"];
    const positions = order.map((part) => md.indexOf(part));
    expect(positions.every((position, i) => position > (positions[i - 1] ?? -1))).toBe(true);
    expect(md).not.toContain("/goal resume");
    expect(qa(messages)).not.toContain("继续目标");
  });

  it("notes a history cut at the loader's cap", () => {
    const md = buildSessionMarkdown(source([msg("user", "q")]), { process: true, truncated: true }, t);
    expect(md).toContain("*会话太长，只导出了最近的部分，更早的内容没有包含在内*");
  });

  it("follows the interface language", async () => {
    await i18n.changeLanguage("en");
    try {
      const md = full([msg("user", "question"), msg("tool", "Bash", { args: { command: "make" }, result: { text: "Exit code 2", isError: true } })]);
      expect(md).toContain("- Engine: Claude Code");
      expect(md).toContain("## Turn 1");
      expect(md).toContain("**Failed** · exit code 2");
      expect(md).toContain("<summary>1 tool calls · 1 command · 1 failed</summary>");
    } finally {
      await i18n.changeLanguage("zh");
    }
  });
});

describe("markdownFileName", () => {
  const at = new Date(2026, 11, 17, 9, 30);

  it("joins the title and the date", () => {
    expect(markdownFileName("整理发布脚本", at, "未命名会话")).toBe("整理发布脚本-2026-12-17.md");
  });

  it("replaces what file systems refuse and trims the edges", () => {
    expect(markdownFileName(' a/b\\c:d*e?f"g<h>i|j\n ', at, "x")).toBe("a_b_c_d_e_f_g_h_i_j-2026-12-17.md");
    expect(markdownFileName("...hidden.", at, "x")).toBe("hidden-2026-12-17.md");
  });

  it("caps the length and falls back for an empty title", () => {
    expect(markdownFileName("长".repeat(200), at, "x")).toBe(`${"长".repeat(60)}-2026-12-17.md`);
    expect(markdownFileName("  /// ", at, "未命名会话")).toBe("未命名会话-2026-12-17.md");
  });
});
