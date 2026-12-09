/**
 * The web list has to reach rows past the server's page cap. Without a window,
 * a user with 51+ memos silently loses the oldest ones and has no control that
 * brings them back. These drive the real loadMemos/refresh/reload/loadMore.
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
 * Boots the paging code against a fake server that honours limit and cursor the
 * same way the API does, so a wrong cursor shows up as missing rows.
 */
function boot(total) {
  const calls = [];
  // Set by a test to make the next request reject, the way a dropped
  // connection would.
  let pendingFailure = null;
  // Set by a test to hold the next request open until it says otherwise, so a
  // response can be made to arrive after a newer one.
  let heldGate = null;
  const rows = Array.from({ length: total }, (_, index) => ({
    id: total - index,
    content: "memo " + (total - index),
    tags: [],
  }));

  const context = {
    document: {
      createElement: () => ({
        nodeType: 1,
        children: [],
        append(...kids) {
          this.children.push(...kids);
        },
        setAttribute() {},
        addEventListener() {},
        replaceChildren() {},
      }),
      createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
      getElementById: () => ({ replaceChildren() {}, append() {} }),
      querySelector: () => null,
    },
    localStorage: { getItem: () => "", setItem() {}, removeItem() {} },
    console,
    module: { exports: {} },
    api: async (url) => {
      calls.push(url);
      if (pendingFailure) {
        const failure = pendingFailure;
        pendingFailure = null;
        throw failure;
      }
      if (heldGate) {
        const gate = heldGate;
        heldGate = null;
        const page = await gate.promise;
        if (gate.failure) throw gate.failure;
        return page;
      }
      if (url === "/api/tags") return [{ name: "t", count: total }];
      const params = new URLSearchParams(url.split("?")[1] || "");
      const limit = Number(params.get("limit") || 50);
      // The cursor is the oldest id already on screen; the page is what is below
      // it. This is how the real endpoint reads it, so a cursor the client got
      // wrong shows up here as the wrong rows.
      const cursor = Number(params.get("cursor") || 0);
      const offset = Number(params.get("offset") || 0);
      if (cursor > 0) return rows.filter((row) => row.id < cursor).slice(0, limit);
      return rows.slice(offset, offset + limit);
    },
    render: () => {},
    setTimeout,
    clearTimeout,
    // The bundle builds its query string with these; a bare vm context has
    // none of the platform's built-ins.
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

  const names = [
    "TOKEN_KEY",
    "state",
    "effectiveTags",
    "splitTagInput",
    "renderManualTags",
    "commitTagInput",
    "removeManualTag",
    "composerTagInput",
    "composerManualTags",
    "PAGE_SIZE",
    // loadMemos clamps the page it asks for against the ceiling the server
    // advertises, so the sandbox has to carry the table it reads.
    "LIMITS",
    "loadMemos",
    "refresh",
    "reload",
    "loadMore",
  ];
  vm.runInContext(
    names.map(grab).join("\n") +
      "\nObject.assign(module.exports, {" +
      " PAGE_SIZE, loadMemos, refresh, reload, loadMore });",
    context
  );

  return {
    exports: context.module.exports,
    state: vm.runInContext("state", context),
    // The live table the bundle reads its caps from, so a test can play the part
    // /api/health plays at boot without rebuilding the sandbox.
    limits: vm.runInContext("LIMITS", context),
    calls,
    failNext: (error) => {
      pendingFailure = error;
    },
    /**
     * Makes the next request wait. `release(rows)` resolves it with those rows;
     * `releaseError(e)` rejects it instead.
     */
    holdNext: () => {
      let release;
      let reject;
      const promise = new Promise((resolve, fail) => {
        release = resolve;
        reject = fail;
      });
      heldGate = { promise };
      return {
        release: (value) => release(value),
        releaseError: (error) => reject(error),
      };
    },
  };
}

test("a first load asks for a page, not an unbounded list", async () => {
  const { exports, state, calls } = boot(120);
  await exports.refresh();
  assert.strictEqual(state.memos.length, exports.PAGE_SIZE);
  // The cursor is where the window ends, not where it started: after
  // the first page the oldest row on screen has id 71.
  assert.strictEqual(state.cursor, 71);
  assert.strictEqual(state.hasMore, true);
  const listCall = calls.find((url) => url.startsWith("/api/memos"));
  assert.match(listCall, /limit=50/);
  assert.doesNotMatch(listCall, /cursor=/, "a first page has no cursor");
});

test("loading more appends the next page instead of replacing it", async () => {
  const { exports, state } = boot(120);
  await exports.refresh();
  const first = state.memos.map((m) => m.id);

  await exports.loadMore();

  assert.strictEqual(state.memos.length, 100);
  // Page two ran below id 71 and ended at id 21.
  assert.strictEqual(state.cursor, 21);
  // Nothing already on screen may be dropped by an append.
  assert.deepStrictEqual(
    state.memos.slice(0, first.length).map((m) => m.id),
    first
  );
  assert.strictEqual(state.hasMore, true);
});

test("the oldest row becomes reachable by paging to the end", async () => {
  const { exports, state } = boot(120);
  await exports.refresh();
  await exports.loadMore();
  await exports.loadMore();

  assert.strictEqual(state.memos.length, 120);
  assert.strictEqual(state.hasMore, false, "a short page ends the list");
  // The bug this guards: without paging, "memo 1" never appeared at all.
  assert.strictEqual(state.memos[state.memos.length - 1].content, "memo 1");
});

test("a filter change resets the window to the first page", async () => {
  const { exports, state } = boot(120);
  await exports.refresh();
  await exports.loadMore();
  assert.strictEqual(state.cursor, 21, "setup: one page deep");

  state.activeTag = "t";
  await exports.refresh();

  // The window is the NEW filter's first page, so the cursor is where that page
  // ends — not the old window's id 21, and not 0, which would mean the next
  // append asked for the rows the user is already looking at.
  assert.strictEqual(state.cursor, 71, "a new filter must not page into the old window");
  assert.strictEqual(state.memos.length, 50);
});

test("a short first page means there is nothing more to load", async () => {
  const { exports, state } = boot(12);
  await exports.refresh();
  assert.strictEqual(state.memos.length, 12);
  assert.strictEqual(state.hasMore, false);
});

test("a failed page puts the window back where it was", async () => {
  const { exports, state, failNext } = boot(120);
  await exports.refresh();
  const before = state.memos.length;
  const cursorBefore = state.cursor;

  failNext(new Error("网络出错"));
  await exports.loadMore();

  // The rows the user can see must be unchanged, and the cursor must not be
  // left past a gap they can no longer page back into.
  assert.strictEqual(state.memos.length, before, "a failed page drops nothing");
  assert.strictEqual(state.cursor, cursorBefore, "a failed page rewinds the cursor");
  assert.strictEqual(state.error, "网络出错");
});


test("a stale response cannot overwrite a newer load", async () => {
  // The mini program drops stale responses with a load sequence id. Without the
  // same guard, a slow first request lands after a faster second one and puts
  // the results of an abandoned query on screen.
  const { exports, state, holdNext } = boot(120);

  const slow = holdNext();
  const first = exports.refresh();
  // The second load is not held, so it finishes while the first is still open.
  const second = exports.refresh();
  await second;
  const settled = state.memos.map((m) => m.id);

  // Now the abandoned response arrives, with rows nothing else would produce.
  slow.release([
    { id: -1, content: "stale", tags: [] },
    { id: -2, content: "stale", tags: [] },
  ]);
  await first;

  assert.deepStrictEqual(
    state.memos.map((m) => m.id),
    settled,
    "the stale response must not replace the newer results"
  );
});

test("a stale failure does not overwrite the live list", async () => {
  const { exports, state, holdNext } = boot(120);

  const slow = holdNext();
  const first = exports.refresh();
  const second = exports.refresh();
  await second;

  slow.releaseError(new Error("旧请求失败"));
  await first;

  assert.strictEqual(
    state.error,
    "",
    "an error from an abandoned request must not be shown"
  );
});

/**
 * Boots just enough of the web bundle to drive a failed delete. The handler
 * body is asserted on rather than reimplemented: the bug it guards was the
 * refresh() that follows the DELETE clearing the message it had just set.
 */
function bootDelete() {
  const calls = [];
  let deleteFails = true;
  const rows = [{ id: 1, content: "keep me", tags: [] }];
  const context = {
    document: {
      createElement: () => ({
        nodeType: 1,
        children: [],
        append(...kids) { this.children.push(...kids); },
        setAttribute() {}, addEventListener() {}, replaceChildren() {},
      }),
      createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
      getElementById: () => ({ replaceChildren() {}, append() {} }),
      querySelector: () => null,
    },
    localStorage: { getItem: () => "", setItem() {}, removeItem() {} },
    console,
    module: { exports: {} },
    api: async (url, options = {}) => {
      calls.push((options.method || "GET") + " " + url);
      if ((options.method || "GET") === "DELETE") {
        if (deleteFails) throw new Error("服务器出错了");
        return null;
      }
      if (url === "/api/tags") return [];
      return rows;
    },
    render: () => {},
    renderAuth: () => {},
    renderMain: () => {},
    setTimeout,
    clearTimeout,
    URLSearchParams, URL, Number, Array, Object, String, Boolean, Promise, JSON, Math, Date,
  };
  context.window = context;
  vm.createContext(context);
  const needed = [
    // `api` is deliberately absent: the fake above stands in for it, and
    // grabbing the bundle's own would drag in fetch().
    "app", "TOKEN_KEY", "state", "PAGE_SIZE", "describeError", "formatTime",
    "readDraft", "writeDraft", "clearDraft", "el", "KNOWN_MESSAGES", "LIMITS",
    "TAG_MAX", "setToken", "loadMemos", "refresh", "reload", "loadMore", "render",
  ];
  vm.runInContext(
    needed.map(grab).join("\n") +
      "\nObject.assign(module.exports, { state, refresh, reload, loadMore });",
    context
  );
  return {
    exports: context.module.exports,
    state: vm.runInContext("state", context),
    calls,
    // The handler closes over `api`, so the fake has to be handed to it
    // explicitly rather than reached through module.exports.
    api: context.api,
    refresh: vm.runInContext("refresh", context),
    handler: /^ {12}onclick: async \(\) => \{([\s\S]*?)\n {12}\},/m.exec(source)[1],
    succeedDelete: () => { deleteFails = false; },
  };
}

test("a failed delete still tells the user why", async () => {
  // The delete handler used to assign state.error and then call refresh(),
  // which clears the error field before it reloads — so the message was gone
  // before the next paint and the memo silently stayed on screen.
  const { state, calls, api, refresh, handler } = bootDelete();
  await refresh();
  state.token = "tok";

  // Run the handler's own body rather than a copy of it, so a future edit
  // cannot leave this test guarding something that no longer ships.
  const invoke = new Function(
    "state", "api", "refresh", "render",
    "return (async () => {" + handler.replace(/\bmemo\.id\b/g, "1") + "})();"
  );
  await invoke(state, api, refresh, () => {});

  assert.ok(calls.some((call) => call.startsWith("DELETE ")), "the delete was never sent");
  // A failed delete leaves the memo in place, so the reason must survive.
  assert.strictEqual(state.error, "服务器出错了");
});

/**
 * The same delete failure, driven against a server that actually pages, so the
 * window the user had scrolled to can be observed rather than described.
 */
function bootPagedDelete(total, state) {
  const calls = [];
  const rows = Array.from({ length: total }, (_, index) => ({
    id: total - index,
    content: "memo " + (total - index),
    tags: [],
  }));
  const context = {
    document: {
      createElement: () => ({
        nodeType: 1, children: [], style: {},
        append(...kids) { this.children.push(...kids); },
        setAttribute() {}, addEventListener() {}, replaceChildren() {},
        focus() {}, scrollIntoView() {}, value: "",
      }),
      createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
      getElementById: () => ({ replaceChildren() {}, append() {} }),
      querySelector: () => null,
    },
    localStorage: { getItem: () => "tok", setItem() {}, removeItem() {} },
    console,
    module: { exports: {} },
    fetch: async (path, options = {}) => {
      const method = (options.method || "GET").toUpperCase();
      calls.push(method + " " + path);
      if (method === "DELETE") {
        if (!state.failDelete) {
          const id = Number(String(path).split("/").pop());
          const index = rows.findIndex((row) => row.id === id);
          if (index !== -1) rows.splice(index, 1);
          return { status: 204, ok: true, json: async () => null };
        }
        return { status: 500, ok: false, json: async () => ({ detail: "server fell over" }) };
      }
      if (String(path).startsWith("/api/memos")) {
        const cursor = Number(new URL(path, "http://x").searchParams.get("cursor") || 0);
        const below = cursor > 0 ? rows.filter((row) => row.id < cursor) : rows;
        return { status: 200, ok: true, json: async () => below.slice(0, PAGE) };
      }
      if (String(path) === "/api/tags") return { status: 200, ok: true, json: async () => [] };
      return { status: 200, ok: true, json: async () => ({}) };
    },
    render: () => {}, renderAuth: () => {}, renderMain: () => {},
    setTimeout, clearTimeout,
    URLSearchParams, URL, Number, Array, Object, String, Boolean, Promise, JSON, Math, Date,
  };
  context.window = context;
  vm.createContext(context);
  const needed = [
    "app", "TOKEN_KEY", "state", "PAGE_SIZE", "describeError", "formatTime",
    "readDraft", "writeDraft", "clearDraft", "el", "KNOWN_MESSAGES", "LIMITS",
    "TAG_MAX", "setToken", "loadMemos", "refresh", "reload", "loadMore", "render", "api",
  ];
  vm.runInContext(
    needed.map(grab).join("\n") +
      "\nObject.assign(module.exports, { state, refresh, loadMore });",
    context
  );
  return {
    exports: context.module.exports,
    state: vm.runInContext("state", context),
    calls,
    api: context.api,
    refresh: vm.runInContext("refresh", context),
    loadMore: vm.runInContext("loadMore", context),
    handler: /^ {12}onclick: async \(\) => \{([\s\S]*?)\n {12}\},/m.exec(source)[1],
  };
}

const PAGE = 50;

async function runDelete(box, id) {
  const invoke = new Function(
    "state", "api", "refresh", "render",
    "return (async () => {" + box.handler.replace(/\bmemo\.id\b/g, String(id)) + "})();"
  );
  await invoke(box.state, box.api, box.refresh, () => {});
}

test("a failed web delete keeps the window the user paged to", async () => {
  // reload() rewinds the window to the first page. Calling it after a delete
  // that the server rejected threw the user back from page two to page one and
  // dropped every row they had scrolled through, even though nothing was
  // deleted and the list is exactly as it was.
  const state = { failDelete: true };
  const box = bootPagedDelete(120, state);
  await box.refresh();
  await box.loadMore();
  assert.strictEqual(box.state.memos.length, 100, "setup: the second page should have loaded");

  await runDelete(box, 1);

  assert.strictEqual(box.state.memos.length, 100, "a failed delete rewound the window");
  assert.strictEqual(box.state.cursor, 21, "the cursor moved even though nothing was deleted");
  assert.strictEqual(box.state.error, "server fell over");
});

test("a successful web delete takes the row out of the list", async () => {
  // The fix must not overcorrect: when the row really is gone, it has to leave
  // the screen.
  const state = { failDelete: false };
  const box = bootPagedDelete(5, state);
  await box.refresh();
  assert.strictEqual(box.state.memos.length, 5);

  await runDelete(box, 5);

  assert.strictEqual(box.state.memos.length, 4, "the deleted row is still on screen");
  assert.strictEqual(
    box.state.memos.some((row) => row.id === 5),
    false,
    "the deleted row is still listed"
  );
  assert.strictEqual(box.state.error, "");
});

test("deleting deep in the list keeps the window on the web too", async () => {
  // A delete used to call refresh(), which rewinds the window to page one.
  // Someone who had paged down to remove one memo lost every row they had
  // scrolled through and was dropped back on the first page.
  const state = { failDelete: false };
  const box = bootPagedDelete(120, state);
  await box.refresh();
  await box.loadMore();
  assert.strictEqual(box.state.memos.length, 100, "setup: two pages on screen");

  await runDelete(box, 120);

  assert.strictEqual(
    box.state.memos.length,
    99,
    "the delete either rewound the window or read a page to fill one row"
  );
  assert.strictEqual(box.state.cursor, 21, "the cursor moved with a row deleted above it");
  assert.strictEqual(
    box.state.memos.some((row) => row.id === 120),
    false,
    "the deleted row is still listed"
  );
  // The next append has to keep going from where the window stopped. Ids run
  // 120 down to 1, so below the window at 21 there are exactly 20 rows left.
  await box.loadMore();
  assert.strictEqual(box.state.memos.length, 119, "the list stopped continuing after a delete");
  assert.strictEqual(
    box.state.memos[box.state.memos.length - 1].id,
    1,
    "the page after the delete did not continue the list"
  );
});

test("a successful web delete never rewinds the window", () => {
  // Guards the shape. A refresh() on the success path is the regression: it is
  // the one call in the bundle that puts the cursor back to zero, and running it
  // after a delete throws away every page the user had scrolled through. It is
  // kept only for the case where the row was not in the list at all, which means
  // the screen and the server have already disagreed about the window.
  const handler = /^ {12}onclick: async \(\) => \{([\s\S]*?)\n {12}\},/m.exec(source);
  assert.ok(handler, "the delete confirm handler must exist in the web bundle");
  const body = handler[1];
  const catchAt = body.indexOf("} catch (err) {");
  const returnAt = body.indexOf("return;");
  assert.notStrictEqual(catchAt, -1, "the handler must handle a failed delete");
  assert.notStrictEqual(returnAt, -1, "a failed delete must not fall through");
  const refreshAt = body.indexOf("await refresh()");
  const spliceAt = body.indexOf("state.memos.splice(");
  assert.notStrictEqual(spliceAt, -1, "a successful delete must remove the row in place");
  // refresh() may only ever be the branch taken when the row was not on screen
  // at all, which means the screen and the server already disagree about the
  // window and there is nothing left to preserve.
  assert.ok(
    refreshAt !== -1 && refreshAt < spliceAt,
    "refresh() must be the not-on-screen fallback, ahead of the in-place splice"
  );
  const fallbackAt = body.indexOf("if (index === -1)");
  assert.ok(fallbackAt !== -1 && fallbackAt < refreshAt, "the fallback branch is missing");
});

/**
 * A filter change has to invalidate an append that is already on the wire.
 *
 * loadMore() advances the window before the page it asks for comes back, and
 * refresh() rewinds it. When the two overlap, the append's response is
 * correctly dropped from the screen — but nothing put the window back, so the
 * cursor is left pointing past rows the new filter is still holding. The next
 * 加载更多 then skips them permanently.
 */
test("a filter change during a page append leaves the window where the filter is", async () => {
  const { exports, state, calls, holdNext } = boot(200);
  await exports.refresh();
  await exports.loadMore();
  await exports.loadMore();
  assert.strictEqual(state.cursor, 51, "setup: two pages deep");

  // The user reaches for the next page while the tap on a tag is still open.
  const held = holdNext();
  const appending = exports.loadMore();
  await new Promise((resolve) => setTimeout(resolve, 0));

  state.activeTag = "t";
  await exports.refresh();
  // The new filter's first page, and the oldest row on it.
  const firstPageEnd = state.cursor;
  assert.strictEqual(firstPageEnd, 151, "a new filter starts at the first page");

  // The abandoned append finally answers; it must not move the window.
  held.release(rowsFor(50, 150));
  await appending;

  assert.strictEqual(state.cursor, firstPageEnd, "a dropped append must not move the window");
  assert.strictEqual(state.memos.length, 50, "the dropped append must not append");

  calls.length = 0;
  await exports.loadMore();
  assert.ok(
    calls.some(
      (url) => url.includes("memos") && url.includes("cursor=" + firstPageEnd)
    ),
    "the rows below the new first page must still be reachable: " + calls.join(" | ")
  );
});

test("a failed append during a filter change is not shown as an error", async () => {
  const { exports, state, holdNext } = boot(200);
  await exports.refresh();
  await exports.loadMore();

  const held = holdNext();
  const appending = exports.loadMore();
  await new Promise((resolve) => setTimeout(resolve, 0));

  state.query = "abc";
  await exports.refresh();
  held.releaseError(new Error("网络断了"));
  await appending;

  assert.strictEqual(
    state.error,
    "",
    "the load that replaced the failed one is still on its way"
  );
});

/** Builds a page of rows the way the fake server would. */
function rowsFor(limit, offset) {
  return Array.from({ length: limit }, (_, index) => ({
    id: 1000 - (offset + index),
    content: "memo " + (1000 - (offset + index)),
    tags: [],
  }));
}

/**
 * The page ceiling on the web side.
 *
 * The server clamps a request it will not honour, and a client on the far side of
 * that clamp cannot see it happened: a page of 200 asked for as 500 looks exactly
 * like the end of the list. The mini program clamps the same way and the two must
 * not disagree about when the list has run out.
 */
test("the web bundle asks for no more than the server will hand out", async () => {
  const { exports, state, calls } = boot(400);
  await exports.refresh();

  const asked = new URLSearchParams(calls[0].split("?")[1] || "");
  assert.strictEqual(Number(asked.get("limit")), 50, "an ordinary page was changed");
  assert.strictEqual(state.hasMore, true);
});

test("the web bundle clamps a page to the ceiling it was told about", async () => {
  // Setting the table is the same thing the running page does when /api/health
  // advertises a ceiling: syncLimits() writes LIMITS.pageMax before the first read.
  const { exports, state, calls, limits } = boot(400);
  limits.pageMax = 10;
  await exports.refresh();

  const asked = new URLSearchParams(calls[0].split("?")[1] || "");
  assert.strictEqual(Number(asked.get("limit")), 10, "the request ignored the ceiling");
  // And a page of ten out of four hundred is not the end of the list.
  assert.strictEqual(state.memos.length, 10);
  assert.strictEqual(state.hasMore, true, "a capped page was read as the end of the list");

  await exports.loadMore();
  assert.strictEqual(state.memos.length, 20, "the list stopped continuing");
});

test("a short page below the ceiling still ends the list on the web", async () => {
  // Clamping must not invent rows: 25 memos with a page of 50 is one short page
  // and nothing behind it.
  const { exports, state } = boot(25);
  await exports.refresh();
  assert.strictEqual(state.memos.length, 25);
  assert.strictEqual(state.hasMore, false, "the list claimed more rows than it holds");
});
