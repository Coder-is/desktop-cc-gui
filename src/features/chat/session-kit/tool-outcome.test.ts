import { describe, expect, it } from "vitest";
import { isLoneSearchCommand, toolOutcome } from "./tool-outcome";

describe("toolOutcome", () => {
  it("reads a pending or successful call as not failed", () => {
    expect(toolOutcome({ text: "Read" })).toEqual({ failed: false, exitCode: null });
    expect(toolOutcome({ text: "Read", result: "file text" })).toEqual({ failed: false, exitCode: null });
    expect(toolOutcome({ text: "Bash", result: { stdout: "ok", stderr: "" } }).failed).toBe(false);
    expect(toolOutcome({ text: "ls", args: { command: "ls" }, result: { aggregatedOutput: "a", exitCode: 0 } })).toEqual({
      failed: false,
      exitCode: 0,
    });
  });

  it("takes the engines' error flags, top level or under details", () => {
    // Claude failures as the host keeps them, with the exit code the text spells out.
    expect(toolOutcome({ text: "Bash", result: { text: "Exit code 2\nboom", isError: true } })).toEqual({
      failed: true,
      exitCode: 2,
    });
    expect(toolOutcome({ text: "Bash", result: { text: "Error: Exit code 127\nnot found", isError: true } }).exitCode).toBe(127);
    // pi / omp end their shell failures with the code instead.
    expect(toolOutcome({ text: "bash", result: { text: "x\nCommand exited with code 3\n", isError: true } }).exitCode).toBe(3);
    expect(toolOutcome({ text: "edit", result: { content: [], details: { isError: true } } }).failed).toBe(true);
    expect(toolOutcome({ text: "read", result: { text: "no such file", is_error: true } })).toEqual({ failed: true, exitCode: null });
  });

  it("treats failed / declined statuses as failures", () => {
    for (const status of ["failed", "declined", "rejected", "error"]) {
      expect(toolOutcome({ text: "apply_patch", result: { status } }).failed, status).toBe(true);
    }
    expect(toolOutcome({ text: "apply_patch", result: { status: "completed" } }).failed).toBe(false);
  });

  it("decides an unflagged exit code by the command: exit 1 of a lone search is no match", () => {
    const run = (command: string, exitCode: number) =>
      toolOutcome({ text: command, args: { command }, result: { aggregatedOutput: "", exitCode } });
    expect(run("npm test", 1)).toEqual({ failed: true, exitCode: 1 });
    expect(run("rg TODO src", 1)).toEqual({ failed: false, exitCode: 1 });
    expect(run("bash -lc 'grep -n foo a.txt'", 1).failed).toBe(false);
    expect(run('rg "a|b" src', 1).failed).toBe(false);
    // A pipeline's status is its last command's; a search in the middle says nothing.
    expect(run("grep foo a.txt | wc -l", 1).failed).toBe(true);
    // Any other code of a search is a real error (bad flag, unreadable path).
    expect(run("rg --bogus", 2)).toEqual({ failed: true, exitCode: 2 });
  });

  it("recognises a bare <tool_use_error> string and nothing else in plain text", () => {
    expect(toolOutcome({ text: "Edit", result: "<tool_use_error>String not found</tool_use_error>" }).failed).toBe(true);
    expect(toolOutcome({ text: "Bash", result: "Exit code 1 appears in this log" }).failed).toBe(false);
    expect(toolOutcome({ text: "Read", result: "error: this line is file content" }).failed).toBe(false);
  });

  it("never counts a declined question as a failed call", () => {
    expect(toolOutcome({ text: "AskUserQuestion", result: { text: "Permission denied by SDK", isError: true } }).failed).toBe(false);
  });

  it("caches the verdict per call object", () => {
    const call = { text: "Bash", result: { text: "Exit code 1", isError: true } };
    expect(toolOutcome(call)).toBe(toolOutcome(call));
  });
});

describe("isLoneSearchCommand", () => {
  it.each([
    ["rg foo", true],
    ["/usr/bin/grep -r foo .", true],
    ["git grep foo", true],
    ["findstr foo a.txt", true],
    ["\"C:\\\\Windows\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe\" -Command 'rg foo'", true],
    ["git status", false],
    ["rg foo && echo done", false],
    ["npm run grep", false],
    ["", false],
  ])("%s → %s", (command, expected) => {
    expect(isLoneSearchCommand(command)).toBe(expected);
  });
});
