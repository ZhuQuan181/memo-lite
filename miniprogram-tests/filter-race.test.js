/**
 * The search box updates data.query immediately; the load it triggers is
 * debounced. In that gap the on-screen list still answers the old query, so a
 * page appended there belongs to a filter the list no longer matches.
 *
 * Splicing them puts one query's rows under another query's results — the user
 * searched for one word and got another word's memos below it.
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

/**
 * Every label owns its own descending run of ids, newest first, so paging is a
 * matter of "what is below the oldest id I already have" rather than of skipping
 * a number of rows in a list the server never ordered that way.
 */
const TOTAL = ROWS * 4;

function rowFor(label, index) {
  return {
    id: (label === "NEW" ? 100000 : 1000) - index,
    content: label + " row",
    tags: [],
    created_at: "2026-12-08T09:00:00.000+00:00",
    updated_at: "2026-12-08T09:00:00.000+00:00",
  };
}

function pageFor(label, cursor) {
  const above = [];
  for (let i = 0; i < TOTAL; i += 1) {
    const id = (label === "NEW" ? 100000 : 1000) - i;
    if (cursor > 0 && id >= cursor) continue;
    above.push(id);
  }
  return above.slice(0, ROWS).map((id, index) => rowFor(label, (label === "NEW" ? 100000 : 1000) - id));
}

/**
 * Boots a timeline where every page is labelled with the query that asked for
 * it, so a spliced list is visible as two different labels on one screen.
 */
async function boot() {
  const requested = [];
  const { wx } = createWx({
    handler: async (url) => {
      if (!url.includes("/api/memos")) return { statusCode: 200, data: [] };
      requested.push(url);
      const params = new URL(url).searchParams;
      const label = params.get("q") || params.get("tag") || "ALL";
      const cursor = Number(params.get("cursor") || 0);
      return { statusCode: 200, data: pageFor(label, cursor) };
    },
  });
  const { page, app } = loadPage(PAGE, { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  await page.onShow();
  await new Promise((r) => setTimeout(r, 40));
  return { page, requested };
}

function labels(page) {
  return page.data.groups.flatMap((group) => group.memos.map((m) => m.content));
}

function distinct(values) {
  return [...new Set(values)];
}

function ids(page) {
  return page.data.groups.flatMap((group) => group.memos.map((m) => m.id));
}

test("a page requested during the search debounce cannot join the old window", async () => {
  const { page } = await boot();
  assert.deepStrictEqual(distinct(labels(page)), ["ALL row"]);

  // Typing updates data.query now, but load() waits out the debounce.
  page.onSearchInput({ detail: { value: "NEW" } });
  assert.strictEqual(page.data.query, "NEW");

  // The list hits the bottom inside that gap.
  page.onReachBottom();
  await new Promise((r) => setTimeout(r, 40));

  const seen = labels(page);
  assert.deepStrictEqual(
    distinct(seen),
    ["NEW row"],
    "the old query's rows were spliced onto the new query's results"
  );
  assert.strictEqual(seen.length, ROWS, "the window must be the new query's first page");
});

test("the same guard covers an active tag filter", async () => {
  const { page } = await boot();

  // A tag tap reloads immediately, so this one has no gap of its own; assert
  // the window filter tracks the tag so a later query cannot splice either.
  page.onTapTag({ currentTarget: { dataset: { tag: "B" } } });
  await new Promise((r) => setTimeout(r, 40));
  assert.deepStrictEqual(distinct(labels(page)), ["B row"]);

  page.onReachBottom();
  await new Promise((r) => setTimeout(r, 40));
  assert.deepStrictEqual(distinct(labels(page)), ["B row"]);
});

test("a query typed then paged still ends up on its own first page", async () => {
  const { page, requested } = await boot();

  page.onSearchInput({ detail: { value: "NEW" } });
  page.onReachBottom();
  await new Promise((r) => setTimeout(r, 60));

  // The gap is handed to load(), which must reset the cursor rather than keep
  // paging the window that is being replaced.
  const last = requested[requested.length - 1];
  assert.ok(
    !last.includes("cursor="),
    "the recovery load must ask for the first page, got " + last
  );
  assert.ok(last.includes("q=NEW"), "the new query must be the one fetched, got " + last);
});

test("an unchanged filter still appends normally", async () => {
  const { page, requested } = await boot();

  page.onReachBottom();
  await new Promise((r) => setTimeout(r, 40));

  const seen = ids(page);
  assert.strictEqual(seen.length, ROWS * 2, "an ordinary page was dropped");
  assert.strictEqual(new Set(seen).size, seen.length, "an ordinary page duplicated rows");
  assert.deepStrictEqual(distinct(labels(page)), ["ALL row"], "the label must not change");
  assert.ok(
    requested.some((url) => url.includes("cursor=" + (1000 - ROWS + 1))),
    "the second page was never requested"
  );
});

test("clearing the search cannot splice the cleared list onto the old one", async () => {
  const { page } = await boot();

  // Type something, let it land, then clear inside the debounce window.
  page.onSearchInput({ detail: { value: "NEW" } });
  await new Promise((r) => setTimeout(r, 420));
  assert.deepStrictEqual(distinct(labels(page)), ["NEW row"]);

  page.onSearchInput({ detail: { value: "" } });
  page.onReachBottom();
  await new Promise((r) => setTimeout(r, 60));

  assert.deepStrictEqual(
    distinct(labels(page)),
    ["ALL row"],
    "the unfiltered list must not carry the searched rows with it"
  );
});
