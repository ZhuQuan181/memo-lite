/**
 * Export without import is a one-way door. The web bundle grew a file picker in
 * round 3; these drive parseBackup/importFileText/runImport/dismissImportNote
 * against a fake server, so the three outcomes — added, added nothing, refused
 * — are each pinned down.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const WEB = path.join(__dirname, "..", "memo_lite", "static", "app.js");
const source = fs.readFileSync(WEB, "utf8");

function grab(name) {
  const single = new RegExp("^(?:const|let)\\s+" + name + "\\s*=[^;\\n]*;", "m").exec(source);
  if (single) return single[0];
  const object = new RegExp("^const\\s+" + name + "\\s*=[\\s\\S]*?\\n\\};", "m").exec(source);
  if (object) return object[0];
  const multi = new RegExp("^(?:function|async function)\\s+" + name + "\\b[\\s\\S]*?\\n\\}", "m")
    .exec(source);
  assert.ok(multi, name + " must exist in the web bundle");
  return multi[0];
}

/**
 * Boots the import code against a fake server. `api` records what was sent and
 * answers with whatever `server` returns.
 */
function boot(server) {
  const calls = [];
  let renders = 0;

  const context = {
    localStorage: { getItem: () => "", setItem() {}, removeItem() {} },
    console,
    module: { exports: {} },
    api: async (url, options = {}) => {
      calls.push({ url, method: options.method, body: options.body });
      return server(url, options);
    },
    // ZIP restore answers with a Response-like object, while the JSON import
    // above goes through api(). A test that wants the raw path hands back
    // `{__response: ...}`.
    authorizedFetch: async (url, options = {}) => {
      calls.push({
        url,
        method: options.method,
        body: options.body,
        headers: options.headers,
      });
      const result = await server(url, options);
      if (result && result.__response) return result.__response;
      return { ok: true, status: 200, json: async () => result };
    },
    refresh: async () => {
      calls.push({ url: "refresh" });
      return true;
    },
    render: () => {
      renders += 1;
    },
    setTimeout,
    clearTimeout,
    FileReader: class {
      readAsText(file) {
        // The old browsers have no file.text(); this is the fallback path.
        if (file.__failRead) return this.onerror && this.onerror();
        this.result = file.__text;
        this.onload && this.onload();
      }
    },
    Number, Array, Object, String, Boolean, Promise, JSON, Math, Date,
  };
  context.window = context;
  vm.createContext(context);

  const names = ["TOKEN_KEY", "LIMITS", "state", "KNOWN_MESSAGES", "describeError", "parseBackup", "importFileText", "runImport", "runImportZip", "isZipBackup", "dismissImportNote",
    "effectiveTags",
    "splitTagInput",
    "renderManualTags",
    "commitTagInput",
    "removeManualTag",
    "composerTagInput",
    "composerManualTags",];
  vm.runInContext(
    names.map(grab).join("\n") +
      "\nObject.assign(module.exports, {" + names.join(", ") + " });",
    context
  );

  return {
    exports: context.module.exports,
    state: vm.runInContext("state", context),
    calls,
    renderCount: () => renders,
  };
}

// ---------------------------------------------------------------------------
// Parsing: a wrong file must be refused before any request.
// ---------------------------------------------------------------------------

test("a backup file's memos are handed back for sending", () => {
  const { exports } = boot(() => []);
  const memos = exports.parseBackup(JSON.stringify({ memos: [{ content: "one" }] }));
  assert.deepStrictEqual(memos, [{ content: "one" }]);
});

test("text that is not JSON is refused", () => {
  const { exports } = boot(() => []);
  assert.throws(() => exports.parseBackup("just notes"), /备份文件/);
  assert.throws(() => exports.parseBackup(""), /备份文件/);
  assert.throws(() => exports.parseBackup(null), /备份文件/);
});

test("JSON that is not a backup is refused", () => {
  const { exports } = boot(() => []);
  assert.throws(() => exports.parseBackup(JSON.stringify({ hello: 1 })), /备份文件/);
  assert.throws(() => exports.parseBackup(JSON.stringify({ memos: "nope" })), /备份文件/);
  assert.throws(() => exports.parseBackup(JSON.stringify({ memos: {} })), /备份文件/);
});

test("a file is read as text and parsed", async () => {
  const { exports } = boot(() => []);
  const file = { text: async () => JSON.stringify({ memos: [{ content: "x" }] }) };
  assert.deepStrictEqual(await exports.importFileText(file), [{ content: "x" }]);
});

test("a file that cannot be parsed is refused, not sent", async () => {
  const { exports } = boot(() => []);
  const file = { text: async () => "garbage" };
  await assert.rejects(() => exports.importFileText(file), /备份文件/);
});

test("a browser without file.text falls back to FileReader", async () => {
  const { exports } = boot(() => []);
  const file = { __text: JSON.stringify({ memos: [{ content: "old" }] }) };
  assert.deepStrictEqual(await exports.importFileText(file), [{ content: "old" }]);
});

test("a FileReader that errors is a refusal rather than a hang", async () => {
  const { exports } = boot(() => []);
  const file = { __failRead: true };
  await assert.rejects(() => exports.importFileText(file), /备份文件/);
});

// ---------------------------------------------------------------------------
// Sending: the three outcomes each have their own words.
// ---------------------------------------------------------------------------

test("an import that added rows says how many", async () => {
  const { exports, state, calls } = boot(async () => ({ imported: 2, skipped: 1 }));
  await exports.runImport([{ content: "one" }]);

  const sent = calls.filter((c) => c.url === "/api/import");
  assert.strictEqual(sent.length, 1, "the backup was not sent");
  assert.strictEqual(sent[0].method, "POST");
  assert.deepStrictEqual(JSON.parse(sent[0].body).memos, [{ content: "one" }]);
  assert.strictEqual(JSON.stringify(state.importNote),
    JSON.stringify({ text: "已导入 2 条", ok: true }));
});

test("a backup with nothing new is news, not a failure", async () => {
  const { exports, state } = boot(async () => ({ imported: 0, skipped: 3 }));
  await exports.runImport([{ content: "seen" }]);
  assert.strictEqual(JSON.stringify(state.importNote),
    JSON.stringify({ text: "没有新增,已跳过 3 条", ok: true }));
});

test("a server refusal is reported as a problem", async () => {
  const { exports, state } = boot(async () => {
    throw new Error("登录已过期,请重新登录");
  });
  await exports.runImport([{ content: "one" }]);
  assert.strictEqual(state.importNote.ok, false);
  assert.strictEqual(state.importNote.text, "登录已过期,请重新登录");
});

test("a server that answers without a count still reads as zero", async () => {
  const { exports, state } = boot(async () => ({}));
  await exports.runImport([]);
  assert.strictEqual(JSON.stringify(state.importNote),
    JSON.stringify({ text: "没有新增,已跳过 0 条", ok: true }));
});

test("a successful import re-syncs the window", async () => {
  const { exports, calls } = boot(async () => ({ imported: 1, skipped: 0 }));
  await exports.runImport([{ content: "new" }]);
  // New rows sort to the top, so the list has to start over or they are hidden.
  assert.ok(
    calls.some((c) => c.url === "refresh"),
    "the window was not re-synced after an import"
  );
});

// ---------------------------------------------------------------------------
// The notice itself.
// ---------------------------------------------------------------------------

test("dismissing the notice clears it and repaints", async () => {
  const { exports, state, renderCount } = boot(async () => ({ imported: 1 }));
  await exports.runImport([{ content: "one" }]);
  const before = renderCount();

  exports.dismissImportNote();
  assert.strictEqual(state.importNote, null);
  assert.ok(renderCount() > before, "the notice stayed on screen");
});

test("dismissing nothing changes nothing", () => {
  const { exports, renderCount } = boot(async () => []);
  const before = renderCount();
  exports.dismissImportNote();
  assert.strictEqual(renderCount(), before, "a repaint happened for an absent notice");
});

test("the page offers a way to import at all", () => {
  assert.ok(
    /importBtn|readBackup|importFileText/.test(source),
    "the web bundle has no import path"
  );
  assert.ok(
    /type:\s*"file"/.test(source),
    "the web import should read a file, not a paste box"
  );
});

test("signing out drops the previous account's import note", () => {
  const single = /^  state\.importNote = null;$/m.exec(source);
  assert.ok(single, "setToken() must clear the import note");
});

test("a file far bigger than the cap is refused before it is uploaded", async () => {
  const { exports, calls } = boot(async () => ({ imported: 0 }));
  const tooBig = JSON.stringify({
    memos: Array.from({ length: 100001 }, (_, index) => ({ content: "m" + index })),
  });
  await assert.rejects(() => exports.importFileText({ text: async () => tooBig }), /太大/);
  assert.strictEqual(calls.filter((c) => c.url === "/api/import").length, 0);
});

test("isZipBackup recognises a ZIP by name or MIME type", () => {
  const { exports } = boot(async () => []);
  assert.strictEqual(exports.isZipBackup({ name: "backup.zip" }), true);
  assert.strictEqual(exports.isZipBackup({ name: "x", type: "application/zip" }), true);
  assert.strictEqual(exports.isZipBackup({ name: "backup.json" }), false);
  assert.strictEqual(exports.isZipBackup(null), false);
});

test("a ZIP backup is posted raw and reports restored media", async () => {
  const { exports, calls, state } = boot(async (url) => {
    if (url === "/api/import/zip") {
      return {
        __response: {
          ok: true,
          status: 200,
          json: async () => ({ imported: 2, skipped: 0, media_restored: 3 }),
        },
      };
    }
    return [];
  });
  const file = { name: "backup.zip", type: "application/zip", size: 500 };
  await exports.runImportZip(file);
  const post = calls.find((c) => c.url === "/api/import/zip");
  assert.ok(post);
  assert.strictEqual(post.method, "POST");
  assert.strictEqual(post.body, file);
  assert.strictEqual(post.headers["content-type"], "application/zip");
  assert.match(state.importNote.text, /已导入 2 条/);
  assert.match(state.importNote.text, /3 个附件/);
  assert.ok(calls.some((c) => c.url === "refresh"));
});

test("a refused ZIP restore shows the translated server reason", async () => {
  const { exports, state } = boot(async () => ({
    __response: {
      ok: false,
      status: 400,
      json: async () => ({ detail: "invalid backup file" }),
    },
  }));
  await exports.runImportZip({ name: "bad.zip", type: "application/zip" });
  assert.strictEqual(state.importNote.text, "这不是有效的备份文件");
  assert.strictEqual(state.importNote.ok, false);
});
