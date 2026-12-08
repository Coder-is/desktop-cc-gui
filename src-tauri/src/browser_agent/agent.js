// Page-side half of the agent browser (browser_agent/mod.rs). The main app
// evaluates this function expression inside an agent-driven browser tab via
// `Webview::eval_with_callback` and calls it with one action:
//
//   (<this file>)(action, args)  ->  plain JSON-serializable object
//
// Rules this file must keep:
// - It is re-evaluated on every call. Functions are never cached on `window`,
//   so a page cannot pre-define them to hijack what the agent reads; only the
//   ref table (data) persists between calls, under STATE_KEY.
// - Everything it returns is page content and therefore untrusted. The Rust
//   side labels it as such before the model sees it.
// - It never reads cookies, storage or credentials, and never echoes the
//   value of a password field.
// - No async work: eval_with_callback does not await promises. Waiting is
//   done by the Rust side polling `probe`.
(function ccguiAgentAction(action, args) {
  "use strict";
  var STATE_KEY = "__ccguiAgentState";
  var MAX_ELEMENTS = 400;
  var MAX_LABEL = 80;
  var INTERACTIVE = [
    "a[href]",
    "button",
    "input:not([type=hidden])",
    "select",
    "textarea",
    "summary",
    "[role=button]",
    "[role=link]",
    "[role=checkbox]",
    "[role=radio]",
    "[role=tab]",
    "[role=menuitem]",
    "[role=menuitemcheckbox]",
    "[role=menuitemradio]",
    "[role=option]",
    "[role=switch]",
    "[role=combobox]",
    "[role=textbox]",
    "[role=searchbox]",
    "[role=treeitem]",
    "[contenteditable='']",
    "[contenteditable=true]",
    "[onclick]",
    "[tabindex]:not([tabindex='-1'])",
  ].join(",");

  var state = window[STATE_KEY];
  if (!state || typeof state !== "object" || !(state.refs instanceof Map)) {
    state = { snapshot: 0, refs: new Map() };
    try {
      Object.defineProperty(window, STATE_KEY, {
        value: state,
        configurable: true,
        enumerable: false,
        writable: true,
      });
    } catch (_) {
      window[STATE_KEY] = state;
    }
  }

  function collapse(text) {
    return String(text == null ? "" : text)
      .replace(/\s+/g, " ")
      .trim();
  }

  function clip(text, max) {
    var value = collapse(text);
    return value.length > max ? value.slice(0, max - 1) + "…" : value;
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    var rect = el.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return false;
    var style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return false;
    if (style.opacity !== "" && Number(style.opacity) === 0) return false;
    return true;
  }

  // Every element matching INTERACTIVE, including inside open shadow roots
  // (Material / Lit based apps put most controls there).
  function collect(root, out) {
    var matches = root.querySelectorAll(INTERACTIVE);
    for (var i = 0; i < matches.length; i++) out.push(matches[i]);
    var all = root.querySelectorAll("*");
    for (var j = 0; j < all.length; j++) {
      if (all[j].shadowRoot) collect(all[j].shadowRoot, out);
    }
    return out;
  }

  function textOf(id) {
    var node = document.getElementById(id);
    return node ? node.textContent : "";
  }

  function labelOf(el) {
    var aria = el.getAttribute("aria-label");
    if (aria) return clip(aria, MAX_LABEL);
    var labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      var joined = labelledBy.split(/\s+/).map(textOf).join(" ");
      if (collapse(joined)) return clip(joined, MAX_LABEL);
    }
    if (el.labels && el.labels.length) {
      var fromLabel = Array.prototype.map
        .call(el.labels, function (label) {
          return label.textContent;
        })
        .join(" ");
      if (collapse(fromLabel)) return clip(fromLabel, MAX_LABEL);
    }
    var tag = el.tagName.toLowerCase();
    if (tag === "input" || tag === "textarea") {
      var hint = el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("name");
      if (hint) return clip(hint, MAX_LABEL);
      if (el.type === "submit" || el.type === "button") return clip(el.value, MAX_LABEL);
      return "";
    }
    var text = el.innerText || el.textContent || "";
    if (collapse(text)) return clip(text, MAX_LABEL);
    var alt = el.getAttribute("alt") || el.getAttribute("title");
    if (alt) return clip(alt, MAX_LABEL);
    var img = el.querySelector && el.querySelector("img[alt]");
    if (img) return clip(img.getAttribute("alt"), MAX_LABEL);
    return "";
  }

  function roleOf(el) {
    var role = el.getAttribute("role");
    if (role) return role;
    var tag = el.tagName.toLowerCase();
    if (tag === "a") return "link";
    if (tag === "button" || tag === "summary") return "button";
    if (tag === "select") return "select";
    if (tag === "textarea") return "textbox";
    if (tag === "input") {
      var type = (el.getAttribute("type") || "text").toLowerCase();
      if (type === "checkbox" || type === "radio") return type;
      if (type === "submit" || type === "button" || type === "reset") return "button";
      return "input:" + type;
    }
    if (isEditable(el)) return "textbox";
    return tag;
  }

  function isPassword(el) {
    return el.tagName.toLowerCase() === "input" && (el.getAttribute("type") || "").toLowerCase() === "password";
  }

  // Fields whose value must never reach the model: the Rust side refuses to
  // type into them and asks the user to fill them in the panel instead, and
  // the snapshot hides their value. type=password / autocomplete are firm
  // signals; the name/label hint is best effort (page content).
  var SENSITIVE_HINT =
    /(password|passwd|passcode|\bpin\b|\botp\b|one[- ]?time|verification code|verify code|security code|captcha|\bcvv\b|\bcvc\b|card ?number|credit ?card|密码|口令|验证码|校验码|动态码|安全码|卡号|信用卡)/i;
  var CODE_HINT = /(\botp\b|one[- ]?time|verification|verify code|captcha|验证码|校验码|动态码)/i;
  var CARD_HINT = /(\bcvv\b|\bcvc\b|card ?number|credit ?card|security code|安全码|卡号|信用卡)/i;
  var NON_TEXT_INPUTS = /^(checkbox|radio|submit|button|reset|image|file|hidden|range|color)$/;

  function sensitiveKind(el) {
    if (!el || !el.tagName) return null;
    var tag = el.tagName.toLowerCase();
    if (tag === "input") {
      if (isPassword(el)) return "password";
      if (NON_TEXT_INPUTS.test((el.getAttribute("type") || "").toLowerCase())) return null;
    } else if (tag !== "textarea" && !isEditable(el)) {
      return null;
    }
    var auto = (el.getAttribute("autocomplete") || "").toLowerCase();
    if (/\bone-time-code\b/.test(auto)) return "code";
    if (/\bcc-(number|csc|exp)/.test(auto)) return "card";
    if (/password/.test(auto)) return "password";
    var hint = [
      el.getAttribute("name"),
      el.getAttribute("id"),
      el.getAttribute("placeholder"),
      el.getAttribute("aria-label"),
      labelOf(el),
    ].join(" ");
    if (!SENSITIVE_HINT.test(hint)) return null;
    if (CODE_HINT.test(hint)) return "code";
    if (CARD_HINT.test(hint)) return "card";
    return "password";
  }

  // What a click would do that the user asked to confirm first. Best effort
  // on the element's own label: a page can always name a button innocently.
  var RISK_PAYMENT =
    /(\bpay\b|payment|checkout|check out|place order|purchase|\bbuy\b|top[- ]?up|recharge|subscribe|支付|付款|下单|购买|结算|充值|提交订单|订阅|开通会员)/i;
  var RISK_DESTRUCTIVE =
    /(delete|remove|destroy|deactivate|close account|terminate|\bwipe\b|erase|删除|移除|注销|销毁|清空|重置|解绑|永久)/i;
  var RISK_SEND = /(\bsend\b|publish|\bpost\b|\breply\b|e-?mail|broadcast|发送|发布|回复|群发|发邮件|发短信|推送)/i;

  function riskOf(el) {
    var text = [labelOf(el), el.getAttribute("title"), el.getAttribute("value")].join(" ");
    if (RISK_PAYMENT.test(text)) return "payment";
    if (RISK_DESTRUCTIVE.test(text)) return "destructive";
    if (RISK_SEND.test(text)) return "send";
    return null;
  }

  // GET forms (search boxes) have no side effects by HTTP semantics; only
  // other methods count as submitting something to the site.
  function changesSite(form, submitter) {
    if (!form) return false;
    var method = (submitter && submitter.getAttribute && submitter.getAttribute("formmethod")) || form.getAttribute("method") || "get";
    return method.toLowerCase() !== "get";
  }

  function clickSubmits(el) {
    var tag = el.tagName.toLowerCase();
    var type = (el.getAttribute("type") || "").toLowerCase();
    var submitter = (tag === "button" && (type === "" || type === "submit")) || (tag === "input" && (type === "submit" || type === "image"));
    return submitter && changesSite(el.form, el);
  }

  function isLocalHost(host) {
    host = String(host || "").toLowerCase();
    return host === "localhost" || host === "[::1]" || host === "::1" || /^127\./.test(host) || /\.localhost$/.test(host);
  }

  // Classify an action before the Rust side runs it (see browser_agent gates).
  function inspect(input) {
    var intent = String(input.intent || "");
    var el = intent === "press" ? document.activeElement || document.body : resolve(input);
    var result = {
      ok: true,
      label: clip(labelOf(el) || roleOf(el), MAX_LABEL),
      sensitive: null,
      risk: null,
      submits: false,
      remote: !isLocalHost(location.hostname),
      url: location.href,
    };
    if (intent === "type") {
      result.sensitive = sensitiveKind(el);
      result.submits = !!input.submit && changesSite(el.form, null);
    } else if (intent === "press") {
      var enter = String(input.key || "").toLowerCase() === "enter";
      result.submits = enter && el && el.tagName && el.tagName.toLowerCase() === "input" && changesSite(el.form, null);
    } else if (intent === "click") {
      result.risk = riskOf(el);
      result.submits = clickSubmits(el);
    }
    return result;
  }

  function describe(ref, el) {
    var parts = ["[" + ref + "]", roleOf(el)];
    var label = labelOf(el);
    if (label) parts.push(JSON.stringify(label));
    var tag = el.tagName.toLowerCase();
    if (tag === "input" || tag === "textarea") {
      var type = (el.getAttribute("type") || "").toLowerCase();
      if (type === "checkbox" || type === "radio") {
        parts.push(el.checked ? "(checked)" : "(unchecked)");
      } else if (sensitiveKind(el)) {
        // Never echo the value: the user fills these in themselves.
        parts.push("(" + sensitiveKind(el) + ", " + (el.value ? "filled" : "empty") + ")");
      } else if (el.value) {
        parts.push("value=" + JSON.stringify(clip(el.value, MAX_LABEL)));
      }
    } else if (tag === "select") {
      var selected = el.options && el.selectedIndex >= 0 ? el.options[el.selectedIndex] : null;
      if (selected) parts.push("selected=" + JSON.stringify(clip(selected.text, MAX_LABEL)));
    } else if (el.getAttribute("aria-checked")) {
      parts.push("(aria-checked=" + el.getAttribute("aria-checked") + ")");
    }
    if (el.getAttribute("aria-expanded")) parts.push("(expanded=" + el.getAttribute("aria-expanded") + ")");
    if (el.disabled || el.getAttribute("aria-disabled") === "true") parts.push("(disabled)");
    if (tag === "a") {
      var href = el.getAttribute("href") || "";
      if (href && href.indexOf("javascript:") !== 0) parts.push("-> " + clip(href, 120));
    }
    return parts.join(" ");
  }

  function snapshot(maxText) {
    var found = collect(document, []);
    var seen = new Set();
    var lines = [];
    var refs = new Map();
    var truncated = false;
    for (var i = 0; i < found.length; i++) {
      var el = found[i];
      if (seen.has(el)) continue;
      seen.add(el);
      if (!isVisible(el)) continue;
      if (lines.length >= MAX_ELEMENTS) {
        truncated = true;
        break;
      }
      var ref = lines.length + 1;
      refs.set(ref, el);
      lines.push(describe(ref, el));
    }
    state.snapshot += 1;
    state.refs = refs;
    var text = document.body ? document.body.innerText || document.body.textContent || "" : "";
    text = String(text)
      .replace(/[ \t\f\v]+/g, " ")
      .replace(/\n\s*\n+/g, "\n")
      .trim();
    var limit = Math.max(500, Math.min(Number(maxText) || 8000, 40000));
    var textTruncated = text.length > limit;
    return {
      ok: true,
      snapshot: state.snapshot,
      url: location.href,
      title: document.title,
      elements: lines.join("\n"),
      elementsTruncated: truncated,
      text: textTruncated ? text.slice(0, limit) : text,
      textTruncated: textTruncated,
    };
  }

  function resolve(input) {
    if (input.snapshot != null && Number(input.snapshot) !== state.snapshot) {
      throw new Error(
        "Snapshot " + input.snapshot + " is stale (latest is " + state.snapshot + "). Call browser_snapshot again.",
      );
    }
    var el = state.refs.get(Number(input.ref));
    if (!el) throw new Error("No element [" + input.ref + "] in the latest snapshot. Call browser_snapshot again.");
    if (!el.isConnected) throw new Error("Element [" + input.ref + "] is gone from the page. Call browser_snapshot again.");
    return el;
  }

  // Short-lived outline around the element the agent acts on, so the user
  // watching the panel sees where the agent is working. Never interactive.
  function highlight(el) {
    try {
      var rect = el.getBoundingClientRect();
      var box = document.createElement("div");
      box.setAttribute("data-ccgui-agent-highlight", "");
      box.setAttribute("aria-hidden", "true");
      box.style.cssText =
        "position:fixed;pointer-events:none;z-index:2147483647;box-sizing:border-box;" +
        "border:2px solid #3b82f6;border-radius:4px;background:rgba(59,130,246,0.12);" +
        "transition:opacity 300ms;left:" +
        (rect.left - 3) +
        "px;top:" +
        (rect.top - 3) +
        "px;width:" +
        (rect.width + 6) +
        "px;height:" +
        (rect.height + 6) +
        "px;";
      (document.body || document.documentElement).appendChild(box);
      setTimeout(function () {
        box.style.opacity = "0";
      }, 700);
      setTimeout(function () {
        if (box.parentNode) box.parentNode.removeChild(box);
      }, 1100);
    } catch (_) {
      /* cosmetic only */
    }
  }

  function bring(el) {
    if (typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "center", inline: "center" });
    }
    highlight(el);
  }

  function mouse(el, type) {
    var rect = el.getBoundingClientRect();
    var init = {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
      button: 0,
    };
    var Ctor = type.indexOf("pointer") === 0 && typeof PointerEvent === "function" ? PointerEvent : MouseEvent;
    el.dispatchEvent(new Ctor(type, init));
  }

  function click(input) {
    var el = resolve(input);
    if (el.disabled) throw new Error("Element [" + input.ref + "] is disabled.");
    bring(el);
    mouse(el, "pointerover");
    mouse(el, "pointerdown");
    mouse(el, "mousedown");
    if (typeof el.focus === "function") el.focus();
    mouse(el, "pointerup");
    mouse(el, "mouseup");
    el.click();
    return { ok: true, message: "Clicked [" + input.ref + "] " + roleOf(el) + " " + JSON.stringify(labelOf(el)) };
  }

  var KEYS = {
    enter: ["Enter", 13],
    tab: ["Tab", 9],
    escape: ["Escape", 27],
    esc: ["Escape", 27],
    backspace: ["Backspace", 8],
    delete: ["Delete", 46],
    space: [" ", 32],
    arrowup: ["ArrowUp", 38],
    arrowdown: ["ArrowDown", 40],
    arrowleft: ["ArrowLeft", 37],
    arrowright: ["ArrowRight", 39],
    up: ["ArrowUp", 38],
    down: ["ArrowDown", 40],
    left: ["ArrowLeft", 37],
    right: ["ArrowRight", 39],
    pageup: ["PageUp", 33],
    pagedown: ["PageDown", 34],
    home: ["Home", 36],
    end: ["End", 35],
  };

  function keyEvent(el, type, key) {
    var event = new KeyboardEvent(type, {
      key: key[0],
      code: key[0] === " " ? "Space" : key[0],
      keyCode: key[1],
      which: key[1],
      bubbles: true,
      cancelable: true,
      composed: true,
    });
    return el.dispatchEvent(event);
  }

  function press(input) {
    var name = String(input.key || "").toLowerCase();
    var key = KEYS[name];
    if (!key) throw new Error("Unsupported key " + JSON.stringify(input.key) + ". Supported: " + Object.keys(KEYS).join(", "));
    var target = document.activeElement || document.body;
    var notCancelled = keyEvent(target, "keydown", key);
    if (key[0] === "Enter") keyEvent(target, "keypress", key);
    keyEvent(target, "keyup", key);
    // Synthetic key events carry no default action. Enter in a form field is
    // the one default agents rely on, so submit the form unless the page
    // handled the key itself.
    if (key[0] === "Enter" && notCancelled && target && target.form && target.tagName.toLowerCase() === "input") {
      if (typeof target.form.requestSubmit === "function") target.form.requestSubmit();
      else target.form.submit();
    }
    return { ok: true, message: "Pressed " + key[0] };
  }

  function setNativeValue(el, value) {
    var proto = el.tagName.toLowerCase() === "textarea" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    var descriptor = Object.getOwnPropertyDescriptor(proto, "value");
    // The prototype setter, not `el.value =`: React and similar frameworks
    // track the last value they wrote and ignore an assignment through the
    // instance, so their onChange would never fire.
    if (descriptor && descriptor.set) descriptor.set.call(el, value);
    else el.value = value;
  }

  function isEditable(el) {
    if (el.isContentEditable) return true;
    var attr = el.getAttribute("contenteditable");
    return attr === "" || attr === "true" || attr === "plaintext-only";
  }

  function exec(command, value) {
    try {
      return typeof document.execCommand === "function" && document.execCommand(command, false, value);
    } catch (_) {
      return false;
    }
  }

  function type(input) {
    var el = resolve(input);
    var text = String(input.text == null ? "" : input.text);
    var clear = input.clear !== false;
    bring(el);
    if (typeof el.focus === "function") el.focus();
    var tag = el.tagName.toLowerCase();
    if (tag === "input" || tag === "textarea") {
      if (el.disabled || el.readOnly) throw new Error("Element [" + input.ref + "] is not editable.");
      setNativeValue(el, clear ? text : el.value + text);
      el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: text }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    } else if (isEditable(el)) {
      if (clear) exec("selectAll");
      // insertText keeps the editor's own undo stack and model in sync; fall
      // back to a plain text write where the command is unavailable.
      if (!exec("insertText", text)) {
        if (clear) el.textContent = text;
        else el.textContent += text;
        el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: text }));
      }
    } else {
      throw new Error("Element [" + input.ref + "] (" + roleOf(el) + ") is not a text field.");
    }
    var message = "Typed " + text.length + " characters into [" + input.ref + "]";
    if (input.submit) {
      press({ key: "enter" });
      message += " and pressed Enter";
    }
    return { ok: true, message: message };
  }

  function select(input) {
    var el = resolve(input);
    if (el.tagName.toLowerCase() !== "select") {
      throw new Error("Element [" + input.ref + "] is not a <select>; click it and pick the option from a new snapshot.");
    }
    var wanted = collapse(input.value);
    var match = null;
    for (var i = 0; i < el.options.length; i++) {
      var option = el.options[i];
      if (option.value === input.value || collapse(option.text) === wanted) {
        match = option;
        break;
      }
    }
    if (!match) throw new Error("No option " + JSON.stringify(input.value) + " in [" + input.ref + "].");
    bring(el);
    el.value = match.value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true, message: "Selected " + JSON.stringify(collapse(match.text)) + " in [" + input.ref + "]" };
  }

  function scrollable(el) {
    while (el && el !== document.body && el !== document.documentElement) {
      var style = window.getComputedStyle(el);
      if (/(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 1) return el;
      el = el.parentElement;
    }
    return null;
  }

  function scroll(input) {
    if (input.ref != null) {
      var el = resolve(input);
      bring(el);
      return { ok: true, message: "Scrolled [" + input.ref + "] into view" };
    }
    var dy = Number(input.deltaY);
    if (!isFinite(dy) || dy === 0) dy = Math.round(window.innerHeight * 0.8);
    var before = window.scrollY;
    window.scrollBy(0, dy);
    if (window.scrollY !== before) return { ok: true, message: "Scrolled the page by " + dy + "px" };
    // App shells often scroll an inner container while the window never
    // moves; scroll the container under the middle of the viewport instead.
    var center = document.elementFromPoint
      ? document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2)
      : null;
    var box = scrollable(center);
    if (!box) return { ok: true, message: "Nothing to scroll (already at the end?)" };
    var top = box.scrollTop;
    box.scrollTop = top + dy;
    return {
      ok: true,
      message: box.scrollTop !== top ? "Scrolled the main container by " + dy + "px" : "Nothing to scroll (already at the end?)",
    };
  }

  // Cheap state probe for the Rust-side waits (load / text appears).
  function probe(input) {
    var wanted = input && input.text ? String(input.text) : "";
    var body = document.body ? document.body.innerText || document.body.textContent || "" : "";
    return {
      ok: true,
      ready: document.readyState,
      url: location.href,
      title: document.title,
      found: wanted ? body.indexOf(wanted) !== -1 : false,
    };
  }

  var handlers = {
    snapshot: function (input) {
      return snapshot(input && input.maxText);
    },
    click: click,
    type: type,
    select: select,
    press: press,
    scroll: scroll,
    probe: probe,
    inspect: inspect,
  };
  var handler = Object.prototype.hasOwnProperty.call(handlers, action) ? handlers[action] : null;
  if (!handler) return { ok: false, error: "Unknown action " + JSON.stringify(action) };
  try {
    var result = handler(args || {});
    if (result && result.ok && action !== "snapshot" && action !== "probe") {
      result.url = location.href;
      result.title = document.title;
    }
    return result;
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) };
  }
})
