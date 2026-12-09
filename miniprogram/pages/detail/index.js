const { getMemo, removeMemo, setMemoPinned } = require("../../utils/api");
const { extractTags, extractAttachments, formatTime } = require("../../utils/format");
const { mdToNodes } = require("../../utils/md");

/** mm:ss for the audio player; negative/NaN degrade to 0:00. */
function formatAudioClock(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return minutes + ":" + (rest < 10 ? "0" + rest : String(rest));
}

/**
 * The read-only view of one memo. The timeline card is a preview — long notes
 * collapse and the body is a glance — so a note worth reading in full, or
 * copying out, or acting on (pin, edit, delete) gets a page of its own.
 *
 * The page is deliberately dumb: it fetches once, renders, and offers actions
 * that either change the memo in place or hand off to the editor/timeline.
 */
Page({
  data: {
    loading: true,
    error: "",
    /** "light" or "dark"; bound to the root's data-theme so tokens retint. */
    theme: "light",
    memoId: 0,
    content: "",
    /** rich-text node array for the rendered view; rebuilt on load/edit. */
    nodes: [],
    /** False shows the raw body, true shows the rendered Markdown subset. */
    rendered: false,
    tags: [],
    /** File/audio links in the body, rendered as tappable controls. */
    attachments: [],
    /** The audio clip the in-page player is attached to, or "". */
    audioUrl: "",
    audioName: "",
    audioPlaying: false,
    audioCurrent: 0,
    audioDuration: 0,
    audioPercent: 0,
    audioCurrentText: "0:00",
    audioDurationText: "0:00",
    pinned: false,
    edited: false,
    createdText: "",
    updatedText: "",
    busy: false,
  },

  onLoad(query) {
    const app = getApp();
    const theme = app.getTheme();
    this.setData({ theme });
    app.applyThemeUi(theme);
    const id = query && query.id ? Number(query.id) : 0;
    if (!id) {
      this.setData({ loading: false, error: "缺少备忘编号" });
      return;
    }
    // The editor this page may open announces a save through its event channel.
    // Listening here means returning from an edit repaints this page with the
    // memo as it now is, instead of the stale copy loaded on entry.
    const channel = this.getOpenerEventChannel && this.getOpenerEventChannel();
    if (channel && typeof channel.on === "function") {
      channel.on("memo:saved", (payload) => this.onSaved(payload));
    }
    this.load(id);
  },

  /**
   * Patches the page after the editor saved this memo. The payload carries the
   * server's row when there is one, so the body, tags, and edit time all come
   * from the truth rather than a guess.
   */
  onSaved(payload) {
    if (!payload || Number(payload.id) !== this.data.memoId) return;
    const content =
      payload.content !== undefined && payload.content !== null
        ? payload.content
        : this.data.content;
    const tags = Array.isArray(payload.tags) ? payload.tags : this.data.tags;
    // An edit is only "edited" once the server says the timestamps differ.
    const edited =
      payload.updatedAt !== undefined && payload.updatedAt !== null
        ? Boolean(payload.updatedAt)
        : this.data.edited;
    if (content !== this.data.content) this.resetAudio();
    this.setData({
      content,
      tags,
      attachments: extractAttachments(content),
      edited,
      updatedText: edited ? "刚刚" : "",
    });
    // Keep the rendered view in step with the freshly saved body.
    if (this.data.rendered) this.setData({ nodes: this.buildNodes(content) });
  },

  /**
   * Builds the rich-text node tree for one body. Relative image sources
   * ("/api/media/...") are resolved against the server this program is talking
   * to, so the picture loads without the memo storing an absolute host name.
   */
  buildNodes(content) {
    const baseUrl = getApp().globalData.baseUrl || "";
    return mdToNodes(content, this.data.theme, { baseUrl });
  },

  /**
   * Fetches the memo. A retry must not fire a second request while the first is
   * on the wire, or an older answer could paint over the newer one's error.
   */
  async load(id) {
    if (this.loading) return;
    this.loading = true;
    this.memoId = id;
    this.setData({ loading: true, error: "", memoId: id });
    try {
      const memo = await getMemo(id);
      if (!memo || typeof memo.content !== "string") {
        this.loading = false;
        this.setData({ loading: false, error: "这条备忘已不存在" });
        return;
      }
      this.applyMemo(memo);
    } catch (err) {
      this.loading = false;
      this.setData({ loading: false, error: err.message });
    }
  },

  /** Renders a memo object into the page's data. */
  applyMemo(memo) {
    this.loading = false;
    this.resetAudio();
    const tags = Array.isArray(memo.tags) ? memo.tags : extractTags(memo.content);
    const edited = Boolean(
      memo.updated_at && memo.created_at && memo.updated_at !== memo.created_at
    );
    this.setData({
      loading: false,
      error: "",
      content: memo.content,
      nodes: this.buildNodes(memo.content),
      tags,
      attachments: extractAttachments(memo.content),
      pinned: Boolean(memo.pinned),
      edited,
      createdText: formatTime(memo.created_at),
      updatedText: edited ? formatTime(memo.updated_at) : "",
    });
  },

  /**
   * Toggles between the raw body and the rendered Markdown subset. The node
   * array is rebuilt here rather than cached, because the body may have been
   * edited since the last render and mdToNodes is cheap for a memo-sized note.
   */
  onToggleRender() {
    const rendered = !this.data.rendered;
    this.setData({
      rendered,
      nodes: rendered ? this.buildNodes(this.data.content) : this.data.nodes,
    });
  },

  /** Re-reads after a failed load; the id named a real memo once, so retry. */
  onRetryLoad() {
    if (!this.memoId) return;
    return this.load(this.memoId);
  },

  /** Taps the memo body to select/copy its text (user-select is on the text). */
  onCopy() {
    const content = this.data.content;
    if (!content) return;
    wx.setClipboardData({
      data: content,
      success: () => wx.showToast({ title: "已复制", icon: "none" }),
    });
  },

  /** Opens the editor on this memo, carrying the id. */
  onEdit() {
    if (!this.data.memoId) return;
    wx.navigateTo({ url: "/pages/editor/index?id=" + this.data.memoId });
  },

  /** Resolves a memo's relative media URL against this program's server. */
  absoluteMediaUrl(url) {
    if (/^https?:\/\//i.test(url)) return url;
    return (getApp().globalData.baseUrl || "") + url;
  },

  /**
   * Opens one attachment. Audio plays in place; everything else is downloaded
   * and handed to the system viewer, which is the only way a miniprogram can
   * show a PDF or office document.
   */
  onTapAttachment(event) {
    const dataset = event.currentTarget.dataset || {};
    const url = dataset.url;
    if (!url) return;
    if (dataset.kind === "audio") {
      this.playAudio(url, dataset.name || "音频");
    } else {
      this.openFile(url);
    }
  },

  /** Downloads a file and opens it with wx.openDocument. */
  openFile(url) {
    if (typeof wx.downloadFile !== "function") {
      wx.showToast({ title: "当前环境不支持下载", icon: "none" });
      return;
    }
    if (typeof wx.showLoading === "function") wx.showLoading({ title: "下载中" });
    wx.downloadFile({
      url: this.absoluteMediaUrl(url),
      success: (res) => {
        if (typeof wx.hideLoading === "function") wx.hideLoading();
        if (!res || res.statusCode !== 200 || !res.tempFilePath) {
          wx.showToast({ title: "下载失败", icon: "none" });
          return;
        }
        if (typeof wx.openDocument !== "function") {
          wx.showToast({ title: "当前环境不支持预览", icon: "none" });
          return;
        }
        wx.openDocument({
          filePath: res.tempFilePath,
          showMenu: true,
          fail: () => wx.showToast({ title: "已下载,暂不支持预览", icon: "none" }),
        });
      },
      fail: () => {
        if (typeof wx.hideLoading === "function") wx.hideLoading();
        wx.showToast({ title: "下载失败", icon: "none" });
      },
    });
  },

  /**
   * Plays an audio attachment. One context is kept so a second tap replaces the
   * first instead of layering two tracks; leaving the page destroys it.
   */
  playAudio(url, name) {
    if (typeof wx.createInnerAudioContext !== "function") {
      wx.showToast({ title: "当前环境不支持播放", icon: "none" });
      return;
    }
    const src = this.absoluteMediaUrl(url);
    if (this.audio && this.audioSrc === src) {
      if (this.data.audioPlaying) {
        this.audio.pause();
      } else {
        this.audio.play();
      }
      return;
    }
    this.destroyAudio();
    const audio = wx.createInnerAudioContext();
    this.audio = audio;
    this.audioSrc = src;
    this.setData({
      audioUrl: url,
      audioName: name,
      audioPlaying: true,
      audioCurrent: 0,
      audioDuration: 0,
      audioPercent: 0,
      audioCurrentText: "0:00",
      audioDurationText: "0:00",
    });
    if (typeof audio.onError === "function") {
      audio.onError(() => {
        this.setData({ audioPlaying: false });
        wx.showToast({ title: "播放失败", icon: "none" });
      });
    }
    const readDuration = () => {
      const duration = Number(audio.duration) || 0;
      if (duration <= 0) return;
      this.setData({
        audioDuration: duration,
        audioDurationText: formatAudioClock(duration),
        audioPercent: Math.min(
          100,
          Math.round((this.data.audioCurrent / duration) * 100)
        ),
      });
    };
    if (typeof audio.onCanplay === "function") audio.onCanplay(readDuration);
    if (typeof audio.onPlay === "function") {
      audio.onPlay(() => this.setData({ audioPlaying: true }));
    }
    if (typeof audio.onPause === "function") {
      audio.onPause(() => this.setData({ audioPlaying: false }));
    }
    if (typeof audio.onStop === "function") {
      audio.onStop(() => this.setData({ audioPlaying: false }));
    }
    if (typeof audio.onEnded === "function") {
      audio.onEnded(() =>
        this.setData({
          audioPlaying: false,
          audioCurrent: this.data.audioDuration,
          audioCurrentText: formatAudioClock(this.data.audioDuration),
          audioPercent: 100,
        })
      );
    }
    if (typeof audio.onTimeUpdate === "function") {
      audio.onTimeUpdate(() => {
        const current = Number(audio.currentTime) || 0;
        const duration = Number(audio.duration) || this.data.audioDuration;
        // The event fires several times a second; only repaint when the
        // displayed second (or the duration) actually changed.
        if (
          Math.floor(current) === Math.floor(this.data.audioCurrent) &&
          duration === this.data.audioDuration
        ) {
          return;
        }
        this.setData({
          audioCurrent: current,
          audioDuration: duration,
          audioCurrentText: formatAudioClock(current),
          audioDurationText: formatAudioClock(duration),
          audioPercent: duration
            ? Math.min(100, Math.round((current / duration) * 100))
            : 0,
        });
      });
    }
    audio.src = src;
    audio.play();
    wx.showToast({ title: "正在播放 " + name, icon: "none" });
  },

  /** Seeking from the slider: percent of the clip's duration. */
  onSeekAudio(event) {
    const percent = Math.max(
      0,
      Math.min(100, Number(event.detail && event.detail.value) || 0)
    );
    const duration = this.data.audioDuration;
    if (!this.audio || !duration) return;
    const seconds = (duration * percent) / 100;
    if (typeof this.audio.seek === "function") this.audio.seek(seconds);
    this.setData({
      audioCurrent: seconds,
      audioCurrentText: formatAudioClock(seconds),
      audioPercent: percent,
    });
  },

  /** Tears down the current audio context without touching page data. */
  destroyAudio() {
    if (this.audio && typeof this.audio.destroy === "function") {
      this.audio.destroy();
    }
    this.audio = null;
    this.audioSrc = "";
  },

  /** Stops playback and clears the player when the memo itself changes. */
  resetAudio() {
    this.destroyAudio();
    this.setData({
      audioUrl: "",
      audioName: "",
      audioPlaying: false,
      audioCurrent: 0,
      audioDuration: 0,
      audioPercent: 0,
      audioCurrentText: "0:00",
      audioDurationText: "0:00",
    });
  },

  onUnload() {
    this.destroyAudio();
  },

  /** Pins/unpins in place; rolls back if the server refuses. */
  async onTogglePin() {
    const id = this.data.memoId;
    if (!id || this.data.busy) return;
    const next = !this.data.pinned;
    this.setData({ pinned: next, busy: true });
    try {
      await setMemoPinned(id, next);
    } catch (err) {
      this.setData({ pinned: !next, busy: false });
      wx.showToast({ title: err.message, icon: "none" });
      return;
    }
    this.setData({ busy: false });
  },

  /** Confirms then deletes; returns to the timeline on success. */
  async onDelete() {
    const id = this.data.memoId;
    if (!id || this.data.busy) return;
    const confirmed = await new Promise((resolve) => {
      wx.showModal({
        title: "删除这条备忘",
        content: "删除后无法恢复",
        success: (res) => resolve(res.confirm),
        fail: () => resolve(false),
      });
    });
    if (!confirmed) return;
    this.setData({ busy: true });
    try {
      await removeMemo(id);
    } catch (err) {
      this.setData({ busy: false });
      wx.showToast({ title: err.message, icon: "none" });
      return;
    }
    wx.showToast({ title: "已删除", icon: "none" });
    // The memo is gone; the timeline owns the list, so go back to it and let it
    // re-read. navigateBack without a delta leaves the list as it was.
    wx.navigateBack({ delta: 1 });
  },
});
