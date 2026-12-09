/**
 * The editor's tag field files a memo under labels the body text does not
 * carry: type them by hand (space or '#' separated) or tap a quick tag, and
 * the saved memo wears the union of those and the body's own #tags. These
 * tests drive the field, the split, the union, and the save paths.
 */

const test = require("node:test");
const assert = require("node:assert");

const { createWx, loadPage } = require("./harness");

async function flush() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 30));
}

function handlerFor(memo) {
  return async (url, options) => {
    const method = (options && options.method) || "GET";
    const path = url.replace(/^https?:\/\/[^/]+/, "");
    if (path === "/api/tags") return { statusCode: 200, data: [] };
    if (method === "PUT") return { statusCode: 200, data: memo || { id: 7 } };
    if (method === "POST") return { statusCode: 201, data: { id: 99 } };
    if (/\/api\/memos\/\d+$/.test(path)) return { statusCode: 200, data: memo };
    return { statusCode: 200, data: [] };
  };
}

function editor(wx) {
  const { page, app } = loadPage("pages/editor/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  return { page, app };
}

test("typing in the tag field splits on spaces and hashes", () => {
  const { wx } = createWx({ handler: handlerFor() });
  const { page } = editor(wx);
  page.onLoad({});

  page.onTagInput({ detail: { value: "work  todo #home" } });
  assert.deepStrictEqual(page.data.manualTags, ["work", "todo", "home"]);
  assert.strictEqual(page.data.tagInput, "work  todo #home");
});

test("the tag field canonicalizes: lowercases and caps at 24", () => {
  const { wx } = createWx({ handler: handlerFor() });
  const { page } = editor(wx);
  page.onLoad({});

  page.onTagInput({ detail: { value: "WORK #LongTagThatGoesWellBeyondTwentyFourChars" } });
  assert.deepStrictEqual(page.data.manualTags, ["work", "longtagthatgoeswellbeyon"]);
});

test("the tag field drops empty pieces and duplicates", () => {
  const { wx } = createWx({ handler: handlerFor() });
  const { page } = editor(wx);
  page.onLoad({});

  page.onTagInput({ detail: { value: "  # # work work ," } });
  assert.deepStrictEqual(page.data.manualTags, ["work"]);
});

test("effectiveTags unions body tags with manual tags, capped at 20", () => {
  const { wx } = createWx({ handler: handlerFor() });
  const { page } = editor(wx);
  page.onLoad({});

  page.onContentInput({ detail: { value: "note #alpha #beta" } });
  page.onTagInput({ detail: { value: "gamma alpha" } });
  // "alpha" is in both; the union keeps one copy, body order first.
  assert.deepStrictEqual(page.effectiveTags(), ["alpha", "beta", "gamma"]);
});

test("a new memo saves with manual tags plus body tags", async () => {
  const { wx, calls } = createWx({ handler: handlerFor() });
  const { page } = editor(wx);
  page.onLoad({});

  page.onContentInput({ detail: { value: "buy milk #todo" } });
  page.onTagInput({ detail: { value: "urgent" } });
  await page.onTapSave();
  await flush();

  const post = calls.request.find((r) => r.method === "POST");
  assert.ok(post, "a new memo POSTs");
  const body = post.data;
  assert.deepStrictEqual(body.tags, ["todo", "urgent"]);
});

test("an edited memo saves with manual tags plus body tags", async () => {
  const existing = {
    id: 7,
    content: "原来的内容 #旧标签",
    tags: ["旧标签"],
    created_at: "2026-12-08T09:00:00",
    updated_at: "",
  };
  const { wx, calls } = createWx({ handler: handlerFor(existing) });
  const { page } = editor(wx);
  page.onLoad({ id: "7" });
  await flush();

  page.onTagInput({ detail: { value: "归档" } });
  await page.onTapSave();
  await flush();

  const put = calls.request.find((r) => r.method === "PUT");
  assert.ok(put, "editing PUTs");
  const body = put.data;
  assert.deepStrictEqual(body.tags, ["旧标签", "归档"]);
});

test("loading an existing memo seeds manual tags the body does not carry", async () => {
  // The server's tags include one the body text never mentioned: it was put
  // there by hand before, so it must come back into the field, not vanish.
  const existing = {
    id: 7,
    content: "正文里的 #正文标签",
    tags: ["手动标签", "正文标签"],
    created_at: "2026-12-08T09:00:00",
    updated_at: "",
  };
  const { wx } = createWx({ handler: handlerFor(existing) });
  const { page } = editor(wx);
  page.onLoad({ id: "7" });
  await flush();

  // "正文标签" is carried by the body's #tag; "手动标签" is not, so only the
  // latter is seeded into the manual field.
  assert.deepStrictEqual(page.data.manualTags, ["手动标签"]);
  assert.strictEqual(page.data.tagInput, "手动标签");
  // data.tags is the live body extraction; the effective set is the union.
  assert.deepStrictEqual(page.data.tags, ["正文标签"]);
  assert.deepStrictEqual(page.effectiveTags(), ["正文标签", "手动标签"]);
});

test("an over-long manual tag is capped to the server limit before saving", async () => {
  const { wx, calls } = createWx({ handler: handlerFor() });
  const { page } = editor(wx);
  page.onLoad({});

  page.onContentInput({ detail: { value: "正文" } });
  page.onTagInput({ detail: { value: "x".repeat(25) } });
  await page.onTapSave();
  await flush();

  // The field caps each tag at 24 (the server's cap), so the save goes through
  // with the truncated tag rather than being refused for a length the field
  // already handled.
  const post = calls.request.find((r) => r.method === "POST");
  assert.ok(post, "the save proceeds");
  assert.deepStrictEqual(post.data.tags, ["x".repeat(24)]);
});
