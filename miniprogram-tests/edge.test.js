/**
 * Boundary behaviour the happy-path tests never touch: junk input, overflowed
 * dates, and runaway tags.
 */

const test = require("node:test");
const assert = require("node:assert");

const { extractTags, groupByDay, clockTime, TAG_MAX } = require("../miniprogram/utils/format.js");

test("a tag is capped so a pasted sentence cannot become a label", () => {
  const tags = extractTags("#" + "a".repeat(500));
  assert.strictEqual(tags.length, 1);
  assert.strictEqual(tags[0].length, TAG_MAX);
});

test("ordinary short tags are untouched by the cap", () => {
  assert.deepStrictEqual(extractTags("#工作 #life"), ["工作", "life"]);
});

test("an overflowed calendar date is rejected rather than filed under March", () => {
  // new Date("2026-02-30") silently becomes March 2; that would misfile the memo.
  const groups = groupByDay(
    [{ created_at: "2026-02-30T09:00:00", content: "x" }],
    "2026-03-01T12:00:00"
  );
  assert.strictEqual(groups.length, 0, "an impossible date must not create a group");
});

test("a valid date still groups correctly", () => {
  const groups = groupByDay(
    [{ created_at: "2026-02-28T09:00:00", content: "x" }],
    "2026-03-01T12:00:00"
  );
  assert.strictEqual(groups.length, 1);
});

test("clockTime returns empty for an impossible timestamp", () => {
  assert.strictEqual(clockTime("2026-02-30T09:00:00"), "");
  assert.strictEqual(clockTime("2026-12-08T09:07:00"), "09:07");
});

test("grouping survives junk payloads of every shape", () => {
  for (const junk of [null, undefined, {}, [], "nope", 42, true]) {
    assert.deepStrictEqual(groupByDay(junk, "2026-12-08T12:00:00"), [], `junk: ${String(junk)}`);
  }
});

test("grouping skips null elements inside an otherwise good array", () => {
  const groups = groupByDay(
    [null, { created_at: "2026-12-08T09:00:00", content: "x" }, undefined],
    "2026-12-08T12:00:00"
  );
  assert.strictEqual(groups.length, 1);
  assert.strictEqual(groups[0].memos.length, 1);
});
