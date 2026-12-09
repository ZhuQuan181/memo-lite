/**
 * Both front ends extract #tags from the same text and send the result to the
 * same endpoint, so they must agree on the exact labels. A divergence here
 * silently splits one user's tags into two different names.
 *
 * This runs both real implementations rather than reading their source: the
 * web copy is lifted out of static/app.js and evaluated, the miniprogram copy
 * is required directly.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const miniFormat = require("../miniprogram/utils/format.js");

const WEB = path.join(__dirname, "..", "memo_lite", "static", "app.js");

/**
 * Pulls a top-level function out of the web bundle and runs it, together with
 * any top-level const the function closes over (extractTags needs TAG_MAX).
 */
function loadWebFunction(name) {
  const source = fs.readFileSync(WEB, "utf8");
  const declaration = new RegExp("^(?:const|function)\\s+" + name + "\\b[\\s\\S]*?\\n\\}", "m");
  const block = declaration.exec(source);
  assert.ok(block, name + " must exist in the web bundle");

  const parts = [block[0]];
  for (const constDecl of source.matchAll(/^const\s+([A-Z_]+)\s*=\s*[^;]+;/gm)) {
    if (block[0].includes(constDecl[0])) continue;
    if (block[0].includes(constDecl[1])) parts.unshift(constDecl[0]);
  }

  const context = { module: { exports: {} } };
  vm.createContext(context);
  vm.runInContext(
    parts.join("\n") + "\nmodule.exports." + name + " = " + name + ";",
    context
  );
  return context.module.exports[name];
}

const webExtractTags = loadWebFunction("extractTags");

/**
 * A vm context has its own Array.prototype, so deepStrictEqual would fail on
 * two identical lists. Comparing JSON text keeps the check about the values
 * and their order, which is exactly what the two front ends must agree on.
 */
function sameTags(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

const CASES = [
  "买牛奶",
  "#groceries 买牛奶",
  "C# 是门语言",
  "#F# 不是标签",
  "#work #work #home",
  "#Work #WORK",
  "看 https://example.com/#anchor 这个链接",
  "一个 # 后面什么都没有",
  "#标签很长的情况" + "很长的部分".repeat(30),
  "  #leading-space  ",
  "#tag,with,commas",
  "多个 #a #b #c 标签",
  "#a#b 连在一起",
  "#123 数字标签",
  "#emoji-标签-🎉",
  "",
  "no tags here at all",
  "#" + "x".repeat(60),
  "#".repeat(5) + "hashy",
  "中文#中英混排",
];

for (const text of CASES) {
  test("both ends extract the same tags from " + JSON.stringify(text), () => {
    const mini = miniFormat.extractTags(text);
    const web = webExtractTags(text);
  assert.ok(
    sameTags(web, mini),
    "web and miniprogram disagree on " +
      JSON.stringify(text) +
      ": web=" +
      JSON.stringify(web) +
      " miniprogram=" +
      JSON.stringify(mini)
  );
});
}

test("a tag is capped at TAG_MAX characters on both ends", () => {
  const long = "#" + "y".repeat(200);
  assert.strictEqual(miniFormat.extractTags(long)[0].length, 24);
  assert.strictEqual(webExtractTags(long)[0].length, 24);
  assert.strictEqual(miniFormat.TAG_MAX, 24);
});

test("at most 20 tags survive on both ends", () => {
  const many = Array.from({ length: 40 }, (_, i) => "#t" + i).join(" ");
  assert.strictEqual(miniFormat.extractTags(many).length, 20);
  assert.strictEqual(webExtractTags(many).length, 20);
});

test("the web bundle no longer carries an uncapped tag extraction", () => {
  // Guards against the slice(0, TAG_MAX) fix being silently reverted.
  const source = fs.readFileSync(WEB, "utf8");
  const body = /^function extractTags[\s\S]*?\n\}/m.exec(source)[0];
  assert.match(body, /slice\(0, TAG_MAX\)/);
});

const webCollapse = loadWebFunction("collapseText");

const COLLAPSE_CASES = [
  "短",
  "a".repeat(200),
  "a".repeat(201),
  "x".repeat(500),
  "第一行\n".repeat(80),
  "word ".repeat(200),
  "换行\n然后" + "一".repeat(300),
  "尾部有空白          " + "z".repeat(300),
];

for (const text of COLLAPSE_CASES) {
  test("both ends collapse the same way for " + JSON.stringify(text.slice(0, 20)), () => {
    const mini = miniFormat.collapseText(text);
    const web = webCollapse(text);
    assert.strictEqual(
      JSON.stringify(web),
      JSON.stringify(mini),
      "web and miniprogram disagree on collapsing " + JSON.stringify(text.slice(0, 20))
    );
  });
}

test("both ends use the same COLLAPSE_MAX threshold", () => {
  assert.strictEqual(miniFormat.COLLAPSE_MAX, 200);
  // At exactly the threshold, neither end truncates.
  const atCap = "b".repeat(miniFormat.COLLAPSE_MAX);
  assert.strictEqual(miniFormat.collapseText(atCap).truncated, false);
  assert.strictEqual(webCollapse(atCap).truncated, false);
});
