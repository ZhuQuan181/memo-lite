/**
 * The editor owns a deferred navigateBack and a local draft. Both must be
 * cleaned up, or they leak into the next page the user visits.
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

test("leaving before the deferred navigateBack cancels it", async () => {
  const { wx, calls } = createWx({
    handler: async () => ({ statusCode: 201, data: { id: 7 } }),
  });
  const { page, app } = loadPage("pages/editor/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");

  page.onContentInput({ detail: { value: "记下这件事" } });
  await page.onTapSave();
  await flush();
  assert.deepStrictEqual(calls.navigate, [], "not yet navigated");

  page.onUnload();
  await new Promise((r) => setTimeout(r, 700));
  assert.deepStrictEqual(
    calls.navigate,
    [],
    "a pending navigateBack must not fire into the next page"
  );
});

test("saving a new memo clears the draft", async () => {
  const { wx, calls } = createWx({
    handler: async () => ({ statusCode: 201, data: { id: 7 } }),
  });
  const { page, app } = loadPage("pages/editor/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");

  page.onContentInput({ detail: { value: "记下这件事" } });
  assert.ok(wx.getStorageSync("memo_lite_draft"), "the draft is kept while typing");

  await page.onTapSave();
  await flush();
  assert.strictEqual(wx.getStorageSync("memo_lite_draft"), "");
});

test("a failed save keeps the draft so nothing typed is lost", async () => {
  const { wx } = createWx({ handler: async () => ({ statusCode: 500, data: {} }) });
  const { page, app } = loadPage("pages/editor/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");

  page.onContentInput({ detail: { value: "别丢下我" } });
  await page.onTapSave();
  await flush();

  assert.ok(wx.getStorageSync("memo_lite_draft").content.includes("别丢下我"));
  assert.strictEqual(page.data.busy, false, "the save button must become tappable again");
});

test("editing an existing memo never writes a new-memo draft", async () => {
  const { wx, calls } = createWx({
    handler: async (url, options) => {
      if (options.method === "GET") {
        return {
          statusCode: 200,
          data: {
            id: 9,
            content: "旧内容",
            tags: [],
            created_at: "2026-12-08T09:00:00.000+00:00",
            updated_at: "2026-12-08T09:00:00.000+00:00",
          },
        };
      }
      return { statusCode: 200, data: { id: 9, content: "新内容", tags: [] } };
    },
  });
  const { page, app } = loadPage("pages/editor/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  page.onLoad({ id: "9" });
  await flush();

  assert.strictEqual(page.data.content, "旧内容");
  page.onContentInput({ detail: { value: "新内容" } });
  assert.strictEqual(wx.getStorageSync("memo_lite_draft"), "", "editing must not touch the draft");
  // Two GETs: the memo itself and the quick-tag bar's tag list. The draft
  // written by a previous new-memo session must not resurface.
  assert.deepStrictEqual(calls.request.map((r) => r.method), ["GET", "GET"]);
  assert.ok(
    calls.request.some((r) => r.url.endsWith("/api/memos/9")),
    "the memo is read"
  );
  assert.ok(
    calls.request.some((r) => r.url.endsWith("/api/tags")),
    "the quick-tag bar reads the tag list"
  );
});

test("a malformed id does not open a broken editor", async () => {
  const { wx, calls } = createWx();
  const { page, app } = loadPage("pages/editor/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");

  page.onLoad({ id: "abc" });
  await flush();
  // A NaN id must not turn into a broken memo request; the only call is the
  // quick-tag bar's tag list, which never carries the bad id.
  assert.deepStrictEqual(
    calls.request.filter((r) => /\/api\/memos\//.test(r.url)),
    [],
    "NaN must not be requested as a memo"
  );
});

test("the quick-tag bar files a note under an existing tag as a manual tag", async () => {
  const { wx } = createWx({
    handler: async (url, options) => {
      const path = url.replace(/^https?:\/\/[^/]+/, "");
      if (path === "/api/tags") {
        return {
          statusCode: 200,
          data: [
            { name: "work", count: 3 },
            { name: "home", count: 1 },
          ],
        };
      }
      return { statusCode: 200, data: {} };
    },
  });
  const { page, app } = loadPage("pages/editor/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  page.onLoad({});
  await flush();

  // The bar lists the account's tags, newest first as the server returns them.
  assert.deepStrictEqual(page.data.quickTags, ["work", "home"]);

  // Tapping a tag files it as a manual tag, leaving the body text alone.
  page.onContentInput({ detail: { value: "buy milk", cursor: 8 } });
  page.onTapQuickTagManual({ currentTarget: { dataset: { tag: "work" } } });
  assert.strictEqual(page.data.content, "buy milk", "the body is not touched");
  assert.deepStrictEqual(page.data.manualTags, ["work"]);
  assert.strictEqual(page.data.tagInput, "work", "the field mirrors the manual list");

  // Tapping the same tag again is idempotent — no duplicate chip.
  page.onTapQuickTagManual({ currentTarget: { dataset: { tag: "work" } } });
  assert.deepStrictEqual(page.data.manualTags, ["work"]);
});

test("app.wxss owns the page tokens every page shares", () => {
  const global = fs.readFileSync(path.join(MP_ROOT, "app.wxss"), "utf8");
  assert.match(global, /^page \{/m, "app.wxss must declare the page rule");

  for (const file of ["timeline", "editor", "login"]) {
    const wxss = fs.readFileSync(
      path.join(MP_ROOT, "pages", file, "index.wxss"),
      "utf8"
    );
    assert.ok(
      !/^page \{/m.test(wxss),
      file + " re-declares page{}; it belongs in app.wxss"
    );
  }
});

test("fixed elements clear the home indicator", () => {
  const timeline = fs.readFileSync(
    path.join(MP_ROOT, "pages/timeline/index.wxss"),
    "utf8"
  );
  const fab = /\.fab \{[^}]*\}/.exec(timeline)[0];
  assert.match(
    fab,
    /bottom: calc\([^)]*safe-area-inset-bottom\)/,
    "the floating button would sit under the home indicator"
  );
});

test("a memo that failed to load can be retried from the editor", async () => {
  // The error screen for an existing memo offered only 返回. The memo the user
  // tapped is reachable — it exists on the server — so the natural next move is
  // to ask again, and making them go back to the list to do it throws away the
  // place they were.
  let attempts = 0;
  const { wx, calls } = createWx({
    handler: async (url, options) => {
      const path = url.replace(/^https?:\/\/[^/]+/, "");
      if (path === "/api/memos/7" && (options.method || "GET") === "GET") {
        attempts += 1;
        if (attempts === 1) return { statusCode: 500, data: { detail: "boom" } };
        return {
          statusCode: 200,
          data: {
            id: 7,
            content: "终于读到了",
            tags: [],
            created_at: "2026-12-08T09:00:00.000+00:00",
            updated_at: "2026-12-08T09:00:00.000+00:00",
          },
        };
      }
      return { statusCode: 200, data: [] };
    },
  });
  const { page, app } = loadPage("pages/editor/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");

  page.onLoad({ id: "7" });
  await flush();
  assert.strictEqual(page.data.error, "boom");
  assert.strictEqual(page.data.loading, false);

  // The retry has to re-read the same memo, not open a blank new one.
  await page.onRetryLoad();
  await flush();

  assert.strictEqual(attempts, 2, "the retry must ask for the memo again");
  assert.strictEqual(page.data.error, "", "a good load clears the old error");
  assert.strictEqual(page.data.loading, false);
  assert.strictEqual(page.data.content, "终于读到了");
  assert.strictEqual(page.data.memoId, 7);
});

test("a retry that fails again keeps the error and stays retryable", async () => {
  const { wx } = createWx({
    handler: async () => ({ statusCode: 503, data: { detail: "服务器出错了" } }),
  });
  const { page, app } = loadPage("pages/editor/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");

  page.onLoad({ id: "7" });
  await flush();
  assert.strictEqual(page.data.error, "服务器出错了");

  await page.onRetryLoad();
  await flush();

  assert.strictEqual(page.data.error, "服务器出错了");
  assert.strictEqual(page.data.loading, false, "the spinner must not be left on");
  assert.strictEqual(page.data.content, "");
});

test("a retry while one is already running does not double-fetch", async () => {
  let gets = 0;
  const { wx } = createWx({
    handler: async (url, options) => {
      const path = url.replace(/^https?:\/\/[^/]+/, "");
      if (path === "/api/memos/7" && (options.method || "GET") === "GET") {
        gets += 1;
        await new Promise((r) => setTimeout(r, 20));
        return { statusCode: 200, data: { id: 7, content: "x", tags: [] } };
      }
      return { statusCode: 200, data: [] };
    },
  });
  const { page, app } = loadPage("pages/editor/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");

  page.onLoad({ id: "7" });
  // Fire the retry while the first load is still in flight.
  await page.onRetryLoad();
  await flush();

  assert.strictEqual(gets, 1, "a load already on the wire must not be duplicated");
});

test("a memo that failed to load cannot be saved over", async () => {
  // data.memoId is now set before the fetch, so the error screen can offer a
  // retry. That also means the editor knows which memo it was bound to even
  // though nothing loaded — and a save in that state would PUT an empty body
  // over a memo the user never saw. The WXML hides the textarea in that state;
  // this is the logic-level backstop for a handler that fires anyway.
  const { wx, calls } = createWx({
    handler: async () => ({ statusCode: 500, data: { detail: "boom" } }),
  });
  const { page, app } = loadPage("pages/editor/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");

  page.onLoad({ id: "7" });
  await flush();
  assert.strictEqual(page.data.memoId, 7);
  assert.strictEqual(page.data.content, "");

  await page.onTapSave();
  await flush();

  assert.strictEqual(
    calls.request.filter((r) => r.method === "PUT" || r.method === "POST").length,
    0,
    "nothing may be written over a memo that never loaded"
  );
  assert.strictEqual(page.data.error, "写点什么再保存", "the blank body is what stops it");
});
