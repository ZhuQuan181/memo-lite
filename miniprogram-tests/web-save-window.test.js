/**
 * Saving a memo has to re-read the window from the top.
 *
 * A new memo sorts to the newest, so the list the user was looking at no longer
 * describes the list — submitMemo() rewinds state.cursor to 0 for that reason.
 * But reload() re-reads whatever cursor is in state at the moment the request
 * is built, and the rewind only happens in refresh(). Saving deep in the list
 * therefore fetched page two of the new list and put it on screen, so the memo
 * the user just wrote never appeared.
 *
 * An edit is the opposite case and gets the opposite fix: it changes no
 * ordering, so it patches the one row the API returned into the list it is
 * already showing and re-reads nothing.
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

/**
 * Boots the composer and the paging code against a store that pages the way the
 * API does — newest row first, `cursor` naming the oldest id already seen — so a
 * wrong cursor shows up as the wrong rows rather than as a missing request.
 */
function boot(total) {
  const calls = [];
  const rows = Array.from({ length: total }, (_, index) => ({
    id: total - index,
    content: "old " + (total - index),
    tags: [],
    created_at: "2026-01-01T00:00:00Z",
  }));
  const context = {
    document: {
      createElement: (tag) => new Element(tag),
      createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
      getElementById: () => new Element("div"),
      querySelector: () => null,
    },
    localStorage: { getItem: () => "", setItem() {}, removeItem() {} },
    console,
    module: { exports: {} },
    api: async (url, options = {}) => {
      const method = (options.method || "GET").toUpperCase();
      calls.push({ method, url });
      if (method === "POST") {
        // A new memo is the newest row, exactly as the server orders it.
        const content = JSON.parse(options.body).content;
        rows.unshift({ id: 999, content, tags: [], created_at: "2026-12-08T00:00:00Z" });
        return rows[0];
      }
      if (method === "PUT") {
        // The API answers an edit with the row it just wrote, which is what a
        // client can patch into the list without re-reading anything.
        const editedId = Number(url.split("/").pop());
        const content = JSON.parse(options.body).content;
        const row = rows.find((candidate) => candidate.id === editedId);
        if (row) row.content = content;
        return row;
      }
      if (url === "/api/tags") return [];
      const params = new URLSearchParams(url.split("?")[1] || "");
      const limit = Number(params.get("limit") || 50);
      const cursor = Number(params.get("cursor") || 0);
      const above = cursor > 0 ? rows.filter((row) => row.id < cursor) : rows;
      return above.slice(0, limit);
    },
    render: () => {},
    renderAuth: () => {},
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
    "describeError",
    "formatTime",
    "extractTags",
    "TAG_MAX",
    "validateContent",
    "composerNode",
    "composerBox",
    "composerErrNode",
    "composerSave",
    "composerCancel",
    "composerHint",
    "composerCount",
    "updateCount",
    "searchNode",
    "searchTimer",
    "clearDraft",
    "readDraft",
    "writeDraft",
    "dropComposer",
    "dropSearch",
    "loadMemos",
    "refresh",
    "reload",
    "loadMore",
    "submitMemo",
    "startEdit",
    "cancelEdit",
    "renderComposer",
    "insertTag",
    "renderQuickTags",
    "insertQuickTag",
    "composerQuick",
    "composerTags",
    "updateTagPreview",
  ];
  vm.runInContext(
    names
      .map(grab)
      .join("\n") +
      "\nObject.assign(module.exports, {" +
      " state, refresh, loadMore, submitMemo," +
      " __bindComposer: function (node) { composerBox = node; }," +
      " __composerKeydown: function () {" +
      "   composerNode = null; composerBox = null;" +
      "   renderComposer();" +
      "   var handler = composerBox.listeners && composerBox.listeners.keydown;" +
      "   return handler ? handler[0] : null;" +
      " } });",
    context
  );

  return {
    exports: context.module.exports,
    state: vm.runInContext("state", context),
    calls,
  };
}

test("saving a new memo shows it, even from deep in the list", async () => {
  const { exports, state, calls } = boot(120);
  state.token = "tok";
  await exports.refresh();
  await exports.loadMore();
  assert.strictEqual(state.memos.length, 100, "setup: two pages on screen");
  // Ids run 120 down to 1, so page two ends at 21 and that is the window.
  assert.strictEqual(state.cursor, 21);

  // Bound through the exported setter so the real submitMemo runs.
  const composerBox = { value: "BRAND NEW" };
  exports.__bindComposer(composerBox);

  await exports.submitMemo();

  assert.strictEqual(state.memos.length, 50, "one page comes back");
  // "Rewound to the top" is not cursor === 0 under a cursor window: the read
  // asks for nothing, and the window then names the oldest row now on screen.
  assert.strictEqual(
    state.cursor,
    state.memos[state.memos.length - 1].id,
    "the window must describe the rows actually on screen"
  );
  assert.strictEqual(
    state.memos[0].content,
    "BRAND NEW",
    "the memo the user just wrote has to be the first thing they see"
  );
  const lastRead = calls.filter((call) => call.method === "GET").pop();
  assert.ok(
    !/[?&]cursor=/.test(lastRead.url),
    "the re-read must start at the top: " + lastRead.url
  );
});

test("saving an edit does not lose the window the user was reading", async () => {
  // The other half: an edit amends one row and changes no ordering, so the
  // window the user scrolled to is still the window they want.
  const { exports, state, calls } = boot(120);
  state.token = "tok";
  await exports.refresh();
  await exports.loadMore();
  state.editingId = 70;

  const composerBox = { value: "amended" };
  exports.__bindComposer(composerBox);

  await exports.submitMemo();

  assert.strictEqual(state.cursor, 21, "an edit keeps the window");
  assert.ok(
    calls.some((call) => call.method === "PUT"),
    "an edit must PUT, not POST a duplicate"
  );
  // An edit must not re-read at all. Re-reading with a cursor means asking for
  // "the page below the oldest row on screen" — the *next* page — so the rows
  // the user was reading would be replaced by ones further down the list.
  assert.strictEqual(
    calls.filter((call) => call.method === "GET").length,
    3,
    "an edit re-read the list it was already holding: " + JSON.stringify(calls)
  );
  assert.deepStrictEqual(
    state.memos.map((row) => row.id),
    Array.from({ length: 100 }, (_, index) => 120 - index),
    "the window was reshuffled by an edit"
  );
  const edited = state.memos.find((row) => row.id === 70);
  assert.strictEqual(edited.content, "amended", "the edited row was not patched in place");
});

test("Escape backs out of an edit, matching the cancel button", () => {
  const { exports, state } = boot(10);
  state.token = "tok";
  state.editingId = 42;
  const keydown = exports.__composerKeydown();
  assert.ok(keydown, "the composer wires a keydown handler");
  keydown({ key: "Escape" });
  assert.strictEqual(state.editingId, 0, "Escape abandons the edit");
});

test("Escape while writing a new memo leaves the composer alone", () => {
  const { exports, state } = boot(10);
  state.token = "tok";
  state.editingId = 0;
  const keydown = exports.__composerKeydown();
  keydown({ key: "Escape" });
  // A fresh note has no server state to return to, so Escape must not clear it.
  assert.strictEqual(state.editingId, 0);
});
