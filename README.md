# memo-lite

一个仿 memos 的轻量备忘时间线应用。后端 FastAPI + SQLite,两个前端:
零构建原生 Web 版(`memo_lite/static`)和微信小程序版(`miniprogram`)。

## 快速开始

```bash
cd /home/zq/code/memo-lite
uv sync --extra dev
uv run python -m memo_lite.main        # 监听 127.0.0.1:8100
```

浏览器打开 <http://127.0.0.1:8100>,注册账号即可使用。

数据默认落在 `data/memo_lite.db`(SQLite,WAL 模式)。改路径:

```bash
MEMO_LITE_DB=/path/to/db.sqlite uv run python -m memo_lite.main
MEMO_LITE_PORT=9000 MEMO_LITE_HOST=0.0.0.0 uv run python -m memo_lite.main
# 图片/音频/文件默认存在数据库同级的 media/ 目录;要换位置:
MEMO_LITE_MEDIA=/path/to/media uv run python -m memo_lite.main
```

## 功能

- 账号注册 / 登录 / 退出(PBKDF2-SHA256 加盐哈希)
- 备忘增删改查,纯文本正文,URL 在 Web 阅读区自动成链接
- `#标签` 自动从正文提取,也可显式传 `tags`
- 全文搜索、按标签筛选、标签计数;搜索框里的 `#标签` 会当作标签筛选
- 编辑历史:每次改正文/标签前自动存快照,可查看并一键回滚(回滚本身也可回滚)
- 置顶:被置顶的备忘单独成区排在最前,导出/导入都保留置顶状态
- 搜索里的 `%` 和 `_` 按字面匹配,不当 LIKE 通配符
- 列表按 `created_at` + `id` 排序,翻页不会重复或漏项
- 标签在写入和筛选两条路径上走同一套规范化(去 `#`、转小写、24 字截断),
  所以按客户端刚发出的那个字符串筛选也能命中
- 用户名先 `strip()` 再查重,`" alice "` 和 `"alice"` 不会并存
- 用户间数据完全隔离
- 内联删除确认(不使用原生 `confirm`,避免阻塞 WebView)
- `PUT /api/memos/{id}` 是 PATCH 语义:只传 `content` 则标签不变,只传 `tags` 则正文不变,空对象什么都不改
- 登录失败按账号+来源 IP 限流(5 次 / 5 分钟),避免暴力猜密码
- 备忘正文上限 20000 字,由服务端强制;两个前端都从 `/api/health` 读取该上限,而不是硬编码
- `Authorization` 的 `Bearer` 前缀大小写不敏感(RFC 7235),省略前缀也接受
- 两个前端的服务端错误文案一致:已知 detail 映射成中文,未知 detail 原样透出
- 迟到的响应会被丢弃:切换筛选或翻页时,已发出的旧请求不再覆盖新结果
- 导出 / 导入:一条请求把整个账号打包成 JSON,导入按正文去重且全程一个事务;
  `?include_media=true` 额外打包媒体字节为 ZIP
- 附件:图片、音频、普通文件统一内容寻址存储 + 签名 URL,图片自动生成缩略图;
  未引用媒体可一键清理

## API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/signup` | 注册,返回用户 |
| POST | `/api/login` | 登录,返回 Bearer token |
| POST | `/api/logout` | 注销当前 token |
| GET | `/api/me` | 当前用户 |
| GET | `/api/memos` | 列表,支持 `q`(可含 `#标签`) / `tag` / `limit` / `cursor` |
| POST | `/api/memos` | 新建 |
| GET | `/api/memos/{id}` | 单条 |
| PUT | `/api/memos/{id}` | 更新(PATCH 语义,可改 `content` / `tags` / `pinned`) |
| DELETE | `/api/memos/{id}` | 删除 |
| GET | `/api/memos/{id}/revisions` | 该备忘的历史版本(新→旧) |
| POST | `/api/memos/{id}/restore/{rid}` | 回滚到某个历史版本 |
| GET | `/api/tags` | 标签及计数 |
| POST | `/api/tags/rename` | 重命名或合并标签(`from` → `to`) |
| POST | `/api/media` | 上传图片/音频/文件(`kind=` + `name=` 可选,返回签名 URL) |
| GET | `/api/media/{name}` | 按签名 URL 读取;`?thumb=1` 读取图片缩略图 |
| POST | `/api/media/cleanup` | 删除全库都未引用的媒体(1 小时宽限期) |
| GET | `/api/export` | 导出整个账号为 JSON;`?include_media=true` 返回含媒体的 ZIP |
| POST | `/api/import` | 从 JSON 备份导入(按正文去重) |
| POST | `/api/import/zip` | 直接恢复 ZIP 备份(重写媒体签名,按正文去重) |
| GET | `/api/health` | 健康检查 |

除 `health`、`signup`、`login` 外均需 `Authorization: Bearer <token>`。

媒体是内容寻址存储 + 签名 URL,正文里存的是 URL 而不是字节。默认的
`/api/export` 仍是纯 JSON(便于直接导入);跨服务器迁移媒体时使用
`/api/export?include_media=true` 下载 ZIP,再用 `/api/import/zip` 直接恢复
(备份里的旧签名会在导入时换成本机签名);也可以解压后导入其中的
`memo-lite-backup.json` 并手动复制 `media/` 目录。

## 测试

```bash
uv run pytest -q                      # 后端 API 测试(约 142 项)
cd miniprogram-tests && node --test *.test.js   # 小程序 + Web 前端测试(约 611 项)
cd tools && node validate.js          # 小程序产物校验(约 96 项,官方 JSON Schema)
```

还有一套针对**真实运行中的服务**的 HTTP 验证,覆盖 TestClient 测不到的
部分(uvicorn、wire 格式、机器上的代理设置):

```bash
MEMO_LITE_PORT=8150 MEMO_LITE_DB=/tmp/e2e.db uv run python -m memo_lite.main
E2E_PORT=8150 uv run python scripts/e2e_live.py    # 41 项
```

`scripts/e2e_live.py` 会自建一次性用户名,可反复对同一个库运行。
注意它内部显式绕开代理,否则本机的 `ALL_PROXY` 会把 localhost 的 POST 变成 502。

**必须指向刚启动的那个服务**:如果端口上跑的还是改代码之前的进程,新加的检查
会失败。`lsof -i :8150` 确认后重启,或干脆换个端口。

前端侧的测试都在 `miniprogram-tests/` 下(零依赖):

| 文件 | 覆盖 |
| --- | --- |
| `timeline/edit/login/session/...` | 页面逻辑与网络层 |
| `tag-parity.test.js` | 两端 `extractTags` **行为级**一致(20 组用例实跑对比) |
| `parity.test.js` | 两端**同一 detail 同一文案**,不会一端漏出英文 |
| `web-parity.test.js` | Web 端空状态、长度校验 |
| `limits.test.js` | 客户端 cap 跟随 `/api/health` |
| `web-paging.test.js` | 分页窗口、追加不丢行、失败回退、**丢弃迟到响应** |
| `web-edit.test.js` | 编辑走 `PUT` 而非 `POST`;草稿的存取与清理 |
| `draft.test.js` | 退出登录会清掉未保存草稿,不会留给下一个账号 |
| `count.test.js` | 编辑器字数上限实时提示 |
| `page-error.test.js` | 分页失败不再把已读到的内容换成全屏报错 |
| `filter-race.test.js` | 搜索防抖窗口内的分页不会把两个查询的结果拼在一屏 |
| `boot-session.test.js` | `/api/me` 失败区分「会话已死」与「网络抖了一下」 |
| `delete-window.test.js` | 删除失败保留已翻页的分页窗口,不把列表拉回第一页 |
| `stale-search.test.js` | 清除搜索/切换标签会取消尚未触发的搜索请求 |
| `web-firstload.test.js` | 加载失败的重试真的会重读,不会是个哑按钮 |
| `web-account-switch.test.js` | 换账号不会看到上一个账号的草稿,也不会 PUT 到别人的备忘 |
| `timeline-timezone.test.js` | UTC 时间戳在非 UTC 时区下不会让备忘消失或错标日期 |
| `web-search-repaint.test.js` | 搜索框重绘不吞掉正在输入的字,换账号也不残留 |
| `web-save-window.test.js` | 新备忘保存后回到第一屏并看得见它;编辑保留当前窗口 |
| `web-tag-toggle.test.js` | 再点一次当前标签即取消筛选,与小程序同一手势 |
| `web-error-dup.test.js` | 同一条失败只说一遍,不会在空状态里叠两次 |
| `web-login-fault.test.js` | 登录拿到 token 后取身份失败,仍有错误提示和重试 |
| `web-login-401.test.js` | 密码输错说"密码不对",不会误报登录过期 |

## 微信小程序

`miniprogram/` 是小程序端,不依赖任何 npm 构建,可直接导入开发者工具。

```
miniprogram/
  app.js / app.json / app.wxss / project.config.json / sitemap.json
  pages/login      登录与注册,可配置服务器地址,可测试连接
  pages/timeline   时间线,墨线主轴、标签栏、搜索、下拉刷新、触底分页、
                   编辑、复制、删除,显示当前登录用户
  pages/editor     写备忘或改备忘,实时提取 #标签,新备忘自动存草稿
  utils/api.js     网络层,统一 token、错误文案、输入校验
  utils/format.js  标签提取、按天分组、时间格式化
```

### 小程序功能清单

- **登录/注册**:可配置服务器地址,提交前先测连接,凭证输入本地校验
- **时间线**:按天分组(今天/昨天/N 天前/日期),墨线主轴,下拉刷新,触底分页
- **搜索**:输入防抖 350ms,与标签筛选可叠加
- **标签栏**:显示每个标签的备忘数,点选筛选,再点取消
- **标签管理页**:顶栏「标签」进入,逐条改名或合并;标签栏长按也可直接改名
- **写备忘**:正文里的 `#标签` 实时提取成 chips,字数统计
- **改备忘**:时间线条目上的"编辑",走 `PUT`,不污染新建草稿
- **备忘详情**:点卡片主体进入只读详情页,全文展示、复制、置顶、编辑、删除一站处理
- **Markdown 渲染**:详情页一键在原文与排版视图间切换,支持标题/加粗/斜体/代码/链接/列表/引用/代码块,深浅色主题各自适配
- **手动标签**:编辑器的独立标签框(空格/# /逗号分隔)与正文 `#标签` 提取合并提交,快速标签点击即入手动列表
- **复制**:`wx.setClipboardData`,用 `catchtap` 避免误触整行
- **长按快捷操作**:长按卡片弹出 复制/置顶/编辑/删除,不必精确点小字
- **图片/文件/音频附件**:编辑器「插入图片」「插入附件」;图片上传前 `wx.compressImage` 压缩,详情页渲染图片并把文件/音频链接变成可点控件;音频带播放/暂停、进度、时长与拖动定位;上限由 `/api/health` 公布
- **备份与清理**:顶栏「备份」菜单可下载含媒体的 ZIP(分享到微信文件传输助手)或直接选择 ZIP 备份恢复;「清理」确认后删除未被引用的附件
- **删除**:原生确认框,失败会提示原因
- **草稿**:新备忘意外返回不丢内容;编辑已有备忘不写草稿;退出登录会清掉草稿
- **安全区适配**:悬浮按钮和保存栏避开全面屏 home indicator
- **会话**:退出时同时调 `/api/logout` 撤销服务端 token
- **深色模式**:☾/☀ 一键切换,按设备记忆;配色全走 CSS 变量令牌,原生导航栏同步变色

### Web 端功能清单

`memo_lite/static` 是零构建原生 Web 版,和小程序覆盖同一套 API:

- 登录/注册切换,回车提交
- 时间线 + 搜索(防抖 300ms)+ 标签栏(带计数)
- 写备忘、**编辑**、复制、内联删除确认
- **手动标签**:独立标签框 + 快速标签,与正文 `#标签` 提取合并提交
- **标签重命名/合并**:右键或长按标签芯片(标签栏或备忘内)即可改名或并入已有标签
- **Markdown 渲染**:纯 DOM 节点构建(不走 `innerHTML`),标题/加粗/斜体/代码/链接/列表/引用/代码块
- **图片/文件/音频附件**:编辑器「图片」「附件」按钮;图片先经 Canvas 压缩(最长边 1920),文件/音频以 Markdown 链接插入
- **完整备份与清理**:顶栏「完整备份」下载含媒体的 ZIP;导入选择器同时接受 JSON 与 ZIP(ZIP 会直接恢复媒体);「清理」删除未被引用的媒体
- `Ctrl/⌘ + Enter` 保存;字数上限实时跟随 `/api/health`
- **分页**:"加载更多",超过服务端单页上限的老备忘也取得到
- **草稿**:未保存的新备忘在刷新后还能找回来

### 导入步骤

1. 启动后端:`uv run python -m memo_lite.main`(默认 `127.0.0.1:8100`)
2. 微信开发者工具 → 导入项目 → 选择 `miniprogram/` 目录,AppID 用测试号或"无 AppID"
3. 详情 → 本地设置 → 勾选**"不校验合法域名、web-view、TLS 版本以及 HTTPS 证书"**
4. 打开小程序,在登录页填入 `http://127.0.0.1:8100`

### 真机注意

小程序正式环境只允许 HTTPS 且域名需已备案,`wx.request` 无法直连 `http://` 或 IP。
开发期靠上面那个勾选项即可;要真机跑,得把后端挂到已备案的 HTTPS 域名后面,
并在小程序后台把该域名加进 request 合法域名。

### 小程序测试怎么跑

没有微信开发者工具时,`miniprogram-tests/` 用一个自建 `wx` harness 在 node 里跑
页面逻辑(登录跳转、搜索防抖、分页追加、删除确认、401 处理等)。
它只验证页面逻辑与网络层,不渲染 WXML — WXML 由 `binding.test.js` 做结构断言。

**零依赖**,装好 node 就能跑,不需要 `npm install`:

```bash
cd miniprogram-tests && node --test *.test.js
```

### 微信开发者工具(Linux)

腾讯官方只发 Windows 和 macOS 版。实测官方下载接口
(`servicewechat.com/wxa-dev-logic/download_redirect`)对 `linux` / `deb` /
`appimage` 一律不返回 `Location`,所以**没有官方 Linux 版**。

本仓库用两条互补的路子补上这个缺口,都在 `tools/` 下。

#### 1. 装真正的 IDE(免 sudo,免 snapd)

Snap store 上有个社区打包的 `wechat-devtools`(发布者 `msojocs`)。
它本质是个解包的 nwjs 应用,所以可以直接从 store API 拉 `.snap`
文件、`unsquashfs` 解开就跑 —— 不需要 root,也不受 snap confinement 限制:

```bash
tools/snap/fetch-devtools.sh    # 下载 278MB 并解开(约 1 分钟)
tools/wechat-devtools.sh        # 启动
```

启动脚本自己拼好 `LD_LIBRARY_PATH`、`APPDATA` 和 inspector 前端路径,
并做了 `.desktop` 集成(见下)。装完后在 GNOME 应用列表里搜"微信开发者工具"。

需要 `squashfs-tools`(提供 `unsquashfs`)。桌面环境要有 X display;
Wayland 下会走 XWayland。首次启动是扫码登录界面,用小程序开发者账号扫码。

导入本项目:开发者工具 → 导入项目 → 选 `miniprogram/`,AppID 选"测试号"。

#### 无桌面环境:用 Xvfb + CDP 把 IDE 跑起来

服务器上没有 X display 时,IDE 依然可以启动并加载项目 —— 只是看不见。
用 Xvfb 造一个虚拟屏,再开 Chrome DevTools Protocol 端口去点它:

```bash
Xvfb :99 &                                     # 虚拟屏
DISPLAY=:99 tools/wechat-devtools.sh --no-sandbox --remote-debugging-port=9222
DISPLAY=:99 tools/snap/extracted/bin/wechat-devtools-cli open \
    --project "$(pwd)/miniprogram" --lang zh    # 不要传 --port
```

首次启动停在登录页,用 CDP(`http://127.0.0.1:9222/json`)连上去点"游客登录";
要真机预览还得在 设置 → 通用设置 → 安全设置 里打开服务端口。

两个已实测的坑,别重复踩:

- **模拟器白屏是这个 snap 版 IDE 自身的渲染层缺陷,不是项目的问题。**
  用一个只有 `index.wxml` 的 `/tmp/hello-mini` 对照跑过,同样白屏。
  所以白屏不能当作本仓库的回归信号。
- **`miniprogram-automator` 在这个构建上连不上**,自动化只能走 CDP。
  离线校验请用下面的 `validate.js`。

#### 2. 无 IDE 时的离线校验

`tools/validate.js` 用官方 `miniprogram-ci`(微信自己从 DevTools 里抽出的
编译模块)在 CI / 无桌面环境里校验小程序产物:

```bash
cd tools && node validate.js    # 约 96 项
```

检查内容:用**官方 JSON Schema** 校验 `app.json`、每个页面 json、
`project.config.json`、`sitemap.json`;acorn 解析全部 JS;WXML 里的
事件 handler 与 JS 里的方法交叉比对;WXSS 括号平衡。

注意 acorn 6.x 的 `ecmaVersion: "latest"` 会静默挂死,必须传数字 `2020`
(`validate.js` 里已处理并注明)。

## 已知限制

- 会话存内存,重启服务需重新登录
- 分页用 `offset` 而非游标,单页上限 200 条;小程序端每页 20 条,Web 端每页 50 条
- 未做速率限制,不要直接暴露到公网

## 关于本机代理

本机设置了 `ALL_PROXY=http://127.0.0.1:7897`,直接 `curl` 本地服务时 POST
请求会被代理劫持成 502。测试时用 `--noproxy '*'`,或在代码里清掉代理环境变量。
