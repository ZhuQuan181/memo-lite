/**
 * The editor reads a memo's earlier versions and can restore one. Only an
 * existing memo has a history; a restore is confirmed and issues a POST.
 */

const test = require("node:test");
const assert = require("node:assert");

const { createWx, loadPage, createChannel } = require("./harness");

async function flush() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 30));
}

const EXISTING = {
  id: 7,
  content: "现在的内容",
  tags: ["现在"],
  created_at: "2026-12-08T09:00:00",
  updated_at: "",
};

const REVISIONS = [
  { id: 9, content: "第二早", tags: ["二"], saved_at: "2026-02-02" },
  { id: 8, content: "最早", tags: [], saved_at: "2026-01-01" },
];

function server(opts = {}) {
  const revisions = opts.revisions || REVISIONS;
  return async (url, o) => {
    const pathname = new URL(url, "http://srv").pathname;
    if (/\/api\/memos\/\d+\/revisions$/.test(pathname)) {
      if (opts.revisionsFail) return { statusCode: 500, data: { detail: "boom" } };
      return { statusCode: 200, data: revisions };
    }
    if (/\/restore\/\d+$/.test(pathname)) {
      if (opts.restoreFail) return { statusCode: 500, data: { detail: "boom" } };
      return {
        statusCode: 200,
        data: { id: 7, content: "最早", tags: [], updated_at: "2026-12-08T10:00:00" },
      };
    }
    if (/\/api\/memos\/\d+$/.test(pathname)) {
      return { statusCode: 200, data: EXISTING };
    }
    return { statusCode: 200, data: [] };
  };
}

test("opening the history panel reads the revisions", async () => {
  const { wx } = createWx({ handler: server() });
  const { page, app } = loadPage("pages/editor/index.js", { wx });
  app.setBaseUrl("http://srv");
  app.setToken("tok");
  page.onLoad({ id: "7" });
  await flush();

  await page.onToggleHistory();
  await flush();

  assert.strictEqual(page.data.history, true);
  assert.strictEqual(page.data.revisions.length, 2);
  assert.strictEqual(page.data.historyBusy, false);
});

test("toggling the panel closed empties the revisions", async () => {
  const { wx } = createWx({ handler: server() });
  const { page, app } = loadPage("pages/editor/index.js", { wx });
  app.setBaseUrl("http://srv");
  app.setToken("tok");
  page.onLoad({ id: "7" });
  await flush();

  await page.onToggleHistory();
  await flush();
  page.onToggleHistory();

  assert.strictEqual(page.data.history, false);
  assert.strictEqual(page.data.revisions.length, 0);
});

test("a new memo has no history to open", async () => {
  const { wx, calls } = createWx({ handler: server() });
  const { page, app } = loadPage("pages/editor/index.js", { wx });
  app.setBaseUrl("http://srv");
  app.setToken("tok");
  page.onLoad({});
  await flush();

  await page.onToggleHistory();
  await flush();
  assert.strictEqual(page.data.history, false);
  assert.ok(
    !calls.request.some((r) => /revisions/.test(r.url)),
    "a new memo never asks for revisions"
  );
});

test("restoring asks to confirm, then POSTs and shows the restored content", async () => {
  const { wx, calls } = createWx({ handler: server() });
  const { page, app } = loadPage("pages/editor/index.js", { wx });
  app.setBaseUrl("http://srv");
  app.setToken("tok");
  page.onLoad({ id: "7" });
  await flush();
  await page.onToggleHistory();
  await flush();

  page.onTapRestore({ currentTarget: { dataset: { id: 8 } } });
  await flush();

  const post = calls.request.find((r) => r.method === "POST" && /restore\/8$/.test(r.url));
  assert.ok(post, "a restore is a POST to the restore endpoint");
  assert.strictEqual(page.data.content, "最早", "the restored content is on screen");
  assert.ok(
    wx && calls.toast.some((t) => /恢复/.test(t.title)),
    "the user is told the memo was restored"
  );
});

test("cancelling the restore confirmation does not restore", async () => {
  const { wx, calls } = createWx({ handler: server() });
  // The confirm dialog answers "no", so a restore must never be sent.
  wx.showModal = (o) => o.success && o.success({ confirm: false });
  const { page, app } = loadPage("pages/editor/index.js", { wx });
  app.setBaseUrl("http://srv");
  app.setToken("tok");
  page.onLoad({ id: "7" });
  await flush();
  await page.onToggleHistory();
  await flush();

  page.onTapRestore({ currentTarget: { dataset: { id: 8 } } });
  await flush();
  assert.ok(
    !calls.request.some((r) => r.method === "POST" && /restore/.test(r.url)),
    "a cancelled dialog restores nothing"
  );
});

test("a failed history read reports the reason", async () => {
  const { wx } = createWx({ handler: server({ revisionsFail: true }) });
  const { page, app } = loadPage("pages/editor/index.js", { wx });
  app.setBaseUrl("http://srv");
  app.setToken("tok");
  page.onLoad({ id: "7" });
  await flush();

  await page.onToggleHistory();
  await flush();
  assert.strictEqual(page.data.historyBusy, false);
  assert.ok(page.data.error, "the failure is shown");
});

test("a failed restore reports the reason and keeps the panel open", async () => {
  const { wx } = createWx({ handler: server({ restoreFail: true }) });
  const { page, app } = loadPage("pages/editor/index.js", { wx });
  app.setBaseUrl("http://srv");
  app.setToken("tok");
  page.onLoad({ id: "7" });
  await flush();
  await page.onToggleHistory();
  await flush();

  page.onTapRestore({ currentTarget: { dataset: { id: 8 } } });
  await flush();
  assert.strictEqual(page.data.history, true, "the panel stays open on failure");
  assert.ok(page.data.error, "the failure is shown");
});

test("a restore tells the timeline to patch the row in place with the new tags", async () => {
  const channel = createChannel();
  const { wx } = createWx({ handler: server() });
  const { page, app } = loadPage("pages/editor/index.js", { wx, channel });
  app.setBaseUrl("http://srv");
  app.setToken("tok");
  page.onLoad({ id: "7" });
  await flush();
  await page.onToggleHistory();
  await flush();

  const events = [];
  channel.on("memo:saved", (payload) => events.push(payload));

  page.onTapRestore({ currentTarget: { dataset: { id: 8 } } });
  await flush();

  assert.strictEqual(events.length, 1, "the restore announced itself");
  // A restore patches in place (a re-read would drop the paging window) and
  // carries the restored tags so the timeline re-checks any active tag filter.
  assert.strictEqual(events[0].reload, false, "a restore patches in place");
  assert.strictEqual(events[0].id, 7);
  assert.strictEqual(events[0].content, "最早");
  assert.deepStrictEqual(events[0].tags, [], "the restored tags travelled with it");
});

test("leaving an unedited existing memo does not prompt", async () => {
  const { wx, calls } = createWx({ handler: server() });
  const { page, app } = loadPage("pages/editor/index.js", { wx });
  app.setBaseUrl("http://srv");
  app.setToken("tok");
  page.onLoad({ id: "7" });
  await flush();

  let prompted = false;
  wx.showModal = () => { prompted = true; };
  page.onTapBack();
  assert.strictEqual(prompted, false, "an untouched edit leaves without a prompt");
  assert.ok(calls.navigate.some((c) => c.type === "back"), "it leaves");
});

test("leaving an edited memo asks before discarding, and a cancel keeps it", async () => {
  const { wx, calls } = createWx({ handler: server() });
  const { page, app } = loadPage("pages/editor/index.js", { wx });
  app.setBaseUrl("http://srv");
  app.setToken("tok");
  page.onLoad({ id: "7" });
  await flush();

  // Simulate typing: the content now differs from what was loaded.
  page.onContentInput({ detail: { value: "改过了", cursor: 3 } });

  let asked = false;
  wx.showModal = (o) => { asked = true; o.success({ confirm: false }); };
  page.onTapBack();
  assert.strictEqual(asked, true, "a dirty edit is confirmed");
  assert.ok(
    !calls.navigate.some((c) => c.type === "back"),
    "a cancel does not leave"
  );
});

test("confirming the discard leaves the edited memo", async () => {
  const { wx, calls } = createWx({ handler: server() });
  const { page, app } = loadPage("pages/editor/index.js", { wx });
  app.setBaseUrl("http://srv");
  app.setToken("tok");
  page.onLoad({ id: "7" });
  await flush();

  page.onContentInput({ detail: { value: "改过了", cursor: 3 } });
  wx.showModal = (o) => o.success({ confirm: true });
  page.onTapBack();
  assert.ok(calls.navigate.some((c) => c.type === "back"), "confirming leaves");
});
