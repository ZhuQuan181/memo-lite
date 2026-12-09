/**
 * The web front end must not tell a user to write a memo they cannot find.
 * These checks read the source rather than booting a DOM, because what matters
 * is that the two empty states stay separate.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const WEB = path.join(__dirname, "..", "memo_lite", "static", "app.js");
const source = fs.readFileSync(WEB, "utf8");

test("the web empty state distinguishes 'nothing yet' from 'no match'", () => {
  const body = /function emptyMessage[\s\S]*?\n  }\n/.exec(source);
  assert.ok(body, "emptyMessage must exist");
  const code = body[0];
  assert.match(code, /state\.error/, "an error still takes priority");
  assert.match(code, /state\.query\.trim\(\) \|\| state\.activeTag/, "a filter must be detected");
  assert.match(code, /没找到匹配的备忘/, "a filtered empty state must exist");
  assert.match(code, /还没有备忘/, "an unfiltered empty state must exist");
});

test("an empty search offers a way to clear it", () => {
  assert.match(source, /function clearFilters/, "a clearFilters action must exist");
  const clear = /function clearFilters[\s\S]*?\n  }\n/.exec(source)[0];
  assert.match(clear, /state\.query = ""/);
  assert.match(clear, /state\.activeTag = ""/);
  assert.match(clear, /search\.value = ""/, "the input must be reset, not just the state");
  assert.match(clear, /refresh\(\)/);
});

test("the clear button only appears for a filtered empty list", () => {
  // The error branch and the filter branch are mutually exclusive: a failed
  // load offers a retry, and only a load that succeeded offers to widen the
  // filter. Both live in the same ternary chain, so the ordering is the claim.
  const chain = /state\.error\s*\?\s*renderFirstLoadError\(\)\s*:\s*state\.query\.trim\(\) \|\| state\.activeTag\s*\?\s*el\(\s*"button",\s*\{ class: "btn ghost", onclick: clearFilters \}, "清除筛选"\s*\)/
    .exec(source);
  assert.ok(
    chain,
    "the clear button must not be offered alongside a retry, nor for no filter at all"
  );
  assert.match(source, /清除筛选/);
});

test("the search input is still wired to a debounce", () => {
  assert.match(source, /searchTimer = setTimeout/, "the web search must stay debounced");
  assert.match(source, /\}, 300\)/, "the web debounce window changed unexpectedly");
});

/**
 * A debounce that outlives the control which replaced it sends a request for a
 * filter the page has already moved past. Both filter controls reload at once,
 * so both have to disarm the timer first.
 */
test("clearing the filters disarms a pending search", () => {
  const clear = /function clearFilters\(\) \{([\s\S]*?)\n  \}\n/.exec(source);
  assert.ok(clear, "clearFilters must exist");
  assert.match(
    clear[1],
    /clearTimeout\(searchTimer\)/,
    "a cleared search left its debounce armed to fire a stale query"
  );
});

test("picking a tag disarms a pending search", () => {
  // The disarm now lives in the shared filterByTag() that both the tag rail and
  // a memo's tags route through, so that is where the invariant is checked.
  const pick = /function filterByTag\(name\) \{([\s\S]*?)\n\}/.exec(source);
  assert.ok(pick, "filterByTag must exist");
  assert.match(
    pick[1],
    /clearTimeout\(searchTimer\)/,
    "choosing a tag left the search debounce armed for the old keystrokes"
  );
  assert.match(pick[1], /state\.activeTag = name/, "the tag has to actually be applied");
  // The rail still routes through pickTag, which delegates to the shared helper.
  assert.match(
    source,
    /function pickTag\(name\) \{\s*filterByTag\(name\);/,
    "the tag rail must route through the shared helper"
  );
});

test("the tag chips go through pickTag rather than setting state inline", () => {
  // An inline `state.activeTag = ...; refresh();` would skip the disarm, so
  // the chips have to keep calling the helper.
  assert.match(
    source,
    /onclick: \(\) => \{\s*if \(tagClicksBlocked\(\)\) return;\s*pickTag\(""\);\s*\} \}, "全部"/
  );
  assert.match(
    source,
    /onclick: \(\) => \{\s*if \(tagClicksBlocked\(\)\) return;\s*pickTag\(t\.name\);/
  );
  assert.doesNotMatch(
    source,
    /onclick: \(\) => \{ state\.activeTag =/,
    "a tag chip sets activeTag without disarming the debounce"
  );
});

/**
 * Evaluates the web bundle's pure helpers in a bare context. A helper is either
 * a multi-line function or a one-line top-level const; the const form is tried
 * first because a `[^;\n]*;` fallback would otherwise run past the statement
 * and swallow everything up to the next semicolon.
 */
function loadWebHelpers(names) {
  const vm = require("node:vm");
  const parts = names.map((name) => {
    const oneLiner = new RegExp("^const\\s+" + name + "\\s*=[^;\\n]*;", "m");
    const single = oneLiner.exec(source);
    if (single) return single[0];
    const multi = new RegExp("^(?:const|function)\\s+" + name + "\\b[\\s\\S]*?\\n\\}", "m");
    const block = multi.exec(source);
    assert.ok(block, name + " must exist in the web bundle");
    return block[0];
  });
  const context = { module: { exports: {} } };
  vm.createContext(context);
  vm.runInContext(
    parts.join("\n") +
      "\nmodule.exports.validateContent = validateContent;" +
      "\nmodule.exports.LIMITS = LIMITS;",
    context
  );
  return context.module.exports;
}

test("the web composer validates content length before saving", () => {
  const { validateContent, LIMITS } = loadWebHelpers(["validateContent", "LIMITS"]);
  assert.strictEqual(validateContent(""), "写点什么再保存");
  assert.strictEqual(validateContent("ok"), "");
  assert.strictEqual(validateContent("x".repeat(20000)), "");
  const problem = validateContent("x".repeat(20001));
  assert.match(problem, /内容最多 20000 字/);
  assert.strictEqual(LIMITS.content, 20000, "the fallback cap must match the server's");
});

test("submitMemo rejects an over-long memo without a request", () => {
  // The generic 422 text would not tell the user what to shorten.
  const body = /^async function submitMemo[\s\S]*?\n\}/m.exec(source);
  assert.ok(body, "submitMemo must exist");
  assert.match(body[0], /validateContent\(/);
  const guardAt = body[0].indexOf("validateContent(");
  const requestAt = body[0].indexOf('/api/memos"');
  assert.ok(
    guardAt > -1 && requestAt > -1 && guardAt < requestAt,
    "the length guard must run before the POST"
  );
});

test("the web bundle adopts the server's cap from /api/health", () => {
  assert.match(source, /async function syncLimits/, "a sync helper must exist");
  const sync = /async function syncLimits[\s\S]*?\n\}/m.exec(source)[0];
  assert.match(sync, /\/api\/health/);
  assert.match(sync, /content_max/);
  assert.match(source, /syncLimits\(\);/, "boot must call it");
});
