const {
  createMemo,
  updateMemo,
  getMemo,
  validateMemo,
  listRevisions,
  restoreRevision,
  listTags,
  uploadMedia,
  LIMITS,
  STORAGE_KEYS,
} = require("../../utils/api");
const { extractTags, formatTime, insertBlock } = require("../../utils/format");

/**
 * The stored draft, or null. A draft is one person's text, so it carries its
 * author; the editor only restores it for that same person.
 */
function readDraft() {
  const draft = wx.getStorageSync(STORAGE_KEYS.draft);
  if (!draft || typeof draft.content !== "string") return null;
  return draft;
}

/**
 * True when the draft on disk belongs to `user`, and the draft is removed
 * otherwise. Clearing on a mismatch is safe: the only way a draft can be
 * orphaned is that its author is already gone from this device.
 */
function claimDraft(user) {
  const draft = readDraft();
  if (!draft) return true;
  const owner = typeof draft.user === "string" ? draft.user : "";
  // A draft with no author recorded — written by an older build — can never be
  // attributed, so it goes. The web front end made the same call for the same
  // reason, and the two must not disagree about who gets to see a private note.
  if (owner && owner === (user || "")) return true;
  wx.removeStorageSync(STORAGE_KEYS.draft);
  return false;
}

/**
 * Re-encodes a picked photo before it is uploaded. Phones produce 3–8 MB
 * images that are far larger than a note needs; wx.compressImage cuts them to
 * a fraction without leaving the device. A runtime without the API, or a
 * compression failure, keeps the original file.
 */
function compressPickedImage(filePath, done) {
  if (typeof wx.compressImage !== "function") {
    done(filePath);
    return;
  }
  wx.compressImage({
    src: filePath,
    quality: 80,
    success: (res) => done((res && res.tempFilePath) || filePath),
    fail: () => done(filePath),
  });
}

/** A filename is a link label: brackets/newlines break Markdown, '#' becomes a tag. */
function safeAttachmentLabel(name) {
  return (
    String(name || "")
      .replace(/[\[\]\r\n#]/g, " ")
      .trim()
      .slice(0, 80) || "附件"
  );
}

Page({
  data: {
    content: "",
    tags: [],
    busy: false,
    loading: false,
    error: "",
    count: 0,
    /** Server cap, shown live so an over-long memo is visible before saving. */
    limit: LIMITS.content.max,
    over: false,
    /** Set when the editor was opened on an existing memo. */
    memoId: 0,
    /** When true the editor shows the revision history panel. */
    history: false,
    /** Earlier versions of the memo, newest first, while the panel is open. */
    revisions: [],
    /** True while a revision is being fetched or restored. */
    historyBusy: false,
    /** The account's existing tags, offered one tap away as #tag chips. */
    quickTags: [],
    /**
     * Tags the user typed by hand into the tag field, on top of the ones
     * extracted from the body. Empty most of the time; the saved memo wears
     * the union of these and the extracted ones.
     */
    manualTags: [],
    /** The raw text of the tag field, before it is split into manualTags. */
    tagInput: "",
    /**
     * The caret offset, bound to the textarea's `cursor` so a tag tapped from
     * the quick bar lands where the user is typing. Updated on every keystroke
     * and after an insertion.
     */
    caret: -1,
    /** "light" or "dark"; bound to the root's data-theme so tokens retint. */
    theme: "light",
  },

  onLoad(query) {
    // The editor is reachable straight from a notification or a deep link, so it
    // cannot assume the timeline set the scheme: it reads it from the app here.
    const app = getApp();
    const theme = app.getTheme();
    this.setData({ theme });
    app.applyThemeUi(theme);
    this.applyQuery(query);
  },

  applyQuery(query) {
    // LIMITS may already have been synced from /api/health on the login screen.
    this.setData({ limit: LIMITS.content.max });
    this.loadQuickTags();
    const id = query && query.id ? Number(query.id) : 0;
    if (id) {
      this.loadExisting(id);
      return;
    }
    this.restoreDraft();
  },

  /**
   * Every path that replaces the textarea contents goes through here, so the
   * count and the over-cap flag cannot disagree with what is on screen.
   */
  applyContent(content, extra) {
    const text = typeof content === "string" ? content : "";
    this.setData(
      Object.assign(
        {
          content: text,
          tags: extractTags(text),
          count: text.length,
          over: text.length > this.data.limit,
        },
        extra || {}
      )
    );
  },

  /**
   * The tags this memo will actually be saved with: the ones extracted from the
   * body, plus any the user typed by hand, deduplicated. The server caps a memo
   * at twenty tags, so the union is capped the same way.
   */
  effectiveTags() {
    const fromText = extractTags(this.data.content);
    const manual = this.data.manualTags;
    const union = fromText.slice();
    for (const tag of manual) {
      if (union.indexOf(tag) === -1) union.push(tag);
    }
    return union.slice(0, 20);
  },

  /**
   * Splits the tag field into canonical tag names. A '#' is a separator and a
   * space is a separator, so "work todo" or "#work #todo" both yield the two
   * tags. Empty pieces are dropped, and the server's twenty-tag cap is applied.
   */
  splitTagInput(raw) {
    const text = typeof raw === "string" ? raw : "";
    const found = [];
    for (const piece of text.split(/[\s,#]+/)) {
      const name = piece.replace(/^#+/, "").trim().toLowerCase().slice(0, 24);
      if (name && found.indexOf(name) === -1) found.push(name);
    }
    return found.slice(0, 20);
  },

  /** Called on every keystroke in the tag field. */
  onTagInput(event) {
    const value = event && event.detail ? String(event.detail.value || "") : "";
    this.setData({ tagInput: value, manualTags: this.splitTagInput(value) });
  },

  /** One tap files the note under a tag it already uses, without retyping. */
  onTapQuickTagManual(event) {
    const tag = event && event.currentTarget ? event.currentTarget.dataset.tag : "";
    if (!tag) return;
    const manual = this.data.manualTags.slice();
    if (manual.indexOf(tag) === -1) manual.push(tag);
    // Keep the field in step with the chips so the next keystroke does not drop
    // the tapped tag: the field is rebuilt from the manual list.
    this.setData({ manualTags: manual.slice(0, 20), tagInput: manual.join(" ") });
  },

  /**
   * Reads the account's existing tags once, so the bar above the keyboard can
   * file a note under a label it already uses instead of retyping it. A failure
   * here is not worth an error screen: the bar is a convenience, and a plain
   * "#tag" typed by hand still works, so the bar simply stays empty.
   */
  loadQuickTags() {
    listTags()
      .then((tags) => {
        const names = Array.isArray(tags)
          ? tags.map((t) => (t && typeof t.name === "string" ? t.name : "")).filter(Boolean)
          : [];
        this.setData({ quickTags: names.slice(0, 12) });
      })
      .catch(() => {
        /* convenience only; leave the bar empty */
      });
  },

  /**
   * Offers the stored draft back, but only once the account it belongs to is
   * known.
   *
   * The token is restored at launch and the name that goes with it arrives from
   * /api/me, so globalData.user is null for as long as that round trip takes.
   * Opening the editor during the window used to stamp the draft with an empty
   * author, and claimDraft() then deleted it for not matching — destroying the
   * one thing on screen the user cannot retype, for want of a name that was
   * already on its way.
   */
  restoreDraft() {
    if (this.memoId) return;
    const app = getApp();
    const user = app.globalData.user;
    // An unknown author is not an empty one. Wait for the answer instead of
    // acting on an absence that says nothing about who wrote the text.
    if (typeof user !== "string") {
      app.whenIdentity((name) => this.claimFor(name));
      return;
    }
    this.claimFor(user);
  },

  /**
   * Takes the draft out of storage for `user`, or drops it as somebody else's.
   * Idempotent: the first name to arrive wins, so a late second one cannot
   * re-home text that has already been put on screen.
   */
  claimFor(user) {
    if (this.memoId) return;
    if (this.draftUser === user) return;
    this.draftUser = user;
    // Text typed before the name arrived was stamped with nobody's owner, so it
    // has to be re-stamped before the ownership check runs, or this session's
    // own typing is deleted for belonging to nobody.
    if (typeof this.pendingContent === "string") this.persistDraft(this.pendingContent);
    // A draft survives an accidental back-swipe so nothing typed is lost.
    const draft = claimDraft(user) ? readDraft() : null;
    if (draft && draft.content.trim()) {
      this.applyContent(draft.content);
    } else {
      wx.removeStorageSync(STORAGE_KEYS.draft);
    }
  },

  onUnload() {
    if (this.backing) clearTimeout(this.backing);
  },

  async loadExisting(id) {
    this.memoId = id;
    // A retry must not start a second request while the first is still on the
    // wire: two loads answering out of order would leave the older one's
    // content, or its error, on screen over the newer one's.
    if (this.loading) return;
    this.loading = true;
    // data.memoId says which memo this editor is bound to, and it has to be set
    // before the fetch rather than with its result: the error screen is the one
    // place a retry is offered, and it is reached precisely when no content
    // arrived to carry the id along.
    this.setData({ loading: true, error: "", memoId: id });
    try {
      const memo = await getMemo(id);
      if (!memo || typeof memo.content !== "string") {
        this.loading = false;
        this.setData({ loading: false, error: "这条备忘已不存在" });
        return;
      }
      // Server tags win when present; only fall back to re-extracting.
      const tags = Array.isArray(memo.tags) ? memo.tags : extractTags(memo.content);
      // Remembered so leaving the editor can tell whether the user changed
      // anything: an edit with unsaved text must not vanish on a back-swipe.
      this.originalContent = memo.content;
      this.applyContent(memo.content, { loading: false });
      // The server's tags are the truth about what the memo wears. Any the body
      // text does not contain were put there by hand before, so they are seeded
      // into the manual field rather than silently dropped on the next save.
      // data.tags is left as the body's own extraction (set by applyContent), so
      // the body-tag strip shows only #tags from the text and the manual strip
      // shows only the labels typed by hand — the two never bleed into each other.
      const fromText = extractTags(memo.content);
      const extra = tags.filter((tag) => fromText.indexOf(tag) === -1);
      this.setData({ manualTags: extra, tagInput: extra.join(" ") });
    } catch (err) {
      this.loading = false;
      this.setData({ loading: false, error: err.message });
    }
  },

  /**
   * Asks for the memo again. The tap that opened the editor named an id that
   * exists on the server, so a transient fault is worth another attempt — and
   * sending the user back to the list to make it would throw away the place
   * they were reading.
   */
  onRetryLoad() {
    if (!this.memoId) return;
    return this.loadExisting(this.memoId);
  },

  onContentInput(event) {
    const content = event.detail.value;
    // Only a new memo keeps a local draft; editing works off server state.
    if (!this.memoId) this.persistDraft(content);
    // Remembered so claimFor() can re-stamp it: while the author is unknown the
    // draft on disk carries nobody's name, and a draft nobody owns is the one
    // thing claimDraft() throws away.
    this.pendingContent = content;
    // The caret rides along in the same setData as the content, so a tag tapped
    // from the quick bar lands where the user is typing without a second render
    // per keystroke.
    const caret =
      event.detail && Number.isFinite(event.detail.cursor)
        ? { caret: event.detail.cursor }
        : {};
    this.applyContent(content, Object.assign({ error: "" }, caret));
  },

  persistDraft(content) {
    // Stamping the author is what lets a draft survive an expired session
    // without ever being shown to the next account on this device.
    if (content && content.trim()) {
      wx.setStorageSync(STORAGE_KEYS.draft, { content, user: this.draftUser || "" });
    } else {
      wx.removeStorageSync(STORAGE_KEYS.draft);
    }
  },

  /**
   * True when an existing memo has been edited but not saved. A new memo is
   * never "dirty" in this sense — its text lives in a draft that survives the
   * back-swipe, so there is nothing to lose by leaving.
   */
  _isDirty() {
    if (!this.memoId) return false;
    const original = typeof this.originalContent === "string" ? this.originalContent : null;
    if (original === null) return false;
    return this.data.content !== original;
  },

  /**
   * Confirms before discarding an unsaved edit, then leaves. A new memo, or an
   * unedited one, leaves without a prompt.
   */
  _leave() {
    if (this.backing) {
      clearTimeout(this.backing);
      this.backing = null;
    }
    wx.navigateBack();
  },

  onTapBack() {
    // A save leaves on its own after the toast, so a tap on 返回 during that
    // wait has already done the leaving. The armed timer would then pop the
    // stack a second time, past the timeline onto whatever is underneath it.
    if (this.backing) {
      clearTimeout(this.backing);
      this.backing = null;
      wx.navigateBack();
      return;
    }
    // An edit with unsaved text must not vanish on a tap; ask first. A new memo
    // keeps a draft, so it is never prompted.
    if (this._isDirty()) {
      wx.showModal({
        title: "放弃未保存的修改？",
        content: "这条备忘的改动还没有保存。",
        confirmText: "放弃",
        cancelText: "继续编辑",
        success: (res) => {
          if (res.confirm) this._leave();
        },
      });
      return;
    }
    this._leave();
  },

  /**
   * Tells the timeline that a memo really landed, so it can decide whether the
   * list it is showing is still true.
   *
   * An amendment to a memo already on screen is patched there in place: the
   * ordering has not changed, and re-reading would pull the user back to the top
   * of a list they had paged through. Only a new memo sorts to the top and needs
   * the list re-read, and an edit whose tags no longer match an active filter
   * needs the same, because the row it shows is about to stop being the answer.
   *
   * The channel is optional: the editor can be opened from anywhere, and a save
   * must not fail because nobody was listening.
   */
  announceSave(saved) {
    if (!this.getOpenerEventChannel) return;
    const channel = this.getOpenerEventChannel();
    if (!channel || typeof channel.emit !== "function") return;
    const trimmed = this.data.content.trim();
    // The row the server sent back wins wherever it has one: it is the truth
    // about what the memo now says, and the tags it now wear are what the
    // timeline has to re-check the active filter against.
    const content = saved && typeof saved.content === "string" ? saved.content : trimmed;
    // The server's tags win when it sent them; otherwise the memo wears the
    // union of the body's tags and any typed by hand, so the timeline rechecks
    // its filter against what the memo will really be filed under.
    const tags = saved && Array.isArray(saved.tags) ? saved.tags : this.effectiveTags();
    channel.emit("memo:saved", {
      id: this.memoId || 0,
      content,
      tags,
      updatedAt: (saved && saved.updated_at) || "",
      reload: !this.memoId,
    });
  },

  /**
   * Picks one image, uploads its bytes, and splices the returned Markdown image
   * into the body at the caret.
   *
   * The miniprogram has no real filesystem, so the picker's temporary file is
   * read into an ArrayBuffer and sent as a raw body. The server sniffs the type
   * from the bytes and returns a content-addressed, signed URL, so inserting
   * the same picture twice reuses one stored file.
   */
  onTapImage() {
    if (this.data.busy) return;
    const pick = (opts) => {
      if (typeof wx.chooseMedia === "function") {
        wx.chooseMedia(Object.assign({ count: 1, mediaType: ["image"] }, opts));
      } else if (typeof wx.chooseImage === "function") {
        // Older runtimes only have chooseImage; the shape of the callback is
        // different, but both hand back a temporary path and a size.
        wx.chooseImage(Object.assign({ count: 1 }, opts));
      } else {
        this.setData({ error: "当前环境不支持插入图片" });
      }
    };
    pick({
      success: (res) => {
        const files = (res && res.tempFiles) || [];
        const first = files[0] || {};
        const filePath =
          first.tempFilePath ||
          first.path ||
          ((res && res.tempFilePaths) || [])[0] ||
          "";
        if (!filePath) return;
        const size = Number(first.size || 0);
        this.uploadPickedImage(filePath, size);
      },
      fail: () => {},
    });
  },

  /** Reads one picked file and sends it; the size was checked by the caller. */
  uploadPickedImage(filePath, originalSize) {
    const fs =
      typeof wx.getFileSystemManager === "function"
        ? wx.getFileSystemManager()
        : null;
    if (!fs || typeof fs.readFile !== "function") {
      this.setData({ error: "当前环境不支持插入图片" });
      return;
    }
    this.setData({ busy: true, error: "" });
    compressPickedImage(filePath, (compressed) => {
      // If compression could not produce a different file and the original was
      // already over the cap, refuse before reading megabytes into memory.
      if (compressed === filePath && originalSize > LIMITS.media.max) {
        this.setData({
          busy: false,
          error:
            "图片太大,最多 " +
            Math.round(LIMITS.media.max / 1024 / 1024) +
            "MB",
        });
        return;
      }
      fs.readFile({
        filePath: compressed,
        success: (read) => {
          const bytes = read && read.data;
          const size = bytes && (bytes.byteLength || bytes.length) || 0;
          if (size > LIMITS.media.max) {
            this.setData({
              busy: false,
              error:
                "图片太大,最多 " +
                Math.round(LIMITS.media.max / 1024 / 1024) +
                "MB",
            });
            return;
          }
          uploadMedia(bytes)
          .then((media) => {
            const url = media && typeof media.url === "string" ? media.url : "";
            if (!url) throw new Error("上传失败");
            const inserted = insertBlock(
              this.data.content,
              "![图片](" + url + ")",
              this.data.caret
            );
            this.applyContent(inserted.content, {
              caret: inserted.cursor,
              error: "",
            });
            if (!this.memoId) this.persistDraft(inserted.content);
            this.pendingContent = inserted.content;
            wx.showToast({ title: "已插入图片", icon: "none" });
          })
          .catch((err) => this.setData({ error: err.message }))
          .then(() => this.setData({ busy: false }));
        },
        fail: () => this.setData({ busy: false, error: "读取图片失败" }),
      });
    });
  },

  /**
   * Picks an ordinary file or an audio clip from a chat and inserts a link.
   *
   * A miniprogram cannot browse the device filesystem; chooseMessageFile is the
   * supported door, and it covers both documents and audio someone has sent
   * themselves. The link keeps the original filename as its label because the
   * stored name is a content hash.
   */
  onTapAttachment() {
    if (this.data.busy) return;
    if (typeof wx.chooseMessageFile !== "function") {
      this.setData({ error: "当前环境不支持插入附件" });
      return;
    }
    wx.chooseMessageFile({
      count: 1,
      type: "file",
      extension: [
        "pdf", "txt", "md", "csv", "json", "zip",
        "doc", "docx", "xls", "xlsx", "ppt", "pptx",
        "mp3", "m4a", "ogg", "wav",
      ],
      success: (res) => {
        const first = ((res && res.tempFiles) || [])[0] || {};
        const filePath = first.path || first.tempFilePath || "";
        if (!filePath) return;
        const name = first.name || "附件";
        const kind = /\.(mp3|m4a|ogg|wav)$/i.test(name) ? "audio" : "file";
        const max = kind === "audio" ? LIMITS.media.audioMax : LIMITS.media.fileMax;
        const size = Number(first.size || 0);
        if (size && size > max) {
          this.setData({
            error:
              (kind === "audio" ? "音频太大" : "文件太大") +
              ",最多 " +
              Math.round(max / 1024 / 1024) +
              "MB",
          });
          return;
        }
        this.uploadPickedAttachment(filePath, name, kind);
      },
      fail: () => {},
    });
  },

  /** Reads one picked attachment and splices its Markdown link into the body. */
  uploadPickedAttachment(filePath, name, kind) {
    const fs =
      typeof wx.getFileSystemManager === "function"
        ? wx.getFileSystemManager()
        : null;
    if (!fs || typeof fs.readFile !== "function") {
      this.setData({ error: "当前环境不支持插入附件" });
      return;
    }
    this.setData({ busy: true, error: "" });
    fs.readFile({
      filePath,
      success: (read) => {
        uploadMedia(read && read.data, { kind, name })
          .then((media) => {
            const url = media && typeof media.url === "string" ? media.url : "";
            if (!url) throw new Error("上传失败");
            const mark = kind === "audio" ? "🎵" : "📎";
            const label = safeAttachmentLabel(name);
            const inserted = insertBlock(
              this.data.content,
              "[" + mark + " " + label + "](" + url + ")",
              this.data.caret
            );
            this.applyContent(inserted.content, {
              caret: inserted.cursor,
              error: "",
            });
            if (!this.memoId) this.persistDraft(inserted.content);
            this.pendingContent = inserted.content;
            wx.showToast({ title: "已插入附件", icon: "none" });
          })
          .catch((err) => this.setData({ error: err.message }))
          .then(() => this.setData({ busy: false }));
      },
      fail: () => this.setData({ busy: false, error: "读取附件失败" }),
    });
  },

  async onTapSave() {
    const { content, busy } = this.data;
    if (busy) return;
    const trimmed = content.trim();
    const tags = this.effectiveTags();
    const problem = validateMemo(trimmed, tags);
    if (problem) {
      this.setData({ error: problem });
      if (!this.memoId) this.persistDraft("");
      return;
    }
    this.setData({ busy: true, error: "" });
    try {
      let saved = null;
      if (this.memoId) {
        saved = await updateMemo(this.memoId, trimmed, tags);
      } else {
        await createMemo(trimmed, tags);
        this.persistDraft("");
      }
      this.announceSave(saved);
      wx.showToast({ title: this.memoId ? "已更新" : "已保存", icon: "success" });
      // Hold the timer so leaving the page early cannot fire a navigateBack
      // into whatever page the user has since opened.
      this.backing = setTimeout(() => {
        this.backing = null;
        wx.navigateBack();
      }, 600);
    } catch (err) {
      this.setData({ error: err.message, busy: false });
    }
  },

  /**
   * Opens or closes the revision history panel. Only an existing memo has a
   * history: a new memo has no earlier versions to show, so the entry is hidden
   * for it and tapping is a no-op.
   */
  onToggleHistory() {
    if (!this.memoId) return;
    if (this.data.history) {
      this.setData({ history: false, revisions: [] });
      return;
    }
    this.loadRevisions();
  },

  /** Reads the earlier versions of the memo the editor is bound to. */
  async loadRevisions() {
    if (!this.memoId || this.data.historyBusy) return;
    this.setData({ history: true, historyBusy: true, error: "" });
    try {
      const revisions = await listRevisions(this.memoId);
      // The raw saved_at is an ISO instant; the panel shows a readable time
      // instead, keeping the original as a tooltip-equivalent field.
      const list = (Array.isArray(revisions) ? revisions : []).map((rev) =>
        Object.assign({}, rev, { savedAtText: formatTime(rev && rev.saved_at) })
      );
      this.setData({ revisions: list, historyBusy: false });
    } catch (err) {
      this.setData({ error: err.message, historyBusy: false });
    }
  },

  /**
   * Puts the memo back to one earlier version. The server snapshots the current
   * state first, so this is reversible and safe to confirm plainly.
   */
  onTapRestore(event) {
    if (!this.memoId || this.data.historyBusy) return;
    const id = event && event.currentTarget ? Number(event.currentTarget.dataset.id) : 0;
    if (!id) return;
    wx.showModal({
      title: "恢复到这个版本？",
      content: "当前内容会先被存进历史，随时可以再切回来。",
      confirmText: "恢复",
      success: (res) => {
        if (res.confirm) this.restoreRevision(id);
      },
    });
  },

  async restoreRevision(revisionId) {
    if (!this.memoId || this.data.historyBusy) return;
    this.setData({ historyBusy: true, error: "" });
    try {
      const memo = await restoreRevision(this.memoId, revisionId);
      const tags = memo && Array.isArray(memo.tags) ? memo.tags : extractTags(memo.content);
      this.applyContent(memo.content, { error: "" });
      // A restore rolls the memo back to an earlier version, tags included. The
      // tags the restored version does not carry in its text were manual there,
      // so they are seeded into the field the same way loadExisting does.
      const fromText = extractTags(memo.content);
      const extra = tags.filter((tag) => fromText.indexOf(tag) === -1);
      this.setData({ manualTags: extra, tagInput: extra.join(" ") });
      // Let the timeline know the memo changed underneath it, and refresh the
      // panel so the version just restored shows its own before-state. A restore
      // is rolled back to earlier content and tags, so the row is re-checked
      // against any active tag filter: the timeline patches it in place, or drops
      // it if the restored tags no longer answer the filter.
      this.announceSave(memo);
      wx.showToast({ title: "已恢复", icon: "success" });
      await this.loadRevisions();
    } catch (err) {
      this.setData({ error: err.message, historyBusy: false });
    }
  },
});
