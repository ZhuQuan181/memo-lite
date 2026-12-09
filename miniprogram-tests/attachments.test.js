/**
 * File/audio attachments in a memo body. The detail page turns these links into
 * its own controls because rich-text links are not tappable in a miniprogram;
 * the timeline preview compacts them to a marker.
 */

const test = require("node:test");
const assert = require("node:assert");

const { extractAttachments, stripAttachments } = require("../miniprogram/utils/format");

test("extractAttachments finds a file and an audio clip", () => {
  const content =
    "正文\n[📎 报告.pdf](/api/media/a.pdf?sig=x)\n[🎵 语音.m4a](/api/media/b.m4a?sig=y)";
  const found = extractAttachments(content);
  assert.deepStrictEqual(found, [
    { name: "报告.pdf", url: "/api/media/a.pdf?sig=x", kind: "file" },
    { name: "语音.m4a", url: "/api/media/b.m4a?sig=y", kind: "audio" },
  ]);
});

test("extractAttachments skips images and unsafe URLs", () => {
  const content =
    "![图](/api/media/pic.png?sig=x) [外部](https://example.com/a.pdf) " +
    "[坏](javascript:alert(1)) [文件](/api/media/a.txt?sig=z)";
  const found = extractAttachments(content);
  assert.strictEqual(found.length, 2);
  assert.deepStrictEqual(
    found.map((item) => item.url),
    ["https://example.com/a.pdf", "/api/media/a.txt?sig=z"]
  );
});

test("extractAttachments dedupes the same URL", () => {
  const content = "[a](/api/media/a.pdf?sig=x) [b](/api/media/a.pdf?sig=x)";
  assert.strictEqual(extractAttachments(content).length, 1);
});

test("a link with no label falls back to the stored filename", () => {
  const found = extractAttachments("[](/api/media/abc123.pdf?sig=x)");
  assert.strictEqual(found[0].name, "abc123.pdf");
});

test("stripAttachments compacts file links but leaves images alone", () => {
  const content =
    "![图](/api/media/pic.png?sig=x) [📎 报告.pdf](/api/media/a.pdf?sig=x)";
  assert.strictEqual(
    stripAttachments(content),
    "![图](/api/media/pic.png?sig=x) 📎 报告.pdf"
  );
});

test("stripAttachments leaves ordinary web links untouched", () => {
  assert.strictEqual(
    stripAttachments("[文档](https://example.com/a.pdf)"),
    "📎 文档"
  );
});
