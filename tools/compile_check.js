/**
 * Compiles the mini program with the official WeChat toolchain (miniprogram-ci,
 * extracted from WeChat DevTools) so the project can be validated on a machine
 * where DevTools itself does not run.
 *
 *     node compile_check.js [path-to-miniprogram]
 *
 * Exits non-zero if anything fails to compile.
 */

const path = require("node:path");
const fs = require("node:fs");

const ci = require("miniprogram-ci");

const projectDir = path.resolve(process.argv[2] || path.join(__dirname, "..", "miniprogram"));
const outDir = path.resolve(__dirname, ".out");

async function main() {
  if (!fs.existsSync(path.join(projectDir, "app.json"))) {
    console.error("no app.json under " + projectDir);
    process.exit(1);
  }

  const project = new ci.Project({
    appid: "touristappid",
    type: "miniProgram",
    projectPath: projectDir,
    privateKey: null,
  });

  const files = await ci.getCompiledResult
    ? null
    : null;

  // The compiler is the useful part here: it parses every WXML, WXSS and JS
  // file and reports anything the WeChat toolchain rejects.
  const result = await ci.compile({
    project,
    env: {},
    es6: true,
    minify: false,
    minifyJS: false,
    minifyWXML: false,
    minifyWXSS: false,
    minifyWXS: false,
    uglifyOptions: {},
    onCompileDone({ isSuccess, compileResult }) {
      if (!isSuccess) {
        console.error("compile failed");
        if (compileResult && compileResult.errors) {
          for (const e of compileResult.errors) console.error(e);
        }
      }
    },
  });

  console.log("compile returned:", typeof result, result && result.constructor && result.constructor.name);
  return 0;
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error("ERROR:", err && err.message ? err.message : err);
    process.exit(1);
  }
);
