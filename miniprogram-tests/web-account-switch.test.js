/**
 * One device, more than one account.
 *
 * The composer node is deliberately cached across re-renders so a keystroke
 * cannot be lost, but a cache that outlives the *session* hands the next
 * account on this device whatever the previous one was typing — and, worse,
 * keeps `editingId` pointing at a memo id that belongs to somebody else, so
 * the next save PUTs into the wrong person's memo.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const WEB = path.join(__dirname, "..", "memo_lite", "static", "app.js");
const source = fs.readFileSync(WEB, "utf8");

/** Extracts a named top-level binding: a one-line const/let, a const object, or a function. */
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
    this.hidden = false;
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
  Element.prototype.setAttribute = function () {};
  Element.prototype.replaceChildren = function () {
    this.children = [];
  };
  Element.prototype.focus = function () {};
  Element.prototype.scrollIntoView = function () {};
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

/**
 * Boots the real render/setToken/renderComposer chain against a stub DOM and a
 * backing localStorage, because the leak is precisely about state that survives
 * a re-render and a sign-out.
 */
function boot() {
  const dom = makeDom();
  const store = new Map();
  const root = dom.document.createElement("div");
  const context = {
    document: {
      createElement: dom.document.createElement,
      createTextNode: dom.document.createTextNode,
      getElementById: () => root,
      querySelector: () => null,
    },
    localStorage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => store.set(key, String(value)),
      removeItem: (key) => store.delete(key),
      _dump: () => Object.fromEntries(store),
    },
    console,
    module: { exports: {} },
    api: async () => ({ id: 1, username: "someone", content: "x", tags: [] }),
    loadMemos: async () => {},
    syncLimits: async () => {},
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
    "describeError",
    "formatTime",
    "extractTags",
    "TAG_MAX",
    "composerNode",
    "composerBox",
    "composerCount",
    "updateCount",
    "clearDraft",
    "readDraft",
    "writeDraft",
    "renderComposer",
    "renderAuth",
    "searchNode",
    "searchClearNode",
    "searchTimer",
    "dropSearch",
    "THEME_KEY",
    "applyTheme",
    "readTheme",
    "isDark",
    "insertTag",
    "renderQuickTags",
    "insertQuickTag",
    "composerQuick",
    "composerTags",
    "updateTagPreview",
    "renderMain",
    "render",
    "setToken",
    "dropComposer",
    // setToken() now hides a lingering confirmation toast on session change.
    "hideToast", "toastTimer",
    // renderComposer wires its save button and its Ctrl+Enter shortcut to
    // submitMemo, so that binding has to be in scope or the call throws and the
    // test would be watching an unrelated failure.
    "submitMemo",
    "startEdit",
    "cancelEdit",
    "api",
  ];
  vm.runInContext(
    names
      .map(grab)
      .join("\n") +
      "\nObject.assign(module.exports, {" +
      " render, renderMain, renderAuth, setToken, state, writeDraft," +
      " __box: () => composerBox, __node: () => composerNode," +
      " __search: () => searchNode });",
    context
  );
  const exports_ = context.module.exports;
  return {
    exports: exports_,
    state: vm.runInContext("state", context),
    store,
    dom,
  };
}

test("a signed-out user's unsaved text is not what the next account sees", () => {
  const { exports, state, store } = boot();

  // Account A signs in and starts typing something private.
  state.token = "token-a";
  store.set("memo_lite_token", "token-a");
  exports.render();
  const boxA = exports.__box();
  assert.ok(boxA, "signing in must build the composer");
  boxA.value = "A 的私密草稿";
  exports.writeDraft(boxA.value);
  assert.ok(store.has("memo_lite_draft"), "the draft has to be persisted first");

  // A signs out.
  exports.setToken("");

  // Account B signs in on the same device.
  state.token = "token-b";
  store.set("memo_lite_token", "token-b");
  exports.render();

  const boxB = exports.__box();
  assert.ok(boxB, "the next account must get a composer");
  assert.notStrictEqual(
    boxB.value,
    "A 的私密草稿",
    "account B was shown account A's unsaved memo"
  );
  assert.strictEqual(
    JSON.parse(store.get("memo_lite_draft") || '{"content":""}').content,
    "",
    "a signed-out draft must not be waiting in storage for the next account"
  );
});

test("signing out leaves the composer bound to nothing to amend", () => {
  const { exports, state } = boot();

  state.token = "token-a";
  exports.render();
  // A is mid-edit on memo 42.
  state.editingId = 42;

  exports.setToken("");

  assert.strictEqual(
    state.editingId,
    0,
    "a stale editingId makes the next save PUT into somebody else's memo"
  );
});

test("the composer node is rebuilt for a new session, not reused from the last", () => {
  const { exports, state } = boot();

  state.token = "token-a";
  exports.render();
  const nodeA = exports.__node();
  const boxA = exports.__box();
  assert.ok(nodeA && boxA);

  exports.setToken("");
  state.token = "token-b";
  exports.render();

  assert.notStrictEqual(
    exports.__node(),
    nodeA,
    "the cached composer carried over from the previous account"
  );
  assert.notStrictEqual(
    exports.__box(),
    boxA,
    "the cached textarea carried over from the previous account"
  );
});

test("a signed-out user's search is not what the next account sees", () => {
  // The search field is cached across re-renders so a debounced query survives
  // a repaint, and a cache that outlives the session would hand the next
  // account on this device the previous one's query — while state.query still
  // read as empty, so the box and the list would disagree about the filter.
  const { exports, state } = boot();

  state.token = "token-a";
  exports.render();
  const boxA = exports.__search();
  assert.ok(boxA, "signing in must build a search field");
  boxA.value = "A 的私密搜索";
  state.query = "A 的私密搜索";
  state.activeTag = "私密";

  exports.setToken("");

  state.token = "token-b";
  exports.render();

  const boxB = exports.__search();
  assert.ok(boxB, "the next account must get a search field");
  assert.strictEqual(
    boxB.value,
    "",
    "account B was shown account A's search query"
  );
  assert.strictEqual(state.query, "", "the filter must end with the session");
  assert.strictEqual(state.activeTag, "", "the tag filter must end with the session");
});

test("signing out closes a search load that had not fired yet", async () => {
  // A debounce armed for account A must not fire after A has signed out: it
  // would commit A's query to the state of whichever account signed in next.
  // The assertion has to outlive the debounce, or it passes no matter what.
  const { exports, state } = boot();
  state.token = "token-a";
  exports.render();

  const boxA = exports.__search();
  boxA.value = "还在输入";
  boxA.listeners.input[0]({ target: boxA });

  exports.setToken("");
  state.token = "token-b";

  // Longer than the bundle's 300ms debounce, so a timer left armed would fire.
  await new Promise((resolve) => setTimeout(resolve, 400));

  assert.strictEqual(
    state.query,
    "",
    "a signed-out search must never reach the query the next account loads"
  );
  assert.strictEqual(state.cursor, 0, "and it must not page the next account forward");
});
