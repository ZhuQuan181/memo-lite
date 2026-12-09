const TOKEN_KEY = "memo_lite_token";
const app = document.getElementById("app");

/**
 * An unsaved memo survives a reload or an accidental navigation, the same way
 * the mini program's editor keeps a draft. Only a *new* memo is drafted; an
 * edit works off server state and is re-read when editing starts.
 */
const DRAFT_KEY = "memo_lite_draft";

/**
 * The chosen colour scheme: "light", "dark", or "" to follow the OS. A theme is
 * a reading-comfort preference, so it is remembered per browser and — like the
 * theme itself — applied before the first paint so there is no flash.
 */
const THEME_KEY = "memo_lite_theme";

/**
 * Applies a theme to <html>. An explicit "light"/"dark" wins; "" clears the
 * override so the CSS media query (the OS setting) decides. Setting the
 * attribute, rather than a class on <body>, means the override survives every
 * re-render, which only ever replaces the contents of #app.
 */
function applyTheme(theme) {
  const root = document.documentElement;
  if (theme === "light" || theme === "dark") root.setAttribute("data-theme", theme);
  else root.removeAttribute("data-theme");
}

/** The saved scheme, or "" to follow the OS. */
function readTheme() {
  const saved = localStorage.getItem(THEME_KEY);
  return saved === "light" || saved === "dark" ? saved : "";
}

/** Remembers and applies a scheme; the header toggle calls this. */
function setTheme(theme) {
  if (theme === "light" || theme === "dark") localStorage.setItem(THEME_KEY, theme);
  else localStorage.removeItem(THEME_KEY);
  applyTheme(theme);
  render();
}

/** Whether the UI is currently dark: the override if set, else the OS. */
function isDark() {
  const saved = readTheme();
  if (saved) return saved === "dark";
  return typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches;
}

/**
 * Server messages are English; the UI is Chinese. Kept identical to
 * miniprogram/utils/api.js::MESSAGES so both front ends word a failure the
 * same way.
 */
const KNOWN_MESSAGES = {
  "not authenticated": "登录状态已失效,请重新登录",
  "invalid credentials": "用户名或密码不正确",
  "username required": "请填写用户名",
  "username already taken": "这个用户名已经有人用了",
  "memo not found": "这条备忘已不存在",
  "too many login attempts": "尝试次数太多,请稍后再试",
  // A restore can name a revision that has since been displaced or never
  // existed; without a mapping the raw English leaks into the UI.
  "revision not found": "这条历史版本已不存在",
  // A rename can name a tag this account never carries, or ask for a no-op;
  // without these the raw English leaks into the UI. Mirrors the mini program.
  "tag not found": "没有找到这个标签",
  "tag unchanged": "新旧标签名相同",
  "tag required": "标签名不能为空",
  // Media upload/serve failures, worded the same as the mini program.
  "file too large": "图片太大",
  "empty file": "文件是空的",
  "unsupported image type": "不支持的图片格式",
  "unsupported audio type": "不支持的音频格式",
  "unsupported media kind": "不支持的附件类型",
  "media not found": "图片不存在",
  "invalid backup file": "这不是有效的备份文件",
  "backup json missing": "备份文件里没有备忘清单",
  "backup too large": "备份文件太大",
};

const state = {
  token: localStorage.getItem(TOKEN_KEY) || "",
  user: null,
  memos: [],
  tags: [],
  query: "",
  activeTag: "",
  busy: false,
  error: "",
  composerError: "",
  pendingDelete: null,
  /** Memo id being edited, or 0 when the composer is writing a new memo. */
  editingId: 0,
  /** Tags the user typed by hand, merged with the body's extracted tags on save. */
  manualTags: [],
  /** The raw text of the manual tag input field. */
  tagInput: "",
  /**
   * Paging window. The server caps a page at 50 by default, so without a cursor
   * the oldest memos are unreachable; the mini program pages the same way and
   * the web must not hide rows behind a silent limit.
   *
   * The cursor is the id of the oldest memo on screen. It is not a count: a memo
   * written while the list is being read shifts every position by one, and a
   * count-based page would then skip a row and repeat another.
   */
  cursor: 0,
  /** How many rows the server said were left behind the current window. */
  hasMore: false,
  /**
   * The result of the last import, as {text, ok}, shown until dismissed. An
   * import has three outcomes — added something, added nothing, or was refused
   * — and all three have to be visible: a backup tool that says nothing after
   * doing work is indistinguishable from one that did nothing. `ok` decides
   * whether the sentence is drawn as news or as a problem.
   */
  importNote: null,
  /**
   * Bumped on every load. A response that was in flight when the bump happened
   * belongs to a query the user has since changed, so it must be dropped.
   */
  loadSeq: 0,
  /**
   * The revision history panel. `memoId` names the memo whose earlier versions
   * are shown (0 when closed); `revisions` is the list fetched for it; `busy`
   * covers both the fetch and a restore so the panel cannot show a stale list
   * while one is being written.
   */
  history: { memoId: 0, revisions: [], busy: false },
  /**
   * Which collapsed long memos the user has opened, keyed by id. Kept in state
   * so the choice survives re-renders, mirroring the mini program's `expanded`.
   */
  expanded: {},
};

/** Rows fetched per page; matches the mini program's window size. */
const PAGE_SIZE = 50;

// The search box persists across re-renders too: its value only reaches state
// after the debounce, so a rebuilt field would erase what is being typed.
let searchNode = null;
/** The clear-affordance node that sits inside the search field, or null. */
let searchClearNode = null;

// Composer nodes persist across re-renders so in-progress typing survives.
let composerNode = null;
let composerBox = null;
let composerSave = null;
let composerErrNode = null;
let composerCancel = null;
let composerHint = null;
let composerCount = null;
// A live preview of the "#tag"s the note currently carries, so the labels a
// memo will be filed under are visible while typing rather than only after
// saving — the same signal the mini program's editor already shows.
let composerTags = null;
// The quick-tag strip lives inside the composer and is rebuilt whenever the tag
// list changes, but the composer itself is never discarded.
let composerQuick = null;
// The manual tag input and its chip strip: tags the user typed by hand, kept
// apart from the body's "#tag" extraction so both can coexist and be merged.
let composerTagInput = null;
let composerManualTags = null;
// The composer's image button and the hidden file input it drives. Built once
// with the composer, like the rest of its controls.
let composerImage = null;
let composerImageInput = null;
// The composer's file/audio attachment picker, built alongside the image one.
let composerAttach = null;
let composerAttachInput = null;
/** Server caps, learned from /api/health; these are the fallback values. */
const LIMITS = {
  content: 20000,
  importMax: 100000,
  // The largest page the server will hand out. /api/health replaces it, and a
  // server that advertises nothing leaves this default. A client that asks for
  // more than the ceiling is silently clamped, so it has to know the ceiling or
  // it reads a capped page as the end of the list.
  pageMax: 200,
  // The largest image the server will accept; /api/health replaces it.
  mediaMax: 5 * 1024 * 1024,
  audioMax: 20 * 1024 * 1024,
  fileMax: 20 * 1024 * 1024,
};

// Debounce timer must outlive re-renders, or every redraw starts a fresh search.
let searchTimer = null;
/** The pending hide of the floating confirmation toast, or null when idle. */
let toastTimer = null;

/**
 * Adopts the caps the running server enforces, so the composer warns about the
 * same text length the API will accept. A server that advertises nothing keeps
 * the defaults.
 */
async function syncLimits() {
  try {
    const info = await fetch("/api/health").then((r) => r.json());
    const max = info && info.limits && Number(info.limits.content_max);
    if (Number.isFinite(max) && max > 0) LIMITS.content = max;
    const importMax = info && info.limits && Number(info.limits.import_max);
    if (Number.isFinite(importMax) && importMax > 0) LIMITS.importMax = importMax;
    const pageMax = info && info.limits && Number(info.limits.page_max);
    if (Number.isFinite(pageMax) && pageMax > 0) LIMITS.pageMax = pageMax;
    const mediaMax = info && info.limits && Number(info.limits.media_max);
    if (Number.isFinite(mediaMax) && mediaMax > 0) LIMITS.mediaMax = mediaMax;
    const audioMax = info && info.limits && Number(info.limits.audio_max);
    if (Number.isFinite(audioMax) && audioMax > 0) LIMITS.audioMax = audioMax;
    const fileMax = info && info.limits && Number(info.limits.file_max);
    if (Number.isFinite(fileMax) && fileMax > 0) LIMITS.fileMax = fileMax;
  } catch (err) {
    // Offline at boot is not a reason to block the UI.
  }
}

/** Rejects locally what the server would reject; "" when the input is fine. */
function validateContent(text) {
  if (!text) return "写点什么再保存";
  if (text.length > LIMITS.content) return `内容最多 ${LIMITS.content} 字`;
  return "";
}

/** A tag longer than this is a mistake, not a label (mirrors the server cap). */
const TAG_MAX = 24;

/** "C#" is a language and "#F#" is wrapped in hashes: neither is a tag. */
function extractTags(content) {
  const found = [];
  const pattern = /(^|[^A-Za-z0-9_])#([^#\s]+)/g;
  let match = pattern.exec(content);
  while (match !== null) {
    const end = match.index + match[0].length;
    if (content[end] !== "#") {
      // Cap the length: a pasted URL or sentence after a '#' is not a tag.
      // The miniprogram does the same, so both ends agree on one label.
      const tag = match[2].slice(0, TAG_MAX).toLowerCase();
      if (tag && !found.includes(tag)) found.push(tag);
    }
    match = pattern.exec(content);
  }
  return found.slice(0, 20);
}

/**
 * Inserts a "#tag" into `content` at `cursor`, without duplicating one already
 * there — the web mirror of the mini program's insertTag(), so tapping a tag on
 * either end files a note the same way. Idempotent: tapping a tag the text
 * already carries leaves it untouched. A space is added before the token only
 * when the text does not already end on whitespace, so it lands on a word
 * boundary and extractTags() recognises it.
 *
 * `cursor` is clamped into the string; a missing value appends.
 */
function insertTag(content, tag, cursor) {
  const text = typeof content === "string" ? content : "";
  const name =
    typeof tag === "string" ? tag.trim().replace(/^#*/, "").toLowerCase() : "";
  if (!name) return { content: text, cursor: text.length };
  const token = "#" + name.slice(0, TAG_MAX);
  const existing = /(^|[^\w#])#([^\s#]+)/g;
  let match;
  while ((match = existing.exec(text)) !== null) {
    if (match[2].toLowerCase().slice(0, TAG_MAX) === name) {
      return { content: text, cursor: text.length };
    }
  }
  const at = Number.isFinite(cursor)
    ? Math.max(0, Math.min(cursor, text.length))
    : text.length;
  const prefix = at > 0 && !/\s$/.test(text.slice(0, at)) ? " " : "";
  const next = text.slice(0, at) + prefix + token + text.slice(at);
  return { content: next, cursor: at + prefix.length + token.length };
}

/**
 * Splits the manual tag input into canonical tag names. Mirrors the mini
 * program's splitTagInput(): whitespace/comma/hash separated, leading "#"
 * stripped, lowercased, de-duplicated, capped at 24 input / 20 effective.
 */
function splitTagInput(raw) {
  const value = typeof raw === "string" ? raw : "";
  const found = [];
  for (const piece of value.split(/[\s,#]+/)) {
    const name = piece.replace(/^#+/, "").toLowerCase().slice(0, TAG_MAX);
    if (name && !found.includes(name)) found.push(name);
    if (found.length >= 24) break;
  }
  return found.slice(0, 20);
}

/**
 * The tags a memo will be filed under: the body's extracted "#tag"s unioned
 * with the manually typed ones, de-duplicated and capped. This is what both
 * the live preview and the save path use, so what the user sees is what gets
 * stored.
 */
function effectiveTags(content, manual) {
  const body = extractTags(typeof content === "string" ? content : "");
  const typed = Array.isArray(manual) ? manual : [];
  const found = [];
  for (const name of body.concat(typed)) {
    if (name && !found.includes(name)) found.push(name);
  }
  return found.slice(0, 20);
}

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") node.className = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (value !== null && value !== undefined) node.setAttribute(key, value);
  }
  for (const child of children) {
    if (child === null || child === undefined) continue;
    node.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return node;
}

async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body) headers["Content-Type"] = "application/json";
  if (state.token) headers["Authorization"] = `Bearer ${state.token}`;
  // Signing in answers 401 for a wrong password. Ending a session that never
  // existed is not a thing that can happen, and saying "登录已过期" sends the
  // user looking for a session problem they do not have. The mini program marks
  // the same two calls for the same reason.
  const signingIn = path === "/api/login" || path === "/api/signup";
  const resp = await fetch(path, { ...options, headers });
  if (resp.status === 401 && state.token && !signingIn) {
    // Expired, not signed out. setToken("") is the sign-out path and it drops
    // the draft — the one thing on screen the user cannot retype. The draft is
    // only ever handed back to the account that wrote it, so keeping it past a
    // dead token cannot leak it to the next person here.
    revokeSession();
    throw new Error("登录已过期,请重新登录");
  }
  if (resp.status === 204) return null;
  const data = await resp.json().catch(() => null);
  if (!resp.ok) throw new Error(describeError(data && data.detail, resp.status));
  return data;
}

/**
 * fetch() with the session header, for routes that answer bytes rather than
 * JSON (the media upload and the ZIP backup). api() cannot be used there: it
 * reads every response as JSON, which would turn a valid archive into null.
 */
async function authorizedFetch(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (state.token) headers.authorization = `Bearer ${state.token}`;
  const resp = await fetch(path, { ...options, headers });
  if (resp.status === 401 && state.token) {
    revokeSession();
    throw new Error("登录已过期,请重新登录");
  }
  return resp;
}

/** How long a press must last before it counts as a long press. */
const LONG_PRESS_MS = 550;
/** A click arriving this soon after a long press is the gesture's tail. */
let suppressClicksUntil = 0;

function tagClicksBlocked() {
  // typeof keeps the guard inert in a sandbox that only evaluates renderMemo
  // and never loads the timer state.
  return typeof suppressClicksUntil === "number" && Date.now() < suppressClicksUntil;
}

/**
 * Binds a long-press gesture to a DOM node, the web counterpart of the mini
 * program's bindlongpress on tag chips. Pointer events cover mouse and touch;
 * touch events are bound too for older mobile browsers. A long press suppresses
 * the click that follows, so renaming a tag does not also apply its filter.
 */
function bindLongPress(node, handler, holdMs) {
  if (!node || typeof node.addEventListener !== "function") return node;
  // A test sandbox may evaluate renderMemo with only a fake element and no
  // timer functions; binding is then a no-op rather than a crash.
  if (typeof setTimeout !== "function" || typeof clearTimeout !== "function") {
    return node;
  }
  const wait =
    Number.isFinite(holdMs) && holdMs > 0
      ? holdMs
      : typeof LONG_PRESS_MS === "number"
        ? LONG_PRESS_MS
        : 550;
  let timer = null;
  let startX = 0;
  let startY = 0;
  const clear = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const pointOf = (event) => {
    const touch = event && event.touches && event.touches[0];
    return touch || event || {};
  };
  const begin = (event) => {
    if (event && event.button !== undefined && event.button !== 0) return;
    const point = pointOf(event);
    startX = Number(point.clientX) || 0;
    startY = Number(point.clientY) || 0;
    clear();
    timer = setTimeout(() => {
      timer = null;
      suppressClicksUntil = Date.now() + wait + 150;
      handler(event);
    }, wait);
  };
  const move = (event) => {
    const point = pointOf(event);
    const dx = Math.abs((Number(point.clientX) || 0) - startX);
    const dy = Math.abs((Number(point.clientY) || 0) - startY);
    if (dx > 10 || dy > 10) clear();
  };
  node.addEventListener("pointerdown", begin);
  node.addEventListener("touchstart", begin);
  node.addEventListener("pointermove", move);
  node.addEventListener("touchmove", move);
  ["pointerup", "pointercancel", "pointerleave", "touchend", "touchcancel"].forEach(
    (name) => node.addEventListener(name, clear)
  );
  return node;
}

/**
 * Parses the text of a backup file, refusing anything that is not one.
 *
 * The check happens here rather than on the server so a wrong file is explained
 * before any request is made, and the reason is the same one the mini program
 * gives for the same file.
 */
function parseBackup(text) {
  let body;
  try {
    body = JSON.parse(String(text || ""));
  } catch (err) {
    throw new Error("这不是有效的备份文件");
  }
  if (!body || !Array.isArray(body.memos)) throw new Error("这不是有效的备份文件");
  // Refused before the upload: the server would answer 422 either way, but only
  // this way does the user hear it without waiting for the file to cross.
  if (body.memos.length > LIMITS.importMax) {
    throw new Error("备份文件太大,最多 " + LIMITS.importMax + " 条");
  }
  return body.memos;
}

/** Reads a picked backup file as text; a file that cannot be read is a refusal. */
function importFileText(file) {
  if (typeof file.text === "function") return file.text().then(parseBackup);
  // Older browsers only have FileReader.
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        resolve(parseBackup(reader.result));
      } catch (err) {
        reject(err);
      }
    };
    reader.onerror = () => reject(new Error("这不是有效的备份文件"));
    reader.readAsText(file);
  });
}

/**
 * Sends a backup and reports the outcome as a notice.
 *
 * "Imported 0" is a result, not a failure: the file was accepted and nothing
 * changed, which is what re-importing the same backup looks like. All three
 * outcomes get their own words so a silent no-op is never mistaken for work.
 */
async function runImport(memos) {
  try {
    const result = await api("/api/import", {
      method: "POST",
      body: JSON.stringify({ memos }),
    });
    const imported = result && typeof result.imported === "number" ? result.imported : 0;
    const skipped = result && typeof result.skipped === "number" ? result.skipped : 0;
    state.importNote = imported
      ? { text: "已导入 " + imported + " 条", ok: true }
      : { text: "没有新增,已跳过 " + skipped + " 条", ok: true };
    // New rows sort to the top, so the window has to start over.
    await refresh();
  } catch (err) {
    state.importNote = { text: err.message, ok: false };
    render();
  }
}

/** True when a picked backup is the media-bearing ZIP rather than JSON. */
function isZipBackup(file) {
  return Boolean(
    file &&
      (/\.zip$/i.test(file.name || "") ||
        file.type === "application/zip" ||
        file.type === "application/x-zip-compressed")
  );
}

/**
 * Restores a ZIP backup. The server rewrites the media signatures, so the
 * restored notes work on this installation even though its HMAC key differs
 * from the one that produced the archive.
 */
async function runImportZip(file) {
  try {
    const resp = await authorizedFetch("/api/import/zip", {
      method: "POST",
      headers: { "content-type": "application/zip" },
      body: file,
    });
    if (!resp.ok) {
      const data = await resp.json().catch(() => null);
      throw new Error(describeError(data && data.detail, resp.status));
    }
    const result = await resp.json();
    const imported = result && typeof result.imported === "number" ? result.imported : 0;
    const skipped = result && typeof result.skipped === "number" ? result.skipped : 0;
    const media =
      result && typeof result.media_restored === "number" ? result.media_restored : 0;
    state.importNote = imported
      ? {
          text:
            "已导入 " +
            imported +
            " 条" +
            (media ? ",恢复 " + media + " 个附件" : ""),
          ok: true,
        }
      : { text: "没有新增,已跳过 " + skipped + " 条", ok: true };
    await refresh();
  } catch (err) {
    state.importNote = { text: err.message, ok: false };
    render();
  }
}

/** Clears the import notice; called when the user dismisses it or signs out. */
function dismissImportNote() {
  if (!state.importNote) return;
  state.importNote = null;
  render();
}

/**
 * Turns a server error into something worth showing. A detail string is a
 * message the server chose to phrase for the user, but FastAPI validation
 * failures arrive as a list of {loc, msg} objects, which would otherwise
 * render as "[object Object]".
 *
 * Kept in step with miniprogram/utils/api.js::describeError — same wording,
 * same precedence, so the two front ends never disagree.
 */
function describeError(detail, status) {
  // The API answers in English; the user should not have to read English.
  // Known details map to Chinese, anything unknown still passes through so a
  // new server message is never silently swallowed. Mirrors the mini program's
  // MESSAGES table exactly.
  const known = KNOWN_MESSAGES;
  if (typeof detail === "string" && known[detail]) return known[detail];
  if (Array.isArray(detail)) return "请检查填写的内容";
  if (typeof detail === "string" && detail) return detail;
  if (status === 401) return "登录状态已失效,请重新登录";
  if (status === 404) return "没有找到相关内容";
  if (status === 409) return "这个用户名已经有人用了";
  if (status === 422) return "请检查填写的内容";
  if (status === 429) return "尝试次数太多,请稍后再试";
  if (status >= 500) return "服务器出错了,请稍后再试";
  // Same fallback text as the mini program: including the status code here
  // made the two ends disagree about the same failure.
  return "请求失败";
}

function setToken(token) {
  // A signed-out user must not inherit the previous user's unsaved text. A
  // draft is one person's, so it is only kept for the account that wrote it:
  // signing back in as that person hands it back, and anybody else drops it.
  if (!token) clearDraft();
  else keepDraftFor(usernameForDraft());
  // The hand-off is spent by the time the token is in hand; leaving it parked
  // would let the next sign-in inherit this session's answer about who owns the
  // draft.
  pendingDraftOwner = null;
  state.token = token || "";
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
  state.user = null;
  state.memos = [];
  // The session ends here, so everything the composer was holding for it goes
  // with it. The node is cached across re-renders so typing survives a redraw;
  // that cache must not outlive the account it belonged to, or the next person
  // on this device is shown the previous one's text — and editingId would still
  // point at a memo that is not theirs, making the next save a PUT into
  // somebody else's row.
  dropComposer();
  state.editingId = 0;
  state.composerError = "";
  state.pendingDelete = null;
  // The search field is cached for the same reason the composer is: what it
  // holds is one person's query, and the account that signs in next must not be
  // shown it. The filters it describes are cleared with it, or the box would
  // read as empty while the list still answered to the previous search.
  dropSearch();
  state.query = "";
  state.activeTag = "";
  state.cursor = 0;
  state.hasMore = false;
  state.error = "";
  // An import says how many of one account's memos were added; the next account
  // to sign in must not inherit that sentence.
  state.importNote = null;
  // A confirmation still fading in from the last session (e.g. a "已复制" the
  // instant the user signed out) must not hang over the next account's screen.
  hideToast();
  render();
}

/**
 * Whose draft the composer is currently allowed to keep.
 *
 * setToken() adopts a token before the caller has a chance to publish the
 * identity it belongs to, so the login hand-off parks the username here first.
 * Reading it straight out of state.user would have the login write a field it
 * then overwrites, and would leave setToken() answering "nobody" for a session
 * that does have an owner.
 */
let pendingDraftOwner = null;

function usernameForDraft() {
  if (pendingDraftOwner !== null) return pendingDraftOwner;
  return state.user ? state.user.username : "";
}

/**
 * Drops a session the server has already refused, without calling it a sign-out.
 * The user is still on this device, so whatever the composer is holding stays
 * put for them to come back to; the token is the only thing that is dead.
 */
function revokeSession() {
  state.token = "";
  localStorage.removeItem(TOKEN_KEY);
  state.user = null;
  render();
}

/**
 * Forgets the cached search field. Like dropComposer() this is about the
 * account ending, not the view being redrawn.
 */
function dropSearch() {
  clearTimeout(searchTimer);
  searchTimer = null;
  searchNode = null;
  searchClearNode = null;
}

/**
 * Forgets the cached composer so the next render builds a fresh one. Called
 * whenever the session changes, not merely when the view is redrawn.
 */
function dropComposer() {
  composerNode = null;
  composerBox = null;
  composerSave = null;
  composerErrNode = null;
  composerCancel = null;
  composerHint = null;
  composerCount = null;
  composerTags = null;
}

/** The unsaved new memo, or "" when there is nothing worth restoring. */
function readDraft() {
  try {
    const raw = localStorage.getItem(DRAFT_KEY);
    if (!raw) return "";
    const parsed = JSON.parse(raw);
    const text = parsed && typeof parsed.content === "string" ? parsed.content : "";
    return text.trim() ? text : "";
  } catch (err) {
    // Hand-edited or corrupt storage must not break the composer.
    return "";
  }
}

/** Persists the in-progress memo; an empty composer clears the draft. */
function writeDraft(content) {
  const text = String(content || "");
  if (text.trim()) {
    // Stamping the author is what lets a draft outlive an expired session and
    // still come back to the right person — and stop there.
    localStorage.setItem(
      DRAFT_KEY,
      JSON.stringify({ content: text, user: state.user ? state.user.username : "" })
    );
    return;
  }
  clearDraft();
}

function clearDraft() {
  localStorage.removeItem(DRAFT_KEY);
}

/**
 * Drops a draft that does not belong to `username`.
 *
 * The draft carries its author, and this is the one place that decides who gets
 * to see it. A draft with no author recorded — written by an older build — can
 * never be attributed, so it goes: showing it would risk handing one person's
 * private note to the next account on this device.
 */
function keepDraftFor(username) {
  const draft = readDraftRecord();
  if (!draft) return;
  const owner = typeof draft.user === "string" ? draft.user : "";
  if (owner && owner === (username || "")) return;
  clearDraft();
}

/** The stored draft with its author, or null. */
function readDraftRecord() {
  try {
    const raw = localStorage.getItem(DRAFT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed.content === "string" ? parsed : null;
  } catch (err) {
    return null;
  }
}

function formatTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const diff = (Date.now() - date.getTime()) / 1000;
  // A clock skew that puts the timestamp in the future (a device with a wrong
  // clock, or a clock adjusted between save and read) must not read as "刚刚".
  // The relative branches only apply to a time already past; a future stamp
  // falls through to the absolute date, exactly as the mini program's formatTime
  // has always done, so both ends label the same instant the same way.
  if (diff >= 0 && diff < 60) return "刚刚";
  if (diff >= 0 && diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff >= 0 && diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  // A knowledge base keeps notes for years, so the date has to say which year:
  // "03/15" for a 2025 note would be indistinguishable from this year's, and a
  // reader sorting by age could not tell them apart. This year stays compact;
  // any other year leads with it, so old notes carry their own timestamp.
  const now = new Date();
  const sameYear = date.getFullYear() === now.getFullYear();
  return date.toLocaleDateString("zh-CN", sameYear
    ? { month: "2-digit", day: "2-digit" }
    : { year: "numeric", month: "2-digit", day: "2-digit" });
}

/**
 * True when a memo has been edited since it was written. A memo the server has
 * touched carries an updated_at that differs from its created_at; showing that
 * lets a reader see at a glance which notes have changed under a long timeline.
 * A missing or unparseable timestamp is never "edited" — better to under-report
 * than to mark every fresh memo as changed.
 */
function isEdited(memo) {
  if (!memo) return false;
  const created = memo.created_at;
  const updated = memo.updated_at;
  if (!updated || !created) return false;
  return String(updated) !== String(created);
}

/**
 * Lifts a memo's text to the clipboard. The async Clipboard API needs a secure
 * context and permission, so the older execCommand path is the fallback; when
 * both fail the error is surfaced rather than swallowed, because a copy that
 * silently did nothing is indistinguishable from one that worked.
 */
async function copyMemo(text) {
  const value = text == null ? "" : String(text);
  if (!value) return;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(value);
      // A copy that worked must say so: the mini program shows a toast, and a
      // silent success on the web is indistinguishable from one that quietly
      // did nothing. The confirmation is transient, so it never crowds the list.
      flashToast("已复制");
      return;
    }
  } catch (err) {
    /* fall through to the legacy path */
  }
  try {
    const area = document.createElement("textarea");
    area.value = value;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    const ok = document.execCommand && document.execCommand("copy");
    document.body.removeChild(area);
    if (!ok) throw new Error("复制失败");
    flashToast("已复制");
  } catch (err) {
    state.error = err && err.message ? err.message : "复制失败";
    render();
  }
}

/**
 * A single floating confirmation that lifts itself away after a moment. It is
 * deliberately not part of the render tree: a copy must not reflow the list it
 * sits on, and re-rendering for a "已复制" that vanishes in two seconds would
 * thrash the DOM. One node is reused so a rapid second copy just resets the
 * timer rather than stacking toasts.
 */
function flashToast(message) {
  const text = message == null ? "" : String(message);
  if (!text || !document.body) return;
  let node = document.getElementById("toast");
  if (!node) {
    node = document.createElement("div");
    node.id = "toast";
    node.className = "toast";
    document.body.append(node);
  }
  node.textContent = text;
  node.hidden = false;
  // Restart the fade even on a re-triggered toast: without clearing the prior
  // timer the first one would hide a toast that had just been shown again.
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastTimer = null;
    node.hidden = true;
  }, 1800);
}

/**
 * Dismisses the toast early, cancelling its pending hide. Called when the
 * session ends so a confirmation from the account that just left cannot hang
 * over the next one's screen for the rest of its 1.8s window.
 */
function hideToast() {
  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  if (typeof document !== "undefined" && document.getElementById) {
    const node = document.getElementById("toast");
    if (node) node.hidden = true;
  }
}

/**
 * Fetches one page. `append` is true when paging forward, false when a fresh
 * load replaces the window (a filter change, a refresh, a new memo).
 */
async function loadMemos(append) {
  const params = new URLSearchParams();
  if (state.query.trim()) params.set("q", state.query.trim());
  if (state.activeTag) params.set("tag", state.activeTag);
  // Clamped to the page the server will actually hand out, so a short answer can
  // only mean the list ran out.
  const size = Math.min(PAGE_SIZE, LIMITS.pageMax);
  params.set("limit", size);
  if (state.cursor > 0) params.set("cursor", state.cursor);
  // The id of the load this response belongs to, checked once it arrives.
  const seq = state.loadSeq;
  const [page, tags] = await Promise.all([
    api(`/api/memos?${params}`),
    // Tag counts are global to the user, so only the first page re-reads them.
    state.cursor === 0 ? api("/api/tags") : Promise.resolve(state.tags),
  ]);
  // A newer load has started meanwhile. Applying this response would put the
  // results of an abandoned query on screen over the ones the user asked for.
  if (seq !== state.loadSeq) return false;
  state.memos = append ? state.memos.concat(page) : page;
  state.tags = tags;
  // The last row is the oldest one on screen, and it is what the next page
  // starts below. A short page means the server ran out; otherwise there is
  // more behind.
  if (page.length) state.cursor = page[page.length - 1].id;
  state.hasMore = page.length === size;
  return true;
}

/** Reloads from the top; every filter change must reset the window. */
/**
 * Filters the timeline by a tag, or clears the filter when the same tag is
 * tapped again. Shared by the tag rail and by the tags on a memo, so tapping a
 * `#tag` wherever it appears answers the same gesture — a tag on a note is one
 * tap away from every other note that wears it.
 */
function filterByTag(name) {
  // A search debounce still waiting on the old keystrokes has to be dropped: it
  // would otherwise fire for a combination of query and tag never chosen
  // together.
  clearTimeout(searchTimer);
  searchTimer = null;
  state.activeTag = name && state.activeTag === name ? "" : name;
  refresh();
}

/**
 * Renames or merges one tag, mirroring the mini program's long-press flow.
 * The web's gesture is a context-menu on the tag chip (and on a tag inside a
 * memo): a prompt opens with the current name, and a blank answer cancels.
 * The server canonicalizes both names, so "#Work" and "work" are the same tag.
 *
 * The active tag filter follows the rename, and an inline "#tag" in the search
 * box is rewritten too: leaving either on the old name would show a filter
 * that matches nothing the moment the rename lands.
 */
async function renameTagFlow(fromName) {
  const from = typeof fromName === "string" ? fromName.trim() : "";
  if (!from) return;
  if (typeof window === "undefined" || typeof window.prompt !== "function") return;
  const answer = window.prompt("重命名 #" + from, from);
  if (answer === null) return;
  const to = String(answer).trim();
  if (!to || to === from) return;
  try {
    const result = await api("/api/tags/rename", {
      method: "POST",
      body: JSON.stringify({ from, to }),
    });
    const renamed = result && typeof result.to === "string" ? result.to : to.toLowerCase();
    if (state.activeTag === from) state.activeTag = renamed;
    const { text, tags } = splitQuery(state.query || "");
    if (tags.includes(from)) {
      const rewritten = tags.map((t) => (t === from ? renamed : t));
      state.query = [text, ...rewritten.map((t) => "#" + t)]
        .filter(Boolean)
        .join(" ")
        .trim();
      if (searchNode) searchNode.value = state.query;
    }
    await refresh();
  } catch (err) {
    state.error = err.message;
    render();
  }
}

/**
 * Splits a search string into content text and inline `#tag` tokens, the way
 * the server does, so an in-place row patch can re-check the filter the same
 * way the list did. Unicode-aware: "#工作" is one tag.
 */
function splitQuery(raw) {
  const value = typeof raw === "string" ? raw : "";
  const tags = [];
  const text = value.replace(
    /(^|[^\p{L}\p{N}_#])#([\p{L}\p{N}_-]+)/gu,
    (_m, pre, token) => {
      const name = token.toLowerCase().slice(0, TAG_MAX);
      if (name && !tags.includes(name)) tags.push(name);
      return pre + " ";
    }
  );
  return { text: text.trim(), tags };
}

/**
 * Does one memo still answer the current search + tag filter? The server is the
 * source of truth for what "matches" means, so an edit that changes a row's text
 * or tags is re-checked here against the same rule — otherwise a memo that stops
 * matching the active tag or "#tag" query would stay on screen under a filter it
 * no longer answers.
 */
function matchesFilter(memo) {
  const tags = Array.isArray(memo.tags) ? memo.tags : [];
  const { text, tags: queryTags } = splitQuery(state.query || "");
  const required = [];
  if (state.activeTag) required.push(state.activeTag);
  for (const name of queryTags) if (!required.includes(name)) required.push(name);
  if (text && !String(memo.content || "").toLowerCase().includes(text.toLowerCase())) {
    return false;
  }
  return required.every((name) => tags.includes(name));
}

async function refresh() {
  state.cursor = 0;
  return reload();
}

/**
 * Reloads the current window without moving it. Every call invalidates any
 * response already in flight, so the last one to start is the only one that
 * is allowed to paint.
 */
async function reload() {
  state.loadSeq += 1;
  const seq = state.loadSeq;
  state.busy = true;
  state.error = "";
  render();
  try {
    await loadMemos(false);
  } catch (err) {
    // A dropped response is not an error worth showing: the load that replaced
    // it is still on its way.
    if (seq === state.loadSeq) state.error = err.message;
  } finally {
    if (seq === state.loadSeq) {
      state.busy = false;
      render();
    }
  }
}

/** Appends the next page, keeping what is already on screen. */
async function loadMore() {
  if (state.busy || !state.hasMore) return;
  state.busy = true;
  render();
  const previous = state.cursor;
  // The id of the load this append belongs to. A filter change that lands while
  // the page is on the wire bumps it, and this append then has nothing left to
  // say about the window it started from.
  const seq = state.loadSeq;
  try {
    // A stale page must not be appended; undo the cursor loadMemos() advanced to
    // so the window still describes what is actually on screen.
    const applied = await loadMemos(true);
    // Not applied means a newer load took the window over and it now owns the
    // cursor; only an append that is still in charge may rewind its own.
    if (!applied && seq === state.loadSeq) state.cursor = previous;
  } catch (err) {
    if (seq === state.loadSeq) {
      // Put the window back so a failed page does not strand the user past a
      // gap they can no longer reach.
      state.cursor = previous;
      // A failure from a page a newer load replaced is not the user's problem:
      // that load is still on its way and reports its own outcome.
      state.error = err.message;
    }
  } finally {
    // Only the load still in charge stops the spinner. A newer one is already
    // on screen and owns it; clearing it here would freeze that one's guard.
    if (seq === state.loadSeq) {
      state.busy = false;
      render();
    }
  }
}

function renderAuth() {
  let mode = "login";
  const errorBox = el("div", { class: "err" });
  const userField = el("input", { placeholder: "用户名", autocomplete: "username" });
  const passField = el("input", {
    placeholder: "密码 (至少 6 位)",
    type: "password",
    autocomplete: "current-password",
  });
  const submit = el("button", { class: "btn primary grow" }, "登录");
  const toggle = el("button", { class: "btn ghost" }, "没有账号?注册");

  async function go() {
    errorBox.textContent = "";
    submit.disabled = true;
    try {
      const username = userField.value.trim();
      const password = passField.value;
      if (mode === "signup") {
        await api("/api/signup", { method: "POST", body: JSON.stringify({ username, password }) });
      }
      const { token } = await api("/api/login", {
        method: "POST",
        body: JSON.stringify({ username, password }),
      });
      // The identity is resolved before the token is adopted, because adopting
      // it is what decides whose draft survives — and a draft that outlived an
      // expired session can only be handed back to the account that wrote it.
      state.token = token;
      const user = await api("/api/me");
      state.token = "";
      // setToken() owns the identity field, so the account it belongs to is
      // handed over the same way its draft is, and published afterwards.
      pendingDraftOwner = user.username;
      setToken(token);
      state.user = user;
      await refresh();
    } catch (err) {
      // The token was already adopted, and adopting it redrew the page into the
      // app shell — so the form this writes to is gone. A fault in the identity
      // read or the first page would otherwise leave a signed-in user looking at
      // an empty list with no name, no message, and no way to retry.
      state.error = err.message;
      render();
    } finally {
      submit.disabled = false;
    }
  }

  submit.addEventListener("click", go);
  passField.addEventListener("keydown", (e) => { if (e.key === "Enter") go(); });
  toggle.addEventListener("click", () => {
    mode = mode === "login" ? "signup" : "login";
    submit.textContent = mode === "login" ? "登录" : "注册并登录";
    toggle.textContent = mode === "login" ? "没有账号?注册" : "已有账号?返回登录";
    errorBox.textContent = "";
  });

  app.append(
    el("div", { class: "auth" },
      el("h1", {}, "memo-lite"),
      el("p", { class: "hint" }, "轻量的备忘时间线"),
      el("div", { class: "field" }, userField),
      el("div", { class: "field" }, passField),
      errorBox,
      el("div", { class: "row" }, submit, toggle),
    )
  );
}

/** The longest edge an uploaded photo keeps before the browser re-encodes it. */
const IMAGE_EDGE_MAX = 1920;
const IMAGE_QUALITY = 0.82;
/** Below this an image is already small enough that re-encoding gains nothing. */
const IMAGE_SKIP_BYTES = 512 * 1024;

/** Scale factor for an image so its longest edge fits inside `max`. */
function imageScale(width, height, max = IMAGE_EDGE_MAX) {
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  const long = Math.max(w, h);
  if (!long || long <= max) return 1;
  return max / long;
}

/**
 * Shrinks a picked photo in the browser before it is sent.
 *
 * A modern phone photo is 3–8 MB and far larger than anything a note needs;
 * re-encoding to a 1920 px JPEG cuts the upload and the stored file by several
 * times. Anything the canvas cannot handle (SVG, a decode failure, an old
 * browser) is returned untouched rather than failing the attach action.
 */
async function compressImageFile(file) {
  if (!file || !/^image\/(jpeg|png|webp)$/i.test(file.type || "")) return file;
  if (typeof document === "undefined" || typeof createImageBitmap !== "function") {
    return file;
  }
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch (err) {
    return file;
  }
  try {
    const scale = imageScale(bitmap.width, bitmap.height);
    if (scale === 1 && file.size <= IMAGE_SKIP_BYTES) return file;
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext && canvas.getContext("2d");
    if (!context) return file;
    // JPEG has no alpha channel; painting white keeps a transparent PNG from
    // turning black when it is flattened.
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve) => {
      canvas.toBlob(resolve, "image/jpeg", IMAGE_QUALITY);
    });
    // Never accept a "compressed" file that came out larger than the original.
    return blob && blob.size < file.size ? blob : file;
  } catch (err) {
    return file;
  } finally {
    if (bitmap && typeof bitmap.close === "function") bitmap.close();
  }
}

function audioAttachment(name) {
  return /\.(mp3|m4a|ogg|wav)(?:[?#]|$)/i.test(name || "");
}

/**
 * Uploads one picked image as a raw body and splices the returned Markdown
 * image into the composer at the caret.
 *
 * Content-addressed and signed server-side, so re-inserting the same picture
 * reuses one stored file and the URL is the only thing that can read it. The
 * bytes go up as-is — no data URL, no base64 — which keeps a 5 MB photo from
 * becoming a 6.7 MB string.
 */
async function uploadImage(file) {
  if (!file) return;
  // Re-encode before showing the busy state: this is local work, and an image
  // that is still too big after compression is refused without a round trip.
  const upload = await compressImageFile(file);
  if (upload.size && upload.size > LIMITS.mediaMax) {
    state.composerError =
      "图片太大,最多 " + Math.round(LIMITS.mediaMax / 1024 / 1024) + "MB";
    render();
    return;
  }
  state.busy = true;
  state.composerError = "";
  render();
  try {
    const resp = await authorizedFetch("/api/media", {
      method: "POST",
      headers: { "content-type": upload.type || file.type || "application/octet-stream" },
      body: upload,
    });
    if (!resp.ok) {
      const data = await resp.json().catch(() => null);
      throw new Error(describeError(data && data.detail, resp.status));
    }
    const media = await resp.json();
    const url = media && typeof media.url === "string" ? media.url : "";
    if (!url) throw new Error("上传失败");
    insertImageMarkdown(url);
  } catch (err) {
    state.composerError = err.message;
  } finally {
    state.busy = false;
    render();
  }
}

/**
 * Uploads an ordinary file or an audio clip and inserts a Markdown link.
 *
 * The server stores it as an attachment, so opening the link downloads the
 * bytes instead of rendering them under the app's origin. The label keeps the
 * original filename, which the content-addressed stored name cannot.
 */
async function uploadAttachment(file) {
  if (!file) return;
  const kind = /^audio\//i.test(file.type || "") || audioAttachment(file.name) ? "audio" : "file";
  const max = kind === "audio" ? LIMITS.audioMax : LIMITS.fileMax;
  if (file.size && file.size > max) {
    state.composerError =
      (kind === "audio" ? "音频太大" : "文件太大") +
      ",最多 " +
      Math.round(max / 1024 / 1024) +
      "MB";
    render();
    return;
  }
  state.busy = true;
  state.composerError = "";
  render();
  try {
    const query =
      "?kind=" + kind + "&name=" + encodeURIComponent(file.name || "attachment");
    const resp = await authorizedFetch("/api/media" + query, {
      method: "POST",
      headers: { "content-type": file.type || "application/octet-stream" },
      body: file,
    });
    if (!resp.ok) {
      const data = await resp.json().catch(() => null);
      throw new Error(describeError(data && data.detail, resp.status));
    }
    const media = await resp.json();
    const url = media && typeof media.url === "string" ? media.url : "";
    if (!url) throw new Error("上传失败");
    insertAttachmentMarkdown(file.name || "附件", url, kind);
  } catch (err) {
    state.composerError = err.message;
  } finally {
    state.busy = false;
    render();
  }
}

/** Splices one block into the composer at the caret, on its own lines. */
function spliceComposerBlock(block) {
  if (!composerBox || typeof block !== "string" || !block) return;
  const value = composerBox.value;
  const at = Number.isFinite(composerBox.selectionStart)
    ? composerBox.selectionStart
    : value.length;
  const before = value.slice(0, at);
  const after = value.slice(at);
  const lead = before && !/\n$/.test(before) ? "\n" : "";
  const trail = after && !/^\n/.test(after) ? "\n" : "";
  composerBox.value = before + lead + block + trail + after;
  const caret = (before + lead + block + trail).length;
  if (composerBox.setSelectionRange) composerBox.setSelectionRange(caret, caret);
  if (composerBox.focus) composerBox.focus();
  if (!state.editingId) writeDraft(composerBox.value);
  updateCount();
  updateTagPreview();
}

/** Splices one Markdown image into the composer at the caret, on its own lines. */
function insertImageMarkdown(url) {
  if (typeof url !== "string" || !url) return;
  spliceComposerBlock(`![图片](${url})`);
}

/** Inserts a link block for an uploaded file or audio clip. */
function insertAttachmentMarkdown(name, url, kind) {
  if (typeof url !== "string" || !url) return;
  const mark = kind === "audio" || audioAttachment(name) ? "🎵" : "📎";
  // Brackets and newlines would end the Markdown label early; a '#' would be
  // read as a tag by the next save's extractor.
  const label =
    String(name || "")
      .replace(/[\[\]\r\n#]/g, " ")
      .trim()
      .slice(0, 80) || "附件";
  spliceComposerBlock(`[${mark} ${label}](${url})`);
}

async function submitMemo() {
  const content = composerBox.value.trim();
  if (state.busy) return;
  // Warn before the round trip, not after a generic 422.
  const problem = validateContent(content);
  if (problem) {
    state.composerError = problem;
    render();
    return;
  }
  // Body-extracted tags unioned with the manually typed ones: the same merge
  // the live preview shows, so the save never surprises the user.
  const tags = effectiveTags(content, state.manualTags);
  state.busy = true;
  state.composerError = "";
  render();
  try {
    const wasEditing = Boolean(state.editingId);
    let saved = null;
    if (wasEditing) {
      const editedId = state.editingId;
      saved = await api(`/api/memos/${editedId}`, {
        method: "PUT",
        body: JSON.stringify({ content, tags }),
      });
    } else {
      await api("/api/memos", { method: "POST", body: JSON.stringify({ content, tags }) });
    }
    // Saved either way, so the composer has nothing left to say. Leaving an
    // edit's text in the box would put the composer back into "write something
    // new" territory the moment editingId returned to 0, and the next tap on
    // save would post a duplicate of the memo that was only amended.
    composerBox.value = "";
    // Saved, so there is nothing left to restore on the next load.
    clearDraft();
    const wroteSomethingNew = !wasEditing;
    state.editingId = 0;
    if (wroteSomethingNew) {
      // A new memo sorts to the top, so the window has to start over rather
      // than stay wherever the user had paged to. refresh() is what rewinds
      // the cursor.
      await refresh();
    } else if (saved && saved.id) {
      // An edit changes no ordering, so the window stays exactly where it is.
      // Amending the one row in place is both cheaper and more correct than a
      // re-read: with a cursor window, reload() would ask for "the page below
      // the oldest row on screen", which is the *next* page — the user would
      // watch the rows they were reading get replaced by ones further down.
      const index = state.memos.findIndex((memo) => memo.id === saved.id);
      if (index !== -1) {
        // Patch the row in place, but drop it if the edit pushed it out of the
        // active filter — a memo that no longer wears the filtered tag or the
        // "#tag" in the search would otherwise linger under a filter it does not
        // answer. The cursor window is untouched either way.
        if (matchesFilter(saved)) state.memos[index] = saved;
        else state.memos.splice(index, 1);
      }
    } else {
      await reload();
    }
  } catch (err) {
    state.composerError = err.message;
  } finally {
    state.busy = false;
    render();
  }
}

/**
 * The composer holds one memo at a time, so moving the edit target onto another
 * row overwrites whatever was there. Text the user amended but has not saved is
 * the only thing that can be lost this way, and it is lost silently, so ask
 * first: keep editing what is on screen, or save it and then move.
 *
 * An untouched edit is not worth a dialog — there is nothing to lose — and
 * re-tapping the row already being edited is a no-op rather than a switch.
 */
async function startEdit(id) {
  const memo = state.memos.find((m) => m.id === id);
  if (!memo) return;
  if (state.editingId === id) return;
  if (state.editingId) {
    // The box is about to be overwritten, so anything typed into it that has
    // not been saved is lost at that instant. Whether that matters depends on
    // what is in it: the memo being amended verbatim holds nothing, while text
    // that differs is an amendment (or a half-written new memo) worth asking
    // about. The draft is left alone either way — 取消编辑 is what discards it.
    if (!amendmentsDirty()) {
      openEditorFor(memo);
      return;
    }
    if (!window.confirm("当前备忘有未保存的修改，切换到另一条会丢掉这些修改，确定吗？")) {
      return;
    }
  }
  openEditorFor(memo);
}

/** True when the composer differs from the memo it is amending. */
function amendmentsDirty() {
  if (!composerBox) return false;
  const memo = state.memos.find((m) => m.id === state.editingId);
  if (!memo) return false;
  return composerBox.value !== memo.content;
}

/** Puts `memo` in the composer and points the edit target at it. */
function openEditorFor(memo) {
  state.editingId = memo.id;
  state.composerError = "";
  // Seed the manual list from the server's tags: any tag the body does not
  // itself contain was added by hand (or by an earlier manual save), so it
  // belongs in the manual区 rather than being lost when the body is re-read.
  // The body's own extraction is left to extractTags() at save time.
  const bodyTags = extractTags(memo.content || "");
  const serverTags = Array.isArray(memo.tags) ? memo.tags : [];
  state.manualTags = serverTags.filter(
    (name) => typeof name === "string" && !bodyTags.includes(name.toLowerCase())
  );
  state.tagInput = "";
  if (composerTagInput) composerTagInput.value = "";
  // Assigned after render() so the persisting composer node exists.
  render();
  if (composerBox) {
    composerBox.value = memo.content;
    composerBox.focus();
    composerBox.scrollIntoView({ behavior: "smooth", block: "center" });
  }
}

/** Leaves edit mode; the composer keeps whatever is in it. */
function cancelEdit() {
  state.editingId = 0;
  state.composerError = "";
  // Leaving edit mode drops the manual tag list too: it belonged to the memo
  // being amended, and the composer is about to write something new.
  state.manualTags = [];
  state.tagInput = "";
  if (composerTagInput) composerTagInput.value = "";
  render();
  if (composerBox) {
    composerBox.value = "";
    clearDraft();
  }
}

function renderComposer() {
  // Built once: render() must never discard what the user is typing.
  if (!composerNode) {
    composerBox = el("textarea", { placeholder: "记点什么……支持 #标签" });
    // Restore an unsaved memo before anything can overwrite it.
    const draft = readDraft();
    if (draft) composerBox.value = draft;
    const save = el("button", { class: "btn primary" }, "保存");
    save.addEventListener("click", submitMemo);
    composerBox.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submitMemo();
      // Escape while editing an existing memo backs out, matching the
      // "取消编辑" button — a keyboard user should not have to reach for the
      // mouse to abandon an edit. It does nothing for a fresh note, which has
      // no server state to return to.
      else if (e.key === "Escape" && state.editingId) cancelEdit();
    });
    // Drafted on every keystroke, but only while writing something new: once
    // an edit starts, the composer mirrors server state instead. The live count
    // updates on every keystroke too, so the cap is visible before saving rather
    // than only as a 422 after.
    composerBox.addEventListener("input", () => {
      if (!state.editingId) writeDraft(composerBox.value);
      updateCount();
    });
    composerErrNode = el("div", { class: "err" });
    composerSave = save;
    // Persists across re-renders like the rest of the composer, so its
    // visibility is toggled rather than rebuilt.
    composerCancel = el("button", { class: "btn ghost" }, "取消编辑");
    composerCancel.addEventListener("click", cancelEdit);
    composerCount = el("span", {
      class: "composer-count",
      title: "字数",
    }, "");
    // The live tag preview sits under the box: it mirrors extractTags() on the
    // current text so the user sees the labels this note will get before saving.
    composerTags = el("div", { class: "composer-tags" });
    // The manual tag input sits under the preview: tags typed here are filed
    // with the memo even though the body never mentions them. Enter commits the
    // field into a chip; the chips below can be clicked away one at a time.
    composerTagInput = el("input", {
      class: "composer-taginput",
      type: "text",
      placeholder: "加标签（空格或 # 分隔）",
    });
    composerTagInput.addEventListener("input", () => {
      state.tagInput = composerTagInput.value;
      renderManualTags();
    });
    composerTagInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        commitTagInput();
      }
    });
    composerManualTags = el("div", { class: "composer-manual-tags" });
    composerHint = el("span", {
      style: "color:var(--muted);font-size:12px;margin-right:auto",
    }, "Ctrl/⌘ + Enter 保存");
    // The quick-tag strip sits above the box: one tap files the note under a tag
    // it already uses, at the caret, instead of retyping a near-miss.
    composerQuick = el("div", { class: "quick-tags" });
    renderQuickTags();
    // Attaching a picture: a hidden file input (the browser reads the bytes)
    // driven by a visible button. The upload is a raw body, so no form wrapper
    // or multipart encoding is involved.
    composerImageInput = el("input", {
      type: "file",
      accept: "image/png,image/jpeg,image/gif,image/webp",
      class: "file-pick",
    });
    composerImageInput.addEventListener("change", () => {
      const file = composerImageInput.files && composerImageInput.files[0];
      // Cleared right after reading so picking the same file twice in a row
      // still fires a change event.
      composerImageInput.value = "";
      if (file) uploadImage(file);
    });
    composerImage = el(
      "button",
      { class: "btn ghost", type: "button", title: "插入图片" },
      "图片"
    );
    composerImage.addEventListener("click", () => composerImageInput.click());
    // Ordinary files and audio ride the same upload route under an explicit
    // kind; the link the composer gains is a normal Markdown link, so it works
    // in both renderers and survives an export/import round trip.
    composerAttachInput = el("input", {
      type: "file",
      accept:
        ".pdf,.txt,.md,.csv,.json,.zip,.doc,.docx,.xls,.xlsx,.ppt,.pptx,audio/*",
      class: "file-pick",
    });
    composerAttachInput.addEventListener("change", () => {
      const file = composerAttachInput.files && composerAttachInput.files[0];
      composerAttachInput.value = "";
      if (file) uploadAttachment(file);
    });
    composerAttach = el(
      "button",
      { class: "btn ghost", type: "button", title: "插入文件或音频" },
      "附件"
    );
    composerAttach.addEventListener("click", () => composerAttachInput.click());
    composerNode = el("div", { class: "composer" },
      composerQuick,
      composerBox,
      composerTags,
      composerTagInput,
      composerManualTags,
      el("div", { class: "row", style: "margin-top:10px;justify-content:flex-end" },
        composerAttach, composerImage, composerCount, composerHint, composerErrNode, composerCancel, save));
  }
  composerSave.disabled = state.busy;
  composerImage.disabled = state.busy;
  composerAttach.disabled = state.busy;
  composerSave.textContent = state.editingId ? "保存修改" : "保存";
  composerCancel.hidden = !state.editingId;
  composerHint.textContent = state.editingId
    ? "正在编辑一条备忘"
    : "Ctrl/⌘ + Enter 保存";
  composerErrNode.textContent = state.composerError || "";
  updateCount();
  updateTagPreview();
  renderQuickTags();
  renderManualTags();
  return composerNode;
}

/**
 * (Re)builds the quick-tag strip from the account's current tags. Tapping a tag
 * splices "#tag" into the composer at the caret and refocuses the box, so the
 * note keeps its place rather than losing the cursor. Idempotent by
 * construction: insertTag() refuses to duplicate a tag the text already has.
 */
function renderQuickTags() {
  if (!composerQuick) return;
  composerQuick.textContent = "";
  const names = (state.tags || [])
    .map((t) => (t && typeof t.name === "string" ? t.name : ""))
    .filter(Boolean)
    .slice(0, 12);
  if (!names.length) {
    composerQuick.hidden = true;
    return;
  }
  composerQuick.hidden = false;
  const label = el("span", { class: "quick-tags-label" }, "快速标签");
  composerQuick.appendChild(label);
  for (const name of names) {
    const chip = el(
      "span",
      {
        class: "quick-tag",
        title: `插入 #${name}`,
        onclick: () => insertQuickTag(name),
      },
      `#${name}`
    );
    composerQuick.appendChild(chip);
  }
}

/** Inserts a tapped tag at the composer's caret and keeps the box focused. */
function insertQuickTag(name) {
  // A tapped quick tag joins the manual list rather than being written into the
  // body: the memo gains the label without the body gaining a "#tag" token the
  // user never typed. Mirrors the mini program's onTapQuickTagManual().
  const clean =
    typeof name === "string" ? name.replace(/^#+/, "").toLowerCase().slice(0, TAG_MAX) : "";
  if (!clean) return;
  if (!state.manualTags.includes(clean)) {
    state.manualTags.push(clean);
    if (state.manualTags.length > 20) state.manualTags = state.manualTags.slice(0, 20);
  }
  renderManualTags();
  updateTagPreview();
}

/** Commits the manual tag input field into the manual chip list. */
function commitTagInput() {
  if (!composerTagInput) return;
  const names = splitTagInput(composerTagInput.value);
  for (const name of names) {
    if (!state.manualTags.includes(name)) state.manualTags.push(name);
  }
  if (state.manualTags.length > 20) state.manualTags = state.manualTags.slice(0, 20);
  state.tagInput = "";
  composerTagInput.value = "";
  renderManualTags();
  updateTagPreview();
}

/** Redraws the manual tag chips; each chip removes its tag on click. */
function renderManualTags() {
  if (!composerManualTags) return;
  composerManualTags.textContent = "";
  const names = state.manualTags || [];
  if (!names.length) {
    composerManualTags.hidden = true;
    return;
  }
  composerManualTags.hidden = false;
  for (const name of names) {
    const chip = el(
      "span",
      {
        class: "composer-tag-manual",
        title: "点击移除 #" + name,
        onclick: () => removeManualTag(name),
      },
      "#" + name + " ×"
    );
    composerManualTags.appendChild(chip);
  }
}

/** Removes one manual tag by name. */
function removeManualTag(name) {
  state.manualTags = (state.manualTags || []).filter((t) => t !== name);
  renderManualTags();
  updateTagPreview();
}

/**
 * Keeps the composer's live character count in step with the box and the server
 * cap. The count is muted while there is room and turns amber past it, so an
 * over-long memo is visible before the save that would be refused.
 */
function updateCount() {
  if (!composerCount || !composerBox) return;
  const length = composerBox.value.length;
  composerCount.textContent = length + " / " + LIMITS.content + " 字";
  // Set via classList when the platform has it; fall back to className so a
  // minimal DOM stub (or an older WebView without classList) still updates.
  const over = length > LIMITS.content;
  if (composerCount.classList && composerCount.classList.toggle) {
    composerCount.classList.toggle("over", over);
  } else {
    composerCount.className = over ? "composer-count over" : "composer-count";
  }
}

/**
 * Mirrors extractTags() over the composer's current text into a live preview,
 * so the labels a memo will be filed under are visible while typing. Hidden
 * when there is nothing to show, so a note without tags adds no empty row.
 */
function updateTagPreview() {
  if (!composerTags || !composerBox) return;
  // The preview shows the union of body-extracted and manually typed tags, so
  // what the user sees is exactly what effectiveTags() will submit.
  const names = effectiveTags(composerBox.value, state.manualTags);
  composerTags.textContent = "";
  if (!names.length) {
    composerTags.hidden = true;
    return;
  }
  composerTags.hidden = false;
  composerTags.appendChild(el("span", { class: "composer-tags-label" }, "标签"));
  for (const name of names) {
    composerTags.appendChild(el("span", { class: "composer-tag" }, `#${name}`));
  }
}

/**
 * Opens the revision history panel for one memo. The earlier versions are read
 * on demand: only a memo the user is looking back at pays for the extra request.
 */
async function openHistory(id) {
  state.history = { memoId: id, revisions: [], busy: true };
  render();
  try {
    const revisions = await api(`/api/memos/${id}/revisions`);
    state.history = { memoId: id, revisions: Array.isArray(revisions) ? revisions : [], busy: false };
  } catch (err) {
    state.history = { memoId: id, revisions: [], busy: false };
    state.error = err.message;
  }
  render();
}

/** Closes the revision history panel. */
function closeHistory() {
  state.history = { memoId: 0, revisions: [], busy: false };
  render();
}

/**
 * Restores the memo to one earlier version and refreshes both the panel and the
 * list. The server snapshots the current state first, so this is reversible.
 */
async function restoreRevision(id, revisionId) {
  state.history.busy = true;
  render();
  try {
    // The server returns the memo as it now stands, so the row on screen can be
    // patched in place with its restored content and tags rather than reloading
    // the whole list. A reload would rewind the paging window to the first page
    // and drop every row the user had paged through to see this memo.
    const memo = await api(`/api/memos/${id}/restore/${revisionId}`, { method: "POST" });
    await openHistory(id);
    applyRestore(memo);
    render();
  } catch (err) {
    state.history.busy = false;
    state.error = err.message;
    render();
  }
}

/**
 * Puts a restored memo back into the list where it already is, re-checking the
 * active tag filter. A restore can change the tags as much as the text, so the
 * row is dropped when its new tags no longer answer the filter rather than left
 * under a tag it no longer wears. The window and cursor are untouched either way.
 */
function applyRestore(memo) {
  if (!memo || typeof memo.id !== "number") return;
  const index = state.memos.findIndex((row) => row.id === memo.id);
  if (index === -1) return;
  // A restore can change the tags as much as the text, so the row is dropped
  // when its new state no longer answers the *whole* filter — the active tag and
  // any "#tag" in the search — not just the tag rail.
  if (matchesFilter(memo)) {
    state.memos[index] = {
      ...state.memos[index],
      content: memo.content,
      tags: Array.isArray(memo.tags) ? memo.tags : [],
      updated_at: memo.updated_at || "",
    };
  } else {
    state.memos.splice(index, 1);
  }
}

// Body rendering. Content is stored as plain text and shown as plain text, but
// a bare URL is a thing the reader wants to open, so it becomes a link — the
// one bit of "rendering" Memos does to a memo. It is built from DOM nodes, not
// an HTML string, so a memo that contains "<script>" or a "javascript:" URL
// stays inert text; nothing here can execute what the author typed.
const URL_PATTERN = /\bhttps?:\/\/[^\s<>"']+/gi;

/**
 * A memo longer than this is shown collapsed, mirroring the mini program so a
 * single long note does not dominate a page of the list on either end. The
 * threshold is generous — a short note is never truncated.
 */
const COLLAPSE_MAX = 200;

/**
 * Shortens a long memo for display, cutting on a line or word boundary so the
 * preview does not end mid-sentence when it can be avoided. Returns
 * { text, truncated }. The web mirror of the mini program's collapseText().
 */
function collapseText(value, max) {
  const text = typeof value === "string" ? value : "";
  const limit = Number.isFinite(max) ? max : COLLAPSE_MAX;
  if (text.length <= limit) return { text, truncated: false };
  let cut = text.slice(0, limit);
  const newline = cut.lastIndexOf("\n");
  if (newline > limit * 0.6) cut = cut.slice(0, newline);
  else {
    const space = cut.lastIndexOf(" ");
    if (space > limit * 0.6) cut = cut.slice(0, space);
  }
  return { text: cut.replace(/\s+$/, "") + "…", truncated: true };
}

/**
 * Replaces Markdown image syntax with a short placeholder. The collapsed
 * preview is plain text, so a raw "![图片](/api/media/...)" would read as URL
 * noise; the expanded body renders the picture itself.
 */
function stripImages(text) {
  const value = typeof text === "string" ? text : "";
  return value.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, "🖼 图片");
}

function renderBody(text) {
  const value = text == null ? "" : String(text);
  const nodes = [];
  let lastIndex = 0;
  let match;
  URL_PATTERN.lastIndex = 0;
  while ((match = URL_PATTERN.exec(value)) !== null) {
    // Trailing punctuation is prose, not part of the address: "see x.com."
    // links to x.com, and a closing ")" or "," belongs to the sentence.
    let url = match[0];
    let end = match.index + url.length;
    while (/[.,;:!?"'）】，。；：！？]$/.test(url)) {
      url = url.slice(0, -1);
      end -= 1;
    }
    if (match.index > lastIndex) {
      nodes.push(document.createTextNode(value.slice(lastIndex, match.index)));
    }
    nodes.push(
      el("a", {
        class: "memo-link",
        href: url,
        target: "_blank",
        rel: "noopener noreferrer",
      }, url)
    );
    lastIndex = end;
  }
  if (lastIndex < value.length) nodes.push(document.createTextNode(value.slice(lastIndex)));
  // A memo with no URL is the whole body unchanged, exactly the old text node.
  if (nodes.length === 0 || (nodes.length === 1 && nodes[0].nodeType === 3)) return nodes[0] || document.createTextNode("");
  const wrap = document.createElement("span");
  wrap.className = "memo-body";
  for (const node of nodes) wrap.append(node);
  return wrap;
}

/**
 * Renders a memo body through a small Markdown subset, building DOM nodes only.
 *
 * The web mirror of the mini program's utils/md.js: ATX headings, fenced code,
 * blockquotes, unordered/ordered lists, rules, paragraphs, and inline
 * bold/italic/code/links. Nothing is ever parsed from an HTML string — every
 * run is a createTextNode and every element is createElement — and the only
 * attributes set are inert ones (a validated http(s) href), so a memo holding
 * "<script>" or "javascript:" stays text.
 *
 * A body with no Markdown in it is handed to renderBody() unchanged, so a
 * plain note keeps rendering as exactly the text node (or links) it always was.
 */
function renderMarkdownBody(text) {
  const value = text == null ? "" : String(text);
  const hasBlock = /^(#{1,6}\s|```|>\s?|[-+*]\s+|\d+[.)]\s+|-{3,}$|\*{3,}$|_{3,}$)/m.test(value);
  const hasInline = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|!\[[^\]\n]*\]\([^)\s]+\)|\[[^\]\n]*\]\((?:https?:\/\/|\/api\/media\/)[^\s)]+\))/.test(
    value
  );
  if (!hasBlock && !hasInline) return renderBody(value);

  // Caps mirror the mini program: a pathological note must not be able to
  // freeze the renderer while the list is being built.
  const NODE_MAX = 200;
  const TEXT_MAX = 2000;
  const FENCE_MAX = 200;

  /** Inline patterns, tried in this order at every position. */
  const inlinePatterns = [
    { kind: "code", pattern: /`([^`\n]+)`/ },
    // The image marker must be tried before the link marker: "![a](u)" also
    // contains "[a](u)", and the earliest match (the "!" one) wins.
    { kind: "image", pattern: /!\[([^\]\n]*)\]\(([^)\s]+)\)/ },
    { kind: "link", pattern: /\[([^\]\n]*)\]\(((?:https?:\/\/|\/api\/media\/)[^\s)]+)\)/ },
    { kind: "url", pattern: /https?:\/\/[^\s<>"'`]+/ },
    { kind: "bold", pattern: /\*\*([^*\s][^*]*?)\*\*/ },
    { kind: "italic", pattern: /\*([^*\s][^*]*?)\*/ },
  ];

  /** Patterns that are not emphasis; used inside a bold/italic span. */
  const EMPHASIS_START = 4;

  /** An attachment may only be shown from a web URL or the app's media route. */
  const safeImageSrc = (src) =>
    /^https?:\/\//i.test(src) || /^\/api\/media\//.test(src);

  const link = (href, label) =>
    el(
      "a",
      { class: "memo-link", href, target: "_blank", rel: "noopener noreferrer" },
      label
    );

  /**
   * Splits one inline run into DOM nodes. `emphasis=false` is used inside a
   * bold/italic span so its own markers are never re-read as new emphasis.
   */
  function inlineRuns(source, emphasis) {
    const withEmphasis = emphasis !== false;
    const patterns = withEmphasis
      ? inlinePatterns
      : inlinePatterns.slice(0, EMPHASIS_START);
    const nodes = [];
    const push = (node) => {
      if (nodes.length < NODE_MAX) nodes.push(node);
    };
    let rest = typeof source === "string" ? source : "";
    let guard = 0;
    while (rest.length && guard < NODE_MAX) {
      guard += 1;
      let pick = null;
      for (const entry of patterns) {
        const match = entry.pattern.exec(rest);
        if (match && (!pick || match.index < pick.index)) {
          pick = { kind: entry.kind, index: match.index, length: match[0].length, match };
        }
      }
      if (!pick) {
        push(document.createTextNode(rest.slice(0, TEXT_MAX)));
        break;
      }
      if (pick.index > 0) {
        push(document.createTextNode(rest.slice(0, pick.index).slice(0, TEXT_MAX)));
      }
      const m = pick.match;
      if (pick.kind === "code") {
        push(el("code", { class: "md-code" }, m[1].slice(0, TEXT_MAX)));
      } else if (pick.kind === "image") {
        const src = m[2];
        if (safeImageSrc(src)) {
          // No innerHTML anywhere: the src is set as an attribute and the alt
          // as a text-ish attribute, so a crafted alt can never become markup.
          push(
            el("img", {
              class: "memo-img",
              src,
              alt: m[1] || "图片",
              loading: "lazy",
            })
          );
        } else {
          push(document.createTextNode(m[0].slice(0, TEXT_MAX)));
        }
      } else if (pick.kind === "link") {
        // Only an http(s) destination becomes an href; a "javascript:" label
        // stays literal text rather than an executable link.
        if (/^https?:\/\//i.test(m[2]) || /^\/api\/media\//.test(m[2])) {
          push(link(m[2], m[1] || m[2]));
        }
        else push(document.createTextNode(m[0].slice(0, TEXT_MAX)));
      } else if (pick.kind === "url") {
        const raw = m[0];
        // Trailing punctuation is prose, not part of the address.
        const href = raw.replace(/[.,;:!?"'）】，。；：！？]+$/, "");
        push(link(href, href));
        const tail = raw.slice(href.length);
        if (tail) push(document.createTextNode(tail));
      } else if (pick.kind === "bold") {
        push(el("strong", {}, ...inlineRuns(m[1].slice(0, TEXT_MAX), false)));
      } else {
        push(el("em", {}, ...inlineRuns(m[1].slice(0, TEXT_MAX), false)));
      }
      rest = rest.slice(pick.index + pick.length);
    }
    return nodes;
  }

  const blocks = [];
  // A single budget bounds the whole tree, not just the block count: one <ul>
  // with thousands of <li> is one block, so a per-block cap alone would not
  // bound the work.
  let used = 0;
  const pushBlock = (node) => {
    if (used < NODE_MAX) {
      blocks.push(node);
      used += 1;
    }
  };
  const lines = value.replace(/\r\n/g, "\n").split("\n");
  let i = 0;
  while (i < lines.length && used < NODE_MAX) {
    const line = lines[i].trim();

    // Fenced code: consume until the closing fence or the document end.
    if (/^```(.*)$/.test(line)) {
      const body = [];
      i += 1;
      while (i < lines.length && body.length < FENCE_MAX) {
        if (/^```/.test(lines[i].trim())) {
          i += 1;
          break;
        }
        body.push(lines[i]);
        i += 1;
      }
      pushBlock(el("pre", { class: "md-pre" }, el("code", {}, body.join("\n"))));
      continue;
    }

    if (!line) {
      i += 1;
      continue;
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(line)) {
      pushBlock(el("hr", { class: "md-hr" }));
      i += 1;
      continue;
    }

    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      const level = Math.min(heading[1].length, 6);
      pushBlock(el("h" + level, { class: "md-h" }, ...inlineRuns(heading[2])));
      i += 1;
      continue;
    }

    if (/^>\s?/.test(line)) {
      const parts = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        parts.push(lines[i].trim().replace(/^>\s?/, ""));
        i += 1;
      }
      pushBlock(el("blockquote", { class: "md-quote" }, ...inlineRuns(parts.join(" "))));
      continue;
    }

    const unordered = /^([-+*])\s+(.+)$/.exec(line);
    const ordered = /^(\d+)[.)]\s+(.+)$/.exec(line);
    if (unordered || ordered) {
      const orderedFlag = Boolean(ordered);
      const list = el(orderedFlag ? "ol" : "ul", { class: orderedFlag ? "md-ol" : "md-ul" });
      // Reserve the list block itself, then spend the rest of the budget on
      // items; the (possibly truncated) list is always appended.
      used += 1;
      while (i < lines.length && used < NODE_MAX) {
        const current = lines[i].trim();
        const item = orderedFlag
          ? /^(\d+)[.)]\s+(.+)$/.exec(current)
          : /^([-+*])\s+(.+)$/.exec(current);
        if (!item) break;
        list.append(el("li", {}, ...inlineRuns(item[2])));
        used += 1;
        i += 1;
      }
      blocks.push(list);
      continue;
    }

    // Paragraph: consecutive non-blank, non-special lines, joined with a space.
    const parts = [];
    while (i < lines.length) {
      const current = lines[i].trim();
      if (
        !current ||
        /^```/.test(current) ||
        /^#{1,6}\s/.test(current) ||
        /^>\s?/.test(current) ||
        /^([-+*])\s+/.test(current) ||
        /^\d+[.)]\s+/.test(current) ||
        /^(-{3,}|\*{3,}|_{3,})$/.test(current)
      ) {
        break;
      }
      parts.push(current);
      i += 1;
    }
    if (parts.length) pushBlock(el("p", { class: "md-p" }, ...inlineRuns(parts.join(" "))));
    else i += 1; // Defensive: never stall on an unparseable line.
  }

  const wrap = el("div", { class: "memo-md" });
  for (const node of blocks) wrap.append(node);
  return wrap;
}

function renderMemo(memo) {
  const tags = el("div", { class: "tags" },
    ...memo.tags.map((name) => {
      // A tag on a memo filters by it, the same gesture as the tag rail above;
      // tapping the active one clears the filter. Long-press (touch) and
      // right-click (mouse) both open the rename prompt.
      const chip = el("span", {
        class: `tag${state.activeTag === name ? " active" : ""}`,
        title: `按 #${name} 筛选,长按/右键重命名`,
        onclick: () => {
          if (tagClicksBlocked()) return;
          filterByTag(name);
        },
        oncontextmenu: (e) => {
          if (e && e.preventDefault) e.preventDefault();
          renameTagFlow(name);
        },
      }, `#${name}`);
      bindLongPress(chip, () => renameTagFlow(name));
      return chip;
    }));
  const edit = el("button", { class: "btn ghost", title: "编辑" }, "编辑");
  edit.addEventListener("click", () => startEdit(memo.id));
  const history = el("button", { class: "btn ghost", title: "历史" }, "历史");
  history.addEventListener("click", () => {
    // Tapping the same memo's entry again closes it, matching the toggle in the
    // mini program so both front ends answer the gesture the same way.
    if (state.history.memoId === memo.id) closeHistory();
    else openHistory(memo.id);
  });
  const pin = el(
    "button",
    { class: "btn ghost", title: memo.pinned ? "取消置顶" : "置顶" },
    memo.pinned ? "📌 已置顶" : "置顶"
  );
  pin.addEventListener("click", async () => {
    const next = !memo.pinned;
    // Optimistic: flip the flag so the pin feels instant, then roll back if the
    // server refuses rather than leaving the UI claiming a state it does not have.
    memo.pinned = next;
    render();
    try {
      await api(`/api/memos/${memo.id}`, {
        method: "PUT",
        body: JSON.stringify({ pinned: next }),
      });
    } catch (err) {
      memo.pinned = !next;
      state.error = err.message;
      render();
    }
  });
  const remove = el("button", { class: "btn ghost", title: "删除" }, "删除");
  remove.addEventListener("click", () => {
    state.pendingDelete = memo.id;
    render();
  });
  // Copy is a parity action the mini program already offers: the point of a
  // note is to be pasted somewhere, so one tap should lift it to the clipboard
  // rather than a manual select-and-copy. It never re-renders — the list is
  // unchanged, only the clipboard.
  const copy = el("button", { class: "btn ghost", title: "复制" }, "复制");
  copy.addEventListener("click", () => copyMemo(memo.content));
  const footerRight = el("div", { class: "row tight" },
    el("span", {}, formatTime(memo.created_at)),
    isEdited(memo)
      ? el("span", { class: "edited-mark", title: "已编辑过" }, "· 已编辑")
      : null,
    state.pendingDelete === memo.id
      ? el("div", { class: "row tight" },
          el("span", { class: "confirm-q" }, "删除?"),
          el("button", {
            class: "btn danger sm",
            onclick: async () => {
              const id = memo.id;
              state.pendingDelete = null;
              try {
                await api(`/api/memos/${id}`, { method: "DELETE" });
              } catch (err) {
                // A delete that did not happen leaves the row where it is, so
                // the list must not be reloaded: reload() rewinds the window to
                // the first page, which would drop every row the user had paged
                // to, and the reason would survive only in a state field the
                // next render buries.
                state.error = err.message;
                render();
                return;
              }
              // The row is gone, so take it out of the list the user is reading.
              // Re-syncing from the top would be a regression, not a fix:
              // someone three pages down would lose every row they had paged to
              // and be dropped back on page one to delete one more memo.
              //
              // The cursor names the oldest row on screen, so a row removed above
              // it leaves the window exactly where it was. Nothing is read to
              // fill the gap: pulling up a whole extra page would make a delete
              // jump the list by a screenful, and the next natural scroll reads
              // exactly the page that follows.
              const index = state.memos.findIndex((row) => row.id === id);
              if (index === -1) {
                await refresh();
              } else {
                state.memos.splice(index, 1);
                render();
              }
            },
          }, "确认"),
          el("button", {
            class: "btn ghost sm",
            onclick: () => { state.pendingDelete = null; render(); },
          }, "取消"))
      : remove);
  const panel = state.history.memoId === memo.id ? renderHistory() : null;
  // A long memo is shown collapsed unless the user opened it, so one 20000-char
  // note does not dominate the page — the same rule the mini program applies.
  // The collapsed preview is text, so an image marker shows as a placeholder
  // rather than a raw signed URL; the full render shows the picture itself.
  const collapsed = collapseText(stripImages(memo.content));
  const expanded = Boolean(state.expanded[memo.id]);
  const showFull = !collapsed.truncated || expanded;
  const expandToggle = collapsed.truncated
    ? el("button", {
        class: "btn ghost sm expand-toggle",
        onclick: () => {
          state.expanded[memo.id] = !state.expanded[memo.id];
          render();
        },
      }, expanded ? "收起" : "展开")
    : null;
  return el("article", { class: memo.pinned ? "memo pinned" : "memo" },
    el("div", { class: "body" },
      memo.pinned ? el("span", { class: "pin-mark" }, "📌") : null,
      // The full body is rendered as the Markdown subset; the collapsed preview
      // stays plain text, because half a heading or list is noise, not a preview.
      showFull ? renderMarkdownBody(memo.content) : renderBody(collapsed.text),
      expandToggle),
    el("footer", {},
      el("div", { class: "row tight" }, tags, pin, edit, history, copy),
      footerRight),
    panel);
}

/**
 * The revision history panel, or null when it is closed. Rendered inside the
 * article the panel belongs to so the versions sit right under the memo they
 * rewind. Each row offers a restore; the current version is not in the list,
 * only the earlier ones that were displaced by later edits.
 */
function renderHistory() {
  const h = state.history;
  if (!h.memoId) return null;
  const close = el("button", { class: "btn ghost sm", onclick: closeHistory }, "收起");
  const head = el("div", { class: "history-head" },
    el("span", { class: "history-title" }, "历史版本"), close);
  if (h.busy) {
    return el("div", { class: "history" }, head,
      el("div", { class: "history-empty" }, "正在读取历史…"));
  }
  if (!h.revisions.length) {
    return el("div", { class: "history" }, head,
      el("div", { class: "history-empty" }, "这条备忘还没有历史版本。"));
  }
  return el("div", { class: "history" }, head,
    ...h.revisions.map((rev) =>
      el("div", { class: "history-row" },
        el("div", { class: "history-time", title: rev.saved_at }, formatTime(rev.saved_at)),
        el("div", { class: "history-body" }, rev.content),
        rev.tags && rev.tags.length
          ? el("div", { class: "history-tags" },
              ...rev.tags.map((t) => el("span", { class: "history-tag" }, `#${t}`)))
          : null,
        el("div", { class: "row tight" },
          el("button", {
            class: "btn ghost sm",
            disabled: h.busy ? "disabled" : null,
            onclick: () => restoreRevision(h.memoId, rev.id),
          }, "恢复")))));
}

function renderMain() {
  // Built once and reused, exactly like the composer: the search is debounced,
  // so state.query lags the field by 300ms. Rebuilding it from state.query on
  // every repaint wiped whatever the user was mid-way through typing, because
  // the debounce had not written it yet.
  if (!searchNode) {
    searchNode = el("input", {
      placeholder: "搜索备忘或 #标签…",
      value: state.query,
      class: "grow",
      oninput: (e) => {
        // Show the clear button the moment there is text, before the debounce
        // fires a refresh — otherwise it lags a few hundred ms behind typing.
        if (searchClearNode) searchClearNode.hidden = !e.target.value;
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => {
          state.query = e.target.value;
          refresh();
        }, 300);
      },
    });
    // A one-tap way to clear the field, mirroring the mini program's inline
    // 清除: without it, clearing a search that is already showing results means
    // selecting the text and deleting it, and the empty-state 清除筛选 is only
    // reachable once the list is empty. Shown only while there is something to
    // clear, so an empty field carries no dead control.
    searchClearNode = el("button", {
      class: "search-clear",
      title: "清除搜索",
      type: "button",
      onclick: () => {
        clearTimeout(searchTimer);
        searchTimer = null;
        searchNode.value = "";
        state.query = "";
        searchClearNode.hidden = true;
        refresh();
      },
    }, "清除");
  }
  // The clear button lives inside a positioned wrapper so it can sit at the
  // field's right edge without pushing the input around.
  const search = el("div", { class: "search-field" }, searchNode, searchClearNode);
  searchClearNode.hidden = !searchNode.value;

  /**
   * Choosing a tag reloads at once, so a search debounce still waiting on the
   * old keystrokes has to be dropped: firing it afterwards would ask for a
   * combination of query and tag the user never selected together.
   */
  function pickTag(name) {
    filterByTag(name);
  }

  const tagRow = state.tags.length
    ? el("div", { class: "tagline" },
        el("span", { class: `tag${state.activeTag ? "" : " active"}`,
          onclick: () => {
            if (tagClicksBlocked()) return;
            pickTag("");
          } }, "全部"),
        ...state.tags.map((t) => {
          const chip = el("span", { class: `tag${state.activeTag === t.name ? " active" : ""}`,
            title: `按 #${t.name} 筛选,长按/右键重命名`,
            onclick: () => {
              if (tagClicksBlocked()) return;
              pickTag(t.name);
            },
            oncontextmenu: (e) => {
              if (e && e.preventDefault) e.preventDefault();
              renameTagFlow(t.name);
            } },
            `#${t.name} ${t.count}`);
          bindLongPress(chip, () => renameTagFlow(t.name));
          return chip;
        }))
    : null;

  const importBtn = el("button", { class: "btn ghost" }, "导入");
  // A hidden <input type=file> rather than a prompt: the browser can read the
  // backup straight off disk, which is how the file was written in the first
  // place. Paste-into-a-textbox would be a step backwards from the export.
  const importFile = el("input", {
    type: "file",
    accept: "application/json,.json,application/zip,.zip",
    class: "file-pick",
  });
  importFile.addEventListener("change", () => {
    const file = importFile.files && importFile.files[0];
    // Cleared right after reading so picking the same file twice in a row still
    // fires a change event, the way a picker has to behave.
    importFile.value = "";
    if (file) readBackup(file);
  });
  importBtn.addEventListener("click", () => importFile.click());
  importBtn.disabled = state.busy;

  /** Reads a picked backup file and puts it back, reporting what happened. */
  function readBackup(file) {
    importBtn.disabled = true;
    // A disabled button stays disabled while the file is read, or a second pick
    // could start a second import of the same file.
    const task = isZipBackup(file)
      ? runImportZip(file)
      : importFileText(file).then(runImport);
    return task
      .catch((err) => {
        state.importNote = { text: err.message, ok: false };
        render();
      })
      .then(() => {
        importBtn.disabled = false;
      });
  }

  const logout = el("button", { class: "btn ghost" }, "退出");
  logout.addEventListener("click", async () => {
    try { await api("/api/logout", { method: "POST" }); } catch { /* ignore */ }
    setToken("");
  });

  // Toggles the colour scheme. With no saved choice it follows the OS; the
  // first tap pins the opposite of what is showing now, so the button always
  // does the visible thing the reader expects.
  const themeBtn = el(
    "button",
    { class: "btn ghost", title: "切换深色/浅色", onclick: () => setTheme(isDark() ? "light" : "dark") },
    isDark() ? "☀" : "🌙"
  );

  /**
   * Downloads the account as one JSON file.
   *
   * The browser can write a file, so a backup here is a real file rather than
   * a clipboard copy: the point of an export is to end up somewhere safe, and
   * a paste buffer is one accidental copy away from being gone.
   */
  const exportBtn = el("button", { class: "btn ghost" }, "导出");
  exportBtn.addEventListener("click", async () => {
    exportBtn.disabled = true;
    try {
      const body = await api("/api/export");
      const blob = new Blob([JSON.stringify(body, null, 2)], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const link = el("a", { href: url, download: "memo-lite-backup.json" });
      link.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      state.error = err.message;
      render();
    } finally {
      exportBtn.disabled = false;
    }
  });

  /**
   * Downloads the ZIP backup: the same JSON document plus every image, audio
   * clip and file its memos reference. The plain export stays available for
   * importing; this one is for moving an installation without hand-copying the
   * media directory.
   */
  const backupBtn = el(
    "button",
    { class: "btn ghost", title: "导出含图片/附件的 ZIP" },
    "完整备份"
  );
  backupBtn.addEventListener("click", async () => {
    backupBtn.disabled = true;
    try {
      const resp = await authorizedFetch("/api/export?include_media=true");
      if (!resp.ok) {
        const data = await resp.json().catch(() => null);
        throw new Error(describeError(data && data.detail, resp.status));
      }
      const blob = await resp.blob();
      const url = URL.createObjectURL(blob);
      const link = el("a", { href: url, download: "memo-lite-backup.zip" });
      link.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      state.error = err.message;
      render();
    } finally {
      backupBtn.disabled = false;
    }
  });

  /**
   * Removes media no memo on this installation references. Confirmed first:
   * the files are content-addressed and unlinked from the notes that used
   * them, so a mistaken sweep is not undoable.
   */
  const cleanupBtn = el(
    "button",
    { class: "btn ghost", title: "清理未被引用的图片/附件" },
    "清理"
  );
  cleanupBtn.addEventListener("click", async () => {
    if (typeof confirm === "function" && !confirm("清理没有被任何备忘引用的图片/附件?")) {
      return;
    }
    cleanupBtn.disabled = true;
    try {
      const result = await api("/api/media/cleanup", { method: "POST" });
      const removed = result && Number(result.removed) ? Number(result.removed) : 0;
      state.importNote = {
        text: removed ? `已清理 ${removed} 个未引用文件` : "没有可清理的文件",
        ok: true,
      };
    } catch (err) {
      state.importNote = { text: err.message, ok: false };
    } finally {
      cleanupBtn.disabled = false;
      render();
    }
  });

  // Pinned memos lead the list. The server already returns them first, but a
  // pin toggled here is applied optimistically to the row in place, so the order
  // is derived at render time to match the mini program's pinned section rather
  // than waiting for a round trip that would drop the window. Stable sort keeps
  // the chronological order within each half.
  const ordered = state.memos
    .filter((memo) => memo.pinned)
    .concat(state.memos.filter((memo) => !memo.pinned));
  // While paging forward the existing rows stay put; only the very first load
  // (an empty list) shows a spinner, or every page would blank the screen.
  const list = state.memos.length
    ? el("div", {}, ...ordered.map(renderMemo), renderMore())
    : state.busy
      ? el("div", { class: "spin" }, "加载中…")
      : el(
          "div",
          { class: "empty" },
          emptyMessage(),
          // An empty search has to offer a way back out, or the user is stuck
          // looking at a blank page with no obvious next step.
          state.error
            ? renderFirstLoadError()
            : state.query.trim() || state.activeTag
              ? el("button", { class: "btn ghost", onclick: clearFilters }, "清除筛选")
              : null
        );

  /**
   * The rows past the first page are otherwise unreachable: the server caps a
   * page, so without this the oldest memos simply never appear.
   */
  function renderMore() {
    if (!state.hasMore) return null;
    return el("div", { class: "more" },
      el("button", {
        class: "btn",
        disabled: state.busy ? "disabled" : null,
        onclick: loadMore,
      }, state.busy ? "加载中…" : "加载更多"));
  }

  /**
   * A failed load with nothing on screen has to offer the same way back as a
   * failed page append does. Without this control the only recourse is reloading
   * the whole page, which also throws away whatever the composer was holding.
   */
  /**
   * The way back after a first load that never arrived. The message itself is
   * not repeated: emptyMessage() already returns state.error, so printing it
   * again here stacked the same sentence twice.
   */
  function renderFirstLoadError() {
    return el("div", { class: "err with-action" },
      el("button", {
        class: "btn ghost sm",
        disabled: state.busy ? "disabled" : null,
        onclick: reload,
      }, "重试"));
  }

  function clearFilters() {
    // A search that has not fired yet must not fire after the filters it was
    // typing toward have been cleared: the request would describe a query the
    // page no longer answers to.
    clearTimeout(searchTimer);
    searchTimer = null;
    state.query = "";
    state.activeTag = "";
    search.value = "";
    if (searchClearNode) searchClearNode.hidden = true;
    refresh();
  }

  /**
   * The import outcome, until dismissed. It sits above the list rather than in
   * a toast because it is the answer to a deliberate act, and a toast that
   * vanishes before the list repaints leaves the user guessing.
   */
  function renderImportNote() {
    if (!state.importNote) return null;
    // A refusal is red; "imported 3" is the opposite of a problem and must not
    // be painted as one.
    return el("div", { class: state.importNote.ok ? "note with-action" : "err with-action" },
      state.importNote.text,
      el("button", { class: "btn ghost sm", onclick: dismissImportNote }, "知道了"));
  }

  /** "Nothing yet" and "nothing matched" call for different words. */
  function emptyMessage() {
    if (state.error) return state.error;
    const searching = state.query.trim() || state.activeTag;
    if (searching) return "没找到匹配的备忘,换个词或清除筛选";
    return "还没有备忘,写下第一条吧";
  }

  app.append(
    el("header", { class: "bar" },
      el("h1", {}, "memo-lite"),
      el("div", { class: "row tight" },
        el("span", { class: "who" }, state.user ? state.user.username : ""),
        themeBtn,
        exportBtn,
        backupBtn,
        cleanupBtn,
        importBtn,
        logout)),
    el("div", { class: "wrap" },
      renderComposer(),
      el("div", { class: "field" }, search),
      tagRow,
      renderImportNote(),
      state.error && state.memos.length
        ? el("div", { class: "err with-action" },
            state.error,
            // A failed load leaves the rows on screen, so the natural next move
            // is to ask again — but "again" depends on where the window stopped.
            // A page that failed to append left hasMore true and the cursor
            // where it was, so the retry is the same append. A failure that
            // never set hasMore (the very first page) would make loadMore() a
            // no-op, so that case re-reads the window instead.
            el("button", {
              class: "btn ghost sm",
              onclick: () => (state.hasMore ? loadMore() : reload()),
            }, "重试"))
        : null,
      list),
    el("button", { class: "fab", title: "写备忘",
      onclick: () => {
        // The plus button means "write something new", so it must not leave the
        // composer silently bound to the memo being edited.
        if (state.editingId) cancelEdit();
        const box = document.querySelector(".composer textarea");
        if (box) { box.focus(); box.scrollIntoView({ behavior: "smooth" }); }
      } }, "+"),
  );
}

function render() {
  app.replaceChildren();
  if (!state.token) renderAuth();
  else renderMain();
}

async function boot() {
  // Set the saved colour scheme before the first paint so a reader who chose
  // dark does not see a white flash. Runs unconditionally, even when signed
  // out, because the login screen is themed too.
  applyTheme(readTheme());
  // Runs first and never blocks: the composer needs the real cap, and a
  // server that is slow or old must still leave the page usable.
  syncLimits();
  if (!state.token) { render(); return; }
  try {
    state.user = await api("/api/me");
    await refresh();
  } catch (err) {
    // Only a dead session may sign the user out. api() has already cleared the
    // token for a 401, so anything arriving here is a network or server fault,
    // and setToken("") would throw away the draft the composer is holding.
    if (!state.token) {
      render();
    } else {
      state.error = err.message;
      render();
    }
  }
}

boot();
