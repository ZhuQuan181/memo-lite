/**
 * The detail page is the read-only view of one memo: it fetches, renders the
 * body/tags/timestamps, and offers copy / edit / pin / delete. These tests
 * drive the page logic through the harness the same way the real runtime does.
 */

const test = require("node:test");
const assert = require("node:assert");

const { createWx, loadPage } = require("./harness");

async function flush() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 30));
}

const MEMO = {
  id: 7,
  content: "第一条备忘\n第二条",
  tags: ["work"],
  pinned: false,
  created_at: "2026-12-01T09:00:00",
  updated_at: "2026-12-01T09:00:00",
};

function handlerFor(memo, opts = {}) {
  return async (url, options) => {
    const path = url.replace(/^https?:\/\/[^/]+/, "");
    const method = (options && options.method) || "GET";
    if (path === "/api/memos/7" && method === "GET") {
      if (opts.missing) return { statusCode: 404, data: { detail: "memo not found" } };
      return { statusCode: 200, data: memo };
    }
    if (path === "/api/memos/7" && method === "PUT") {
      if (opts.pinFails) return { statusCode: 500, data: { detail: "boom" } };
      return { statusCode: 200, data: { ...memo, pinned: !(options.data && options.data.pinned) } };
    }
    if (path === "/api/memos/7" && method === "DELETE") {
      if (opts.delFails) return { statusCode: 500, data: { detail: "boom" } };
      return { statusCode: 200, data: {} };
    }
    return { statusCode: 404, data: { detail: "not found" } };
  };
}

function loadDetail(wx, query) {
  return loadPage("pages/detail/index.js", { wx, onLoad: false }).page;
}

test("the detail page loads and renders a memo", async () => {
  const { wx, calls } = createWx({ handler: handlerFor(MEMO) });
  const { app } = loadPage("pages/timeline/index.js", { wx, onShow: false });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  const page = loadPage("pages/detail/index.js", { wx, app, onLoad: false }).page;
  page.onLoad({ id: "7" });
  await flush();

  assert.strictEqual(page.data.loading, false);
  assert.strictEqual(page.data.error, "");
  assert.strictEqual(page.data.content, MEMO.content);
  assert.deepStrictEqual(page.data.tags, ["work"]);
  assert.strictEqual(page.data.pinned, false);
  assert.strictEqual(page.data.edited, false, "equal timestamps are not an edit");
  assert.ok(page.data.createdText, "a creation time is shown");
});

test("a missing memo shows the not-found message, not a crash", async () => {
  const { wx } = createWx({ handler: handlerFor(MEMO, { missing: true }) });
  const { app } = loadPage("pages/timeline/index.js", { wx, onShow: false });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  const page = loadPage("pages/detail/index.js", { wx, app, onLoad: false }).page;
  page.onLoad({ id: "7" });
  await flush();

  assert.strictEqual(page.data.loading, false);
  assert.strictEqual(page.data.error, "这条备忘已不存在");
});

test("an edited memo flags itself with both times", async () => {
  const edited = { ...MEMO, updated_at: "2026-12-02T10:00:00" };
  const { wx } = createWx({ handler: handlerFor(edited) });
  const { app } = loadPage("pages/timeline/index.js", { wx, onShow: false });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  const page = loadPage("pages/detail/index.js", { wx, app, onLoad: false }).page;
  page.onLoad({ id: "7" });
  await flush();

  assert.strictEqual(page.data.edited, true);
  assert.ok(page.data.updatedText, "the edit time is shown when edited");
});

const WITH_ATTACHMENTS = {
  ...MEMO,
  content:
    "附件备忘\n[📎 报告.pdf](/api/media/a.pdf?sig=x)\n[🎵 语音.m4a](/api/media/b.m4a?sig=y)",
};

async function loadWithAttachments(createOpts = {}) {
  const { wx, calls } = createWx({
    handler: handlerFor(WITH_ATTACHMENTS),
    ...createOpts,
  });
  const { app } = loadPage("pages/timeline/index.js", { wx, onShow: false });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  const page = loadPage("pages/detail/index.js", { wx, app, onLoad: false }).page;
  page.onLoad({ id: "7" });
  await flush();
  return { page, calls, wx };
}

test("file and audio links become tappable attachments", async () => {
  const { page } = await loadWithAttachments();
  assert.deepStrictEqual(page.data.attachments, [
    { name: "报告.pdf", url: "/api/media/a.pdf?sig=x", kind: "file" },
    { name: "语音.m4a", url: "/api/media/b.m4a?sig=y", kind: "audio" },
  ]);
});

test("tapping a file downloads it and hands it to the system viewer", async () => {
  const { page, calls } = await loadWithAttachments();
  page.onTapAttachment({
    currentTarget: {
      dataset: { url: "/api/media/a.pdf?sig=x", kind: "file", name: "报告.pdf" },
    },
  });
  assert.strictEqual(calls.downloadFile.length, 1);
  assert.strictEqual(calls.downloadFile[0].url, "http://srv/api/media/a.pdf?sig=x");
  assert.strictEqual(calls.openDocument.length, 1);
  assert.strictEqual(calls.openDocument[0].filePath, "/tmp/downloaded.bin");
  assert.deepStrictEqual(calls.loading.map((l) => l.type), ["show", "hide"]);
});

test("a download failure is reported and the viewer is not opened", async () => {
  const { page, calls } = await loadWithAttachments({
    __download: { fail: true },
  });
  page.onTapAttachment({
    currentTarget: { dataset: { url: "/api/media/a.pdf?sig=x", kind: "file" } },
  });
  assert.strictEqual(calls.openDocument.length, 0);
  assert.ok(calls.toast.some((t) => t.title === "下载失败"));
});

test("tapping audio plays it through an inner audio context", async () => {
  const { page, calls } = await loadWithAttachments();
  page.onTapAttachment({
    currentTarget: {
      dataset: { url: "/api/media/b.m4a?sig=y", kind: "audio", name: "语音.m4a" },
    },
  });
  const played = calls.audio.find((a) => a.action === "play");
  assert.ok(played, "audio.play was called");
  assert.strictEqual(played.src, "http://srv/api/media/b.m4a?sig=y");
  assert.ok(calls.toast.some((t) => /正在播放/.test(t.title)));
});

test("a second audio tap pauses and a third resumes the same clip", async () => {
  const { page, calls } = await loadWithAttachments();
  const event = {
    currentTarget: {
      dataset: { url: "/api/media/b.m4a?sig=y", kind: "audio", name: "语音.m4a" },
    },
  };
  page.onTapAttachment(event);
  page.onTapAttachment(event);
  assert.strictEqual(page.data.audioPlaying, false);
  assert.ok(calls.audio.some((a) => a.action === "pause"), "the clip pauses in place");
  page.onTapAttachment(event);
  assert.strictEqual(page.data.audioPlaying, true);
  assert.strictEqual(calls.audio.filter((a) => a.action === "play").length, 2);
  assert.strictEqual(calls.audio.filter((a) => a.action === "destroy").length, 0);
});

test("time updates drive the progress bar and the mm:ss labels", async () => {
  const { page, calls } = await loadWithAttachments({ __audioDuration: 120 });
  page.onTapAttachment({
    currentTarget: {
      dataset: { url: "/api/media/b.m4a?sig=y", kind: "audio", name: "语音.m4a" },
    },
  });
  const audio = calls.audioContexts[0];
  audio._emit("canplay");
  assert.strictEqual(page.data.audioDurationText, "2:00");
  audio.currentTime = 30;
  audio._emit("timeUpdate");
  assert.strictEqual(page.data.audioPercent, 25);
  assert.strictEqual(page.data.audioCurrentText, "0:30");
  assert.strictEqual(page.data.audioDurationText, "2:00");
});

test("seeking moves the clip to the slider's percentage", async () => {
  const { page, calls } = await loadWithAttachments({ __audioDuration: 120 });
  page.onTapAttachment({
    currentTarget: {
      dataset: { url: "/api/media/b.m4a?sig=y", kind: "audio", name: "语音.m4a" },
    },
  });
  calls.audioContexts[0]._emit("canplay");
  page.onSeekAudio({ detail: { value: 50 } });
  const seek = calls.audio.find((a) => a.action === "seek");
  assert.ok(seek);
  assert.strictEqual(seek.seconds, 60);
  assert.strictEqual(page.data.audioPercent, 50);
  assert.strictEqual(page.data.audioCurrentText, "1:00");
});

test("the end of a clip leaves the player stopped at 100%", async () => {
  const { page, calls } = await loadWithAttachments({ __audioDuration: 90 });
  page.onTapAttachment({
    currentTarget: {
      dataset: { url: "/api/media/b.m4a?sig=y", kind: "audio", name: "语音.m4a" },
    },
  });
  const audio = calls.audioContexts[0];
  audio._emit("canplay");
  audio._emit("ended");
  assert.strictEqual(page.data.audioPlaying, false);
  assert.strictEqual(page.data.audioPercent, 100);
  assert.strictEqual(page.data.audioCurrentText, "1:30");
});

test("switching to another clip tears down the first context", async () => {
  const { page, calls } = await loadWithAttachments();
  page.onTapAttachment({
    currentTarget: {
      dataset: { url: "/api/media/b.m4a?sig=y", kind: "audio", name: "语音.m4a" },
    },
  });
  page.onTapAttachment({
    currentTarget: {
      dataset: { url: "/api/media/c.mp3?sig=z", kind: "audio", name: "第二条.mp3" },
    },
  });
  assert.strictEqual(calls.audioContexts.length, 2);
  assert.ok(calls.audio.some((a) => a.action === "destroy"));
  assert.strictEqual(page.data.audioUrl, "/api/media/c.mp3?sig=z");
});

test("leaving the page destroys the audio context", async () => {
  const { page, calls } = await loadWithAttachments();
  page.onTapAttachment({
    currentTarget: {
      dataset: { url: "/api/media/b.m4a?sig=y", kind: "audio", name: "语音.m4a" },
    },
  });
  page.onUnload();
  assert.ok(calls.audio.some((a) => a.action === "destroy"));
  assert.strictEqual(page.audio, null);
});

test("copy puts the full memo on the clipboard", async () => {
  const { wx, calls } = createWx({ handler: handlerFor(MEMO) });
  const { app } = loadPage("pages/timeline/index.js", { wx, onShow: false });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  const page = loadPage("pages/detail/index.js", { wx, app, onLoad: false }).page;
  page.onLoad({ id: "7" });
  await flush();

  page.onCopy();
  // The harness records clipboard writes; the detail page copies data.content.
  assert.strictEqual(calls.clipboard[calls.clipboard.length - 1], MEMO.content);
});

test("edit navigates to the editor with the memo id", async () => {
  const { wx, calls } = createWx({ handler: handlerFor(MEMO) });
  const { app } = loadPage("pages/timeline/index.js", { wx, onShow: false });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  const page = loadPage("pages/detail/index.js", { wx, app, onLoad: false }).page;
  page.onLoad({ id: "7" });
  await flush();

  page.onEdit();
  const nav = calls.navigate[calls.navigate.length - 1];
  assert.strictEqual(nav.type, "navigateTo");
  assert.strictEqual(nav.url, "/pages/editor/index?id=7");
});

test("pin flips in place and persists", async () => {
  const { wx, calls } = createWx({ handler: handlerFor(MEMO) });
  const { app } = loadPage("pages/timeline/index.js", { wx, onShow: false });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  const page = loadPage("pages/detail/index.js", { wx, app, onLoad: false }).page;
  page.onLoad({ id: "7" });
  await flush();

  await page.onTogglePin();
  await flush();
  assert.strictEqual(page.data.pinned, true);
});

test("a refused pin rolls the flag back", async () => {
  const { wx } = createWx({ handler: handlerFor(MEMO, { pinFails: true }) });
  const { app } = loadPage("pages/timeline/index.js", { wx, onShow: false });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  const page = loadPage("pages/detail/index.js", { wx, app, onLoad: false }).page;
  page.onLoad({ id: "7" });
  await flush();

  await page.onTogglePin();
  await flush();
  assert.strictEqual(page.data.pinned, false, "a failed pin must not lie");
});

test("delete removes the memo and leaves the page", async () => {
  const { wx, calls } = createWx({ handler: handlerFor(MEMO) });
  const { app } = loadPage("pages/timeline/index.js", { wx, onShow: false });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  const page = loadPage("pages/detail/index.js", { wx, app, onLoad: false }).page;
  page.onLoad({ id: "7" });
  await flush();

  await page.onDelete();
  await flush();
  // A successful delete navigates back to the timeline.
  const nav = calls.navigate[calls.navigate.length - 1];
  assert.strictEqual(nav.type, "back");
});

test("a refused delete keeps the memo on screen", async () => {
  const { wx, calls } = createWx({ handler: handlerFor(MEMO, { delFails: true }) });
  const { app } = loadPage("pages/timeline/index.js", { wx, onShow: false });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  const page = loadPage("pages/detail/index.js", { wx, app, onLoad: false }).page;
  page.onLoad({ id: "7" });
  await flush();

  await page.onDelete();
  await flush();
  assert.strictEqual(page.data.content, MEMO.content, "the memo stays put on failure");
  assert.strictEqual(page.data.busy, false);
});

test("a save announced by the editor repaints the page", async () => {
  const { wx } = createWx({ handler: handlerFor(MEMO) });
  const { app } = loadPage("pages/timeline/index.js", { wx, onShow: false });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  const { createChannel } = require("./harness");
  const channel = createChannel();
  const page = loadPage("pages/detail/index.js", { wx, app, onLoad: false, channel }).page;
  page.onLoad({ id: "7" });
  await flush();

  channel.emit("memo:saved", {
    id: 7,
    content: "改过的正文",
    tags: ["work", "todo"],
    updatedAt: "2026-12-09T10:00:00",
  });
  assert.strictEqual(page.data.content, "改过的正文");
  assert.deepStrictEqual(page.data.tags, ["work", "todo"]);
  assert.strictEqual(page.data.edited, true);
});

test("a save for another memo is ignored", async () => {
  const { wx } = createWx({ handler: handlerFor(MEMO) });
  const { app } = loadPage("pages/timeline/index.js", { wx, onShow: false });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  const { createChannel } = require("./harness");
  const channel = createChannel();
  const page = loadPage("pages/detail/index.js", { wx, app, onLoad: false, channel }).page;
  page.onLoad({ id: "7" });
  await flush();

  channel.emit("memo:saved", { id: 8, content: "别的备忘", tags: [] });
  assert.strictEqual(page.data.content, MEMO.content, "another memo must not repaint this one");
});

test("an id-less entry point reports the missing id instead of crashing", async () => {
  const { wx, calls } = createWx({ handler: handlerFor(MEMO) });
  const { app } = loadPage("pages/timeline/index.js", { wx, onShow: false });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  const page = loadPage("pages/detail/index.js", { wx, app, onLoad: false }).page;
  page.onLoad({});
  await flush();

  assert.strictEqual(page.data.loading, false);
  assert.strictEqual(page.data.error, "缺少备忘编号");
});

test("the rendered toggle switches between raw body and rich-text nodes", async () => {
  const { wx } = createWx({ handler: handlerFor(MEMO) });
  const { app } = loadPage("pages/timeline/index.js", { wx, onShow: false });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  const page = loadPage("pages/detail/index.js", { wx, app, onLoad: false }).page;
  page.onLoad({ id: "7" });
  await flush();

  assert.strictEqual(page.data.rendered, false, "notes start as raw text");
  page.onToggleRender();
  assert.strictEqual(page.data.rendered, true);
  assert.ok(Array.isArray(page.data.nodes) && page.data.nodes.length > 0,
    "the rendered view must carry rich-text nodes");
  page.onToggleRender();
  assert.strictEqual(page.data.rendered, false);
});

test("a save while rendered rebuilds the node array", async () => {
  const { wx } = createWx({ handler: handlerFor(MEMO) });
  const { app } = loadPage("pages/timeline/index.js", { wx, onShow: false });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  const { createChannel } = require("./harness");
  const channel = createChannel();
  const page = loadPage("pages/detail/index.js", { wx, app, onLoad: false, channel }).page;
  page.onLoad({ id: "7" });
  await flush();
  page.onToggleRender();

  channel.emit("memo:saved", { id: 7, content: "# 新标题\n正文", tags: [] });
  const flat = JSON.stringify(page.data.nodes);
  assert.match(flat, /新标题/, "the rendered view must reflect the saved body");
});
