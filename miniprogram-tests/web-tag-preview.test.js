/**
 * The web composer shows a live preview of the "#tag"s the note currently
 * carries, so the labels a memo will be filed under are visible while typing —
 * the same signal the mini program's editor gives. These checks drive
 * updateTagPreview() against a minimal DOM.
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
  const multi = new RegExp("^(?:async\\s+)?function\\s+" + name + "\\b[\\s\\S]*?\\n\\}", "m").exec(source);
  assert.ok(multi, name + " must exist in the web bundle");
  return multi[0];
}

/** A tiny element supporting the appendChild/textContent/hidden the preview uses. */
function makeNode() {
  const node = {
    children: [],
    hidden: false,
    _text: "",
    appendChild(child) {
      this.children.push(child);
    },
    get textContent() {
      return this._text;
    },
    set textContent(value) {
      this._text = value;
      this.children = [];
    },
  };
  return node;
}

/**
 * Collects the "#tag" chips under the preview. el() writes the chip's label as a
 * text-node child, so the text is gathered from those children rather than a
 * textContent field.
 */
function tagsOf(preview) {
  const text = (node) => {
    let out = "";
    const walk = (n) => {
      if (n.nodeType === 3) out += n.textContent;
      if (n.children) n.children.forEach(walk);
    };
    walk(node);
    return out;
  };
  return preview.children
    .filter((child) => child.className === "composer-tag")
    .map(text);
}

function boot() {
  const context = {
    console,
    module: { exports: {} },
    TAG_MAX: 24,
    // updateTagPreview now unions the body's tags with the manual list, so the
    // sandbox needs the state object it reads from.
    state: { manualTags: [] },
    composerTags: null,
    composerBox: null,
    document: {
      createElement: (tag) => ({
        tagName: String(tag).toUpperCase(),
        className: "",
        _text: "",
        children: [],
        setAttribute() {},
        append(...kids) {
          this.children.push(...kids);
        },
      }),
      createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
    },
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(
    [grab("extractTags"), grab("el"), grab("effectiveTags"), grab("updateTagPreview")].join("\n") +
      "\nObject.assign(module.exports, { extractTags, el, effectiveTags, updateTagPreview });",
    context
  );
  return context;
}

test("updateTagPreview lists the tags a note carries", () => {
  const context = boot();
  const preview = makeNode();
  context.composerTags = preview;
  context.composerBox = { value: "买牛奶 #工作 和 #生活" };
  context.updateTagPreview();
  assert.strictEqual(preview.hidden, false);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(tagsOf(preview))), ["#工作", "#生活"]);
});

test("updateTagPreview hides itself when there are no tags", () => {
  const context = boot();
  const preview = makeNode();
  context.composerTags = preview;
  context.composerBox = { value: "just some words" };
  context.updateTagPreview();
  assert.strictEqual(preview.hidden, true);
  assert.deepStrictEqual(tagsOf(preview), []);
});

test("updateTagPreview is a no-op before the composer is built", () => {
  const context = boot();
  context.composerTags = null;
  context.composerBox = { value: "#tag" };
  assert.doesNotThrow(() => context.updateTagPreview());
});
