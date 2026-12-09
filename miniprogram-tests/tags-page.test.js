/**
 * The tag management page: the discoverable counterpart to the timeline's
 * long-press. It lists every tag, and one tap renames or merges it.
 */

const test = require("node:test");
const assert = require("node:assert");

const { createWx, loadPage } = require("./harness");

async function flush() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 30));
}

const TAGS = [
  { name: "work", count: 3 },
  { name: "life", count: 1 },
];

function server(tags, opts = {}) {
  return async (url) => {
    if (url.includes("/api/tags/rename")) {
      if (opts.renameFails) return { statusCode: 404, data: { detail: "tag not found" } };
      return { statusCode: 200, data: { renamed: "work", to: "career", tags: [] } };
    }
    if (url.includes("/api/tags")) {
      return { statusCode: 200, data: tags };
    }
    return { statusCode: 200, data: {} };
  };
}

function loadTagsPage(wx) {
  const { page, app } = loadPage("pages/tags/index.js", { wx, onLoad: false });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  page.onLoad();
  return page;
}

test("the page lists every tag with its count", async () => {
  const { wx } = createWx({ handler: server(TAGS) });
  const page = loadTagsPage(wx);
  await flush();

  assert.strictEqual(page.data.loading, false);
  assert.deepStrictEqual(page.data.tags, TAGS);
});

test("tapping a tag posts a rename and re-reads the list", async () => {
  const asked = [];
  const { wx, calls } = createWx({
    __content: "career",
    handler: async (url, options) => {
      asked.push({ url, method: options.method || "GET" });
      return server(TAGS)(url, options);
    },
  });
  const page = loadTagsPage(wx);
  await flush();
  const before = asked.filter((r) => r.url.includes("/api/tags") && !r.url.includes("rename")).length;

  page.onRename({ currentTarget: { dataset: { tag: "work" } } });
  await flush();

  const post = calls.request.find((r) => r.url.includes("/api/tags/rename"));
  assert.ok(post, "the rename is posted");
  assert.deepStrictEqual(post.data, { from: "work", to: "career" });
  const after = asked.filter((r) => r.url.includes("/api/tags") && !r.url.includes("rename")).length;
  assert.ok(after > before, "the list is re-read after a rename");
});

test("a blank answer cancels without a request", async () => {
  const { wx, calls } = createWx({ __content: "  ", handler: server(TAGS) });
  const page = loadTagsPage(wx);
  await flush();

  page.onRename({ currentTarget: { dataset: { tag: "work" } } });
  await flush();
  assert.ok(!calls.request.some((r) => r.url.includes("/api/tags/rename")));
});

test("a refused rename is reported in Chinese and the list still reloads", async () => {
  const { wx, calls } = createWx({
    __content: "career",
    handler: server(TAGS, { renameFails: true }),
  });
  const page = loadTagsPage(wx);
  await flush();

  page.onRename({ currentTarget: { dataset: { tag: "work" } } });
  await flush();
  const toast = calls.toast[calls.toast.length - 1];
  assert.strictEqual(toast.title, "没有找到这个标签");
  assert.deepStrictEqual(page.data.tags, TAGS);
});

test("a failed load offers a retry that actually re-reads", async () => {
  let fail = true;
  const { wx } = createWx({
    handler: async (url) => {
      if (url.includes("/api/tags")) {
        if (fail) {
          fail = false;
          return { statusCode: 500, data: { detail: "boom" } };
        }
        return { statusCode: 200, data: TAGS };
      }
      return { statusCode: 200, data: {} };
    },
  });
  const page = loadTagsPage(wx);
  await flush();
  assert.strictEqual(page.data.error, "boom");

  page.onRetryLoad();
  await flush();
  assert.strictEqual(page.data.error, "");
  assert.deepStrictEqual(page.data.tags, TAGS);
});

test("back leaves the page", async () => {
  const { wx, calls } = createWx({ handler: server(TAGS) });
  const page = loadTagsPage(wx);
  await flush();

  page.onBack();
  assert.deepStrictEqual(calls.navigate[calls.navigate.length - 1], { type: "back", url: "" });
});
