import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  answerRoutineBrowserConfirm,
  confirmRoutineBrowser,
  currentRoutineBrowserConfirm,
  resetRoutineBrowserConfirmForTests,
} from "./browser-confirm";

beforeEach(() => {
  vi.useFakeTimers();
  resetRoutineBrowserConfirmForTests();
});

afterEach(() => {
  vi.useRealTimers();
});

async function flush() {
  await vi.advanceTimersByTimeAsync(0);
}

describe("routine browser confirmation", () => {
  it("resolves with the user's answer and clears the request", async () => {
    const answer = confirmRoutineBrowser({ botName: "SEO 专家", routineName: "每日收录检查" });
    await flush();
    expect(currentRoutineBrowserConfirm()).toEqual({ botName: "SEO 专家", routineName: "每日收录检查" });
    answerRoutineBrowserConfirm(true);
    await expect(answer).resolves.toBe(true);
    expect(currentRoutineBrowserConfirm()).toBeNull();
  });

  it("asks one run at a time instead of overwriting a pending question", async () => {
    const first = confirmRoutineBrowser({ botName: "A", routineName: "r1" });
    const second = confirmRoutineBrowser({ botName: "B", routineName: "r2" });
    await flush();
    expect(currentRoutineBrowserConfirm()?.botName).toBe("A");
    answerRoutineBrowserConfirm(false);
    await expect(first).resolves.toBe(false);
    await flush();
    expect(currentRoutineBrowserConfirm()?.botName).toBe("B");
    answerRoutineBrowserConfirm(true);
    await expect(second).resolves.toBe(true);
  });

  it("counts no answer in time as a no, so an unattended run never gets the browser", async () => {
    const answer = confirmRoutineBrowser({ botName: "A", routineName: "r" }, 1000);
    await flush();
    await vi.advanceTimersByTimeAsync(999);
    expect(currentRoutineBrowserConfirm()).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    await expect(answer).resolves.toBe(false);
    expect(currentRoutineBrowserConfirm()).toBeNull();
  });

  it("a late timeout of an answered question does not dismiss the next one", async () => {
    const first = confirmRoutineBrowser({ botName: "A", routineName: "r1" }, 1000);
    const second = confirmRoutineBrowser({ botName: "B", routineName: "r2" }, 5000);
    await flush();
    answerRoutineBrowserConfirm(true);
    await expect(first).resolves.toBe(true);
    await flush();
    await vi.advanceTimersByTimeAsync(1500);
    expect(currentRoutineBrowserConfirm()?.botName).toBe("B");
    answerRoutineBrowserConfirm(true);
    await expect(second).resolves.toBe(true);
  });
});
