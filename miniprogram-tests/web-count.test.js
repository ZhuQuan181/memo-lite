/**
 * The web composer shows a live character count against the server cap, turning
 * amber past it — the same signal the mini program gives before a save is
 * refused. These checks drive updateCount against a minimal DOM.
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

function boot() {
  const context = {
    console,
    module: { exports: {} },
    // LIMITS is a live object in the bundle; a fresh one keeps the test stable.
    LIMITS: { content: 20 },
    composerCount: null,
    composerBox: null,
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(
    grab("updateCount") +
      "\nObject.assign(module.exports, { updateCount });",
    context
  );
  return context;
}

/** A tiny element that supports the classList toggle updateCount uses. */
function makeCount() {
  const classes = new Set();
  return {
    className: "",
    textContent: "",
    classList: {
      toggle(name, on) {
        if (on) classes.add(name);
        else classes.delete(name);
      },
    },
    _has(name) {
      return classes.has(name);
    },
  };
}

test("updateCount shows the length against the cap", () => {
  const context = boot();
  const count = makeCount();
  context.composerCount = count;
  context.composerBox = { value: "hello" };
  context.updateCount();
  assert.strictEqual(count.textContent, "5 / 20 字");
  assert.strictEqual(count._has("over"), false, "under the cap is not marked over");
});

test("updateCount marks the count over past the cap", () => {
  const context = boot();
  const count = makeCount();
  context.composerCount = count;
  context.composerBox = { value: "x".repeat(21) };
  context.updateCount();
  assert.strictEqual(count.textContent, "21 / 20 字");
  assert.strictEqual(count._has("over"), true, "over the cap turns amber");
});

test("updateCount clears the over flag when the text shrinks back", () => {
  const context = boot();
  const count = makeCount();
  context.composerCount = count;
  context.composerBox = { value: "x".repeat(25) };
  context.updateCount();
  assert.strictEqual(count._has("over"), true);
  context.composerBox = { value: "short" };
  context.updateCount();
  assert.strictEqual(count._has("over"), false, "shrinking back clears the flag");
});

test("updateCount is a no-op without a box or count node", () => {
  const context = boot();
  context.composerCount = null;
  context.composerBox = { value: "hi" };
  // Must not throw when the composer has not been built yet.
  assert.doesNotThrow(() => context.updateCount());
});
