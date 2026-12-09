/**
 * Pinning a memo must move it to the pinned section without disturbing the
 * paging window, and a pin the server refuses must roll the row back.
 */

const test = require("node:test");
const assert = require("node:assert");

const { createWx, loadPage } = require("./harness");

function pinServer(total, state) {
  const all = [];
  for (let i = 0; i < total; i += 1) {
    all.push({
      id: total - i,
      content: "memo " + (total - i),
      tags: [],
      created_at: "2026-12-08T0" + (i % 10) + ":00:00",
      updated_at: "",
      pinned: false,
    });
  }
  return async (url, opts) => {
    const method = opts && opts.method ? opts.method : "GET";
    if (method === "PUT") {
      const id = Number(url.split("/").pop());
      const body = typeof opts.data === "string" ? JSON.parse(opts.data) : opts.data;
      if (state.failPin) return { statusCode: 500, data: { detail: "server fell over" } };
      const row = all.find((m) => m.id === id);
      if (row) row.pinned = Boolean(body && body.pinned);
      return { statusCode: 200, data: row };
    }
    if (url.includes("/api/memos")) {
      const search = new URL(url, "http://x").searchParams;
      const limit = Number(search.get("limit") || 20);
      const cursor = Number(search.get("cursor") || 0);
      // Pinned rows lead, then the chronological unpinned window (mirrors server).
      const pinned = all.filter((m) => m.pinned);
      let rest = all.filter((m) => !m.pinned);
      if (cursor > 0) rest = rest.filter((row) => row.id < cursor);
      return { statusCode: 200, data: pinned.concat(rest).slice(0, limit) };
    }
    if (url.includes("/api/tags")) return { statusCode: 200, data: [] };
    return { statusCode: 200, data: {} };
  };
}

async function flush() {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 30));
}

function allRows(page) {
  return page.data.groups.reduce((sum, group) => sum + group.memos.length, 0);
}

function firstGroup(page) {
  return page.data.groups[0];
}

test("tapping pin lifts a memo into the pinned section", async () => {
  const state = {};
  const { wx } = createWx({ handler: pinServer(5, state) });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  page.onShow();
  await flush();

  assert.strictEqual(page.data.groups.length, 1);
  assert.strictEqual(firstGroup(page).pinned, undefined, "no pinned section yet");

  await page.onTogglePin({ currentTarget: { dataset: { id: 5, pinned: 0 } } });
  await flush();

  assert.strictEqual(firstGroup(page).label, "置顶");
  assert.strictEqual(firstGroup(page).pinned, true);
  assert.strictEqual(firstGroup(page).memos[0].id, 5);
  assert.strictEqual(allRows(page), 5, "no row was lost or duplicated");
});

test("unpinning drops the pinned section when it empties", async () => {
  const state = {};
  const { wx } = createWx({ handler: pinServer(5, state) });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  page.onShow();
  await flush();

  await page.onTogglePin({ currentTarget: { dataset: { id: 5, pinned: 0 } } });
  await flush();
  assert.strictEqual(firstGroup(page).label, "置顶");

  await page.onTogglePin({ currentTarget: { dataset: { id: 5, pinned: 1 } } });
  await flush();
  assert.notStrictEqual(firstGroup(page).label, "置顶", "the pinned section should be gone");
  assert.strictEqual(allRows(page), 5);
});

test("a pin the server refuses rolls the row back", async () => {
  const state = { failPin: true };
  const { wx } = createWx({ handler: pinServer(5, state) });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  page.onShow();
  await flush();

  await page.onTogglePin({ currentTarget: { dataset: { id: 5, pinned: 0 } } });
  await flush();

  assert.strictEqual(page.data.actionError, "server fell over");
  // Rolled back: no pinned section, and the row is still unpinned.
  assert.notStrictEqual(firstGroup(page).label, "置顶");
  const row = page.accumulated.find((m) => m.id === 5);
  assert.strictEqual(row.pinned, false);
});

test("pinning keeps the paging window where it was", async () => {
  const state = {};
  const { wx } = createWx({ handler: pinServer(60, state) });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  page.onShow();
  await flush();
  page.onReachBottom();
  await flush();
  assert.strictEqual(page.pageCursor, 21);

  await page.onTogglePin({ currentTarget: { dataset: { id: 60, pinned: 0 } } });
  await flush();
  // The cursor names the oldest unpinned row on screen; pinning the top row does
  // not move it, so the next page is unchanged.
  assert.strictEqual(page.pageCursor, 21);
});
