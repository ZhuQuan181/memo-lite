const { login, signup, ping, syncLimits, validateCredentials } = require("../../utils/api");

Page({
  data: {
    baseUrl: "",
    username: "",
    password: "",
    mode: "login",
    busy: false,
    error: "",
    /** "light" or "dark"; bound to the root's data-theme so tokens retint. */
    theme: "light",
  },

  onLoad() {
    // The gate is the first screen a dark reader may ever see, so it binds the
    // stored scheme here too rather than only on the timeline.
    const app = getApp();
    this.setData({
      baseUrl: app.globalData.baseUrl,
      theme: app.getTheme(),
    });
    app.applyThemeUi(app.getTheme());
  },

  onBaseUrlInput(event) {
    this.setData({ baseUrl: event.detail.value });
  },

  onUsernameInput(event) {
    this.setData({ username: event.detail.value });
  },

  onPasswordInput(event) {
    this.setData({ password: event.detail.value });
  },

  onTapToggle() {
    this.setData({
      mode: this.data.mode === "login" ? "signup" : "login",
      error: "",
    });
  },

  async onTapSubmit() {
    const { baseUrl, username, password, mode, busy } = this.data;
    if (busy) return;
    if (!baseUrl.trim()) {
      this.setData({ error: "请填写服务器地址" });
      return;
    }
    // One validator owns the credential rules so the wording here and the
    // wording the network layer would produce can never drift apart.
    const problem = validateCredentials(username, password);
    if (problem) {
      this.setData({ error: problem });
      return;
    }

    this.setData({ busy: true, error: "" });
    const app = getApp();
    app.setBaseUrl(baseUrl.trim());

    try {
      if (mode === "signup") await signup(username.trim(), password);
      const result = await login(username.trim(), password);
      app.setToken(result.token);
      // The draft is owned by an account. Stamping it here is what lets the
      // same person get their text back after an expired session, and what
      // stops a different account from ever seeing it.
      app.globalData.user = username.trim();
      wx.reLaunch({ url: "/pages/timeline/index" });
    } catch (err) {
      this.setData({ error: err.message });
    } finally {
      this.setData({ busy: false });
    }
  },

  async onTapPing() {
    const { baseUrl } = this.data;
    if (!baseUrl.trim()) {
      this.setData({ error: "请先填写服务器地址" });
      return;
    }
    getApp().setBaseUrl(baseUrl.trim());
    this.setData({ busy: true, error: "" });
    try {
      const info = await ping();
      // Adopt the server's real content cap so local validation and the API
      // cannot disagree about what is savable.
      syncLimits(info);
      wx.showToast({ title: "连接正常", icon: "success" });
    } catch (err) {
      this.setData({ error: err.message });
    } finally {
      this.setData({ busy: false });
    }
  },
});
