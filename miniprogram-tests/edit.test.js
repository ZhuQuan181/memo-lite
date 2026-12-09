/**
 * The editor doubles as create and edit. Editing reads server state and must
 * never disturb the local draft that belongs to a new, unsaved memo.
 */

const test = require("node:test");
const assert = require("node:assert");

const { createWx, loadPage } = require("./harness");

async function flush() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 30));
}

const EXISTING = {
  id: 7,
  content: "原来的内容 #旧标签",
  tags: ["旧标签"],
  created_at: "2026-12-08T09:00:00",
  updated_at: "",
};

function server(memo) {
  return async (url, opts) => {
    if (opts.method === "PUT") return { statusCode: 200, data: { id: memo.id } };
    if (opts.method === "POST") return { statusCode: 201, data: { id: 99 } };
    if (/\/api\/memos\/\d+$/.test(url)) return { statusCode: 200, data: memo };
    return { statusCode: 200, data: [] };
  };
}

test("opening the editor with an id loads that memo", async () => {
  const { wx } = createWx({ handler: server(EXISTING) });
  const { page, app } = loadPage("pages/editor/index.js", { wx });
  app.setBaseUrl("http://srv");
  app.setToken("tok");
  page.onLoad({ id: "7" });
  await flush();

  assert.strictEqual(page.data.content, "原来的内容 #旧标签");
  assert.deepStrictEqual(page.data.tags, ["旧标签"]);
  assert.strictEqual(page.data.memoId, 7);
  assert.strictEqual(page.data.loading, false);
});

test("saving an edited memo issues a PUT, not a POST", async () => {
  const { wx, calls } = createWx({ handler: server(EXISTING) });
  const { page, app } = loadPage("pages/editor/index.js", { wx });
  app.setBaseUrl("http://srv");
  app.setToken("tok");
  page.onLoad({ id: "7" });
  await flush();

  page.onContentInput({ detail: { value: "改过的内容 #新标签" } });
  await page.onTapSave();
  await flush();

  const put = calls.request.find((r) => r.method === "PUT");
  assert.ok(put, "editing must PUT");
  assert.match(put.url, /\/api\/memos\/7$/);
  assert.ok(
    !calls.request.some((r) => r.method === "POST"),
    "editing must not create a second memo"
  );
});

test("editing never writes a local draft", async () => {
  const { wx } = createWx({ handler: server(EXISTING) });
  const { page, app } = loadPage("pages/editor/index.js", { wx });
  app.setBaseUrl("http://srv");
  app.setToken("tok");
  page.onLoad({ id: "7" });
  await flush();

  page.onContentInput({ detail: { value: "编辑中的文字" } });
  assert.strictEqual(wx.getStorageSync("memo_lite_draft"), "", "server-backed memos need no draft");
});

test("a failed edit load reports the reason instead of an empty editor", async () => {
  const { wx } = createWx({
    handler: async () => ({ statusCode: 404, data: { detail: "memo not found" } }),
  });
  const { page, app } = loadPage("pages/editor/index.js", { wx });
  app.setBaseUrl("http://srv");
  app.setToken("tok");
  page.onLoad({ id: "404" });
  await flush();

  assert.strictEqual(page.data.loading, false);
  assert.strictEqual(page.data.content, "");
  assert.strictEqual(page.data.error, "这条备忘已不存在");
});

test("an edit draft does not clobber a new memo's draft", async () => {
  const { wx } = createWx({ handler: server(EXISTING) });

  // The user first types a new, unsaved memo.
  const draftPage = loadPage("pages/editor/index.js", { wx }).page;
  draftPage.onContentInput({ detail: { value: "未保存的新备忘" } });
  assert.strictEqual(wx.getStorageSync("memo_lite_draft").content, "未保存的新备忘");

  // Now they open an existing memo to edit it.
  const editPage = loadPage("pages/editor/index.js", { wx }).page;
  editPage.onLoad({ id: "7" });
  flush();
  editPage.onContentInput({ detail: { value: "编辑中的文字" } });

  assert.strictEqual(
    wx.getStorageSync("memo_lite_draft").content,
    "未保存的新备忘",
    "the new-memo draft must survive"
  );
});

test("a fresh editor with no id still restores its draft", async () => {
  const { wx } = createWx({ handler: server(EXISTING) });

  const { page, app } = loadPage("pages/editor/index.js", { wx });
  app.setBaseUrl("http://srv");
  app.setToken("tok");
  // The draft belongs to an account, and only that account is shown it back.
  app.globalData.user = "alice";
  wx.setStorageSync("memo_lite_draft", { content: "上次的草稿", user: "alice" });
  page.onLoad();

  assert.strictEqual(page.data.content, "上次的草稿");
  assert.strictEqual(page.data.memoId, 0);
});

test("tapping 编辑 navigates to the editor with that memo's id", () => {
  const { wx, calls } = createWx({ handler: server(EXISTING) });
  const { page } = loadPage("pages/timeline/index.js", { wx });

  page.onEditMemo({ currentTarget: { dataset: { id: 42 } } });
  assert.deepStrictEqual(calls.navigate, [
    { type: "navigateTo", url: "/pages/editor/index?id=42" },
  ]);
});

test("tapping 编辑 without an id does nothing", () => {
  const { wx, calls } = createWx({ handler: server(EXISTING) });
  const { page } = loadPage("pages/timeline/index.js", { wx });

  page.onEditMemo({ currentTarget: { dataset: {} } });
  page.onEditMemo({ currentTarget: { dataset: { id: undefined } } });
  assert.deepStrictEqual(calls.navigate, []);
});
