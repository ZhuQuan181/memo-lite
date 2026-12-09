/**
 * boot() runs /api/me before showing anything. A failure there has two very
 * different causes, and only one of them means the session is dead:
 *
 *   - a 401: api() has already cleared the token, signing out is correct;
 *   - a network or 5xx fault: the token is still there, and the user is still
 *     holding an unsaved memo in the draft.
 *
 * Signing out on the second cause destroys that draft, which is the one piece
 * of state the app deliberately works hard to keep.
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

const NEEDED = [
  "app", "TOKEN_KEY", "DRAFT_KEY", "state", "PAGE_SIZE", "api", "describeError",
  "formatTime", "readDraft", "writeDraft", "clearDraft", "KNOWN_MESSAGES",
  "LIMITS", "TAG_MAX", "setToken", "revokeSession", "loadMemos", "refresh", "reload",
  "loadMore",
  "boot", "syncLimits", "validateContent", "extractTags",
  "THEME_KEY", "applyTheme", "readTheme",
];

/**
 * Boots the real boot()/api() pair against a stubbed fetch. `me` is what the
 * /api/me call does: a status to answer with, or an exception to throw the way
 * a dropped connection would.
 */
function boot(me) {
  const store = {
    memo_lite_token: "tok",
    memo_lite_draft: JSON.stringify({ content: "unsaved thoughts" }),
  };
  const calls = [];
  const context = {
    console,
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
      documentElement: { setAttribute() {}, removeAttribute() {} },
    },
    localStorage: {
      getItem: (key) => (key in store ? store[key] : ""),
      setItem: (key, value) => { store[key] = String(value); },
      removeItem: (key) => { delete store[key]; },
    },
    fetch: async (url) => {
      calls.push(url);
      if (url === "/api/me") {
        if (me instanceof Error) throw me;
        return { status: me, ok: me < 400, json: async () => ({ detail: "nope" }) };
      }
      return { status: 200, ok: true, json: async () => [] };
    },
    setTimeout,
    clearTimeout,
    URLSearchParams, URL, Number, Array, Object, String, Boolean, Promise, JSON, Math, Date,
    // boot() ends in render(). The real one rebuilds the whole page, which is
    // the job of web-parity.test.js; here the only thing worth watching is
    // whether boot() gets as far as deciding what to draw.
    render: () => {},
  };
  context.window = context;
  context.module = { exports: {} };
  vm.createContext(context);
  vm.runInContext(
    NEEDED.map(grab).join("\n") +
      "\nObject.assign(module.exports, { boot, state, readDraft });",
    context
  );
  const exports = context.module.exports;
  return { exports, state: exports.state, calls, store, readDraft: exports.readDraft };
}

test("a network failure at boot keeps the session and the draft", async () => {
  // The token is fine; the network is not. Signing out here would take the
  // unsaved memo with it.
  const { exports, state, store } = boot(new TypeError("Failed to fetch"));
  await exports.boot();

  assert.strictEqual(state.token, "tok", "a network fault is not a dead session");
  assert.strictEqual(store.memo_lite_draft, JSON.stringify({ content: "unsaved thoughts" }),
    "the draft was destroyed by a transient error");
  assert.strictEqual(readDraftOf(store), "unsaved thoughts");
  assert.ok(state.error, "the failure has to be visible rather than silent");
});

test("a 500 at boot keeps the session and the draft", async () => {
  const { exports, state, store } = boot(500);
  await exports.boot();

  assert.strictEqual(state.token, "tok");
  assert.strictEqual(store.memo_lite_draft, JSON.stringify({ content: "unsaved thoughts" }));
});

test("a 401 at boot does sign out, because the session really is dead", async () => {
  // The opposite case has to keep working: api() clears the token on a 401,
  // and a dead session must not be left on screen.
  const { exports, state, store } = boot(401);
  await exports.boot();

  assert.strictEqual(state.token, "", "an expired session was left signed in");
  assert.strictEqual(store.memo_lite_token, undefined);
});

test("boot with no token does not fetch a session", async () => {
  // syncLimits() still asks /api/health, which is deliberate: the composer
  // needs the real cap whether or not anyone is signed in. What it must not do
  // is fetch a session or a timeline for somebody with no session.
  const { exports, state, calls } = boot(200);
  state.token = "";
  await exports.boot();

  assert.ok(!calls.includes("/api/me"), "an anonymous boot must not ask for a session");
  assert.ok(
    !calls.some((url) => String(url).startsWith("/api/memos")),
    "an anonymous boot must not ask for memos"
  );
});

function readDraftOf(store) {
  const raw = store.memo_lite_draft;
  if (!raw) return "";
  const parsed = JSON.parse(raw);
  return parsed && typeof parsed.content === "string" ? parsed.content : "";
}
