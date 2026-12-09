/**
 * Signing out has to be the end of everything the session was still doing.
 * A search debounce armed by the last keystroke survives the modal being
 * answered, so without an explicit cancel it fires after the token is gone and
 * puts a request carrying the outgoing user's query on the wire.
 */

const test = require("node:test");
const assert = require("node:assert");

const { createWx, loadPage } = require("./harness");

async function flush() {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 30));
}

/** Records every request made after signing out. */
function signingOutServer(log) {
  return async (url) => {
    if (url.endsWith("/api/logout")) {
      log.push(url);
      return { statusCode: 200, data: { ok: true } };
    }
    if (url.includes("/api/memos")) {
      log.push(url);
      return { statusCode: 200, data: [] };
    }
    if (url.includes("/api/tags")) {
      log.push(url);
      return { statusCode: 200, data: [{ name: "work", count: 1 }] };
    }
    log.push(url);
    return { statusCode: 200, data: {} };
  };
}

/** Everything requested after the logout call itself. */
function afterLogout(log) {
  const index = log.findIndex((url) => url.endsWith("/api/logout"));
  assert.notStrictEqual(index, -1, "the sign-out never reached the server");
  return log.slice(index + 1);
}

async function signedInPage() {
  const log = [];
  const { wx } = createWx({ handler: signingOutServer(log) });
  const { page, app } = loadPage("pages/timeline/index.js", { wx });
  app.setToken("tok");
  app.setBaseUrl("http://srv");
  page.onShow();
  await flush();
  log.length = 0;
  return { page, app, log };
}

/** Every list request made from the moment `from` was recorded. */
function listRequests(log, from) {
  return log.slice(from).filter((url) => url.includes("/api/memos") || url.includes("/api/tags"));
}

test("signing out cancels the search debounce that was still armed", async () => {
  const { page, app, log } = await signedInPage();

  page.onSearchInput({ detail: { value: "private-note" } });
  await page.onLogout();
  await flush();
  // Outlive the debounce window: a timer left armed fires here.
  await new Promise((r) => setTimeout(r, 450));

  assert.strictEqual(app.globalData.token, "", "the session was not cleared");
  assert.deepStrictEqual(
    afterLogout(log),
    [],
    "the armed search debounce still ran after signing out"
  );
});

test("signing out with no search pending stays a clean sign-out", async () => {
  // The cancel must not swallow the sign-out itself or turn it into a second
  // request: with nothing armed, signing out is exactly one call.
  const { page, log } = await signedInPage();

  await page.onLogout();
  await flush();
  await new Promise((r) => setTimeout(r, 450));

  assert.deepStrictEqual(afterLogout(log), [], "signing out made requests it should not have");
});

test("returning to the timeline without a session clears a debounce left behind", async () => {
  // reLaunch does not guarantee the old page's onUnload ran first, so the page
  // that comes back up has to leave its own timers alone rather than trusting
  // the previous instance to have cleaned them.
  const { page, app, log } = await signedInPage();
  const mark = log.length;

  page.onSearchInput({ detail: { value: "still-typing" } });
  app.setToken("");
  page.onShow();
  await flush();
  await new Promise((r) => setTimeout(r, 450));

  assert.deepStrictEqual(
    listRequests(log, mark),
    [],
    "a session-less timeline still ran a request left armed by the last session"
  );
});
