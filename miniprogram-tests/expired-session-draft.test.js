/**
 * An expired session must not cost the user their typed text.
 *
 * `setToken("")` is a sign-out, and a sign-out drops the draft because the
 * next account must not be shown someone else's note. A 401 that arrives
 * mid-save is not a sign-out the user chose: the text on screen is the one
 * thing they cannot retype, so it survives — but only for the account that
 * wrote it.
 */

const test = require("node:test");
const assert = require("node:assert");

const { createWx, loadPage } = require("./harness.js");
const { STORAGE_KEYS } = require("../miniprogram/utils/api.js");

async function flush() {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 20));
}

/**
 * One app instance for the whole scenario. The runtime runs the App body once
 * at launch and never again, so globalData is the state that survives a page
 * reload; a fresh app per page would silently erase the signed-in identity.
 */
function session(handler) {
  const { wx, calls } = createWx({ handler });
  const boot = loadPage("pages/editor/index.js", { wx });
  boot.app.setToken("tok");
  boot.app.setBaseUrl("http://srv");
  return { wx, calls, app: boot.app };
}

/** Opens the editor on a fresh page against the same app instance. */
function openEditor(session_, { user = undefined, query = undefined } = {}) {
  // The identity has to be in place before onLoad reads it, exactly as the
  // runtime does: /api/me resolves while the editor is already on screen.
  if (user !== undefined) session_.app.globalData.user = user;
  const loaded = loadPage("pages/editor/index.js", {
    wx: session_.wx,
    app: session_.app,
    onLoad: query === undefined,
  });
  if (query !== undefined) loaded.page.onLoad(query);
  return loaded;
}

test("an expired session on save keeps the draft", async () => {
  const s = session(async () => ({ statusCode: 401, data: { detail: "not authenticated" } }));
  const { page } = openEditor(s, { user: "zhuquan" });

  page.onContentInput({ detail: { value: "重要内容还没保存 #idea" } });
  await page.onTapSave();
  await flush();

  assert.strictEqual(page.data.error, "登录状态已失效,请重新登录");
  assert.strictEqual(s.wx.getStorageSync(STORAGE_KEYS.token), "", "the dead token must still go");
  const draft = s.wx.getStorageSync(STORAGE_KEYS.draft);
  assert.ok(draft, "typed text must survive an expired session");
  assert.ok(draft.content.includes("重要内容还没保存"));
  assert.strictEqual(draft.user, "zhuquan", "the draft keeps its author");
});

test("a failed save on a lost connection keeps the draft too", async () => {
  const s = session(async () => ({ throw: { errMsg: "request:fail" } }));
  const { page } = openEditor(s, { user: "zhuquan" });

  page.onContentInput({ detail: { value: "断网时写的" } });
  await page.onTapSave();
  await flush();

  assert.ok(s.wx.getStorageSync(STORAGE_KEYS.draft), "offline save must not lose text");
});

test("the draft written before an expired session comes back for that author", async () => {
  const s = session(async () => ({ statusCode: 401, data: { detail: "not authenticated" } }));
  const first = openEditor(s, { user: "zhuquan" });

  first.page.onContentInput({ detail: { value: "半条命" } });
  await first.page.onTapSave();
  await flush();

  // Signed back in as the same person: the draft must still be there.
  const revived = openEditor(s, { user: "zhuquan" });
  await flush();
  assert.strictEqual(revived.page.data.content, "半条命");
});

test("the draft from a dead session is never shown to a different account", async () => {
  const s = session(async () => ({ statusCode: 401, data: { detail: "not authenticated" } }));
  const first = openEditor(s, { user: "zhuquan" });

  first.page.onContentInput({ detail: { value: "私人笔记" } });
  await first.page.onTapSave();
  await flush();
  assert.ok(s.wx.getStorageSync(STORAGE_KEYS.draft), "kept for its author");

  const other = openEditor(s, { user: "someone-else" });
  await flush();
  assert.strictEqual(other.page.data.content, "", "another account must not see it");
  assert.strictEqual(other.page.data.count, 0);
});

test("a draft the user typed during this session still restores", async () => {
  const s = session(async () => ({ statusCode: 200, data: {} }));
  const first = openEditor(s, { user: "zhuquan" });

  first.page.onContentInput({ detail: { value: "随手记" } });

  const reloaded = openEditor(s, { user: "zhuquan" });
  await flush();
  assert.strictEqual(reloaded.page.data.content, "随手记");
});

test("signing out still drops the draft even though the token is already dead", async () => {
  const s = session(async () => ({ statusCode: 401, data: { detail: "not authenticated" } }));
  const first = openEditor(s, { user: "zhuquan" });

  first.page.onContentInput({ detail: { value: "私人笔记" } });
  await first.page.onTapSave();
  await flush();

  // An explicit sign-out is a choice; the text goes with it.
  s.app.setToken("");
  assert.strictEqual(s.wx.getStorageSync(STORAGE_KEYS.draft), "");
  assert.strictEqual(s.wx.getStorageSync(STORAGE_KEYS.token), "");
});

/**
 * A cold start must not delete a draft whose author is not known yet.
 *
 * The token is restored at launch, but the name that goes with it arrives from
 * /api/me — a round trip. Tapping "+" during that window is entirely ordinary
 * on a slow connection, and the editor read globalData.user, found null, and
 * stamped the draft with an empty author. claimDraft() then matched "" against
 * "zhuquan" and deleted the one thing the user could not retype.
 */
test("a draft survives a cold start while the identity is still in flight", async () => {
  const s = session(async (url) => {
    if (url.endsWith("/api/memos")) return { statusCode: 200, data: [] };
    if (url.endsWith("/api/tags")) return { statusCode: 200, data: [] };
    // The identity has not come back. Nothing about it is knowable yet.
    if (url.endsWith("/api/me")) return new Promise(() => {});
    return { statusCode: 200, data: {} };
  });
  s.app.setToken("tokA");
  s.app.globalData.user = null;
  s.wx.setStorageSync(STORAGE_KEYS.draft, { content: "A 没保存的笔记", user: "A" });

  const { page } = openEditor(s, { query: undefined });

  const draft = s.wx.getStorageSync(STORAGE_KEYS.draft);
  assert.ok(draft, "an unattributable draft must not be deleted for want of a name");
  assert.strictEqual(draft.user, "A", "the recorded author must survive untouched");
  assert.strictEqual(page.data.content, "", "and must not be shown to nobody in particular");
});

test("a draft is offered as soon as the identity it belongs to arrives", async () => {
  const s = session(async (url) => {
    if (url.endsWith("/api/memos")) return { statusCode: 200, data: [] };
    if (url.endsWith("/api/tags")) return { statusCode: 200, data: [] };
    if (url.endsWith("/api/me")) return { statusCode: 200, data: { username: "A" } };
    return { statusCode: 200, data: {} };
  });
  s.app.setToken("tokA");
  s.app.globalData.user = null;
  s.wx.setStorageSync(STORAGE_KEYS.draft, { content: "A 没保存的笔记", user: "A" });

  const { page } = openEditor(s, { query: undefined });
  // The editor opened during the window and could not act on it yet.
  assert.strictEqual(page.data.content, "");

  // The identity lands while the editor is already open — the normal order on
  // a slow connection, and the order the whole guard depends on. It is published
  // through the app, which is what the waiting editor is subscribed to.
  s.app.setIdentity("A");

  assert.strictEqual(page.data.content, "A 没保存的笔记");
  assert.ok(s.wx.getStorageSync(STORAGE_KEYS.draft), "the draft is still unclaimed");
});

test("an identity that arrives late is still only handed to its author", async () => {
  // The other half of the same guard. Waiting for the name is only safe if the
  // wait ends in the same decision it always did: the draft comes back to the
  // account that wrote it, and to nobody else.
  const s = session(async (url) => {
    if (url.endsWith("/api/memos")) return { statusCode: 200, data: [] };
    if (url.endsWith("/api/tags")) return { statusCode: 200, data: [] };
    if (url.endsWith("/api/me")) return { statusCode: 200, data: { username: "B" } };
    return { statusCode: 200, data: {} };
  });
  s.app.setToken("tokB");
  s.app.globalData.user = null;
  s.wx.setStorageSync(STORAGE_KEYS.draft, { content: "A 没保存的笔记", user: "A" });

  const { page } = openEditor(s, { query: undefined });
  s.app.setIdentity("B");

  assert.strictEqual(page.data.content, "", "B must not be shown A's text");
  assert.strictEqual(s.wx.getStorageSync(STORAGE_KEYS.draft), "");
});

test("a second identity cannot re-home a draft already on screen", async () => {
  // setIdentity is idempotent on purpose. A repeat answer — a refresh, a retry —
  // must not move text the user is already looking at to a different author.
  const s = session(async () => ({ statusCode: 200, data: { username: "A" } }));
  s.app.setToken("tokA");
  s.app.globalData.user = null;
  s.wx.setStorageSync(STORAGE_KEYS.draft, { content: "A 的笔记", user: "A" });

  const { page } = openEditor(s, { query: undefined });
  s.app.setIdentity("A");
  assert.strictEqual(page.data.content, "A 的笔记");

  s.app.setIdentity("B");
  assert.strictEqual(page.data.content, "A 的笔记", "the text on screen stays put");
});

/**
 * Round 9: the same cold-start window, but the user types into it. persistDraft
 * stamps this.draftUser, which is still unknown while /api/me is in flight, so
 * the text is written with an empty author — and claimFor() then deletes it as
 * belonging to nobody. The box keeps showing the text, so nothing looks wrong
 * until the next restart.
 */

/** An editor opened while the session's author is still unknown. */
async function coldEditor(calls) {
  const { wx } = createWx({
    handler: async (url) => {
      if (url.endsWith("/api/me")) {
        calls.push(url);
        return { statusCode: 200, data: { username: "alice" } };
      }
      calls.push(url);
      return { statusCode: 200, data: [] };
    },
  });
  const { page, app } = loadPage("pages/editor/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  return { page, app, wx, calls };
}

function storedDraft(wx) {
  const dump = wx.getStorageSync("memo_lite_draft");
  return dump && typeof dump === "object" ? dump : null;
}

test("a draft typed during the cold start is re-attributed, not deleted", async () => {
  // The keystroke is written down immediately — a crash before the name arrives
  // must not lose it — but the empty author it is stamped with is provisional,
  // and claimFor() has to replace it rather than treat it as somebody else's.
  const calls = [];
  const { page, app, wx } = await coldEditor(calls);
  page.onLoad();
  await flush();

  page.onContentInput({ detail: { value: "半张没写完的清单" } });
  assert.ok(storedDraft(wx), "the keystroke was not written down at all");

  app.setIdentity("alice");
  await flush();

  const draft = storedDraft(wx);
  assert.ok(draft, "the draft the user typed was thrown away once the name arrived");
  assert.strictEqual(
    draft.user,
    "alice",
    "the draft kept no author, so it would be deleted on the next launch"
  );
  assert.strictEqual(page.data.content, "半张没写完的清单");
});

test("a draft typed during the cold start survives when the name arrives", async () => {
  const calls = [];
  const { page, app, wx } = await coldEditor(calls);
  page.onLoad();
  await flush();

  page.onContentInput({ detail: { value: "半张没写完的清单" } });
  app.setIdentity("alice");
  await flush();

  const draft = storedDraft(wx);
  assert.ok(
    draft,
    "the draft the user typed was thrown away once the author finally arrived"
  );
  assert.strictEqual(draft.content, "半张没写完的清单");
  assert.strictEqual(page.data.content, "半张没写完的清单");
});

test("the draft typed during a cold start is still the user's own on restart", async () => {
  // The point of stamping an author is the next launch: the same account must
  // get its text back, and a different one must not.
  const calls = [];
  const { page, app, wx } = await coldEditor(calls);
  page.onLoad();
  await flush();
  page.onContentInput({ detail: { value: "我的笔记" } });
  app.setIdentity("alice");
  await flush();

  // Restart the editor for the same account.
  const { page: second, app: app2 } = loadPage("pages/editor/index.js", { wx });
  app2.setIdentity("alice");
  second.onLoad();
  await flush();
  assert.strictEqual(
    second.data.content,
    "我的笔记",
    "the author's own draft did not come back on the next launch"
  );
});
