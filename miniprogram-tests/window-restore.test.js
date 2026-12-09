/**
 * Coming back to the timeline must not throw the user to the top of the list.
 * 
 *  onShow() used to call load() unconditionally, so returning from the editor —
 *  or from WeChat entirely — reset the window to the first page. Someone reading
 *  page three tapped a memo to fix one character, saved, and came back to find
 *  their place gone. Re-reading is only right when the list itself changed,
 *  which is what the editor now says through the event channel.
 */

const test = require("node:test");
const assert = require("node:assert");

const { createWx, loadPage, createChannel } = require("./harness");

const PAGE = "pages/timeline/index.js";
const EDITOR = "pages/editor/index.js";

/** A server with `total` memos, newest first, ids running down from total. */
function pagedServer(total) {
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
  return {
    rows: all,
    handler: async (url, opts) => {
      const method = (opts && opts.method) || "GET";
      const path = new URL(url, "http://srv").pathname;
      const single = /^\/api\/memos\/(\d+)$/.exec(path);
      if (single && method === "GET") {
        const row = all.find((candidate) => candidate.id === Number(single[1]));
        if (!row) return { statusCode: 404, data: { detail: "memo not found" } };
        return { statusCode: 200, data: row };
      }
      if (url.includes("/api/memos")) {
        if (method === "PUT") {
          const id = Number(url.split("/").pop());
          // wx hands api.js the body as an object, not as text.
          const body = typeof opts.data === "string" ? JSON.parse(opts.data || "{}") : opts.data || {};
          const row = all.find((candidate) => candidate.id === id);
          if (row) {
            row.content = body.content;
            row.tags = body.tags || [];
            row.updated_at = "2026-12-08T23:00:00";
          }
          return { statusCode: 200, data: row };
        }
        const params = new URL(url, "http://x").searchParams;
        const limit = Number(params.get("limit") || 20);
        const cursor = Number(params.get("cursor") || 0);
        let rows = all;
        if (cursor > 0) rows = all.filter((row) => row.id < cursor);
        return { statusCode: 200, data: rows.slice(0, limit) };
      }
      if (url.includes("/api/tags")) return { statusCode: 200, data: [] };
      return { statusCode: 404, data: { detail: "not found" } };
    },
  };
}

async function flush() {
  for (let i = 0; i < 16; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 40));
}

function rowsOf(page) {
  return page.data.groups.reduce((sum, group) => sum + group.memos.length, 0);
}

function idsOf(page) {
  return page.data.groups.flatMap((group) => group.memos.map((memo) => memo.id));
}

/** A timeline three pages deep over ids 100..1, so the window sits at 41. */
async function deepTimeline() {
  const server = pagedServer(100);
  const { wx } = createWx({ handler: server.handler });
  const channel = createChannel();
  const { page, app } = loadPage(PAGE, { wx, channel });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  page.onLoad();
  page.onShow();
  await flush();
  page.onReachBottom();
  await flush();
  page.onReachBottom();
  await flush();
  return { page, app, wx, server, channel };
}

test("returning from the editor keeps the window the user paged to", async () => {
  const { page } = await deepTimeline();
  assert.strictEqual(rowsOf(page), 60, "setup: three pages on screen");

  // The user opens a memo, fixes a character, and the editor goes back.
  page.onShow();
  await flush();

  assert.strictEqual(rowsOf(page), 60, "coming back reset the timeline to page one");
  assert.strictEqual(page.pageCursor, 41, "the window moved while the user was away");
});

test("backgrounding WeChat keeps the window too", async () => {
  // There is no editor in the loop here: the app was simply hidden and shown
  // again, and nothing about the data has changed.
  const { page } = await deepTimeline();
  page.onShow();
  await flush();
  assert.strictEqual(rowsOf(page), 60, "a plain resumption threw the window away");
});

test("a cold start still loads", async () => {
  // The guard must not stop the very first load: with nothing on screen there
  // is no window to preserve.
  const server = pagedServer(50);
  const { wx } = createWx({ handler: server.handler });
  const { page, app } = loadPage(PAGE, { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  page.onShow();
  await flush();
  assert.strictEqual(rowsOf(page), 20, "the first page never arrived");
});

test("an amendment patches its row without re-reading", async () => {
  const { page, channel } = await deepTimeline();
  const before = rowsOf(page);

  channel.emit("memo:saved", {
    id: 60,
    content: "备忘 60（改过了）",
    tags: [],
    updatedAt: "2026-12-08T23:00:00",
    reload: false,
  });

  const row = page.data.groups
    .flatMap((group) => group.memos)
    .find((memo) => memo.id === 60);
  assert.ok(row, "the edited row disappeared from the screen");
  assert.strictEqual(row.content, "备忘 60（改过了）", "the row was not patched");
  assert.strictEqual(rowsOf(page), before, "the edit changed how many rows are on screen");
});

test("an amendment outside the active tag filter leaves the list", async () => {
  // A row that no longer answers the filter cannot stay: the server would never
  // have returned it. Dropping it in place still leaves the cursor alone,
  // because the cursor names the oldest row, not the newest.
  const { page, channel } = await deepTimeline();
  page.setData({ activeTag: "生活" });

  channel.emit("memo:saved", {
    id: 60,
    content: "备忘 60",
    tags: ["工作"],
    reload: false,
  });

  const ids = idsOf(page);
  assert.strictEqual(ids.includes(60), false, "a row the filter rejects stayed on screen");
  assert.strictEqual(ids.length, 59, "the wrong row was removed");
});

test("an inline #tag in the search recheck does not drop a matching row", async () => {
  // A "#备忘 60" search filters by tag "备忘" plus the words "60". The recheck
  // has to split the query the way the server does; testing the raw string
  // against the body would never find the literal "#备忘" and drop the row.
  const server = async (url) => {
    if (url.includes("/api/memos")) return { statusCode: 200, data: [] };
    if (url.includes("/api/tags")) return { statusCode: 200, data: [] };
    return { statusCode: 404, data: { detail: "not found" } };
  };
  const { wx } = createWx({ handler: server });
  const channel = createChannel();
  const { page, app } = loadPage(PAGE, { wx, channel });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  // onLoad subscribes to memo:saved; onShow loads (empty here). Then seed one
  // row on screen that carries the tag the query names.
  page.onLoad();
  page.onShow();
  await flush();
  page.setData({ query: "#备忘 60" });
  page.accumulated = [
    { id: 7, content: "备忘 60 号", tags: ["备忘"], created_at: "2026-12-08T09:00:00", updated_at: "" },
  ];
  page.renderAccumulated();

  // An edit that keeps the tag and the word must stay on screen.
  channel.emit("memo:saved", {
    id: 7,
    content: "备忘 60 号（改）",
    tags: ["备忘"],
    reload: false,
  });
  assert.ok(idsOf(page).includes(7), "a still-matching row was dropped by the raw-string recheck");

  // An edit that drops the tag must leave the list.
  channel.emit("memo:saved", {
    id: 7,
    content: "备忘 60 号",
    tags: [],
    reload: false,
  });
  assert.strictEqual(idsOf(page).includes(7), false, "a row the tag no longer matches stayed");
});

test("a new memo re-reads from the top", async () => {
  const { page, channel } = await deepTimeline();

  channel.emit("memo:saved", { id: 0, content: "brand new", reload: true });
  await flush();

  assert.strictEqual(rowsOf(page), 20, "the list was not re-read for a new memo");
  assert.strictEqual(page.pageCursor, 81, "the window does not describe the first page");
});

test("the editor tells the timeline a memo landed", async () => {
  // The other half of the round trip. Without this the timeline's guard would
  // keep a stale list forever after a save.
  const server = pagedServer(5);
  const channel = createChannel();
  const { wx } = createWx({ handler: server.handler });
  const { page: editor, app } = loadPage(EDITOR, { wx, channel });
  app.setToken("tok");
  app.setBaseUrl("http://srv");

  const events = [];
  channel.on("memo:saved", (payload) => events.push(payload));

  editor.onLoad({});
  editor.onContentInput({ detail: { value: "新的一条" } });
  await flush();
  await editor.onTapSave();
  await flush();

  assert.strictEqual(events.length, 1, "the save never announced itself");
  assert.strictEqual(events[0].reload, true, "a new memo must ask for a re-read");
  assert.strictEqual(events[0].content, "新的一条", "the editor did not say what it wrote");
});

test("an edit does not ask the timeline to re-read", async () => {
  // An amendment changes no ordering, so a re-read would cost the user their
  // place in the list for nothing.
  const server = pagedServer(5);
  const channel = createChannel();
  const { wx } = createWx({ handler: server.handler });
  const { page: editor, app } = loadPage(EDITOR, { wx, channel });
  app.setToken("tok");
  app.setBaseUrl("http://srv");

  const events = [];
  channel.on("memo:saved", (payload) => events.push(payload));

  editor.onLoad({ id: "3" });
  await flush();
  editor.onContentInput({ detail: { value: "改过的" } });
  await flush();
  await editor.onTapSave();
  await flush();

  assert.strictEqual(events.length, 1);
  assert.strictEqual(events[0].reload, false, "an edit must patch in place");
  assert.strictEqual(events[0].id, 3, "the editor did not say which row it amended");
  assert.deepStrictEqual(events[0].tags, [], "the tags the row now wear are missing");
});

test("a failed save announces nothing", async () => {
  // A rejected edit leaves the row as it was, so the timeline must be left
  // alone. Announcing a save that did not happen would silently rewrite a row
  // the server never accepted.
  const channel = createChannel();
  const { wx } = createWx({
    handler: async (url) => {
      const path = new URL(url, "http://srv").pathname;
      if (path === "/api/memos/3") {
        return { statusCode: 500, data: { detail: "server fell over" } };
      }
      return { statusCode: 404, data: { detail: "not found" } };
    },
  });
  const { page: editor, app } = loadPage(EDITOR, { wx, channel });
  app.setToken("tok");
  app.setBaseUrl("http://srv");

  const events = [];
  channel.on("memo:saved", (payload) => events.push(payload));

  editor.onLoad({ id: "3" });
  await flush();
  editor.onContentInput({ detail: { value: "改过的" } });
  await flush();
  await editor.onTapSave();
  await flush();

  assert.strictEqual(events.length, 0, "a save that did not land still announced itself");
  assert.strictEqual(editor.data.busy, false, "the editor is stuck spinning after a failure");
  assert.ok(editor.data.error, "the failure was not shown");
});

test("a timeline opened without a channel still works", async () => {
  // The editor can be opened from anywhere. Its save must not throw because
  // nobody was listening.
  const server = pagedServer(5);
  const { wx } = createWx({ handler: server.handler });
  const { page: editor, app } = loadPage(EDITOR, { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  editor.getOpenerEventChannel = () => ({ emit() {} });

  editor.onLoad({});
  editor.onContentInput({ detail: { value: "没有频道" } });
  await flush();
  await editor.onTapSave();
  await flush();

  assert.strictEqual(editor.data.error, "", "a missing listener broke the save");
});
