/**
 * The web front end files a memo under the union of the tags its body carries
 * and the tags the user typed by hand. These drive splitTagInput/effectiveTags
 * and the composer's manual-tag helpers against a stub DOM, because a manual
 * tag that was silently dropped at save time would be worse than no field at
 * all.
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

/** Boots the pure tag helpers plus the composer manual-tag machinery. */
function boot() {
  const context = {
    console,
    module: { exports: {} },
    // grab("state") pulls in the real state literal, whose token field reads
    // localStorage; a stub keeps the sandbox from throwing on boot.
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    TOKEN_KEY: "memo_lite_token",
    TAG_MAX: 24,
    LIMITS: { content: 20000 },
    state: { manualTags: [], tagInput: "" },
    composerTags: null,
    composerBox: { value: "" },
    composerManualTags: null,
    composerTagInput: null,
    document: {
      createElement: (tag) => ({
        tagName: String(tag).toUpperCase(),
        className: "",
        children: [],
        value: "",
        textContent: "",
        hidden: false,
        setAttribute() {},
        appendChild(kid) { this.children.push(kid); },
        append(...kids) { for (const kid of kids) this.children.push(kid); },
        addEventListener() {},
      }),
      createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
    },
  };
  context.window = context;
  vm.createContext(context);
  const names = [
    "TAG_MAX", "LIMITS", "state", "el", "extractTags", "splitTagInput",
    "effectiveTags", "renderManualTags", "commitTagInput", "removeManualTag",
    "composerTagInput", "composerManualTags", "updateTagPreview",
  ];
  vm.runInContext(
    names.map(grab).join("\n") +
      "\nfunction __setState(s) { state = s; }" +
      "\nfunction __setManual(node) { composerManualTags = node; }" +
      "\nfunction __setInput(node) { composerTagInput = node; }" +
      "\nfunction __setBox(node) { composerBox = node; }" +
      "\nfunction __setPreview(node) { composerTags = node; }" +
      "\nObject.assign(module.exports, {" +
      " splitTagInput, effectiveTags, renderManualTags, commitTagInput," +
      " removeManualTag, updateTagPreview, __setState, __setManual, __setInput, __setBox, __setPreview });",
    context
  );
  return { api: context.module.exports, state: vm.runInContext("state", context), document: context.document };
}

test("splitTagInput splits on spaces, commas and hashes", () => {
  const { api } = boot();
  assert.strictEqual(JSON.stringify(api.splitTagInput("work todo #home")),
    JSON.stringify(["work", "todo", "home"]));
});

test("splitTagInput strips leading hashes and lowercases", () => {
  const { api } = boot();
  assert.strictEqual(JSON.stringify(api.splitTagInput("#Work, TO-DO")),
    JSON.stringify(["work", "to-do"]));
});

test("splitTagInput de-duplicates and caps", () => {
  const { api } = boot();
  assert.strictEqual(JSON.stringify(api.splitTagInput("a a b b")), JSON.stringify(["a", "b"]));
  const many = Array.from({ length: 30 }, (_, i) => "t" + i).join(" ");
  assert.strictEqual(api.splitTagInput(many).length, 20);
});

test("splitTagInput ignores empty and hash-only input", () => {
  const { api } = boot();
  assert.strictEqual(JSON.stringify(api.splitTagInput("  # , # ")), JSON.stringify([]));
  assert.strictEqual(JSON.stringify(api.splitTagInput("")), JSON.stringify([]));
});

test("effectiveTags unions body and manual tags without duplication", () => {
  const { api } = boot();
  const merged = api.effectiveTags("买 #牛奶 和 #咖啡", ["咖啡", "工作"]);
  assert.strictEqual(JSON.stringify(merged), JSON.stringify(["牛奶", "咖啡", "工作"]));
});

test("effectiveTags caps at 20", () => {
  const { api } = boot();
  const body = Array.from({ length: 15 }, (_, i) => "#b" + i).join(" ");
  const manual = Array.from({ length: 15 }, (_, i) => "m" + i);
  assert.strictEqual(api.effectiveTags(body, manual).length, 20);
});

test("commitTagInput moves the field into the manual list and clears it", () => {
  const { api, state, document } = boot();
  const input = document.createElement("input");
  input.value = "work todo";
  const manual = document.createElement("div");
  api.__setInput(input);
  api.__setManual(manual);
  api.commitTagInput();
  assert.strictEqual(JSON.stringify(state.manualTags), JSON.stringify(["work", "todo"]));
  assert.strictEqual(input.value, "");
  assert.strictEqual(state.tagInput, "");
});

test("commitTagInput does not duplicate an existing manual tag", () => {
  const { api, state, document } = boot();
  state.manualTags = ["work"];
  const input = document.createElement("input");
  input.value = "work";
  api.__setInput(input);
  api.__setManual(document.createElement("div"));
  api.commitTagInput();
  assert.strictEqual(JSON.stringify(state.manualTags), JSON.stringify(["work"]));
});

test("removeManualTag drops one tag and redraws", () => {
  const { api, state, document } = boot();
  state.manualTags = ["work", "home"];
  const manual = document.createElement("div");
  api.__setManual(manual);
  api.removeManualTag("work");
  assert.strictEqual(JSON.stringify(state.manualTags), JSON.stringify(["home"]));
  assert.strictEqual(manual.children.length, 1);
});

test("renderManualTags hides the strip when the list is empty", () => {
  const { api, document } = boot();
  const manual = document.createElement("div");
  api.__setManual(manual);
  api.renderManualTags();
  assert.strictEqual(manual.hidden, true);
});

test("updateTagPreview shows the merged tags", () => {
  const { api, state, document } = boot();
  state.manualTags = ["工作"];
  const preview = document.createElement("div");
  api.__setBox({ value: "买牛奶 #生活" });
  api.__setPreview(preview);
  api.updateTagPreview();
  assert.strictEqual(preview.hidden, false);
  // el() nests a text node inside each span; gather text from the whole tree.
  const text = [];
  const walk = (node) => {
    if (!node) return;
    if (node.nodeType === 3) { text.push(node.textContent); return; }
    for (const kid of node.children || []) walk(kid);
  };
  walk(preview);
  const joined = text.join("");
  assert.match(joined, /#生活/);
  assert.match(joined, /#工作/);
});
