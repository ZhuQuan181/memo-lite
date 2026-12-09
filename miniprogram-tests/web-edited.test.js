/**
 * A memo the server has edited carries an updated_at that differs from its
 * created_at. The reading view shows "已编辑" for those, so a changed note is
 * visible at a glance in a long timeline. These checks drive isEdited().
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const WEB = path.join(__dirname, "..", "memo_lite", "static", "app.js");
const source = fs.readFileSync(WEB, "utf8");

function grab(name) {
  const multi = new RegExp("^(?:async\\s+)?function\\s+" + name + "\\b[\\s\\S]*?\\n\\}", "m").exec(source);
  assert.ok(multi, name + " must exist in the web bundle");
  return multi[0];
}

function boot() {
  const context = { console, module: { exports: {} } };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(grab("isEdited") + "\nObject.assign(module.exports, { isEdited });", context);
  return context.module.exports;
}

test("isEdited is true when updated_at differs from created_at", () => {
  const { isEdited } = boot();
  assert.strictEqual(
    isEdited({ created_at: "2026-01-01T00:00:00", updated_at: "2026-01-02T00:00:00" }),
    true
  );
});

test("isEdited is false for a memo never edited", () => {
  const { isEdited } = boot();
  const ts = "2026-01-01T00:00:00";
  assert.strictEqual(isEdited({ created_at: ts, updated_at: ts }), false);
});

test("isEdited is false when a timestamp is missing", () => {
  const { isEdited } = boot();
  assert.strictEqual(isEdited({ created_at: "2026-01-01T00:00:00" }), false);
  assert.strictEqual(isEdited({ updated_at: "2026-01-02T00:00:00" }), false);
  assert.strictEqual(isEdited({}), false);
  assert.strictEqual(isEdited(null), false);
});

