/**
 * Typing in the search box arms a debounce. Every other filter control reloads
 * the list immediately, so an armed debounce that outlives the control which
 * replaced it sends a request for a filter the page has already moved past.
 */

const test = require("node:test");
const assert = require("node:assert");

const { createWx, loadPage } = require("./harness");

async function flush() {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 30));
}

/** Counts the /api/memos requests, so a stray one is observable. */
function countingServer(calls) {
  return async (url) => {
    if (url.includes("/api/memos")) {
      calls.push(url);
      return { statusCode: 200, data: [] };
    }
    if (url.includes("/api/tags")) return { statusCode: 200, data: [{ name: "work", count: 1 }] };
    return { statusCode: 200, data: {} };
  };
}

function memoCalls(calls) {
  return calls.filter((url) => url.includes("/api/memos"));
}

test("clearing the search cancels the debounce it was waiting on", async () => {
  const calls = [];
  const { wx } = createWx({ handler: countingServer(calls) });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  page.onShow();
  await flush();
  const afterLoad = memoCalls(calls).length;

  // Type, then clear before the debounce window closes.
  page.onSearchInput({ detail: { value: "match" } });
  page.onClearSearch();
  await flush();
  const afterClear = memoCalls(calls).length;

  // Wait out the window the stale timer would have fired in.
  await new Promise((r) => setTimeout(r, 450));

  assert.strictEqual(
    memoCalls(calls).length,
    afterClear,
    "the stale debounce sent a request for a filter the page had already left"
  );
  assert.strictEqual(page.data.query, "");
});

test("tapping a tag cancels the debounce it was waiting on", async () => {
  const calls = [];
  const { wx } = createWx({ handler: countingServer(calls) });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  page.onShow();
  await flush();

  page.onSearchInput({ detail: { value: "zzz" } });
  page.onTapTag({ currentTarget: { dataset: { tag: "work" } } });
  await flush();
  const afterTag = memoCalls(calls).length;

  await new Promise((r) => setTimeout(r, 450));

  assert.strictEqual(
    memoCalls(calls).length,
    afterTag,
    "the stale debounce re-sent a request after the tag filter was chosen"
  );
  assert.strictEqual(page.data.activeTag, "work");
});

test("the debounce still fires when nothing interrupts it", async () => {
  // The guard must not disable searching: an uninterrupted type-and-wait has
  // to still produce exactly one request for what was typed.
  const calls = [];
  const { wx } = createWx({ handler: countingServer(calls) });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  page.onShow();
  await flush();

  page.onSearchInput({ detail: { value: "solo" } });
  await new Promise((r) => setTimeout(r, 450));

  const sent = memoCalls(calls);
  assert.strictEqual(sent.length, 2, "the typed query should have produced one request");
  assert.ok(sent[sent.length - 1].includes("q=solo"), "the query was not the one typed");
});
