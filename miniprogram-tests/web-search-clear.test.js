/**
 * The web search field carries a one-tap 清除 button, mirroring the mini
 * program's inline clear: clearing a search that is already showing results
 * should not mean selecting the text and deleting it. The button appears only
 * while there is something to clear, and tapping it empties the field, clears
 * the committed query, and hides itself.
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

function element(tag) {
  const made = {
    tag,
    className: "",
    value: "",
    textContent: "",
    hidden: false,
    disabled: false,
    nodeType: 1,
    children: [],
    props: {},
    listeners: {},
    append(...kids) {
      this.children.push(...kids);
    },
    setAttribute(name, value) {
      this.props[name] = value;
      if (name === "value") this.value = value;
      if (name === "hidden") this.hidden = true;
    },
    addEventListener(name, handler) {
      (this.listeners[name] = this.listeners[name] || []).push(handler);
    },
    replaceChildren() {
      this.children = [];
    },
    focus() {},
    scrollIntoView() {},
  };
  return made;
}

function boot() {
  const app = element("div");
  const context = {
    document: {
      createElement: (tag) => element(tag),
      createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
      getElementById: () => app,
      querySelector: () => null,
    },
    localStorage: { getItem: () => "", setItem() {}, removeItem() {} },
    console,
    module: { exports: {} },
    renderAuth: () => {},
    refresh: () => {},
    loadMemos: async () => false,
    reload: async () => {},
    loadMore: async () => {},
    renderComposer: () => element("div"),
    setTimeout,
    clearTimeout,
    URLSearchParams,
    URL,
    Number,
    String,
    Array,
    Object,
    JSON,
    Promise,
    Boolean,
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
    "searchTimer",
    "searchNode",
    "searchClearNode",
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
    names.map(grab).join("\n") + "\nObject.assign(module.exports, { renderMain, state });",
    context
  );
  return { state: vm.runInContext("state", context), app, render: context.module.exports.renderMain };
}

/** The mounted search input (className includes "grow"). */
function searchBox(app) {
  const found = [];
  (function walk(node) {
    if (!node) return;
    if (node.nodeType === 1 && node.tag === "input" && node.className.includes("grow")) {
      found.push(node);
    }
    for (const child of node.children || []) walk(child);
  })(app);
  assert.ok(found.length > 0, "the mounted tree must contain a search box");
  return found[found.length - 1];
}

/** The mounted clear button (className includes "search-clear"). */
function clearButton(app) {
  const found = [];
  (function walk(node) {
    if (!node) return;
    if (node.nodeType === 1 && node.className.includes("search-clear")) found.push(node);
    for (const child of node.children || []) walk(child);
  })(app);
  return found[found.length - 1] || null;
}

test("the clear button is hidden while the search field is empty", () => {
  const { app, render } = boot();
  render();
  const btn = clearButton(app);
  assert.ok(btn, "a clear button must exist in the field");
  assert.strictEqual(btn.hidden, true, "an empty field shows no clear button");
});

test("the clear button appears as soon as the field has text", () => {
  const { app, render } = boot();
  render();
  const box = searchBox(app);
  box.value = "牛奶";
  // The input handler shows the button before the debounce fires.
  box.listeners.input[0]({ target: box });
  assert.strictEqual(clearButton(app).hidden, false, "typing reveals the clear button");
});

test("tapping the clear button empties the field and the query", () => {
  const { state, app, render } = boot();
  state.query = "牛奶";
  render();
  const box = searchBox(app);
  box.value = "牛奶";
  const btn = clearButton(app);
  assert.strictEqual(btn.hidden, false);
  // Clicking clears the committed query, empties the field, and hides the button.
  btn.listeners.click[0]();
  assert.strictEqual(state.query, "", "the committed query is cleared");
  assert.strictEqual(box.value, "", "the field is emptied");
  assert.strictEqual(btn.hidden, true, "the button hides once there is nothing to clear");
});
