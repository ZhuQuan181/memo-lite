/**
 * A login that got the token but could not finish must still say something.
 *
 * The sign-in handler adopts the token first — which redraws the page into the
 * app shell — and only then reads the identity and the first page. A fault in
 * either of those used to land in a catch that wrote to a form the redraw had
 * already thrown away, leaving a signed-in user looking at an empty list with
 * no name, no message, and no retry.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const WEB = path.join(__dirname, "..", "memo_lite", "static", "app.js");
const source = fs.readFileSync(WEB, "utf8");

/** Element stand-in that records what was drawn, so the tree can be walked. */
function makeTree() {
  const made = [];
  function Element(tag) {
    this.tagName = String(tag).toUpperCase();
    this.className = "";
    this.props = {};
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
  Element.prototype.append = function (...kids) {
    for (const kid of kids) this.children.push(kid);
  };
  Element.prototype.setAttribute = function (name, value) {
    this.props[name] = value;
  };
  Element.prototype.replaceChildren = function () {
    this.children = [];
  };
  Element.prototype.focus = function () {};
  Element.prototype.scrollIntoView = function () {};
  return { made, Element };
}

/**
 * Boots the whole bundle against a fake DOM. `failAfterLogin` names the request
 * that breaks once the token is in hand.
 */
function boot(settings = {}) {
  const { made, Element } = makeTree();
  const root = new Element("div");
  const store = new Map();
  const seen = [];
  let meCalls = 0;

  const context = {
    document: {
      createElement: (tag) => new Element(tag),
      createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
      getElementById: (id) => (id === "app" ? root : new Element("div")),
      querySelector: () => null,
    },
    localStorage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => store.set(key, String(value)),
      removeItem: (key) => store.delete(key),
    },
    fetch: async (url, options) => {
      seen.push(url);
      if (url === "/api/login") {
        return { status: 200, ok: true, json: async () => ({ token: "tok123" }) };
      }
      if (url === "/api/me") {
        meCalls += 1;
        if (settings.failAfterLogin) throw new Error("网络不可用");
        return { status: 200, ok: true, json: async () => ({ id: 1, username: "alice" }) };
      }
      if (settings.failAfterLogin) throw new Error("网络不可用");
      return { status: 200, ok: true, json: async () => [] };
    },
    console,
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
    module: { exports: {} },
  };
  context.window = context;
  vm.createContext(context);

  // The trailing boot() runs the identity read on load; this test drives login
  // by hand instead, so it is stripped.
  vm.runInContext(source.replace(/\nboot\(\);\s*$/, "\n"), context);

  return {
    context,
    root,
    made,
    store,
    seen,
    meCalls: () => meCalls,
    state: vm.runInContext("state", context),
    render: () => vm.runInContext("render()", context),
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

/** Every string the user could read, text nodes included. */
function visibleText(nodes) {
  return flatten(nodes)
    .map((node) => node.textContent)
    .filter((value) => typeof value === "string" && value.trim())
    .join("\n");
}

test("a login that cannot finish still tells the user what happened", async () => {
  const web = boot({ failAfterLogin: true });
  web.render();

  const fields = web.made.filter((node) => node.tagName === "INPUT");
  assert.ok(fields.length >= 2, "the sign-in form did not render");
  fields[0].value = "alice";
  fields[1].value = "secret123";

  const submit = flatten([web.root]).find(
    (node) => node.tagName === "BUTTON" && String(node.className).includes("primary")
  );
  assert.ok(submit, "the sign-in button did not render");
  await submit.listeners.click[0]();

  assert.ok(web.meCalls() >= 1, "the identity read never ran");
  assert.strictEqual(web.state.token, "tok123", "the session should be adopted");
  // The failure has to reach the screen: the form that raised it was discarded
  // when setToken() redrew into the app shell.
  const shown = visibleText([web.root]);
  assert.match(
    shown,
    /网络不可用/,
    `the user was left with no explanation; the page showed: ${JSON.stringify(shown)}`
  );
});

test("a working login still reaches the list", async () => {
  const web = boot();
  web.render();

  const fields = web.made.filter((node) => node.tagName === "INPUT");
  fields[0].value = "alice";
  fields[1].value = "secret123";
  const submit = flatten([web.root]).find(
    (node) => node.tagName === "BUTTON" && String(node.className).includes("primary")
  );
  await submit.listeners.click[0]();

  assert.strictEqual(web.state.error, "");
  // The header shows the signed-in name, and it is the only place the identity
  // surfaces once the sign-in form is gone.
  const shown = visibleText([web.root]);
  assert.match(shown, /alice/, `the signed-in name never reached the screen: ${JSON.stringify(shown)}`);
});
