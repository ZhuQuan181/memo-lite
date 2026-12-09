/**
 * Local validation must reject what the server would reject, and must phrase
 * a server error in a way a Chinese-speaking user can act on.
 */

const test = require("node:test");
const assert = require("node:assert");

const api = require("../miniprogram/utils/api.js");
const { createWx, loadPage } = require("./harness");

async function flush() {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 20));
}

test("credentials are validated locally before any request", async () => {
  const { wx, calls } = createWx();
  const { page, app } = loadPage("pages/login/index.js", { wx });
  app.setBaseUrl("http://srv");

  page.onBaseUrlInput({ detail: { value: "http://srv" } });
  page.onUsernameInput({ detail: { value: "zhangsan" } });
  page.onPasswordInput({ detail: { value: "123" } });
  await page.onTapSubmit();
  await flush();

  assert.deepStrictEqual(calls.request, [], "a short password must not hit the network");
  assert.match(page.data.error, /密码至少 6 位/);
});

test("an over-long password is rejected locally", async () => {
  const { wx, calls } = createWx();
  const { page, app } = loadPage("pages/login/index.js", { wx });
  app.setBaseUrl("http://srv");

  page.onBaseUrlInput({ detail: { value: "http://srv" } });
  page.onUsernameInput({ detail: { value: "zhangsan" } });
  page.onPasswordInput({ detail: { value: "x".repeat(api.LIMITS.password.max + 1) } });
  await page.onTapSubmit();
  await flush();

  assert.deepStrictEqual(calls.request, []);
  assert.match(page.data.error, /密码最多 256 位/);
});

test("an over-long username is rejected locally", async () => {
  const { wx, calls } = createWx();
  const { page, app } = loadPage("pages/login/index.js", { wx });
  app.setBaseUrl("http://srv");

  page.onBaseUrlInput({ detail: { value: "http://srv" } });
  page.onUsernameInput({ detail: { value: "u".repeat(api.LIMITS.username.max + 1) } });
  page.onPasswordInput({ detail: { value: "secret123" } });
  await page.onTapSubmit();
  await flush();

  assert.deepStrictEqual(calls.request, []);
  assert.match(page.data.error, /用户名最多 64 个字/);
});

test("a valid pair still goes over the wire", async () => {
  const { wx, calls } = createWx({
    handler: async () => ({ statusCode: 200, data: { token: "tok" } }),
  });
  const { page, app } = loadPage("pages/login/index.js", { wx });
  app.setBaseUrl("http://srv");

  page.onBaseUrlInput({ detail: { value: "http://srv" } });
  page.onUsernameInput({ detail: { value: "zhangsan" } });
  page.onPasswordInput({ detail: { value: "secret123" } });
  await page.onTapSubmit();
  await flush();

  assert.strictEqual(calls.request.length, 1);
  assert.strictEqual(app.globalData.token, "tok");
  assert.deepStrictEqual(calls.navigate, [{ type: "reLaunch", url: "/pages/timeline/index" }]);
});

test("a FastAPI validation error is not shown as raw JSON", async () => {
  const message = api.translate(
    [{ loc: ["body", "password"], msg: "String should have at least 6 characters" }],
    422
  );
  assert.ok(!/\{|\[|loc|msg/i.test(message), "the raw payload leaked into the toast: " + message);
  assert.strictEqual(message, "请检查填写的内容");
});

test("409 and 422 have their own wording when the server sends no detail", () => {
  assert.strictEqual(api.translate(undefined, 409), "这个用户名已经有人用了");
  assert.strictEqual(api.translate(undefined, 422), "请检查填写的内容");
  // A detail the server chose to phrase for the user still wins, even on 401.
  assert.strictEqual(
    api.translate("invalid credentials", 401),
    "用户名或密码不正确"
  );
  assert.strictEqual(api.translate("some detail", 401), "some detail");
});

test("an unknown server detail still reaches the user verbatim", () => {
  assert.strictEqual(api.translate("some new server message", 400), "some new server message");
});

test("an over-long memo is refused without a request", async () => {
  const { wx, calls } = createWx();
  const { page, app } = loadPage("pages/editor/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");

  page.onContentInput({ detail: { value: "字".repeat(api.LIMITS.content.max + 1) } });
  await page.onTapSave();
  await flush();

  assert.deepStrictEqual(calls.request, []);
  assert.match(page.data.error, /内容最多 20000 字/);
});

test("an over-long tag is refused without a request", async () => {
  const { wx, calls } = createWx();
  const { page, app } = loadPage("pages/editor/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");

  // extractTags caps at TAG_MAX, so hand the validator the tag directly.
  page.onContentInput({ detail: { value: "hi #tag" } });
  const problem = api.validateMemo("hi", ["x".repeat(30)]);
  assert.match(problem, /标签最多 24 个字/);
  assert.strictEqual(api.validateMemo("hi", []), "");
  assert.deepStrictEqual(calls.request, []);
});

test("a request timeout is reported differently from a dead host", async () => {
  const { wx, calls } = createWx({
    handler: async () => ({ throw: { errMsg: "request:fail timeout" } }),
  });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");

  await page.fetchPage();
  await flush();

  // The page fetches the list and the tag rail together.
  assert.strictEqual(calls.request.length, 2);
  assert.match(page.data.error, /请求超时/);
});

test("a dead host keeps the connection message", async () => {
  const { wx } = createWx({
    handler: async () => ({ throw: { errMsg: "request:fail" } }),
  });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");

  await page.fetchPage();
  await flush();

  assert.match(page.data.error, /网络不可用/);
});
