/**
 * WXML -> JS wiring check.
 *
 * The logic tests call page methods directly, so a bindtap pointing at a
 * misspelled handler stays invisible: the page passes every test and the
 * button still does nothing when tapped. This reads the markup and the page
 * source as text and asserts every bound name actually exists.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const { MP_ROOT } = require("./harness");

function readApp() {
  return JSON.parse(fs.readFileSync(path.join(MP_ROOT, "app.json"), "utf8"));
}

function boundHandlers(wxml) {
  const names = new Set();
  const pattern = /bind(?::?[a-z]+)="([^"{}]+)"/g;
  let match = pattern.exec(wxml);
  while (match !== null) {
    names.add(match[1]);
    match = pattern.exec(wxml);
  }
  return [...names];
}

function definesMethod(js, name) {
  return new RegExp("(?:^|\\n)\\s*(?:async\\s+)?" + name + "\\s*\\(").test(js);
}

test("every page in app.json has all four files", () => {
  const cfg = readApp();
  assert.ok(cfg.pages.length > 0, "app.json declares at least one page");
  for (const page of cfg.pages) {
    for (const ext of ["js", "json", "wxml", "wxss"]) {
      const file = path.join(MP_ROOT, `${page}.${ext}`);
      assert.ok(fs.existsSync(file), `missing ${page}.${ext}`);
    }
  }
});

test("every handler bound in WXML is defined in the page", () => {
  const missing = [];
  for (const page of readApp().pages) {
    const wxml = fs.readFileSync(path.join(MP_ROOT, `${page}.wxml`), "utf8");
    const js = fs.readFileSync(path.join(MP_ROOT, `${page}.js`), "utf8");
    for (const handler of boundHandlers(wxml)) {
      if (!definesMethod(js, handler)) missing.push(`${page}: ${handler}`);
    }
  }
  assert.deepStrictEqual(missing, [], "WXML binds handlers the page does not define");
});

test("data fields referenced in WXML exist in the page data", () => {
  // Spot-check the fields the timeline renders; a typo here renders as blank.
  const js = fs.readFileSync(path.join(MP_ROOT, "pages/timeline/index.js"), "utf8");
  const wxml = fs.readFileSync(path.join(MP_ROOT, "pages/timeline/index.wxml"), "utf8");
  const dataBlock = js.slice(js.indexOf("data: {"));
  for (const field of ["groups", "tags", "query", "loading", "error", "empty", "hasMore", "loadingMore"]) {
    assert.match(dataBlock, new RegExp("\\b" + field + "\\s*:"), `${field} missing from page data`);
    assert.ok(wxml.includes("{{" + field) || wxml.includes(field), `${field} referenced`);
  }
});

test("page config files are valid JSON", () => {
  for (const file of ["app.json", "sitemap.json"]) {
    assert.doesNotThrow(
      () => JSON.parse(fs.readFileSync(path.join(MP_ROOT, file), "utf8")),
      `${file} should parse`
    );
  }
  for (const page of readApp().pages) {
    assert.doesNotThrow(
      () => JSON.parse(fs.readFileSync(path.join(MP_ROOT, `${page}.json`), "utf8")),
      `${page}.json should parse`
    );
  }
});

test("timeline keeps pull-down enabled so onReachBottom can fire", () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(MP_ROOT, "pages/timeline/index.json"), "utf8"));
  assert.strictEqual(cfg.enablePullDownRefresh, true);
});

test("project.config.json lets the DevTools import this project as-is", () => {
  const file = path.join(MP_ROOT, "project.config.json");
  assert.ok(fs.existsSync(file), "DevTools needs project.config.json to import");
  const cfg = JSON.parse(fs.readFileSync(file, "utf8"));

  assert.strictEqual(cfg.compileType, "miniprogram", "this is a miniprogram, not an extension");
  assert.ok(cfg.projectname, "projectname should be set");
  // Without this the DevTools refuses to call a plain http:// dev server.
  assert.strictEqual(
    cfg.setting.urlCheck,
    false,
    "urlCheck must be off so the local http server can be reached in dev"
  );
});

test("project.config.json compile settings stay compatible with plain JS", () => {
  const cfg = JSON.parse(
    fs.readFileSync(path.join(MP_ROOT, "project.config.json"), "utf8")
  );
  // The pages use CommonJS require() and no npm packages, so the toolchain
  // must not try to bundle node_modules that do not exist.
  assert.strictEqual(cfg.setting.nodeModules, false);
  assert.strictEqual(cfg.setting.es6, true, "the source uses const/arrow functions");
});

function wxssOf(page) {
  return fs.readFileSync(path.join(MP_ROOT, `pages/${page}/index.wxss`), "utf8");
}

function rulesFor(wxss, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp("\\." + escaped + "\\s*\\{([^}]*)\\}").exec(wxss);
  return match ? match[1] : "";
}

test("only one timeline action pushes itself to the right", () => {
  // entry-del / entry-edit / entry-copy sit in the same flex row; if each one
  // declares margin-left:auto the browser splits the row between them.
  const wxss = wxssOf("timeline");
  const autos = ["entry-del", "entry-edit", "entry-copy"].filter(
    (name) => /margin-left:\s*auto/.test(rulesFor(wxss, name))
  );
  assert.strictEqual(
    autos.length,
    1,
    `exactly one action should own the auto margin, found ${autos.length}: ${autos.join(", ")}`
  );
});

function classesIn(wxml) {
  const used = new Set();
  const classAttr = /class="([^"{}]+)"/g;
  let match = classAttr.exec(wxml);
  while (match !== null) {
    for (const name of match[1].trim().split(/\s+/)) if (name) used.add(name);
    match = classAttr.exec(wxml);
  }
  return [...used];
}

/** Conditional classes live inside {{...}} and are checked separately. */
function unstyled(wxml, wxss) {
  return classesIn(wxml).filter(
    (name) => !new RegExp("\\." + name + "[\\s,{:.]").test(wxss)
  );
}

test("every class used in a page's WXML has a style rule", () => {
  const bad = [];
  for (const page of readApp().pages) {
    const name = page.replace("pages/", "").replace("/index", "");
    const wxml = fs.readFileSync(path.join(MP_ROOT, `${page}.wxml`), "utf8");
    const wxss = fs.readFileSync(path.join(MP_ROOT, `${page}.wxss`), "utf8");
    for (const cls of unstyled(wxml, wxss)) bad.push(`${name}: .${cls}`);
  }
  assert.deepStrictEqual(bad, [], "WXML references classes with no WXSS rule");
});

test("conditional class expressions reference real style rules", () => {
  // e.g. class="desk-save {{busy ? 'off' : ''}}" — 'off' must be styled.
  const wxss = fs.readFileSync(path.join(MP_ROOT, "pages/editor/index.wxss"), "utf8");
  assert.ok(/\.desk-save\.off/.test(wxss), "the disabled save state needs its own rule");

  const tagWxss = fs.readFileSync(path.join(MP_ROOT, "pages/timeline/index.wxss"), "utf8");
  assert.ok(/\.tagchip\.on/.test(tagWxss), "the active tag needs its own rule");
});

test("the editor's error state offers a retry that can actually be tapped", () => {
  // The retry button is the recovery path for a memo that exists on the server
  // but failed to read. Two mistakes would make it useless: not rendering it,
  // or rendering two buttons flush against each other so it reads as one word.
  const wxml = fs.readFileSync(path.join(MP_ROOT, "pages/editor/index.wxml"), "utf8");
  const wxss = fs.readFileSync(path.join(MP_ROOT, "pages/editor/index.wxss"), "utf8");

  assert.match(wxml, /bindtap="onRetryLoad"/, "there is no way to retry a failed load");
  // It has to be reachable only when an id is known: a new memo that failed to
  // load has nothing to ask for again.
  assert.match(
    wxml,
    /wx:if="\{\{memoId\}\}"[^>]*bindtap="onRetryLoad"/,
    "the retry must be gated on having a memo id"
  );

  const actions = /\.desk-actions \{[^}]*\}/.exec(wxss);
  assert.ok(actions, "the two buttons need a shared row");
  assert.match(actions[0], /gap:/, "the buttons would read as one word");
});
