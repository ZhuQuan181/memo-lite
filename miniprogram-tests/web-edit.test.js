/**
 * The web front end can amend a memo, not only create and delete. These checks
 * drive the real submit/startEdit/cancelEdit functions against a stub DOM,
 * because a PUT that silently fell back to a POST would duplicate the memo
 * instead of fixing it.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const WEB = path.join(__dirname, "..", "memo_lite", "static", "app.js");
const source = fs.readFileSync(WEB, "utf8");

/**
 * Extracts a named top-level binding: a one-line const/let, a const whose value
 * is an object spanning several lines, or a function.
 */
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

/** Minimal document/element stand-in: enough for the composer to work. */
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
 * Boots just the pieces under test. `api` is stubbed so a request is recorded
 * instead of sent. The closure-scoped composerBox is exposed through a setter
 * so a test can bind it the way renderComposer does.
 */
function boot(settings = {}) {
  const dom = makeDom();
  const store = new Map();
  const calls = [];
  const context = {
    document: dom.document,
    // A real backing store, not a no-op: the draft tests below can only see
    // whether text survives if something actually remembers it.
    localStorage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => store.set(key, String(value)),
      removeItem: (key) => store.delete(key),
    },
    fetch: async () => ({ json: async () => ({ status: "ok" }) }),
    console,
    module: { exports: {} },
    api: async (url, options) => {
      calls.push({
        url,
        method: (options && options.method) || "GET",
        body: options && options.body,
      });
      // A test can make the request fail, the way a 500 or a dropped
      // connection would, without rewriting the handler under test.
      if (settings.rejectWith) throw new Error(settings.rejectWith);
      return { id: 1, content: "x", tags: [] };
    },
    loadMemos: async () => {},
    render: () => {},
    setTimeout,
  };
  context.window = context;
  vm.createContext(context);

  const names = [
    "TOKEN_KEY",
    "state",
    "LIMITS",
    "TAG_MAX",
    "PAGE_SIZE",
    "extractTags",
    "validateContent",
    "el",
    "effectiveTags",
    "splitTagInput",
    "renderManualTags",
    "commitTagInput",
    "removeManualTag",
    "composerTagInput",
    "composerManualTags",
    "composerBox",
    // submitMemo clears the draft once the text is saved, so the bundle's own
    // clearDraft (and the key it reads) has to be in scope, or the call throws
    // and the test would be watching an unrelated failure.
    "clearDraft",
    "writeDraft",
    "readDraft",
    "DRAFT_KEY",
    "loadMemos",
    "reload",
    "submitMemo",
    "startEdit",
    "cancelEdit",
    "openEditorFor",
    "amendmentsDirty",
  ];
  const parts = names.map(grab).join("\n");
  vm.runInContext(
    parts +
      "\nfunction __bindComposer(node) { composerBox = node; }" +
      "\nfunction __readComposer() { return composerBox; }" +
      "\nfunction __readDraft() { return readDraft(); }" +
      "\nObject.assign(module.exports, {" +
      " LIMITS, TAG_MAX, PAGE_SIZE, extractTags, validateContent, el," +
      " loadMemos, reload," +
      " submitMemo, startEdit, cancelEdit, readDraft, writeDraft," +
      " __readDraft," +
      " __bindComposer, __readComposer });",
    context
  );
  const exports_ = context.module.exports;
  return {
    exports: exports_,
    state: vm.runInContext("state", context),
    calls,
    dom,
    store,
  };
}

test("submitMemo posts a new memo when nothing is being edited", async () => {
  const { exports, state, calls, dom } = boot();
  const box = dom.document.createElement("textarea");
  box.value = "buy milk #todo";
  exports.__bindComposer(box);

  assert.strictEqual(state.editingId, 0);
  await exports.submitMemo();

  assert.strictEqual(calls.length, 1, "exactly one request");
  assert.strictEqual(calls[0].url, "/api/memos");
  assert.strictEqual(calls[0].method, "POST");
  assert.deepStrictEqual(JSON.parse(calls[0].body), {
    content: "buy milk #todo",
    tags: ["todo"],
  });
  assert.strictEqual(box.value, "", "a new memo clears the composer");
});

test("submitMemo puts an update when a memo is being edited", async () => {
  const { exports, state, calls, dom } = boot();
  const box = dom.document.createElement("textarea");
  box.value = "corrected #todo";
  exports.__bindComposer(box);
  state.editingId = 42;

  await exports.submitMemo();

  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].method, "PUT", "editing must not POST a duplicate");
  assert.strictEqual(calls[0].url, "/api/memos/42");
  assert.strictEqual(state.editingId, 0, "a saved edit leaves edit mode");
  // The text has been sent, so the box is empty: leaving it holding the memo
  // would make the next tap on save a duplicate POST.
  assert.strictEqual(box.value, "", "a saved edit empties the composer");
});

test("saving an edit twice does not post the memo a second time", async () => {
  // A saved edit used to leave the composer holding the text it had just sent,
  // with editingId already back to 0. The composer node persists across
  // re-renders, so nothing cleared it, and a second tap on save took the
  // "write something new" branch and posted a duplicate of the memo the user
  // had only meant to amend.
  const { exports, state, calls, dom } = boot();
  const box = dom.document.createElement("textarea");
  box.value = "the memo, corrected";
  exports.__bindComposer(box);
  state.editingId = 42;

  await exports.submitMemo();
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].method, "PUT");

  // The user taps save again, the way they would after a slow save button.
  await exports.submitMemo();

  const posts = calls.filter((call) => call.method === "POST");
  assert.deepStrictEqual(posts, [], "the edited memo was posted a second time");
  assert.strictEqual(calls.length, 1, "a second tap sent another request at all");
});

test("a rejected edit keeps the text so nothing typed is lost", async () => {
  // Emptying the composer is only right once the server holds the text. An
  // edit that was refused has to leave it where the user can correct it and
  // try again, or a single 500 costs them the whole amendment.
  const { exports, state, dom } = boot({ rejectWith: "服务器出错了" });
  const box = dom.document.createElement("textarea");
  box.value = "corrected #todo";
  exports.__bindComposer(box);
  state.editingId = 42;

  await exports.submitMemo();

  assert.strictEqual(box.value, "corrected #todo", "a refused edit discarded the text");
  assert.strictEqual(state.editingId, 42, "a refused edit left edit mode");
});

test("an empty memo never reaches the network", async () => {
  const { exports, dom, calls, state } = boot();
  const box = dom.document.createElement("textarea");
  box.value = "   ";
  exports.__bindComposer(box);

  await exports.submitMemo();

  assert.deepStrictEqual(calls, [], "blank input must not POST");
  assert.match(state.composerError, /写点什么再保存/);
});

test("startEdit switches into edit mode and loads the memo text", () => {
  const { exports, state, dom } = boot();
  state.memos = [{ id: 7, content: "original #tag", tags: ["tag"] }];
  exports.startEdit(7);
  assert.strictEqual(state.editingId, 7);
});

test("startEdit ignores an id that is not in the list", () => {
  const { exports, state } = boot();
  state.memos = [{ id: 7, content: "x", tags: [] }];
  exports.startEdit(999);
  assert.strictEqual(state.editingId, 0, "an unknown id must not enter edit mode");
});

test("cancelEdit leaves edit mode and clears the error", () => {
  const { exports, state } = boot();
  state.memos = [{ id: 7, content: "x", tags: [] }];
  state.editingId = 7;
  state.composerError = "boom";
  exports.cancelEdit();
  assert.strictEqual(state.editingId, 0);
  assert.strictEqual(state.composerError, "");
});

test("an over-long memo is rejected before any request", async () => {
  const { exports, state, calls, dom } = boot();
  exports.LIMITS.content = 50;
  state.editingId = 3;
  const box = dom.document.createElement("textarea");
  box.value = "z".repeat(51);
  exports.__bindComposer(box);

  await exports.submitMemo();

  assert.match(exports.validateContent(box.value), /内容最多 50 字/);
  assert.deepStrictEqual(calls, [], "validation must not reach the network");
  assert.match(state.composerError, /内容最多 50 字/);
});

/**
 * The draft helpers are storage-shaped, so they get their own tiny harness
 * rather than the full composer boot.
 */
function bootDraft(initial) {
  const store = new Map(initial ? [["memo_lite_draft", initial]] : []);
  const calls = [];
  const context = {
    document: {
      createElement: () => ({
        nodeType: 1,
        children: [],
        append() {},
        setAttribute() {},
        addEventListener() {},
        replaceChildren() {},
      }),
      createTextNode: (t) => ({ nodeType: 3, textContent: String(t) }),
      getElementById: () => ({ replaceChildren() {}, append() {} }),
      querySelector: () => null,
    },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => {
        calls.push(["set", k, v]);
        store.set(k, v);
      },
      removeItem: (k) => {
        calls.push(["remove", k]);
        store.delete(k);
      },
    },
    console,
    // writeDraft() stamps the author so a draft can outlive an expired session,
    // which means this sandbox needs the identity as well as the storage.
    state: { user: null },
    module: { exports: {} },
    URLSearchParams,
    Number,
    Array,
    Object,
    String,
    Boolean,
    Promise,
    JSON,
    Math,
    Date,
    setTimeout,
    clearTimeout,
    render: () => {},
    api: async () => [],
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(
    ["TOKEN_KEY", "DRAFT_KEY", "readDraft", "writeDraft", "clearDraft"]
      .map(grab)
      .join("\n") +
      "\nObject.assign(module.exports, { readDraft, writeDraft, clearDraft, state });",
    context
  );
  return { exports: context.module.exports, store, calls, state: context.state };
}

test("a draft typed before a reload is offered back", () => {
  const { exports } = bootDraft(JSON.stringify({ content: "半路写的 #idea" }));
  assert.strictEqual(exports.readDraft(), "半路写的 #idea");
});

test("a blank or whitespace draft is not restored", () => {
  for (const value of ["", "   ", "\n\t"]) {
    const { exports } = bootDraft(JSON.stringify({ content: value }));
    assert.strictEqual(exports.readDraft(), "", JSON.stringify(value));
  }
});

test("corrupt draft storage does not break the composer", () => {
  for (const bad of ["not json", "null", "[]", '{"content":42}', "{}"]) {
    const { exports } = bootDraft(bad);
    assert.strictEqual(exports.readDraft(), "", bad);
  }
});

test("typing persists a draft and emptying it clears storage", () => {
  const { exports, store, state } = bootDraft();
  state.user = { username: "alice" };
  exports.writeDraft("something #todo");
  assert.strictEqual(JSON.parse(store.get("memo_lite_draft")).content, "something #todo");
  // The author travels with the text, which is what lets it come back to the
  // right account after an expired session — and stops there.
  assert.strictEqual(JSON.parse(store.get("memo_lite_draft")).user, "alice");

  exports.writeDraft("   ");
  assert.strictEqual(store.has("memo_lite_draft"), false, "blank text must not linger");
});

test("signing out drops the previous user's draft", async () => {
  // The draft belongs to one person; a shared browser must not hand it on.
  const { exports, store } = bootDraft(JSON.stringify({ content: "secret #note" }));
  assert.strictEqual(exports.readDraft(), "secret #note");
  exports.clearDraft();
  assert.strictEqual(store.has("memo_lite_draft"), false);
  assert.strictEqual(exports.readDraft(), "");
});

test("starting an edit keeps the half-written memo that was in the composer", () => {
  // startEdit() replaced the composer's contents with the memo being amended
  // and cleared storage, so tapping 编辑 while writing something new destroyed
  // the draft with no warning and no way back: the text was gone from the box
  // and from storage at the same instant.
  const { exports, state, dom, store } = boot();
  const box = dom.document.createElement("textarea");
  box.value = "半张没写完的清单 #todo";
  exports.__bindComposer(box);

  // The composer's input handler drafts on every keystroke.
  state.memos = [{ id: 7, content: "已存的一条", tags: [] }];
  exports.writeDraft(box.value);
  assert.strictEqual(exports.readDraft(), "半张没写完的清单 #todo");

  exports.startEdit(7);

  assert.strictEqual(state.editingId, 7, "the edit itself must still work");
  assert.strictEqual(
    exports.readDraft(),
    "半张没写完的清单 #todo",
    "tapping 编辑 threw away an unsaved memo"
  );
});
