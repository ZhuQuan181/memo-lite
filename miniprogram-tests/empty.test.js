/**
 * "You have nothing" and "nothing matched your filter" need different copy
 * and different actions. Showing the first for the second tells the user to
 * write a memo they cannot find.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const { createWx, loadPage, MP_ROOT } = require("./harness");

async function flush() {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 20));
}

test("a fresh account sees 'nothing yet'", async () => {
  const { wx } = createWx({ handler: async () => ({ statusCode: 200, data: [] }) });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");

  await page.load();
  await flush();

  assert.strictEqual(page.data.empty, true);
  assert.strictEqual(page.data.filtered, false);
});

test("a search with no hits is reported as filtered", async () => {
  const { wx } = createWx({ handler: async () => ({ statusCode: 200, data: [] }) });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");

  page.setData({ query: "不存在的词" });
  await page.load();
  await flush();

  assert.strictEqual(page.data.empty, true);
  assert.strictEqual(page.data.filtered, true);
});

test("an empty tag filter is also reported as filtered", async () => {
  const { wx } = createWx({ handler: async () => ({ statusCode: 200, data: [] }) });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");

  page.setData({ activeTag: "gone" });
  await page.load();
  await flush();

  assert.strictEqual(page.data.filtered, true);
});

test("clearing the filter drops back to the unfiltered state", async () => {
  const { wx } = createWx({ handler: async () => ({ statusCode: 200, data: [] }) });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");

  page.onSearchInput({ detail: { value: "xyz" } });
  await flush();
  page.onClearSearch();
  await flush();

  assert.strictEqual(page.data.query, "");
  assert.strictEqual(page.data.activeTag, "");
  assert.strictEqual(page.data.filtered, false);
});

test("results are not mislabelled as filtered", async () => {
  const { wx } = createWx({
    handler: async () => ({
      statusCode: 200,
      data: [
        {
          id: 1,
          content: "有内容",
          tags: [],
          created_at: "2026-12-08T09:00:00.000+00:00",
          updated_at: "2026-12-08T09:00:00.000+00:00",
        },
      ],
    }),
  });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");

  await page.load();
  await flush();

  assert.strictEqual(page.data.empty, false);
  assert.strictEqual(page.data.filtered, false);
});

test("the markup offers a way out of an empty search", () => {
  const wxml = fs.readFileSync(
    path.join(MP_ROOT, "pages/timeline/index.wxml"),
    "utf8"
  );
  assert.match(wxml, /empty && !filtered/, "the two empty states must be split");
  assert.match(wxml, /wx:elif="\{\{empty\}\}"/, "a filtered empty state must exist");
  assert.match(wxml, /bindtap="onClearSearch">清除筛选/, "offer a way to widen the filter");
});
