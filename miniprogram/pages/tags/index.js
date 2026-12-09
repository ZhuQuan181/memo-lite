const { listTags, renameTag } = require("../../utils/api");

/**
 * The tag management page. The timeline's long-press is the quick path; this
 * page is the discoverable one: every label in one list, one tap to rename it
 * (or merge it into an existing label by typing that label's name).
 */
Page({
  data: {
    theme: "light",
    tags: [],
    loading: true,
    error: "",
    busy: false,
  },

  onLoad() {
    const app = getApp();
    const theme = app.getTheme();
    this.setData({ theme });
    app.applyThemeUi(theme);
    this.load();
  },

  /** Reads the account's tags. A retry must not overlap an in-flight read. */
  async load() {
    if (this.loading) return;
    this.loading = true;
    this.setData({ loading: true, error: "" });
    try {
      const tags = await listTags();
      this.loading = false;
      this.setData({ loading: false, tags: Array.isArray(tags) ? tags : [] });
    } catch (err) {
      this.loading = false;
      this.setData({ loading: false, error: err.message });
    }
  },

  onRetryLoad() {
    return this.load();
  },

  onBack() {
    wx.navigateBack({ delta: 1 });
  },

  /**
   * One tap on a row asks for the new name. Typing an existing tag's name
   * merges the two; a blank answer cancels without a request.
   */
  onRename(event) {
    const name = event && event.currentTarget ? event.currentTarget.dataset.tag : "";
    if (!name || this.data.busy) return;
    wx.showModal({
      title: "重命名 #" + name,
      content: "输入新的标签名,或留空取消",
      editable: true,
      placeholderText: "新标签名",
      success: (res) => {
        if (!res.confirm) return;
        const to = String(res.content || "").trim();
        if (!to || to === name) return;
        this.rename(name, to);
      },
      fail: () => {},
    });
  },

  /** Sends one rename, then re-reads. A failure is explained and also re-read,
   *  because the tag may simply have vanished on another device. */
  async rename(from, to) {
    this.setData({ busy: true });
    try {
      await renameTag(from, to);
      wx.showToast({ title: "已重命名", icon: "none" });
    } catch (err) {
      wx.showToast({ title: err.message, icon: "none" });
    }
    this.setData({ busy: false });
    return this.load();
  },
});
