# 迭代记录 (Iteration Log)

本文件记录每一轮自主迭代的内容，用于最终报告。测试基线随轮次更新。

## 测试基线
- 后端 pytest: 142
- 前端 node:test: 611 (R66 后)
- 产物校验 validate.js: 96

## 已完成轮次 (摘要)

| 轮次 | 主题 | 内容 |
| --- | --- | --- |
| R1–R26 | (前序) | 认证/限流、CRUD、PATCH 语义、标签自动提取+筛选+计数、键集分页、置顶、修订/恢复、导出/导入、内联标签搜索、URL 自动链接、已编辑标记、原地补丁 + 过滤复查、乐观置顶/删除 |
| R27 | 置顶不再刷新时间 | pin-only 的 PUT 不再抬高 `updated_at`；仅内容变化才更新 |
| R28 | Web 时间年份感知 | `formatTime` 跨年显示 `年/月/日`，本年仍紧凑 |
| R29 | 小程序时间年份感知 | `groupByDay` 分组标签跨年补年份 |
| R30 | 阶段审查 | 全量审计后端/双前端/DB/鉴权/安全；无回归、无 N+1、renderBody XSS 安全 |
| R31 | Web 深色模式 | `:root` 变量 + `prefers-color-scheme` + 手动切换；boot 前应用主题 |
| R32 | Web 搜索清除按钮 | 搜索框内联「清除」，有输入才显示；tap 即清空并隐藏 |
| R33 | 小程序快速标签栏 | 编辑器新增快速标签栏，一键在光标处插入 `#tag`（幂等、防重复）；`insertTag` 纯函数 + 测试；修复 `caret` 未绑定到 `data` 的 bug |
| R34 | Web 快速标签栏 | Web 端对齐 R33：composer 上方快速标签条，点击在光标处插入 `#tag`（`insertTag` 纯函数 + 幂等）；CSS + 4 项测试 |
| R35 | 阶段审查 + 微调 | 审查 R31–R34：双前端 `insertTag`/`extractTags` 为刻意镜像（两端无法共享模块），非意外耦合；主题/引导逻辑健全；修复合并 `onContentInput` 的两次 `setData` 为一次（减少每键渲染） |
| R36 | 端到端并发校验 | 启动真实服务器跑 `scripts/e2e_live.py`（41/41 通过）；自建并发探针（8 线程 × 20 备忘）0 错误、标签计数正确；导出/导入往返验证（去重 + 置顶保留） |
| R37 | 修订历史可读时间 | 修订历史面板此前直接显示原始 ISO 串（如 `2026-12-08T09:00:00.000+00:00`）；Web 端 `renderHistory` 改用 `formatTime`；小程序新增 `formatTime` 纯函数（镜像 Web：刚刚/N 分钟前/N 小时前，跨年补年份），编辑器映射 `savedAtText` 供 WXML 渲染；+3 项测试 |
| R38 | Web 单条复制 | Web 备忘卡片新增「复制」按钮（此前仅小程序有）：优先 Clipboard API，回退 `execCommand`，两者都失败时上报错误而非静默；新增 `copyMemo()` 纯逻辑 + 4 项测试（现代路径/回退/失败/空文本） |
| R39 | Web 键盘退出编辑 | 编辑器获得焦点时按 `Esc` 可取消编辑（此前仅能点「取消编辑」按钮）；新备忘按 `Esc` 不误清内容；复用 save-window 沙箱新增 2 项测试 |
| R40 | 阶段审查 | 审查 R36–R39（端到端校验、可读时间、Web 复制、Esc 退出）；后端 113、前端 415、校验 60 全绿；无回归 |
| R41 | Web 实时标签预览 | Web 编辑器随输入实时显示本条备忘将获得的 `#标签`（此前仅小程序有）：新增 `updateTagPreview()` + `composerTags` 节点 + CSS；无标签时隐藏；新增 3 项测试 |
| R42 | 小程序长备忘折叠 | 时间线对超长备忘（>200 字）默认折叠为预览 + 「展开/收起」，避免单条 2 万字备忘拖慢滚动：新增纯函数 `collapseText`（按行/词边界截断）+ `COLLAPSE_MAX`；`expanded` 状态跨渲染保留；WXML/WXSS + 5 项测试 |
| R43 | Web 长备忘折叠 | Web 时间线对齐 R42：超长备忘默认折叠 + 「展开/收起」；`collapseText` 为小程序镜像纯函数，展开态存于 `state.expanded`；新增 4 项测试（截断/折叠/不折叠短备忘/点击展开） |
| R44 | 折叠逻辑双端一致性守护 | 新增 `collapseText` 的 Web↔小程序 parity 测试（8 组输入逐一比对 + 阈值一致性），防止两端折叠结果悄悄分叉；+9 项测试 |
| R45 | 阶段审查 | 审查 R41–R44（Web 标签预览、双端长备忘折叠、折叠 parity）；后端 113、前端 436、校验 61 全绿；无回归 |
| R46 | 小程序未保存修改保护 | 小程序编辑器对齐 Web：编辑已有备忘且有未保存改动时，点「返回」先弹确认（放弃/继续编辑），避免误滑返回丢失改动；新备忘有草稿、不弹确认；`_isDirty`/`_leave` 抽取 + 3 项测试 |
| R47 | 未来时间戳不再显示「刚刚」 | 修复 Web `formatTime` 与小程序的 parity bug：设备时钟偏差导致时间戳落在未来时，Web 版原会把负时长（如 -5 分钟）落进 `diff<60` 分支而显示「刚刚」；改为相对分支仅对已过去的时间生效，未来时间戳回退到绝对日期，与小程序一致；Web/小程序各 +1 项测试 |
| R48 | Web 复制成功提示 | Web 复制此前静默：复制成功与失败无法区分（小程序有 toast）。新增轻量浮动 `flashToast()`——单个复用节点、不进入渲染树、1.8s 后自动隐藏，不触发列表重排；现代/回退两条复制路径成功均提示「已复制」，失败仍走 `state.error`；CSS `.toast` + 2 项测试 |
| R49 | 补齐「历史版本不存在」文案 | 修复错误文案 parity 缺口：后端 `restore_revision` 会返回 `detail="revision not found"`，但 Web `KNOWN_MESSAGES` 与小程序 `MESSAGES` 均未映射，导致用户看到原始英文；两端各补齐映射为「这条历史版本已不存在」；在 parity 测试的 `SERVER_DETAILS` 中补入 `revision not found` 与 `too many login attempts`，守护双端一致 |
| R49b | 消除测试时间炸弹 | `timeline.test.js` 用硬编码 `2026-12-08` 断言「今天/昨天」分组，日期滚到 12-09 后测试失败（生产代码无碍，是测试脆弱）；改为 `daysAgoIso()` 按当天动态生成，套件任何时候跑都成立 |
| R50 | 阶段审查 + 会话切换隐藏 toast | 全面审查 R47–R49：错误文案双端一致、复制提示不重排列表、时间戳 parity 修复无回归。发现并修复：会话结束（`setToken("")`）时若上一个账号的「已复制」仍在淡出，会残留到下个账号屏幕；新增 `hideToast()` 在会话切换时取消定时器并立即隐藏，`hideToast` 对无 `document` 的沙箱环境做防御式判空；web-account-switch / web-login-401 沙箱补 `hideToast`/`toastTimer`；web-copy 新增 1 项 `hideToast` 测试 |
| R51 | 小程序深色模式 | 全量重构小程序配色为 CSS 变量令牌：`app.wxss` 定义 `:root` 浅色 19 枚令牌 + `:root[data-theme="dark"]` 深色覆盖；timeline/editor/login 三个页面 wxss 的硬编码色值全部替换为 `var(--*)`（0 残留）。`app.js` 新增按设备记忆的主题状态（`getTheme/setTheme/readTheme/whenTheme/applyThemeUi`，经 `STORAGE_KEYS.theme` 持久化，未知值回落浅色、幂等不重写）；三页根节点绑定 `data-theme="{{theme}}"`；时间线新增 ☾/☀ 切换按钮；进入各页与切换时调用 `wx.setNavigationBarColor` 同步原生导航栏（深色黑底白字、浅色白底黑字），对无该 API 的运行时做判空；新增 `theme.test.js` 10 项测试（持久化/幂等/启动恢复/损坏回落/切换/导航栏跟随/缺失 API 容错） |
| R52 | 备忘详情页 | 时间线卡片此前只能预览（长文折叠、一眼带过），值得细读/复制/处理的备忘没有归宿。新增 `pages/detail/` 只读详情页：`GET /api/memos/:id` 拉取全文，展示正文（`user-select` 可选中复制）、标签、创建/编辑时间；提供复制、编辑（跳编辑器带 id）、置顶（原地翻转、失败回滚）、删除（确认后删除并返回列表）四个操作；缺 id/备忘不存在给出明确文案而非崩溃。时间线卡片主体点击 `onOpenDetail` 进入详情页（卡片内动作均 `catchtap`，不会误触）。新增 `detail.test.js` 12 项测试；`app.json` 注册新页；validate.js 随页面数自动扩展检查项（62→75） |
| R53 | 手动标签覆盖 | 小程序编辑器的标签此前只能靠正文 `#标签` 自动提取，用户无法手动补充/修正标签。重构为「正文提取 ∪ 手动输入」模型：新增 `manualTags`/`tagInput` 状态，独立标签输入框（空格/逗号/# 分隔、去重、小写、上限 24 输入/20 生效），手动 chip 可点击移除，快捷标签改为加入手动列表；编辑已有备忘时从服务端标签反向播种手动列表（正文里没有的才进手动区，不覆盖 `data.tags`）；恢复历史版本同样播种。保存时 `effectiveTags()` 合并去重后提交。新增 `manual-tags.test.js` 8 项测试，`lifecycle.test.js` 快捷标签用例改为新契约 |
| R54 | 小程序 Markdown 渲染 | 备忘录此前只能以纯文本展示，Markdown 语法（标题/加粗/代码/链接/列表）原样露出。新增 `utils/md.js`：无依赖的 Markdown 子集渲染器，输出微信 `rich-text` 节点数组（标题 #..######、围栏代码块、引用、有序/无序列表、水平线、段落、行内 加粗/斜体/代码/链接/裸 URL），所有文本经 `escapeXml` 转义杜绝节点注入，仅 http(s) 链接可点，节点数/文本长/围栏行数均有上限防超大备忘卡死。详情页新增「渲染排版/查看原文」切换，渲染视图随编辑保存同步重建。新增 `markdown.test.js` 23 项测试 + `detail.test.js` 2 项切换测试 |
| R55 | 阶段审查 + md.js 重构 | 审查 R51–R54：发现并修复 md.js 三处问题——① `segments` 初始化重复导致每个非代码段被渲染两次；② `findMarker` 的 bold/italic 判定依赖 `pattern.source` 前缀，italic 正则带 `(^|[^*])` 前缀导致 bold 被误判为 italic；③ `linkAttrs` 把 `data-href` 拼进 `style` 属性。重构：`inlineRuns`/`inlineChildren` 合并为带 `opts.emphasis` 的单一函数，删除死代码 `STYLE.code`；链接改为真 `<a href>` 节点（仅 http(s)），emphasis 内递归禁用 emphasis 防标记重匹配。新增防御性测试（undefined/空对象/未闭合围栏/空标记）。回归：前端 499、后端 113、校验 77 全绿 |
| R56 | Web 手动标签 parity | 小程序 R53 已支持手动标签，web 端仍只从正文 `#标签` 提取，双端能力不对等。补齐 web 端：新增 `splitTagInput()`/`effectiveTags()` 纯函数（与小程序同契约：空白/逗号/# 分隔、去小写、去重、上限 24 输入/20 生效）；composer 加手动标签输入框（Enter 提交为 chip）+ 手动 chip 区（点击移除）；快速标签点击改为加入手动列表而非插入正文；`submitMemo`/`updateTagPreview` 改用 `effectiveTags()` 合并提交与预览；`openEditorFor` 从服务端标签反向播种手动列表（正文没有的才进），`cancelEdit` 清空。新增 `web-manual-tags.test.js` 11 项测试；同步更新 16 个 web 沙箱测试的绑定列表与 `web-quick-tag`/`web-tag-preview` 的旧契约用例 |
| R57 | Markdown 渲染适配深色模式 | R51 深色模式的遗漏：`utils/md.js` 的代码块/引用/链接/行内代码色值是硬编码浅色（`#33312B` 深字、`#F1F0EA` 浅底），暗色模式下深字落在暗背景上几乎不可读。重构为 `stylesFor(theme)` 按主题生成色板（暗色：`#E8E8E6` 字/`#232529` 底/`#9A9A95` 引用/`#5FA98F` 链接），`mdToNodes(content, theme)` 接收主题并在渲染前设定当前色板（同步渲染，单线程安全），详情页三处调用传入 `this.data.theme`。新增 3 项主题测试（暗色色板/未知主题回落浅色/默认浅色） |
| R59 | 标签重命名 / 合并 | 错打或同义的标签把时间线切碎（`#work` 与 `#job` 各占一栏）。新增 `POST /api/tags/rename`：两端名字都经 `normalize_tag` 规范化（`#Work ` 即 `work`），源标签必须是当前账户用过的（与 `/api/tags` 同口径的按 `creator_id` 归属校验），整段在一个事务内完成——把当前账户的源链接迁到目标、同一备忘同时带两端时只保留一条（主键去重）、源行仅在**全局**无人使用后才删除（`memo_tags` 的 `ON DELETE CASCADE` 意味着源行还有别的账户在用就不能删，否则会连带删掉别人的链接）。返回重命名后的完整标签列表。小程序：时间线标签栏长按弹可编辑对话框重命名，原标签若正被筛选则筛选跟随到新名，搜索框内联 `#旧标签` 一并改写。Web：标签芯片（标签栏与备忘内）右键弹出重命名提示，激活筛选与内联搜索同样跟随。双端 `MESSAGES`/`KNOWN_MESSAGES` 补齐 `tag not found`/`tag unchanged`/`tag required`，parity 测试锁定。新增后端 8 项、`timeline.test.js` 4 项、`web-tag-rename.test.js` 6 项测试；validate 随新 bind 处理自动 +1 |
| R60 | Web Markdown 渲染 | Web 时间线此前只把裸 URL 变成链接，标题/加粗/代码/列表原样露出。新增 `renderMarkdownBody()`：与小程序 `utils/md.js` 同子集的 Markdown 渲染器（标题、围栏代码、引用、有序/无序列表、水平线、段落；行内 加粗/斜体/代码/链接/裸 URL），**全部用 `createElement`/`createTextNode` 构建节点，无任何 HTML 字符串解析**，只有经 `https?://` 校验的 href 才会成为属性——`<script>`、`javascript:` 一律保持文本，杜绝 XSS。无 Markdown 的正文仍交给 `renderBody()`，纯文本备忘的渲染结果与旧版完全一致；折叠预览仍走纯文本（半个标题不是预览）。节点预算为全局计数（一个含上千 `<li>` 的列表也受 200 上限约束）。CSS 新增 `.memo-md` 系列并全部走主题令牌（深色模式自动适配）。新增 `web-markdown.test.js` 14 项测试（各类块/行内、javascript: 拒绝、尾随标点、XSS、上限、CRLF）；同步给 7 个 web 沙箱补 `renderMarkdownBody` 绑定 |
| R61 | 小程序时间线长按快捷操作 | 卡片上的复制/置顶/编辑/删除此前要精确点到行内小字，移动端体验差。新增 `bindlongpress` → `wx.showActionSheet` 快捷菜单（复制 / 置顶或取消置顶 / 编辑 / 删除），把四个动作按 id 抽成 `copyMemoFor`/`togglePinFor`/`editMemoFor`/`deleteMemoFor`，行内控件与长按菜单共用同一实现；长按后 600ms 内抑制随后的 tap，避免选完动作又跳进详情页。harness 新增 `showActionSheet` 记录与 `__actionIndex` 驱动。新增 6 项时间线测试（菜单项、复制、置顶、编辑、删除、抑制误触） |
| R62 | 图片附件 | 备忘此前只能纯文本。后端新增 `POST /api/media`（原始字节上传，免 multipart 依赖；按魔数识别 png/jpeg/gif/webp；5MB 上限；SHA-256 内容寻址去重）与 `GET /api/media/{name}`（HMAC 签名校验，签名错/缺一律 404，命中后长缓存）；签名密钥持久化在新增的 `meta` 表，重启不失效；媒体目录默认在数据库同级的 `media/`，可用 `MEMO_LITE_MEDIA` 覆盖；`/api/health` 公布 `media_max`。小程序编辑器新增「插入图片」：`chooseMedia` 选图 → 读 ArrayBuffer → 上传 → 在光标处插入 `![图片](url)`；详情页 `md.js` 渲染 `img`（相对 URL 按 baseUrl 解析），时间线预览把图片标记折叠为「🖼 图片」。Web 端：隐藏文件输入 + 图片按钮、原字节 `fetch` 上传、光标处插入、`renderMarkdownBody` 渲染 `img`（仅 https 或 `/api/media/` 允许），折叠预览同样折叠标记。双端补 `file too large`/`empty file`/`unsupported image type`/`media not found` 文案并被 parity 测试锁定。新增后端 9 项、`web-media.test.js` 6 项、`media.test.js` 8 项、`markdown.test.js` 4 项、`web-markdown` 2 项测试 |
| R63 | 标签管理页 + 阶段审查 | 补上可发现的「标签管理页」（R59 只有长按/右键快捷入口）：新增 `pages/tags/`，时间线顶栏「标签」进入；列出全部标签与计数，点一行弹可编辑对话框改名，输入已有标签名即合并；成功/失败都重新读取列表（标签可能已在另一台设备消失）。新增 `tags-page.test.js` 6 项测试。同时完成 R61–R62 及四项延续需求的阶段审查（见下方报告），全量回归：后端 130、前端 570、校验 91。 |
| R64 | 媒体生命周期 + 触屏长按 + 文件/音频附件 | 三项收尾一起落地。① **媒体生命周期**：`POST /api/media/cleanup` 扫描全库备忘与历史版本，删除无人引用的媒体（按 SHA-256 前缀识别原图与其缩略图，1 小时宽限期保护正在上传的文件）；`GET /api/export?include_media=true` 返回 ZIP（`memo-lite-backup.json` + `media/` 原图/缩略图），纯 JSON 导出保持默认不变。Web 顶栏新增「完整备份」「清理」，小程序顶栏新增「备份」（下载 ZIP → `shareFileMessage` 发送文件）与「清理」（确认后调用清理接口）。② **Web 触屏长按**：新增 `bindLongPress()`（Pointer/Touch 双绑定、移动 10px 取消、长按后 550+150ms 抑制随后的 click），标签栏与备忘内标签同时支持长按/右键改名，修掉触屏浏览器只有右键入口的问题。③ **附件扩展**：媒体上传支持 `kind=image|audio|file`，音频按魔数识别 mp3/m4a/ogg/wav，普通文件扩展名白名单消毒、未知回落 `.bin` 且一律 `Content-Disposition: attachment`；图片上传生成 480px JPEG 缩略图（Pillow，缺失时自动回退原图），`GET /api/media/{name}?thumb=1` 读取。小程序编辑器新增「插入附件」（`chooseMessageFile`，图片上传前 `wx.compressImage` 压缩），详情页把文件/音频链接渲染为可点控件（文件下载后 `openDocument`，音频 `InnerAudioContext` 播放，离开页面销毁）；Web composer 新增「附件」按钮、Canvas 压缩（最长边 1920、JPEG 0.82、压缩后更大则保留原图）、文件/音频 Markdown 链接。双端补 `unsupported audio type`/`unsupported media kind` 文案。新增后端 8 项、`web-media` 5 项、`web-tag-rename` 4 项、`media` 6 项、`attachments` 6 项、`detail` 6 项、`export` 4 项测试 |
| R66 | 已知限制收尾 | ① **音频播放器**：详情页音频附件从「点一下播放」升级为完整控制——播放/暂停/继续、当前时间与总时长（mm:ss）、进度百分比、`slider` 拖动定位，`onCanplay/onTimeUpdate/onEnded/onError` 全接入；同一段音频二次点击原地暂停，切换另一段才销毁旧上下文，切备忘/离开页面自动停止。② **流式 ZIP 导出**：导出改用 `SpooledTemporaryFile`（小备份在内存、大备份自动落盘）+ `StreamingResponse` 64KB 分块，不再一次性把整个 ZIP 拷进 RAM。③ **ZIP 直接导入**：新增 `POST /api/import/zip`，校验压缩包大小/成员数/解压总量，只接受根目录 JSON 与 `media/<sha>.<ext>`，拒绝路径穿越；导入时把正文里的旧 `?sig=` 全部改写成本机 HMAC 签名（否则换服务器后图片永远 404），按正文去重并保留标签/置顶；Web 导入选择器与小程序「备份」菜单都能直接恢复 ZIP，响应新增 `media_restored`。④ **旧图缩略图回填**：`GET /api/media/{name}?thumb=1` 在预览缺失时按原图即时生成，旧图片无需迁移。⑤ 新增 `invalid backup file`/`backup json missing`/`backup too large` 双端文案并被 parity 锁定。新增后端 4 项、`web-import` 3 项、`detail` 4 项、`export` 2 项测试。清理仍保持全库范围（内容寻址文件可能被多账号共享，按账号删会误伤他人，这是刻意的安全语义）。 |

## 阶段审查报告 (R65, 覆盖 R64)
- **生命周期闭环**：清理只删除「全库备忘 + 历史版本」都不再引用、且落盘超过 1 小时的媒体；缩略图按 SHA-256 前缀跟随原图，不会出现原图还在、预览被误删。审查时发现并修复了一个真实 bug：最初按 `".thumb."` 替换后的扩展名匹配引用，缩略图固定为 `.jpg` 而原图可能是 `.png`，会导致被引用图片的缩略图被清理；改为按哈希前缀比对后修复。
- **导出/迁移**：默认 `/api/export` 仍是纯 JSON（现有导入器不受影响）；`include_media=true` 才返回 ZIP，内含同一份 JSON 与去重后的媒体文件。ZIP 在内存中构建，个人笔记规模（几十 MB）可接受；超大账户应改用后续的流式实现。
- **安全**：普通文件与音频同样使用内容寻址名（`<sha256>.<sanitized-ext>`），扩展名只保留字母数字并映射白名单，未知扩展回落 `.bin`；图片/音频之外一律 `Content-Disposition: attachment`，避免上传的 HTML/PDF 在本站源下被渲染；ZIP 中的路径只来自哈希名，不存在穿越。Markdown 链接只放行 `https?://` 与 `/api/media/`，附件标签中的 `[]`/换行被压平，防止链接语法被文件名截断。
- **兼容与体验**：`POST /api/media` 的默认 `kind=image` 保持旧契约（老客户端不传 kind 仍只接受图片）；小程序 `compressImage`/`shareFileMessage`/`chooseMessageFile` 全部做能力判空，缺失时给出明确文案而不是崩溃；Web 的 Canvas 压缩在 `createImageBitmap`/`toBlob` 不可用时直接回退原文件。
- **回归**：后端 138、前端 602、校验 95 全绿；新增测试覆盖清理宽限期/引用保护、ZIP 内容、音频/文件上传、缩略图读取、附件下载/播放、触屏长按取消与点击抑制、文件名消毒。
- **剩余风险**：附件播放暂无进度/暂停 UI（点一次播放、再次点会重建上下文）；清理是全安装范围而非按账号（内容寻址文件可能被多账号共享，这是刻意的安全选择）；ZIP 导出尚未支持直接再导入（可解压后导入其中的 JSON）；旧图片没有缩略图，`thumb=1` 会回退原图。

## 阶段审查报告 (R63, 覆盖 R61–R62 及四项延续需求)
- 四项需求全部落地：① Web Markdown 渲染（R60，纯 DOM，无 `innerHTML`）；② 小程序时间线长按快捷操作（R61，复制/置顶/编辑/删除）；③ 标签管理（R59 后端重命名/合并 + 小程序长按 + Web 右键，R63 再补独立管理页）；④ 图片附件（R62，上传/签名访问/双端插入与渲染）。
- 架构：媒体上传与标签重命名都在单一事务内完成；媒体是内容寻址（SHA-256）+ HMAC 签名，密钥持久化在 `meta` 表，重启后旧图片仍可读；标签重命名的链接迁移/删除都按 `creator_id` 限定，源行删除前做全局引用检查，避免共享行下误删他人链接。
- 安全：上传按魔数而非客户端声明识别类型；文件名白名单正则杜绝路径穿越；签名错/缺/非法名一律 404；Web 渲染器不解析 HTML 字符串，图片 `src` 仅允许 `https?://` 或 `/api/media/`，`javascript:` 保持文本；小程序 `md.js` 继续对全部文本 `escapeXml`。
- 性能：图片只在展开/详情渲染，时间线预览把标记折叠为「🖼 图片」，不触发图片加载；Markdown 节点有全局预算（200），一个超大列表也受约束；标签重命名成功后只做一次列表重读，失败只提示不重载。
- 兼容：小程序优先 `chooseMedia`、缺失时回退 `chooseImage`；上传走 ArrayBuffer 原始字节，避免 base64 膨胀，也不要求服务端引入 multipart 依赖；Web 端上传文件时直接以 `File` 作为 fetch body。
- 回归：后端 130、前端 570、校验 91 全绿；真实服务 e2e 41/41；额外用真实 socket 验证了媒体上传 201、带签名读取 200 且字节一致、无签名 404、非图片 415。
- 剩余风险：`/api/export` 不含图片字节（正文存的是签名 URL），跨服务器迁移需一并复制 `media/` 目录；Web 的标签重命名入口是右键，触屏浏览器没有等价手势；未实现未被引用媒体文件的清理/回收。

## 阶段审查报告 (R60, 覆盖 R56–R60)
- 架构：标签重命名把「归属校验 + 链接迁移 + 源行清理」收在一个 `database.transaction` 内，并且**在事务内重新读取**源/目标行，不在事务外缓存可能已过期的 id；迁移与删除都按 `creator_id` 限定，避免动到共享标签行下别的账户的链接，源行删除前做全局 `memo_tags` 引用检查（否则 `ON DELETE CASCADE` 会删掉别人的链接）。双端都补齐了三条新 detail 的本地化文案，`parity.test.js` 的 `SERVER_DETAILS` 已锁定。
- 安全：Web Markdown 渲染器不解析 HTML 字符串，只创建文本节点与白名单属性（校验过的 http(s) href）；`javascript:`、`<script>`、属性注入均无路径可达，有测试守护。小程序 `md.js` 的 `escapeXml` 路径保持不变。
- 重复代码：双端的 Markdown 子集是刻意镜像（两端无法共享模块），但规则一致（块级/行内优先级、上限），测试分别覆盖；双端 `splitTagInput`/`effectiveTags` 同样是刻意镜像，已知。
- 回归：R56–R60 全量三套件全绿——后端 121、前端 537、校验 78；`renderBody` 的旧语义（纯文本返回单文本节点、裸链接）由 `web-link` 与 `web-markdown` 双重覆盖。
- 性能：Markdown 渲染仅在全量正文上发生，折叠预览仍是纯文本；全局节点预算 200 防止病态备忘拖垮渲染；Web 标签重命名只在成功后 `refresh()`，失败只置错误不重载列表。
- 剩余风险：媒体附件尚未实现（下一步）；标签重命名的 Web 入口是右键，触屏浏览器没有等价手势（小程序已有长按），后续可补触摸长按。

## 阶段审查报告 (R50, 覆盖 R47–R49)
- 错误文案一致性：后端唯一未被双端映射的 detail `revision not found` 已补齐（Web `KNOWN_MESSAGES` / 小程序 `MESSAGES`），并在 `parity.test.js` 的 `SERVER_DETAILS` 中加入 `revision not found` 与 `too many login attempts`，此后任何新增英文 detail 未被翻译都会被 parity 测试捕获。
- 复制反馈：Web `copyMemo` 两条成功路径（Clipboard API 与 execCommand 回退）均触发 `flashToast("已复制")`，失败仍走 `state.error`；toast 为单个复用节点、`position:fixed` 不进入渲染树、不触发列表重排，1.8s 自动隐藏。
- 时间戳 parity：`formatTime` 的相对分支加 `diff >= 0` 下界，未来时间戳回退绝对日期，Web 与小程序行为一致（各带测试）。
- 状态隔离：新增 `hideToast()` 在 `setToken` 会话切换时清理淡出中的 toast，避免上个账号的「已复制」残留到下个账号；对无 `document` 的沙箱做防御式判空，未破坏 6 个 web 沙箱（补齐 `hideToast`/`toastTimer` 到 names）。
- 测试健壮性：`timeline.test.js` 的「今天/昨天」断言由硬编码日期改为 `daysAgoIso()` 相对当天生成，消除随日历滚动而失败的时间炸弹（仅测试代码，生产逻辑无改动）。
- 回归：后端 113、前端 444、校验 61 全绿；R47–R50 均为增量或纯测试改动，未触碰分页/置顶/删除/导入导出/鉴权等既有路径。
- 架构：无新增耦合；Web/小程序刻意镜像的纯函数（extractTags/splitQuery/insertTag/formatTime/collapseText/describeError）均有 parity 守护。

## 阶段审查报告 (R45, 覆盖 R41–R44)
- 一致性：`collapseText` 在 Web/小程序为刻意镜像，已有 8 组输入 + 阈值的 parity 测试守护；Web 实时标签预览（`updateTagPreview`）与小程序编辑器 `desk-tags` 语义一致。
- 折叠范围正确：仅时间线折叠（Web `renderMemo`、小程序 `withClock`），编辑器与历史面板始终显示全文，避免读改写时截断。
- 状态管理：展开态 Web 存于 `state.expanded[id]`、小程序存于 `this.expanded[id]`，均跨渲染保留；`applyEdit` 原地补丁后 `renderAccumulated` 重算 `expanded`，不丢失用户的展开选择。
- 回归：R43 改动了 5 个 web 沙箱的 `names`（加 `collapseText`/`COLLAPSE_MAX`）与 `state.expanded`，全部 436 项通过确认无破坏；R42 的 WXML 改用 `item.display.text` 由 timeline 测试覆盖。
- 性能：折叠把长备忘的渲染成本从 O(全文) 降到 O(200)，减轻长列表滚动压力；展开为一次性 setData，无额外网络请求。
- 后端：本轮未改后端，113 项全绿确认无隐性回归。

## 阶段审查报告 (R40, 覆盖 R36–R39)
- 一致性：Web 新增「复制」按钮与小程序 `onCopyMemo` 语义一致；`copyMemo` 为纯逻辑（Clipboard API → execCommand 回退 → 失败上报），两端都不会静默失败。
- 可读时间：`formatTime` 在 Web/小程序为刻意镜像（两端无法共享模块），Web 历史面板与小程序历史面板现均显示可读时间而非原始 ISO 串；`now` 可注入便于测试。
- 键盘：Esc 仅在 `state.editingId` 时取消编辑，新备忘不误清内容；与「取消编辑」按钮共用同一 `cancelEdit`，无重复逻辑。
- 回归：R37 的 `savedAtText` 映射未破坏既有历史面板断言；`copyMemo`/Esc 均为增量，未触碰分页/置顶/删除/导入导出等既有路径。
- 性能：复制与 Esc 均不触发额外网络请求；复制成功路径不重渲染（列表未变）。
- 后端：本轮未改后端，113 项全绿确认无隐性回归。

## 阶段审查报告 (R35, 覆盖 R31–R34)
- 架构：后端分层清晰（db/auth/main），双前端各自独立但共享纯函数逻辑（extractTags/splitQuery/insertTag/TAG_MAX 刻意镜像，已有 parity 测试守护）。
- 无 N+1：所有列表路径走 `attach_tags_many`。
- 安全：`renderBody` XSS 安全（仅自动链接 http/https）；鉴权 PBKDF2 + 会话 + 登录限流；SQL 全参数化。
- 回归：后端 113、前端 406、校验 60 全绿；R33/R34 新增快速标签栏均带测试。
- 性能：合并编辑器每键两次 `setData` 为一次；快速标签条仅在标签变化时重建。
- 数据完整性：修订/恢复原子事务；导入按内容去重、单事务。

## 待办 / 后续方向
- 媒体生命周期：未被任何备忘引用的媒体文件清理/回收，以及导出时可选打包附件
- Web 标签管理的触屏长按入口（当前为右键）
- 附件类型扩展（普通文件、音频），以及图片压缩/缩略图
