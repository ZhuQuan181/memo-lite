/**
 * The web timeline renders a memo body through a Markdown subset, built from DOM
 * nodes only. These checks drive renderMarkdownBody against a minimal DOM and
 * confirm both the formatting and that nothing is ever parsed as HTML.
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
  const multi = new RegExp("^(?:function|async function)\\s+" + name + "\\b[\\s\\S]*?\\n\\}", "m")
    .exec(source);
  assert.ok(multi, name + " must exist in the web bundle");
  return multi[0];
}

/** A tiny DOM: text nodes, elements with children and attributes. */
function makeDom() {
  function node(kind, value) {
    return {
      nodeType: kind,
      nodeName: value,
      _value: value,
      className: "",
      children: [],
      attrs: {},
      append(child) {
        this.children.push(child);
      },
      setAttribute(name, val) {
        this.attrs[name] = val;
      },
      addEventListener() {},
      get textContent() {
        if (this.nodeType === 3) return this._value;
        return this.children.map((c) => c.textContent).join("");
      },
    };
  }
  return {
    createTextNode: (value) => node(3, value),
    createElement: (name) => node(1, String(name)),
  };
}

function boot() {
  const document = makeDom();
  const context = {
    console,
    module: { exports: {} },
    document,
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(
    [
      grab("URL_PATTERN"),
      grab("el"),
      grab("renderBody"),
      grab("renderMarkdownBody"),
    ].join("\n") +
      "\nObject.assign(module.exports, { renderMarkdownBody, renderBody });",
    context
  );
  return context;
}

/** Depth-first list of elements matching a tag name (case-insensitive). */
function findAll(root, tag) {
  const out = [];
  const want = String(tag).toLowerCase();
  (function walk(node) {
    if (node.nodeType !== 1 && node.nodeType !== undefined) {
      if (node.children) for (const c of node.children) walk(c);
      return;
    }
    if (node.nodeType === 1 && String(node.nodeName).toLowerCase() === want) out.push(node);
    if (node.children) for (const c of node.children) walk(c);
  })(root);
  return out;
}

function textOf(node) {
  return node && node.textContent !== undefined ? node.textContent : "";
}

test("a plain memo still renders as a bare text node", () => {
  const context = boot();
  const body = context.renderMarkdownBody("just some notes");
  assert.strictEqual(body.nodeType, 3);
  assert.strictEqual(body._value, "just some notes");
});

test("a heading becomes an h-element with its text", () => {
  const context = boot();
  const body = context.renderMarkdownBody("## 小标题");
  const heads = findAll(body, "h2");
  assert.strictEqual(heads.length, 1);
  assert.strictEqual(textOf(heads[0]), "小标题");
});

test("bold and italic become strong and em", () => {
  const context = boot();
  const body = context.renderMarkdownBody("**粗体** 和 *斜体*");
  assert.strictEqual(findAll(body, "strong").length, 1);
  assert.strictEqual(findAll(body, "em").length, 1);
  assert.match(textOf(body), /粗体/);
  assert.match(textOf(body), /斜体/);
});

test("inline code stays literal", () => {
  const context = boot();
  const body = context.renderMarkdownBody("用 `a < b` 比较");
  const codes = findAll(body, "code");
  assert.strictEqual(codes.length, 1);
  assert.strictEqual(textOf(codes[0]), "a < b");
  // The angle brackets are text, not elements.
  assert.strictEqual(findAll(body, "b").length, 0);
});

test("a markdown link becomes an anchor with a safe href", () => {
  const context = boot();
  const body = context.renderMarkdownBody("[示例](https://example.com/x)");
  const links = findAll(body, "a");
  assert.strictEqual(links.length, 1);
  assert.strictEqual(links[0].attrs.href, "https://example.com/x");
  assert.strictEqual(textOf(links[0]), "示例");
  assert.strictEqual(links[0].attrs.rel, "noopener noreferrer");
});

test("a javascript: destination stays literal text", () => {
  const context = boot();
  const body = context.renderMarkdownBody("[x](javascript:alert(1))");
  assert.strictEqual(findAll(body, "a").length, 0, "no executable anchor is built");
  assert.match(textOf(body), /javascript:alert\(1\)/);
});

test("a markdown image becomes an img with a safe src", () => {
  const context = boot();
  const body = context.renderMarkdownBody("![图](/api/media/abc.png?sig=xyz)");
  const imgs = findAll(body, "img");
  assert.strictEqual(imgs.length, 1);
  assert.strictEqual(imgs[0].attrs.src, "/api/media/abc.png?sig=xyz");
  assert.strictEqual(imgs[0].attrs.alt, "图");
  assert.strictEqual(imgs[0].attrs.loading, "lazy");
});

test("an unsupported image destination stays literal text", () => {
  const context = boot();
  const body = context.renderMarkdownBody("![x](javascript:alert(1))");
  assert.strictEqual(findAll(body, "img").length, 0, "no img is built for a script URL");
  assert.match(textOf(body), /javascript:/);
});

test("a bare URL becomes a link and trailing punctuation stays text", () => {
  const context = boot();
  const body = context.renderMarkdownBody("见 https://example.com.");
  const links = findAll(body, "a");
  assert.strictEqual(links.length, 1);
  assert.strictEqual(links[0].attrs.href, "https://example.com");
  assert.match(textOf(body), /\.$/, "the period is prose, not part of the link");
});

test("lists become ul/ol with li items", () => {
  const context = boot();
  const body = context.renderMarkdownBody("- 一\n- 二\n\n1. 甲\n2. 乙");
  assert.strictEqual(findAll(body, "ul").length, 1);
  assert.strictEqual(findAll(body, "ol").length, 1);
  assert.strictEqual(findAll(body, "li").length, 4);
});

test("a blockquote becomes a blockquote", () => {
  const context = boot();
  const body = context.renderMarkdownBody("> 引用一\n> 引用二");
  const quotes = findAll(body, "blockquote");
  assert.strictEqual(quotes.length, 1);
  assert.strictEqual(textOf(quotes[0]), "引用一 引用二");
});

test("a fenced code block keeps its content verbatim", () => {
  const context = boot();
  const body = context.renderMarkdownBody("```\nconst a = 1 < 2;\n```");
  const pres = findAll(body, "pre");
  assert.strictEqual(pres.length, 1);
  assert.strictEqual(textOf(pres[0]), "const a = 1 < 2;");
});

test("a horizontal rule becomes an hr", () => {
  const context = boot();
  const body = context.renderMarkdownBody("---\n正文");
  assert.strictEqual(findAll(body, "hr").length, 1);
  assert.match(textOf(body), /正文/);
});

test("markup in a memo is never turned into elements", () => {
  const context = boot();
  const body = context.renderMarkdownBody('<script>alert(1)</script> **x**');
  assert.strictEqual(findAll(body, "script").length, 0, "no script element");
  assert.match(textOf(body), /<script>alert\(1\)<\/script>/);
  // No attribute may ever come from memo text.
  const walk = (node) => {
    if (node && node.attrs) {
      assert.ok(!("onerror" in node.attrs) && !("onclick" in node.attrs));
    }
    if (node && node.children) node.children.forEach(walk);
  };
  walk(body);
});

test("a huge list is capped instead of freezing the renderer", () => {
  const context = boot();
  const big = Array.from({ length: 500 }, (_, i) => "- 条目" + i).join("\n");
  const body = context.renderMarkdownBody(big);
  const items = findAll(body, "li");
  assert.ok(items.length <= 200);
});

test("CRLF input is handled", () => {
  const context = boot();
  const body = context.renderMarkdownBody("# 标题\r\n正文");
  assert.strictEqual(findAll(body, "h1").length, 1);
  assert.match(textOf(body), /正文/);
});
