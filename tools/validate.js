/**
 * Validates the mini program against the official WeChat schemas and toolchain.
 *
 * WeChat DevTools has no Linux build, so this drives miniprogram-ci — the
 * module WeChat itself extracts out of DevTools — to check the project the way
 * the toolchain would, on a machine where DevTools cannot run.
 *
 * It does three things the hand-rolled tests in miniprogram-tests/ cannot:
 *   1. validates app.json / page json / project.config.json / sitemap.json
 *      against the schemas WeChat ships,
 *   2. parses every JS file with the same parser DevTools uses,
 *   3. cross-checks that every WXML handler exists in the page's JS.
 *
 *     node validate.js [path-to-miniprogram]
 *
 * Exits non-zero on any failure.
 */

const fs = require("node:fs");
const path = require("node:path");

const ci = require("miniprogram-ci");
const { schemaValidate } = require("miniprogram-ci/dist/modules/corecompiler/original/validate/schemaValidate.js");

// acorn 6.x (the version miniprogram-ci depends on) does not understand the
// string "latest" for ecmaVersion and hangs instead of throwing. Pin a
// concrete version covering async/await, spread, and object shorthand.
const acorn = require("acorn");
const ECMA_VERSION = 2020;

const PROJECT = path.resolve(process.argv[2] || path.join(__dirname, "..", "miniprogram"));

let failures = 0;
let checks = 0;

function report(name, ok, detail) {
  checks += 1;
  if (ok) {
    console.log("PASS", name);
  } else {
    failures += 1;
    console.error("FAIL", name, detail === undefined ? "" : detail);
  }
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/** Runs WeChat's own JSON schema over one file. */
function checkSchema(name, file, schemaName) {
  if (!fs.existsSync(file)) {
    report(name + " exists", false, file);
    return null;
  }
  let value;
  try {
    value = readJson(file);
    report(name + " parses as JSON", true);
  } catch (err) {
    report(name + " parses as JSON", false, err.message);
    return null;
  }
  try {
    schemaValidate(schemaName, value);
    report(name + " matches the official " + schemaName + " schema", true);
  } catch (err) {
    report(
      name + " matches the official " + schemaName + " schema",
      false,
      (err && err.message ? err.message : String(err)).split("\n").slice(0, 4).join(" | ")
    );
  }
  return value;
}

/** Parses with the same ECMAScript parser DevTools uses. */
function checkJsParses(rel) {
  const file = path.join(PROJECT, rel);
  if (!fs.existsSync(file)) return;
  const source = fs.readFileSync(file, "utf8");
  try {
    acorn.parse(source, {
      ecmaVersion: ECMA_VERSION,
      sourceType: "script",
      allowReturnOutsideFunction: true,
    });
    report(rel + " parses", true);
  } catch (err) {
    report(rel + " parses", false, err.message);
  }
}

/** Every page listed in app.json must exist with all its files. */
function checkPages(app) {
  for (const page of app.pages || []) {
    for (const ext of ["js", "json", "wxml"]) {
      const rel = page + "." + ext;
      report(rel + " exists", fs.existsSync(path.join(PROJECT, rel)));
    }
    if (fs.existsSync(path.join(PROJECT, page + ".json"))) {
      checkSchema("page json " + page, path.join(PROJECT, page + ".json"), "page");
    }
    checkJsParses(page + ".js");
  }
}

/** Every bind handler in the markup must exist in the page's JS. */
function checkBindings(app) {
  for (const page of app.pages || []) {
    const wxmlFile = path.join(PROJECT, page + ".wxml");
    const jsFile = path.join(PROJECT, page + ".js");
    if (!fs.existsSync(wxmlFile) || !fs.existsSync(jsFile)) continue;

    const wxml = fs.readFileSync(wxmlFile, "utf8");
    const js = fs.readFileSync(jsFile, "utf8");
    const handlers = new Set();
    const pattern = /\b(?:bind|catch)(?::?[a-z]+)\s*=\s*"([^"{}]+)"/g;
    let match = pattern.exec(wxml);
    while (match !== null) {
      handlers.add(match[1].trim());
      match = pattern.exec(wxml);
    }

    for (const handler of handlers) {
      const defined = new RegExp("(^|[\\s,{])" + handler + "\\s*[(:]").test(js);
      report(page + " binds " + handler, defined, "handler missing from JS");
    }
  }
}

/** WXSS files must have balanced braces. */
function checkStyles(app) {
  const candidates = ["app.wxss"];
  for (const page of app.pages || []) candidates.push(page + ".wxss");

  for (const rel of candidates) {
    const file = path.join(PROJECT, rel);
    if (!fs.existsSync(file)) {
      if (rel === "app.wxss") report("app.wxss exists", false, file);
      continue;
    }
    const css = fs.readFileSync(file, "utf8");
    const open = (css.match(/\{/g) || []).length;
    const close = (css.match(/\}/g) || []).length;
    report(rel + " braces balance", open === close, open + " open vs " + close + " close");
  }
}

/**
 * The two front ends word a server failure the same way, which only holds while
 * their message tables hold the same entries. They are separate files by
 * necessity — the miniprogram cannot read the web bundle — so the only thing
 * that keeps them together is a check.
 */
function checkMessageParity() {
  const repo = path.join(__dirname, "..");
  const web = path.join(repo, "memo_lite", "static", "app.js");
  const mini = path.join(PROJECT, "utils", "api.js");
  if (!fs.existsSync(web) || !fs.existsSync(mini)) {
    report("the message tables can be compared", false, "one of the two files is missing");
    return;
  }

  const table = (file, name) => {
    const text = fs.readFileSync(file, "utf8");
    const match = new RegExp("const\\s+" + name + "\\s*=\\s*\\{([\\s\\S]*?)\\n\\};").exec(text);
    if (!match) return null;
    const keys = [];
    const keyRe = /^\s*"((?:[^"\\]|\\.)*)"\s*:/gm;
    let found;
    while ((found = keyRe.exec(match[1])) !== null) keys.push(found[1]);
    return keys.sort();
  };

  const webKeys = table(web, "KNOWN_MESSAGES");
  const miniKeys = table(mini, "MESSAGES");
  if (!webKeys || !miniKeys) {
    report("the message tables can be compared", false, "a table could not be read");
    return;
  }

  const onlyWeb = webKeys.filter((key) => !miniKeys.includes(key));
  const onlyMini = miniKeys.filter((key) => !webKeys.includes(key));
  report(
    "both front ends word a server failure the same way",
    onlyWeb.length === 0 && onlyMini.length === 0,
    [
      onlyWeb.length ? "web only: " + onlyWeb.join(", ") : "",
      onlyMini.length ? "miniprogram only: " + onlyMini.join(", ") : "",
    ]
      .filter(Boolean)
      .join("; ")
  );
}

function main() {
  const appFile = path.join(PROJECT, "app.json");
  if (!fs.existsSync(appFile)) {
    console.error("no app.json under " + PROJECT);
    process.exit(1);
  }

  const app = checkSchema("app.json", appFile, "app");
  if (app) {
    report("app.json lists pages", Array.isArray(app.pages) && app.pages.length > 0);
    checkPages(app);
    checkBindings(app);
    checkStyles(app);
  }

  checkSchema(
    "project.config.json",
    path.join(PROJECT, "project.config.json"),
    "projectconfig"
  );

  const sitemap = app && app.sitemapLocation;
  if (sitemap) {
    checkSchema("sitemap.json", path.join(PROJECT, sitemap), "sitemap");
  }

  checkJsParses("app.js");
  for (const util of ["utils/api.js", "utils/format.js"]) checkJsParses(util);
  checkMessageParity();

  console.log("\n" + (checks - failures) + " passed, " + failures + " failed");
  process.exit(failures ? 1 : 0);
}

try {
  main();
} catch (err) {
  console.error("ERROR:", err && err.stack ? err.stack : err);
  process.exit(1);
}
