/**
 * The web front end patches an edited or restored memo into the list in place.
 * When it does, it must re-check the whole filter — the active tag AND any
 * inline "#tag" in the search — the way the server did, or a memo that stops
 * matching would linger on screen. These checks drive matchesFilter/splitQuery.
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

function boot(state) {
  const context = {
    console,
    module: { exports: {} },
    state,
    TAG_MAX: 24,
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(
    ["TAG_MAX", "splitQuery", "matchesFilter"].map(grab).join("\n") +
      "\nObject.assign(module.exports, { splitQuery, matchesFilter });",
    context
  );
  return { exports: context.module.exports, state };
}

test("splitQuery pulls inline #tags out of the search text", () => {
  const { exports } = boot({ query: "", activeTag: "" });
  const json = (v) => JSON.stringify(v);
  assert.strictEqual(json(exports.splitQuery("#work draft")), json({ text: "draft", tags: ["work"] }));
  assert.strictEqual(json(exports.splitQuery("buy milk")), json({ text: "buy milk", tags: [] }));
  assert.strictEqual(json(exports.splitQuery("a#b")), json({ text: "a#b", tags: [] }));
});

test("splitQuery is Unicode-aware so a Chinese tag is one token", () => {
  const { exports } = boot({ query: "", activeTag: "" });
  const json = (v) => JSON.stringify(v);
  assert.strictEqual(json(exports.splitQuery("#工作 累")), json({ text: "累", tags: ["工作"] }));
});

test("matchesFilter passes a memo that carries the active tag", () => {
  const { exports } = boot({ query: "", activeTag: "todo" });
  assert.strictEqual(exports.matchesFilter({ content: "x", tags: ["todo"] }), true);
  assert.strictEqual(exports.matchesFilter({ content: "x", tags: ["home"] }), false);
});

test("matchesFilter rechecks an inline #tag in the search", () => {
  const { exports } = boot({ query: "#work", activeTag: "" });
  assert.strictEqual(exports.matchesFilter({ content: "anything", tags: ["work"] }), true);
  assert.strictEqual(exports.matchesFilter({ content: "#work", tags: [] }), false);
});

test("matchesFilter requires both the inline tag and the words", () => {
  const { exports } = boot({ query: "#work draft", activeTag: "" });
  assert.strictEqual(
    exports.matchesFilter({ content: "draft plan", tags: ["work"] }),
    true
  );
  assert.strictEqual(
    exports.matchesFilter({ content: "draft plan", tags: ["home"] }),
    false,
    "the tag is missing"
  );
  assert.strictEqual(
    exports.matchesFilter({ content: "ship plan", tags: ["work"] }),
    false,
    "the word is missing"
  );
});

test("matchesFilter with no filter matches every memo", () => {
  const { exports } = boot({ query: "", activeTag: "" });
  assert.strictEqual(exports.matchesFilter({ content: "anything", tags: [] }), true);
});

test("matchesFilter tolerates a missing query or tags", () => {
  const { exports } = boot({ activeTag: "" });
  assert.strictEqual(exports.matchesFilter({ content: "x" }), true);
  assert.strictEqual(exports.matchesFilter({}), true);
});
