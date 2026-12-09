/**
 * A backup nobody can put back is half a feature. The import takes the JSON the
 * export produced, and it has to refuse anything that is not one — a paste box
 * is easy to fill with the wrong thing.
 */

const test = require("node:test");
const assert = require("node:assert");

const { createWx } = require("./harness");
const { importMemos } = require("../miniprogram/utils/api");

function withServer(handler) {
  const { wx, calls } = createWx({ handler });
  globalThis.wx = wx;
  const app = { globalData: { baseUrl: "http://srv", token: "tok" } };
  globalThis.getApp = () => app;
  return { wx, calls };
}

function okServer(result) {
  return withServer(async () => ({ statusCode: 200, data: result }));
}

test("a backup file is sent to the server as memos", async () => {
  const { calls } = okServer({ imported: 2, skipped: 0 });
  const text = JSON.stringify({
    exported_at: "2024-01-01T00:00:00.000Z",
    count: 2,
    memos: [
      { id: 1, content: "one", tags: [] },
      { id: 2, content: "two", tags: ["work"] },
    ],
  });

  const result = await importMemos(text);

  assert.deepStrictEqual(result, { imported: 2, skipped: 0 });
  const sent = calls.request.filter((o) => o.url.endsWith("/api/import"));
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].method, "POST");
  assert.deepStrictEqual(sent[0].data.memos.length, 2);
});

test("text that is not JSON is refused before any request", async () => {
  const { calls } = okServer({ imported: 0, skipped: 0 });
  await assert.rejects(() => importMemos("just some notes"), /备份文件/);
  assert.strictEqual(calls.request.length, 0, "garbage was sent to the server");
});

test("JSON that is not a backup is refused", async () => {
  const { calls } = okServer({ imported: 0, skipped: 0 });
  await assert.rejects(() => importMemos(JSON.stringify({ hello: "world" })), /备份文件/);
  await assert.rejects(() => importMemos(JSON.stringify({ memos: "nope" })), /备份文件/);
  await assert.rejects(() => importMemos(""), /备份文件/);
  assert.strictEqual(calls.request.length, 0, "a file that is not a backup was sent");
});

test("an empty memo list is a real import of nothing", async () => {
  const { calls } = okServer({ imported: 0, skipped: 0 });
  const result = await importMemos(JSON.stringify({ memos: [] }));
  assert.deepStrictEqual(result, { imported: 0, skipped: 0 });
  assert.strictEqual(calls.request.length, 1);
});

// ---------------------------------------------------------------------------
// The timeline action that drives it.
// ---------------------------------------------------------------------------

const { loadPage } = require("./harness");

async function flush() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 30));
}

/**
 * A timeline whose modal answers with `content`, as the paste box would.
 */
function timelineWith(content, handler) {
  const { wx, calls } = createWx({
    __content: content,
    handler: handler || (async (url) => {
      if (url.endsWith("/api/import")) return { statusCode: 200, data: { imported: 2, skipped: 1 } };
      if (url.includes("/api/memos")) return { statusCode: 200, data: [] };
      if (url.includes("/api/tags")) return { statusCode: 200, data: [] };
      return { statusCode: 200, data: { username: "alice" } };
    }),
    showModal: (o) => {
      calls.modal.push(o);
      o.success && o.success({ confirm: true, content });
    },
  });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  page.onShow();
  return { page, app, calls };
}

test("the timeline offers a way to import", () => {
  const { page } = timelineWith("");
  assert.strictEqual(typeof page.onImport, "function", "there is no import action");
});

test("an import reports how many memos it added", async () => {
  const text = JSON.stringify({ memos: [{ id: 1, content: "one", tags: [] }] });
  const { page, calls } = timelineWith(text);
  await page.onImport();
  await flush();

  const toast = calls.toast.map((t) => t.title).join("|");
  assert.ok(toast.includes("已导入 2 条"), "the import did not say what it did: " + toast);
});

test("a backup with nothing new says so rather than claiming success", async () => {
  const nothingNew = JSON.stringify({ memos: [{ id: 1, content: "seen", tags: [] }] });
  const { page, calls } = timelineWith(
    nothingNew,
    async (url) => {
      if (url.endsWith("/api/import")) {
        return { statusCode: 200, data: { imported: 0, skipped: 3 } };
      }
      if (url.includes("/api/memos")) return { statusCode: 200, data: [] };
      if (url.includes("/api/tags")) return { statusCode: 200, data: [] };
      return { statusCode: 200, data: {} };
    }
  );
  await page.onImport();
  await flush();

  const toast = calls.toast.map((t) => t.title).join("|");
  assert.ok(!toast.includes("已导入"), "an empty import was reported as a success");
  assert.ok(toast.includes("跳过 3 条"), "the skipped count was not reported");
});

test("a file that is not a backup is refused without a request", async () => {
  const { page, calls } = timelineWith("not json at all");
  await page.onImport();
  await flush();

  const sent = calls.request.filter((o) => o.url.endsWith("/api/import"));
  assert.strictEqual(sent.length, 0, "garbage was sent to the server");
  assert.ok(
    calls.toast.some((t) => /备份文件/.test(t.title)),
    "the refusal was not explained"
  );
});

test("cancelling the paste box imports nothing", async () => {
  const { wx, calls } = createWx({
    handler: async () => ({ statusCode: 200, data: [] }),
    showModal: (o) => {
      calls.modal.push(o);
      o.success && o.success({ confirm: false, content: "" });
    },
  });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  page.onShow();
  await page.onImport();
  await flush();

  const sent = calls.request.filter((o) => o.url.endsWith("/api/import"));
  assert.strictEqual(sent.length, 0, "cancelling still imported");
});

// ---------------------------------------------------------------------------
// A file too big to be one of ours is refused before it is uploaded.
// ---------------------------------------------------------------------------

test("a backup far bigger than the cap is refused without a request", async () => {
  const { calls } = withServer(async () => ({ statusCode: 200, data: { imported: 0 } }));
  const tooBig = JSON.stringify({
    memos: Array.from({ length: 100001 }, (_, index) => ({ content: "m" + index })),
  });
  await assert.rejects(() => importMemos(tooBig), /太大/);
  assert.strictEqual(calls.request.length, 0, "an oversized file was uploaded anyway");
});

test("a backup right at the cap is still accepted", async () => {
  const { calls } = okServer({ imported: 0, skipped: 0 });
  const atCap = JSON.stringify({
    memos: Array.from({ length: 100000 }, (_, index) => ({ content: "m" + index })),
  });
  // Resolves rather than rejects: the cap is not off by one.
  const result = await importMemos(atCap);
  assert.deepStrictEqual(result, { imported: 0, skipped: 0 });
  assert.strictEqual(calls.request.length, 1);
});

test("the cap follows whatever the server advertises", async () => {
  const { syncLimits, LIMITS } = require("../miniprogram/utils/api");
  const before = LIMITS.import.max;
  try {
    syncLimits({ limits: { import_max: 5 } });
    const { calls } = okServer({ imported: 0, skipped: 0 });
    const six = JSON.stringify({ memos: [{ content: "a" }, { content: "b" }, { content: "c" },
      { content: "d" }, { content: "e" }, { content: "f" }] });
    await assert.rejects(() => importMemos(six), /太大/);
    assert.strictEqual(calls.request.length, 0);
  } finally {
    syncLimits({ limits: { import_max: before } });
  }
});

test("a server that advertises no import cap keeps the default", () => {
  const { syncLimits, LIMITS } = require("../miniprogram/utils/api");
  const before = LIMITS.import.max;
  try {
    assert.strictEqual(syncLimits({ limits: {} }), true);
    assert.strictEqual(LIMITS.import.max, before, "an empty limits block moved the cap");
  } finally {
    syncLimits({ limits: { import_max: before } });
  }
});
