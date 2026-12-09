/**
 * The web timeline collapses a long memo and opens it on tap, mirroring the
 * mini program so one 20000-character note does not dominate a page of the
 * list. These checks drive collapseText() and the expand control renderMemo()
 * builds, against a stub DOM.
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
  const multi = new RegExp("^(?:async\\s+)?function\\s+" + name + "\\b[\\s\\S]*?\\n\\}", "m").exec(source);
  assert.ok(multi, name + " must exist in the web bundle");
  return multi[0];
}

function makeDom() {
  function Element(tag) {
    this.tagName = String(tag).toUpperCase();
    this.className = "";
    this.children = [];
    this.listeners = {};
    this.value = "";
    this.textContent = "";
    this.nodeType = 1;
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
    document: {
      createElement: (tag) => new Element(tag),
      createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
      getElementById: () => new Element("div"),
      querySelector: () => null,
    },
  };
}

function boot() {
  const dom = makeDom();
  let rendered = 0;
  const context = {
    document: dom.document,
    console,
    module: { exports: {} },
    render: () => { rendered += 1; },
    formatTime: () => "12:00",
    setTimeout,
  };
  context.window = context;
  vm.createContext(context);
  context.state = { pendingDelete: null, error: "", memos: [], expanded: {}, history: { memoId: 0, revisions: [], busy: false } };
  context.startEdit = () => {};
  context.renderHistory = () => null;
  context.closeHistory = () => {};
  context.openHistory = () => {};
  const names = ["URL_PATTERN", "COLLAPSE_MAX", "collapseText", "stripImages", "el", "renderBody", "renderMarkdownBody", "isEdited", "renderMemo", "formatTime",
    "bindLongPress",
    "tagClicksBlocked",
    "effectiveTags",
    "splitTagInput",
    "renderManualTags",
    "commitTagInput",
    "removeManualTag",
    "composerTagInput",
    "composerManualTags",];
  vm.runInContext(
    names.map(grab).join("\n") +
      "\nObject.assign(module.exports, { el, renderMemo, collapseText });",
    context
  );
  return { exports: context.module.exports, dom, state: context.state, rendered: () => rendered };
}

/** Finds a button whose gathered text matches. */
function findButton(article, pattern) {
  const stack = [...article.children];
  while (stack.length) {
    const node = stack.shift();
    if (node.tagName === "BUTTON") {
      const text = [];
      const walk = (n) => {
        if (n.nodeType === 3) text.push(n.textContent);
        if (n.children) n.children.forEach(walk);
      };
      walk(node);
      if (pattern.test(text.join(""))) return node;
    }
    if (node.children) stack.push(...node.children);
  }
  return null;
}

test("collapseText shortens a long memo on a boundary", () => {
  const { exports } = boot();
  const short = exports.collapseText("短句");
  assert.deepStrictEqual(JSON.parse(JSON.stringify(short)), { text: "短句", truncated: false });
  const long = exports.collapseText("x".repeat(500));
  assert.strictEqual(long.truncated, true);
  assert.ok(long.text.endsWith("…"));
});

test("renderMemo collapses a long memo and offers 展开", () => {
  const { exports } = boot();
  const memo = { id: 1, content: "很长的备忘".repeat(80), tags: [], created_at: "", pinned: false };
  const article = exports.renderMemo(memo);
  const button = findButton(article, /展开/);
  assert.ok(button, "a long memo offers 展开");
});

test("renderMemo does not collapse a short memo", () => {
  const { exports } = boot();
  const memo = { id: 1, content: "短备忘", tags: [], created_at: "", pinned: false };
  const article = exports.renderMemo(memo);
  assert.strictEqual(findButton(article, /展开/), null);
  assert.strictEqual(findButton(article, /收起/), null);
});

test("tapping 展开 marks the memo expanded and re-renders", () => {
  const { exports, state, rendered } = boot();
  const memo = { id: 5, content: "很长的备忘".repeat(80), tags: [], created_at: "", pinned: false };
  const article = exports.renderMemo(memo);
  const button = findButton(article, /展开/);
  button.listeners.click[0]();
  assert.strictEqual(state.expanded[5], true);
  assert.strictEqual(rendered(), 1);
  // A re-render now shows 收起 instead.
  const again = exports.renderMemo(memo);
  assert.ok(findButton(again, /收起/), "an expanded memo offers 收起");
});
