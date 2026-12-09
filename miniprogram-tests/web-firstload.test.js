/**
 * The web list has to survive a first page that never arrived.
 *
 * A load failure with rows already on screen keeps the rows and offers a retry,
 * but a failure on the very first load leaves the user staring at the error
 * text with no way to ask again short of reloading the whole page. The mini
 * program's timeline offers 重试 in exactly this spot; the web must too.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const WEB = path.join(__dirname, "..", "memo_lite", "static", "app.js");
const source = fs.readFileSync(WEB, "utf8");

/** Extracts a named top-level binding: a const or a function. */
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

/**
 * Boots renderMain against a fake document so the produced tree can be walked.
 * The composer is stubbed out because it belongs to a different concern; what
 * is under test is what happens to the list area when the first load failed.
 */
function renderMain() {
  const made = [];
  let reloadCalls = 0;
  let moreCalls = 0;
  function node(tag, props) {
    const madeNode = {
      tag,
      props: props || {},
      children: [],
      nodeType: 1,
      append(...kids) {
        this.children.push(...kids);
      },
      setAttribute(name, value) {
        this.props[name] = value;
      },
      addEventListener(name, handler) {
        this.props["on" + name] = handler;
      },
      replaceChildren() {
        this.children = [];
      },
    };
    made.push(madeNode);
    return madeNode;
  }
  const app = node("div");
  const context = {
    document: {
      createElement: (tag) => node(tag),
      createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
      getElementById: () => app,
      querySelector: () => null,
    },
    localStorage: { getItem: () => "", setItem() {}, removeItem() {} },
    console,
    module: { exports: {} },
    render: () => {},
    renderComposer: () => node("div"),
    loadMore: () => {
      moreCalls += 1;
    },
    clearFilters: () => {},
    pickTag: () => {},
    // The retries have to be wired to something. Counting the calls is the
    // point, so both are injected rather than the real implementations.
    reload: () => {
      reloadCalls += 1;
    },
    setTimeout,
    clearTimeout,
    URLSearchParams,
    URL,
    Number,
    Array,
    Object,
    String,
    Boolean,
    Promise,
    JSON,
    Math,
    Date,
  };
  context.window = context;
  vm.createContext(context);
  // state.query / state.activeTag are read by emptyMessage and the search box.
  const names = [
    "TOKEN_KEY",
    "DRAFT_KEY",
    "KNOWN_MESSAGES",
    "app",
    "state",
    "describeError",
    "formatTime",
    "extractTags",
    "TAG_MAX",
    "el",
    "effectiveTags",
    "splitTagInput",
    "renderManualTags",
    "commitTagInput",
    "removeManualTag",
    "composerTagInput",
    "composerImage",
    "composerImageInput",
    "composerManualTags",
    "URL_PATTERN",
    "COLLAPSE_MAX",
    "collapseText",
    "isEdited",
    "THEME_KEY",
    "applyTheme",
    "readTheme",
    "isDark",
    "renderBody",
    "renderMarkdownBody",
    "stripImages",
    "bindLongPress",
    "tagClicksBlocked",
    "renderMemo",
    "searchNode",
    "searchClearNode",
    "searchTimer",
    "dropSearch",
    "insertTag",
    "renderQuickTags",
    "insertQuickTag",
    "composerQuick",
    "renderMain",
  ];
  vm.runInContext(
    names.map(grab).join("\n") + "\nObject.assign(module.exports, { renderMain });",
    context
  );
  const webState = vm.runInContext("state", context);
  return {
    state: webState,
    app,
    made,
    reloadCalls: () => reloadCalls,
    moreCalls: () => moreCalls,
    render: context.module.exports.renderMain,
  };
}

/**
 * Walks an element tree, collecting every element whose own label matches
 * `test`. Text nodes are not returned: a retry has to be a control, and the
 * caller decides what "a control" means by looking at the props.
 */
function findAll(root, test, found = []) {
  const label = [root.props && root.props.class, ...collectText(root)].join(" ");
  if (root.nodeType === 1 && test.test(label)) found.push(root);
  for (const child of root.children || []) findAll(child, test, found);
  return found;
}

/** Text held directly by a node, not by its descendants. */
function collectText(node) {
  const out = [];
  for (const child of node.children || []) {
    if (child.nodeType === 3) out.push(String(child.textContent));
  }
  return out;
}

test("a first page that failed still offers a way to try again", () => {
  const { state, app, render } = renderMain();
  state.token = "tok";
  state.user = { username: "zq" };
  state.memos = [];
  state.error = "网络不可用,请检查服务器地址";
  state.busy = false;

  render();

  const retry = findAll(app, /重试/);
  assert.ok(
    retry.length > 0,
    "a failed first load left the user with the error text and no way to retry"
  );
  const wired = retry.find((n) => typeof n.props.onclick === "function");
  assert.ok(wired, "the retry affordance has to be a tappable control, not just the word");
});

test("the retry on a failed first load re-reads the list, not the page", () => {
  const { state, app, render, reloadCalls } = renderMain();
  state.token = "tok";
  state.user = { username: "zq" };
  state.memos = [];
  state.error = "读取失败";
  state.busy = false;

  render();

  const retry = findAll(app, /重试/).find((n) => typeof n.props.onclick === "function");
  assert.ok(retry, "the retry affordance is missing");
  assert.strictEqual(reloadCalls(), 0, "rendering must not fetch on its own");

  retry.props.onclick();
  // reload(), not location.reload(): the composer keeps whatever it holds.
  assert.strictEqual(reloadCalls(), 1, "the retry must re-read the list");
});

test("an empty list with no failure is not offered a retry", () => {
  const { state, app, render } = renderMain();
  state.token = "tok";
  state.user = { username: "zq" };
  state.memos = [];
  state.error = "";
  state.busy = false;

  render();

  assert.strictEqual(
    findAll(app, /重试/).length,
    0,
    "a fresh account must not be told to retry anything"
  );
});

/**
 * The banner shown above a list that already has rows offers 重试 too. That
 * button has to work whatever the pager thinks: a first page that failed never
 * set hasMore, so wiring the retry to loadMore() makes it a no-op — the tap is
 * swallowed by loadMore's `!state.hasMore` guard and nothing is re-read.
 */
test("the retry above a list with no next page re-reads that window", () => {
  const { state, app, render, reloadCalls, moreCalls } = renderMain();
  state.token = "tok";
  state.user = { username: "zq" };
  state.memos = [{ id: 1, content: "already here", tags: [], created_at: "2026-12-08T10:00:00Z" }];
  state.error = "读取失败";
  state.busy = false;
  state.hasMore = false;

  render();

  const retry = findAll(app, /重试/).find((n) => typeof n.props.onclick === "function");
  assert.ok(retry, "the retry affordance above the list is missing");
  retry.props.onclick();
  assert.strictEqual(reloadCalls(), 1, "the retry must re-read the list");
  assert.strictEqual(moreCalls(), 0, "with no next page there is nothing to append");
});

/**
 * The other half of the same button. A page that failed to *append* left the
 * window where it was and hasMore true, so the retry has to be that same
 * append. Sending it to reload() instead rewinds the window to page one and
 * silently drops every row the user had paged to.
 */
test("the retry after a failed page append continues the page, not restarts it", () => {
  const { state, app, render, reloadCalls, moreCalls } = renderMain();
  state.token = "tok";
  state.user = { username: "zq" };
  // 100 rows on screen, the third page is the one that failed.
  state.memos = Array.from({ length: 100 }, (_, index) => ({
    id: 100 - index,
    content: "m" + (100 - index),
    tags: [],
    created_at: "2026-12-08T10:00:00Z",
  }));
  state.error = "网络不可用";
  state.busy = false;
  state.hasMore = true;
  state.offset = 100;

  render();

  const retry = findAll(app, /重试/).find((n) => typeof n.props.onclick === "function");
  assert.ok(retry, "the retry affordance above the list is missing");
  retry.props.onclick();

  assert.strictEqual(moreCalls(), 1, "a failed append must be retried as an append");
  assert.strictEqual(reloadCalls(), 0, "retrying must not rewind the window to page one");
  assert.strictEqual(state.offset, 100, "the window must not move");
});

test("the pager's 加载更多 is still wired to loadMore, not to a full reload", () => {
  const { state, app, render, moreCalls, reloadCalls } = renderMain();
  state.token = "tok";
  state.user = { username: "zq" };
  state.memos = [{ id: 1, content: "a", tags: [], created_at: "2026-12-08T10:00:00Z" }];
  state.error = "";
  state.busy = false;
  state.hasMore = true;

  render();

  const more = findAll(app, /加载更多/).find((n) => typeof n.props.onclick === "function");
  assert.ok(more, "the pager button is missing");
  more.props.onclick();
  assert.strictEqual(moreCalls(), 1, "加载更多 must append, not reset the window");
  assert.strictEqual(reloadCalls(), 0, "加载更多 must not rewind to page one");
});
