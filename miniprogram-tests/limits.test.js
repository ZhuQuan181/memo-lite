/**
 * The client must validate against the cap the running server actually
 * enforces, not against a number baked into the bundle.
 */

const test = require("node:test");
const assert = require("node:assert");

const api = require("../miniprogram/utils/api.js");
const { createWx, loadPage } = require("./harness");

async function flush() {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 20));
}

const DEFAULT_CONTENT_MAX = 20000;

test.afterEach(() => {
  // LIMITS is module state; never leak a synced value into the next test.
  api.LIMITS.content.max = DEFAULT_CONTENT_MAX;
});

test("the bundled default cap matches the server's pydantic limit", () => {
  assert.strictEqual(api.LIMITS.content.max, 20000);
  assert.strictEqual(api.LIMITS.password.min, 6);
  assert.strictEqual(api.LIMITS.username.max, 64);
});

test("syncLimits adopts the cap advertised by /api/health", () => {
  const ok = api.syncLimits({ status: "ok", limits: { content_max: 500 } });
  assert.strictEqual(ok, true);
  assert.strictEqual(api.LIMITS.content.max, 500);
});

test("validateMemo follows the synced cap, not the default", () => {
  api.syncLimits({ limits: { content_max: 100 } });
  assert.strictEqual(api.validateMemo("x".repeat(100), []), "");
  const problem = api.validateMemo("x".repeat(101), []);
  assert.match(problem, /内容最多 100 字/);
});

test("syncLimits ignores a malformed payload instead of breaking validation", () => {
  // An older server that does not advertise limits must not zero the cap out.
  assert.strictEqual(api.syncLimits(null), false);
  assert.strictEqual(api.syncLimits({}), false);
  assert.strictEqual(api.syncLimits({ limits: null }), false);
  assert.strictEqual(api.LIMITS.content.max, DEFAULT_CONTENT_MAX);
});

test("syncLimits ignores a nonsensical cap", () => {
  assert.strictEqual(api.syncLimits({ limits: { content_max: 0 } }), true);
  assert.strictEqual(api.LIMITS.content.max, DEFAULT_CONTENT_MAX);
  assert.strictEqual(api.syncLimits({ limits: { content_max: "abc" } }), true);
  assert.strictEqual(api.LIMITS.content.max, DEFAULT_CONTENT_MAX);
  assert.strictEqual(api.syncLimits({ limits: { content_max: -5 } }), true);
  assert.strictEqual(api.LIMITS.content.max, DEFAULT_CONTENT_MAX);
});

test("the login page syncs limits when the user tests the connection", async () => {
  const { wx } = createWx({
    handler: async () => ({
      statusCode: 200,
      data: { status: "ok", limits: { content_max: 777 } },
    }),
  });
  const { page, app } = loadPage("pages/login/index.js", { wx });
  app.setBaseUrl("http://srv");

  page.onBaseUrlInput({ detail: { value: "http://srv" } });
  await page.onTapPing();
  await flush();

  assert.strictEqual(api.LIMITS.content.max, 777);
});

test("a server without limits leaves the default cap in place", async () => {
  const { wx } = createWx({
    handler: async () => ({ statusCode: 200, data: { status: "ok" } }),
  });
  const { page, app } = loadPage("pages/login/index.js", { wx });
  app.setBaseUrl("http://srv");

  page.onBaseUrlInput({ detail: { value: "http://srv" } });
  await page.onTapPing();
  await flush();

  assert.strictEqual(api.LIMITS.content.max, DEFAULT_CONTENT_MAX);
});

/**
 * The page cap.
 *
 * The server clamps a request it will not honour, and a client on the far side of
 * that clamp cannot see it happened: a page of 200 asked for as 500 looks exactly
 * like the end of the list. Both halves matter — the client has to know the
 * ceiling, and it has to judge "is there more" by what came back rather than by
 * what it asked for.
 */
const DEFAULT_PAGE_MAX = 200;

test.afterEach(() => {
  api.LIMITS.page.max = DEFAULT_PAGE_MAX;
});

test("the bundled page ceiling matches the server's", () => {
  assert.strictEqual(api.LIMITS.page.max, DEFAULT_PAGE_MAX);
});

test("syncLimits adopts the page cap advertised by /api/health", () => {
  assert.strictEqual(api.syncLimits({ limits: { page_max: 25 } }), true);
  assert.strictEqual(api.LIMITS.page.max, 25);
});

test("syncLimits ignores a nonsensical page cap", () => {
  api.syncLimits({ limits: { page_max: 0 } });
  assert.strictEqual(api.LIMITS.page.max, DEFAULT_PAGE_MAX, "a zero ceiling was adopted");
  api.syncLimits({ limits: { page_max: "abc" } });
  assert.strictEqual(api.LIMITS.page.max, DEFAULT_PAGE_MAX, "a junk ceiling was adopted");
  api.syncLimits({ limits: { page_max: -3 } });
  assert.strictEqual(api.LIMITS.page.max, DEFAULT_PAGE_MAX, "a negative ceiling was adopted");
});

test("pageSize never asks for more than the server will hand out", () => {
  assert.strictEqual(api.pageSize(50), 50, "an ordinary request was clamped");
  assert.strictEqual(api.pageSize(500), DEFAULT_PAGE_MAX, "an oversized request was not clamped");
  api.syncLimits({ limits: { page_max: 25 } });
  assert.strictEqual(api.pageSize(50), 25, "the clamping ignored the advertised ceiling");
});

test("pageSize falls back when handed nonsense", () => {
  assert.strictEqual(api.pageSize(0), 20);
  assert.strictEqual(api.pageSize(-1), 20);
  assert.strictEqual(api.pageSize(undefined), 20);
  assert.strictEqual(api.pageSize("abc"), 20);
});

/**
 * The timeline asks for a page and decides whether there is more behind it. With
 * a server whose ceiling is below the page the timeline wants, a short answer can
 * only mean the list ran out — which is the whole point of clamping the request.
 */
function bootCappedTimeline(ceiling, total) {
  const rows = [];
  for (let i = 0; i < total; i += 1) {
    rows.push({
      id: total - i,
      content: "备忘 " + (total - i),
      tags: [],
      created_at: "2026-12-08T09:00:00.000+00:00",
      updated_at: "",
    });
  }
  const asked = [];
  const { wx } = createWx({
    handler: async (url) => {
      if (url.includes("/api/memos")) {
        const params = new URL(url, "http://srv").searchParams;
        const limit = Number(params.get("limit") || 20);
        asked.push(limit);
        const cursor = Number(params.get("cursor") || 0);
        const below = cursor > 0 ? rows.filter((row) => row.id < cursor) : rows;
        return { statusCode: 200, data: below.slice(0, limit) };
      }
      return { statusCode: 200, data: [] };
    },
  });
  return { wx, asked };
}

test("the timeline pages honestly against a server with a low ceiling", async () => {
  // 400 rows in the list, a server that will not hand out more than 10 at a time.
  // An unclamped request would be answered with 10 rows and read as "this is the
  // end", leaving 390 memos unreachable.
  const { wx, asked } = bootCappedTimeline(10, 400);
  api.syncLimits({ limits: { page_max: 10 } });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  page.onShow();
  await flush();

  assert.strictEqual(asked[0], 10, "the first request ignored the server's ceiling");
  assert.strictEqual(page.data.hasMore, true, "a capped page was read as the end of the list");

  for (let i = 0; i < 3; i += 1) {
    page.onReachBottom();
    await flush();
  }
  assert.strictEqual(page.data.groups.reduce((sum, g) => sum + g.memos.length, 0), 40);
  assert.strictEqual(page.data.hasMore, true, "the list stopped early");
});

test("a short page below the ceiling still means the end", async () => {
  // Clamping must not invent more rows than exist: with 25 memos and a page of 20,
  // the second page is five rows and there is nothing behind it.
  const { wx, asked } = bootCappedTimeline(200, 25);
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  page.onShow();
  await flush();
  assert.strictEqual(asked[0], 20, "the ordinary page size was changed");

  page.onReachBottom();
  await flush();

  assert.strictEqual(page.data.groups.reduce((sum, g) => sum + g.memos.length, 0), 25);
  assert.strictEqual(page.data.hasMore, false, "the list claimed more rows than it holds");
});
