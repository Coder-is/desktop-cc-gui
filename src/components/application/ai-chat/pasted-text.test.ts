import { beforeEach, describe, expect, it } from "vitest";
import {
  decodePaste,
  encodePaste,
  forgetPaste,
  isLongPaste,
  lineCount,
  rememberPaste,
  splitPastes,
} from "./pasted-text";

const lines = (n: number, word = "line") =>
  Array.from({ length: n }, (_, i) => `${word} ${i}`).join("\n");

const pasted = (text: string) =>
  splitPastes(text)
    .filter((part) => part.pasted)
    .map((part) => part.text);

let known: string[] = [];
function remember(text: string) {
  known.push(text);
  rememberPaste(text);
}

beforeEach(() => {
  known.forEach(forgetPaste);
  known = [];
});

describe("isLongPaste", () => {
  it("goes by lines or by size, whichever is reached first", () => {
    expect(isLongPaste(lines(30))).toBe(false);
    expect(isLongPaste(lines(31))).toBe(true);
    expect(isLongPaste("x".repeat(2_000))).toBe(false);
    expect(isLongPaste("x".repeat(2_001))).toBe(true);
  });

  it("counts lines without a trailing-newline surprise", () => {
    expect(lineCount("")).toBe(1);
    expect(lineCount("a\nb")).toBe(2);
    expect(lineCount("a\nb\n")).toBe(3);
  });
});

describe("splitPastes", () => {
  it("leaves text without a remembered paste in one piece", () => {
    expect(splitPastes("hello")).toEqual([{ text: "hello", pasted: false }]);
    expect(splitPastes("")).toEqual([{ text: "", pasted: false }]);
  });

  it("finds every occurrence and always adds up to the original", () => {
    const paste = lines(40);
    remember(paste);
    const draft = `before ${paste} middle ${paste}`;
    const parts = splitPastes(draft);
    expect(parts.map((part) => part.pasted)).toEqual([false, true, false, true]);
    expect(parts.map((part) => part.text).join("")).toBe(draft);
  });

  it("prefers the longer paste when it contains a shorter one", () => {
    const short = lines(40);
    const long = `intro\n${short}\noutro`;
    remember(short);
    remember(long);
    expect(pasted(`${long} and ${short}`)).toEqual([long, short]);
  });

  it("no longer recognizes a paste whose text was edited or that was forgotten", () => {
    const paste = lines(40);
    remember(paste);
    expect(pasted(paste.replace("line 7", "line seven"))).toEqual([]);
    forgetPaste(paste);
    expect(pasted(paste)).toEqual([]);
  });

  it("remembers a bounded number of pastes and forgets the oldest", () => {
    for (let i = 0; i < 21; i++) remember(lines(40, `paste${i}`));
    expect(pasted(lines(40, "paste0"))).toEqual([]);
    expect(pasted(lines(40, "paste1"))).toHaveLength(1);
    expect(pasted(lines(40, "paste20"))).toHaveLength(1);
  });

  it("remembers a bounded amount of text, but always the latest paste", () => {
    const old = lines(40);
    const huge = "x".repeat(9_000_000);
    remember(old);
    remember(huge);
    expect(pasted(old)).toEqual([]);
    expect(pasted(huge)).toHaveLength(1);
  });
});

describe("encodePaste", () => {
  it.each([
    ["markup that a sanitizer drops", '<!-- a --></script><title>x</title>]]> "q" & \\ \'s\''],
    ["surrounding whitespace", "\n\t  indented\r\n  "],
    ["Chinese, emoji and a lone surrogate", "中文😀\ud800 end"],
    ["line separators", "a\u2028b\u2029c"],
  ])("round-trips %s", (_name, text) => {
    const encoded = encodePaste(text);
    expect(decodePaste(encoded)).toBe(text);
    expect(encoded).not.toMatch(/[<>\n\r]/);
  });
});
