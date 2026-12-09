/**
 * The mini program's colour scheme is a per-device choice: read at launch,
 * bound to each page's data-theme, flipped by the timeline toggle, and
 * persisted so the next launch keeps it. These tests cover the app-level
 * state, the toggle, and the native navigation bar that follows the scheme.
 */

const test = require("node:test");
const assert = require("node:assert");

const { createWx, loadPage } = require("./harness");
const { STORAGE_KEYS } = require("../miniprogram/utils/api.js");

async function flush() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 30));
}

function handlerFor(memos) {
  return async (url) => {
    const path = url.replace(/^https?:\/\/[^/]+/, "");
    if (path === "/api/memos" || path.startsWith("/api/memos?")) {
      return { statusCode: 200, data: memos || [] };
    }
    if (path === "/api/me") return { statusCode: 200, data: { id: 1, username: "alice" } };
    if (url.includes("/api/tags")) return { statusCode: 200, data: [] };
    return { statusCode: 404, data: { detail: "not found" } };
  };
}

test("getTheme defaults to light and setTheme persists dark", () => {
  const { wx } = createWx();
  const { app } = loadPage("pages/timeline/index.js", { wx, onShow: false });
  assert.strictEqual(app.getTheme(), "light", "a fresh install is light-first");

  app.setTheme("dark");
  assert.strictEqual(app.getTheme(), "dark");
  assert.strictEqual(
    wx.getStorageSync(STORAGE_KEYS.theme),
    "dark",
    "the choice must survive the next launch"
  );

  app.setTheme("light");
  assert.strictEqual(app.getTheme(), "light");
  assert.strictEqual(wx.getStorageSync(STORAGE_KEYS.theme), "light");
});

test("setTheme normalises an unknown scheme back to light", () => {
  const { wx } = createWx();
  const { app } = loadPage("pages/timeline/index.js", { wx, onShow: false });
  app.setTheme("dark");
  // Unknown values are not schemes; they fall back the same way readTheme does,
  // so a corrupt value can never strand the app half-themed.
  app.setTheme("neon");
  assert.strictEqual(app.getTheme(), "light");
  assert.strictEqual(wx.getStorageSync(STORAGE_KEYS.theme), "light");
  app.setTheme(undefined);
  assert.strictEqual(app.getTheme(), "light");
});

test("setTheme is idempotent so a repeat does not rewrite storage", () => {
  const { wx } = createWx();
  const { app } = loadPage("pages/timeline/index.js", { wx, onShow: false });
  let writes = 0;
  const original = wx.setStorageSync;
  wx.setStorageSync = (key, value) => {
    if (key === STORAGE_KEYS.theme) writes += 1;
    original(key, value);
  };
  app.setTheme("dark");
  app.setTheme("dark");
  app.setTheme("dark");
  assert.strictEqual(writes, 1, "only the change touches storage");
});

test("a stored dark scheme is restored at launch", () => {
  const { wx } = createWx();
  wx.setStorageSync(STORAGE_KEYS.theme, "dark");
  const { app } = loadPage("pages/timeline/index.js", { wx, onShow: false });
  app.onLaunch();
  assert.strictEqual(app.getTheme(), "dark");
});

test("a corrupt stored scheme falls back to light", () => {
  const { wx } = createWx();
  wx.setStorageSync(STORAGE_KEYS.theme, "purple");
  const { app } = loadPage("pages/timeline/index.js", { wx, onShow: false });
  app.onLaunch();
  assert.strictEqual(app.getTheme(), "light");
});

test("the timeline toggle flips data-theme and persists the choice", async () => {
  const { wx } = createWx({ handler: handlerFor() });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  page.onShow();
  await flush();
  assert.strictEqual(page.data.theme, "light");

  page.onToggleTheme();
  assert.strictEqual(page.data.theme, "dark", "the root retints immediately");
  assert.strictEqual(app.getTheme(), "dark");
  assert.strictEqual(wx.getStorageSync(STORAGE_KEYS.theme), "dark");

  page.onToggleTheme();
  assert.strictEqual(page.data.theme, "light");
  assert.strictEqual(wx.getStorageSync(STORAGE_KEYS.theme), "light");
});

test("the timeline rebinds the stored scheme on show", async () => {
  const { wx } = createWx({ handler: handlerFor() });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setTheme("dark");
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  page.onShow();
  await flush();
  assert.strictEqual(page.data.theme, "dark", "a dark reader sees no light flash");
});

test("every page paints the native bar to match the scheme", async () => {
  const { wx, calls } = createWx({ handler: handlerFor() });
  const { app } = loadPage("pages/timeline/index.js", { wx });
  app.setTheme("dark");
  app.setToken("tok");
  app.setBaseUrl("http://srv");

  // Each screen tints the bar on entry, so a dark reader never sees a light
  // native bar flash on top of a dark page.
  const timeline = loadPage("pages/timeline/index.js", { wx, app });
  timeline.page.onShow();
  await flush();
  loadPage("pages/login/index.js", { wx, app }).page.onLoad();
  loadPage("pages/editor/index.js", { wx, app }).page.onLoad({});

  assert.ok(calls.navColor.length >= 3, "each screen retints the native bar");
  const last = calls.navColor[calls.navColor.length - 1];
  assert.strictEqual(last.backgroundColor, "#17181A");
  assert.strictEqual(last.frontColor, "#ffffff");
});

test("the bar follows the scheme back to light", async () => {
  const { wx, calls } = createWx({ handler: handlerFor() });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  page.onShow();
  await flush();
  page.onToggleTheme(); // -> dark
  page.onToggleTheme(); // -> light
  const last = calls.navColor[calls.navColor.length - 1];
  assert.strictEqual(last.backgroundColor, "#FCFBF7");
  assert.strictEqual(last.frontColor, "#000000");
});

test("applyThemeUi tolerates a runtime without setNavigationBarColor", () => {
  const { wx } = createWx();
  delete wx.setNavigationBarColor;
  const { app } = loadPage("pages/timeline/index.js", { wx, onShow: false });
  // Must not throw on a stub that lacks the method.
  assert.doesNotThrow(() => app.applyThemeUi("dark"));
});
