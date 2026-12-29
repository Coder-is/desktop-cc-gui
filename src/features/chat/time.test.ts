import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { nextTimeChange, relativeTime } from "./time";

const now = new Date(2026, 11, 27, 16, 57, 39).getTime();

beforeEach(() => {
  vi.useFakeTimers({ now });
});

afterEach(() => {
  vi.useRealTimers();
});

it("shows the recorded local time after a clock rollback, or the date across midnight", () => {
  const later = new Date(2026, 11, 27, 22, 15, 1);
  const tomorrow = new Date(2026, 11, 28, 0, 5);
  expect(relativeTime(later.getTime())).toBe("22:15");
  expect(relativeTime(tomorrow.getTime())).toBe(tomorrow.toLocaleDateString());
  expect(relativeTime(now - 8 * 3_600_000)).toBe("8小时");
});

it("reserves 刚刚 for the first elapsed minute", () => {
  expect(relativeTime(now + 1)).toBe("16:57");
  for (const age of [-86_400_000, -60_000, -1, 0, 1, 30_000, 59_999, 60_000, 3_600_000, 86_400_000]) {
    expect(relativeTime(now - age) === "刚刚", `age ${age}`).toBe(age >= 0 && age < 60_000);
  }
});

it("schedules the next actual label change until the 30-day cutoff", () => {
  const day = 86_400_000;
  for (const age of [0, 1, 59_999, 60_000, 1_234_567, 3_599_999, 3_600_000, day - 1, day, 5.5 * day, 30 * day - 1]) {
    const ms = now - age;
    const next = nextTimeChange(ms, now);
    vi.setSystemTime(now);
    const before = relativeTime(ms);
    vi.setSystemTime(next - 1);
    expect(relativeTime(ms), `age ${age}`).toBe(before);
    vi.setSystemTime(next);
    expect(relativeTime(ms), `age ${age}`).not.toBe(before);
  }
  expect(nextTimeChange(now - 30 * day, now)).toBe(Infinity);
});

it("keeps static labels, missing timestamps and older dates intact", () => {
  expect(relativeTime("1h")).toBe("1h");
  expect(relativeTime(null)).toBe("");
  expect(relativeTime(0)).toBe("");
  expect(relativeTime(NaN)).toBe("");
  expect(relativeTime(Infinity)).toBe("");
  expect(relativeTime(now - 60_000)).toBe("1分钟");
  expect(relativeTime(now - 86_400_000)).toBe("1天");
  const old = now - 30 * 86_400_000;
  expect(relativeTime(old)).toBe(new Date(old).toLocaleDateString());
});
