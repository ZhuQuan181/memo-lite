/**
 * Logging out must revoke the token on the server, not just forget it
 * locally — a token left valid on the server is a leaked credential.
 */

const test = require("node:test");
const assert = require("node:assert");

const { createWx, loadPage } = require("./harness");

async function flush() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 30));
}

const OK = async () => ({ statusCode: 200, data: [] });

function timeline(handler) {
  const ctx = createWx({ handler: handler || OK });
  const { page, app } = loadPage("pages/timeline/index.js", { wx: ctx.wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  return { ...ctx, page, app };
}

function confirmModal(wx, calls, confirm) {
  const original = wx.showModal;
  wx.showModal = (o) => {
    calls.modal.push(o);
    o.success && o.success({ confirm });
  };
  return () => {
    wx.showModal = original;
  };
}

test("logout revokes the token server-side then returns to login", async () => {
  const requests = [];
  const { wx, calls, page, app } = timeline(async (url, opts) => {
    requests.push(`${opts.method} ${url}`);
    if (url.includes("/api/logout")) return { statusCode: 204, data: null };
    return { statusCode: 200, data: [] };
  });

  const restore = confirmModal(wx, calls, true);
  page.onLogout();
  await flush();
  restore();

  assert.ok(
    requests.some((r) => r.startsWith("POST") && r.includes("/api/logout")),
    "the server must be told to drop the token"
  );
  assert.strictEqual(app.globalData.token, "", "local token must be cleared");
  assert.deepStrictEqual(calls.navigate, [{ type: "reLaunch", url: "/pages/login/index" }]);
});

test("logout still clears locally when the server is unreachable", async () => {
  const { wx, calls, page, app } = timeline(async () => {
    throw new Error("network down");
  });

  const restore = confirmModal(wx, calls, true);
  page.onLogout();
  await flush();
  restore();

  assert.strictEqual(app.globalData.token, "", "a dead server must not trap the user");
  assert.deepStrictEqual(calls.navigate, [{ type: "reLaunch", url: "/pages/login/index" }]);
});

test("cancelling the logout dialog changes nothing", async () => {
  const requests = [];
  const { wx, calls, page, app } = timeline(async (url, opts) => {
    requests.push(`${opts.method} ${url}`);
    return { statusCode: 200, data: [] };
  });

  const restore = confirmModal(wx, calls, false);
  page.onLogout();
  await flush();
  restore();

  assert.strictEqual(app.globalData.token, "tok", "token survives a cancel");
  assert.ok(!requests.some((r) => r.includes("/api/logout")), "no server call on cancel");
  assert.deepStrictEqual(calls.navigate, []);
});
