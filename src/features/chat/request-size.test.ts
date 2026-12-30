import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestSize } from "@/lib/ipc";
import {
  dismissLargeRequest,
  largeRequestOf,
  refreshRequestSize,
  requestSizeLevel,
  useRequestSizes,
} from "./request-size";

const sessionRequestSize = vi.hoisted(() => vi.fn());
vi.mock("@/lib/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ipc")>()),
  ipc: { sessionRequestSize },
}));

const MB = 1024 * 1024;
const KEY = "claude/s-1";
const sized = (mb: number): RequestSize => ({ bytes: mb * MB, images: 2, imageBytes: MB });
const read = async (mb: number) => {
  sessionRequestSize.mockResolvedValueOnce(sized(mb));
  await refreshRequestSize(KEY);
};

beforeEach(() => {
  sessionRequestSize.mockReset().mockResolvedValue(null);
  useRequestSizes.setState({ byKey: {}, dismissed: {} });
});

describe("refreshRequestSize", () => {
  it("asks only about Claude Code conversations that have an id", async () => {
    for (const key of ["new:claude:/tmp/ws", "codex/s-1", "claude/", ""]) await refreshRequestSize(key);
    expect(sessionRequestSize).not.toHaveBeenCalled();
    await read(3);
    expect(sessionRequestSize).toHaveBeenCalledExactlyOnceWith("claude", "s-1");
    expect(useRequestSizes.getState().byKey).toEqual({ [KEY]: sized(3) });
  });

  it("does not let an older, slower read overwrite a newer one", async () => {
    const slow = Promise.withResolvers<RequestSize>();
    sessionRequestSize.mockReturnValueOnce(slow.promise);
    const first = refreshRequestSize(KEY);
    await read(1);
    slow.resolve(sized(28));
    await first;
    expect(useRequestSizes.getState().byKey[KEY]).toEqual(sized(1));
  });

  it("keeps the last figure when a read fails, and none without a transcript", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await read(12);
    sessionRequestSize.mockRejectedValueOnce(new Error("locked"));
    await refreshRequestSize(KEY);
    expect(useRequestSizes.getState().byKey[KEY]).toEqual(sized(12));
    await refreshRequestSize(KEY);
    expect(useRequestSizes.getState().byKey).toEqual({});
  });
});

describe("large requests", () => {
  it("start at 8 MB and come close to the limit at 24 MB", async () => {
    expect([0, 8 * MB - 1, 8 * MB, 24 * MB - 1, 24 * MB, 40 * MB].map(requestSizeLevel)).toEqual([0, 0, 1, 1, 2, 2]);
    expect(largeRequestOf(KEY)).toBeNull();
    await read(7.9);
    expect(largeRequestOf(KEY)).toBeNull();
    await read(12);
    expect(largeRequestOf(KEY)).toBe(12 * MB);
  });

  it("remember at which level the reminder was closed until the conversation is small again", async () => {
    await read(12);
    dismissLargeRequest(KEY);
    await read(20);
    expect(useRequestSizes.getState().dismissed).toEqual({ [KEY]: 1 });
    await read(0.1);
    expect(useRequestSizes.getState().dismissed).toEqual({});
  });
});
