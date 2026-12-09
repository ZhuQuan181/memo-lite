/**
 * The web tag rail answers a right-click on a tag with a rename prompt,
 * mirroring the mini program's long-press. These checks drive renameTagFlow
 * against a minimal sandbox and confirm the request, the filter follow-through,
 * and the failure path.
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

function boot({ answer = "career", rejectWith = null } = {}) {
  const calls = [];
  let refreshed = 0;
  let rendered = 0;
  const timers = new Map();
  let timerId = 0;
  const context = {
    console,
    module: { exports: {} },
    JSON,
    String,
    Math,
    Date,
    Promise,
    // grab("state") reads the token from storage at load time.
    TOKEN_KEY: "memo_lite_token",
    localStorage: { getItem: () => "", setItem() {}, removeItem() {} },
    state: { activeTag: "", query: "", error: "" },
    api: async (url, options) => {
      calls.push({ url, method: (options && options.method) || "GET", body: options && options.body });
      if (rejectWith) throw new Error(rejectWith);
      return { renamed: "work", to: "career", tags: [] };
    },
    refresh: async () => { refreshed += 1; },
    render: () => { rendered += 1; },
    searchNode: null,
    searchTimer: null,
    prompt: () => answer,
    setTimeout: (fn) => {
      timerId += 1;
      timers.set(timerId, fn);
      return timerId;
    },
    clearTimeout: (id) => timers.delete(id),
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(
    [
      "TAG_MAX",
      "searchNode",
      "splitQuery",
      "renameTagFlow",
      "LONG_PRESS_MS",
      "suppressClicksUntil",
      "tagClicksBlocked",
      "bindLongPress",
    ].map(grab).join("\n") +
      "\nObject.assign(module.exports, { renameTagFlow, bindLongPress, tagClicksBlocked });",
    context
  );
  return {
    exports: context.module.exports,
    calls,
    state: vm.runInContext("state", context),
    refreshed: () => refreshed,
    rendered: () => rendered,
    runTimers: () => {
      const pending = [...timers.values()];
      timers.clear();
      pending.forEach((fn) => fn());
    },
  };
}

function fakeNode() {
  const listeners = {};
  return {
    listeners,
    addEventListener(type, fn) {
      (listeners[type] = listeners[type] || []).push(fn);
    },
    fire(type, event) {
      (listeners[type] || []).forEach((fn) => fn(event || {}));
    },
  };
}

test("a confirmed rename posts the old and new names and refreshes", async () => {
  const { exports, calls, refreshed } = boot({ answer: "career" });
  await exports.renameTagFlow("work");
  const post = calls.find((c) => c.url.includes("/api/tags/rename"));
  assert.ok(post, "the rename is posted");
  assert.strictEqual(post.method, "POST");
  assert.deepStrictEqual(JSON.parse(post.body), { from: "work", to: "career" });
  assert.strictEqual(refreshed(), 1);
});

test("a blank answer cancels without a request", async () => {
  const { exports, calls, refreshed } = boot({ answer: "   " });
  await exports.renameTagFlow("work");
  assert.ok(!calls.some((c) => c.url.includes("/api/tags/rename")));
  assert.strictEqual(refreshed(), 0);
});

test("cancelling the prompt (null) sends nothing", async () => {
  const { exports, calls } = boot({ answer: null });
  await exports.renameTagFlow("work");
  assert.ok(!calls.some((c) => c.url.includes("/api/tags/rename")));
});

test("the active tag filter follows the rename", async () => {
  const { exports, state } = boot({ answer: "career" });
  state.activeTag = "work";
  await exports.renameTagFlow("work");
  assert.strictEqual(state.activeTag, "career", "the filter moved to the new name");
});

test("an inline #tag in the search box is rewritten", async () => {
  const { exports, state } = boot({ answer: "career" });
  state.query = "draft #work";
  await exports.renameTagFlow("work");
  assert.strictEqual(state.query, "draft #career");
});

test("a server refusal is shown and nothing is refreshed", async () => {
  const { exports, state, refreshed, rendered } = boot({ rejectWith: "没有找到这个标签" });
  await exports.renameTagFlow("work");
  assert.strictEqual(state.error, "没有找到这个标签");
  assert.strictEqual(refreshed(), 0, "a refused rename must not reload the list");
  assert.strictEqual(rendered(), 1, "the error is painted");
});

test("holding a tag opens the rename flow and suppresses the follow-up click", async () => {
  const { exports, calls, runTimers } = boot({ answer: "career" });
  const node = fakeNode();
  exports.bindLongPress(node, () => exports.renameTagFlow("work"));
  node.fire("pointerdown", { button: 0, clientX: 10, clientY: 10 });
  runTimers();
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(exports.tagClicksBlocked(), true, "the click tail is ignored");
  const post = calls.find((c) => c.url.includes("/api/tags/rename"));
  assert.ok(post, "the long press reached the rename request");
});

test("a quick tap does not rename", () => {
  const { exports, calls, runTimers } = boot();
  const node = fakeNode();
  exports.bindLongPress(node, () => exports.renameTagFlow("work"));
  node.fire("pointerdown", { button: 0, clientX: 10, clientY: 10 });
  node.fire("pointerup", {});
  runTimers();
  assert.strictEqual(calls.length, 0);
  assert.strictEqual(exports.tagClicksBlocked(), false);
});

test("moving a finger cancels the press", () => {
  const { exports, calls, runTimers } = boot();
  const node = fakeNode();
  let pressed = 0;
  exports.bindLongPress(node, () => { pressed += 1; });
  node.fire("pointerdown", { button: 0, clientX: 10, clientY: 10 });
  node.fire("pointermove", { clientX: 60, clientY: 10 });
  runTimers();
  assert.strictEqual(pressed, 0);
  assert.strictEqual(calls.length, 0);
});

test("a touch event reads its coordinate from touches[0]", () => {
  const { exports, runTimers } = boot();
  const node = fakeNode();
  let pressed = 0;
  exports.bindLongPress(node, () => { pressed += 1; });
  node.fire("touchstart", { touches: [{ clientX: 5, clientY: 5 }] });
  node.fire("touchmove", { touches: [{ clientX: 5, clientY: 50 }] });
  runTimers();
  assert.strictEqual(pressed, 0);
});
