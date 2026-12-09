/**
 * The textarea is uncapped (maxlength="-1"), so the user can type far past what
 * the server accepts. The counter must show that the moment it happens.
 */

const test = require("node:test");
const assert = require("node:assert");

const api = require("../miniprogram/utils/api.js");
const { createWx, loadPage } = require("./harness");

async function flush() {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 20));
}

const DEFAULT_MAX = api.LIMITS.content.max;

test.afterEach(() => {
  api.LIMITS.content.max = DEFAULT_MAX;
});

function newEditor(handler) {
  const { wx, calls } = createWx({ handler });
  const loaded = loadPage("pages/editor/index.js", { wx });
  // loadPage returns its own `calls: null`; keep createWx's recorder instead.
  return { wx, calls, page: loaded.page, app: loaded.app };
}

test("the editor shows the cap alongside the count", () => {
  const { page } = newEditor();
  assert.strictEqual(page.data.limit, DEFAULT_MAX);
  assert.strictEqual(page.data.count, 0);
  assert.strictEqual(page.data.over, false);
});

test("typing keeps the count and the over flag in step", async () => {
  const { page } = newEditor();

  page.onContentInput({ detail: { value: "hello #tag" } });
  assert.strictEqual(page.data.count, 10);
  assert.strictEqual(page.data.over, false);
  assert.deepStrictEqual(page.data.tags, ["tag"]);

  // One character over the cap flips the flag.
  page.onContentInput({ detail: { value: "x".repeat(DEFAULT_MAX + 1) } });
  assert.strictEqual(page.data.count, DEFAULT_MAX + 1);
  assert.strictEqual(page.data.over, true);

  page.onContentInput({ detail: { value: "x".repeat(DEFAULT_MAX) } });
  assert.strictEqual(page.data.over, false, "exactly at the cap is not over");
});

test("the editor follows a synced cap rather than the bundle default", () => {
  api.LIMITS.content.max = 50;
  const { page } = newEditor();
  assert.strictEqual(page.data.limit, 50);

  page.onContentInput({ detail: { value: "x".repeat(51) } });
  assert.strictEqual(page.data.over, true);
});

test("an over-long memo is refused locally, not by a 422", async () => {
  const { page, calls } = newEditor();
  page.onContentInput({ detail: { value: "x".repeat(DEFAULT_MAX + 1) } });

  await page.onTapSave();
  await flush();

  assert.deepStrictEqual(calls.request, [], "must not waste a request");
  assert.match(page.data.error, /内容最多/);
});

test("a restored draft is measured against the cap too", async () => {
  const { wx } = createWx();
  const { page, app } = loadPage("pages/editor/index.js", { wx });
  // A draft is one person's text, so it is only ever handed back to the account
  // that wrote it — which means there has to be an account to hand it to.
  app.globalData.user = "alice";
  wx.setStorageSync(
    "memo_lite_draft",
    { content: "x".repeat(DEFAULT_MAX + 5), user: "alice" }
  );
  page.onLoad();
  await flush();

  assert.strictEqual(page.data.count, DEFAULT_MAX + 5);
  assert.strictEqual(page.data.over, true);
});

test("a memo loaded from the server is measured against the cap", async () => {
  const text = "x".repeat(DEFAULT_MAX + 2);
  const { wx, calls } = createWx({
    handler: async () => ({
      statusCode: 200,
      data: { id: 1, content: text, tags: ["a"], created_at: "", updated_at: "" },
    }),
  });
  const loaded = loadPage("pages/editor/index.js", { wx });
  const { page } = loaded;
  loaded.app.setBaseUrl("http://srv");
  // onLoad(query) is invoked without a query by the harness, so drive the
  // fetch the way the editor does when opened on an existing memo.
  await loaded.page.loadExisting(1);
  await flush();

  assert.strictEqual(calls.request.length, 1, "the memo must be fetched");
  assert.strictEqual(page.data.count, text.length);
  assert.strictEqual(page.data.over, true);
  // R53 split the strips: data.tags is what the body text carries (nothing
  // here), and the server's tag "a" — which the body does not mention — is
  // seeded into the manual field so it survives the next save.
  assert.deepStrictEqual(page.data.tags, []);
  assert.deepStrictEqual(page.data.manualTags, ["a"]);
});
