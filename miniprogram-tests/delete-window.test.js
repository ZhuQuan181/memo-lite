/**
 * Deleting a memo re-syncs the list, but a *failed* delete must not move the
 * window the user is reading. Paging to page 2 and then hitting a delete that
 * the server rejects used to reset the timeline back to the first page, so the
 * rows the user had scrolled through were gone and the reason for the failure
 * survived only as a toast that the reload immediately covered.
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

async function flush() {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 30));
}

/**
 * A server with `total` memos that pages honestly, and a switch that decides
 * whether the next DELETE succeeds.
 */
function pagedDeleteServer(total, state) {
  const all = [];
  for (let i = 0; i < total; i += 1) {
    all.push({
      id: total - i,
      content: "memo " + (total - i),
      tags: [],
      created_at: "2026-12-08T0" + (i % 10) + ":00:00",
      updated_at: "",
    });
  }
  return async (url, opts) => {
    const method = opts.method || "GET";
    if (method === "DELETE") {
      if (!state.failDelete) {
        const id = Number(url.split("/").pop());
        const index = all.findIndex((m) => m.id === id);
        if (index !== -1) all.splice(index, 1);
        return { statusCode: 204, data: "" };
      }
      return { statusCode: 500, data: { detail: "server fell over" } };
    }
    if (url.includes("/api/memos")) {
      const search = new URL(url, "http://x").searchParams;
      const limit = Number(search.get("limit") || 20);
      const cursor = Number(search.get("cursor") || 0);
      const offset = Number(search.get("offset") || 0);
      let rows = all;
      if (cursor > 0) rows = all.filter((row) => row.id < cursor);
      else if (offset > 0) rows = all.slice(offset);
      return { statusCode: 200, data: rows.slice(0, limit) };
    }
    if (url.includes("/api/tags")) return { statusCode: 200, data: [] };
    return { statusCode: 200, data: {} };
  };
}

function rowsOf(page) {
  return page.data.groups.reduce((sum, group) => sum + group.memos.length, 0);
}

test("a failed delete keeps the window the user paged to", async () => {
  const state = { failDelete: true };
  const { wx } = createWx({ handler: pagedDeleteServer(60, state) });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  page.onShow();
  await flush();

  // The ids run 60..1, so one reach-bottom lands the window just below 21.
  page.onReachBottom();
  await flush();
  assert.strictEqual(rowsOf(page), 40, "setup: the second page should have loaded");
  assert.strictEqual(page.pageCursor, 21);

  await page.onDeleteMemo({ currentTarget: { dataset: { id: 60 } } });
  await flush();

  assert.strictEqual(rowsOf(page), 40, "a failed delete threw the user back to page one");
  assert.strictEqual(page.pageCursor, 21, "the window moved even though nothing was deleted");
});

test("a failed delete leaves the reason on screen, not only in a toast", async () => {
  const state = { failDelete: true };
  const { wx } = createWx({ handler: pagedDeleteServer(60, state) });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  page.onShow();
  await flush();

  await page.onDeleteMemo({ currentTarget: { dataset: { id: 60 } } });
  await flush();

  // The toast is gone the moment the next render happens; the failure has to
  // outlive it, or the user is left staring at an unchanged list with no word
  // on why their delete did nothing.
  assert.ok(page.data.actionError, "the delete failure vanished with its toast");
  assert.match(page.data.actionError, /server fell over/);
});

test("a failed delete does not claim the list could not be read", async () => {
  // `error` drives a full-screen "读取失败" branch. Routing a delete failure
  // through it would replace 40 readable rows with a screen that misdescribes
  // what happened, so the two fields have to stay separate.
  const state = { failDelete: true };
  const { wx } = createWx({ handler: pagedDeleteServer(60, state) });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  page.onShow();
  await flush();

  await page.onDeleteMemo({ currentTarget: { dataset: { id: 60 } } });
  await flush();

  assert.strictEqual(page.data.error, "", "the list-read error branch was triggered");
  assert.strictEqual(page.data.loading, false);
  assert.strictEqual(rowsOf(page), 20, "the rows were replaced rather than kept");
});

test("acknowledging the notice clears it", async () => {
  const state = { failDelete: true };
  const { wx } = createWx({ handler: pagedDeleteServer(5, state) });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  page.onShow();
  await flush();

  await page.onDeleteMemo({ currentTarget: { dataset: { id: 5 } } });
  await flush();
  assert.ok(page.data.actionError);

  page.onDismissNotice();
  assert.strictEqual(page.data.actionError, "");
});

test("a successful delete takes the row out of the list", async () => {
  // The fix must not overcorrect: when the delete really worked, the row has
  // to disappear and the list has to reflect it.
  const state = { failDelete: false };
  const { wx } = createWx({ handler: pagedDeleteServer(5, state) });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  page.onShow();
  await flush();
  assert.strictEqual(rowsOf(page), 5);

  await page.onDeleteMemo({ currentTarget: { dataset: { id: 5 } } });
  await flush();

  assert.strictEqual(rowsOf(page), 4, "the deleted row is still on screen");
  assert.strictEqual(page.data.error, "");
  assert.strictEqual(
    page.data.groups.flatMap((group) => group.memos.map((memo) => memo.id)).includes(5),
    false,
    "the deleted row is still listed"
  );
});

test("deleting deep in the list keeps the window", async () => {
  // Deleting one memo must not send the user back to page one. Re-syncing from
  // the top would drop every row they had paged through to reach it.
  const state = { failDelete: false };
  const { wx } = createWx({ handler: pagedDeleteServer(60, state) });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  page.onShow();
  await flush();
  page.onReachBottom();
  await flush();
  assert.strictEqual(rowsOf(page), 40, "setup: two pages on screen");

  // 60 is the newest row, so it is well above the window's oldest row.
  await page.onDeleteMemo({ currentTarget: { dataset: { id: 60 } } });
  await flush();

  const ids = page.data.groups.flatMap((group) => group.memos.map((memo) => memo.id));
  assert.strictEqual(ids.length, 39, "the delete changed how many rows are on screen");
  assert.strictEqual(ids.includes(60), false, "the deleted row is still listed");
  assert.strictEqual(page.pageCursor, 21, "the window moved because a row above it was deleted");
});

test("deleting the newest row when the list is one page keeps the rest", async () => {
  // The edge case the in-place splice has to survive: a single page, the oldest
  // row removed, and nothing left to name a window by.
  const state = { failDelete: false };
  const { wx } = createWx({ handler: pagedDeleteServer(3, state) });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  page.onShow();
  await flush();
  assert.strictEqual(rowsOf(page), 3);

  await page.onDeleteMemo({ currentTarget: { dataset: { id: 1 } } });
  await flush();

  const ids = page.data.groups.flatMap((group) => group.memos.map((memo) => memo.id));
  assert.deepStrictEqual(ids.sort(), [2, 3], "the wrong row went away");
});
