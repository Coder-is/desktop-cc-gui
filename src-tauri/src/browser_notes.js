// Page-side half of「标注页面」(browser_notes.rs): in an in-app browser tab the
// user clicks an element or drags a box, and the app writes down what they
// want changed there. The app evaluates this function expression in the tab
// and calls it with one action:
//
//   (<this file>)(action, args)  ->  plain JSON-serializable object
//
//   start { marks }        put the picking layer over the page
//   poll  { seen, marks? } is it still there, and what was picked after `seen`
//   stop                   take the layer away
//
// Rules this file must keep:
// - It is re-evaluated on every call. Functions are never cached on `window`;
//   only data persists between calls, under STATE_KEY. The page can read and
//   change that data, so nothing the user writes ever comes in here: the note
//   itself is typed and kept in the app.
// - Everything it returns is page content and therefore untrusted. The app
//   checks types and lengths and shows it as text.
// - It never reads cookies, storage or credentials, never the value of a form
//   field, and cuts the query off links (they can carry tokens).
// - While the layer is up the page gets none of the clicks: picking a「删除」
//   button must not press it.
// - No async work: eval_with_callback does not await promises.
// - Styles go through CSSOM and nodes through createElement, so a strict
//   Content-Security-Policy or Trusted Types cannot stop the layer.
(function ccguiPageNotes(action, args) {
  "use strict";
  var STATE_KEY = "__ccguiNotes";
  var JOIN = " >>> ";
  var MAX_LABEL = 80;
  var MAX_TEXT = 300;
  var MAX_ELEMENTS = 12;
  var MAX_SCANNED = 3000;
  var DRAG_FROM = 6;
  var MIN_REGION = 8;
  var INTERACTIVE =
    "a[href],button,input,select,textarea,summary,label,[role=button],[role=link],[role=checkbox],[role=radio]," +
    "[role=tab],[role=menuitem],[role=option],[role=switch],[role=combobox],[role=textbox]";
  var STANDALONE = /^(img|svg|video|canvas|audio|iframe|input|select|textarea|button|hr|meter|progress)$/;
  var UNREAD = /^(script|style|noscript|template|textarea|select)$/;
  var ATTRIBUTES = [
    "id",
    "class",
    "name",
    "type",
    "role",
    "href",
    "src",
    "alt",
    "title",
    "placeholder",
    "for",
    "aria-label",
    "data-testid",
    "data-test",
    "data-cy",
  ];
  var TEST_IDS = ["data-testid", "data-test", "data-cy"];

  var state = window[STATE_KEY];
  if (!state || typeof state !== "object" || typeof state.seq !== "number") {
    state = { on: false, left: false, seq: 0, picked: null, marks: [], layer: null, hover: null, drag: null };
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

  // ---- walking the page: open shadow roots and same-origin frames count as
  // part of it, the way the user sees one page -------------------------------

  function viewOf(el) {
    return (el.ownerDocument && el.ownerDocument.defaultView) || window;
  }

  function frameDocument(el) {
    if (!/^i?frame$/.test(el.localName || "")) return null;
    try {
      return el.contentDocument || null;
    } catch (_) {
      return null;
    }
  }

  function parentOf(el) {
    if (el.parentElement) return el.parentElement;
    var root = el.getRootNode ? el.getRootNode() : null;
    if (root && root.host) return root.host;
    try {
      return viewOf(el) === window ? null : viewOf(el).frameElement;
    } catch (_) {
      return null;
    }
  }

  // Box in the coordinates of the page's own viewport, also for something
  // inside a frame.
  function rectOf(el) {
    var rect = el.getBoundingClientRect();
    var x = rect.left;
    var y = rect.top;
    var view = viewOf(el);
    for (var depth = 0; view !== window && depth < 10; depth++) {
      var frame = null;
      try {
        frame = view.frameElement;
      } catch (_) {
        /* the frame navigated somewhere we may not look */
      }
      if (!frame) break;
      var outer = frame.getBoundingClientRect();
      x += outer.left + frame.clientLeft;
      y += outer.top + frame.clientTop;
      view = viewOf(frame);
    }
    return { x: x, y: y, width: rect.width, height: rect.height };
  }

  // A greyed-out button often takes no pointer events at all, so the lookup
  // falls through to what lies around it. It is still what the user points at.
  function disabledAt(around, x, y) {
    var controls = around.querySelectorAll(INTERACTIVE);
    var hit = null;
    for (var i = 0; i < controls.length && i < 300; i++) {
      var rect = controls[i].getBoundingClientRect();
      if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) continue;
      if (viewOf(controls[i]).getComputedStyle(controls[i]).pointerEvents === "none" && shown(controls[i])) hit = controls[i];
    }
    return hit;
  }

  function elementAt(x, y) {
    var layer = state.layer;
    // The layer covers everything, so it steps aside for the lookup.
    if (layer) layer.host.style.setProperty("pointer-events", "none", "important");
    try {
      var el = document.elementFromPoint(x, y);
      for (var depth = 0; el && depth < 20; depth++) {
        var inner = null;
        if (el.shadowRoot) {
          inner = el.shadowRoot.elementFromPoint(x, y);
          if (!inner || inner.getRootNode() !== el.shadowRoot) break;
        } else {
          var doc = frameDocument(el);
          if (!doc) break;
          var box = el.getBoundingClientRect();
          x -= box.left + el.clientLeft;
          y -= box.top + el.clientTop;
          inner = doc.elementFromPoint(x, y);
          if (!inner) break;
        }
        el = inner;
      }
      return el && (disabledAt(el, x, y) || el);
    } finally {
      if (layer) layer.host.style.setProperty("pointer-events", "auto", "important");
    }
  }

  // ---- naming an element ---------------------------------------------------

  function shown(el) {
    try {
      if (typeof el.checkVisibility === "function") return el.checkVisibility({ visibilityProperty: true });
      var style = viewOf(el).getComputedStyle(el);
      return style.display !== "none" && style.visibility !== "hidden";
    } catch (_) {
      return true;
    }
  }

  // The box a piece of text flows in. Words of one box belong together
  // (「一段<b>说明</b>」), words of two do not.
  function flowOf(node, top) {
    for (var el = node.parentElement; el && el !== top; el = el.parentElement) {
      if (!/^(inline|contents)$/.test(viewOf(el).getComputedStyle(el).display)) return el;
    }
    return top;
  }

  // Visible text, read node by node and only until there is enough of it:
  // innerText of a page-sized container would stall every mouse move.
  function textOf(el, max) {
    if (UNREAD.test(el.localName || "")) return "";
    var walker = el.ownerDocument.createTreeWalker(el, 5 /* SHOW_ELEMENT | SHOW_TEXT */);
    var text = "";
    var flow = null;
    for (var visited = 0, node = walker.nextNode(); node && visited < 800 && text.length <= max * 2; node = walker.nextNode()) {
      visited++;
      if (node.nodeType !== 3) {
        if (node.localName === "br") text += " ";
        continue;
      }
      var parent = node.parentElement;
      if (!collapse(node.nodeValue)) {
        text += " ";
        continue;
      }
      if (!parent || UNREAD.test(parent.localName) || !shown(parent)) continue;
      var next = flowOf(node, el);
      text += (next === flow ? "" : " ") + node.nodeValue.replace(/\s+/g, " ");
      flow = next;
    }
    return clip(text, max);
  }

  function roleOf(el) {
    var role = el.getAttribute("role");
    if (role) return clip(role, 40);
    var tag = el.localName;
    if (tag === "a") return "link";
    if (tag === "summary") return "button";
    if (tag === "textarea") return "textbox";
    if (tag === "input") {
      var type = (el.getAttribute("type") || "text").toLowerCase();
      if (type === "checkbox" || type === "radio") return type;
      if (type === "submit" || type === "button" || type === "reset") return "button";
      return "input:" + clip(type, 20);
    }
    return clip(tag, 40);
  }

  function labelOf(el) {
    var aria = el.getAttribute("aria-label");
    if (collapse(aria)) return clip(aria, MAX_LABEL);
    var ids = collapse(el.getAttribute("aria-labelledby")).split(" ");
    var named = [];
    for (var i = 0; i < ids.length && i < 5; i++) {
      var target = ids[i] && el.ownerDocument.getElementById(ids[i]);
      if (target) named.push(textOf(target, MAX_LABEL));
    }
    if (collapse(named.join(" "))) return clip(named.join(" "), MAX_LABEL);
    if (el.labels && el.labels.length) {
      var label = textOf(el.labels[0], MAX_LABEL);
      if (label) return label;
    }
    if (/^(input|textarea|select)$/.test(el.localName)) {
      // Never the value: it can be anything the user typed.
      return clip(el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("name"), MAX_LABEL);
    }
    return textOf(el, MAX_LABEL) || clip(el.getAttribute("alt") || el.getAttribute("title"), MAX_LABEL) || imageLabel(el);
  }

  function imageLabel(el) {
    var image = el.querySelector("img[alt]");
    if (image) return clip(image.getAttribute("alt"), MAX_LABEL);
    var title = el.querySelector("svg > title");
    return title ? clip(title.textContent, MAX_LABEL) : "";
  }

  // Links are only useful for recognising the element, and their query can
  // carry a token: keep the path.
  function plainLink(value) {
    var link = collapse(value);
    if (/^(data|blob|javascript):/i.test(link)) return "";
    if (link.charAt(0) === "#") return clip(link, MAX_LABEL);
    var cut = link.search(/[?#]/);
    return clip(cut < 0 ? link : link.slice(0, cut) + "?…", 160);
  }

  function startTag(el) {
    var out = "<" + el.localName;
    for (var i = 0; i < ATTRIBUTES.length; i++) {
      var name = ATTRIBUTES[i];
      var value = el.getAttribute(name);
      if (value == null) continue;
      if (name === "href" || name === "src") value = plainLink(value);
      else value = clip(value, name === "class" ? 300 : MAX_LABEL);
      if (value) out += " " + name + '="' + value.replace(/"/g, "&quot;") + '"';
    }
    return out + ">";
  }

  var PLAIN_NAME = /^[A-Za-z_][\w-]*$/;

  function countOf(root, selector) {
    try {
      return root.querySelectorAll(selector).length;
    } catch (_) {
      return 0;
    }
  }

  // A handle that finds this element on its own: a hand-written id or a test id.
  function handleOf(root, el) {
    var id = el.getAttribute("id") || "";
    // Generated ids (`radix-12345`, `:r3:`) are different on the next render.
    if (PLAIN_NAME.test(id) && !/\d{4}/.test(id) && countOf(root, "#" + id) === 1) return "#" + id;
    for (var i = 0; i < TEST_IDS.length; i++) {
      var value = el.getAttribute(TEST_IDS[i]);
      if (!value || value.length > MAX_LABEL || /[\r\n]/.test(value)) continue;
      var selector = "[" + TEST_IDS[i] + '="' + value.replace(/["\\]/g, "\\$&") + '"]';
      if (countOf(root, selector) === 1) return selector;
    }
    return null;
  }

  // One level of the selector: the tag with its two least common classes (the
  // ones that say something, not `flex` and `items-center`), and the position
  // where siblings would match too.
  function segmentOf(root, el) {
    var base = PLAIN_NAME.test(el.localName) ? el.localName : "*";
    var classes = [];
    var names = el.classList || [];
    for (var i = 0; i < names.length && classes.length < 8; i++) {
      if (PLAIN_NAME.test(names[i])) classes.push({ name: names[i], count: countOf(root, "." + names[i]), order: i });
    }
    classes.sort(function (a, b) {
      return a.count - b.count || a.order - b.order;
    });
    for (var j = 0; j < classes.length && j < 2; j++) base += "." + classes[j].name;
    var siblings = el.parentNode ? el.parentNode.children : [];
    var same = 0;
    var index = 0;
    var position = 0;
    for (var k = 0; k < siblings.length; k++) {
      if (siblings[k].matches(base)) same++;
      if (siblings[k].localName === el.localName) index++;
      if (siblings[k] === el) position = index;
    }
    return same > 1 ? base + ":nth-of-type(" + position + ")" : base;
  }

  function selectorIn(root, el) {
    var parts = [];
    for (var node = el; node; node = node.parentElement) {
      var handle = handleOf(root, node);
      if (handle) {
        parts.unshift(handle);
        break;
      }
      parts.unshift(segmentOf(root, node));
      // `b` alone can be the only one today and still says nothing.
      if ((parts.length > 1 || /[.:]/.test(parts[0])) && countOf(root, parts.join(" > ")) === 1) break;
    }
    return parts.join(" > ");
  }

  function selectorOf(el) {
    var parts = [];
    for (var node = el, depth = 0; node && depth < 10; depth++) {
      var root = node.getRootNode();
      parts.unshift(selectorIn(root, node));
      if (root.host) node = root.host;
      else if (root !== document && root.defaultView) node = root.defaultView.frameElement;
      else break;
    }
    return parts.join(JOIN);
  }

  function find(selector) {
    var root = document;
    var el = null;
    var parts = String(selector || "").split(JOIN);
    for (var i = 0; i < parts.length; i++) {
      if (i > 0) root = el.shadowRoot || frameDocument(el);
      try {
        el = root ? root.querySelector(parts[i]) : null;
      } catch (_) {
        el = null;
      }
      if (!el) return null;
    }
    return el;
  }

  // ---- where it comes from in the source (development builds only) ---------

  function sourcePath(file) {
    var path = String(file == null ? "" : file).trim();
    if (/^(https?|webpack-internal):/.test(path)) {
      // The address the dev server gave the file: a path from its own root,
      // or `/@fs/` and the path on disk.
      path = path.replace(/^https?:\/\/[^/]+\//, "").replace(/^webpack-internal:\/\/\/(\([^)]*\)\/)?/, "");
      path = path.replace(/[?#].*$/, "").replace(/^@fs\/(?![A-Za-z]:)/, "/").replace(/^@fs\//, "");
    }
    path = path.replace(/^\.\//, "");
    return path.length > 0 && path.length <= 400 ? path : "";
  }

  function sourceOf(file, line, column) {
    var path = sourcePath(file);
    if (!path) return null;
    return { file: path, line: Number(line) > 0 ? Number(line) : null, column: Number(column) > 0 ? Number(column) : null };
  }

  function reactFiber(el) {
    var keys = Object.keys(el);
    for (var i = 0; i < keys.length; i++) {
      if (/^__react(Fiber|InternalInstance)\$/.test(keys[i])) return el[keys[i]];
    }
    return null;
  }

  // React 19 keeps no file and line any more, only the stack of the call that
  // made the element. Its line numbers belong to the compiled file, so only
  // the path is used, and only when it is a source file of the project.
  function reactStackSource(stack) {
    var lines = String((stack && stack.stack) || stack || "").split("\n");
    for (var i = 0; i < lines.length && i < 40; i++) {
      var match = /((?:https?|webpack-internal):\/\/.+?):\d+:\d+\)?$/.exec(lines[i].trim());
      if (!match || /node_modules|\/_next\/|\/\.vite\//.test(match[1])) continue;
      var path = sourcePath(match[1]);
      if (/\.(jsx|tsx|js|ts|mjs|mts)$/.test(path)) return { file: path, line: null, column: null };
    }
    return null;
  }

  function nameOf(type) {
    if (!type || typeof type === "string") return "";
    // memo() and forwardRef() wrap the component that has the name.
    var own = type.displayName || type.name;
    return typeof own === "string" && own ? own : nameOf(type.render) || nameOf(type.type);
  }

  function reactOrigin(fiber) {
    var source = null;
    var names = [];
    for (var node = fiber, depth = 0; node && depth < 60; node = node.return, depth++) {
      if (!source && node._debugSource) {
        source = sourceOf(node._debugSource.fileName, node._debugSource.lineNumber, node._debugSource.columnNumber);
      }
      if (!source && node._debugStack) source = reactStackSource(node._debugStack);
      var name = nameOf(node.type);
      if (name && names.length < 4) names.push(clip(name, 60));
      if (source && names.length >= 4) break;
    }
    return { source: source, components: names };
  }

  function vueOrigin(instance) {
    var source = null;
    var names = [];
    for (var node = instance, depth = 0; node && depth < 30 && names.length < 4; node = node.parent, depth++) {
      var type = node.type || {};
      if (!source && type.__file) source = sourceOf(type.__file);
      var name = type.name || type.__name || (type.__file && String(type.__file).replace(/^.*[\\/]|\.\w+$/g, ""));
      if (name) names.push(clip(name, 60));
    }
    return { source: source, components: names };
  }

  function originOf(el) {
    var none = { source: null, components: [] };
    // Text put in as raw HTML carries no trace of its own; the element around
    // it does.
    for (var node = el, depth = 0; node && depth < 5; node = parentOf(node), depth++) {
      try {
        var astro = node.getAttribute("data-astro-source-file");
        if (astro) {
          var at = String(node.getAttribute("data-astro-source-loc") || "").split(":");
          return { source: sourceOf(astro, at[0], at[1]), components: [] };
        }
        var svelte = node.__svelte_meta && node.__svelte_meta.loc;
        if (svelte && svelte.file) {
          // Svelte 4 counts lines from 0 (and gives `char`), Svelte 5 from 1.
          var shift = "char" in svelte ? 1 : 0;
          return { source: sourceOf(svelte.file, svelte.line + shift, svelte.column + 1), components: [] };
        }
        if (node.__vueParentComponent) return vueOrigin(node.__vueParentComponent);
        var fiber = reactFiber(node);
        if (fiber) return reactOrigin(fiber);
      } catch (_) {
        return none;
      }
    }
    return none;
  }

  // ---- what was picked -----------------------------------------------------

  function round(rect) {
    return {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    };
  }

  // The button or link an icon or a piece of text sits in.
  function controlAround(el) {
    if (el.matches(INTERACTIVE)) return null;
    for (var node = parentOf(el), depth = 0; node && depth < 8; node = parentOf(node), depth++) {
      if (node.matches(INTERACTIVE)) return { role: roleOf(node), label: labelOf(node) };
    }
    return null;
  }

  function pageFacts(kind, el, rect) {
    var origin = originOf(el);
    return {
      kind: kind,
      url: location.href,
      title: clip(document.title, 200),
      selector: selectorOf(el),
      tag: startTag(el),
      rect: round(rect),
      viewport: { width: window.innerWidth, height: window.innerHeight },
      scroll: { x: Math.round(window.scrollX || 0), y: Math.round(window.scrollY || 0) },
      source: origin.source,
      components: origin.components,
    };
  }

  function describeElement(el) {
    var facts = pageFacts("element", el, rectOf(el));
    facts.role = roleOf(el);
    facts.label = labelOf(el);
    facts.text = textOf(el, MAX_TEXT);
    facts.within = controlAround(el);
    return facts;
  }

  // Where the inside of an element starts, scrolled or not: a box drawn over a
  // scrolling list has to move with the list. A root's own box moves already.
  function contentOrigin(el) {
    var rect = rectOf(el);
    var doc = el.ownerDocument;
    var root = el === doc.documentElement || el === doc.body;
    return { x: rect.x - (root ? 0 : el.scrollLeft), y: rect.y - (root ? 0 : el.scrollTop) };
  }

  function holds(outer, inner) {
    return (
      outer.x <= inner.x + 1 &&
      outer.y <= inner.y + 1 &&
      outer.x + outer.width >= inner.x + inner.width - 1 &&
      outer.y + outer.height >= inner.y + inner.height - 1
    );
  }

  function ownText(el) {
    for (var node = el.firstChild; node; node = node.nextSibling) {
      if (node.nodeType === 3 && collapse(node.nodeValue)) return true;
    }
    return false;
  }

  // The controls, pictures and pieces of text whose middle lies in the box.
  function contentsOf(container, region) {
    var found = [];
    var more = 0;
    var scanned = 0;
    (function visit(parent) {
      for (var i = 0; i < parent.children.length && scanned < MAX_SCANNED; i++) {
        var el = parent.children[i];
        scanned++;
        var rect = rectOf(el);
        var x = rect.x + rect.width / 2;
        var y = rect.y + rect.height / 2;
        var inside =
          rect.width >= 1 &&
          rect.height >= 1 &&
          x >= region.x &&
          x <= region.x + region.width &&
          y >= region.y &&
          y <= region.y + region.height;
        if (inside && (el.matches(INTERACTIVE) || STANDALONE.test(el.localName) || ownText(el)) && shown(el)) {
          if (found.length < MAX_ELEMENTS) found.push({ role: roleOf(el), label: labelOf(el) });
          else more++;
          continue;
        }
        visit(el.shadowRoot || el);
      }
    })(container.shadowRoot || container);
    return { elements: found, more: more };
  }

  function describeRegion(region) {
    var el = elementAt(region.x + region.width / 2, region.y + region.height / 2) || document.documentElement;
    while (parentOf(el) && !holds(rectOf(el), region)) el = parentOf(el);
    var facts = pageFacts("region", el, region);
    var origin = contentOrigin(el);
    var contents = contentsOf(el, region);
    facts.offset = round({ x: region.x - origin.x, y: region.y - origin.y, width: region.width, height: region.height });
    facts.elements = contents.elements;
    facts.more = contents.more;
    return facts;
  }

  // ---- the layer -----------------------------------------------------------

  function css(el, styles, important) {
    for (var name in styles) el.style.setProperty(name, styles[name], important ? "important" : "");
    return el;
  }

  function part(parent, styles) {
    var el = document.createElement("div");
    css(el, { position: "fixed", "box-sizing": "border-box", "pointer-events": "none", display: "none" });
    css(el, styles);
    parent.appendChild(el);
    return el;
  }

  var TAG_STYLE = {
    font: "500 12px/16px system-ui, sans-serif",
    padding: "2px 6px",
    "border-radius": "4px",
    "white-space": "nowrap",
    overflow: "hidden",
    "text-overflow": "ellipsis",
    "max-width": "320px",
  };

  function place(el, rect) {
    css(el, {
      display: "block",
      left: rect.x + "px",
      top: rect.y + "px",
      width: rect.width + "px",
      height: rect.height + "px",
    });
  }

  function placeTag(el, rect) {
    var above = rect.y - 24;
    css(el, {
      display: "block",
      left: Math.max(2, Math.min(rect.x, window.innerWidth - 60)) + "px",
      top: (above >= 2 ? above : Math.min(Math.max(2, rect.y + rect.height + 4), window.innerHeight - 24)) + "px",
    });
  }

  function hide(el) {
    el.style.setProperty("display", "none");
  }

  // A modal dialog makes everything outside it unreachable, the layer
  // included, so the layer has to live inside the topmost one.
  function homeOf() {
    var dialogs = [];
    try {
      dialogs = document.querySelectorAll("dialog:modal");
    } catch (_) {
      /* no :modal support: no top layer to worry about either */
    }
    return dialogs.length ? dialogs[dialogs.length - 1] : document.documentElement;
  }

  // Above everything: the page's own top layer beats any z-index.
  function raise() {
    var host = state.layer.host;
    var home = homeOf();
    if (host.parentNode === home) return;
    home.appendChild(host);
    try {
      if (typeof host.showPopover === "function") host.showPopover();
    } catch (_) {
      /* already open, or not supported: z-index has to do */
    }
  }

  function buildLayer() {
    var host = document.createElement("div");
    host.setAttribute("data-ccgui-notes", "");
    host.setAttribute("aria-hidden", "true");
    if (typeof host.showPopover === "function") host.setAttribute("popover", "manual");
    css(host, { all: "initial" }, true);
    css(
      host,
      {
        display: "block",
        position: "fixed",
        top: "0",
        left: "0",
        right: "0",
        bottom: "0",
        width: "auto",
        height: "auto",
        "max-width": "none",
        "max-height": "none",
        margin: "0",
        padding: "0",
        border: "0",
        background: "transparent",
        overflow: "visible",
        direction: "ltr",
        cursor: "crosshair",
        "z-index": "2147483647",
        "pointer-events": "auto",
        "touch-action": "none",
        "user-select": "none",
      },
      true,
    );
    var root = host.attachShadow({ mode: "closed" });
    var hover = part(root, { border: "2px solid #2563eb", background: "rgba(37,99,235,0.12)", "border-radius": "3px" });
    var box = part(root, { border: "2px dashed #2563eb", background: "rgba(37,99,235,0.12)" });
    // The numbers stay readable under the pointer.
    var marks = document.createElement("div");
    root.appendChild(marks);
    return {
      host: host,
      marks: marks,
      hover: hover,
      box: box,
      tag: part(root, Object.assign({ background: "#1d4ed8", color: "#ffffff" }, TAG_STYLE)),
      drawn: [],
      stop: new AbortController(),
    };
  }

  // The notes already written, numbered like the list in the app. The one
  // still being written has no number.
  function drawMarks() {
    var layer = state.layer;
    layer.marks.textContent = "";
    layer.drawn = state.marks
      .filter(function (mark) {
        return mark && mark.url === location.href;
      })
      .map(function (mark) {
        var colour = mark.number ? "#f59e0b" : "#2563eb";
        var outline = part(layer.marks, { border: "2px solid " + colour, "border-radius": "3px" });
        var badge = null;
        if (mark.number) {
          badge = part(layer.marks, {
            "min-width": "20px",
            height: "20px",
            padding: "0 5px",
            "border-radius": "10px",
            background: colour,
            color: "#1f2937",
            font: "600 12px/20px system-ui, sans-serif",
            "text-align": "center",
          });
          badge.textContent = String(mark.number);
        }
        return { mark: mark, outline: outline, badge: badge };
      });
  }

  function layout() {
    var layer = state.layer;
    if (!layer) return;
    layer.drawn.forEach(function (drawn) {
      var el = find(drawn.mark.selector);
      var offset = drawn.mark.offset;
      var rect = el && rectOf(el);
      if (el && offset) {
        var origin = contentOrigin(el);
        rect = { x: origin.x + offset.x, y: origin.y + offset.y, width: offset.width, height: offset.height };
      }
      if (!rect || (!rect.width && !rect.height)) {
        hide(drawn.outline);
        if (drawn.badge) hide(drawn.badge);
        return;
      }
      place(drawn.outline, rect);
      if (drawn.badge) {
        css(drawn.badge, { display: "block", left: Math.max(0, rect.x - 10) + "px", top: Math.max(0, rect.y - 10) + "px" });
      }
    });
    var hover = state.hover;
    if (state.drag && state.drag.region) {
      hide(layer.hover);
      place(layer.box, state.drag.region);
      layer.tag.textContent = Math.round(state.drag.region.width) + " × " + Math.round(state.drag.region.height);
      placeTag(layer.tag, state.drag.region);
      return;
    }
    hide(layer.box);
    if (!hover || !hover.isConnected) {
      hide(layer.hover);
      hide(layer.tag);
      return;
    }
    var box = rectOf(hover);
    place(layer.hover, box);
    placeTag(layer.tag, box);
  }

  function hoverOver(el) {
    if (state.hover === el) return;
    state.hover = el;
    if (el) {
      var label = clip(labelOf(el), 40);
      var rect = rectOf(el);
      state.layer.tag.textContent =
        roleOf(el) + (label ? " “" + label + "”" : "") + " · " + Math.round(rect.width) + " × " + Math.round(rect.height);
    }
  }

  function regionOf(drag, x, y) {
    var left = Math.max(0, Math.min(drag.x, x));
    var top = Math.max(0, Math.min(drag.y, y));
    return {
      x: left,
      y: top,
      width: Math.min(window.innerWidth, Math.max(drag.x, x)) - left,
      height: Math.min(window.innerHeight, Math.max(drag.y, y)) - top,
    };
  }

  function report(facts) {
    state.seq += 1;
    state.picked = facts;
    // Shown at once; the app's own list replaces it on the next poll.
    state.marks = state.marks
      .filter(function (mark) {
        return mark && mark.number;
      })
      .concat([{ number: null, url: facts.url, selector: facts.selector, offset: facts.offset || null }]);
    drawMarks();
  }

  function press(event) {
    if (event.button !== 0 || !event.isPrimary) return;
    // Taken now: releasing may close the menu the element is in.
    state.drag = { id: event.pointerId, x: event.clientX, y: event.clientY, el: elementAt(event.clientX, event.clientY), region: null };
    try {
      state.layer.host.setPointerCapture(event.pointerId);
    } catch (_) {
      /* the pointer is gone already */
    }
  }

  function move(event) {
    var drag = state.drag;
    if (drag && drag.id === event.pointerId) {
      var far = Math.abs(event.clientX - drag.x) >= DRAG_FROM || Math.abs(event.clientY - drag.y) >= DRAG_FROM;
      if (far || drag.region) drag.region = regionOf(drag, event.clientX, event.clientY);
    } else {
      hoverOver(elementAt(event.clientX, event.clientY));
    }
    layout();
  }

  function release(event) {
    var drag = state.drag;
    if (!drag || drag.id !== event.pointerId) return;
    state.drag = null;
    var region = drag.region;
    if (region && region.width >= MIN_REGION && region.height >= MIN_REGION) report(describeRegion(region));
    else if (drag.el && drag.el.isConnected) report(describeElement(drag.el));
    layout();
  }

  // The layer lies over the page's own scrolling parts, so it scrolls them by
  // hand. The document itself still scrolls the normal way.
  function wheel(event) {
    if (event.ctrlKey) return;
    var unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? window.innerHeight : 1;
    var dx = (event.shiftKey && !event.deltaX ? event.deltaY : event.deltaX) * unit;
    var dy = event.shiftKey && !event.deltaX ? 0 : event.deltaY * unit;
    for (var el = elementAt(event.clientX, event.clientY); el; el = parentOf(el)) {
      var doc = el.ownerDocument;
      var root = el === (doc.scrollingElement || doc.documentElement);
      if (root && doc === document) return;
      var style = viewOf(el).getComputedStyle(el);
      var open = function (overflow) {
        return root ? overflow !== "hidden" : /auto|scroll|overlay/.test(overflow);
      };
      var down = dy > 0 ? el.scrollTop + el.clientHeight < el.scrollHeight - 1 : dy < 0 && el.scrollTop > 0;
      var side = dx > 0 ? el.scrollLeft + el.clientWidth < el.scrollWidth - 1 : dx < 0 && el.scrollLeft > 0;
      if ((down && open(style.overflowY)) || (side && open(style.overflowX))) {
        event.preventDefault();
        el.scrollLeft += dx;
        el.scrollTop += dy;
        return;
      }
    }
  }

  function listen() {
    var layer = state.layer;
    var handlers = { pointerdown: press, pointermove: move, pointerup: release, wheel: wheel };
    var swallowed = [
      "pointerdown",
      "pointermove",
      "pointerup",
      "pointercancel",
      "pointerover",
      "pointerout",
      "mousedown",
      "mousemove",
      "mouseup",
      "mouseover",
      "mouseout",
      "click",
      "dblclick",
      "auxclick",
      "contextmenu",
      "touchstart",
      "touchmove",
      "touchend",
      "dragstart",
      "wheel",
    ];
    // First in line (window, capture), so a page that listens on the document
    // for「a click outside closes the menu」does not hear about it.
    swallowed.forEach(function (type) {
      window.addEventListener(
        type,
        function (event) {
          if (event.target !== layer.host) return;
          event.stopImmediatePropagation();
          // Not for the wheel: the document scrolls by itself.
          if (type !== "wheel") event.preventDefault();
          if (type === "pointercancel") state.drag = null;
          if (type === "pointerout" && !event.relatedTarget && !state.drag) hoverOver(null);
          if (handlers[type]) handlers[type](event);
          else if (type === "pointercancel" || type === "pointerout") layout();
        },
        { capture: true, passive: false, signal: layer.stop.signal },
      );
    });
    window.addEventListener(
      "keydown",
      function (event) {
        if (event.key !== "Escape" || event.isComposing || state.layer !== layer) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (state.drag) {
          state.drag = null;
          layout();
          return;
        }
        remove();
        state.left = true;
      },
      { capture: true, signal: layer.stop.signal },
    );
    var due = false;
    var again = function () {
      if (due) return;
      due = true;
      requestAnimationFrame(function () {
        due = false;
        layout();
      });
    };
    window.addEventListener("scroll", again, { capture: true, passive: true, signal: layer.stop.signal });
    window.addEventListener("resize", again, { signal: layer.stop.signal });
  }

  function remove() {
    var layer = state.layer;
    state.on = false;
    state.layer = null;
    state.hover = null;
    state.drag = null;
    if (!layer) return;
    layer.stop.abort();
    if (layer.host.parentNode) layer.host.parentNode.removeChild(layer.host);
  }

  function setMarks(marks) {
    state.marks = Array.isArray(marks) ? marks : [];
    drawMarks();
  }

  function status() {
    return { ok: true, on: state.on, left: state.left, seq: state.seq, picked: null };
  }

  var handlers = {
    start: function (input) {
      remove();
      state.left = false;
      state.picked = null;
      state.layer = buildLayer();
      state.on = true;
      raise();
      setMarks(input.marks);
      listen();
      layout();
      return status();
    },
    poll: function (input) {
      // A page that rebuilds itself can throw the layer out with the rest.
      if (state.on && !(state.layer && state.layer.host.isConnected)) remove();
      if (state.on) {
        raise();
        if (input.marks) setMarks(input.marks);
        layout();
      }
      var reply = status();
      if (state.picked && state.seq > (Number(input.seen) || 0)) reply.picked = state.picked;
      return reply;
    },
    stop: function () {
      remove();
      state.picked = null;
      state.marks = [];
      return status();
    },
  };
  var handler = Object.prototype.hasOwnProperty.call(handlers, action) ? handlers[action] : null;
  if (!handler) return { ok: false, error: "Unknown action " + JSON.stringify(action) };
  try {
    return handler(args || {});
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) };
  }
})
