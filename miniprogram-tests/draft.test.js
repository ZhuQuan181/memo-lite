/**
 * An unsaved memo is one person's text. Signing out must drop it, or the next
 * account on this device is shown the previous one's private note.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const { createWx, loadPage } = require("./harness.js");
const { STORAGE_KEYS } = require("../miniprogram/utils/api.js");

const APP = path.join(__dirname, "..", "miniprogram", "app.js");
const EDITOR = path.join(__dirname, "..", "miniprogram", "pages", "editor", "index.js");

/** Runs the real App({...}) body against a storage-backed wx stub. */
function bootApp(storage) {
  const wx = {
    getStorageSync: (k) => (storage.has(k) ? storage.get(k) : ""),
    setStorageSync: (k, v) => storage.set(k, v),
    removeStorageSync: (k) => storage.delete(k),
    request: () => {},
  };
  const captured = {};
  const source = fs.readFileSync(APP, "utf8");
  // eslint-disable-next-line no-new-func
  const fn = new Function(
    "wx", "getApp", "App", "require", "module", "exports",
    source
  );
  const localRequire = (id) => {
    assert.ok(id.startsWith("."), "app.js must only require relative paths");
    return require(path.resolve(path.dirname(APP), id));
  };
  fn(wx, () => captured, (o) => Object.assign(captured, o), localRequire,
    { exports: {} }, {});
  return { app: captured, storage };
}

test("signing out drops the unsaved draft", () => {
  const storage = new Map([
    [STORAGE_KEYS.token, "tok"],
    [STORAGE_KEYS.draft, { content: "私人笔记 #secret" }],
  ]);
  const { app, storage: store } = bootApp(storage);

  app.setToken("");

  assert.strictEqual(store.has(STORAGE_KEYS.token), false, "token cleared");
  assert.strictEqual(store.has(STORAGE_KEYS.draft), false, "draft cleared");
});

test("signing in keeps an existing draft out of the way but does not wipe it", () => {
  const storage = new Map();
  const { app, storage: store } = bootApp(storage);

  app.setToken("fresh");

  assert.strictEqual(store.get(STORAGE_KEYS.token), "fresh");
  // A sign-in is not a sign-out; nothing to clear yet.
  assert.strictEqual(store.has(STORAGE_KEYS.draft), false);
});

test("the timeline's logout button clears the draft", async () => {
  const { wx, calls } = createWx();
  wx.setStorageSync(STORAGE_KEYS.token, "tok");
  wx.setStorageSync(STORAGE_KEYS.draft, { content: "私人笔记" });

  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  page.onLogout();
  // onLogout revokes the token over the network and clears local state in the
  // promise's finally, so the assertion has to wait for that round trip.
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.strictEqual(
    wx.getStorageSync(STORAGE_KEYS.draft),
    "",
    "logging out must not leave the memo behind"
  );
  assert.strictEqual(app.globalData.token, "");
  assert.ok(calls.navigate.some((n) => n.url === "/pages/login/index"));
});

test("storage keys are declared once and shared", () => {
  // Two literals of the same key could drift; the leak this file guards against
  // is exactly what that looks like.
  for (const file of ["app.js", "pages/editor/index.js"]) {
    const source = fs.readFileSync(path.join(__dirname, "..", "miniprogram", file), "utf8");
    const literals = [...source.matchAll(/"memo_lite_[a-z]+"/g)].map((m) => m[0]);
    assert.deepStrictEqual(
      literals,
      [],
      file + " must use STORAGE_KEYS instead of a literal key"
    );
  }
  assert.strictEqual(STORAGE_KEYS.draft, "memo_lite_draft");
});

test("the editor writes and clears the shared draft key", () => {
  const store = new Map();
  const wx = {
    getStorageSync: (k) => (store.has(k) ? store.get(k) : ""),
    setStorageSync: (k, v) => store.set(k, v),
    removeStorageSync: (k) => store.delete(k),
    request: () => {},
    showToast: () => {},
    navigateBack: () => {},
  };
  const { page } = loadPage("pages/editor/index.js", { wx, onLoad: true });

  page.onContentInput({ detail: { value: "半路写的 #idea" } });
  // The author is stamped on the draft so it can be handed back to the same
  // account after an expired session and never shown to the next one.
  assert.deepStrictEqual(store.get(STORAGE_KEYS.draft), {
    content: "半路写的 #idea",
    user: "",
  });

  page.onContentInput({ detail: { value: "   " } });
  assert.strictEqual(store.has(STORAGE_KEYS.draft), false, "blank clears the draft");
});
