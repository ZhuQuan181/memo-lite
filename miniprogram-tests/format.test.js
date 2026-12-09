const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");

const { MP_ROOT } = require("./harness");
const { extractTags, splitQuery, groupByDay, clockTime, insertTag, formatTime, collapseText, COLLAPSE_MAX } = require(path.join(MP_ROOT, "utils/format.js"));

test("extractTags dedupes, lowercases and strips the hash", () => {
  // 工作 repeats; Work lowercases to work, which is a distinct tag.
  assert.deepStrictEqual(
    extractTags("早上 #工作 中午 #Work 晚上 #工作"),
    ["工作", "work"]
  );
});

test("extractTags skips C-style hashes and hash-wrapped tokens", () => {
  assert.deepStrictEqual(extractTags("C# 和 #F# 都不是标签"), []);
  assert.deepStrictEqual(extractTags("标签 结尾#"), []);
  assert.deepStrictEqual(extractTags("买#牛奶 和 #面包"), ["牛奶", "面包"]);
});

test("extractTags caps at 20 tags", () => {
  const many = Array.from({ length: 30 }, (_, i) => `t${i}`).map((t) => "#" + t).join(" ");
  assert.strictEqual(extractTags(many).length, 20);
});

test("groupByDay labels 今天 and 昨天 relative to a fixed now", () => {
  const now = new Date("2026-12-08T10:00:00");
  const groups = groupByDay(
    [
      { id: 1, created_at: "2026-12-08T09:00:00" },
      { id: 2, created_at: "2026-12-07T09:00:00" },
      { id: 3, created_at: "2026-12-05T09:00:00" },
    ],
    now
  );
  // 3 days back still reads as a relative age; only older days get a date.
  assert.deepStrictEqual(
    groups.map((g) => g.label),
    ["今天", "昨天", "3 天前"]
  );
});

test("groupByDay falls back to a calendar date past one week", () => {
  const groups = groupByDay(
    [{ id: 1, created_at: "2026-11-20T09:00:00" }],
    new Date("2026-12-08T10:00:00")
  );
  assert.strictEqual(groups[0].label, "11月20日");
});

test("groupByDay names the year for a day from an earlier year", () => {
  const groups = groupByDay(
    [{ id: 1, created_at: "2025-03-15T09:00:00" }],
    new Date("2026-12-08T10:00:00")
  );
  // Last year: the compact form would read the same as this year's, so the
  // year must appear.
  assert.strictEqual(groups[0].label, "2025年3月15日");
});

test("groupByDay keeps insertion order within a day", () => {
  const groups = groupByDay(
    [
      { id: 9, created_at: "2026-12-08T08:00:00" },
      { id: 7, created_at: "2026-12-08T09:00:00" },
    ],
    new Date("2026-12-08T10:00:00")
  );
  assert.deepStrictEqual(groups[0].memos.map((m) => m.id), [9, 7]);
});

test("groupByDay skips unparseable timestamps", () => {
  const groups = groupByDay([{ id: 1, created_at: "not-a-date" }], new Date());
  assert.deepStrictEqual(groups, []);
});

test("clockTime renders zero-padded 24h clock", () => {
  assert.strictEqual(clockTime("2026-12-08T09:05:00"), "09:05");
  assert.strictEqual(clockTime("2026-12-08T23:59:00"), "23:59");
  assert.strictEqual(clockTime("garbage"), "");
});

test("splitQuery separates inline #tags from the search text", () => {
  assert.deepStrictEqual(splitQuery("#work draft"), { text: "draft", tags: ["work"] });
  assert.deepStrictEqual(splitQuery("buy milk"), { text: "buy milk", tags: [] });
  // A '#' inside a word is text, not a tag boundary.
  assert.deepStrictEqual(splitQuery("a#b"), { text: "a#b", tags: [] });
  // Tags dedupe and lowercase, matching the write path.
  assert.deepStrictEqual(splitQuery("#Work #work"), { text: "", tags: ["work"] });
});

test("splitQuery is Unicode-aware so a Chinese tag is one token", () => {
  assert.deepStrictEqual(splitQuery("#工作 累"), { text: "累", tags: ["工作"] });
  // The server splits "#工作" the same way, so the client must not disagree.
  assert.deepStrictEqual(splitQuery("备忘 #工作"), { text: "备忘", tags: ["工作"] });
});

test("insertTag splices a token at the caret with a separating space", () => {
  // Caret at the end of "buy milk" gets a space before the token.
  assert.deepStrictEqual(insertTag("buy milk", "work", 8), {
    content: "buy milk #work",
    cursor: 14,
  });
  // A caret mid-word still lands the tag at a word boundary.
  const mid = insertTag("buy milk", "todo", 3);
  assert.strictEqual(mid.content, "buy #todo milk");
  // A caret at the very start needs no leading space.
  assert.deepStrictEqual(insertTag("milk", "buy", 0), { content: "#buymilk", cursor: 4 });
});

test("insertTag refuses to duplicate a tag already present", () => {
  // The text already carries #work, so tapping work leaves it untouched.
  const again = insertTag("buy #work milk", "work", 4);
  assert.strictEqual(again.content, "buy #work milk");
  // The check is case-insensitive and hash-insensitive on the input tag.
  assert.strictEqual(insertTag("buy #work", "#WORK", 8).content, "buy #work");
});

test("insertTag clamps the caret and ignores a blank tag", () => {
  // An out-of-range caret appends at the end.
  assert.deepStrictEqual(insertTag("abc", "x", 999), { content: "abc #x", cursor: 6 });
  // A missing/again tag is a no-op that keeps the text.
  assert.deepStrictEqual(insertTag("abc", "", 2), { content: "abc", cursor: 3 });
  // The tag is capped like every other tag on the write path.
  assert.strictEqual(insertTag("", "a".repeat(40), 0).content, "#" + "a".repeat(24));
});

test("formatTime renders relative time for recent edits", () => {
  const now = new Date(2026, 11, 8, 12, 0, 0);
  // A sub-minute edit reads "just now".
  assert.strictEqual(formatTime("2026-12-08T11:59:30", now), "刚刚");
  // Minutes and hours count up.
  assert.strictEqual(formatTime("2026-12-08T11:55:00", now), "5 分钟前");
  assert.strictEqual(formatTime("2026-12-08T10:00:00", now), "2 小时前");
  // The exact minute boundary belongs to the coarser bucket.
  assert.strictEqual(formatTime("2026-12-08T11:00:00", now), "1 小时前");
});

test("formatTime names the year only when it is not this year", () => {
  const now = new Date(2026, 11, 8, 12, 0, 0);
  // A same-year edit keeps the compact month/day form.
  assert.strictEqual(formatTime("2026-06-01T09:05:00", now), "06/01 09:05");
  // An earlier year is spelled out so history stays unambiguous.
  assert.strictEqual(formatTime("2025-03-15T07:09:00", now), "2025/03/15 07:09");
});

test("formatTime falls back for unparseable or empty input", () => {
  const now = new Date(2026, 11, 8, 12, 0, 0);
  // A garbage string is returned unchanged so the raw value is never lost.
  assert.strictEqual(formatTime("garbage", now), "garbage");
  // A missing timestamp collapses to an empty string.
  assert.strictEqual(formatTime(null, now), "");
});

test("formatTime never reads a future stamp as 刚刚", () => {
  const now = new Date(2026, 11, 8, 12, 0, 0);
  // A wrong device clock (or a clock nudged between save and read) can place a
  // memo minutes ahead of now. The relative branches must not fire on a negative
  // age, so it falls through to the absolute date — the web mirror guards this
  // the same way (see web-time.test.js), so both ends label it alike.
  assert.strictEqual(formatTime("2026-12-08T12:05:00", now), "12/08 12:05");
  assert.strictEqual(formatTime("2026-12-09T12:05:00", now), "12/09 12:05");
});

test("collapseText leaves a short memo untouched", () => {
  const short = "短句一条";
  const result = collapseText(short);
  assert.strictEqual(result.text, short);
  assert.strictEqual(result.truncated, false);
  // Exactly at the cap is still not truncated.
  const atCap = "a".repeat(COLLAPSE_MAX);
  assert.strictEqual(collapseText(atCap).truncated, false);
});

test("collapseText shortens a long memo and marks it truncated", () => {
  const long = "a".repeat(COLLAPSE_MAX + 500);
  const result = collapseText(long);
  assert.strictEqual(result.truncated, true);
  // The preview is shorter than the cap plus the ellipsis, and ends on one.
  assert.ok(result.text.length <= COLLAPSE_MAX + 1);
  assert.ok(result.text.endsWith("…"));
});

test("collapseText breaks on a line or word boundary when it can", () => {
  // A newline early enough keeps the note's shape rather than a hard cut.
  const lines = "第一行\n".repeat(80);
  const byLine = collapseText(lines);
  assert.strictEqual(byLine.truncated, true);
  // The preview ends on the newline boundary, so no partial line leaks in.
  assert.ok(!byLine.text.includes("\n…"), "no ellipsis glued to a newline");
  // A wall of text with no boundary at all still collapses cleanly.
  const wall = "x".repeat(COLLAPSE_MAX + 100);
  assert.ok(collapseText(wall).text.endsWith("…"));
});

test("collapseText tolerates non-string input", () => {
  assert.deepStrictEqual(collapseText(null), { text: "", truncated: false });
  assert.deepStrictEqual(collapseText(undefined), { text: "", truncated: false });
});
