/**
 * A failure is stated once, not once inside the empty state and again inside it.
 *
 * The empty state already says what went wrong — emptyMessage() returns
 * state.error when there is a failure — and then wraps that in renderFirstLoadError(),
 * which prints state.error again next to the retry. The user sees the same
 * sentence twice, stacked.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const WEB = path.join(__dirname, "..", "memo_lite", "static", "app.js");
const source = fs.readFileSync(WEB, "utf8");

/** Extracts a named top-level binding: a const or a function. */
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

function Element(tag) {
  this.tagName = tag;
  this.className = "";
  this.children = [];
  this.listeners = {};
  this.value = "";
  this.nodeType = 1;
}
Element.prototype.addEventListener = function (type, fn) {
  (this.listeners[type] = this.listeners[type] || []).push(fn);
};
Element.prototype.append = function (...kids) {
  this.children.push(...kids);
};
Element.prototype.setAttribute = function () {};
Element.prototype.replaceChildren = function () {
  this.children = [];
};
Element.prototype.focus = function () {};
Element.prototype.scrollIntoView = function () {};

/** Boots renderMain against a fake document. */
function boot() {
  const root = new Element("div");
  const context = {
    document: {
      createElement: (tag) => new Element(tag),
      createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
      getElementById: () => root,
      querySelector: () => null,
    },
    localStorage: { getItem: () => "", setItem() {}, removeItem() {} },
    console,
    module: { exports: {} },
    renderAuth: () => {},
    renderComposer: () => new Element("div"),
    refresh: () => {},
    loadMore: () => {},
    reload: () => {},
    setTimeout,
    clearTimeout,
    URLSearchParams,
    URL,
    Number,
    Array,
    Object,
    String,
    Boolean,
    Promise,
    JSON,
    Math,
    Date,
  };
  context.window = context;
  vm.createContext(context);

  const names = [
    "TOKEN_KEY",
    "DRAFT_KEY",
    "KNOWN_MESSAGES",
    "LIMITS",
    "PAGE_SIZE",
    "app",
    "state",
    "el",
    "effectiveTags",
    "splitTagInput",
    "renderManualTags",
    "commitTagInput",
    "removeManualTag",
    "composerTagInput",
    "composerImage",
    "composerImageInput",
    "composerManualTags",
    "formatTime",
    "extractTags",
    "TAG_MAX",
    "searchNode",
    "searchClearNode",
    "searchTimer",
    "URL_PATTERN",
    "COLLAPSE_MAX",
    "collapseText",
    "isEdited",
    "THEME_KEY",
    "applyTheme",
    "readTheme",
    "isDark",
    "renderBody",
    "renderMarkdownBody",
    "stripImages",
    "bindLongPress",
    "tagClicksBlocked",
    "renderMemo",
    "insertTag",
    "renderQuickTags",
    "insertQuickTag",
    "composerQuick",
    "renderMain",
  ];
  vm.runInContext(
    names.map(grab).join("\n") + "\nObject.assign(module.exports, { renderMain });",
    context
  );

  return { state: vm.runInContext("state", context), root, render: context.module.exports.renderMain };
}

/** How many times the exact text appears anywhere in the tree. */
function countText(root, needle) {
  let hits = 0;
  (function walk(node) {
    if (!node) return;
    for (const child of node.children || []) {
      if (child.nodeType === 3 && String(child.textContent).includes(needle)) hits += 1;
      walk(child);
    }
  })(root);
  return hits;
}

/** Every node that can be tapped. */
function retries(root) {
  const found = [];
  (function walk(node) {
    if (!node) return;
    if (node.nodeType === 1 && typeof node.listeners.click !== "undefined" &&
        node.listeners.click.length) {
      const own = (node.children || [])
        .filter((child) => child.nodeType === 3)
        .map((child) => String(child.textContent))
        .join("");
      if (own.includes("重试")) found.push(node);
    }
    for (const child of node.children || []) walk(child);
  })(root);
  return found;
}

test("a failed first load states the failure once", () => {
  const { state, root, render } = boot();
  state.token = "tok";
  state.user = { username: "zq" };
  state.memos = [];
  state.busy = false;
  state.error = "网络不可用,请检查服务器地址";

  render();

  assert.strictEqual(
    countText(root, "网络不可用"),
    1,
    "the failure was printed twice, once as the empty state and once as the retry banner"
  );
});

test("the retry is still reachable after the message is stated once", () => {
  // Removing the duplicate must not remove the way back.
  const { state, root, render } = boot();
  state.token = "tok";
  state.user = { username: "zq" };
  state.memos = [];
  state.busy = false;
  state.error = "服务器出错了,请稍后再试";

  render();

  const retry = retries(root);
  assert.strictEqual(retry.length, 1, "exactly one retry control");
  assert.ok(
    countText(root, "服务器出错了") >= 1,
    "the reason must still be on screen"
  );
});

test("a failure above a list that has rows is stated once too", () => {
  // The other branch: rows on screen plus a banner. That one is a single print,
  // and it has to stay single.
  const { state, root, render } = boot();
  state.token = "tok";
  state.user = { username: "zq" };
  state.memos = [{ id: 1, content: "还在", tags: [], created_at: "2026-01-01T00:00:00Z" }];
  state.hasMore = true;
  state.busy = false;
  state.error = "分页读取出错了";

  render();

  assert.strictEqual(countText(root, "分页读取出错了"), 1);
  assert.strictEqual(retries(root).length, 1);
});
