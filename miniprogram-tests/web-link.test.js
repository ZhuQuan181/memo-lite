/**
 * The web reading view auto-links bare URLs in a memo, the one bit of rendering
 * Memos does. These checks drive renderBody against a minimal DOM, and confirm
 * that a memo containing markup stays inert (no HTML parsing happens).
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
  const multi = new RegExp("^(?:async\\s+)?function\\s+" + name + "\\b[\\s\\S]*?\\n\\}", "m").exec(source);
  assert.ok(multi, name + " must exist in the web bundle");
  return multi[0];
}

/** A tiny DOM: text nodes, elements with children, and a walkable tree. */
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
  const document = {
    createTextNode(value) {
      return node(3, value);
    },
    createElement(name) {
      return node(1, name);
    },
  };
  return document;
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
    grab("URL_PATTERN") +
      "\n" +
      grab("el") +
      "\n" +
      grab("renderBody") +
      "\nObject.assign(module.exports, { renderBody });",
    context
  );
  return { context, document };
}

/** Flattens the body tree into an ordered list of {type, text, href}. */
function flatten(context, body) {
  const out = [];
  function walk(node) {
    if (node.nodeType === 3) {
      out.push({ type: "text", text: node._value });
      return;
    }
    if (node.nodeName === "a") {
      out.push({ type: "link", text: node.textContent, href: node.attrs.href });
      return;
    }
    for (const child of node.children) walk(child);
  }
  walk(body);
  return out;
}

test("renderBody leaves a memo without URLs as a single text node", () => {
  const { context, document } = boot();
  const body = context.renderBody("just some notes");
  assert.strictEqual(body.nodeType, 3, "no URL means the raw text node, unwrapped");
  assert.strictEqual(body._value, "just some notes");
});

test("renderBody turns a bare URL into a safe link", () => {
  const { context } = boot();
  const body = context.renderBody("see https://example.com/a for more");
  const flat = flatten(context, body);
  const link = flat.find((n) => n.type === "link");
  assert.ok(link, "the URL becomes a link");
  assert.strictEqual(link.href, "https://example.com/a");
  assert.strictEqual(link.text, "https://example.com/a");
});

test("renderBody strips trailing punctuation from a linked URL", () => {
  const { context } = boot();
  const body = context.renderBody("visit https://example.com. now");
  const flat = flatten(context, body);
  const link = flat.find((n) => n.type === "link");
  assert.strictEqual(link.href, "https://example.com", "the trailing period is prose");
});

test("renderBody links multiple URLs in one memo", () => {
  const { context } = boot();
  const body = context.renderBody("a https://one.com b https://two.com c");
  const links = flatten(context, body).filter((n) => n.type === "link");
  assert.strictEqual(links.length, 2);
  assert.deepStrictEqual(
    links.map((l) => l.href),
    ["https://one.com", "https://two.com"]
  );
});

test("renderBody keeps markup as inert text, never parsed HTML", () => {
  const { context } = boot();
  const body = context.renderBody("<script>alert(1)</script> https://ok.com");
  // The only element produced is the link; the script tag is literal text.
  const flat = flatten(context, body);
  const links = flat.filter((n) => n.type === "link");
  assert.strictEqual(links.length, 1);
  assert.ok(
    flat.some((n) => n.type === "text" && n.text.includes("<script>")),
    "markup stays as text"
  );
});

test("renderBody handles null and empty content without throwing", () => {
  const { context } = boot();
  assert.strictEqual(context.renderBody(null).nodeType, 3);
  assert.strictEqual(context.renderBody("").nodeType, 3);
});
