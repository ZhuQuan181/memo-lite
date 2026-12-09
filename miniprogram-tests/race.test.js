/**
 * The timeline fires a request per filter change. If the responses are not
 * fenced, a slow earlier request overwrites a newer, correct list.
 */

const test = require("node:test");
const assert = require("node:assert");

const { createWx, loadPage } = require("./harness");

function memo(id, content) {
  return {
    id,
    content,
    tags: [],
    created_at: "2026-12-08T09:00:00.000+00:00",
    updated_at: "2026-12-08T09:00:00.000+00:00",
  };
}

async function flush() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 30));
}

test("a slow first response cannot overwrite a newer filter's results", async () => {
  // The first request hangs; the second returns immediately.
  const { wx } = createWx({
    handler: async (url, options) => {
      if (url.includes("q=slow")) {
        await new Promise((r) => setTimeout(r, 60));
        return { statusCode: 200, data: [memo(1, "stale")] };
      }
      return { statusCode: 200, data: [memo(2, "fresh")] };
    },
  });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");

  page.setData({ query: "slow" });
  const slow = page.load();
  page.setData({ query: "fresh" });
  const fast = page.load();

  await Promise.all([slow, fast]);
  await flush();

  const contents = page.data.groups.flatMap((g) => g.memos.map((m) => m.content));
  assert.deepStrictEqual(contents, ["fresh"], "the stale response leaked into the list");
  assert.strictEqual(page.data.error, "");
});

test("a slow failing response does not surface its error over a good list", async () => {
  const { wx } = createWx({
    handler: async (url) => {
      if (url.includes("q=boom")) {
        await new Promise((r) => setTimeout(r, 60));
        return { statusCode: 500, data: {} };
      }
      return { statusCode: 200, data: [memo(3, "ok")] };
    },
  });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");

  page.setData({ query: "boom" });
  const bad = page.load();
  page.setData({ query: "good" });
  const good = page.load();

  await Promise.all([bad, good]);
  await flush();

  assert.strictEqual(page.data.error, "", "a stale failure must not show an error banner");
  assert.strictEqual(page.data.groups[0].memos[0].content, "ok");
});

test("rapid filter changes settle on the last one", async () => {
  const seen = [];
  const { wx } = createWx({
    handler: async (url) => {
      const tag = /q=(\w+)/.exec(url);
      seen.push(tag ? tag[1] : "all");
      // Later queries resolve faster, like a cache would.
      const delay = url.includes("c") ? 5 : 40;
      await new Promise((r) => setTimeout(r, delay));
      return { statusCode: 200, data: [] };
    },
  });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");

  const pending = ["a", "b", "c"].map((q) => {
    page.setData({ query: q });
    return page.load();
  });
  await Promise.all(pending);
  await flush();

  assert.ok(seen.includes("c"));
  assert.strictEqual(page.data.groups.length, 0);
  assert.strictEqual(page.data.error, "");
});
