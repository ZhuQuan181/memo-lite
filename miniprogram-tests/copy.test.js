/**
 * Copying a memo is the one interaction that must not also trigger whatever
 * the surrounding row is bound to, hence catchtap in the markup.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const { createWx, loadPage, MP_ROOT } = require("./harness");

async function flush() {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 20));
}

test("copying puts the memo text on the clipboard and confirms", async () => {
  const { wx, calls } = createWx({ handler: async () => ({ statusCode: 200, data: [] }) });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");

  page.onCopyMemo({ currentTarget: { dataset: { content: "买牛奶和面包" } } });
  await flush();

  assert.deepStrictEqual(calls.clipboard, ["买牛奶和面包"]);
  assert.ok(
    calls.toast.some((t) => /已复制/.test(t.title)),
    "the user needs confirmation that the copy worked"
  );
});

test("copying without content is a no-op", async () => {
  const { wx, calls } = createWx({ handler: async () => ({ statusCode: 200, data: [] }) });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");

  page.onCopyMemo({ currentTarget: { dataset: {} } });
  page.onCopyMemo({ currentTarget: { dataset: { content: "" } } });
  await flush();

  assert.deepStrictEqual(calls.clipboard, []);
});

test("the copy control uses catchtap so taps do not bubble", () => {
  const wxml = fs.readFileSync(path.join(MP_ROOT, "pages/timeline/index.wxml"), "utf8");
  assert.match(wxml, /catchtap="onCopyMemo"/, "copy must use catchtap, not bindtap");
  assert.ok(
    !/bindtap="onCopyMemo"/.test(wxml),
    "bindtap would let the tap reach the row behind it"
  );
});
