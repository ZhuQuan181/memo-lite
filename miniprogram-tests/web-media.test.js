/**
 * The web composer uploads an image as a raw body and splices the returned
 * Markdown into the text; the reading view shows the picture. These checks
 * drive the pure helpers and the upload path against a fake DOM/fetch.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const WEB = path.join(__dirname, "..", "memo_lite", "static", "app.js");
const source = fs.readFileSync(WEB, "utf8");

function grab(name) {
  const single = new RegExp("^(?:const|let)\\s+" + name + "\\s*=[^;\\n]*;", "m").exec(source);
  if (single) return single[0];
  const object = new RegExp("^const\\s+" + name + "\\s*=[\\s\\S]*?\\n\\};", "m").exec(source);
  if (object) return object[0];
  const multi = new RegExp("^(?:function|async function)\\s+" + name + "\\b[\\s\\S]*?\\n\\}", "m")
    .exec(source);
  assert.ok(multi, name + " must exist in the web bundle");
  return multi[0];
}

function boot({ fetchStatus = 201, fetchBody = { url: "/api/media/abc.png?sig=xyz" } } = {}) {
  const box = {
    value: "前文\n",
    selectionStart: 3,
    setSelectionRange() {},
    focus() {},
  };
  const posted = [];
  let rendered = 0;
  let drafts = 0;
  const context = {
    console,
    module: { exports: {} },
    JSON,
    String,
    Math,
    Promise,
    state: { token: "tok", busy: false, editingId: 0, composerError: "" },
    LIMITS: {
      mediaMax: 5 * 1024 * 1024,
      audioMax: 20 * 1024 * 1024,
      fileMax: 20 * 1024 * 1024,
    },
    composerBox: box,
    render: () => { rendered += 1; },
    revokeSession: () => {},
    writeDraft: () => { drafts += 1; },
    updateCount: () => {},
    updateTagPreview: () => {},
    fetch: async (url, options) => {
      posted.push({ url, options });
      if (fetchStatus >= 400) {
        return { ok: false, status: fetchStatus, json: async () => ({ detail: "unsupported image type" }) };
      }
      return { ok: true, status: fetchStatus, json: async () => fetchBody };
    },
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(
    [
      "KNOWN_MESSAGES",
      "describeError",
      "stripImages",
      "IMAGE_EDGE_MAX",
      "IMAGE_QUALITY",
      "IMAGE_SKIP_BYTES",
      "imageScale",
      "compressImageFile",
      "audioAttachment",
      "authorizedFetch",
      "spliceComposerBlock",
      "insertImageMarkdown",
      "insertAttachmentMarkdown",
      "uploadImage",
      "uploadAttachment",
    ]
      .map(grab)
      .join("\n") +
      "\nObject.assign(module.exports, { stripImages, imageScale, insertImageMarkdown," +
      " insertAttachmentMarkdown, uploadImage, uploadAttachment });",
    context
  );
  return {
    exports: context.module.exports,
    box,
    posted,
    state: context.state,
    rendered: () => rendered,
    drafts: () => drafts,
  };
}

test("stripImages replaces an image marker with a placeholder", () => {
  const { exports } = boot();
  assert.strictEqual(
    exports.stripImages("看图 ![图](/api/media/a.png?sig=x) 结束"),
    "看图 🖼 图片 结束"
  );
  assert.strictEqual(exports.stripImages("没有图片"), "没有图片");
});

test("insertImageMarkdown puts the image on its own lines at the caret", () => {
  const { exports, box } = boot();
  box.value = "前文";
  box.selectionStart = 2;
  exports.insertImageMarkdown("/api/media/a.png?sig=x");
  assert.strictEqual(box.value, "前文\n![图片](/api/media/a.png?sig=x)");
});

test("uploadImage posts a raw body and inserts the returned markdown", async () => {
  const { exports, box, posted, drafts } = boot();
  box.value = "";
  box.selectionStart = 0;
  const file = { type: "image/png", size: 32 };
  await exports.uploadImage(file);
  assert.strictEqual(posted.length, 1);
  assert.strictEqual(posted[0].url, "/api/media");
  assert.strictEqual(posted[0].options.method, "POST");
  assert.strictEqual(posted[0].options.body, file, "the bytes go up as-is");
  assert.strictEqual(posted[0].options.headers["content-type"], "image/png");
  assert.strictEqual(posted[0].options.headers.authorization, "Bearer tok");
  assert.match(box.value, /!\[图片\]\(\/api\/media\/abc\.png\?sig=xyz\)/);
  assert.strictEqual(drafts(), 1, "a new memo's draft is re-written");
});

test("an oversized image is refused before the network round trip", async () => {
  const { exports, posted, state, rendered } = boot();
  const file = { type: "image/png", size: 6 * 1024 * 1024 };
  await exports.uploadImage(file);
  assert.strictEqual(posted.length, 0);
  assert.match(state.composerError, /图片太大/);
  assert.strictEqual(rendered(), 1);
});

test("a refused upload surfaces the server's reason", async () => {
  const { exports, state } = boot({ fetchStatus: 415 });
  await exports.uploadImage({ type: "text/plain", size: 10 });
  assert.strictEqual(state.composerError, "不支持的图片格式");
  assert.strictEqual(state.busy, false);
});

test("imageScale bounds the longest edge and leaves small images alone", () => {
  const { exports } = boot();
  assert.strictEqual(exports.imageScale(800, 600), 1);
  assert.strictEqual(exports.imageScale(3840, 1080), 0.5);
  assert.strictEqual(exports.imageScale(0, 0), 1);
});

test("a file upload posts the kind and original name and inserts a link", async () => {
  const { exports, box, posted } = boot({
    fetchBody: { url: "/api/media/abc.pdf?sig=xyz" },
  });
  box.value = "";
  box.selectionStart = 0;
  await exports.uploadAttachment({
    name: "会议记录.pdf",
    type: "application/pdf",
    size: 1024,
  });
  assert.strictEqual(posted.length, 1);
  assert.match(posted[0].url, /\?kind=file&name=/);
  assert.match(posted[0].url, /%E4%BC%9A%E8%AE%AE/);
  assert.match(box.value, /\[📎 会议记录\.pdf\]\(\/api\/media\/abc\.pdf\?sig=xyz\)/);
});

test("an audio upload is filed as audio and labelled with a note mark", async () => {
  const { exports, box, posted } = boot({
    fetchBody: { url: "/api/media/song.mp3?sig=xyz" },
  });
  box.value = "";
  box.selectionStart = 0;
  await exports.uploadAttachment({
    name: "memo.m4a",
    type: "audio/mp4",
    size: 2048,
  });
  assert.match(posted[0].url, /\?kind=audio&name=memo\.m4a/);
  assert.match(box.value, /\[🎵 memo\.m4a\]/);
});

test("an oversized attachment is refused before uploading", async () => {
  const { exports, posted, state, rendered } = boot();
  await exports.uploadAttachment({
    name: "huge.pdf",
    type: "application/pdf",
    size: 21 * 1024 * 1024,
  });
  assert.strictEqual(posted.length, 0);
  assert.match(state.composerError, /文件太大/);
  assert.strictEqual(rendered(), 1);
});

test("a bracket in a filename cannot break the link label", () => {
  const { exports, box } = boot();
  box.value = "";
  box.selectionStart = 0;
  exports.insertAttachmentMarkdown("a]b.pdf", "/api/media/x.pdf", "file");
  assert.strictEqual(box.value, "[📎 a b.pdf](/api/media/x.pdf)");
});
