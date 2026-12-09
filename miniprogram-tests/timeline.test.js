const test = require("node:test");
const assert = require("node:assert");

const { createWx, loadPage } = require("./harness");

/**
 * A local-time ISO stamp for a day offset from today, so the "今天/昨天" grouping
 * a test asserts stays true whenever the suite runs. Hardcoding a date turns
 * the test into a time bomb: the day rolls over and "今天" silently becomes
 * "昨天". Offsets are counted in whole local days, mirroring groupByDay().
 */
function daysAgoIso(days, hh, mm) {
  const now = new Date();
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - days);
  const pad = (n) => (n < 10 ? "0" + n : String(n));
  return (
    day.getFullYear() +
    "-" +
    pad(day.getMonth() + 1) +
    "-" +
    pad(day.getDate()) +
    "T" +
    pad(hh) +
    ":" +
    pad(mm) +
    ":00"
  );
}

/**
 * A fake /api/memos that pages the way the real one does: newest row first, and
 * `cursor` meaning "the id of the oldest row already seen, give me what is
 * below it". The tests used to slice an oldest-first array by offset, which
 * quietly disagreed with the server about the order of the rows.
 */
function fakePagedServer(total) {
  const all = [];
  for (let i = 0; i < total; i += 1) {
    all.push({
      id: total - i,
      content: "备忘 " + (total - i),
      tags: [],
      created_at: "2026-12-08T0" + (i % 10) + ":00:00",
      updated_at: "",
    });
  }
  return async (url) => {
    if (url.includes("/api/memos")) {
      const params = new URL(url, "http://x").searchParams;
      const limit = Number(params.get("limit") || 20);
      const cursor = Number(params.get("cursor") || 0);
      const offset = Number(params.get("offset") || 0);
      let rows = all;
      if (cursor > 0) rows = all.filter((row) => row.id < cursor);
      else if (offset > 0) rows = all.slice(offset);
      return { statusCode: 200, data: rows.slice(0, limit) };
    }
    if (url.includes("/api/tags")) {
      return { statusCode: 200, data: [] };
    }
    return { statusCode: 404, data: { detail: "not found" } };
  };
}

const MEMOS = [
  { id: 1, content: "第一条 #工作", tags: ["工作"], created_at: daysAgoIso(0, 9, 0), updated_at: "" },
  { id: 2, content: "第二条 #生活", tags: ["生活"], created_at: daysAgoIso(1, 20, 30), updated_at: "" },
];

function fakeServer(options = {}) {
  return async (url, opts) => {
    if (url.includes("/api/memos")) {
      if (opts.method === "DELETE") {
        return { statusCode: 200, data: null };
      }
      if (opts.method === "POST") {
        return { statusCode: 201, data: { id: 99, ...opts.data, created_at: "2026-12-08T10:00:00" } };
      }
      const list = options.memos || MEMOS;
      let filtered = list;
      if (url.includes("q=")) {
        const q = decodeURIComponent(url.split("q=")[1].split("&")[0]);
        filtered = filtered.filter((m) => m.content.includes(q));
      }
      if (url.includes("tag=")) {
        const tag = decodeURIComponent(url.split("tag=")[1].split("&")[0]);
        filtered = filtered.filter((m) => m.tags.includes(tag));
      }
      return { statusCode: 200, data: filtered };
    }
    if (url.includes("/api/tags")) {
      return { statusCode: 200, data: [{ name: "工作", count: 1 }, { name: "生活", count: 1 }] };
    }
    return { statusCode: 404, data: { detail: "not found" } };
  };
}


async function flush() {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 20));
}

test("timeline loads memos and groups them by day", async () => {
  const { wx, calls } = createWx({ handler: fakeServer() });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv:8100");

  page.onShow();
  await flush();

  assert.strictEqual(page.data.loading, false);
  assert.strictEqual(page.data.error, "");
  assert.strictEqual(page.data.groups.length, 2);
  assert.strictEqual(page.data.groups[0].label, "今天");
  assert.strictEqual(page.data.groups[1].label, "昨天");
  assert.strictEqual(page.data.groups[0].memos[0].clock, "09:00");
  assert.ok(calls.request.some((r) => r.url.includes("/api/memos")));
});

test("timeline redirects to login when no token", async () => {
  const { wx, calls } = createWx({ handler: fakeServer() });
  const { page } = loadPage("pages/timeline/index.js", { wx });
  page.onShow();
  await flush();
  assert.deepStrictEqual(calls.navigate, [{ type: "reLaunch", url: "/pages/login/index" }]);
});

test("timeline surfaces server errors instead of an empty list", async () => {
  const { wx } = createWx({
    handler: async () => ({ statusCode: 500, data: { detail: "服务器炸了" } }),
  });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv:8100");
  page.onShow();
  await flush();
  assert.strictEqual(page.data.loading, false);
  assert.match(page.data.error, /服务器炸了/);
});

test("timeline marks the list empty when the server returns none", async () => {
  const { wx } = createWx({ handler: fakeServer({ memos: [] }) });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv:8100");
  page.onShow();
  await flush();
  assert.strictEqual(page.data.empty, true);
  assert.strictEqual(page.data.groups.length, 0);
});

test("tap on a tag toggles the filter and reloads", async () => {
  const { wx, calls } = createWx({ handler: fakeServer() });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv:8100");
  page.onShow();
  await flush();

  page.onTapTag({ currentTarget: { dataset: { tag: "生活" } } });
  await flush();
  assert.strictEqual(page.data.activeTag, "生活");
  assert.ok(calls.request.some((r) => r.url.includes("tag=")));

  page.onTapTag({ currentTarget: { dataset: { tag: "生活" } } });
  await flush();
  assert.strictEqual(page.data.activeTag, "");
});

test("search input is debounced into a single request", async () => {
  const { wx, calls } = createWx({ handler: fakeServer() });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv:8100");
  page.onShow();
  await flush();
  const before = calls.request.filter((r) => r.url.includes("/api/memos")).length;

  page.onSearchInput({ detail: { value: "第" } });
  page.onSearchInput({ detail: { value: "第一" } });
  page.onSearchInput({ detail: { value: "第一条" } });
  await flush();
  await new Promise((r) => setTimeout(r, 400));
  await flush();

  const after = calls.request.filter((r) => r.url.includes("/api/memos")).length;
  assert.strictEqual(after - before, 1, "three keystrokes should collapse to one request");
  assert.ok(calls.request.some((r) => r.url.includes("q=")));
});

test("delete asks for confirmation before calling the API", async () => {
  const { wx, calls } = createWx({ handler: fakeServer() });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv:8100");
  page.onShow();
  await flush();

  await page.onDeleteMemo({ currentTarget: { dataset: { id: 1 } } });
  await flush();

  assert.strictEqual(calls.modal.length, 1);
  assert.ok(calls.request.some((r) => r.method === "DELETE" && r.url.endsWith("/api/memos/1")));
});

test("delete is skipped when the user cancels", async () => {
  const { wx, calls } = createWx({ handler: fakeServer() });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv:8100");
  page.onShow();
  await flush();

  const originalShowModal = wx.showModal;
  wx.showModal = (o) => {
    calls.modal.push(o);
    o.success && o.success({ confirm: false });
  };
  await page.onDeleteMemo({ currentTarget: { dataset: { id: 1 } } });
  await flush();

  assert.strictEqual(calls.request.filter((r) => r.method === "DELETE").length, 0);
  wx.showModal = originalShowModal;
});

test("first page requests a bounded window and stops when the page is short", async () => {
  const { wx, calls } = createWx({ handler: fakePagedServer(5) });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv:8100");
  page.onShow();
  await flush();

  const first = calls.request.find((r) => r.url.includes("/api/memos"));
  assert.match(first.url, /limit=20/);
  assert.ok(!first.url.includes("cursor="), "first page should not send a cursor");
  assert.strictEqual(page.data.loadingMore, false);
  assert.strictEqual(page.data.hasMore, false, "a short page means there is nothing more");
  assert.strictEqual(page.data.groups.flatMap((g) => g.memos).length, 5);
});

test("reaching the bottom appends the next page instead of replacing it", async () => {
  const { wx, calls } = createWx({ handler: fakePagedServer(50) });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv:8100");
  page.onShow();
  await flush();

  assert.strictEqual(page.data.hasMore, true, "a full page implies more to fetch");
  page.onReachBottom();
  await flush();

  const pages = calls.request.filter((r) => r.url.includes("/api/memos"));
  // The oldest row on page one has id 31, so page two asks for what is below it.
  assert.ok(
    pages.some((r) => r.url.includes("cursor=31")),
    "second page should ask for the rows below the oldest one seen"
  );
  assert.strictEqual(page.data.groups.flatMap((g) => g.memos).length, 40);
  assert.strictEqual(page.data.loadingMore, false);
});

test("exhausting the feed stops further bottom loads", async () => {
  const { wx, calls } = createWx({ handler: fakePagedServer(25) });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv:8100");
  page.onShow();
  await flush();
  page.onReachBottom();
  await flush();
  assert.strictEqual(page.data.hasMore, false);

  const before = calls.request.filter((r) => r.url.includes("/api/memos")).length;
  page.onReachBottom();
  await flush();
  assert.strictEqual(
    calls.request.filter((r) => r.url.includes("/api/memos")).length,
    before,
    "no request once hasMore is false"
  );
  assert.strictEqual(page.data.groups.flatMap((g) => g.memos).length, 25);
});

test("changing the filter rewinds to the first page", async () => {
  const { wx, calls } = createWx({ handler: fakePagedServer(50) });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv:8100");
  page.onShow();
  await flush();
  page.onReachBottom();
  await flush();

  page.onSearchInput({ detail: { value: "备忘 3" } });
  await new Promise((r) => setTimeout(r, 400));
  await flush();

  const pages = calls.request.filter((r) => r.url.includes("/api/memos"));
  const afterReset = pages.slice(-1)[0];
  assert.ok(!afterReset.url.includes("cursor="), "a new filter must restart from the top");
});

test("a memo edited after writing is flagged, a fresh one is not", async () => {
  const memos = [
    { id: 1, content: "改过的", tags: [], created_at: "2026-12-08T09:00:00", updated_at: "2026-12-08T10:00:00" },
    { id: 2, content: "没改过", tags: [], created_at: "2026-12-08T08:00:00", updated_at: "2026-12-08T08:00:00" },
  ];
  const server = async (url) => {
    if (url.includes("/api/memos")) return { statusCode: 200, data: memos };
    if (url.includes("/api/tags")) return { statusCode: 200, data: [] };
    return { statusCode: 404, data: { detail: "not found" } };
  };
  const { wx } = createWx({ handler: server });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv:8100");
  page.onShow();
  await flush();

  const byId = (id) => page.data.groups.flatMap((g) => g.memos).find((m) => m.id === id);
  assert.strictEqual(byId(1).edited, true, "an edited memo is flagged");
  assert.strictEqual(byId(2).edited, false, "a memo never edited is not");
});

test("timeline collapses a long memo and expands it on tap", async () => {
  const long = "很长的备忘".repeat(80);
  const short = "短备忘";
  const memos = [
    { id: 1, content: long, tags: [], created_at: "2026-12-08T09:00:00", updated_at: "" },
    { id: 2, content: short, tags: [], created_at: "2026-12-08T08:00:00", updated_at: "" },
  ];
  const server = async (url) => {
    if (url.includes("/api/memos")) return { statusCode: 200, data: memos };
    if (url.includes("/api/tags")) return { statusCode: 200, data: [] };
    return { statusCode: 404, data: { detail: "not found" } };
  };
  const { wx } = createWx({ handler: server });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv:8100");
  page.onShow();
  await flush();

  const byId = (id) => page.data.groups.flatMap((g) => g.memos).find((m) => m.id === id);
  // The long memo is collapsible and shows a preview; the short one is whole.
  assert.strictEqual(byId(1).collapsible, true);
  assert.ok(byId(1).display.text.length < long.length);
  assert.ok(byId(1).display.text.endsWith("…"));
  assert.strictEqual(byId(2).collapsible, false);
  assert.strictEqual(byId(2).display.text, short);

  // Tapping 展开 shows the whole memo; tapping again collapses it.
  page.onToggleExpand({ currentTarget: { dataset: { id: 1 } } });
  assert.strictEqual(byId(1).expanded, true);
  assert.strictEqual(byId(1).display.text, long);
  page.onToggleExpand({ currentTarget: { dataset: { id: 1 } } });
  assert.strictEqual(byId(1).expanded, false);
  assert.ok(byId(1).display.text.endsWith("…"));
});

test("a long-pressed tag opens the rename sheet with its name", async () => {
  const { wx, calls } = createWx({
    handler: async (url) => {
      if (url.includes("/api/memos")) return { statusCode: 200, data: [] };
      if (url.includes("/api/tags")) {
        return { statusCode: 200, data: [{ name: "work", count: 2 }] };
      }
      return { statusCode: 200, data: {} };
    },
  });
  const { page, app } = loadPage("pages/timeline/index.js", { wx, onShow: false });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  page.setData({ tags: [{ name: "work", count: 2 }] });

  page.onTagLongPress({ currentTarget: { dataset: { tag: "work" } } });
  await flush();
  const sheet = calls.modal[calls.modal.length - 1];
  assert.ok(sheet, "the long press opens a dialog");
  assert.match(sheet.title, /work/, "the sheet names the tag being renamed");
});

test("a confirmed rename is sent and the rail re-read", async () => {
  const asked = [];
  const { wx, calls } = createWx({
    __content: "career",
    handler: async (url, options) => {
      asked.push({ url, method: (options && options.method) || "GET" });
      if (url.includes("/api/tags/rename")) {
        return {
          statusCode: 200,
          data: { renamed: "work", to: "career", tags: [{ name: "career", count: 2 }] },
        };
      }
      if (url.includes("/api/memos")) return { statusCode: 200, data: [] };
      if (url.includes("/api/tags")) {
        return { statusCode: 200, data: [{ name: "career", count: 2 }] };
      }
      return { statusCode: 200, data: {} };
    },
  });
  const { page, app } = loadPage("pages/timeline/index.js", { wx, onShow: false });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  page.setData({ tags: [{ name: "work", count: 2 }] });

  await page.openTagSheet("work");
  await flush();

  const post = asked.find((r) => r.url.includes("/api/tags/rename"));
  assert.ok(post, "the rename is posted");
  const posted = calls.request.find((r) => r.url.includes("/api/tags/rename"));
  assert.deepStrictEqual(posted.data, { from: "work", to: "career" });
  // The rail re-read so the new name and count show up.
  assert.ok(asked.some((r) => r.url.includes("/api/tags") && !r.url.includes("rename")));
});

test("an empty rename answer cancels without a request", async () => {
  const asked = [];
  const { wx } = createWx({
    __content: "   ",
    handler: async (url) => {
      asked.push(url);
      if (url.includes("/api/memos")) return { statusCode: 200, data: [] };
      if (url.includes("/api/tags")) return { statusCode: 200, data: [] };
      return { statusCode: 200, data: {} };
    },
  });
  const { page, app } = loadPage("pages/timeline/index.js", { wx, onShow: false });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  page.setData({ tags: [{ name: "work", count: 2 }] });

  await page.openTagSheet("work");
  await flush();
  assert.ok(!asked.some((u) => u.includes("/api/tags/rename")), "a blank answer sends nothing");
});

test("a refused rename is reported and the rail is left alone", async () => {
  const { wx, calls } = createWx({
    __content: "career",
    handler: async (url) => {
      if (url.includes("/api/tags/rename")) {
        return { statusCode: 404, data: { detail: "tag not found" } };
      }
      if (url.includes("/api/memos")) return { statusCode: 200, data: [] };
      if (url.includes("/api/tags")) return { statusCode: 200, data: [{ name: "work", count: 2 }] };
      return { statusCode: 200, data: {} };
    },
  });
  const { page, app } = loadPage("pages/timeline/index.js", { wx, onShow: false });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  page.setData({ tags: [{ name: "work", count: 2 }] });

  await page.openTagSheet("work");
  await flush();
  const toast = calls.toast[calls.toast.length - 1];
  assert.strictEqual(toast.title, "没有找到这个标签");
  // The rail still shows the original tag.
  assert.deepStrictEqual(page.data.tags, [{ name: "work", count: 2 }]);
});

// --- Long-press quick actions -------------------------------------------------

function longPressEvent(id, content, pinned) {
  return { currentTarget: { dataset: { id, content, pinned } } };
}

test("long-pressing a memo opens a quick-action sheet", async () => {
  const { wx, calls } = createWx({ handler: fakeServer() });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv:8100");
  page.onShow();
  await flush();

  page.onLongPressMemo(longPressEvent("1", "第一条 #工作", "0"));
  await flush();
  assert.strictEqual(calls.actionSheet.length, 1);
  assert.deepStrictEqual(calls.actionSheet[0].itemList, ["复制", "置顶", "编辑", "删除"]);
});

test("an already-pinned memo offers 取消置顶 in the sheet", async () => {
  const pinnedMemo = { ...MEMOS[0], pinned: true };
  const { wx, calls } = createWx({ handler: fakeServer({ memos: [pinnedMemo] }) });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv:8100");
  page.onShow();
  await flush();

  page.onLongPressMemo(longPressEvent("1", pinnedMemo.content, "1"));
  await flush();
  assert.deepStrictEqual(calls.actionSheet[0].itemList, ["复制", "取消置顶", "编辑", "删除"]);
});

test("choosing 复制 in the sheet copies the memo", async () => {
  const { wx, calls } = createWx({ handler: fakeServer(), __actionIndex: 0 });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv:8100");
  page.onShow();
  await flush();

  page.onLongPressMemo(longPressEvent("1", "第一条 #工作", "0"));
  await flush();
  assert.strictEqual(calls.clipboard[calls.clipboard.length - 1], "第一条 #工作");
});

test("choosing 置顶 in the sheet pins the memo optimistically", async () => {
  const { wx, calls } = createWx({ handler: fakeServer(), __actionIndex: 1 });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv:8100");
  page.onShow();
  await flush();

  page.onLongPressMemo(longPressEvent("1", "第一条 #工作", "0"));
  await flush();

  const pinnedGroup = page.data.groups.find((g) => g.key === "__pinned");
  assert.ok(pinnedGroup, "the memo moved into the pinned section");
  assert.ok(calls.request.some((r) => r.method === "PUT" && r.url.includes("/api/memos/1")));
});

test("choosing 编辑 in the sheet opens the editor", async () => {
  const { wx, calls } = createWx({ handler: fakeServer(), __actionIndex: 2 });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv:8100");
  page.onShow();
  await flush();

  page.onLongPressMemo(longPressEvent("1", "第一条 #工作", "0"));
  await flush();
  const nav = calls.navigate[calls.navigate.length - 1];
  assert.strictEqual(nav.type, "navigateTo");
  assert.strictEqual(nav.url, "/pages/editor/index?id=1");
});

test("choosing 删除 in the sheet confirms then deletes", async () => {
  const { wx, calls } = createWx({ handler: fakeServer(), __actionIndex: 3 });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv:8100");
  page.onShow();
  await flush();

  page.onLongPressMemo(longPressEvent("1", "第一条 #工作", "0"));
  await flush();
  assert.ok(calls.modal.some((m) => /删除/.test(m.title || "")));
  assert.ok(calls.request.some((r) => r.method === "DELETE" && r.url.includes("/api/memos/1")));
});

test("the tap after a long press does not open the detail page", async () => {
  const { wx, calls } = createWx({ handler: fakeServer() });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv:8100");
  page.onShow();
  await flush();

  const event = longPressEvent("1", "第一条 #工作", "0");
  page.onLongPressMemo(event);
  page.onOpenDetail(event);
  await flush();
  assert.ok(
    !calls.navigate.some((n) => n.url && n.url.includes("/pages/detail/index")),
    "the long press must not also navigate"
  );
});

test("the top bar opens the tag management page", async () => {
  const { wx, calls } = createWx({ handler: fakeServer() });
  const { page, app } = loadPage("pages/timeline/index.js", { wx, onShow: false });
  app.setToken("tok");
  app.setBaseUrl("http://srv:8100");
  page.onOpenTagManager();
  const nav = calls.navigate[calls.navigate.length - 1];
  assert.deepStrictEqual(nav, { type: "navigateTo", url: "/pages/tags/index" });
});
