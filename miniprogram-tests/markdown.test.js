/**
 * The mini program's Markdown subset renderer (utils/md.js). These tests drive
 * the pure function directly — it returns rich-text node arrays, so every
 * assertion is about the shape of the tree, not about pixels.
 */

const test = require("node:test");
const assert = require("node:assert");

const { mdToNodes, escapeXml, NODE_MAX } = require("../miniprogram/utils/md.js");

/** All text descendants of a node tree, depth-first. rich-text text nodes are
 *  {type:"text", text}; elements carry children. Unescape for assertions so a
 *  test can compare against the literal memo text. */
function unescapeXml(value) {
  return String(value)
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");
}

function textOf(nodes) {
  let out = "";
  for (const node of nodes) {
    if (node && node.type === "text") out += node.text || "";
    else if (Array.isArray(node)) out += textOf(node);
    else if (node && node.children) out += textOf(node.children);
  }
  return unescapeXml(out);
}

test("empty and whitespace input render to nothing", () => {
  assert.deepStrictEqual(mdToNodes(""), []);
  assert.deepStrictEqual(mdToNodes("   \n  \n"), []);
  assert.deepStrictEqual(mdToNodes(null), []);
  assert.deepStrictEqual(mdToNodes(42), []);
});

test("plain text becomes a paragraph of spans", () => {
  const nodes = mdToNodes("今天买牛奶");
  assert.strictEqual(nodes.length, 1);
  assert.strictEqual(nodes[0].name, "div");
  assert.match(nodes[0].attrs.style, /line-height:1\.7/);
  assert.strictEqual(textOf(nodes), "今天买牛奶");
});

test("blank lines separate paragraphs", () => {
  const nodes = mdToNodes("第一段\n\n第二段");
  assert.strictEqual(nodes.length, 2);
  assert.strictEqual(textOf(nodes[0].children), "第一段");
  assert.strictEqual(textOf(nodes[1].children), "第二段");
});

test("consecutive non-blank lines join into one paragraph", () => {
  const nodes = mdToNodes("第一行\n第二行");
  assert.strictEqual(nodes.length, 1);
  assert.strictEqual(textOf(nodes[0].children), "第一行 第二行");
});

test("headings map to their level's style", () => {
  const nodes = mdToNodes("# 标题一\n## 标题二\n###### 标题六");
  assert.strictEqual(nodes.length, 3);
  assert.match(nodes[0].attrs.style, /font-size:40rpx/);
  assert.match(nodes[1].attrs.style, /font-size:36rpx/);
  assert.match(nodes[2].attrs.style, /font-size:32rpx/);
  assert.strictEqual(textOf(nodes[0].children), "标题一");
  // Trailing hashes are decoration, not content.
  assert.strictEqual(textOf(nodes[2].children), "标题六");
});

test("bold and italic get their font styles", () => {
  const nodes = mdToNodes("**加粗**和*斜体*");
  const text = textOf(nodes);
  assert.strictEqual(text, "加粗和斜体");
  const flat = JSON.stringify(nodes);
  assert.match(flat, /font-weight:bold/);
  assert.match(flat, /font-style:italic/);
});

test("inline code is literal and styled", () => {
  const nodes = mdToNodes("运行 `npm test` 即可");
  assert.strictEqual(textOf(nodes), "运行 npm test 即可");
  assert.match(JSON.stringify(nodes), /monospace/);
});

test("markdown links carry an href and keep their label", () => {
  const nodes = mdToNodes("看 [官网](https://example.com) 吧");
  const flat = JSON.stringify(nodes);
  assert.match(flat, /官网/);
  assert.match(flat, /"href":"https:\/\/example\.com"/);
  // Links render as real anchors, not coloured text.
  assert.match(flat, /"name":"a"/);
});

test("bare URLs become links", () => {
  const nodes = mdToNodes("访问 https://example.com 看看");
  const flat = JSON.stringify(nodes);
  assert.match(flat, /"href":"https:\/\/example\.com"/);
  assert.match(flat, /https:\/\/example\.com/);
});

test("non-http links are inert text", () => {
  const nodes = mdToNodes("[危险](javascript:alert(1))");
  const flat = JSON.stringify(nodes);
  assert.doesNotMatch(flat, /"href"/);
  assert.match(flat, /javascript:alert\(1\)/);
});

test("unordered lists get bullet markers", () => {
  const nodes = mdToNodes("- 苹果\n- 香蕉\n* 橙子");
  assert.strictEqual(nodes.length, 3);
  const text = textOf(nodes);
  assert.match(text, /• 苹果/);
  assert.match(text, /• 香蕉/);
  assert.match(text, /• 橙子/);
});

test("ordered lists number themselves", () => {
  const nodes = mdToNodes("1. 第一\n2. 第二\n3) 第三");
  const text = textOf(nodes);
  assert.match(text, /1\. 第一/);
  assert.match(text, /2\. 第二/);
  assert.match(text, /3\. 第三/);
});

test("blockquotes join their lines", () => {
  const nodes = mdToNodes("> 引用一\n> 引用二");
  assert.strictEqual(nodes.length, 1);
  assert.match(nodes[0].attrs.style, /color:#6E6B63/);
  assert.strictEqual(textOf(nodes[0].children), "引用一 引用二");
});

test("fenced code blocks keep their content verbatim", () => {
  const nodes = mdToNodes("```\nconst a = 1 < 2;\n```");
  assert.strictEqual(nodes.length, 1);
  assert.match(nodes[0].attrs.style, /monospace/);
  // Content is escaped for rich-text but must survive as literal text.
  assert.strictEqual(textOf(nodes), "const a = 1 < 2;");
});

test("an unclosed fence still renders as code", () => {
  const nodes = mdToNodes("```\n没关的代码块");
  assert.strictEqual(nodes.length, 1);
  assert.match(nodes[0].attrs.style, /monospace/);
  assert.strictEqual(textOf(nodes), "没关的代码块");
});

test("horizontal rules become a separator", () => {
  const nodes = mdToNodes("---\n正文");
  assert.strictEqual(nodes.length, 2);
  assert.match(nodes[0].attrs.style, /border-top/);
  assert.strictEqual(textOf(nodes[1].children), "正文");
});

test("XML-dangerous content is escaped, never injected", () => {
  const nodes = mdToNodes('<img src="x" onerror="evil()"> & **<b>**');
  const flat = JSON.stringify(nodes);
  // The danger is an attribute injection: a node whose attrs carry onerror or
  // src. Text content that merely mentions them, escaped, is fine.
  const walk = (list) => {
    for (const node of list) {
      if (Array.isArray(node)) walk(node);
      else if (node && node.attrs) {
        assert.ok(!("onerror" in node.attrs), "onerror must never become an attribute");
        assert.ok(!("src" in node.attrs), "src must never become an attribute");
      }
      if (node && node.children) walk(node.children);
    }
  };
  walk(nodes);
  // The escaped forms are what must be present as text.
  assert.match(flat, /&lt;img/);
  assert.match(flat, /&amp;/);
  assert.ok(escapeXml("<a> & \"b\"") === "&lt;a&gt; &amp; &quot;b&quot;");
});

test("CRLF input is handled", () => {
  const nodes = mdToNodes("# 标题\r\n正文");
  assert.strictEqual(nodes.length, 2);
  assert.strictEqual(textOf(nodes[1].children), "正文");
});

test("the node count is capped so a huge note cannot freeze the renderer", () => {
  const big = Array.from({ length: NODE_MAX + 50 }, (_, i) => "- 条目" + i).join("\n");
  const nodes = mdToNodes(big);
  assert.ok(nodes.length <= NODE_MAX);
});

test("emphasis markers that hug spaces stay literal", () => {
  // "** not bold **" has a space just inside the marker: it is not emphasis.
  const nodes = mdToNodes("** 不是加粗 **");
  assert.match(JSON.stringify(nodes), /\*\* 不是加粗 \*\*/);
  assert.doesNotMatch(JSON.stringify(nodes), /font-weight:bold/);
});

test("a lone asterisk stays literal", () => {
  const nodes = mdToNodes("2 * 3 = 6");
  assert.strictEqual(textOf(nodes), "2 * 3 = 6");
});

test("mixed inline content keeps its order", () => {
  const nodes = mdToNodes("前 **中** 后 `c` 尾 https://x.io");
  const text = textOf(nodes);
  assert.strictEqual(text, "前 中 后 c 尾 https://x.io");
  const flat = JSON.stringify(nodes);
  assert.match(flat, /font-weight:bold/);
  assert.match(flat, /monospace/);
  assert.match(flat, /"href":"https:\/\/x\.io"/);
});

test("emphasis can wrap a link", () => {
  const nodes = mdToNodes("**[加粗链接](https://example.com)**");
  const flat = JSON.stringify(nodes);
  assert.match(flat, /font-weight:bold/);
  assert.match(flat, /"href":"https:\/\/example\.com"/);
});

test("the dark theme bakes a readable palette into code and quote nodes", () => {
  const nodes = mdToNodes("```\ncode\n```\n> 引用", "dark");
  const flat = JSON.stringify(nodes);
  // Dark scheme: light text on a dark code background, muted-but-visible quote.
  assert.match(flat, /#E8E8E6/);
  assert.match(flat, /#232529/);
  assert.match(flat, /#9A9A95/);
  // The light palette must not leak into a dark render.
  assert.doesNotMatch(flat, /#33312B/);
  assert.doesNotMatch(flat, /#F1F0EA/);
});

test("an unknown theme falls back to the light palette", () => {
  const nodes = mdToNodes("```\ncode\n```", "neon");
  const flat = JSON.stringify(nodes);
  assert.match(flat, /#33312B/);
  assert.match(flat, /#F1F0EA/);
});

test("the light theme is the default", () => {
  const nodes = mdToNodes("```\ncode\n```");
  const flat = JSON.stringify(nodes);
  assert.match(flat, /#33312B/);
  assert.match(flat, /#F1F0EA/);
});

/** Depth-first search for an element node by name. */
function findNodes(nodes, name) {
  const out = [];
  for (const node of nodes) {
    if (!node || typeof node !== "object") continue;
    if (node.name === name) out.push(node);
    if (Array.isArray(node.children)) out.push(...findNodes(node.children, name));
  }
  return out;
}

test("a markdown image becomes an img node", () => {
  const nodes = mdToNodes("![图](/api/media/a.png?sig=x)");
  const imgs = findNodes(nodes, "img");
  assert.strictEqual(imgs.length, 1);
  assert.strictEqual(imgs[0].attrs.src, "/api/media/a.png?sig=x");
  assert.match(imgs[0].attrs.style, /max-width:100%/);
});

test("a relative media source is resolved against the server base URL", () => {
  const nodes = mdToNodes("![图](/api/media/a.png?sig=x)", "light", {
    baseUrl: "http://srv:8100/",
  });
  const imgs = findNodes(nodes, "img");
  assert.strictEqual(imgs[0].attrs.src, "http://srv:8100/api/media/a.png?sig=x");
});

test("an absolute https image is left alone", () => {
  const nodes = mdToNodes("![图](https://example.com/a.png)");
  const imgs = findNodes(nodes, "img");
  assert.strictEqual(imgs[0].attrs.src, "https://example.com/a.png");
});

test("an unsupported image destination stays literal text", () => {
  const nodes = mdToNodes("![x](javascript:alert(1))");
  assert.strictEqual(findNodes(nodes, "img").length, 0);
  assert.match(textOf(nodes), /javascript:alert\(1\)/);
});
