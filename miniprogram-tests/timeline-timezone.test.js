/**
 * The API stamps every memo in UTC ("2026-12-08T02:30:00.000Z"), and the day
 * groups are labelled in the reader's own calendar. Those two calendars only
 * agree around noon; away from it a UTC-derived day key disagrees with a
 * locally-derived "today", and the timeline files a memo under the wrong day —
 * or drops it from the list entirely.
 *
 * These run under a real offset timezone so the mismatch is not papered over
 * by the host happening to be on UTC.
 */

const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const { MP_ROOT } = require("./harness");

/**
 * Runs a snippet in a child process pinned to a timezone, because a Node
 * process reads the zone once at startup and these checks need a zone whose
 * offset is not zero.
 */
function inZone(zone, body) {
  const script = `
    const { groupByDay } = require(${JSON.stringify(path.join(MP_ROOT, "utils/format.js"))});
    ${body}
  `;
  const out = execFileSync(process.execPath, ["-e", script], {
    env: { ...process.env, TZ: zone },
    encoding: "utf8",
  });
  return JSON.parse(out);
}

test("the host is not on UTC, or these checks prove nothing", () => {
  const offset = new Date("2026-12-08T00:00:00Z").getTimezoneOffset();
  assert.notStrictEqual(offset, 0, "run these under a non-UTC TZ to be meaningful");
});

test("a memo written after midnight local time is filed under today, not yesterday", () => {
  // 2026-12-08T20:00:00Z is 2026-12-09 04:00 in Beijing: still the 9th locally.
  const result = inZone(
    "Asia/Shanghai",
    `
    const groups = groupByDay(
      [{ id: 1, content: "x", created_at: "2026-12-08T20:00:00.000Z" }],
      new Date(2026, 11, 9, 9, 0, 0)
    );
    console.log(JSON.stringify({
      count: groups.length,
      label: groups.length ? groups[0].label : null,
      memos: groups.length ? groups[0].memos.length : 0,
    }));
    `
  );
  assert.strictEqual(result.count, 1, "the memo vanished from the timeline");
  assert.strictEqual(result.label, "今天", "a 04:00 memo is not 昨天");
  assert.strictEqual(result.memos, 1);
});

test("the day key is a local calendar day, not a UTC one", () => {
  // Same instant, two readings. The key must follow the reader's calendar.
  const result = inZone(
    "Asia/Shanghai",
    `
    const at = new Date("2026-12-08T20:00:00.000Z");   // 2026-12-09 04:00 local
    const groups = groupByDay(
      [{ id: 1, content: "x", created_at: "2026-12-08T20:00:00.000Z" }],
      at
    );
    console.log(JSON.stringify({
      key: groups.length ? groups[0].key : null,
      localDay: [at.getFullYear(), String(at.getMonth() + 1).padStart(2, "0"),
                 String(at.getDate()).padStart(2, "0")].join("-"),
    }));
    `
  );
  assert.strictEqual(
    result.key,
    result.localDay,
    "the grouping key was derived in UTC while the label was derived locally"
  );
});

test("two memos on the same local day stay in one group across a UTC boundary", () => {
  // 15:00Z and 23:00Z on the 8th are both the 8th locally in a zone that is
  // UTC-minus-something, but 23:00Z is already the 9th in Beijing.
  const result = inZone(
    "Asia/Shanghai",
    `
    const groups = groupByDay(
      [
        { id: 1, content: "a", created_at: "2026-12-07T20:00:00.000Z" },  // 12-08 04:00 local
        { id: 2, content: "b", created_at: "2026-12-07T22:00:00.000Z" },  // 12-08 06:00 local
      ],
      new Date(2026, 11, 8, 12, 0, 0)
    );
    console.log(JSON.stringify({
      count: groups.length,
      ids: groups.length ? groups[0].memos.map((m) => m.id) : [],
      label: groups.length ? groups[0].label : null,
    }));
    `
  );
  assert.strictEqual(result.count, 1, "one local day was split into two groups");
  assert.deepStrictEqual(result.ids, [1, 2]);
  assert.strictEqual(result.label, "今天");
});

test("the clock shown beside a memo is the local clock", () => {
  const result = inZone(
    "Asia/Shanghai",
    `
    const { clockTime } = require(${JSON.stringify(path.join(MP_ROOT, "utils/format.js"))});
    console.log(JSON.stringify({ clock: clockTime("2026-12-08T20:00:00.000Z") }));
    `
  );
  // 04:00 the next morning locally, not 20:00.
  assert.strictEqual(result.clock, "04:00");
});
