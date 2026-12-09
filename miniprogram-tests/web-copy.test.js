/**
 * The web front end lifts a memo to the clipboard on one tap, mirroring the
 * mini program's copy action. These checks drive copyMemo() and the copy button
 * renderMemo() builds, because a copy that silently failed must be surfaced
 * rather than look like it worked.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const WEB = path.join(__dirname, "..", "memo_lite", "static", "app.js");
const source = fs.readFileSync(WEB, "utf8");

function grab(name) {
  const single = new RegExp("^(?:const|let)\\s+" + name + "\\s*=[^;\\n]*;", "m").exec(source);
  if (single) return single[0];
  const object = new RegExp("^const\\s+" + name + "\\s*=[\\s\\S]*?\\n\\};", "m").exec(source);
  if (object) return object[0];
  const multi = new RegExp("^(?:function|async function)\\s+" + name + "\\b[\\s\\S]*?\\n\\}", "m")
    .exec(source);
  assert.ok(multi, name + " must exist in the web bundle");
  return multi[0];
}

/**
 * Builds a stub DOM. `execCommand` and `navigator.clipboard` are injected per
 * test so the modern path, the legacy fallback, and the failure path can each
 * be exercised without a real clipboard.
 */
function makeDom({ execCommand = () => true } = {}) {
  const created = [];
  function Element(tag) {
    this.tagName = String(tag).toUpperCase();
    this.className = "";
    this.children = [];
    this.listeners = {};
    this.value = "";
    this.textContent = "";
    this.nodeType = 1;
    this.style = {};
    created.push(this);
  }
  Element.prototype.addEventListener = function (type, fn) {
    (this.listeners[type] = this.listeners[type] || []).push(fn);
  };
  Element.prototype.append = function (...kids) {
    for (const kid of kids) this.children.push(kid);
  };
  Element.prototype.removeChild = function () {};
  Element.prototype.select = function () {};
  Element.prototype.setAttribute = function (key, value) {
    this["attr:" + key] = value;
  };
  Element.prototype.focus = function () {};
  const document = {
    createElement: (tag) => new Element(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
    getElementById: (id) => existing.get(id) || null,
    querySelector: () => null,
    execCommand,
    body: new Element("body"),
  };
  // A registry so flashToast()'s "reuse the one #toast node" logic can find the
  // node it appended on a prior call, the way a real document does.
  const existing = new Map();
  const appendToast = document.body.append;
  document.body.append = function (...kids) {
    appendToast.apply(this, kids);
    for (const kid of kids) if (kid && kid.id) existing.set(kid.id, kid);
  };
  return { created, document, existing };
}

function boot({ dom, navigator = {}, setTimeout, clearTimeout } = {}) {
  dom = dom || makeDom();
  let rendered = 0;
  const context = {
    document: dom.document,
    navigator,
    console,
    module: { exports: {} },
    state: { error: "" },
    // Injectable timers so a test can fire the toast hide on demand instead of
    // waiting wall-clock. The default defers (never fires), so a test that only
    // checks the toast is shown still sees it shown; a test that wants to hide
    // it injects a capturing setTimeout.
    setTimeout: setTimeout || (() => 0),
    clearTimeout: clearTimeout || (() => {}),
    render: () => {
      rendered += 1;
    },
  };
  context.window = context;
  vm.createContext(context);
  const names = ["el", "copyMemo", "flashToast", "hideToast", "toastTimer",
    "effectiveTags",
    "splitTagInput",
    "renderManualTags",
    "commitTagInput",
    "removeManualTag",
    "composerTagInput",
    "composerManualTags",];
  const parts = names.map(grab).join("\n");
  vm.runInContext(
    parts + "\nObject.assign(module.exports, { el, copyMemo, flashToast, hideToast });",
    context
  );
  return { exports: context.module.exports, dom, state: context.state, rendered: () => rendered };
}

test("copyMemo writes through the modern clipboard when available", async () => {
  let written = "";
  const dom = makeDom({ execCommand: () => { throw new Error("should not run"); } });
  const { exports } = boot({
    dom,
    navigator: { clipboard: { writeText: async (text) => { written = text; } } },
  });
  await exports.copyMemo("记住这件事");
  assert.strictEqual(written, "记住这件事");
});

test("copyMemo falls back to execCommand when the clipboard API is missing", async () => {
  let ran = "";
  const dom = makeDom({ execCommand: (cmd) => { ran = cmd; return true; } });
  const { exports } = boot({ dom });
  await exports.copyMemo("hello");
  assert.strictEqual(ran, "copy");
});

test("a copy that cannot happen surfaces an error instead of failing silently", async () => {
  const dom = makeDom({ execCommand: () => false });
  const { exports, state, rendered } = boot({ dom });
  await exports.copyMemo("hi");
  assert.strictEqual(state.error, "复制失败");
  assert.strictEqual(rendered(), 1, "the error is shown by a re-render");
});

test("copyMemo ignores empty text", async () => {
  let ran = false;
  const dom = makeDom({ execCommand: () => { ran = true; return true; } });
  const { exports, state } = boot({ dom });
  await exports.copyMemo("");
  assert.strictEqual(ran, false);
  assert.strictEqual(state.error, "");
});

test("a successful copy shows a transient 已复制 toast", async () => {
  const dom = makeDom();
  const { exports } = boot({ dom, navigator: { clipboard: { writeText: async () => {} } } });
  await exports.copyMemo("记得买牛奶");
  const toast = dom.existing.get("toast");
  assert.ok(toast, "a toast node is created");
  assert.strictEqual(toast.textContent, "已复制");
  assert.strictEqual(toast.hidden, false, "the toast is shown");
});

test("the toast lifts itself away after the timeout", async () => {
  const dom = makeDom();
  let fired = null;
  // Capture the scheduled hide so the test decides when it runs, rather than
  // waiting on wall-clock.
  const { exports: copyExports } = boot({ dom, setTimeout: (fn) => { fired = fn; return 1; } });
  await copyExports.copyMemo("x");
  assert.strictEqual(typeof fired, "function");
  fired();
  assert.strictEqual(dom.existing.get("toast").hidden, true, "hidden after the timer");
});

test("hideToast dismisses the toast and cancels its timer", async () => {
  const dom = makeDom();
  let cleared = false;
  const { exports } = boot({
    dom,
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout: () => 7,
    clearTimeout: () => { cleared = true; },
  });
  await exports.copyMemo("x");
  assert.strictEqual(dom.existing.get("toast").hidden, false, "shown before hiding");
  exports.hideToast();
  assert.strictEqual(cleared, true, "the pending hide is cancelled");
  assert.strictEqual(dom.existing.get("toast").hidden, true, "the toast is hidden");
});
