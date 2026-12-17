import { describe, expect, it } from "vitest";
import type { EngineEventPayload } from "@/lib/events";
import { normalizeEngineEvent } from "./normalized-runtime-events";

const context = {
  turnId: "run-7",
  workspaceId: "workspace-1",
  workspacePath: "S:/work/project",
  occurredAt: "2026-09-12T08:30:00.000Z",
};

function event(kind: EngineEventPayload["kind"], data: unknown): EngineEventPayload {
  return {
    runId: "run-7",
    sessionId: "session-3",
    engine: "claude",
    seq: 12,
    kind,
    data,
  };
}

describe("normalizeEngineEvent permission projection", () => {
  it("reports structured permission requests without exposing the user-facing message", () => {
    const normalized = normalizeEngineEvent(
      event("permission_denied", {
        tool: "Read",
        path: "C:/outside/model.json",
        message: "private approval instructions",
      }),
      context,
    );
    expect(normalized).toMatchObject({
      kind: "permission-requested",
      turnId: "run-7",
      tool: "Read",
      path: "C:/outside/model.json",
    });
    expect(normalized).not.toHaveProperty("message");
  });

  it("leaves missing, blank and non-string permission fields unknown rather than parsing prose", () => {
    for (const data of [
      { message: "Read needs approval for C:/secret.txt" },
      { tool: "  ", path: "", message: "Read C:/secret.txt" },
      { tool: 42, path: { path: "C:/secret.txt" } },
    ]) {
      expect(normalizeEngineEvent(event("permission_denied", data), context)).toEqual({
        eventId: "run-7:12",
        runId: "run-7",
        turnId: "run-7",
        engine: "claude",
        sessionId: "session-3",
        workspaceId: "workspace-1",
        workspacePath: "S:/work/project",
        occurredAt: context.occurredAt,
        kind: "permission-requested",
        tool: null,
        path: null,
      });
    }
  });

  it("does not publish a permission fact from a payload that is not an object", () => {
    for (const data of [null, undefined, "Read C:/secret.txt", 42, true, []]) {
      expect(normalizeEngineEvent(event("permission_denied", data), context)).toBeNull();
    }
  });
});

describe("normalizeEngineEvent file changes", () => {
  function toolMessage(data: Record<string, unknown>) {
    return event("message", { role: "tool", ...data });
  }

  it("reports a settled edit as a file change", () => {
    expect(
      normalizeEngineEvent(
        toolMessage({
          text: "Edit · change greeting",
          args: { file_path: "S:/work/project/a.ts", old_string: "one", new_string: "two" },
          result: { details: { path: "S:/work/project/a.ts" } },
          toolCallId: "call-ok",
        }),
        context,
      ),
    ).toMatchObject({ kind: "file-changed", path: "a.ts" });
  });

  it("a failed edit is not a file change, wherever the result carries the flag", () => {
    // pi / omp line protocol: the flag sits on the result itself; OMP's ACP
    // rawOutput keeps it inside `details` only.
    for (const result of [
      { isError: true, content: "Validation failed" },
      { is_error: true },
      { content: [{ type: "text", text: "Validation failed" }], details: { isError: true, error: "Validation failed" } },
    ]) {
      const normalized = normalizeEngineEvent(
        toolMessage({
          text: "Edit · change greeting",
          args: { file_path: "S:/work/project/a.ts", old_string: "one", new_string: "two" },
          result,
          toolCallId: "call-failed",
        }),
        context,
      );
      expect(normalized).toMatchObject({ kind: "tool-finished" });
    }
  });
});
