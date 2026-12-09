/**
 * The web front end reads a memo's earlier versions and restores one. The panel
 * is opened on demand and every restore is a POST to the server, which snapshots
 * the current state first — so these checks drive the real openHistory /
 * restoreRevision / renderHistory against a stub DOM and a stubbed api().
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
    this.disabled = false;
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
  return {
    document: {
      createElement: (tag) => new Element(tag),
      createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
    },
  };
}

/**
 * Boots the history functions with a scripted api(). `routes` maps a method +
 * pathname to the value to resolve with, or an Error to reject with.
 */
function boot(routes) {
  const dom = makeDom();
  const calls = [];
  const state = { token: "t", error: "", memos: [], activeTag: "", history: { memoId: 0, revisions: [], busy: false } };
  const renders = [];
  const context = {
    document: dom.document,
    console,
    module: { exports: {} },
    state,
    setTimeout,
    render: () => renders.push(state.history),
    refresh: async () => renders.push("refresh"),
    api: async (url, options) => {
      const method = (options && options.method) || "GET";
      const key = method + " " + new URL(url, "http://srv").pathname;
      calls.push({ method, url });
      const result = routes ? routes[key] : undefined;
      if (result instanceof Error) throw result;
      return result;
    },
  };
  context.window = context;
  vm.createContext(context);
  const names = ["el", "TAG_MAX", "splitQuery", "matchesFilter", "formatTime", "openHistory", "closeHistory", "restoreRevision", "applyRestore", "renderHistory",
    "effectiveTags",
    "splitTagInput",
    "renderManualTags",
    "commitTagInput",
    "removeManualTag",
    "composerTagInput",
    "composerManualTags",];
  vm.runInContext(
    names.map(grab).join("\n") +
      "\nObject.assign(module.exports, { openHistory, closeHistory, restoreRevision, renderHistory });",
    context
  );
  return { exports: context.module.exports, calls, state, renders };
}

/** Collects the text under a node, following el()'s text-node children. */
function textOf(node) {
  let out = "";
  const walk = (n) => {
    if (n.nodeType === 3) out += n.textContent;
    if (n.children) n.children.forEach(walk);
  };
  if (node) walk(node);
  return out;
}

test("openHistory fetches the revisions and fills the panel state", async () => {
  const revisions = [{ id: 5, content: "old", tags: ["a"], saved_at: "2026-01-01" }];
  const { exports, calls, state } = boot({
    "GET /api/memos/3/revisions": revisions,
  });
  await exports.openHistory(3);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].method, "GET");
  assert.match(calls[0].url, /\/api\/memos\/3\/revisions$/);
  assert.strictEqual(state.history.memoId, 3);
  assert.strictEqual(state.history.revisions.length, 1);
  assert.strictEqual(state.history.busy, false);
});

test("a failed history read leaves the panel open with no rows and shows the error", async () => {
  const { exports, state } = boot({
    "GET /api/memos/3/revisions": new Error("boom"),
  });
  await exports.openHistory(3);
  assert.strictEqual(state.history.memoId, 3);
  assert.strictEqual(state.history.revisions.length, 0);
  assert.strictEqual(state.history.busy, false);
  assert.strictEqual(state.error, "boom");
});

test("closeHistory clears the panel", () => {
  const { exports, state } = boot();
  state.history = { memoId: 3, revisions: [{ id: 1 }], busy: false };
  exports.closeHistory();
  assert.strictEqual(state.history.memoId, 0);
  assert.strictEqual(state.history.revisions.length, 0);
});

test("renderHistory says so when there are no earlier versions", () => {
  const { exports, state } = boot();
  state.history = { memoId: 3, revisions: [], busy: false };
  const panel = exports.renderHistory();
  assert.match(textOf(panel), /还没有历史版本/);
});

test("renderHistory lists each earlier version with a restore button", () => {
  const { exports, state } = boot();
  state.history = {
    memoId: 3,
    busy: false,
    revisions: [
      { id: 9, content: "second", tags: ["x"], saved_at: "2026-02-02" },
      { id: 8, content: "first", tags: [], saved_at: "2026-01-01" },
    ],
  };
  const panel = exports.renderHistory();
  const text = textOf(panel);
  assert.match(text, /second/);
  assert.match(text, /first/);
  assert.match(text, /恢复/);
  // Both rows carry a restore button wired to restoreRevision(3, id).
  const buttons = [];
  const walk = (n) => {
    if (n.tagName === "BUTTON" && n.listeners.click) buttons.push(n);
    if (n.children) n.children.forEach(walk);
  };
  walk(panel);
  assert.ok(buttons.length >= 2, "each version has a restore control");
});

test("restoreRevision POSTs, re-reads the panel, and patches the row in place", async () => {
  const { exports, state, calls } = boot({
    "POST /api/memos/3/restore/9": { id: 3, content: "最早", tags: ["x"], updated_at: "2026-12-08T10:00:00" },
    "GET /api/memos/3/revisions": [{ id: 10, content: "current", tags: [] }],
  });
  state.history = { memoId: 3, revisions: [{ id: 9 }], busy: false };
  state.memos = [{ id: 3, content: "现在", tags: [], updated_at: "" }];
  await exports.restoreRevision(3, 9);
  const post = calls.find((c) => c.method === "POST");
  assert.ok(post, "a restore is a POST");
  assert.match(post.url, /\/api\/memos\/3\/restore\/9$/);
  // The panel is re-read so the just-displaced version shows up.
  const readBack = calls.filter((c) => /\/revisions$/.test(c.url));
  assert.ok(readBack.length >= 1, "the panel was re-read");
  // The row is patched in place, not reloaded: the paging window is untouched.
  const row = state.memos.find((r) => r.id === 3);
  assert.strictEqual(row.content, "最早", "the restored content is on the row");
  assert.strictEqual(state.memos.length, 1, "the window kept its single row");
});

test("a refused restore keeps the panel open and shows the error", async () => {
  const { exports, state } = boot({
    "POST /api/memos/3/restore/9": new Error("boom"),
  });
  state.history = { memoId: 3, revisions: [{ id: 9 }], busy: false };
  await exports.restoreRevision(3, 9);
  assert.strictEqual(state.history.memoId, 3, "the panel stays open on failure");
  assert.strictEqual(state.history.busy, false);
  assert.strictEqual(state.error, "boom");
});
