const { request, STORAGE_KEYS } = require("./utils/api");

/**
 * The colour scheme, resolved once at launch. WeChat has no reliable JS handle
 * on the OS-level dark setting inside a page's own scope, so the app defaults to
 * the light scheme and only switches when the user picks dark explicitly (the
 * toggle on the timeline). The choice is stored per device and restored on the
 * next launch, so a night-time reader does not have to reset it every session.
 */
// The theme key lives with the other storage keys (utils/api.js::STORAGE_KEYS)
// so it is declared once, the same guard the draft key is held to.
const THEME_KEY = STORAGE_KEYS.theme;
const THEMES = ["light", "dark"];

/**
 * Reads the stored scheme, defaulting to light. A missing or unknown value is
 * light: the app is designed light-first and dark is an explicit opt-in.
 */
function readTheme() {
  const stored = wx.getStorageSync(THEME_KEY);
  return stored === "dark" ? "dark" : "light";
}

App({
  globalData: {
    baseUrl: "",
    token: "",
    user: null,
    /** "light" or "dark"; drives every page's data-theme attribute. */
    theme: "light",
    /** Subscribers waiting for the theme so a page can bind data-theme. */
    themeWaiters: [],
  },

  /**
   * Subscribers waiting on the signed-in account.
   *
   * The token is restored at launch, but the name that goes with it comes from
   * /api/me — a round trip. A page that opens during the window has no author
   * to act on, and guessing (an empty one) is what used to cost the user their
   * unsaved text. Publishing the identity once, here, is what lets those pages
   * finish the job the moment the answer lands.
   */
  identityWaiters: [],

  /** Runs `fn` now with the known account, or when it arrives if not. */
  whenIdentity(fn) {
    if (typeof this.globalData.user === "string") {
      fn(this.globalData.user);
      return;
    }
    this.identityWaiters.push(fn);
  },

  /**
   * Records who is signed in and hands it to everyone still waiting.
   * Idempotent: the first answer wins, so a repeat cannot re-home a draft that
   * has already been claimed.
   */
  setIdentity(user) {
    const name = typeof user === "string" ? user : "";
    if (!name) return;
    this.globalData.user = name;
    const waiting = this.identityWaiters;
    this.identityWaiters = [];
    for (const fn of waiting) fn(name);
  },

  onLaunch() {
    const stored = wx.getStorageSync(STORAGE_KEYS.token);
    const base = wx.getStorageSync(STORAGE_KEYS.baseUrl);
    if (stored) this.globalData.token = stored;
    if (base) this.globalData.baseUrl = base;
    this.globalData.theme = readTheme();
  },

  /**
   * The current scheme, or the stored one. Falls back to light for anything the
   * storage returns that is not a known theme, so a corrupt value cannot strand
   * the app half-themed.
   */
  getTheme() {
    return this.globalData.theme === "dark" ? "dark" : "light";
  },

  /**
   * Runs `fn` now with the current theme, or when it changes. Pages bind their
   * root's `data-theme` to this so a toggle repaints every open screen.
   */
  whenTheme(fn) {
    fn(this.getTheme());
  },

  /**
   * Tints the system navigation bar to match the scheme. The bar is native to
   * WeChat, so the page's colour tokens cannot reach it — only this call can
   * retint it. A missing stub (older runtimes, test harnesses) is tolerated.
   */
  applyThemeUi(theme) {
    const dark = theme === "dark";
    if (typeof wx.setNavigationBarColor !== "function") return;
    wx.setNavigationBarColor({
      frontColor: dark ? "#ffffff" : "#000000",
      backgroundColor: dark ? "#17181A" : "#FCFBF7",
      fail() {},
    });
  },

  /**
   * Applies a scheme and remembers it. Idempotent: setting the scheme it already
   * has is a no-op, so a page re-subscribing does not fire a redundant repaint.
   */
  setTheme(theme) {
    const next = theme === "dark" ? "dark" : "light";
    if (next === this.globalData.theme) return;
    this.globalData.theme = next;
    wx.setStorageSync(THEME_KEY, next);
  },

  setToken(token) {
    this.globalData.token = token || "";
    if (token) {
      wx.setStorageSync(STORAGE_KEYS.token, token);
      return;
    }
    wx.removeStorageSync(STORAGE_KEYS.token);
    // Signing out ends the session, not just the token: a draft is one
    // person's text and the next account on this device must not be shown it.
    wx.removeStorageSync(STORAGE_KEYS.draft);
  },

  /**
   * Drops a session the server has already refused, without calling it a
   * sign-out. The user is still on this device, so their draft stays put for
   * them to come back to; the token is the only thing that is dead.
   */
  revokeSession() {
    this.globalData.token = "";
    wx.removeStorageSync(STORAGE_KEYS.token);
  },

  setBaseUrl(url) {
    this.globalData.baseUrl = (url || "").replace(/\/+$/, "");
    if (this.globalData.baseUrl) {
      wx.setStorageSync(STORAGE_KEYS.baseUrl, this.globalData.baseUrl);
      return;
    }
    wx.removeStorageSync(STORAGE_KEYS.baseUrl);
  },

  request(...args) {
    return request(...args);
  },
});
