// Page half of「标注页面」(src-tauri/src/browser_notes.js), evaluated exactly
// the way the Rust side does it (`call_script` in browser_agent/mod.rs).
// jsdom has no layout: element boxes and the lookup by position are stubbed.
// Geometry, scrolling, shadow DOM and frames were checked in a real browser.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const NOTES_JS = readFileSync(resolve(__dirname, "../../../src-tauri/src/browser_notes.js"), "utf8");

type Reply = {
  ok: boolean;
  error?: string;
  on: boolean;
  left: boolean;
  seq: number;
  picked: (Record<string, unknown> & { selector: string; tag: string }) | null;
};

function call(action: string, args: unknown = {}): Reply {
  const script =
    `(() => { try { return JSON.stringify((${NOTES_JS})(${JSON.stringify(action)}, ${JSON.stringify(args)})); } ` +
    `catch (e) { return JSON.stringify({ ok: false, error: String((e && e.message) || e) }); } })()`;
  return JSON.parse((0, eval)(script) as string) as Reply;
}

const layer = () => document.querySelector("[data-ccgui-notes]");

/** What lies under the pointer, whatever its position. */
let under: Element | null = null;

function pointer(type: string, x = 10, y = 10) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, button: 0 });
  Object.defineProperties(event, { pointerId: { value: 1 }, isPrimary: { value: true } });
  layer()!.dispatchEvent(event);
}

function click(target: Element): Reply {
  under = target;
  pointer("pointerdown");
  pointer("pointerup");
  return call("poll", { seen: 0 });
}

const boxes = new Map<Element, DOMRect>();
const originalRect = Element.prototype.getBoundingClientRect;

beforeEach(() => {
  document.body.innerHTML = "";
  delete (window as unknown as Record<string, unknown>).__ccguiNotes;
  under = null;
  boxes.clear();
  document.elementFromPoint = () => under;
  Element.prototype.getBoundingClientRect = function (this: Element) {
    return boxes.get(this) ?? new DOMRect(0, 0, 100, 24);
  };
});

afterEach(() => {
  call("stop");
  Element.prototype.getBoundingClientRect = originalRect;
  delete (document as Partial<Document>).elementFromPoint;
  vi.restoreAllMocks();
});

describe("page notes script", () => {
  it("puts one layer up on start and takes it away on stop", () => {
    expect(call("poll", { seen: 0 })).toMatchObject({ ok: true, on: false, left: false, seq: 0, picked: null });
    expect(layer()).toBeNull();
    expect(call("start", { marks: [] })).toMatchObject({ ok: true, on: true });
    call("start", { marks: [] });
    expect(document.querySelectorAll("[data-ccgui-notes]")).toHaveLength(1);
    expect(call("stop")).toMatchObject({ ok: true, on: false });
    expect(layer()).toBeNull();
  });

  it("reports the clicked element once, and the page hears nothing", () => {
    document.body.innerHTML = `<form><button id="save" class="btn"><span class="text">保存</span></button></form>`;
    const heard = vi.fn();
    for (const type of ["pointerdown", "pointerup", "mousedown", "click"]) document.addEventListener(type, heard, true);
    call("start", { marks: [] });
    const reply = click(document.querySelector(".text")!);
    expect(reply.picked).toMatchObject({
      kind: "element",
      role: "span",
      label: "保存",
      within: { role: "button", label: "保存" },
      tag: `<span class="text">`,
      url: location.href,
    });
    expect(document.querySelector(reply.picked!.selector)).toBe(document.querySelector(".text"));
    pointer("click");
    expect(heard).not.toHaveBeenCalled();
    expect(call("poll", { seen: reply.seq }).picked).toBeNull();
  });

  it("never returns what is typed into a field, and cuts the query off links", () => {
    document.body.innerHTML =
      `<label for="n">姓名</label><input id="n" value="typed-name">` +
      `<input type="password" placeholder="密码" value="hunter2">` +
      `<textarea title="备注">typed-note</textarea>` +
      `<a href="/pay?token=secret-token#top">付款</a><img alt="图" src="data:image/png;base64,AAAA">`;
    call("start", { marks: [] });
    const seen = [...document.body.querySelectorAll("input, textarea, a, img")].map((el) => click(el).picked!);
    expect(seen.map((pick) => pick.label)).toEqual(["姓名", "密码", "备注", "付款", "图"]);
    const all = JSON.stringify(seen);
    for (const secret of ["typed-name", "hunter2", "typed-note", "secret-token", "base64"]) expect(all).not.toContain(secret);
    expect(seen[3].tag).toBe(`<a href="/pay?…">`);
  });

  it("names an element so that it can be found again", () => {
    document.body.innerHTML =
      `<ul class="list"><li><b>一</b></li><li><b>二</b></li></ul>` +
      `<div id="radix-12345" class="flex card">x</div><div class="flex">y</div>` +
      `<i data-testid='say "hi"'>z</i>`;
    call("start", { marks: [] });
    for (const el of document.body.querySelectorAll("b, div, i")) {
      const { selector } = click(el).picked!;
      expect(document.querySelector(selector), selector).toBe(el);
      expect(selector).not.toContain("12345");
    }
    expect(click(document.querySelector(".card")!).picked!.selector).toBe("div.card.flex");
  });

  it("goes into open shadow roots", () => {
    document.body.innerHTML = `<div id="host"></div>`;
    const root = document.getElementById("host")!.attachShadow({ mode: "open" });
    root.innerHTML = `<p>外</p><button class="go">里面</button>`;
    const button = root.querySelector("button")!;
    (root as unknown as DocumentOrShadowRoot).elementFromPoint = () => button;
    call("start", { marks: [] });
    expect(click(root.host).picked).toMatchObject({ role: "button", label: "里面", selector: "#host >>> button.go" });
  });

  it("reads visible text only, and keeps words of one paragraph together", () => {
    document.body.innerHTML =
      `<div id="box">一段<em style="display:inline">说明</em>文字<p>下一段</p>第一行<br>第二行` +
      `<span style="display:none">藏起来的</span><script>var a = 1</script></div>`;
    call("start", { marks: [] });
    expect(click(document.getElementById("box")!).picked!.text).toBe("一段说明文字 下一段 第一行 第二行");
  });

  it("takes a dragged box with what lies in it", () => {
    document.body.innerHTML = `<main><button>红</button><button>黄</button><button>远</button></main>`;
    const main = document.querySelector("main")!;
    const [red, yellow, far] = document.querySelectorAll("button");
    boxes.set(document.documentElement, new DOMRect(0, 0, 1000, 700));
    boxes.set(document.body, new DOMRect(0, 0, 1000, 700));
    boxes.set(main, new DOMRect(20, 10, 600, 400));
    boxes.set(red, new DOMRect(30, 30, 50, 20));
    boxes.set(yellow, new DOMRect(90, 30, 50, 20));
    boxes.set(far, new DOMRect(400, 300, 50, 20));
    call("start", { marks: [] });
    under = red;
    pointer("pointerdown", 25, 20);
    pointer("pointermove", 150, 60);
    pointer("pointerup", 150, 60);
    expect(call("poll", { seen: 0 }).picked).toMatchObject({
      kind: "region",
      rect: { x: 25, y: 20, width: 125, height: 40 },
      offset: { x: 5, y: 10, width: 125, height: 40 },
      tag: "<main>",
      elements: [
        { role: "button", label: "红" },
        { role: "button", label: "黄" },
      ],
      more: 0,
    });
  });

  it("Escape ends picking, or first the box being dragged; the page does not get the key", () => {
    document.body.innerHTML = `<button>x</button>`;
    const heard = vi.fn();
    document.addEventListener("keydown", heard, true);
    const escape = () =>
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    call("start", { marks: [] });
    under = document.querySelector("button");
    pointer("pointerdown", 0, 0);
    pointer("pointermove", 90, 90);
    escape();
    pointer("pointerup", 90, 90);
    expect(call("poll", { seen: 0 })).toMatchObject({ on: true, left: false, picked: null });
    escape();
    expect(call("poll", { seen: 0 })).toMatchObject({ on: false, left: true });
    expect(heard).not.toHaveBeenCalled();
    escape();
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it("tells a layer the page threw away from one the user left", () => {
    call("start", { marks: [] });
    layer()!.remove();
    expect(call("poll", { seen: 0 })).toMatchObject({ ok: true, on: false, left: false });
  });

  it("draws the numbers of this page's notes only", () => {
    document.body.innerHTML = `<button class="a">A</button>`;
    const state = () =>
      (window as unknown as { __ccguiNotes: { layer: { drawn: { mark: { number: number | null } }[] } } }).__ccguiNotes;
    const mark = (number: number | null, url: string) => ({ number, url, selector: "button.a", offset: null });
    call("start", { marks: [mark(1, location.href), mark(2, "https://other.test/"), mark(null, location.href)] });
    expect(state().layer.drawn.map((drawn) => drawn.mark.number)).toEqual([1, null]);
    call("poll", { seen: 0, marks: null });
    expect(state().layer.drawn).toHaveLength(2);
    call("poll", { seen: 0, marks: [] });
    expect(state().layer.drawn).toHaveLength(0);
  });

  it("says which source file an element comes from in development builds", () => {
    document.body.innerHTML = `<button>a</button><button>b</button><button>c</button><button data-astro-source-file="/app/x.astro" data-astro-source-loc="12:3">d</button><button>e</button>`;
    const [react18, react19, vue, , svelte] = [...document.querySelectorAll("button")] as unknown as Record<string, unknown>[];
    function Save() {}
    react18.__reactFiber$x1 = {
      type: "button",
      _debugSource: { fileName: "D:\\app\\src\\Save.tsx", lineNumber: 42, columnNumber: 7 },
      return: { type: { render: Save }, return: null },
    };
    react19.__reactFiber$x2 = {
      type: "button",
      _debugStack: {
        stack:
          "Error: react-stack-top-frame\n    at exports.jsxDEV (http://localhost:5173/node_modules/.vite/deps/react.js?v=1:3:4)\n" +
          "    at Save (http://localhost:5173/src/Save.tsx?t=17:25:26)",
      },
      return: null,
    };
    vue.__vueParentComponent = { type: { __file: "/app/src/Save.vue", __name: "Save" }, parent: { type: { __file: "/app/src/App.vue" } } };
    svelte.__svelte_meta = { loc: { file: "src/Save.svelte", line: 4, column: 2, char: 60 } };
    call("start", { marks: [] });
    const found = [...document.querySelectorAll("button")].map((el) => click(el).picked!);
    expect(found.map((pick) => pick.source)).toEqual([
      { file: "D:\\app\\src\\Save.tsx", line: 42, column: 7 },
      { file: "src/Save.tsx", line: null, column: null },
      { file: "/app/src/Save.vue", line: null, column: null },
      { file: "/app/x.astro", line: 12, column: 3 },
      { file: "src/Save.svelte", line: 5, column: 3 },
    ]);
    expect(found.map((pick) => pick.components)).toEqual([["Save"], [], ["Save", "App"], [], []]);
  });

  it("answers an unknown action with an error", () => {
    expect(call("eval")).toMatchObject({ ok: false });
  });
});
