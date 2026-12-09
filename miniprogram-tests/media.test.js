/**
 * Image attachments in the mini program: the pure insert/strip helpers and the
 * editor's pick -> read -> upload -> insert flow, driven through the harness.
 */

const test = require("node:test");
const assert = require("node:assert");

const { createWx, loadPage } = require("./harness");
const { stripImages, insertBlock } = require("../miniprogram/utils/format");

async function flush() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 30));
}

function mediaServer(opts = {}) {
  return async (url) => {
    if (url.includes("/api/media")) {
      if (opts.uploadFails) {
        return { statusCode: 415, data: { detail: "unsupported image type" } };
      }
      return {
        statusCode: 201,
        data: { url: "/api/media/a.png?sig=x", name: "a.png", size: 100 },
      };
    }
    if (url.includes("/api/tags")) return { statusCode: 200, data: [] };
    return { statusCode: 200, data: [] };
  };
}

function loadEditor(wx) {
  const { page, app } = loadPage("pages/editor/index.js", { wx, onShow: false });
  app.setToken("tok");
  app.setBaseUrl("http://srv:8100");
  page.setData({ content: "", caret: 0 });
  return page;
}

test("stripImages replaces an image marker with a placeholder", () => {
  assert.strictEqual(
    stripImages("看图 ![图](/api/media/a.png?sig=x) 结束"),
    "看图 🖼 图片 结束"
  );
  assert.strictEqual(stripImages("没有图片"), "没有图片");
});

test("insertBlock puts a block on its own lines", () => {
  const first = insertBlock("前文", "BLOCK", 2);
  assert.strictEqual(first.content, "前文\nBLOCK");
  const middle = insertBlock("ab", "BLOCK", 1);
  assert.strictEqual(middle.content, "a\nBLOCK\nb");
});

test("picking an image uploads it and inserts the markdown", async () => {
  const { wx, calls } = createWx({
    __image: { path: "/tmp/p.png", size: 100 },
    handler: mediaServer(),
  });
  const page = loadEditor(wx);
  page.onTapImage();
  await flush();

  assert.strictEqual(calls.chooseMedia.length, 1);
  assert.strictEqual(calls.readFile.length, 1);
  assert.strictEqual(page.data.content, "![图片](/api/media/a.png?sig=x)");
  assert.strictEqual(page.data.busy, false);
});

test("an oversized image is refused before it is read or uploaded", async () => {
  const { wx, calls } = createWx({
    __image: { path: "/tmp/huge.png", size: 6 * 1024 * 1024 },
    handler: mediaServer(),
  });
  const page = loadEditor(wx);
  page.onTapImage();
  await flush();

  assert.match(page.data.error, /图片太大/);
  assert.strictEqual(calls.readFile.length, 0);
  assert.strictEqual(page.data.content, "");
});

test("a read failure is reported and nothing is inserted", async () => {
  const { wx } = createWx({
    __image: { path: "/tmp/p.png", size: 100 },
    __imageReadFail: true,
    handler: mediaServer(),
  });
  const page = loadEditor(wx);
  page.onTapImage();
  await flush();

  assert.strictEqual(page.data.error, "读取图片失败");
  assert.strictEqual(page.data.content, "");
  assert.strictEqual(page.data.busy, false);
});

test("a refused upload is reported and nothing is inserted", async () => {
  const { wx } = createWx({
    __image: { path: "/tmp/p.png", size: 100 },
    handler: mediaServer({ uploadFails: true }),
  });
  const page = loadEditor(wx);
  page.onTapImage();
  await flush();

  assert.strictEqual(page.data.error, "不支持的图片格式");
  assert.strictEqual(page.data.content, "");
  assert.strictEqual(page.data.busy, false);
});

test("an image is inserted at the caret, not just appended", async () => {
  const { wx } = createWx({
    __image: { path: "/tmp/p.png", size: 100 },
    handler: mediaServer(),
  });
  const page = loadEditor(wx);
  page.setData({ content: "ab", caret: 1 });
  page.onTapImage();
  await flush();

  assert.strictEqual(page.data.content, "a\n![图片](/api/media/a.png?sig=x)\nb");
});

test("cancelling the picker inserts nothing", async () => {
  const { wx, calls } = createWx({ handler: mediaServer() });
  const page = loadEditor(wx);
  page.onTapImage();
  await flush();

  assert.strictEqual(calls.chooseMedia.length, 1, "the picker was opened");
  assert.strictEqual(calls.readFile.length, 0);
  assert.strictEqual(page.data.content, "");
});

test("a compressed copy is what gets read when the picker returns one", async () => {
  const { wx, calls } = createWx({
    __image: { path: "/tmp/huge.png", size: 6 * 1024 * 1024 },
    __compressedPath: "/tmp/small.jpg",
    handler: mediaServer(),
  });
  const page = loadEditor(wx);
  page.onTapImage();
  await flush();

  assert.strictEqual(calls.compressImage.length, 1);
  assert.strictEqual(calls.readFile.length, 1);
  assert.strictEqual(calls.readFile[0].filePath, "/tmp/small.jpg");
  assert.strictEqual(page.data.content, "![图片](/api/media/a.png?sig=x)");
});

test("a compression failure falls back to the original file", async () => {
  const { wx, calls } = createWx({
    __image: { path: "/tmp/p.png", size: 100 },
    __compressFail: true,
    handler: mediaServer(),
  });
  const page = loadEditor(wx);
  page.onTapImage();
  await flush();

  assert.strictEqual(calls.readFile[0].filePath, "/tmp/p.png");
  assert.strictEqual(page.data.content, "![图片](/api/media/a.png?sig=x)");
});

function attachmentServer(url) {
  return async (requestUrl) => {
    if (requestUrl.includes("/api/media")) {
      return { statusCode: 201, data: { url, name: "uploaded", size: 10 } };
    }
    return { statusCode: 200, data: [] };
  };
}

test("picking a file uploads it as kind=file and inserts a link", async () => {
  const { wx, calls } = createWx({
    __file: { path: "/tmp/report.pdf", name: "报告.pdf", size: 2048 },
    handler: attachmentServer("/api/media/b.pdf?sig=x"),
  });
  const page = loadEditor(wx);
  page.onTapAttachment();
  await flush();

  assert.strictEqual(calls.chooseMessageFile.length, 1);
  const request = calls.request.find((c) => c.url.includes("/api/media"));
  assert.match(request.url, /kind=file/);
  assert.match(request.url, /name=%E6%8A%A5%E5%91%8A\.pdf/);
  assert.strictEqual(
    page.data.content,
    "[📎 报告.pdf](/api/media/b.pdf?sig=x)"
  );
});

test("an audio file is uploaded as kind=audio and marked with a note", async () => {
  const { wx, calls } = createWx({
    __file: { path: "/tmp/voice.m4a", name: "语音.m4a", size: 4096 },
    handler: attachmentServer("/api/media/c.m4a?sig=x"),
  });
  const page = loadEditor(wx);
  page.onTapAttachment();
  await flush();

  const request = calls.request.find((c) => c.url.includes("/api/media"));
  assert.match(request.url, /kind=audio/);
  assert.match(page.data.content, /^\[🎵 语音\.m4a\]/);
});

test("an oversized attachment is refused before it is read", async () => {
  const { wx, calls } = createWx({
    __file: { path: "/tmp/huge.pdf", name: "huge.pdf", size: 21 * 1024 * 1024 },
    handler: attachmentServer("/api/media/b.pdf?sig=x"),
  });
  const page = loadEditor(wx);
  page.onTapAttachment();
  await flush();

  assert.match(page.data.error, /文件太大/);
  assert.strictEqual(calls.readFile.length, 0);
  assert.strictEqual(page.data.content, "");
});

test("cancelling the attachment picker inserts nothing", async () => {
  const { wx, calls } = createWx({ handler: attachmentServer("/api/media/b.pdf") });
  const page = loadEditor(wx);
  page.onTapAttachment();
  await flush();

  assert.strictEqual(calls.chooseMessageFile.length, 1);
  assert.strictEqual(calls.readFile.length, 0);
  assert.strictEqual(page.data.content, "");
});

test("a bracket in an attachment name is flattened in the link label", async () => {
  const { wx } = createWx({
    __file: { path: "/tmp/a.pdf", name: "a]b.pdf", size: 10 },
    handler: attachmentServer("/api/media/b.pdf?sig=x"),
  });
  const page = loadEditor(wx);
  page.onTapAttachment();
  await flush();

  assert.strictEqual(page.data.content, "[📎 a b.pdf](/api/media/b.pdf?sig=x)");
});
