/**
 * Typing a search must survive a repaint that happens before the debounce fires.
 *
 * The search box debounces for 300ms and only then writes the text into
 * state.query. Anything that repaints the list inside that window — a page
 * append finishing, a delete confirm appearing, a tag tap — used to rebuild the
 * input from state.query, which was still empty, and erased the half-typed
 * word from under the user's cursor.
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

/** Boots renderMain against a fake document that records every input it builds. */
function boot() {
  const inputs = [];
  const app = element("div");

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
        // The real DOM lets a value attribute seed the field's content, and
        // the bundle sets the search box that way. Mirroring it here keeps the
        // fake honest about what the user would actually see.
        if (name === "value") this.value = value;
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
    if (tag === "input") inputs.push(made);
    return made;
  }

  const context = {
    document: {
      createElement: (tag) => element(tag),
      createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
      getElementById: () => app,
      // The "+" control looks the composer up here; it is never used at render
      // time, so a null is honest about what this harness is exercising.
      querySelector: () => null,
    },
    localStorage: { getItem: () => "", setItem() {}, removeItem() {} },
    console,
    module: { exports: {} },
    renderAuth: () => {},
    // The debounced search reloads the list; the reload itself is another
    // concern, and without this the pending timer would fire after the test
    // ended and fail on a name that is deliberately out of scope.
    refresh: () => {},
    loadMemos: async () => false,
    reload: async () => {},
    loadMore: async () => {},
    // The composer belongs to a different concern; stubbing it keeps this file
    // about the search box only.
    renderComposer: () => element("div"),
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
    names.map(grab).join("\n") + "\nObject.assign(module.exports, { renderMain });",
    context
  );

  return {
    state: vm.runInContext("state", context),
    app,
    inputs,
    render: context.module.exports.renderMain,
  };
}

/**
 * The search box as it is mounted right now.
 *
 * Walking the live tree rather than scanning every input ever created is the
 * whole point: a build-per-repaint bug leaves the stale node behind in the
 * creation log, and reading that first entry would hide exactly the regression
 * these tests exist to catch.
 */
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

test("the search box keeps its text across a repaint", () => {
  const { state, app, render } = boot();
  state.token = "tok";
  state.user = { username: "zq" };
  state.memos = [{ id: 1, content: "牛奶", tags: [], created_at: "2026-12-08T00:00:00Z" }];
  state.busy = false;

  render();
  const box = searchBox(app);
  assert.ok(box, "renderMain must build a search box");

  // Typing only arms the debounce; state.query stays empty for 300ms.
  box.value = "牛奶";
  box.listeners.input[0]({ target: box });
  assert.strictEqual(state.query, "", "the search is debounced, not applied per keystroke");

  // Something else repaints before the debounce fires: an append finished.
  state.busy = true;
  render();
  const after = searchBox(app);

  assert.strictEqual(
    after.value,
    "牛奶",
    "a repaint must not erase the search text the user is still typing"
  );
  assert.ok(app, "the list must still be on screen");
});

test("the search box starts from the committed filter, not from nothing", () => {
  // A filter that is already applied has to be visible in the box, or the user
  // cannot see (or edit) what the list is currently answering to.
  const { state, app, render } = boot();
  state.token = "tok";
  state.user = { username: "zq" };
  state.query = "牛奶";
  state.memos = [];
  state.busy = false;

  render();
  assert.strictEqual(searchBox(app).value, "牛奶");
});

test("each repaint reuses one search box instead of building a new one", () => {
  // Rebuilding it is what loses the text; a stable node is what keeps it.
  const { state, app, render } = boot();
  state.token = "tok";
  state.user = { username: "zq" };
  state.memos = [];
  state.busy = false;

  render();
  const first = searchBox(app);
  render();
  render();

  assert.strictEqual(searchBox(app), first, "the search box must persist across repaints");
});
