const test = require("node:test");
const assert = require("node:assert");

const { createWx, loadPage } = require("./harness");

async function flush() {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 20));
}

function loginServer(options = {}) {
  return async (url, opts) => {
    if (url.includes("/api/login")) {
      const body = typeof opts.data === "string" ? JSON.parse(opts.data) : opts.data;
      if (options.badPassword) return { statusCode: 401, data: { detail: "凭证无效" } };
      return { statusCode: 200, data: { token: "srv-token" } };
    }
    if (url.includes("/api/signup")) {
      if (options.taken) return { statusCode: 409, data: { detail: "用户名已被占用" } };
      return { statusCode: 201, data: { id: 1, username: "u" } };
    }
    if (url.includes("/api/health")) return { statusCode: 200, data: { status: "ok" } };
    return { statusCode: 404, data: { detail: "not found" } };
  };
}

test("login refuses to run without a server address", async () => {
  const { wx, calls } = createWx({ handler: loginServer() });
  const { page } = loadPage("pages/login/index.js", { wx });
  page.setData({ baseUrl: "", username: "u", password: "secret123" });
  await page.onTapSubmit();
  await flush();
  assert.strictEqual(page.data.error, "请填写服务器地址");
  assert.strictEqual(calls.request.length, 0);
});

test("login validates a short password locally", async () => {
  const { wx, calls } = createWx({ handler: loginServer() });
  const { page } = loadPage("pages/login/index.js", { wx });
  page.setData({ baseUrl: "http://srv", username: "u", password: "123" });
  await page.onTapSubmit();
  await flush();
  assert.strictEqual(page.data.error, "密码至少 6 位");
  assert.strictEqual(calls.request.length, 0);
});

test("login stores the token and jumps to the timeline", async () => {
  const { wx, calls } = createWx({ handler: loginServer() });
  const { page, app } = loadPage("pages/login/index.js", { wx });
  page.setData({ baseUrl: "http://srv:8100", username: "demo", password: "secret123" });
  await page.onTapSubmit();
  await flush();
  assert.strictEqual(app.globalData.token, "srv-token");
  assert.strictEqual(app.globalData.baseUrl, "http://srv:8100");
  assert.deepStrictEqual(calls.navigate, [{ type: "reLaunch", url: "/pages/timeline/index" }]);
});

test("login shows the server message when credentials are wrong", async () => {
  const { wx } = createWx({ handler: loginServer({ badPassword: true }) });
  const { page, app } = loadPage("pages/login/index.js", { wx });
  page.setData({ baseUrl: "http://srv", username: "demo", password: "wrongpass" });
  await page.onTapSubmit();
  await flush();
  assert.match(page.data.error, /凭证无效/);
  assert.strictEqual(app.globalData.token, "");
});

test("an expired session on a protected call redirects to login", async () => {
  const { wx, calls } = createWx({
    handler: async (url) => {
      if (url.includes("/api/memos")) return { statusCode: 401, data: { detail: "unauthorized" } };
      if (url.includes("/api/tags")) return { statusCode: 401, data: { detail: "unauthorized" } };
      return { statusCode: 200, data: {} };
    },
  });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("stale");
  app.setBaseUrl("http://srv");
  page.onShow();
  await flush();
  assert.strictEqual(app.globalData.token, "");
  assert.ok(calls.navigate.some((n) => n.url === "/pages/login/index"));
});

test("signup mode registers before logging in", async () => {
  const { wx, calls } = createWx({ handler: loginServer() });
  const { page, app } = loadPage("pages/login/index.js", { wx });
  page.setData({ mode: "signup", baseUrl: "http://srv", username: "new", password: "secret123" });
  await page.onTapSubmit();
  await flush();
  const posts = calls.request.filter((r) => r.method === "POST");
  assert.ok(posts.some((r) => r.url.includes("/api/signup")));
  assert.ok(posts.some((r) => r.url.includes("/api/login")));
  assert.strictEqual(app.globalData.token, "srv-token");
});

test("signup reports a taken username", async () => {
  const { wx } = createWx({ handler: loginServer({ taken: true }) });
  const { page } = loadPage("pages/login/index.js", { wx });
  page.setData({ mode: "signup", baseUrl: "http://srv", username: "dup", password: "secret123" });
  await page.onTapSubmit();
  await flush();
  assert.match(page.data.error, /用户名已被占用/);
});

test("ping reports a healthy server", async () => {
  const { wx } = createWx({ handler: loginServer() });
  const { page } = loadPage("pages/login/index.js", { wx });
  page.setData({ baseUrl: "http://srv" });
  await page.onTapPing();
  await flush();
  assert.strictEqual(page.data.error, "");
});

test("editor refuses empty content", async () => {
  const { wx, calls } = createWx({ handler: async () => ({ statusCode: 200, data: {} }) });
  const { page } = loadPage("pages/editor/index.js", { wx });
  page.onContentInput({ detail: { value: "   " } });
  await page.onTapSave();
  await flush();
  assert.strictEqual(page.data.error, "写点什么再保存");
  assert.strictEqual(calls.request.length, 0);
});

test("editor derives live tags as you type", () => {
  const { wx } = createWx({ handler: async () => ({ statusCode: 200, data: {} }) });
  const { page } = loadPage("pages/editor/index.js", { wx });
  page.onContentInput({ detail: { value: "买牛奶 #生活 和 C# #工作" } });
  assert.deepStrictEqual(page.data.tags, ["生活", "工作"]);
  assert.strictEqual(page.data.count, "买牛奶 #生活 和 C# #工作".length);
});

test("editor sends trimmed content with extracted tags", async () => {
  const { wx, calls } = createWx({
    handler: async (url, opts) => {
      if (opts.method === "POST") return { statusCode: 201, data: { id: 5 } };
      return { statusCode: 200, data: {} };
    },
  });
  const { page, app } = loadPage("pages/editor/index.js", { wx });
  app.setBaseUrl("http://srv");
  app.setToken("tok");
  page.onContentInput({ detail: { value: "  记得买菜 #生活  " } });
  await page.onTapSave();
  await flush();
  const post = calls.request.find((r) => r.method === "POST");
  const body = typeof post.data === "string" ? JSON.parse(post.data) : post.data;
  assert.strictEqual(body.content, "记得买菜 #生活");
  assert.deepStrictEqual(body.tags, ["生活"]);
});

test("editor keeps a draft across a restart", async () => {
  const { wx, calls } = createWx({ handler: async () => ({ statusCode: 200, data: {} }) });
  const first = loadPage("pages/editor/index.js", { wx });
  // A restart carries the account as well as the text: the draft is stamped with
  // whoever wrote it, so the next instance can tell whose it is. The name has to
  // be known before the editor opens, exactly as the runtime has it.
  first.app.setToken("tokA");
  first.app.globalData.user = "alice";
  first.page.onLoad();
  first.page.onContentInput({ detail: { value: "还没保存的草稿 #临时" } });
  assert.ok(wx.getStorageSync("memo_lite_draft"), "typing should persist a draft");

  // A fresh page instance reads what the previous one left behind.
  const second = loadPage("pages/editor/index.js", { wx });
  second.app.globalData.user = "alice";
  second.page.onLoad();
  assert.strictEqual(second.page.data.content, "还没保存的草稿 #临时");
  assert.deepStrictEqual(second.page.data.tags, ["临时"]);
  assert.strictEqual(second.page.data.count, "还没保存的草稿 #临时".length);
});

test("editor clears the draft once the memo is saved", async () => {
  const { wx } = createWx({
    handler: async (url, opts) =>
      opts.method === "POST" ? { statusCode: 201, data: { id: 7 } } : { statusCode: 200, data: {} },
  });
  const { page, app } = loadPage("pages/editor/index.js", { wx });
  app.setBaseUrl("http://srv");
  app.setToken("tok");
  page.onContentInput({ detail: { value: "已保存的内容" } });
  await page.onTapSave();
  await flush();
  assert.strictEqual(wx.getStorageSync("memo_lite_draft"), "");
});

test("editor keeps the draft when saving fails so nothing is lost", async () => {
  const { wx } = createWx({
    handler: async () => ({ statusCode: 500, data: { detail: "服务器炸了" } }),
  });
  const { page, app } = loadPage("pages/editor/index.js", { wx });
  app.setBaseUrl("http://srv");
  app.setToken("tok");
  page.onContentInput({ detail: { value: "要重试的内容" } });
  await page.onTapSave();
  await flush();
  assert.strictEqual(page.data.busy, false, "the save button must become clickable again");
  assert.match(page.data.error, /服务器炸了/);
  assert.strictEqual(wx.getStorageSync("memo_lite_draft").content, "要重试的内容");
});
