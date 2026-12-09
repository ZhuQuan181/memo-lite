/**
 * The web front end remembers a colour-scheme choice and follows the OS when
 * none is saved. These checks drive the theme helpers directly: an explicit
 * light/dark wins, "" falls through to the OS, the choice is persisted, and
 * applyTheme() writes the data-theme attribute that the CSS keys off.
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
  const multi = new RegExp("^(?:function|async function)\\s+" + name + "\\b[\\s\\S]*?\\n\\}", "m")
    .exec(source);
  assert.ok(multi, name + " must exist in the web bundle");
  return multi[0];
}

/**
 * Boots the four theme helpers against a stub document, a backing localStorage,
 * and a controllable matchMedia, so the OS-preference path can be pinned.
 */
function boot({ saved = null, osDark = false } = {}) {
  const store = new Map();
  if (saved !== null) store.set("memo_lite_theme", saved);
  const attrs = {};
  const documentElement = {
    setAttribute: (name, value) => {
      attrs[name] = value;
    },
    removeAttribute: (name) => {
      delete attrs[name];
    },
    getAttribute: (name) => (name in attrs ? attrs[name] : null),
  };
  const context = {
    console,
    module: { exports: {} },
    document: { documentElement },
    localStorage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => store.set(key, String(value)),
      removeItem: (key) => store.delete(key),
    },
    matchMedia: () => ({ matches: osDark }),
    renderCount: 0,
  };
  // A closure counter, not a `this`-based method: render() runs as a bare
  // global inside the vm, where `this` is not the context.
  context.render = function () {
    context.renderCount += 1;
  };
  context.window = context;
  vm.createContext(context);
  const names = ["THEME_KEY", "applyTheme", "readTheme", "setTheme", "isDark",
    "effectiveTags",
    "splitTagInput",
    "renderManualTags",
    "commitTagInput",
    "removeManualTag",
    "composerTagInput",
    "composerManualTags",];
  vm.runInContext(
    names.map(grab).join("\n") +
      "\nObject.assign(module.exports, { THEME_KEY, applyTheme, readTheme, setTheme, isDark });",
    context
  );
  return { exports: context.module.exports, attrs, rendered: () => context.renderCount };
}

test("readTheme returns the saved scheme, or empty to follow the OS", () => {
  assert.strictEqual(boot({ saved: "dark" }).exports.readTheme(), "dark");
  assert.strictEqual(boot({ saved: "light" }).exports.readTheme(), "light");
  assert.strictEqual(boot({ saved: null }).exports.readTheme(), "");
  // A value the app never wrote is not a valid choice.
  assert.strictEqual(boot({ saved: "sepia" }).exports.readTheme(), "");
});

test("applyTheme sets data-theme for an explicit scheme and clears it for empty", () => {
  const { exports, attrs } = boot();
  exports.applyTheme("dark");
  assert.strictEqual(attrs["data-theme"], "dark");
  exports.applyTheme("light");
  assert.strictEqual(attrs["data-theme"], "light");
  exports.applyTheme("");
  assert.strictEqual("data-theme" in attrs, false);
});

test("isDark follows the saved choice over the OS", () => {
  // Saved dark, OS light: the explicit choice wins.
  assert.strictEqual(boot({ saved: "dark", osDark: false }).exports.isDark(), true);
  // Saved light, OS dark: the explicit choice wins.
  assert.strictEqual(boot({ saved: "light", osDark: true }).exports.isDark(), false);
});

test("isDark follows the OS when nothing is saved", () => {
  assert.strictEqual(boot({ saved: null, osDark: true }).exports.isDark(), true);
  assert.strictEqual(boot({ saved: null, osDark: false }).exports.isDark(), false);
});

test("setTheme persists the choice, applies it, and re-renders", () => {
  const { exports, attrs, rendered } = boot();
  exports.setTheme("dark");
  assert.strictEqual(attrs["data-theme"], "dark");
  assert.strictEqual(exports.readTheme(), "dark");
  assert.ok(rendered() >= 1, "setTheme must re-render so the toggle icon updates");
  // Clearing the choice removes the override so the OS decides again.
  exports.setTheme("");
  assert.strictEqual("data-theme" in attrs, false);
  assert.strictEqual(exports.readTheme(), "");
});
