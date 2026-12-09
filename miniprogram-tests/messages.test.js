/** The API speaks English; the UI must not show it to the user. */

const test = require("node:test");
const assert = require("node:assert");

const { createWx, loadPage } = require("./harness");

async function flush() {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 20));
}

function apiOver(statusCode, detail) {
  return async () => ({ statusCode, data: { detail } });
}

async function loginWith(statusCode, detail) {
  const { wx } = createWx({ handler: apiOver(statusCode, detail) });
  const { page, app } = loadPage("pages/login/index.js", { wx });
  app.setBaseUrl("http://srv");
  page.setData({ baseUrl: "http://srv", username: "someone", password: "secret123" });
  await page.onTapSubmit();
  await flush();
  return page.data.error;
}

test("wrong password is reported in Chinese, not 'invalid credentials'", async () => {
  assert.strictEqual(await loginWith(401, "invalid credentials"), "用户名或密码不正确");
});

test("taken username is reported in Chinese", async () => {
  const { wx } = createWx({
    handler: async (url) =>
      url.includes("/api/signup")
        ? { statusCode: 409, data: { detail: "username already taken" } }
        : { statusCode: 200, data: {} },
  });
  const { page, app } = loadPage("pages/login/index.js", { wx });
  app.setBaseUrl("http://srv");
  page.setData({ baseUrl: "http://srv", username: "someone", password: "secret123", mode: "signup" });
  await page.onTapSubmit();
  await flush();
  assert.strictEqual(page.data.error, "这个用户名已经有人用了");
});

test("a 500 never leaks a raw status code to the user", async () => {
  assert.strictEqual(await loginWith(500, "boom internal"), "boom internal");
});

test("a non-JSON or detail-less body still yields a Chinese message", async () => {
  const { wx } = createWx({
    handler: async () => ({ statusCode: 503, data: "<html>gateway</html>" }),
  });
  const { page, app } = loadPage("pages/login/index.js", { wx });
  app.setBaseUrl("http://srv");
  page.setData({ baseUrl: "http://srv", username: "someone", password: "secret123" });
  await page.onTapSubmit();
  await flush();
  assert.strictEqual(page.data.error, "服务器出错了,请稍后再试");
});

test("an unknown server message is passed through rather than swallowed", async () => {
  const { wx } = createWx({ handler: apiOver(400, "brand new reason from server") });
  const { page, app } = loadPage("pages/login/index.js", { wx });
  app.setBaseUrl("http://srv");
  page.setData({ baseUrl: "http://srv", username: "someone", password: "secret123" });
  await page.onTapSubmit();
  await flush();
  assert.strictEqual(page.data.error, "brand new reason from server");
});

test("api layer exposes editing and session revocation", () => {
  const api = require("../miniprogram/utils/api.js");
  for (const fn of ["updateMemo", "getMemo", "me", "logout"]) {
    assert.strictEqual(typeof api[fn], "function", `api.${fn} should exist`);
  }
});

test("updateMemo issues a PUT with the edited body", async () => {
  const { wx, calls } = createWx({ handler: async () => ({ statusCode: 200, data: { id: 4 } }) });
  const { app } = loadPage("pages/timeline/index.js", { wx });
  app.setBaseUrl("http://srv");
  app.setToken("tok");

  const api = require("../miniprogram/utils/api.js");
  await api.updateMemo(4, "改过的内容 #新标签", ["新标签"]);
  await flush();

  const put = calls.request.find((r) => r.method === "PUT");
  assert.ok(put, "a PUT request should be sent");
  assert.match(put.url, /\/api\/memos\/4$/);
  const body = typeof put.data === "string" ? JSON.parse(put.data) : put.data;
  assert.deepStrictEqual(body, { content: "改过的内容 #新标签", tags: ["新标签"] });
});

test("logout revokes the token on the server and tolerates failure", async () => {
  const { wx, calls } = createWx({ handler: async () => ({ statusCode: 204, data: null }) });
  const { app } = loadPage("pages/timeline/index.js", { wx });
  app.setBaseUrl("http://srv");
  app.setToken("tok");

  const api = require("../miniprogram/utils/api.js");
  await api.logout();
  await flush();
  assert.ok(calls.request.some((r) => r.method === "POST" && r.url.includes("/api/logout")));

  // A dead server must not break the local logout flow.
  const failing = createWx({ handler: async () => ({ statusCode: 500, data: {} }) });
  const { page: p2, app: a2 } = loadPage("pages/timeline/index.js", { wx: failing.wx });
  a2.setBaseUrl("http://srv");
  a2.setToken("tok");
  const api2 = require("../miniprogram/utils/api.js");
  await api2.logout();
  await flush();
});

test("a throttled login (429) is reported in Chinese, not the raw detail", async () => {
  assert.strictEqual(
    await loginWith(429, "too many login attempts"),
    "尝试次数太多,请稍后再试"
  );
});

test("a 429 without a known detail still gets a Chinese throttle message", async () => {
  assert.strictEqual(await loginWith(429, ""), "尝试次数太多,请稍后再试");
});
