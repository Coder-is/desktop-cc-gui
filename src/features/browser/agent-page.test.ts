// Page half of the agent browser (src-tauri/src/browser_agent/agent.js),
// evaluated exactly the way the Rust side does it (`page_script` in
// browser_agent/mod.rs): the function expression applied to (action, args),
// result JSON-stringified inside a try/catch. jsdom has no layout, so element
// boxes are stubbed the way a browser reports them: zero for anything inside
// a display:none subtree or explicitly marked zero-size.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const AGENT_JS = readFileSync(
  resolve(__dirname, "../../../src-tauri/src/browser_agent/agent.js"),
  "utf8",
);

type Reply = Record<string, unknown> & { ok: boolean; error?: string };

function call(action: string, args: unknown = {}): Reply {
  const script =
    `(() => { try { return JSON.stringify((${AGENT_JS})(${JSON.stringify(action)}, ${JSON.stringify(args)})); } ` +
    `catch (e) { return JSON.stringify({ ok: false, error: String((e && e.message) || e) }); } })()`;
  // Indirect eval: global scope, like a page-level evaluateJavaScript.
  const raw = (0, eval)(script) as string;
  return JSON.parse(raw) as Reply;
}

function snapshot(): Reply & { snapshot: number; elements: string; text: string } {
  const reply = call("snapshot");
  expect(reply.ok, reply.error).toBe(true);
  return reply as Reply & { snapshot: number; elements: string; text: string };
}

function refOf(elements: string, needle: string): number {
  const line = elements.split("\n").find((l) => l.includes(needle));
  if (!line) throw new Error(`no element matching ${needle} in:\n${elements}`);
  return Number(/^\[(\d+)\]/.exec(line)![1]);
}

const originalRect = Element.prototype.getBoundingClientRect;

beforeEach(() => {
  document.body.innerHTML = "";
  delete (window as unknown as Record<string, unknown>).__ccguiAgentState;
  Element.prototype.getBoundingClientRect = function (this: Element) {
    let node: Element | null = this;
    while (node) {
      if (node.hasAttribute("data-zero-size")) return new DOMRect(0, 0, 0, 0);
      if (window.getComputedStyle(node).display === "none") return new DOMRect(0, 0, 0, 0);
      node = node.parentElement;
    }
    return new DOMRect(10, 20, 100, 24);
  };
});

afterEach(() => {
  Element.prototype.getBoundingClientRect = originalRect;
  vi.restoreAllMocks();
});

describe("agent browser page script", () => {
  it("lists visible interactive elements with refs and skips hidden ones", () => {
    document.body.innerHTML = `
      <h1>网址检查</h1>
      <a href="/zh/api-access/">中文 API 接入</a>
      <button aria-label="请求编入索引">REQUEST</button>
      <div style="display:none"><button>Hidden in subtree</button></div>
      <button data-zero-size>Zero size</button>
      <button style="visibility:hidden">Invisible</button>
      <input type="hidden" name="csrf" value="secret-token">
      <label for="q">Search</label><input id="q" value="token4ai">
      <div role="button" tabindex="0">Custom</div>`;
    const reply = snapshot();
    expect(reply.snapshot).toBe(1);
    expect(reply.elements).toContain('link "中文 API 接入" -> /zh/api-access/');
    expect(reply.elements).toContain('button "请求编入索引"');
    expect(reply.elements).toContain('input:text "Search" value="token4ai"');
    expect(reply.elements).toContain('button "Custom"');
    for (const hidden of ["Hidden in subtree", "Zero size", "Invisible", "secret-token"]) {
      expect(reply.elements).not.toContain(hidden);
    }
    expect(reply.text).toContain("网址检查");
    // Refs are 1..n in order.
    expect(reply.elements.split("\n")[0]).toMatch(/^\[1\] /);
  });

  it("never echoes a password value", () => {
    document.body.innerHTML = `<input type="password" aria-label="Password" value="hunter2">`;
    const reply = snapshot();
    expect(reply.elements).toContain("(password, filled)");
    expect(JSON.stringify(reply)).not.toContain("hunter2");
  });

  it("hides the value of one-time-code and card fields too", () => {
    document.body.innerHTML = `
      <input autocomplete="one-time-code" aria-label="Code" value="483920">
      <input name="cardNumber" placeholder="卡号" value="4111111111111111">
      <input aria-label="City" value="Paris">`;
    const reply = snapshot();
    expect(reply.elements).toContain("(code, filled)");
    expect(reply.elements).toContain("(card, filled)");
    expect(reply.elements).toContain('value="Paris"');
    expect(JSON.stringify(reply)).not.toContain("483920");
    expect(JSON.stringify(reply)).not.toContain("4111111111111111");
  });

  it("classifies fields and clicks for the gates the app enforces", () => {
    document.body.innerHTML = `
      <form method="post" action="/login">
        <input aria-label="Email">
        <input type="password" aria-label="Password">
        <input placeholder="短信验证码">
        <button>登录</button>
      </form>
      <form action="/search"><input aria-label="Search"><button>Search</button></form>
      <button>立即支付</button>
      <button>Delete project</button>
      <button>发送邮件</button>
      <button>Remove filter tag</button>
      <button>Save</button>`;
    const { elements, snapshot: n } = snapshot();
    const inspect = (intent: string, needle: string, extra: Record<string, unknown> = {}) =>
      call("inspect", { intent, ref: refOf(elements, needle), snapshot: n, ...extra });

    expect(inspect("type", '"Email"').sensitive).toBeNull();
    expect(inspect("type", '"Password"').sensitive).toBe("password");
    expect(inspect("type", "短信验证码").sensitive).toBe("code");
    // jsdom's location is localhost: a POST submit here is not remote.
    const login = inspect("click", '"登录"');
    expect(login.submits).toBe(true);
    expect(login.remote).toBe(false);
    // A GET search form changes nothing on the site.
    expect(inspect("click", '"Search"').submits).toBe(false);
    expect(inspect("type", '"Email"', { submit: true }).submits).toBe(true);

    expect(inspect("click", "立即支付").risk).toBe("payment");
    expect(inspect("click", "Delete project").risk).toBe("destructive");
    expect(inspect("click", "发送邮件").risk).toBe("send");
    expect(inspect("click", '"Save"').risk).toBeNull();
    // Keyword matching errs on the side of asking (documented best effort).
    expect(inspect("click", "Remove filter tag").risk).toBe("destructive");
  });

  it("inspects Enter against the focused field", () => {
    document.body.innerHTML = `<form method="post"><input aria-label="Name"></form><input aria-label="Loose">`;
    (document.querySelector('[aria-label="Name"]') as HTMLInputElement).focus();
    expect(call("inspect", { intent: "press", key: "enter" }).submits).toBe(true);
    expect(call("inspect", { intent: "press", key: "tab" }).submits).toBe(false);
    (document.querySelector('[aria-label="Loose"]') as HTMLInputElement).focus();
    expect(call("inspect", { intent: "press", key: "enter" }).submits).toBe(false);
  });

  it("reaches controls inside open shadow roots", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = host.attachShadow({ mode: "open" });
    root.innerHTML = `<button>Inside shadow</button>`;
    expect(snapshot().elements).toContain('button "Inside shadow"');
  });

  it("clicks by ref and refuses stale or unknown refs", () => {
    const onClick = vi.fn();
    document.body.innerHTML = `<button id="go">Go</button><button>Other</button>`;
    document.getElementById("go")!.addEventListener("click", onClick);
    const first = snapshot();
    const ref = refOf(first.elements, '"Go"');

    const ok = call("click", { ref, snapshot: first.snapshot });
    expect(ok.ok, ok.error).toBe(true);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(ok.url).toBe(location.href);

    const second = snapshot();
    const stale = call("click", { ref, snapshot: first.snapshot });
    expect(stale.ok).toBe(false);
    expect(stale.error).toMatch(/stale/);
    expect(onClick).toHaveBeenCalledTimes(1);

    expect(call("click", { ref: 99, snapshot: second.snapshot }).error).toMatch(/No element \[99\]/);

    document.getElementById("go")!.remove();
    expect(call("click", { ref, snapshot: second.snapshot }).error).toMatch(/gone from the page/);
  });

  it("types through the prototype setter so framework-controlled inputs see it", () => {
    document.body.innerHTML = `<input id="f" value="old"><textarea id="t"></textarea>`;
    const input = document.getElementById("f") as HTMLInputElement;
    const events: string[] = [];
    input.addEventListener("input", (e) => events.push(`input:${(e as InputEvent).data}`));
    input.addEventListener("change", () => events.push("change"));
    // A framework-style instance override: assignments through the instance
    // are swallowed, only the prototype setter reaches the DOM value.
    Object.defineProperty(input, "value", {
      configurable: true,
      get() {
        return Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.get!.call(this);
      },
      set() {
        /* swallowed, like React's tracker would make it look */
      },
    });
    const snap = snapshot();
    const ref = refOf(snap.elements, 'value="old"');
    expect(call("type", { ref, snapshot: snap.snapshot, text: "新值" }).ok).toBe(true);
    expect(input.value).toBe("新值");
    expect(events).toEqual(["input:新值", "change"]);

    const t = refOf(snap.elements, "textbox");
    call("type", { ref: t, snapshot: snap.snapshot, text: "a" });
    call("type", { ref: t, snapshot: snap.snapshot, text: "b", clear: false });
    expect((document.getElementById("t") as HTMLTextAreaElement).value).toBe("ab");
  });

  it("submits the form when typing with submit=true unless the page handled Enter", () => {
    document.body.innerHTML = `<form id="form"><input name="q" aria-label="Query"></form>`;
    const form = document.getElementById("form") as HTMLFormElement;
    const submitted = vi.fn((e: Event) => e.preventDefault());
    form.addEventListener("submit", submitted);
    const snap = snapshot();
    const ref = refOf(snap.elements, '"Query"');
    const reply = call("type", { ref, snapshot: snap.snapshot, text: "hello", submit: true });
    expect(reply.ok, reply.error).toBe(true);
    expect(reply.message).toMatch(/pressed Enter/);
    expect(submitted).toHaveBeenCalledTimes(1);

    // A page that handles Enter itself (preventDefault) is not double-submitted.
    form.querySelector("input")!.addEventListener("keydown", (e) => e.preventDefault());
    call("type", { ref, snapshot: snap.snapshot, text: "again", submit: true });
    expect(submitted).toHaveBeenCalledTimes(1);
  });

  it("refuses to type into something that is not a text field", () => {
    document.body.innerHTML = `<button>Not a field</button>`;
    const snap = snapshot();
    const reply = call("type", { ref: 1, snapshot: snap.snapshot, text: "x" });
    expect(reply.ok).toBe(false);
    expect(reply.error).toMatch(/not a text field/);
  });

  it("selects an option by visible text or value", () => {
    document.body.innerHTML = `<select aria-label="Lang"><option value="en">English</option><option value="zh">中文</option></select>`;
    const select = document.querySelector("select")!;
    const changed = vi.fn();
    select.addEventListener("change", changed);
    const snap = snapshot();
    expect(call("select", { ref: 1, snapshot: snap.snapshot, value: "中文" }).ok).toBe(true);
    expect(select.value).toBe("zh");
    expect(call("select", { ref: 1, snapshot: snap.snapshot, value: "en" }).ok).toBe(true);
    expect(select.value).toBe("en");
    expect(changed).toHaveBeenCalledTimes(2);
    expect(call("select", { ref: 1, snapshot: snap.snapshot, value: "fr" }).error).toMatch(/No option/);
  });

  it("probes for text and reports unknown actions and keys as errors", () => {
    document.body.innerHTML = `<p>已请求编入索引</p>`;
    expect(call("probe", { text: "已请求编入索引" }).found).toBe(true);
    expect(call("probe", { text: "nope" }).found).toBe(false);
    expect(call("eval", { js: "1" })).toEqual({ ok: false, error: 'Unknown action "eval"' });
    expect(call("press", { key: "f12" }).error).toMatch(/Unsupported key/);
    expect(call("press", { key: "escape" }).ok).toBe(true);
  });

  it("does not use functions a page planted on window, and survives a bogus state object", () => {
    document.body.innerHTML = `<button>Real</button>`;
    const w = window as unknown as Record<string, unknown>;
    w.__ccguiAgentState = "hijacked";
    w.collect = () => [];
    w.snapshot = () => ({ ok: true, elements: "[1] button \"Fake\"" });
    const reply = snapshot();
    expect(reply.elements).toContain('button "Real"');
    expect(reply.elements).not.toContain("Fake");
    delete w.collect;
    delete w.snapshot;
  });

  it("highlights the element it acts on and removes the overlay afterwards", () => {
    vi.useFakeTimers();
    try {
      document.body.innerHTML = `<button>Go</button>`;
      const snap = snapshot();
      call("click", { ref: 1, snapshot: snap.snapshot });
      expect(document.querySelectorAll("[data-ccgui-agent-highlight]")).toHaveLength(1);
      // The highlight is never itself listed as an interactive element.
      expect(snapshot().elements).not.toContain("highlight");
      vi.advanceTimersByTime(1200);
      expect(document.querySelectorAll("[data-ccgui-agent-highlight]")).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
