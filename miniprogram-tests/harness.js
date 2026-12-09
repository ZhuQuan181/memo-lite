/**
 * Minimal wx + App/Page runtime so page logic runs under node:test.
 *
 * The WeChat DevTools are not available on Linux, and the render-oriented
 * simulators assume them anyway. These tests target the page logic and the
 * network layer, so this harness is hand-rolled and deliberately has no
 * dependencies: it just records what the page asks the platform to do.
 *
 * WXML itself is covered by the structural assertions in binding.test.js.
 */

const path = require("node:path");
const Module = require("node:module");

const MP_ROOT = path.join(__dirname, "..", "miniprogram");

/**
 * Mirrors miniprogram/utils/api.js::STORAGE_KEYS. A test that wants to assert
 * on stored state has to use the same names the app does.
 */
const { STORAGE_KEYS } = require("../miniprogram/utils/api.js");

function makeStorage() {
  const store = new Map();
  return {
    getStorageSync: (key) => (store.has(key) ? store.get(key) : ""),
    setStorageSync: (key, value) => store.set(key, value),
    removeStorageSync: (key) => store.delete(key),
    _dump: () => Object.fromEntries(store),
  };
}

/**
 * @param {object} opts
 * @param {Function} opts.handler  (url, options) => Promise<{data, statusCode}>
 */
function createWx(opts = {}) {
  const handler = opts.handler || (async () => ({ statusCode: 200, data: {} }));
  const calls = {
    request: [],
    toast: [],
    modal: [],
    navigate: [],
    clipboard: [],
    storage: makeStorage(),
    navColor: [],
    actionSheet: [],
    chooseMedia: [],
    chooseMessageFile: [],
    readFile: [],
    compressImage: [],
    downloadFile: [],
    openDocument: [],
    shareFileMessage: [],
    audio: [],
    audioContexts: [],
    loading: [],
  };

  const wx = {
    request(options) {
      calls.request.push(options);
      Promise.resolve()
        .then(() => handler(options.url, options))
        .then((result) => {
          if (result.throw) options.fail && options.fail(result.throw);
          else {
            options.success && options.success({
              statusCode: result.statusCode === undefined ? 200 : result.statusCode,
              data: result.data,
            });
          }
        })
        .catch((err) => options.fail && options.fail(err));
    },
    showToast: (o) => calls.toast.push(o),
    // The tag rail's long-press menu goes through showActionSheet; recorded so
    // a test can assert which tap the page offers and drive one. The harness
    // answers with a chosen index, or with the first item when none is set.
    showActionSheet: (o) => {
      calls.actionSheet.push(o);
      const chosen = opts.__actionIndex !== undefined ? opts.__actionIndex : 0;
      if (chosen !== null && chosen >= 0) {
        o.success && o.success({ tapIndex: chosen });
      } else {
        o.fail && o.fail({ errMsg: "showActionSheet:fail cancel" });
      }
      o.complete && o.complete({});
    },
    showModal: (o) => {
      calls.modal.push(o);
      const confirm =
        o.__confirm !== undefined
          ? o.__confirm
          : opts.__confirm !== undefined
            ? opts.__confirm
            : true;
      // An editable dialog carries the text back, so a test that drives one has
      // to be able to say what was pasted into it.
      const answer = { confirm };
      // The whole point of an editable dialog is the text that came back, so a
      // test drives it by handing the value in up front.
      if (opts.__content !== undefined) answer.content = opts.__content;
      o.success && o.success(answer);
      o.complete && o.complete(answer);
    },
    reLaunch: (o) => calls.navigate.push({ type: "reLaunch", url: o.url }),
    navigateBack: () => calls.navigate.push({ type: "back", url: "" }),
    navigateTo: (o) => calls.navigate.push({ type: "navigateTo", url: o.url }),
    stopPullDownRefresh: () => {},
    setClipboardData: (o) => {
      calls.clipboard.push(o.data);
      o.success && o.success();
    },
    // The native bar is retinted by app.applyThemeUi; recorded so a theme test
    // can assert the bar actually follows the scheme.
    setNavigationBarColor: (o) => {
      calls.navColor.push(o);
      o.success && o.success();
    },
    // Image picking. A test hands the chosen file in through createWx options so
    // the page's success/failure branches can be driven without a device.
    chooseMedia: (o) => {
      calls.chooseMedia.push(o);
      if (!opts.__image) {
        o.fail && o.fail({ errMsg: "chooseMedia:fail cancel" });
        return;
      }
      const file = {
        tempFilePath: opts.__image.path,
        size: opts.__image.size || 0,
      };
      o.success && o.success({ tempFiles: [file], type: "image" });
      o.complete && o.complete({});
    },
    // Ordinary file/audio picking from a chat.
    chooseMessageFile: (o) => {
      calls.chooseMessageFile.push(o);
      if (!opts.__file) {
        o.fail && o.fail({ errMsg: "chooseMessageFile:fail cancel" });
        return;
      }
      o.success && o.success({ tempFiles: [opts.__file] });
      o.complete && o.complete({});
    },
    // Image compression is optional on the platform; the harness answers with
    // a distinct path so a test can prove the compressed copy was what got read.
    compressImage: (o) => {
      calls.compressImage.push(o);
      if (opts.__compressFail) {
        o.fail && o.fail({ errMsg: "compressImage:fail" });
        return;
      }
      o.success && o.success({ tempFilePath: opts.__compressedPath || o.src });
      o.complete && o.complete({});
    },
    downloadFile: (o) => {
      calls.downloadFile.push(o);
      const download = opts.__download || {};
      if (download.fail) {
        o.fail && o.fail({ errMsg: "downloadFile:fail" });
        return;
      }
      o.success &&
        o.success({
          statusCode: download.statusCode === undefined ? 200 : download.statusCode,
          tempFilePath: download.tempFilePath || "/tmp/downloaded.bin",
        });
      o.complete && o.complete({});
    },
    openDocument: (o) => {
      calls.openDocument.push(o);
      if (opts.__openDocumentFail) {
        o.fail && o.fail({ errMsg: "openDocument:fail" });
        return;
      }
      o.success && o.success({});
      o.complete && o.complete({});
    },
    // Sharing a downloaded archive to a chat is how a miniprogram gets a file
    // off the device; the harness records what was offered.
    shareFileMessage: (o) => {
      calls.shareFileMessage.push(o);
      if (opts.__shareFail) {
        o.fail && o.fail({ errMsg: "shareFileMessage:fail" });
        o.complete && o.complete({});
        return;
      }
      o.success && o.success({});
      o.complete && o.complete({});
    },
    createInnerAudioContext: () => {
      const handlers = {};
      const audio = {
        src: "",
        duration: Number(opts.__audioDuration || 0),
        currentTime: 0,
        play() {
          calls.audio.push({ action: "play", src: audio.src });
          handlers.play && handlers.play();
        },
        pause() {
          calls.audio.push({ action: "pause", src: audio.src });
          handlers.pause && handlers.pause();
        },
        stop() {
          calls.audio.push({ action: "stop", src: audio.src });
          handlers.stop && handlers.stop();
        },
        seek(seconds) {
          audio.currentTime = seconds;
          calls.audio.push({ action: "seek", src: audio.src, seconds });
        },
        destroy() { calls.audio.push({ action: "destroy", src: audio.src }); },
        onError(fn) { handlers.error = fn; },
        onPlay(fn) { handlers.play = fn; },
        onPause(fn) { handlers.pause = fn; },
        onStop(fn) { handlers.stop = fn; },
        onEnded(fn) { handlers.ended = fn; },
        onTimeUpdate(fn) { handlers.timeUpdate = fn; },
        onCanplay(fn) { handlers.canplay = fn; },
        _emit(name) { handlers[name] && handlers[name](); },
      };
      calls.audioContexts.push(audio);
      return audio;
    },
    showLoading: (o) => calls.loading.push({ type: "show", title: o && o.title }),
    hideLoading: () => calls.loading.push({ type: "hide" }),
    getFileSystemManager: () => ({
      readFile: (o) => {
        calls.readFile.push(o);
        if (opts.__imageReadFail) {
          o.fail && o.fail({ errMsg: "readFile:fail" });
          return;
        }
        const bytes = opts.__imageContent || new Uint8Array([0x89, 0x50, 0x4e, 0x47]).buffer;
        o.success && o.success({ data: bytes });
        o.complete && o.complete({});
      },
    }),
    getStorageSync: calls.storage.getStorageSync,
    setStorageSync: calls.storage.setStorageSync,
    removeStorageSync: calls.storage.removeStorageSync,
  };

  return { wx, calls };
}

/**
 * Evaluates the real miniprogram/app.js against a wx stub and returns the App
 * object it registered. Used so page tests run against the same sign-out
 * behaviour the shipping app has.
 */
function loadApp(wx) {
  const appPath = path.join(MP_ROOT, "app.js");
  const captured = {};
  const source = require("node:fs").readFileSync(appPath, "utf8");
  const localRequire = (id) => {
    if (!id.startsWith(".")) throw new Error("unexpected bare require: " + id);
    const resolved = path.resolve(path.dirname(appPath), id);
    delete require.cache[resolved];
    return require(resolved);
  };
  // eslint-disable-next-line no-new-func
  const fn = new Function(
    "wx", "getApp", "App", "require", "module", "exports", source
  );
  fn(wx, () => captured, (o) => Object.assign(captured, o), localRequire,
    { exports: {} }, {});
  return captured;
}

/**
 * @param {object} opts
 * @param {object} [opts.app]  An app object from a previous loadPage(). Passing
 *   one reuses it, which is what the runtime does: onShow only re-runs, the
 *   App body does not, so globalData survives. A fresh app every time would
 *   silently lose the signed-in identity between page loads.
 */
function loadPage(pageFile, { wx, onShow = true, onLoad = false, app = null, channel = null } = {}) {
  // Run the real App({...}) rather than a hand-rolled stand-in: the sign-out
  // path clears storage, and a stub that forgets that would hide the leak.
  // On a re-entry the real App body is skipped, so globalData carries over.
  const instance = app || loadApp(wx);

  const captured = {};

  // utils/api.js reads the wx globals at call time, so publish them for this
  // harness run and drop them again afterwards.
  globalThis.wx = wx;
  globalThis.getApp = () => instance;

  const pagePath = path.join(MP_ROOT, pageFile);
  const source = require("node:fs").readFileSync(pagePath, "utf8");
  const localRequire = (id) => {
    if (!id.startsWith(".")) throw new Error("unexpected bare require: " + id);
    const resolved = path.resolve(path.dirname(pagePath), id);
    delete require.cache[resolved];
    return require(resolved);
  };

  const fn = new Function(
    "wx", "getApp", "App", "Page", "require", "module", "exports",
    "setTimeout", "clearTimeout", "console",
    source
  );
  fn(
    wx, () => instance, (o) => Object.assign(instance, o), (o) => Object.assign(captured, o),
    localRequire, { exports: {} }, {}, setTimeout, clearTimeout, console
  );

  // Wire setData so the page behaves like the real thing.
  captured.setData = function (patch) {
    Object.assign(captured.data, patch);
  };
  captured.data = captured.data || {};

  // A page opened with navigateTo can talk back to whoever opened it. The real
  // runtime hands it an event channel; tests hand one in so the round trip is
  // exercised instead of skipped by a missing method.
  if (!captured.getOpenerEventChannel) {
    const pending = channel || { listeners: {}, on() {}, emit() {} };
    captured.getOpenerEventChannel = () => pending;
  }

  if (onLoad && typeof captured.onLoad === "function") captured.onLoad();

  return { page: captured, app: instance, calls: null };
}

/**
 * An event channel a test can listen on, standing in for the one WeChat builds
 * between an opener page and a page opened by navigateTo.
 */
function createChannel() {
  const listeners = {};
  return {
    on(name, fn) {
      (listeners[name] = listeners[name] || []).push(fn);
    },
    emit(name, payload) {
      (listeners[name] || []).forEach((fn) => fn(payload));
    },
    _listeners: listeners,
  };
}

module.exports = { createWx, loadPage, createChannel, MP_ROOT };
