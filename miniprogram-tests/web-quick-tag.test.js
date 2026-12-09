/**
 * The web quick-tag strip files a note under a tag it already uses: tapping a
 * chip splices "#tag" into the composer at the caret, without duplicating one
 * that is already there. These drive the real insertTag/renderQuickTags/
 * insertQuickTag against a stub DOM, because a chip that mangled the text or
 * left the caret nowhere would be worse than no chip at all.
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

/** A DOM stub with just enough surface: appendChild, focus, setSelectionRange. */
function makeDom() {
  function Element(tag) {
    this.tagName = String(tag).toUpperCase();
    this.className = "";
    this.children = [];
    this.listeners = {};
    this.value = "";
    this.textContent = "";
    this.hidden = false;
    this.disabled = false;
    this.nodeType = 1;
    this.selectionStart = 0;
    this.focused = false;
  }
  Element.prototype.addEventListener = function (type, fn) {
    (this.listeners[type] = this.listeners[type] || []).push(fn);
  };
  Element.prototype.append = function (...kids) {
    for (const kid of kids) this.children.push(kid);
  };
  Element.prototype.appendChild = function (kid) {
    this.children.push(kid);
    return kid;
  };
  Element.prototype.setAttribute = function () {};
  Element.prototype.focus = function () {
    this.focused = true;
  };
  Element.prototype.setSelectionRange = function (a, b) {
    this.selectionStart = a;
    this.selectionEnd = b;
  };
  return {
    document: {
      createElement: (tag) => new Element(tag),
      createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
      getElementById: () => new Element("div"),
      querySelector: () => null,
    },
  };
}

/** Boots insertTag + the composer strip helpers against the stub DOM. */
function boot(state) {
  const dom = makeDom();
  const { document } = dom;
  const context = {
    document,
    window: null,
    localStorage: { getItem: () => "", setItem() {}, removeItem() {} },
    console,
    Math,
    Date,
    module: { exports: {} },
  };
  context.window = context;
  vm.createContext(context);
  const names = [
    "TOKEN_KEY",
    "DRAFT_KEY",
    "TAG_MAX",
    "LIMITS",
    "state",
    "el",
    "effectiveTags",
    "splitTagInput",
    "renderManualTags",
    "commitTagInput",
    "removeManualTag",
    "composerTagInput",
    "composerManualTags",
    "insertTag",
    "composerQuick",
    "composerBox",
    "composerCount",
    "writeDraft",
    "clearDraft",
    "updateCount",
    "renderQuickTags",
    "insertQuickTag",
    // insertQuickTag now refreshes the merged tag preview, so the preview
    // helpers it calls have to be in scope too.
    "extractTags",
    "updateTagPreview",
    "composerTags",
  ];
  vm.runInContext(
    names.map(grab).join("\n") +
      "\nfunction __setComposer(node) { composerBox = node; }" +
      "\nfunction __setQuick(node) { composerQuick = node; }" +
      "\nObject.assign(module.exports, {" +
      " insertTag, renderQuickTags, insertQuickTag, __setComposer, __setQuick });",
    context
  );
  return {
    api: context.module.exports,
    state: vm.runInContext("state", context),
    document,
  };
}

test("insertTag is idempotent and lands on a word boundary", () => {
  // The result crosses the vm realm boundary, so compare structurally.
  assert.strictEqual(
    JSON.stringify(boot({}).api.insertTag("buy milk", "work", 8)),
    JSON.stringify({ content: "buy milk #work", cursor: 14 })
  );
  // A tag already present is not duplicated.
  assert.strictEqual(boot({}).api.insertTag("buy #work", "work", 8).content, "buy #work");
});

test("renderQuickTags hides the strip when there are no tags", () => {
  const { document } = makeDom();
  const context = {
    document,
    window: null,
    localStorage: { getItem: () => "", setItem() {}, removeItem() {} },
    console,
    Math,
    Date,
    module: { exports: {} },
  };
  context.window = context;
  vm.createContext(context);
  const names = [
    "TOKEN_KEY",
    "DRAFT_KEY",
    "TAG_MAX",
    "LIMITS",
    "state",
    "el",
    "composerQuick",
    "renderQuickTags",
  ];
  vm.runInContext(
    names.map(grab).join("\n") +
      "\nfunction __setQuick(node) { composerQuick = node; }" +
      "\nObject.assign(module.exports, { __setQuick });",
    context
  );
  const quick = document.createElement("div");
  vm.runInContext("state", context).tags = [];
  context.module.exports.__setQuick(quick);
  vm.runInContext("renderQuickTags()", context);
  assert.strictEqual(quick.hidden, true, "an empty tag list hides the strip");
});

test("tapping a chip files the tag under the memo without touching the body", () => {
  const { api, state, document } = boot({ tags: [{ name: "work", count: 2 }] });
  // A composer box with text, so we can prove the body is left alone.
  const box = document.createElement("textarea");
  box.value = "buy milk";
  api.__setComposer(box);
  api.insertQuickTag("work");
  // The body keeps its text; the tag joins the manual list instead.
  assert.strictEqual(box.value, "buy milk");
  // The array crosses the vm realm boundary, so compare structurally.
  assert.strictEqual(JSON.stringify(state.manualTags), JSON.stringify(["work"]));
  // Tapping the same tag again is idempotent.
  api.insertQuickTag("work");
  assert.strictEqual(JSON.stringify(state.manualTags), JSON.stringify(["work"]));
});

test("renderQuickTags builds one chip per tag, capped and labelled", () => {
  const { api, state, document } = boot({
    tags: Array.from({ length: 20 }, (_, i) => ({ name: "t" + i, count: 20 - i })),
  });
  const quick = document.createElement("div");
  api.__setQuick(quick);
  state.tags = Array.from({ length: 20 }, (_, i) => ({ name: "t" + i, count: 20 - i }));
  api.renderQuickTags();
  assert.strictEqual(quick.hidden, false, "a non-empty tag list shows the strip");
  // One label + up to 12 chips.
  const chips = quick.children.filter((c) => c.className === "quick-tag");
  assert.strictEqual(chips.length, 12, "the strip is capped at 12 chips");
  assert.ok(quick.children.some((c) => c.className === "quick-tags-label"));
  // Each chip carries its tap handler.
  assert.strictEqual(typeof chips[0].listeners.click[0], "function");
});
