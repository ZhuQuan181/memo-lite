/**
 * Network layer. Every call returns a Promise resolving to parsed JSON and
 * rejects with an Error carrying a user-presentable message.
 */

const app = () => getApp();

/**
 * Storage keys live here rather than beside their first user, because more
 * than one module needs them: the editor writes the draft and the app drops
 * it on sign-out. Two copies of a literal could drift into a leak.
 */
const STORAGE_KEYS = {
  token: "memo_lite_token",
  baseUrl: "memo_lite_base",
  draft: "memo_lite_draft",
  theme: "memo_lite_theme",
};

function buildUrl(path) {
  const base = app().globalData.baseUrl;
  if (!base) throw new Error("请先在设置里填写服务器地址");
  return base + path;
}

/**
 * The API answers in English; the user should not have to read English.
 * Known details map to Chinese, anything unknown still passes through so a
 * new server message is never silently swallowed.
 */
const MESSAGES = {
  "not authenticated": "登录状态已失效,请重新登录",
  "invalid credentials": "用户名或密码不正确",
  "username required": "请填写用户名",
  "username already taken": "这个用户名已经有人用了",
  "memo not found": "这条备忘已不存在",
  "too many login attempts": "尝试次数太多,请稍后再试",
  // A restore can name a revision that has since been displaced or never
  // existed; without a mapping the raw English leaks into the UI. Mirrors the
  // web front end's KNOWN_MESSAGES so both ends word it the same way.
  "revision not found": "这条历史版本已不存在",
  // A rename can name a tag this account never carries; without a mapping the
  // raw English leaks into the UI. Mirrors the web front end's KNOWN_MESSAGES.
  "tag not found": "没有找到这个标签",
  "tag unchanged": "新旧标签名相同",
  "tag required": "标签名不能为空",
  // Media upload/serve failures, worded the same as the web front end.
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

/**
 * Server-side validation limits. These mirror the pydantic models and are
 * used as the fallback when /api/health has not been reached yet; syncLimits()
 * replaces content.max with whatever the running server actually enforces.
 */
const LIMITS = {
  password: { min: 6, max: 256 },
  username: { max: 64 },
  content: { max: 20000 },
  tag: 24,
  // How many memos one backup may hold; /api/health replaces it, and a server
  // that does not advertise one leaves this default.
  import: { max: 100000 },
  // The largest page the server will hand out. /api/health replaces it, and a
  // server that does not advertise one leaves this default. A client that asks
  // for more is silently handed less, so it has to know the ceiling or it cannot
  // tell a capped page from the end of the list.
  page: { max: 200 },
  // The largest attachment one upload may carry, per kind; /api/health
  // replaces these with the running server's caps.
  media: {
    max: 5 * 1024 * 1024,
    audioMax: 20 * 1024 * 1024,
    fileMax: 20 * 1024 * 1024,
  },
};

/**
 * Pulls the authoritative caps from the server. Called opportunistically from
 * the login screen: a server that does not advertise limits (an older build)
 * leaves LIMITS at its defaults rather than breaking login.
 */
function syncLimits(info) {
  const limits = info && info.limits;
  if (!limits || typeof limits !== "object") return false;
  const contentMax = Number(limits.content_max);
  if (Number.isFinite(contentMax) && contentMax > 0) {
    LIMITS.content.max = contentMax;
  }
  const importMax = Number(limits.import_max);
  if (Number.isFinite(importMax) && importMax > 0) {
    LIMITS.import.max = importMax;
  }
  const pageMax = Number(limits.page_max);
  if (Number.isFinite(pageMax) && pageMax > 0) {
    LIMITS.page.max = pageMax;
  }
  const mediaMax = Number(limits.media_max);
  if (Number.isFinite(mediaMax) && mediaMax > 0) {
    LIMITS.media.max = mediaMax;
  }
  const audioMax = Number(limits.audio_max);
  if (Number.isFinite(audioMax) && audioMax > 0) {
    LIMITS.media.audioMax = audioMax;
  }
  const fileMax = Number(limits.file_max);
  if (Number.isFinite(fileMax) && fileMax > 0) {
    LIMITS.media.fileMax = fileMax;
  }
  return true;
}

/**
 * The page size to ask for, never more than the server will hand out.
 *
 * Asking for more than PAGE_MAX is not an error — the server clamps it — but the
 * clamping is invisible from here, and a client that believes it received the
 * page it asked for reads a short answer as "this is the end" and stops paging.
 */
function pageSize(wanted) {
  const size = Number(wanted);
  if (!Number.isFinite(size) || size <= 0) return 20;
  return Math.min(size, LIMITS.page.max);
}

/**
 * Checks input before a round trip, so a typo costs one keystroke instead of
 * one failed request. Returns a Chinese message, or "" when the input is fine.
 */
function validateCredentials(username, password) {
  const name = String(username || "").trim();
  const secret = String(password || "");
  if (!name) return "请填写用户名";
  if (name.length > LIMITS.username.max) {
    return "用户名最多 " + LIMITS.username.max + " 个字";
  }
  if (!secret) return "请填写密码";
  if (secret.length < LIMITS.password.min) {
    return "密码至少 " + LIMITS.password.min + " 位";
  }
  if (secret.length > LIMITS.password.max) {
    return "密码最多 " + LIMITS.password.max + " 位";
  }
  return "";
}

/** Same idea for a memo: reject locally what the server would reject. */
function validateMemo(content, tags) {
  const text = String(content || "").trim();
  if (!text) return "写点什么再保存";
  if (text.length > LIMITS.content.max) {
    return "内容最多 " + LIMITS.content.max + " 字";
  }
  for (const tag of tags || []) {
    if (String(tag).length > LIMITS.tag) {
      return "标签最多 " + LIMITS.tag + " 个字";
    }
  }
  return "";
}

/**
 * Shared with the web front end. Both render the same API errors, and the
 * wording must not drift between them.
 *
 * Order matters: a detail string is a message the server chose to phrase for
 * the user, so it outranks the generic per-status text. A validation failure
 * arrives as a list of {loc, msg} objects, which would otherwise render as
 * "[object Object]".
 */
function describeError(detail, statusCode, known) {
  if (typeof detail === "string" && known && known[detail]) return known[detail];
  if (Array.isArray(detail)) return "请检查填写的内容";
  if (typeof detail === "string" && detail) return detail;
  if (statusCode === 401) return "登录状态已失效,请重新登录";
  if (statusCode === 404) return "没有找到相关内容";
  if (statusCode === 409) return "这个用户名已经有人用了";
  if (statusCode === 422) return "请检查填写的内容";
  if (statusCode === 429) return "尝试次数太多,请稍后再试";
  if (statusCode >= 500) return "服务器出错了,请稍后再试";
  return "请求失败";
}

function translate(detail, statusCode) {
  return describeError(detail, statusCode, MESSAGES);
}

function request(path, options = {}) {
  const { method = "GET", data, silent401 = false } = options;
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = buildUrl(path);
    } catch (err) {
      reject(err);
      return;
    }
    const header = { "content-type": "application/json" };
    const token = app().globalData.token;
    if (token) header.authorization = "Bearer " + token;

    wx.request({
      url,
      method,
      data,
      header,
      timeout: 15000,
      success(res) {
        // A 401 means the session died. Re-launching to the login gate is the
        // right move for a page, but a background call (identity refresh) must
        // not yank the user out from under a half-read list.
        if (res.statusCode === 401) {
          // A 401 during login means the credentials were wrong; say so.
          // Only an expired session should force the user back to the gate.
          const message = translate(res.data && res.data.detail, 401);
          if (!silent401) {
            // Expired, not signed out. setToken("") is the sign-out path and it
            // drops the draft — the one thing on screen the user cannot retype.
            // A draft left behind is still owned by the account that wrote it,
            // so it is only ever shown back to that account.
            app().revokeSession();
            wx.showToast({ title: "登录已过期", icon: "none" });
            wx.reLaunch({ url: "/pages/login/index" });
          }
          reject(new Error(message));
          return;
        }
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(res.data);
          return;
        }
        reject(new Error(translate(res.data && res.data.detail, res.statusCode)));
      },
      fail(err) {
        // Distinguish "took too long" from "cannot reach the host": the first
        // is worth retrying, the second means the address is wrong.
        const raw = err && err.errMsg ? String(err.errMsg) : "";
        if (/timeout/i.test(raw)) {
          reject(new Error("请求超时,请检查网络或稍后重试"));
          return;
        }
        reject(new Error("网络不可用,请检查服务器地址"));
      },
    });
  });
}

function login(username, password) {
  return request("/api/login", {
    method: "POST",
    data: { username, password },
    silent401: true,
  });
}

function signup(username, password) {
  return request("/api/signup", {
    method: "POST",
    data: { username, password },
    silent401: true,
  });
}

function listMemos(params = {}) {
  const query = [];
  if (params.q) query.push("q=" + encodeURIComponent(params.q));
  if (params.tag) query.push("tag=" + encodeURIComponent(params.tag));
  if (params.limit) query.push("limit=" + params.limit);
  // The cursor is the id of the oldest memo already on screen; the server reads
  // it as "everything below this". Preferred over offset because a memo written
  // while the list is being read no longer shifts the next page by a row.
  if (params.cursor) query.push("cursor=" + params.cursor);
  const suffix = query.length ? "?" + query.join("&") : "";
  return request("/api/memos" + suffix);
}

function createMemo(content, tags) {
  return request("/api/memos", { method: "POST", data: { content, tags } });
}

function updateMemo(id, content, tags) {
  return request("/api/memos/" + id, { method: "PUT", data: { content, tags } });
}

/** Pins or unpins one memo. Only the pin is sent, so content and tags survive. */
function setMemoPinned(id, pinned) {
  return request("/api/memos/" + id, { method: "PUT", data: { pinned: !!pinned } });
}

function getMemo(id) {
  return request("/api/memos/" + id);
}

/** The earlier versions of one memo, newest first. */
function listRevisions(id) {
  return request("/api/memos/" + id + "/revisions");
}

/** Puts a memo back to one of its earlier versions. */
function restoreRevision(id, revisionId) {
  return request("/api/memos/" + id + "/restore/" + revisionId, { method: "POST" });
}

function removeMemo(id) {
  return request("/api/memos/" + id, { method: "DELETE" });
}

function listTags() {
  return request("/api/tags");
}

/**
 * Renames one tag, or merges it into another. Both names are canonicalized
 * server-side; this only sends what the user typed.
 */
function renameTag(from, to) {
  return request("/api/tags/rename", { method: "POST", data: { from, to } });
}

/**
 * Sends bytes to a JSON endpoint that takes a raw body (media upload, ZIP
 * restore). A raw body keeps the server free of a multipart dependency; the
 * caller supplies the content type.
 */
function sendRaw(path, data, contentType, timeout) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = buildUrl(path);
    } catch (err) {
      reject(err);
      return;
    }
    const header = { "content-type": contentType };
    const token = app().globalData.token;
    if (token) header.authorization = "Bearer " + token;
    wx.request({
      url,
      method: "POST",
      data,
      header,
      timeout: timeout || 30000,
      success(res) {
        if (res.statusCode === 401) {
          app().revokeSession();
          wx.showToast({ title: "登录已过期", icon: "none" });
          wx.reLaunch({ url: "/pages/login/index" });
          reject(new Error("登录状态已失效,请重新登录"));
          return;
        }
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(res.data);
          return;
        }
        reject(new Error(translate(res.data && res.data.detail, res.statusCode)));
      },
      fail(err) {
        const raw = err && err.errMsg ? String(err.errMsg) : "";
        if (/timeout/i.test(raw)) {
          reject(new Error("请求超时,请检查网络或稍后重试"));
          return;
        }
        reject(new Error("网络不可用,请检查服务器地址"));
      },
    });
  });
}

/**
 * Uploads one image as a raw body (the same bytes read off disk) and resolves
 * to the server's {url, name, size, content_type}. The server sniffs the type
 * from the bytes, so the content type below is only a transport hint.
 */
function uploadMedia(data, options) {
  const opts = options || {};
  const params = [];
  if (opts.kind) params.push("kind=" + encodeURIComponent(opts.kind));
  if (opts.name) params.push("name=" + encodeURIComponent(opts.name));
  const path = "/api/media" + (params.length ? "?" + params.join("&") : "");
  return sendRaw(path, data, "application/octet-stream", 30000);
}

/**
 * Restores a ZIP exported with `include_media=true`. The server rewrites the
 * media signatures, so the restored notes work on this installation even
 * though its HMAC key differs from the one that wrote the backup.
 */
function importZip(data) {
  return sendRaw("/api/import/zip", data, "application/zip", 120000);
}

/**
 * Deletes media no memo on the server references. The server sweeps the whole
 * installation (media is content-addressed), so this is maintenance, not a
 * per-account delete.
 */
function cleanupMedia() {
  return request("/api/media/cleanup", { method: "POST" });
}

function me() {
  return request("/api/me");
}

/** Revokes the token server-side as well as clearing it locally. */
function logout() {
  return request("/api/logout", { method: "POST" }).catch(() => null);
}

function ping() {
  return request("/api/health");
}

/**
 * Every memo this account owns, as one document.
 *
 * A backup is only useful if it can be written down somewhere, and the
 * miniprogram has no filesystem: the only thing that leaves the device is the
 * clipboard. This returns the JSON string so the caller can copy it verbatim.
 */
function exportMemos() {
  return request("/api/export").then((body) => JSON.stringify(body, null, 2));
}

/**
 * Puts a backup file back.
 *
 * The paste box is the only way text gets into a miniprogram, so the caller
 * hands over the JSON string the export produced and this parses it. A file
 * that is not JSON, or not the shape of a backup, is rejected here rather than
 * sent to the server to fail on.
 */
function importMemos(text) {
  let body;
  try {
    body = JSON.parse(String(text || ""));
  } catch (err) {
    return Promise.reject(new Error("这不是有效的备份文件"));
  }
  if (!body || !Array.isArray(body.memos)) {
    return Promise.reject(new Error("这不是有效的备份文件"));
  }
  // Checked here too, so a file that is plainly too big is refused before it is
  // uploaded: the server would answer 422 either way, but only this way does the
  // user learn it without waiting for megabytes to cross the network.
  if (body.memos.length > LIMITS.import.max) {
    return Promise.reject(
      new Error("备份文件太大,最多 " + LIMITS.import.max + " 条")
    );
  }
  return request("/api/import", { method: "POST", data: { memos: body.memos } });
}

module.exports = {
  request,
  login,
  signup,
  listMemos,
  createMemo,
  updateMemo,
  setMemoPinned,
  getMemo,
  listRevisions,
  restoreRevision,
  removeMemo,
  listTags,
  renameTag,
  uploadMedia,
  importZip,
  cleanupMedia,
  me,
  logout,
  ping,
  exportMemos,
  importMemos,
  syncLimits,
  pageSize,
  validateCredentials,
  validateMemo,
  translate,
  describeError,
  LIMITS,
  STORAGE_KEYS,
};
