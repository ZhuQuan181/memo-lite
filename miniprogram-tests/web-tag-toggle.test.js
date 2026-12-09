/**
 * Tapping the active tag again has to clear it.
 *
 * The mini program's onTapTag treats a tap on the already-selected tag as
 * "show everything again"; the web chip simply re-selected it, so the only way
 * out was the separate 全部 chip. Same list, same tag rail, two different
 * answers to the same gesture — and on a phone-sized web view 全部 sits off to
 * the side while the tag under the thumb does nothing.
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
  this.textContent = "";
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

/** Boots renderMain and returns the tag chips it drew. */
function boot() {
  const root = new Element("div");
  let refreshes = 0;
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
    // The reload behind a tag tap is another concern; counting the calls is
    // what tells us a tap actually changed the filter.
    refresh: () => {
      refreshes += 1;
    },
    renderAuth: () => {},
    renderComposer: () => new Element("div"),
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
    "filterByTag",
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

  return {
    state: vm.runInContext("state", context),
    root,
    render: context.module.exports.renderMain,
    refreshes: () => refreshes,
  };
}

/** Every tag chip drawn in the tree, in order. */
function chips(root) {
  const found = [];
  (function walk(node) {
    if (!node) return;
    if (node.nodeType === 1 && String(node.className).split(" ").indexOf("tag") !== -1) {
      found.push(node);
    }
    for (const child of node.children || []) walk(child);
  })(root);
  return found;
}

/** The chip whose label contains `text`. */
function chipNamed(root, text) {
  return chips(root).find((node) =>
    node.children.some((child) => child.nodeType === 3 && String(child.textContent).includes(text))
  );
}

function tap(node) {
  assert.ok(node, "the chip has to exist to be tapped");
  const handler = node.listeners.click && node.listeners.click[0];
  assert.ok(handler, "a tag chip has to be tappable");
  handler();
}

test("tapping the active tag clears the filter", () => {
  const { state, root, render, refreshes } = boot();
  state.token = "tok";
  state.user = { username: "zq" };
  state.memos = [{ id: 1, content: "x", tags: ["todo"], created_at: "2026-01-01T00:00:00Z" }];
  state.tags = [{ name: "todo", count: 3 }];
  state.activeTag = "todo";
  state.busy = false;

  render();
  tap(chipNamed(root, "todo"));

  assert.strictEqual(state.activeTag, "", "a second tap on the same tag must clear it");
  assert.strictEqual(refreshes(), 1, "clearing the filter must re-read the list");
});

test("tapping an inactive tag selects it", () => {
  // The fix must not turn every tap into a toggle-off.
  const { state, root, render } = boot();
  state.token = "tok";
  state.user = { username: "zq" };
  state.memos = [];
  state.tags = [{ name: "todo", count: 3 }];
  state.activeTag = "";
  state.busy = false;

  render();
  tap(chipNamed(root, "todo"));

  assert.strictEqual(state.activeTag, "todo", "a first tap selects the tag");
});

test("the 全部 chip still clears an active filter", () => {
  // Both routes out have to work: 全部 is the explicit control, the active tag
  // is the gesture.
  const { state, root, render } = boot();
  state.token = "tok";
  state.user = { username: "zq" };
  state.memos = [];
  state.tags = [{ name: "todo", count: 3 }];
  state.activeTag = "todo";
  state.busy = false;

  render();
  tap(chipNamed(root, "全部"));

  assert.strictEqual(state.activeTag, "");
});

test("a tag on a memo filters by it, like the rail does", () => {
  // A `#tag` seen on a note is one tap away from every other note that wears it,
  // so the memo's own tag chips route through the same shared helper.
  const { state, root, render, refreshes } = boot();
  state.token = "tok";
  state.user = { username: "zq" };
  // No rail tag named "idea" — only the memo carries it, so a chip labelled
  // "idea" in the tree can only be the one drawn on the memo.
  state.memos = [{ id: 1, content: "x", tags: ["idea"], created_at: "2026-01-01T00:00:00Z" }];
  state.tags = [{ name: "todo", count: 3 }];
  state.activeTag = "";
  state.busy = false;

  render();
  const chip = chipNamed(root, "idea");
  tap(chip);

  assert.strictEqual(state.activeTag, "idea", "the memo's tag selected the filter");
  assert.ok(refreshes() >= 1, "selecting a tag re-reads the list");
});

test("a memo tag chip marks itself active when it is the current filter", () => {
  const { state, root, render } = boot();
  state.token = "tok";
  state.user = { username: "zq" };
  state.memos = [{ id: 1, content: "x", tags: ["idea"], created_at: "2026-01-01T00:00:00Z" }];
  state.tags = [{ name: "idea", count: 1 }];
  state.activeTag = "idea";
  state.busy = false;

  render();
  // Both the rail chip and the memo chip for the active tag carry the class.
  const active = chips(root).filter((node) =>
    String(node.className).split(" ").indexOf("active") !== -1
  );
  assert.ok(active.length >= 2, "the memo's tag reflects the active filter");
});
