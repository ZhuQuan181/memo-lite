/**
 * The web timeline stamps each memo with a relative age, falling back to a
 * date once a memo is more than a day old. A knowledge base keeps notes for
 * years, so that date has to name the year: "03/15" for a 2025 note would be
 * indistinguishable from this year's. These checks drive formatTime() with a
 * frozen clock so the year boundary and the "this year is compact" rule can be
 * pinned exactly.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const WEB = path.join(__dirname, "..", "memo_lite", "static", "app.js");
const source = fs.readFileSync(WEB, "utf8");

function grab(name) {
  const multi = new RegExp(
    "^(?:async\\s+)?function\\s+" + name + "\\b[\\s\\S]*?\\n\\}",
    "m"
  ).exec(source);
  assert.ok(multi, name + " must exist in the web bundle");
  return multi[0];
}

// A clock fixed at 2026-12-08T12:00:00 local, so year arithmetic is exact.
const NOW = new Date(2026, 11, 8, 12, 0, 0);

function boot() {
  const context = { console, module: { exports: {} } };
  // Both `Date.now()` and `new Date()` (no-arg) must read the frozen clock, so
  // the sandbox swaps in a Date whose no-arg form returns NOW.
  const RealDate = Date;
  class FrozenDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(NOW.getTime());
      else super(...args);
    }
    static now() {
      return NOW.getTime();
    }
  }
  context.Date = FrozenDate;
  context.window = context;
  vm.createContext(context);
  vm.runInContext(
    grab("formatTime") + "\nObject.assign(module.exports, { formatTime });",
    context
  );
  return context.module.exports;
}

test("recent memos show a relative age", () => {
  const { formatTime } = boot();
  assert.strictEqual(formatTime("2026-12-08T11:59:30"), "刚刚");
  assert.strictEqual(formatTime("2026-12-08T11:55:00"), "5 分钟前");
  assert.strictEqual(formatTime("2026-12-08T09:00:00"), "3 小时前");
});

test("a memo from this year shows month/day with no year", () => {
  const { formatTime } = boot();
  // Two days ago, still 2026 — compact, no year noise.
  assert.strictEqual(formatTime("2026-12-06T12:00:00"), "12/06");
});

test("a memo from an earlier year carries the year", () => {
  const { formatTime } = boot();
  // Last year: the compact form would read the same as this year's, so the
  // year must appear.
  assert.strictEqual(formatTime("2025-03-15T10:00:00"), "2025/03/15");
});

test("an unparseable value is passed through untouched", () => {
  const { formatTime } = boot();
  assert.strictEqual(formatTime("not a date"), "not a date");
});

test("a future-dated timestamp does not read as 刚刚", () => {
  const { formatTime } = boot();
  // A wrong device clock (or a clock adjusted between save and read) can place
  // a memo a few minutes ahead of now. The relative branches must not fire on a
  // negative age, so the stamp falls through to its absolute date instead —
  // matching the mini program's formatTime, which has always guarded this.
  assert.strictEqual(formatTime("2026-12-08T12:05:00"), "12/08");
  // Well into the future still shows the year-qualified date, never 刚刚.
  assert.strictEqual(formatTime("2026-12-09T12:05:00"), "12/09");
});
