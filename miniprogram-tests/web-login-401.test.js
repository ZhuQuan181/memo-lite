/**
 * A wrong password is not an expired session.
 *
 * The mini program marks its login and signup calls silent401 for exactly this
 * reason: the server answers 401 "invalid credentials", and clearing the token
 * plus saying "登录已过期" tells the user their session died when it never
 * existed. The web front end had no such marker.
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

/**
 * Runs the real api() against a stubbed fetch. `status`/`detail` describe what
 * the server answers; `token` is what the caller already holds.
 */
function boot({ status, detail, token = "" }) {
  const cleared = [];
  const context = {
    console,
    state: { token },
    setToken: (value) => cleared.push(value),
    render: () => {},
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    fetch: async () => ({
      status,
      ok: status < 400,
      json: async () => ({ detail }),
    }),
    Number,
    String,
    Array,
    Object,
    JSON,
    Promise,
    module: { exports: {} },
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(
    ["TOKEN_KEY", "KNOWN_MESSAGES", "describeError", "revokeSession", "api"]
      .map(grab)
      .join("\n") +
      "\nObject.assign(module.exports, { api });",
    context
  );
  return { api: context.module.exports.api, cleared, state: vm.runInContext("state", context) };
}

test("a wrong password names the password, not the session", async () => {
  // The browser still holds the token of the session that just ended, so api()
  // does take its 401 branch — and this request is the sign-in form, where a 401
  // means the credentials were wrong, not that a session expired.
  const web = boot({ status: 401, detail: "invalid credentials", token: "stale" });

  let message = "";
  try {
    await web.api("/api/login", { method: "POST", body: "{}" });
  } catch (err) {
    message = err.message;
  }

  assert.match(message, /用户名或密码不正确/, `the user was told the wrong thing: ${message}`);
  assert.deepStrictEqual(web.cleared, [], "signing in cleared a token that was never set");
});

test("an expired session still ends the session", async () => {
  // The guard must not swallow the case it exists for.
  const web = boot({ status: 401, detail: "not authenticated", token: "stale" });

  let message = "";
  try {
    await web.api("/api/memos/1");
  } catch (err) {
    message = err.message;
  }

  assert.match(message, /登录状态已失效|登录已过期/, `expected a session message, got: ${message}`);
  // The token must not survive. Whether that goes through setToken("") or the
  // narrower revokeSession() is decided by the draft tests below.
  assert.ok(
    web.cleared.length === 0,
    "an expired session must not take the sign-out path, which drops the draft"
  );
});


/**
 * The same expired session must not cost the composer its text.
 *
 * setToken("") is a sign-out on the web too, and a sign-out drops the draft. A
 * 401 that lands while a memo is half-written is not a sign-out the user chose,
 * so the token goes and the text stays — for the account that wrote it.
 *
 * setToken is the real one here, not a stub: the bug lived in the interaction
 * between api()'s 401 branch and setToken's clearDraft(), so stubbing either
 * side made the test pass no matter what the code did.
 */
function bootRealSetToken({ status, detail, token = "stale", draft = null }) {
  const store = new Map();
  if (draft !== null) store.set("memo_lite_draft", JSON.stringify(draft));
  const context = {
    console,
    state: { token: token, user: { id: 1, username: "zhuquan" }, memos: [], tags: [],
      busy: false, error: "", composerError: "", pendingDelete: null, editingId: 0,
      offset: 0, hasMore: false, loadSeq: 0, query: "", activeTag: "" },
    fetch: async () => ({
      status,
      ok: status < 400,
      json: async () => ({ detail }),
    }),
    localStorage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => store.set(key, value),
      removeItem: (key) => store.delete(key),
    },
    render: () => {},
    dropComposer: () => {},
    dropSearch: () => {},
    Number,
    String,
    Array,
    Object,
    JSON,
    Promise,
    module: { exports: {} },
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(
    [
      "TOKEN_KEY", "DRAFT_KEY", "KNOWN_MESSAGES", "describeError",
      "clearDraft", "setToken", "revokeSession", "hideToast", "toastTimer", "api",
    ].map(grab).join("\n") +
      "\nObject.assign(module.exports, { api, setToken, revokeSession });",
    context
  );
  return {
    api: context.module.exports.api,
    setToken: context.module.exports.setToken,
    state: context.state,
    draft: () => {
      const raw = store.get("memo_lite_draft");
      return raw ? JSON.parse(raw) : null;
    },
    store,
  };
}

test("an expired session mid-write keeps the draft on the web too", async () => {
  const web = bootRealSetToken({
    status: 401,
    detail: "not authenticated",
    draft: { content: "还没保存的重要笔记" },
  });

  let message = "";
  try {
    await web.api("/api/memos", { method: "POST", body: "{}" });
  } catch (err) {
    message = err.message;
  }

  assert.match(message, /登录状态已失效|登录已过期/);
  assert.strictEqual(web.state.token, "", "the dead token must still go");
  assert.strictEqual(web.store.has("memo_lite_token"), false);
  assert.ok(web.draft(), "the typed memo must not be thrown away with the session");
  assert.strictEqual(web.draft().content, "还没保存的重要笔记");
});

test("an explicit sign-out still drops the draft", async () => {
  // The guard must not swallow the case it exists for: setToken("") on its own
  // is a sign-out, and a sign-out takes the text with it.
  const web = bootRealSetToken({
    status: 401,
    detail: "not authenticated",
    draft: { content: "私人笔记" },
  });

  web.setToken("");

  assert.strictEqual(web.state.token, "");
  assert.strictEqual(web.draft(), null, "signing out is a choice; the text goes with it");
});

/**
 * Signing back in must hand the draft to the account that wrote it — and to no
 * other.
 *
 * revokeSession() keeps the draft past a dead token. The login that follows it
 * runs setToken(token), which is the sign-out path wearing a token, and it
 * cleared the draft unconditionally: the one thing the app went to trouble to
 * preserve was destroyed by the very login meant to restore it.
 *
 * These run the real sign-in form, not a hand-rolled setToken(token) call. The
 * order inside the login handler is the whole bug — adopting the token is what
 * decides whose draft survives, and it can only decide that once the identity
 * is known. A test that assigned state.user by hand would pass no matter what
 * order the handler used.
 */
function bootForm({ draft = null, token = "fresh" }) {
  const made = [];
  const store = new Map();
  if (draft !== null) store.set("memo_lite_draft", JSON.stringify(draft));

  function Element(tag) {
    this.tagName = String(tag).toUpperCase();
    this.className = "";
    this.children = [];
    this.listeners = {};
    this.value = "";
    this.textContent = "";
    this.hidden = false;
    this.disabled = false;
    this.style = {};
    this.nodeType = 1;
    made.push(this);
  }
  Element.prototype.addEventListener = function (name, handler) {
    (this.listeners[name] = this.listeners[name] || []).push(handler);
  };
  Element.prototype.append = function (...kids) { this.children.push(...kids); };
  Element.prototype.setAttribute = function () {};
  Element.prototype.replaceChildren = function () { this.children = []; };
  Element.prototype.focus = function () {};
  Element.prototype.scrollIntoView = function () {};

  const root = new Element("div");
  const seen = [];
  let meCalls = 0;
  // The identity the server reports has to be the account that was just typed
  // into the form: that is the whole point of reading it before adopting the
  // token. A fixed username would make every sign-in look like the same person.
  let signedInAs = "";
  const context = {
    console,
    document: {
      createElement: (tag) => new Element(tag),
      createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
      getElementById: () => root,
      querySelector: () => null,
    },
    localStorage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => store.set(key, String(value)),
      removeItem: (key) => store.delete(key),
    },
    fetch: async (url) => {
      seen.push(url);
      if (url === "/api/login") {
        return { status: 200, ok: true, json: async () => ({ token }) };
      }
      if (url === "/api/me") {
        meCalls += 1;
        return { status: 200, ok: true, json: async () => ({ id: 1, username: signedInAs }) };
      }
      return { status: 200, ok: true, json: async () => [] };
    },
    setTimeout,
    clearTimeout,
    URLSearchParams,
    Number, String, Array, Object, JSON, Promise, Boolean, Math, Date,
    module: { exports: {} },
  };
  context.window = context;
  vm.createContext(context);
  // The trailing boot() would render the sign-in form on its own; this drives it
  // by hand so the starting state is the one under test.
  vm.runInContext(source.replace(/\nboot\(\);\s*$/, "\n"), context);

  return {
    made,
    root,
    store,
    state: vm.runInContext("state", context),
    render: () => vm.runInContext("render()", context),
    draft: () => {
      const raw = store.get("memo_lite_draft");
      return raw ? JSON.parse(raw) : null;
    },
    seen,
    meCalls: () => meCalls,
    /** Fills the sign-in form and clicks the button, like a person would. */
    async signIn(account, password) {
      // A signed-out visitor lands on the sign-in form.
      vm.runInContext("render()", context);
      const fields = made.filter((node) => node.tagName === "INPUT");
      assert.ok(fields.length >= 2, "the sign-in form did not render");
      fields[0].value = account;
      signedInAs = account;
      fields[1].value = password;
      const submit = flatten([root]).find(
        (node) => node.tagName === "BUTTON" && String(node.className).includes("primary")
      );
      assert.ok(submit, "the sign-in button did not render");
      await submit.listeners.click[0]();
    },
  };
}

/** Depth-first walk over everything that was drawn. */
function flatten(nodes) {
  const out = [];
  const stack = [...nodes];
  while (stack.length) {
    const node = stack.pop();
    out.push(node);
    for (const child of node.children || []) stack.push(child);
  }
  return out;
}

test("signing back in as the same person keeps the draft", async () => {
  const web = bootForm({ draft: { content: "A 的私人笔记", user: "alice" } });

  // The session died earlier, and the draft outlived it because it must.
  assert.ok(web.draft(), "setup: the draft outlived the dead token");

  // The same person signs back in, through the form.
  await web.signIn("alice", "secret123");

  assert.strictEqual(web.state.token, "fresh", "setup: the login actually happened");
  assert.ok(web.draft(), "the login must not destroy the draft it is restoring");
  assert.strictEqual(web.draft().content, "A 的私人笔记");
});

test("signing in as somebody else drops the draft", async () => {
  // The guard that makes keeping the draft safe: it is only ever handed to the
  // account that wrote it.
  const web = bootForm({ draft: { content: "A 的私人笔记", user: "alice" } });

  await web.signIn("someone-else", "secret123");

  assert.strictEqual(web.state.token, "fresh", "setup: the login actually happened");
  assert.strictEqual(web.draft(), null, "the next account must not inherit the text");
});

test("a draft with no author recorded is dropped on a new sign-in", async () => {
  // A draft written by an older build carries no author. There is no way to
  // know whose it is, so it cannot be shown to anybody.
  const web = bootForm({ draft: { content: "来路不明的旧草稿" } });

  await web.signIn("alice", "secret123");

  assert.strictEqual(web.draft(), null);
});
