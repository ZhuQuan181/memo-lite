/**
 * A notes app that cannot hand the notes back is a dead end. The export has to
 * be reachable from the timeline, and it has to say what it did — an export
 * that fails quietly looks exactly like one that worked.
 */

const test = require("node:test");
const assert = require("node:assert");

const { createWx, loadPage } = require("./harness");

async function flush() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 30));
}

/** A timeline with two memos and a server that serves /api/export. */
function timeline(opts = {}) {
  const { wx, calls } = createWx({
    handler: async (url, options) => {
      if (url.endsWith("/api/export")) {
        if (opts.exportFails) return { statusCode: 500, data: { detail: "boom" } };
        return {
          statusCode: 200,
          data: {
            exported_at: "2024-01-01T00:00:00.000Z",
            count: 2,
            memos: [
              { id: 1, content: "one", tags: [] },
              { id: 2, content: "two #work", tags: ["work"] },
            ],
          },
        };
      }
      if (url.includes("/api/memos")) {
        return {
          statusCode: 200,
          data: [
            { id: 1, content: "one", tags: [], created_at: "2024-01-01T00:00:00Z" },
            { id: 2, content: "two", tags: [], created_at: "2024-01-01T01:00:00Z" },
          ],
        };
      }
      if (url.includes("/api/tags")) return { statusCode: 200, data: [] };
      if (url.includes("/api/media/cleanup")) {
        return { statusCode: 200, data: { removed: 3, scanned: 5, freed_bytes: 100 } };
      }
      return { statusCode: 200, data: { username: "alice" } };
    },
  });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  page.onShow();
  return { page, app, wx, calls };
}

test("the timeline offers a way to export", () => {
  const { page } = timeline();
  assert.strictEqual(
    typeof page.onExport,
    "function",
    "there is no export action on the timeline"
  );
});

test("exporting copies the whole account to the clipboard", async () => {
  const { page, wx, calls } = timeline();
  await page.onExport();
  await flush();

  const copied = calls.clipboard;
  assert.strictEqual(copied.length, 1, "the export was not put on the clipboard");
  const parsed = JSON.parse(copied[0]);
  assert.strictEqual(parsed.count, 2);
  assert.deepStrictEqual(parsed.memos[1].tags, ["work"]);
  assert.ok(parsed.exported_at, "the backup carries no timestamp");
});

test("a failed export says so instead of pretending", async () => {
  const { page, calls } = timeline({ exportFails: true });
  await page.onExport();
  await flush();

  assert.strictEqual(calls.clipboard.length, 0, "a failed export was copied anyway");
  assert.strictEqual(calls.toast.length, 1, "the failure was not reported");
});

test("exporting twice is one request, not two", async () => {
  // The request is on the wire while the user is still tapping; a second one
  // would copy the same document twice and hide which tap produced it.
  const { page, calls } = timeline();
  const first = page.onExport();
  const second = page.onExport();
  await Promise.all([first, second]);
  await flush();

  const exports = calls.request.filter((o) => o.url.endsWith("/api/export"));
  assert.strictEqual(exports.length, 1, "the export was requested more than once");
});

test("the ZIP backup is downloaded with the session and shared as a file", async () => {
  const { page, calls } = timeline();
  await page.onExportZip();
  await flush();

  assert.strictEqual(calls.downloadFile.length, 1);
  assert.match(calls.downloadFile[0].url, /\/api\/export\?include_media=true$/);
  assert.strictEqual(calls.downloadFile[0].header.authorization, "Bearer tok");
  assert.strictEqual(calls.shareFileMessage.length, 1);
  assert.strictEqual(calls.shareFileMessage[0].fileName, "memo-lite-backup.zip");
  assert.ok(calls.toast.some((t) => t.title === "备份已发送"));
});

test("a failed ZIP download is reported and nothing is shared", async () => {
  const { wx, calls } = createWx({
    __download: { statusCode: 500 },
    handler: async () => ({ statusCode: 200, data: [] }),
  });
  const { app } = loadPage("pages/timeline/index.js", { wx, onShow: false });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  const { page } = loadPage("pages/timeline/index.js", {
    wx,
    app,
    onShow: false,
  });
  await page.onExportZip();
  assert.strictEqual(calls.shareFileMessage.length, 0);
  assert.ok(calls.toast.some((t) => t.title === "备份下载失败"));
  assert.strictEqual(page.exportingZip, null, "the in-flight guard is cleared");
});

test("cleanup asks first, then deletes unreferenced media", async () => {
  const { page, calls } = timeline();
  // The timeline's handler answers /api/media/cleanup with a count.
  await page.onCleanupMedia();
  await flush();

  const posts = calls.request.filter((o) => o.url.includes("/api/media/cleanup"));
  assert.strictEqual(posts.length, 1);
  assert.strictEqual(posts[0].method, "POST");
  assert.ok(calls.toast.some((t) => /已清理/.test(t.title)));
});

test("cancelling the cleanup confirmation sends nothing", async () => {
  const { wx, calls } = createWx({
    __confirm: false,
    handler: async () => ({ statusCode: 200, data: { removed: 2 } }),
  });
  const { app } = loadPage("pages/timeline/index.js", { wx, onShow: false });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  const page = loadPage("pages/timeline/index.js", { wx, app, onShow: false }).page;
  await page.onCleanupMedia();
  assert.strictEqual(
    calls.request.filter((o) => o.url.includes("/api/media/cleanup")).length,
    0
  );
});

test("a ZIP backup file is read and posted as a raw restore", async () => {
  const { wx, calls } = createWx({
    __file: { path: "/tmp/backup.zip", name: "backup.zip", size: 500 },
    handler: async (url) => {
      if (url.includes("/api/import/zip")) {
        return { statusCode: 200, data: { imported: 2, skipped: 0, media_restored: 3 } };
      }
      return { statusCode: 200, data: [] };
    },
  });
  const { app } = loadPage("pages/timeline/index.js", { wx, onShow: false });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  const page = loadPage("pages/timeline/index.js", { wx, app, onShow: false }).page;
  await page.onImportZip();
  await flush();

  assert.strictEqual(calls.chooseMessageFile.length, 1);
  const post = calls.request.find((o) => o.url.includes("/api/import/zip"));
  assert.ok(post, "the archive was posted");
  assert.strictEqual(post.method, "POST");
  assert.strictEqual(post.header["content-type"], "application/zip");
  assert.strictEqual(post.header.authorization, "Bearer tok");
  assert.ok(calls.toast.some((t) => /已恢复 2 条/.test(t.title)));
  assert.ok(calls.toast.some((t) => /3 个附件/.test(t.title)));
});

test("the backup button menu offers download and restore", async () => {
  const { wx, calls } = createWx({
    __actionIndex: 1,
    __file: { path: "/tmp/backup.zip", name: "backup.zip", size: 500 },
    handler: async (url) => {
      if (url.includes("/api/import/zip")) {
        return { statusCode: 200, data: { imported: 1, skipped: 0, media_restored: 0 } };
      }
      return { statusCode: 200, data: [] };
    },
  });
  const { app } = loadPage("pages/timeline/index.js", { wx, onShow: false });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  const page = loadPage("pages/timeline/index.js", { wx, app, onShow: false }).page;
  page.onBackupMenu();
  await flush();

  assert.strictEqual(calls.actionSheet.length, 1);
  assert.deepStrictEqual(calls.actionSheet[0].itemList, [
    "下载完整备份",
    "从备份文件恢复",
  ]);
  assert.ok(calls.request.some((o) => o.url.includes("/api/import/zip")));
});
