/**
 * A successful save waits 600ms before leaving the editor, so the toast can be
 * seen. The user is free to tap 返回 during that wait, and the timer that is
 * still armed then pops the page stack a second time — past the timeline, onto
 * whatever was underneath it.
 */

const test = require("node:test");
const assert = require("node:assert");

const { createWx, loadPage } = require("./harness");

async function flush() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 40));
}

/** A saved memo, and a record of every navigation the editor caused. */
async function savedEditor() {
  const { wx, calls } = createWx({
    handler: async (url, options) => {
      const method = (options && options.method) || "GET";
      if (method === "POST") {
        return { statusCode: 200, data: { id: 1, content: "x", tags: [] } };
      }
      if (method === "PUT") {
        return { statusCode: 200, data: { id: 7, content: "x", tags: [] } };
      }
      return { statusCode: 200, data: [] };
    },
  });
  const { page, app } = loadPage("pages/editor/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  return { page, app, calls };
}

function backs(calls) {
  return calls.navigate.filter((nav) => nav.type === "back").length;
}

test("leaving the editor before the toast timer cancels the timer", async () => {
  const { page, app, calls } = await savedEditor();
  page.onLoad();
  await flush();

  page.onContentInput({ detail: { value: "新备忘" } });
  await page.onTapSave();
  await flush();
  assert.strictEqual(backs(calls), 0, "the save left the page on its own");

  // The user taps 返回 while the toast is still showing.
  page.onTapBack();
  await flush();
  assert.strictEqual(backs(calls), 1, "返回 did not leave the editor");

  // Outlive the 600ms window: a timer left armed leaves a second time.
  await new Promise((r) => setTimeout(r, 700));

  assert.strictEqual(
    backs(calls),
    1,
    "the armed toast timer popped the stack a second time"
  );
});

test("the toast timer still leaves the editor when nothing interrupts it", async () => {
  // Cancelling the pending back must not cancel leaving after all: an
  // uninterrupted save has to end on the timeline.
  const { page, app, calls } = await savedEditor();
  page.onLoad();
  await flush();

  page.onContentInput({ detail: { value: "新备忘" } });
  await page.onTapSave();
  await new Promise((r) => setTimeout(r, 700));

  assert.strictEqual(backs(calls), 1, "the editor never left after a successful save");
});

test("an edit left by the back button also cancels the timer", async () => {
  const { page, app, calls } = await savedEditor();
  page.onLoad({ id: "7" });
  await flush();

  page.onContentInput({ detail: { value: "改过的内容" } });
  await page.onTapSave();
  await flush();

  page.onTapBack();
  await flush();
  await new Promise((r) => setTimeout(r, 700));

  assert.strictEqual(backs(calls), 1, "the toast timer left twice after an edit");
});
