/**
 * The web front end and the mini program render the same API errors. If the
 * two wordings drift, one of them starts showing raw payloads again.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const api = require("../miniprogram/utils/api.js");

const WEB = path.join(
  __dirname,
  "..",
  "memo_lite",
  "static",
  "app.js"
);

/**
 * Pulls the web helper and its known-message table out of the bundle without
 * evaluating the whole file (the bundle touches `document` at load time).
 */
function webSource() {
  const source = fs.readFileSync(WEB, "utf8");
  const body = /function describeError[\s\S]*?\n}\n/.exec(source)[0];
  const table = /const KNOWN_MESSAGES = \{[\s\S]*?\n\};/.exec(source);
  if (!table) throw new Error("web bundle is missing KNOWN_MESSAGES");
  return { source, body, table: table[0] };
}

/** Pulls the Chinese literals out of the web helper without evaluating it. */
function webPhrases() {
  const { body } = webSource();
  return {
    source: body,
    phrases: [...body.matchAll(/"([^"]*[一-龥][^"]*)"/g)].map((m) => m[1]),
  };
}

const CASES = [
  [[{ loc: ["body", "content"], msg: "field required" }, 422], "请检查填写的内容"],
  [[undefined, 401], "登录状态已失效,请重新登录"],
  [[undefined, 404], "没有找到相关内容"],
  [[undefined, 409], "这个用户名已经有人用了"],
  [[undefined, 422], "请检查填写的内容"],
  [[undefined, 503], "服务器出错了,请稍后再试"],
];

test("both front ends describe a validation failure the same way", () => {
  const { phrases } = webPhrases();
  for (const [[detail, status], expected] of CASES) {
    assert.strictEqual(api.describeError(detail, status, {}), expected);
    assert.ok(
      phrases.includes(expected),
      `web front end is missing the phrase "${expected}"`
    );
  }
});

test("both front ends pass a server-authored detail through", () => {
  const { phrases } = webPhrases();
  for (const [[detail, status], expected] of CASES) {
    const pass = api.describeError(detail, status, {});
    if (pass === expected && typeof detail !== "string") continue;
    const web = describeWeb(detail, status);
    assert.strictEqual(pass, web, `mismatch for detail=${detail} status=${status}`);
  }
  // A plain string detail that is *not* in the table still passes through,
  // so a new server message is never silently swallowed.
  assert.strictEqual(describeWeb("some future detail", 400), "some future detail");
  assert.ok(phrases.length > 0);
});

/**
 * Evaluates just the web helper, with its real message table, so it can be
 * compared against the mini program. Passing an empty table here would hide
 * the one asymmetry that matters: the web end showing raw English details.
 */
function describeWeb(detail, status) {
  const { body, table } = webSource();
  // eslint-disable-next-line no-new-func
  const fn = new Function(
    "detail",
    "status",
    table + "\n" + body + "; return describeError(detail, status);"
  );
  return fn(detail, status);
}

/** Every detail string the server can actually return, with its status. */
const SERVER_DETAILS = [
  ["not authenticated", 401],
  ["invalid credentials", 401],
  ["username required", 400],
  ["username already taken", 409],
  ["memo not found", 404],
  ["revision not found", 404],
  ["tag not found", 404],
  ["tag unchanged", 400],
  ["tag required", 400],
  ["file too large", 413],
  ["empty file", 400],
  ["unsupported image type", 415],
  ["media not found", 404],
  ["too many login attempts", 429],
];

test("both front ends translate the same server details", () => {
  for (const [detail, status] of SERVER_DETAILS) {
    const mini = api.translate(detail, status);
    const web = describeWeb(detail, status);
    assert.strictEqual(
      web,
      mini,
      `detail "${detail}" is worded differently: web="${web}" mini="${mini}"`
    );
    // And neither may leak the raw English to the user.
    assert.notStrictEqual(web, detail, `web leaked "${detail}"`);
  }
});

test("both front ends fall back identically on an unknown status", () => {
  assert.strictEqual(describeWeb(undefined, 418), api.translate(undefined, 418));
  assert.strictEqual(describeWeb(undefined, 418), "请求失败");
});
