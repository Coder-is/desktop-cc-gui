import { describe, expect, it } from "vitest";
import { resumeCommand, supportsResumeCommand } from "./resume-command";

const UUID = "12345678-abcd-4000-9000-123456789abc";

describe("resumeCommand", () => {
  it.each([
    // Each command uses the flag the engine's own adapter resumes with
    // (src-tauri/src/engine/*): claude.rs --resume, codex.rs `resume <id>`,
    // codebuddy.rs -r, grok.rs -r, kimi.rs --session.
    ["claude", UUID, `claude --resume ${UUID}`],
    ["codex", "019a0000-0000-7000-8000-000000000001", "codex resume 019a0000-0000-7000-8000-000000000001"],
    ["codebuddy", "sess-123", "codebuddy -r sess-123"],
    ["grok", UUID, `grok -r ${UUID}`],
    ["kimi", "session_2026.12-17", "kimi --session session_2026.12-17"],
  ])("%s resumes by its native id", (engine, id, command) => {
    expect(supportsResumeCommand(engine)).toBe(true);
    expect(resumeCommand(engine, id)).toBe(command);
  });

  it.each(["opencode", "qoder", "qoder-cn", "dsh", "minimax", "pi", "omp", "agy", "unknown", "constructor", "__proto__"])(
    "%s gets no command: its adapter does not resume through a CLI flag we could hand to a terminal",
    (engine) => {
      expect(supportsResumeCommand(engine)).toBe(false);
      expect(resumeCommand(engine, UUID)).toBeNull();
    },
  );

  it("refuses ids a shell could misread", () => {
    // Claude / Codex only take their UUIDs.
    expect(resumeCommand("claude", "abc")).toBeNull();
    expect(resumeCommand("claude", `${UUID}\n`)).toBeNull();
    expect(resumeCommand("codex", "s-1")).toBeNull();
    // The others take one plain word: no spaces, quotes, operators,
    // substitutions, or a leading dash that would read as a flag.
    for (const id of ["", "a b", "a;rm -rf /", "$(whoami)", "`id`", "a|b", "-r", "--help", "a'b", 'a"b', "a&b", "x".repeat(129)]) {
      expect(resumeCommand("kimi", id), JSON.stringify(id)).toBeNull();
      expect(resumeCommand("codebuddy", id), JSON.stringify(id)).toBeNull();
      expect(resumeCommand("grok", id), JSON.stringify(id)).toBeNull();
    }
  });

  it("never puts a directory into the command", () => {
    expect(resumeCommand("claude", UUID)).not.toMatch(/\bcd\b|[\\/]/);
  });
});
