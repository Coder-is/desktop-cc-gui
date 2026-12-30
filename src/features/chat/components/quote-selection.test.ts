import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buttonSpot, formatQuote, quotableRange, quotableText } from "./quote-selection";

const rect = (left: number, top: number, right: number, bottom: number) => ({ left, top, right, bottom });

let outside: HTMLElement;
let root: HTMLElement;
let after: HTMLElement;

beforeEach(() => {
  document.body.innerHTML =
    '<div id="outside">before</div>' +
    '<div id="root"><p id="a">first line</p><p id="b">second line</p>' +
    '<div class="invisible"><p id="hidden">another session</p></div>' +
    '<textarea>field</textarea></div>' +
    '<div id="after">composer</div>';
  outside = document.getElementById("outside")!;
  root = document.getElementById("root")!;
  after = document.getElementById("after")!;
});
afterEach(() => {
  document.getSelection()?.removeAllRanges();
  document.body.innerHTML = "";
});

function select(from: Node, fromAt: number, to: Node, toAt: number) {
  const range = document.createRange();
  range.setStart(from, fromAt);
  range.setEnd(to, toAt);
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
}
const text = (id: string) => document.getElementById(id)!.firstChild!;

describe("quotableRange", () => {
  it("is the selection when it lies in the conversation", () => {
    select(text("a"), 0, text("b"), 6);
    expect(quotableRange(root)?.toString()).toBe("first linesecond");
  });

  it("is nothing without a selection, or with only blanks selected", () => {
    expect(quotableRange(root)).toBeNull();
    select(text("a"), 2, text("a"), 2);
    expect(quotableRange(root)).toBeNull();
    select(text("a"), 5, text("a"), 6);
    expect(quotableRange(root)).toBeNull();
  });

  it("ignores what is selected elsewhere, or reaches out of the conversation", () => {
    select(after.firstChild!, 0, after.firstChild!, 4);
    expect(quotableRange(root)).toBeNull();
    select(outside.firstChild!, 0, text("a"), 5);
    expect(quotableRange(root)).toBeNull();
    select(text("b"), 0, after.firstChild!, 4);
    expect(quotableRange(root)).toBeNull();
  });

  it("accepts a triple click on the last paragraph, which ends right outside", () => {
    document.querySelector(".invisible")!.remove();
    document.querySelector("textarea")!.remove();
    select(text("b"), 0, after, 0);
    expect(quotableRange(root)?.toString()).toBe("second line");
  });

  it("ignores another session's kept timeline", () => {
    select(text("hidden"), 0, text("hidden"), 7);
    expect(quotableRange(root)).toBeNull();
  });
});

describe("quotableText", () => {
  it("gives a formula as its TeX source, once, even when only part of it is selected", () => {
    root.innerHTML =
      '<p>so <span class="katex"><span class="katex-mathml"><math><mi>x</mi><annotation>x^2</annotation></math></span>' +
      '<span class="katex-html"><span id="sym">x</span>2</span></span> it is</p>' +
      '<span class="katex-display"><span class="katex"><annotation>y=1</annotation>y=1</span></span>';
    select(root.querySelector("p")!.firstChild!, 0, root.querySelector(".katex-display")!, 1);
    expect(quotableText(quotableRange(root)!)).toBe("so $x^2$ it is$$y=1$$");
    select(root.querySelector("#sym")!.firstChild!, 0, root.querySelector("p")!.lastChild!, 3);
    expect(quotableText(quotableRange(root)!)).toBe("$x^2$ it");
    // Neither the conversation nor the page keeps anything of the detour.
    expect(root.querySelectorAll(".katex")).toHaveLength(2);
    expect(document.body.children).toHaveLength(3);
  });

  it("leaves out the language label of a code block", () => {
    root.innerHTML =
      '<p id="intro">see</p><div class="md-codeblock"><div class="md-codeblock-header"><span>TS</span></div><pre>let a;</pre></div>';
    select(text("intro"), 0, root.querySelector("pre")!.firstChild!, 6);
    expect(quotableText(quotableRange(root)!)).toBe("seelet a;");
  });
});

describe("formatQuote", () => {
  it("marks every line and keeps indentation", () => {
    expect(formatQuote("if (a) {\n  b();\n}")).toBe("> if (a) {\n>   b();\n> }");
  });

  it("drops blanks around the text and keeps one empty line between paragraphs", () => {
    expect(formatQuote("\r\n\n one \r\n\r\n\r\n\u00a0\ntwo\n\n")).toBe(">  one\n>\n> two");
  });

  it("is null when nothing is left", () => {
    expect(formatQuote(" \n\u00a0\n")).toBeNull();
  });
});

describe("buttonSpot", () => {
  const box = rect(100, 50, 900, 650);

  it("goes below the end of the selection", () => {
    const spot = buttonSpot([rect(120, 100, 600, 120), rect(120, 124, 400, 144)], box);
    expect(spot).toEqual({ left: 300, top: 100 });
  });

  it("goes above its start when there is no room below", () => {
    expect(buttonSpot([rect(120, 560, 600, 580), rect(120, 610, 400, 640)], box)?.top).toBe(560 - 38 - 50);
  });

  it("stays in sight for a selection taller than the view", () => {
    const rows = Array.from({ length: 100 }, (_, i) => rect(120, i * 20 - 400, 600, i * 20 - 384));
    expect(buttonSpot(rows, box)?.top).toBe(650 - 38 - 50);
  });

  it("keeps clear of both sides", () => {
    expect(buttonSpot([rect(110, 100, 112, 120)], box)?.left).toBe(96);
    expect(buttonSpot([rect(110, 100, 900, 120)], box)?.left).toBe(800 - 96);
    // Narrower than the button: centred.
    expect(buttonSpot([rect(110, 100, 220, 120)], rect(100, 50, 230, 650))?.left).toBe(65);
  });

  it("is null while the selection is scrolled away or has no size", () => {
    expect(buttonSpot([rect(120, 0, 600, 20)], box)).toBeNull();
    expect(buttonSpot([rect(120, 700, 600, 720)], box)).toBeNull();
    expect(buttonSpot([rect(120, 100, 120, 120)], box)).toBeNull();
  });
});
