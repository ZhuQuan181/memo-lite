/**
 * The composer is one box for two jobs: writing a new memo and amending an
 * existing one. Tapping 编辑 on another row while the first one has unsaved
 * amendments overwrites the box, and the text that was being amended is then
 * gone with no way back.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const vm = require("vm");
const path = require("path");

const SRC = path.join(__dirname, "..", "memo_lite", "static", "app.js");

function makeEl(tag) {
  this.tagName = String(tag).toUpperCase();
  this.className = "";
  this.children = [];
  this.listeners = {};
  this.value = "";
  this.textContent = "";
  this.hidden = false;
  this.disabled = false;
  this.style = {};
  this.nodeType = 1;
}

makeEl.prototype.addEventListener = function (name, handler) {
  (this.listeners[name] = this.listeners[name] || []).push(handler);
};

makeEl.prototype.append = function (...kids) {
  this.children.push(...kids);
};

makeEl.prototype.setAttribute = function () {};
makeEl.prototype.replaceChildren = function () {
  this.children = [];
};
makeEl.prototype.focus = function () {};
makeEl.prototype.scrollIntoView = function () {};

/** Walks the tree for the nth textarea, which is the composer box. */
function textareas(root) {
  const found = [];
  (function walk(node) {
    if (!node || node.nodeType !== 1) return;
    if (node.tagName === "TEXTAREA") found.push(node);
    (node.children || []).forEach(walk);
  })(root);
  return found;
}

/** Boots the bundle against a two-memo account and returns its handles. */
async function bootApp(memos, confirmResult) {
  const root = new makeEl("div");
  const store = new Map();
  const asks = [];
  const ctx = {
    console,
    document: {
      createElement: (tag) => new makeEl(tag),
      createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
      getElementById: () => root,
      querySelector: () => null,
      body: { appendChild: (node) => root.children.push(node) },
      documentElement: { setAttribute() {}, removeAttribute() {} },
    },
    localStorage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => store.set(key, String(value)),
      removeItem: (key) => store.delete(key),
    },
    fetch: async (url, options) => {
      if (url === "/api/me") {
        return { status: 200, ok: true, json: async () => ({ id: 1, username: "alice" }) };
      }
      if (url === "/api/limits") {
        return { status: 200, ok: true, json: async () => ({ max_content: 5000, max_tags: 10 }) };
      }
      if (!options || !options.method) {
        return { status: 200, ok: true, json: async () => memos };
      }
      if (options.method === "PUT") {
        const body = JSON.parse(options.body);
        const id = Number(String(url).split("/").pop());
        const memo = memos.find((m) => m.id === id);
        if (memo) {
          memo.content = body.content;
          memo.tags = body.tags;
        }
        asks.push({ id, content: body.content });
        return { status: 200, ok: true, json: async () => memo };
      }
      return { status: 200, ok: true, json: async () => ({}) };
    },
    confirm: (message) => {
      asks.push({ confirm: message });
      return confirmResult;
    },
    setTimeout,
    clearTimeout,
    URLSearchParams,
    Number,
    String,
    Array,
    Object,
    JSON,
    Promise,
    Boolean,
    Math,
    Date,
    module: { exports: {} },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(SRC, "utf8"), ctx);
  // boot() runs at load and needs the token in place before it paints.
  vm.runInContext('state.token = "tok"; render();', ctx);
  await vm.runInContext("refresh()", ctx);
  await new Promise((r) => setTimeout(r, 20));
  return { ctx, root, store, asks, memos };
}

test("switching the edit target asks before dropping unsaved amendments", async () => {
  const memos = [
    { id: 1, content: "first memo", tags: [], created_at: "2024-01-01T00:00:00Z" },
    { id: 2, content: "second memo", tags: [], created_at: "2024-01-02T00:00:00Z" },
  ];
  const { ctx, root, asks } = await bootApp(memos, true);

  vm.runInContext("startEdit(1)", ctx);
  const box = textareas(root).pop();
  box.value = "amended first memo";

  // Tap 编辑 on the other row mid-edit.
  vm.runInContext("startEdit(2)", ctx);
  await new Promise((r) => setTimeout(r, 20));

  assert.ok(
    asks.some((a) => a.confirm !== undefined),
    "switching away from an amended memo never warned the user"
  );
});

test("declining the warning keeps the memo being amended on screen", async () => {
  const memos = [
    { id: 1, content: "first memo", tags: [], created_at: "2024-01-01T00:00:00Z" },
    { id: 2, content: "second memo", tags: [], created_at: "2024-01-02T00:00:00Z" },
  ];
  const { ctx, root } = await bootApp(memos, false);

  vm.runInContext("startEdit(1)", ctx);
  const box = textareas(root).pop();
  box.value = "amended first memo";

  vm.runInContext("startEdit(2)", ctx);
  await new Promise((r) => setTimeout(r, 20));

  assert.strictEqual(vm.runInContext("state.editingId", ctx), 1, "the edit target moved anyway");
  assert.strictEqual(box.value, "amended first memo", "the composer lost the amendments");
});

test("confirming the warning switches and drops the amendment", async () => {
  // The dialog says the amendment will be given up, so confirming has to do
  // exactly that: the old text is discarded and the new memo takes the box.
  // Keeping the work is 保存修改, a different button.
  const memos = [
    { id: 1, content: "first memo", tags: [], created_at: "2024-01-01T00:00:00Z" },
    { id: 2, content: "second memo", tags: [], created_at: "2024-01-02T00:00:00Z" },
  ];
  const { ctx, root, memos: server } = await bootApp(memos, true);

  vm.runInContext("startEdit(1)", ctx);
  const box = textareas(root).pop();
  box.value = "amended first memo";

  vm.runInContext("startEdit(2)", ctx);
  await new Promise((r) => setTimeout(r, 40));

  assert.strictEqual(vm.runInContext("state.editingId", ctx), 2, "the switch did not happen");
  assert.strictEqual(
    server[0].content,
    "first memo",
    "confirming gave the amendment up, so it must not have been written"
  );
  assert.strictEqual(textareas(root).pop().value, "second memo", "the new memo was not loaded");
});

test("switching to the memo already being edited changes nothing", async () => {
  const memos = [
    { id: 1, content: "first memo", tags: [], created_at: "2024-01-01T00:00:00Z" },
    { id: 2, content: "second memo", tags: [], created_at: "2024-01-02T00:00:00Z" },
  ];
  const { ctx, root, asks } = await bootApp(memos, false);

  vm.runInContext("startEdit(1)", ctx);
  const box = textareas(root).pop();
  box.value = "amended first memo";

  vm.runInContext("startEdit(1)", ctx);
  await new Promise((r) => setTimeout(r, 20));

  assert.ok(
    !asks.some((a) => a.confirm !== undefined),
    "re-tapping the same row should not be treated as a switch"
  );
  assert.strictEqual(box.value, "amended first memo", "the composer was reset for no reason");
});

test("switching from an untouched edit does not warn", async () => {
  // The warning is about losing typed amendments; an edit nobody has touched
  // holds nothing worth asking about.
  const memos = [
    { id: 1, content: "first memo", tags: [], created_at: "2024-01-01T00:00:00Z" },
    { id: 2, content: "second memo", tags: [], created_at: "2024-01-02T00:00:00Z" },
  ];
  const { ctx, root, asks } = await bootApp(memos, false);

  vm.runInContext("startEdit(1)", ctx);
  const box = textareas(root).pop();
  // Deliberately no typing here.

  vm.runInContext("startEdit(2)", ctx);
  await new Promise((r) => setTimeout(r, 20));

  assert.ok(
    !asks.some((a) => a.confirm !== undefined),
    "an untouched edit was warned about"
  );
  assert.strictEqual(vm.runInContext("state.editingId", ctx), 2, "the switch did not happen");
  assert.strictEqual(box.value, "second memo");
});

test("cancelling the edit after an amendment leaves nothing behind", async () => {
  // The warning must not become a new trap: 取消编辑 is still the way out, and
  // it has to discard without asking.
  const memos = [
    { id: 1, content: "first memo", tags: [], created_at: "2024-01-01T00:00:00Z" },
  ];
  const { ctx, root, asks } = await bootApp(memos, false);

  vm.runInContext("startEdit(1)", ctx);
  const box = textareas(root).pop();
  box.value = "amended first memo";

  vm.runInContext("cancelEdit()", ctx);
  await new Promise((r) => setTimeout(r, 20));

  assert.strictEqual(vm.runInContext("state.editingId", ctx), 0);
  assert.ok(
    !asks.some((a) => a.confirm !== undefined),
    "cancelling an edit should not ask for confirmation"
  );
  assert.strictEqual(box.value, "");
});
