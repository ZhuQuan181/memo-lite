/**
 * A failed "load more" must not throw away the list the user is reading.
 *
 * The timeline renders one of four mutually exclusive branches
 * (loading / error / empty / timeline), so setting the same `error` field for a
 * failed page append replaces twenty readable memos with a full-screen failure
 * and no way back. The web bundle keeps the rows and shows a banner instead;
 * the mini program has to do the same or the two disagree about a routine
 * network hiccup.
 */

const test = require("node:test");
const assert = require("node:assert");

const { createWx, loadPage } = require("./harness");

/**
 * A fake /api/memos that pages the way the real one does: newest row first, and
 * `cursor` meaning "the id of the oldest row already seen, give me what is
 * below it". The tests used to slice an oldest-first array by offset, which
 * quietly disagreed with the server about the order of the rows.
 */
function fakePagedServer(total) {
  const all = [];
  for (let i = 0; i < total; i += 1) {
    all.push({
      id: total - i,
      content: "备忘 " + (total - i),
      tags: [],
      created_at: "2026-12-08T0" + (i % 10) + ":00:00",
      updated_at: "",
    });
  }
  return async (url) => {
    if (url.includes("/api/memos")) {
      const params = new URL(url, "http://x").searchParams;
      const limit = Number(params.get("limit") || 20);
      const cursor = Number(params.get("cursor") || 0);
      const offset = Number(params.get("offset") || 0);
      let rows = all;
      if (cursor > 0) rows = all.filter((row) => row.id < cursor);
      else if (offset > 0) rows = all.slice(offset);
      return { statusCode: 200, data: rows.slice(0, limit) };
    }
    if (url.includes("/api/tags")) {
      return { statusCode: 200, data: [] };
    }
    return { statusCode: 404, data: { detail: "not found" } };
  };
}

const PAGE = "pages/timeline/index.js";
const ROWS = 20;

function memoRow(id) {
  return {
    id,
    content: "memo " + id,
    tags: [],
    created_at: "2026-12-08T09:00:00.000+00:00",
    updated_at: "2026-12-08T09:00:00.000+00:00",
  };
}

/**
 * Boots a timeline with two full pages of memos and a switch that makes the
 * next /api/memos call fail, the way a dropped connection would.
 *
 * The ids run downwards from TOTAL so that "newest first" is true, which is
 * what the real endpoint promises. Paging then means "give me what is below the
 * oldest id already on screen", not "skip the first N rows of a list that the
 * server ordered the other way round".
 */
const TOTAL = ROWS * 4;

async function boot() {
  const gate = { failNext: false, requested: [] };
  const { wx } = createWx({
    handler: async (url) => {
      gate.requested.push(url);
      if (url.includes("/api/memos")) {
        if (gate.failNext) {
          gate.failNext = false;
          throw { errMsg: "request:fail" };
        }
        const cursor = Number(new URL(url).searchParams.get("cursor") || 0);
        const above = cursor > 0
          ? Array.from({ length: TOTAL }, (_, i) => TOTAL - i).filter((id) => id < cursor)
          : Array.from({ length: TOTAL }, (_, i) => TOTAL - i);
        return { statusCode: 200, data: above.slice(0, ROWS).map(memoRow) };
      }
      return { statusCode: 200, data: [{ name: "t", count: TOTAL }] };
    },
  });
  const { page, app } = loadPage(PAGE, { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  await page.onShow();
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 20));
  return { page, gate };
}

function ids(page) {
  return page.data.groups.flatMap((group) => group.memos.map((m) => m.id));
}

/** Mirrors the WXML branch chain: only one of these is ever on screen. */
function visibleBranch(page) {
  if (page.data.loading) return "loading";
  if (page.data.error) return "error";
  if (page.data.empty) return "empty";
  return "timeline";
}

test("a failed page keeps the rows that are already on screen", async () => {
  const { page, gate } = await boot();
  assert.strictEqual(ids(page).length, ROWS);

  gate.failNext = true;
  page.onReachBottom();
  await new Promise((r) => setTimeout(r, 20));

  // The branch that was on screen before the failure has to still be on screen.
  assert.strictEqual(
    visibleBranch(page),
    "timeline",
    "a failed append must not replace the list with an error screen"
  );
  assert.strictEqual(ids(page).length, ROWS, "the readable rows were dropped");
});

test("a failed page reports itself apart from a failed load", async () => {
  const { page, gate } = await boot();

  gate.failNext = true;
  page.onReachBottom();
  await new Promise((r) => setTimeout(r, 20));

  assert.ok(page.data.pageError, "the failure has to be shown somewhere");
  assert.strictEqual(page.data.error, "", "the whole-list error must stay clear");
  assert.strictEqual(page.data.loadingMore, false, "the pager must stop spinning");
  assert.strictEqual(page.data.loading, false);
});

test("the cursor does not move when a page fails, so a retry asks for the same page", async () => {
  const { page, gate } = await boot();

  gate.failNext = true;
  page.onReachBottom();
  await new Promise((r) => setTimeout(r, 20));

  // Row one is id TOTAL, so after a full first page the window sits below TOTAL-ROWS.
  assert.strictEqual(page.pageCursor, TOTAL - ROWS + 1, "the window must not advance past a gap");
  assert.strictEqual(page.data.hasMore, true, "there is still a page behind");
});

test("retrying a failed page appends it without duplicating or dropping rows", async () => {
  const { page, gate } = await boot();

  gate.failNext = true;
  page.onReachBottom();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(page.data.pageError);

  page.onRetryPage();
  await new Promise((r) => setTimeout(r, 20));

  const seen = ids(page);
  assert.strictEqual(seen.length, ROWS * 2, "the retried page was lost");
  assert.strictEqual(new Set(seen).size, seen.length, "the retried page duplicated rows");
  assert.strictEqual(page.data.pageError, "");
  const asked = "cursor=" + (TOTAL - ROWS + 1);
  assert.strictEqual(gate.requested.filter((u) => u.includes(asked)).length, 2,
    "the retry must re-ask for the page that failed");
});

test("onReachBottom can fire again while a pageError is showing", async () => {
  const { page, gate } = await boot();

  gate.failNext = true;
  page.onReachBottom();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(page.data.pageError);

  // The element that shows the error is the retry, so the guard that stops a
  // double-tap must not also block the intentional one.
  page.onReachBottom();
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(ids(page).length, ROWS * 2);
});

test("a failed first load still takes over the screen", async () => {
  // The opposite case has to keep working: with no rows to protect, a failure
  // is the whole view.
  const { wx } = createWx({
    handler: async (url) => {
      if (url.includes("/api/memos")) throw { errMsg: "request:fail" };
      return { statusCode: 200, data: [] };
    },
  });
  const { page, app } = loadPage(PAGE, { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  await page.onShow();
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 20));

  assert.strictEqual(visibleBranch(page), "error");
  assert.ok(page.data.error);
  assert.strictEqual(page.data.pageError, "");
});

test("a fresh load clears a pageError from before it", async () => {
  const { page, gate } = await boot();

  gate.failNext = true;
  page.onReachBottom();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(page.data.pageError);

  await page.load();
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 20));

  assert.strictEqual(page.data.pageError, "", "a stale pager error outlived its list");
  assert.strictEqual(visibleBranch(page), "timeline");
});
