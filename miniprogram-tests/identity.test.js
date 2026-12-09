/**
 * The timeline shows who is signed in. A failed lookup must not take the
 * memo list down with it — the list is the point of the screen.
 */

const test = require("node:test");
const assert = require("node:assert");

const { createWx, loadPage } = require("./harness");

async function flush() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 30));
}

function handlerFor(meResult, memoResult) {
  return async (url) => {
    // Match /api/me exactly: "/api/me" is a prefix of "/api/memos", and a
    // loose includes() would let the identity route swallow memo requests.
    const path = url.replace(/^https?:\/\/[^/]+/, "");
    if (path === "/api/me") return meResult;
    if (path === "/api/memos" || path.startsWith("/api/memos?")) {
      return memoResult || { statusCode: 200, data: [] };
    }
    if (url.includes("/api/tags")) return { statusCode: 200, data: [] };
    return { statusCode: 404, data: { detail: "not found" } };
  };
}

test("the timeline shows the signed-in username", async () => {
  const { wx } = createWx({
    handler: handlerFor({ statusCode: 200, data: { id: 1, username: "alice" } }),
  });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  page.onShow();
  await flush();

  assert.strictEqual(page.data.username, "alice");
  assert.strictEqual(app.globalData.user, "alice");
});

test("a failed identity lookup leaves the memo list intact", async () => {
  const memos = [
    { id: 1, content: "备忘", tags: [], created_at: "2026-12-08T09:00:00", updated_at: "" },
  ];
  const { wx } = createWx({
    handler: handlerFor(
      { statusCode: 500, data: { detail: "boom" } },
      { statusCode: 200, data: memos }
    ),
  });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  page.onShow();
  await flush();

  assert.strictEqual(page.data.username, "", "no name is better than a broken screen");
  assert.strictEqual(page.data.error, "", "the list must not inherit the identity error");
  assert.strictEqual(page.data.loading, false);
  assert.strictEqual(page.data.groups.length, 1, "the memo still renders");
});

test("a malformed /api/me body is ignored", async () => {
  const { wx } = createWx({ handler: handlerFor({ statusCode: 200, data: { nope: true } }) });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  page.onShow();
  await flush();

  assert.strictEqual(page.data.username, "");
});
