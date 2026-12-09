/**
 * The web front end pins a memo optimistically and shows pinned memos first.
 * These checks drive renderMemo against a stub DOM, because a pin that silently
 * failed on the server must not leave the UI claiming a state it does not have.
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

function makeDom() {
  const created = [];
  function Element(tag) {
    this.tagName = String(tag).toUpperCase();
    this.className = "";
    this.children = [];
    this.listeners = {};
    this.value = "";
    this.textContent = "";
    this.disabled = false;
    this.nodeType = 1;
    created.push(this);
  }
  Element.prototype.addEventListener = function (type, fn) {
    (this.listeners[type] = this.listeners[type] || []).push(fn);
  };
  Element.prototype.append = function (...kids) {
    for (const kid of kids) this.children.push(kid);
  };
  Element.prototype.setAttribute = function (key, value) {
    this["attr:" + key] = value;
  };
  Element.prototype.focus = function () {};
  return {
    created,
    document: {
      createElement: (tag) => new Element(tag),
      createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
      getElementById: () => new Element("div"),
      querySelector: () => null,
    },
  };
}

function boot(settings = {}) {
  const dom = makeDom();
  const calls = [];
  const context = {
    document: dom.document,
    console,
    module: { exports: {} },
    render: () => {},
    formatTime: () => "12:00",
    api: async (url, options) => {
      calls.push({ url, method: (options && options.method) || "GET", body: options && options.body });
      if (settings.rejectWith) throw new Error(settings.rejectWith);
      return { id: 1 };
    },
    setTimeout,
  };
  context.window = context;
  vm.createContext(context);
  // renderMemo reads state.pendingDelete and calls startEdit; the pin's rollback
  // path writes state.error. Both must be in scope or the call throws before the
  // pin control is ever built.
  context.state = { pendingDelete: null, error: "", memos: [], expanded: {}, history: { memoId: 0, revisions: [], busy: false } };
  context.startEdit = () => {};
  context.renderHistory = () => null;
  context.closeHistory = () => {};
  context.openHistory = () => {};
  const names = ["KNOWN_MESSAGES", "URL_PATTERN", "COLLAPSE_MAX", "collapseText", "stripImages", "el", "renderBody", "renderMarkdownBody", "isEdited", "renderMemo", "formatTime",
    "bindLongPress",
    "tagClicksBlocked",
    "effectiveTags",
    "splitTagInput",
    "renderManualTags",
    "commitTagInput",
    "removeManualTag",
    "composerTagInput",
    "composerManualTags",];
  const parts = names.map(grab).join("\n");
  vm.runInContext(
    parts + "\nObject.assign(module.exports, { el, renderMemo });",
    context
  );
  return { exports: context.module.exports, calls, dom };
}

/** Finds the pin button (the one whose text mentions 置顶) inside an article. */
function findPinButton(article) {
  const stack = [...article.children];
  while (stack.length) {
    const node = stack.shift();
    if (node.tagName === "BUTTON") {
      // el() appends text as text nodes, so the label is on the children, not
      // on textContent. Collect every text node under this button.
      const text = [];
      const walk = (n) => {
        if (n.nodeType === 3) text.push(n.textContent);
        if (n.children) n.children.forEach(walk);
      };
      walk(node);
      if (/置顶/.test(text.join(""))) return node;
    }
    if (node.children) stack.push(...node.children);
  }
  return null;
}

test("renderMemo marks a pinned memo with the pinned class", () => {
  const { exports } = boot();
  const article = exports.renderMemo({ id: 1, content: "hi", tags: [], created_at: "", pinned: true });
  assert.match(article.className, /pinned/);
});

test("an unpinned memo is not marked pinned", () => {
  const { exports } = boot();
  const article = exports.renderMemo({ id: 1, content: "hi", tags: [], created_at: "", pinned: false });
  assert.doesNotMatch(article.className, /pinned/);
});

test("clicking the pin sends a PUT that sets pinned", async () => {
  const { exports, calls } = boot();
  const memo = { id: 7, content: "hi", tags: [], created_at: "", pinned: false };
  const article = exports.renderMemo(memo);
  const button = findPinButton(article);
  assert.ok(button, "there is a pin control");
  await button.listeners.click[0]();
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].method, "PUT");
  assert.strictEqual(JSON.parse(calls[0].body).pinned, true);
  assert.strictEqual(memo.pinned, true, "the row was updated optimistically");
});

test("a pin the server refuses rolls the row back", async () => {
  const { exports } = boot({ rejectWith: "boom" });
  const memo = { id: 7, content: "hi", tags: [], created_at: "", pinned: false };
  const article = exports.renderMemo(memo);
  const button = findPinButton(article);
  await button.listeners.click[0]();
  assert.strictEqual(memo.pinned, false, "the optimistic pin was rolled back");
});
