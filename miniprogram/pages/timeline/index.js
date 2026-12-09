const {
  listMemos,
  listTags,
  removeMemo,
  setMemoPinned,
  logout,
  me,
  exportMemos,
  importMemos,
  importZip,
  cleanupMedia,
  renameTag,
  pageSize,
} = require("../../utils/api");
const {
  groupByDay,
  clockTime,
  splitQuery,
  collapseText,
  stripImages,
  stripAttachments,
  COLLAPSE_MAX,
} = require("../../utils/format");

const PAGE_SIZE = 20;

/** Two filter descriptors are the same question when both fields match. */
function sameFilter(a, b) {
  return Boolean(a) && Boolean(b) && a.q === b.q && a.tag === b.tag;
}

Page({
  data: {
    groups: [],
    tags: [],
    activeTag: "",
    query: "",
    loading: true,
    loadingMore: false,
    hasMore: true,
    error: "",
    /**
     * A failure while appending a later page. Kept apart from `error` because
     * the list is still usable: the rows already on screen are real, and the
     * retry belongs on the pager rather than over the whole timeline.
     */
    pageError: "",
    /**
     * A failure that left the list exactly as it was — a delete the server
     * rejected. The rows are still there and still correct, so this cannot go
     * through `error`, whose branch replaces the whole timeline with a screen
     * that says the list could not be read.
     */
    actionError: "",
    empty: false,
    /** True when the empty list is the result of a search, not a fresh account. */
    filtered: false,
    username: "",
    /** "light" or "dark"; bound to the root's data-theme so tokens retint. */
    theme: "light",
  },

  onShow() {
    // Bind the current scheme before the first paint of this show, so a dark
    // reader does not see a light flash on the way back from the editor.
    this.syncTheme();
    const app = getApp();
    if (!app.globalData.token) {
      // The instance that held this session may already be gone, but a search
      // it left armed is still a timer on this page: nothing may run once the
      // session it belonged to is over.
      this.cancelPendingSearch();
      wx.reLaunch({ url: "/pages/login/index" });
      return;
    }
    // Coming back from the editor, or back from WeChat entirely, must not throw
    // the user to the top of the list. The editor announces a memo that really
    // landed through an event channel, so only that re-reads; everything else is
    // a plain resumption and the window the user scrolled to is still the window
    // they want. A cold start has no list, so it still loads.
    if (!this.data.groups.length) this.load();
    this.loadIdentity();
  },

  /**
   * Reads the app's current scheme into `data.theme`, which the root's
   * `data-theme` binds to. Kept as its own step so onShow, the toggle, and a
   * future OS-sync all route through one place.
   */
  syncTheme() {
    const theme = getApp().getTheme();
    if (theme !== this.data.theme) this.setData({ theme });
    getApp().applyThemeUi(theme);
  },

  /**
   * Flips between light and dark and remembers the choice. The toggle is the
   * only control that changes the scheme; the app stores it per device so the
   * next launch keeps it.
   */
  onToggleTheme() {
    const app = getApp();
    app.setTheme(app.getTheme() === "dark" ? "light" : "dark");
    this.syncTheme();
  },

  /**
   * The editor calls this once a memo has really landed. It re-reads from the
   * top, because a new memo sorts to the newest and the window that was on
   * screen no longer describes the list — and an amendment that moved a tag has
   * to be re-checked against the active filter either way.
   */
  onLoad() {
    // Which collapsed memos the user has opened. Keyed by id so it survives
    // re-renders and paging; a fresh load resets it, which is right — a new
    // session should show long notes collapsed again.
    this.expanded = {};
    const channel = this.getOpenerEventChannel && this.getOpenerEventChannel();
    if (!channel || typeof channel.on !== "function") return;
    channel.on("memo:saved", (payload) => {
      if (!payload) return;
      // A new memo sorts to the top, so the window that was on screen no longer
      // describes the list and has to be re-read from the first page.
      if (payload.reload) {
        this.load();
        return;
      }
      // An amendment changes no ordering, so the window stays where it is and
      // the one row is patched in place. A filter that the new tags no longer
      // answer to is the exception: the row has to leave the list, and the only
      // way to know that is to ask the server again.
      this.applyEdit(payload);
    });
  },

  /**
   * Puts an amended memo back where it was on screen.
   *
   * Re-reading would be simpler and would be wrong: the user may be three pages
   * down, and a fresh first page would bury the row they just edited. The row is
   * kept only while it still answers the filter, so an edit that drops a tag the
   * user is filtering on removes it instead of leaving a row that the list would
   * never have returned.
   */
  applyEdit(payload) {
    const index = this.accumulated.findIndex((memo) => memo.id === payload.id);
    if (index === -1) return;
    const tags = Array.isArray(payload.tags) ? payload.tags : [];
    const filter = this.currentFilter();
    // The search string can carry inline "#tag" tokens (the server filters on
    // them), so the recheck has to split them out too — testing the raw string
    // against the body would drop a memo that still matches "#work draft".
    const { text: qText, tags: qTags } = splitQuery(filter.q);
    const requiredTags = [];
    if (filter.tag) requiredTags.push(filter.tag.toLowerCase());
    for (const t of qTags) if (requiredTags.indexOf(t) === -1) requiredTags.push(t);
    const matches =
      (!qText || String(payload.content).toLowerCase().includes(qText.toLowerCase())) &&
      requiredTags.every((t) => tags.indexOf(t) !== -1);
    if (!matches) {
      // The row is no longer an answer. Dropping it in place is safe: the cursor
      // still names the oldest row on screen, so the next page is unchanged.
      this.accumulated.splice(index, 1);
    } else {
      this.accumulated[index] = {
        ...this.accumulated[index],
        content: payload.content,
        tags,
        updated_at: payload.updatedAt || "",
      };
    }
    this.renderAccumulated();
  },

  /**
   * Rebuilds the grouped view from whatever rows are currently accumulated.
   *
   * Pinned memos are pulled out of the day buckets and shown in their own
   * leading section, so pinning a memo from three weeks ago lifts it to the top
   * instead of leaving it buried in an old day. The server already returns them
   * first; this only decides how they are presented.
   */
  /** True when a memo is long enough that the timeline should collapse it. */
  _isCollapsible(memo) {
    const content = memo && typeof memo.content === "string" ? memo.content : "";
    return content.length > COLLAPSE_MAX;
  },

  /** True when the user has tapped 展开 on this memo. */
  _isExpanded(id) {
    return Boolean(this.expanded && this.expanded[id]);
  },

  /**
   * The text to render for a memo: the whole body unless it is long and
   * collapsed, in which case a shortened preview. A memo the user has expanded
   * always shows its full text.
   */
  _displayText(memo) {
    const raw = memo && typeof memo.content === "string" ? memo.content : "";
    // The card is a text preview; an image marker would show as URL noise.
    // The detail page renders the picture itself.
    const content = stripAttachments(stripImages(raw));
    if (!this._isCollapsible(memo) || this._isExpanded(memo.id)) {
      return { text: content, truncated: false };
    }
    return collapseText(content);
  },

  renderAccumulated() {
    const withClock = (memo) => ({
      ...memo,
      clock: clockTime(memo.created_at),
      // A memo the server has touched carries an updated_at that differs from
      // its created_at; the entry shows "已编辑" so a changed note is visible
      // at a glance. A missing timestamp is never "edited".
      edited: Boolean(memo.updated_at && memo.created_at && memo.updated_at !== memo.created_at),
      // A long memo is shown collapsed so a single 20000-character note does
      // not dominate the scroll. `expanded` tracks the user's choice; a memo
      // re-patched by an edit keeps its current expansion state.
      expanded: this._isExpanded(memo.id),
      display: this._displayText(memo),
      collapsible: this._isCollapsible(memo),
    });
    const pinned = this.accumulated.filter((memo) => memo && memo.pinned).map(withClock);
    const rest = this.accumulated.filter((memo) => memo && !memo.pinned);
    const groups = groupByDay(rest).map((group) => ({
      ...group,
      memos: group.memos.map(withClock),
    }));
    const sections = pinned.length
      ? [{ key: "__pinned", label: "置顶", memos: pinned, pinned: true }].concat(groups)
      : groups;
    this.setData({
      groups: sections,
      empty: this.accumulated.length === 0,
    });
  },

  /**
   * Shows who is signed in. A failure here is deliberately quiet: the memo
   * list is the thing that matters, and the request already surfaces 401s.
   */
  async loadIdentity() {
    try {
      const user = await me();
      const name = user && typeof user.username === "string" ? user.username : "";
      // The editor may already be open on a draft it could not yet claim: the
      // token is restored at launch, but this name is the round trip that
      // decides whose text it is. Publishing it through the app is what lets
      // that draft come back instead of being written off as nobody's.
      getApp().setIdentity(name);
      this.setData({ username: name });
    } catch (err) {
      this.setData({ username: "" });
    }
  },

  async load() {
    // A fresh load resets the window; onReachBottom appends the next page.
    // The id of the oldest memo in the window, or 0 for the first page.
    this.pageCursor = 0;
    this.accumulated = [];
    // Each load gets its own id. A slow response from a previous filter must
    // not overwrite the results of the newer one that finished first.
    this.loadSeq = this.currentSeq() + 1;
    // The filter this window belongs to. onSearchInput writes data.query
    // immediately but the load it triggers is debounced, so for those few
    // hundred milliseconds the two disagree — and appending a page in that
    // gap would splice the new query's rows onto the old query's rows.
    this.windowFilter = this.currentFilter();
    this.setData({
      loading: true, loadingMore: false, error: "", pageError: "", actionError: "",
      hasMore: true,
    });
    await this.fetchPage();
  },

  /** The filter a fetch would ask the server for, right now. */
  currentFilter() {
    return {
      q: this.data.query || "",
      tag: this.data.activeTag || "",
    };
  },

  /** The load id currently in effect; 0 until the first load() runs. */
  currentSeq() {
    return typeof this.loadSeq === "number" ? this.loadSeq : 0;
  },

  async fetchPage() {
    const cursor = this.pageCursor || 0;
    // Compare against the resolved id, so a fetchPage that runs before the
    // first load() is not mistaken for a stale response.
    const seq = this.currentSeq();
    // Appending a page is not the same failure as failing to load the list:
    // the rows already on screen are still valid, and replacing them with a
    // full-screen error would throw away what the user was reading.
    const appending = cursor > 0;
    // Appending is only valid against the window that is on screen. The
    // search box updates data.query before its debounced load() replaces the
    // window, so a page requested in that gap belongs to a filter the list no
    // longer answers to and would splice two queries together.
    if (appending && this.windowFilter && !sameFilter(this.windowFilter, this.currentFilter())) {
      // Hand the gap to load(), which resets the window for the new filter.
      this.setData({ loadingMore: false });
      this.load();
      return;
    }
    try {
      // Clamped to the page the server will actually hand out, so a short answer
      // can only mean the list ran out.
      const size = pageSize(PAGE_SIZE);
      const params = { limit: size };
      if (cursor) params.cursor = cursor;
      if (this.data.query) params.q = this.data.query;
      if (this.data.activeTag) params.tag = this.data.activeTag;
      const [memos, tags] = await Promise.all([
        listMemos(params),
        cursor === 0 ? listTags() : Promise.resolve(this.data.tags),
      ]);
      // Stale response: a newer load has already started. Drop it.
      if (seq !== this.currentSeq()) return;
      const items = Array.isArray(memos) ? memos : [];
      this.accumulated = this.accumulated.concat(items);
      // The last row is the oldest, and it is what the next page starts below.
      // Rows written above it in the meantime do not move the boundary, which
      // is the whole reason the walk uses a cursor rather than a count.
      if (items.length) this.pageCursor = items[items.length - 1].id;

      // The rows on screen are rebuilt from `accumulated` here and by applyEdit,
      // so the two can never disagree about how a memo is rendered.
      this.renderAccumulated();
      this.setData({
        tags: cursor === 0 && Array.isArray(tags) ? tags : this.data.tags,
        empty: this.accumulated.length === 0,
        // "Nothing yet" and "nothing matched" call for different actions:
        // write one, or widen the filter.
        filtered: Boolean(this.data.query || this.data.activeTag),
        hasMore: items.length === size,
        loading: false,
        loadingMore: false,
        pageError: "",
      });
    } catch (err) {
      if (seq !== this.currentSeq()) return;
      if (appending) {
        // Keep hasMore true so the pager can be tapped again, and leave the
        // window where it is: the cursor never advanced, so the same page is
        // what a retry asks for.
        this.setData({ loading: false, loadingMore: false, pageError: err.message });
        return;
      }
      this.setData({ loading: false, loadingMore: false, error: err.message });
    }
  },

  /** Clears an action failure the user has acknowledged. */
  onDismissNotice() {
    this.setData({ actionError: "" });
  },

  onReachBottom() {
    if (!this.data.hasMore || this.data.loading || this.data.loadingMore || this.data.error) return;
    // pageError is deliberately not a guard: the row that shows it is the
    // retry, so tapping the pager again has to be allowed through.
    this.setData({ loadingMore: true });
    this.fetchPage();
  },

  onPullDownRefresh() {
    this.load().finally(() => wx.stopPullDownRefresh());
  },

  /**
   * Retries the page that failed to append. The window never moved, so this is
   * the same fetch onReachBottom would have made.
   */
  onRetryPage() {
    if (this.data.loading || this.data.loadingMore) return;
    this.setData({ loadingMore: true, pageError: "" });
    this.fetchPage();
  },

  onSearchInput(event) {
    this.setData({ query: event.detail.value });
    if (this.searchTimer) clearTimeout(this.searchTimer);
    this.searchTimer = setTimeout(() => this.load(), 350);
  },

  /**
   * Cancels a search load that has not fired yet. Every control that changes
   * the filter reloads immediately, so leaving the debounce armed would send a
   * second request for a filter the page has already moved past.
   */
  cancelPendingSearch() {
    if (this.searchTimer) {
      clearTimeout(this.searchTimer);
      this.searchTimer = null;
    }
  },

  onTapTag(event) {
    const tag = event.currentTarget.dataset.tag || "";
    this.cancelPendingSearch();
    this.setData({ activeTag: this.data.activeTag === tag ? "" : tag });
    this.load();
  },

  /**
   * Long-press on a tag in the rail opens its management sheet: rename it, or
   * merge it into another tag. The tag the user holds is passed through the
   * dataset, so the sheet always starts from the label they chose.
   */
  onTagLongPress(event) {
    const name = event.currentTarget.dataset.tag || "";
    if (!name) return;
    this.openTagSheet(name);
  },

  /**
   * The tag management flow. One editable dialog asks for the new name; a
   * blank answer cancels. The rename lands in one server transaction, and on
   * success the rail is re-read so the count and ordering follow the change —
   * a rename that merged two tags must not leave a stale count on screen.
   */
  openTagSheet(name) {
    return new Promise((resolve) => {
      wx.showModal({
        title: "重命名 #" + name,
        content: "输入新的标签名,或留空取消",
        editable: true,
        placeholderText: "新标签名",
        success: (res) => {
          if (!res.confirm || !String(res.content || "").trim()) {
            resolve();
            return;
          }
          this.runTagRename(name, String(res.content).trim()).then(resolve);
        },
        fail: () => resolve(),
      });
    });
  },

  /**
   * Sends one rename. A refusal is shown and the rail left as it was: a tag
   * the server does not accept is not renamed, and the list must not pretend
   * otherwise.
   */
  runTagRename(from, to) {
    return renameTag(from, to)
      .then((result) => {
        wx.showToast({ title: "已重命名", icon: "none" });
        const renamed = result && typeof result.to === "string" ? result.to : to;
        // A merged tag may have been the active filter: if the old name is
        // gone, the filter has to clear too, or the list reads an empty tag.
        const active = this.data.activeTag;
        const nextActive = active === from ? renamed : active;
        // An inline "#tag" in the search box has to follow the rename as well,
        // or the box would keep filtering on a name that no longer exists.
        const { text, tags } = splitQuery(this.data.query || "");
        let query = this.data.query;
        if (tags.indexOf(from) !== -1) {
          const rewritten = tags.map((t) => (t === from ? renamed : t));
          query = [text].concat(rewritten.map((t) => "#" + t)).filter(Boolean).join(" ").trim();
        }
        this.setData({ activeTag: nextActive, query });
        return this.load();
      })
      .catch((err) => {
        wx.showToast({ title: err.message, icon: "none" });
      });
  },

  onClearSearch() {
    this.cancelPendingSearch();
    this.setData({ query: "", activeTag: "" });
    this.load();
  },

  onTapCompose() {
    wx.navigateTo({ url: "/pages/editor/index" });
  },

  /** Opens the tag management page from the top bar. */
  onOpenTagManager() {
    wx.navigateTo({ url: "/pages/tags/index" });
  },

  onEditMemo(event) {
    const { id } = event.currentTarget.dataset;
    this.editMemoFor(id);
  },

  /** Opens the editor on one memo. Shared by the inline link and the long-press sheet. */
  editMemoFor(id) {
    if (!id) return;
    wx.navigateTo({ url: "/pages/editor/index?id=" + id });
  },

  /**
   * Opens the read-only page for one memo. The card's inner actions all use
   * catchtap, so they never reach this; only a tap on the card body does, which
   * is the gesture that means "let me actually read this note".
   *
   * A long press that opened the quick-action sheet suppresses the tap that
   * follows it on release, so choosing an action does not also navigate away.
   */
  onOpenDetail(event) {
    if (this._suppressTapUntil && Date.now() < this._suppressTapUntil) return;
    const { id } = event.currentTarget.dataset;
    if (!id) return;
    wx.navigateTo({ url: "/pages/detail/index?id=" + id });
  },

  /**
   * Long-pressing a card opens a quick-action sheet — the mobile shortcut for
   * the inline controls the card already carries. The tap that follows the
   * long press is suppressed (see onOpenDetail) so a chosen action does not
   * also open the detail page.
   */
  onLongPressMemo(event) {
    const { id, content, pinned } = event.currentTarget.dataset;
    if (!id) return;
    this._suppressTapUntil = Date.now() + 600;
    const pinnedNow = Number(pinned) === 1;
    wx.showActionSheet({
      itemList: ["复制", pinnedNow ? "取消置顶" : "置顶", "编辑", "删除"],
      success: (res) => {
        const index = res && res.tapIndex;
        if (index === 0) this.copyMemoFor(content);
        else if (index === 1) this.togglePinFor(id, pinned);
        else if (index === 2) this.editMemoFor(id);
        else if (index === 3) this.deleteMemoFor(id);
      },
      fail: () => {},
    });
  },

  /**
   * Pins or unpins one memo, moving it between the pinned section and the
   * timeline in place. The row's position in `accumulated` is preserved, so the
   * cursor still names the oldest row on screen and the next page is unchanged
   * — pinning is a presentation change, not a re-read.
   */
  async onTogglePin(event) {
    const { id, pinned } = event.currentTarget.dataset;
    return this.togglePinFor(id, pinned);
  },

  /** Pins/unpins one memo by id. Shared by the inline toggle and the sheet. */
  async togglePinFor(id, pinned) {
    if (!id) return;
    const numericId = Number(id);
    const index = this.accumulated.findIndex((memo) => memo.id === numericId);
    if (index === -1) return;
    const next = !Number(pinned);
    // Optimistic: flip the flag and re-render now, so the pin feels instant. If
    // the server refuses, roll the row back rather than lying about its state.
    this.accumulated[index] = { ...this.accumulated[index], pinned: next };
    this.renderAccumulated();
    try {
      await setMemoPinned(numericId, next);
    } catch (err) {
      this.accumulated[index] = { ...this.accumulated[index], pinned: !next };
      this.renderAccumulated();
      this.setData({ actionError: err.message });
      wx.showToast({ title: err.message, icon: "none" });
    }
  },

  /**
   * Opens or closes a collapsed long memo. The flag lives on `expanded`, so the
   * choice survives re-renders; tapping again collapses it back to the preview.
   */
  onToggleExpand(event) {
    const { id } = event.currentTarget.dataset;
    if (!id) return;
    if (!this.expanded) this.expanded = {};
    this.expanded[id] = !this.expanded[id];
    this.renderAccumulated();
  },

  /** Copies a memo's text so it can be pasted anywhere. */
  onCopyMemo(event) {
    const { content } = event.currentTarget.dataset;
    this.copyMemoFor(content);
  },

  /** Copies one memo body to the clipboard. Shared by the inline control and the sheet. */
  copyMemoFor(content) {
    if (!content) return;
    wx.setClipboardData({
      data: content,
      success: () => wx.showToast({ title: "已复制", icon: "none" }),
    });
  },

  /**
   * Copies every memo this account owns to the clipboard.
   *
   * The clipboard is the only way anything leaves a miniprogram, so a backup
   * here is "copy the JSON and paste it somewhere safe". A failure has to say
   * so: a silent one is indistinguishable from a backup that worked, and the
   * user would put the wrong thing away.
   *
   * Concurrent taps share one request. The document is the same either way, so
   * the second tap has nothing to add but a second copy notice.
   */
  onExport() {
    if (this.exporting) return this.exporting;
    this.exporting = exportMemos()
      .then((text) =>
        new Promise((resolve) => {
          let settled = false;
          // success and complete both fire on a real device; resolving from
          // whichever arrives first keeps the action from hanging if a platform
          // skips one of them.
          const done = () => {
            if (settled) return;
            settled = true;
            resolve();
          };
          wx.setClipboardData({
            data: text,
            success: () => {
              wx.showToast({ title: "已复制到剪贴板", icon: "none" });
              done();
            },
            fail: done,
            complete: done,
          });
        })
      )
      .catch((err) => {
        wx.showToast({ title: err.message, icon: "none" });
      })
      .then(() => {
        this.exporting = null;
      });
    return this.exporting;
  },

  /**
   * Downloads the ZIP backup (notes + media bytes) and hands it to WeChat's
   * file share sheet. The clipboard cannot carry a binary archive, so sharing
   * the file to "文件传输助手" is how a miniprogram gets a real backup off the
   * device.
   */
  onExportZip() {
    if (this.exportingZip) return this.exportingZip;
    this.exportingZip = new Promise((resolve) => {
      const app = getApp();
      const base = app.globalData.baseUrl || "";
      if (!base || typeof wx.downloadFile !== "function") {
        wx.showToast({ title: "当前环境不支持下载备份", icon: "none" });
        resolve();
        return;
      }
      const header = app.globalData.token
        ? { authorization: "Bearer " + app.globalData.token }
        : {};
      wx.downloadFile({
        url: base + "/api/export?include_media=true",
        header,
        success: (res) => {
          if (!res || res.statusCode !== 200 || !res.tempFilePath) {
            wx.showToast({ title: "备份下载失败", icon: "none" });
            resolve();
            return;
          }
          if (typeof wx.shareFileMessage !== "function") {
            wx.showToast({ title: "当前环境不支持保存备份", icon: "none" });
            resolve();
            return;
          }
          wx.shareFileMessage({
            filePath: res.tempFilePath,
            fileName: "memo-lite-backup.zip",
            success: () => wx.showToast({ title: "备份已发送", icon: "none" }),
            fail: () => wx.showToast({ title: "备份未发送", icon: "none" }),
            complete: resolve,
          });
        },
        fail: () => {
          wx.showToast({ title: "备份下载失败", icon: "none" });
          resolve();
        },
      });
    }).then(() => {
      this.exportingZip = null;
    });
    return this.exportingZip;
  },

  /** The 备份 button offers downloading an archive or restoring one. */
  onBackupMenu() {
    if (typeof wx.showActionSheet !== "function") {
      return this.onExportZip();
    }
    wx.showActionSheet({
      itemList: ["下载完整备份", "从备份文件恢复"],
      success: (res) => {
        if (res.tapIndex === 0) this.onExportZip();
        else if (res.tapIndex === 1) this.onImportZip();
      },
    });
  },

  /**
   * Restores a ZIP backup. The file is picked from a chat, read into an
   * ArrayBuffer, and posted raw; the server rewrites media signatures and
   * reports how many notes and attachments came back.
   */
  onImportZip() {
    if (this.importingZip) return this.importingZip;
    if (typeof wx.chooseMessageFile !== "function") {
      wx.showToast({ title: "当前环境不支持文件导入", icon: "none" });
      return;
    }
    this.importingZip = new Promise((resolve) => {
      wx.chooseMessageFile({
        count: 1,
        type: "file",
        extension: ["zip"],
        success: (res) => {
          const file = ((res && res.tempFiles) || [])[0] || {};
          const filePath = file.path || file.tempFilePath || "";
          const fs =
            typeof wx.getFileSystemManager === "function"
              ? wx.getFileSystemManager()
              : null;
          if (!filePath || !fs || typeof fs.readFile !== "function") {
            wx.showToast({ title: "当前环境不支持文件导入", icon: "none" });
            resolve();
            return;
          }
          fs.readFile({
            filePath,
            success: (read) => {
              importZip(read && read.data)
                .then((result) => {
                  const imported =
                    result && typeof result.imported === "number"
                      ? result.imported
                      : 0;
                  const media =
                    result && typeof result.media_restored === "number"
                      ? result.media_restored
                      : 0;
                  const text = imported
                    ? "已恢复 " + imported + " 条" + (media ? ", " + media + " 个附件" : "")
                    : "没有新增备忘";
                  wx.showToast({ title: text, icon: "none" });
                  // Restored rows sort to the top; start the window over.
                  return this.load();
                })
                .catch((err) => wx.showToast({ title: err.message, icon: "none" }))
                .then(resolve);
            },
            fail: () => {
              wx.showToast({ title: "读取备份失败", icon: "none" });
              resolve();
            },
          });
        },
        fail: () => resolve(),
      });
    }).then(() => {
      this.importingZip = null;
    });
    return this.importingZip;
  },

  /** Confirms, then asks the server to delete unreferenced media. */
  onCleanupMedia() {
    if (this.cleaning) return this.cleaning;
    this.cleaning = new Promise((resolve) => {
      wx.showModal({
        title: "清理未引用附件",
        content: "删除没有被任何备忘引用的图片和附件",
        success: (res) => {
          if (!res.confirm) {
            resolve();
            return;
          }
          cleanupMedia()
            .then((result) => {
              const removed =
                result && typeof result.removed === "number" ? result.removed : 0;
              wx.showToast({
                title: removed ? "已清理 " + removed + " 个文件" : "没有可清理的文件",
                icon: "none",
              });
              resolve();
            })
            .catch((err) => {
              wx.showToast({ title: err.message, icon: "none" });
              resolve();
            });
        },
        fail: () => resolve(),
      });
    }).then(() => {
      this.cleaning = null;
    });
    return this.cleaning;
  },

  /**
   * Puts a backup file back.
   *
   * The paste box is the only input a miniprogram has, so the file arrives as
   * text the user pasted. Nothing is written until the user confirms: an
   * import adds rows, and the way back from that is deleting them one by one.
   */
  onImport() {
    return new Promise((resolve) => {
      wx.showModal({
        title: "导入备份",
        content: "粘贴之前导出的 JSON 内容",
        editable: true,
        placeholderText: "粘贴备份内容",
        success: (res) => {
          if (!res.confirm) {
            resolve();
            return;
          }
          this.runImport(res.content).then(resolve);
        },
        fail: () => resolve(),
      });
    });
  },

  /** Sends one pasted backup and reports what it did. */
  runImport(text) {
    return importMemos(text)
      .then((result) => {
        const imported = result && typeof result.imported === "number" ? result.imported : 0;
        const skipped = result && typeof result.skipped === "number" ? result.skipped : 0;
        if (!imported) {
          // "Imported 0" is worth saying out loud: the file was accepted and
          // nothing changed, which is a different thing from a failure.
          wx.showToast({ title: "没有新增,已跳过 " + skipped + " 条", icon: "none" });
        } else {
          wx.showToast({ title: "已导入 " + imported + " 条", icon: "success" });
        }
        // New rows sort to the top, so the window has to start over.
        return this.load();
      })
      .catch((err) => {
        wx.showToast({ title: err.message, icon: "none" });
      });
  },

  onLogout() {
    wx.showModal({
      title: "退出登录",
      content: "本地登录状态会被清除",
      success: (res) => {
        if (!res.confirm) return;
        // Stop the debounce before anything else: it outlives the modal, and
        // firing it would put the outgoing user's query on the wire after they
        // have signed out.
        this.cancelPendingSearch();
        // Revoke server-side too, so a leaked token stops working. A dead
        // server must still not trap the user: clear locally either way.
        logout().finally(() => {
          getApp().setToken("");
          wx.reLaunch({ url: "/pages/login/index" });
        });
      },
    });
  },

  async onDeleteMemo(event) {
    const { id } = event.currentTarget.dataset;
    return this.deleteMemoFor(id);
  },

  /** Confirms then deletes one memo by id. Shared by the inline control and the sheet. */
  async deleteMemoFor(id) {
    if (!id) return;
    const confirmed = await new Promise((resolve) => {
      wx.showModal({ title: "删除这条备忘", content: "删除后无法恢复", success: (res) => resolve(res.confirm), fail: () => resolve(false) });
    });
    if (!confirmed) return;
    try {
      await removeMemo(id);
    } catch (err) {
      // A delete that did not happen leaves the row where it is, so the list
      // must not be reloaded: reloading would pull the user back to the first
      // page and bury the reason for the failure under a toast that the next
      // render already covered.
      this.setData({ actionError: err.message });
      wx.showToast({ title: err.message, icon: "none" });
      return;
    }
    wx.showToast({ title: "已删除", icon: "none" });
    // The row is gone, so take it out of the list the user is reading. Re-syncing
    // from the top would be a regression, not a fix: someone who had paged down
    // to delete one memo would lose every row they had scrolled through and be
    // dropped back on page one. The cursor names the oldest row on screen, so a
    // row removed above it leaves the window exactly where it was.
    const numericId = Number(id);
    const index = this.accumulated.findIndex((memo) => memo.id === numericId);
    if (index === -1) {
      this.load();
      return;
    }
    this.accumulated.splice(index, 1);
    this.renderAccumulated();
    // Nothing else is read here. Pulling a whole extra page up to fill the one
    // row would mean a delete made the list jump by a screenful, and the cursor
    // still names the oldest row on screen, so the next natural reach-bottom
    // reads exactly the page that follows.
    if (this.accumulated.length === 0) this.load();
  },

  onUnload() {
    if (this.searchTimer) clearTimeout(this.searchTimer);
  },
});
