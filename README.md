# memo-lite

[![CI](https://github.com/ZhuQuan181/memo-lite/actions/workflows/ci.yml/badge.svg)](https://github.com/ZhuQuan181/memo-lite/actions/workflows/ci.yml)

一个受 Memos 启发的个人速记与知识管理项目，包含 **微信小程序**、**响应式 Web 端** 和 **FastAPI + SQLite 后端**。适合自托管，用来记录想法、待办、读书笔记和日常片段。

## 项目简介

`memo-lite` 把「随手写一条」放在第一位：打开就能写，正文里的 `#标签` 自动整理成分类，时间线按天分组，搜索和标签筛选可以叠加。长笔记会被折叠成预览，点进详情页可以阅读全文、查看历史版本、复制、置顶或删除。

项目提供两种前端，共用同一套 API：

- **微信小程序**：面向移动端，支持深色模式、长按快捷操作、Markdown 渲染、图片/文件/音频附件、ZIP 备份与恢复。
- **Web 端**：零构建的原生页面，支持 Markdown、附件上传、标签管理、完整备份与恢复，适合桌面浏览器。

后端只依赖 FastAPI、SQLite 和 Pillow，数据默认落在本地数据库与 `media/` 目录，不依赖外部服务。

## 功能特性

### 速记与阅读

- 新建、编辑、删除备忘，正文上限由服务端统一约束
- 时间线按「今天 / 昨天 / N 天前 / 日期」分组，支持置顶
- 长备忘自动折叠，详情页可展开阅读全文
- 详情页支持复制、编辑、置顶/取消置顶、删除
- 微信小程序与 Web 端都支持深色模式

### Markdown 与富文本

- 标题、段落、加粗、斜体、行内代码、围栏代码块
- 有序/无序列表、引用、水平线
- 链接、裸 URL 自动成链接
- 图片以 Markdown 图片语法插入并渲染
- Web 端使用 DOM API 逐节点构建，不解析 HTML 字符串
- 小程序端输出 `rich-text` 节点，并对文本做 XML 转义

### 标签、搜索与时间线

- 正文 `#标签` 自动提取，支持手动补充标签
- 标签栏显示计数，点击筛选，再次点击取消
- 搜索支持正文关键词与内联 `#标签`
- 标签重命名/合并：小程序长按标签、Web 右键或长按标签
- 独立标签管理页，可逐条改名或合并
- 键集分页，翻页不会重复或漏项

### 历史版本

- 每次修改正文或标签前自动保存快照
- 历史面板显示可读时间与旧内容
- 一键回滚到任意历史版本，回滚本身也可回滚

### 附件

- 图片、音频、普通文件统一上传
- 内容寻址存储（SHA-256），相同文件只存一份
- 图片自动压缩并生成 480px JPEG 缩略图；旧图片首次请求缩略图时自动回填
- 小程序上传前使用 `wx.compressImage` 压缩；Web 端使用 Canvas 压缩
- 详情页直接播放音频，支持暂停/继续、进度、时长与拖动定位
- 普通文件下载后交给系统查看器打开
- 未引用附件可一键清理（1 小时宽限期，避免误删正在写入的上传）

### 备份与迁移

- 导出纯 JSON：正文、标签、置顶状态
- 导出 ZIP：JSON + 所有被引用的媒体文件与缩略图
- 直接恢复 ZIP：自动重写媒体签名，换服务器后图片链接仍然可用
- 导入按正文去重，保留标签与置顶，整个过程在一个事务内完成
- 小程序可把 ZIP 分享到微信文件传输助手；Web 端直接下载

### 账号与安全

- 注册 / 登录 / 退出，PBKDF2-SHA256 加盐哈希
- Bearer Token 会话，服务端可撤销
- 登录失败按账号 + 来源 IP 限流
- 用户间数据隔离，标签重命名只迁移本账号的关联
- 媒体 URL 使用 HMAC-SHA256 签名，签名错误一律 404
- 非图片/音频附件强制以附件形式下载，避免在本站源下渲染
- Web Markdown 渲染不拼接 HTML，链接只允许 `https?://` 与 `/api/media/`

## 技术栈

| 层 | 技术 |
| --- | --- |
| 后端 | Python 3.12+、FastAPI、SQLite（WAL）、Pillow |
| Web 前端 | 原生 HTML / CSS / JavaScript，无构建步骤 |
| 小程序 | 原生微信小程序（WXML / WXSS / JS） |
| 测试 | pytest、Node.js `node:test`、微信 `miniprogram-ci` schema 校验 |
| CI | GitHub Actions |

## 项目结构

```text
memo-lite/
├── memo_lite/                 # FastAPI 后端
│   ├── main.py                # 路由、媒体、导出/导入
│   ├── models.py              # Pydantic 模型与限制
│   ├── db.py                  # SQLite schema 与连接
│   ├── auth.py                # 密码哈希、会话、登录限流
│   └── static/                # Web 前端（零构建）
├── miniprogram/               # 微信小程序
│   ├── pages/                 # 时间线、编辑器、详情、标签、登录
│   └── utils/                 # API、格式化、Markdown 渲染
├── miniprogram-tests/         # 小程序与 Web 的 node:test 测试
├── tests/                     # 后端 pytest
├── tools/                     # miniprogram-ci 产物校验
└── scripts/                   # 真实服务 HTTP 冒烟测试
```

## 快速开始

### 1. 启动后端与 Web 端

需要 Python 3.12+ 和 [uv](https://docs.astral.sh/uv/)。

```bash
uv sync --extra dev
uv run python -m memo_lite.main
```

浏览器打开 <http://127.0.0.1:8100>，注册账号即可使用。

默认数据库为 `data/memo_lite.db`，媒体目录为数据库同级的 `media/`。

### 2. 运行微信小程序

1. 用微信开发者工具导入 `miniprogram/` 目录。
2. 在登录页填写后端地址；本机调试可用 `http://127.0.0.1:8100` 并勾选「不校验合法域名」。
3. 真机或正式环境需要把后端部署到已备案的 HTTPS 域名，并在小程序后台配置 request/uploadFile/downloadFile 合法域名。

小程序不依赖第三方 npm 包。

## 配置

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `MEMO_LITE_HOST` | `127.0.0.1` | 监听地址 |
| `MEMO_LITE_PORT` | `8100` | 监听端口 |
| `MEMO_LITE_DB` | `data/memo_lite.db` | SQLite 数据库路径 |
| `MEMO_LITE_MEDIA` | 数据库同级 `media/` | 图片、音频、文件存储目录 |

示例：

```bash
MEMO_LITE_HOST=0.0.0.0 \
MEMO_LITE_PORT=8100 \
MEMO_LITE_DB=/srv/memo-lite/memo.db \
MEMO_LITE_MEDIA=/srv/memo-lite/media \
uv run python -m memo_lite.main
```

## API 概览

除 `GET /api/health`、`POST /api/signup`、`POST /api/login` 外，其余接口都需要：

```http
Authorization: Bearer <token>
```

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `POST` | `/api/signup` | 注册 |
| `POST` | `/api/login` | 登录，返回 token |
| `POST` | `/api/logout` | 撤销当前 token |
| `GET` | `/api/me` | 当前用户 |
| `GET` | `/api/memos` | 列表，支持 `q`、`tag`、`limit`、`cursor` |
| `POST` | `/api/memos` | 新建备忘 |
| `GET` | `/api/memos/{id}` | 单条备忘 |
| `PUT` | `/api/memos/{id}` | 更新（PATCH 语义） |
| `DELETE` | `/api/memos/{id}` | 删除 |
| `GET` | `/api/memos/{id}/revisions` | 历史版本 |
| `POST` | `/api/memos/{id}/restore/{rid}` | 回滚到历史版本 |
| `GET` | `/api/tags` | 标签与计数 |
| `POST` | `/api/tags/rename` | 重命名或合并标签 |
| `POST` | `/api/media` | 上传图片/音频/文件 |
| `GET` | `/api/media/{name}` | 按签名 URL 读取；`?thumb=1` 读缩略图 |
| `POST` | `/api/media/cleanup` | 清理未引用附件 |
| `GET` | `/api/export` | 导出 JSON；`?include_media=true` 导出 ZIP |
| `POST` | `/api/import` | 导入 JSON |
| `POST` | `/api/import/zip` | 直接恢复 ZIP（重写媒体签名） |
| `GET` | `/api/health` | 健康检查与服务端限制 |

## 测试

```bash
# 后端
uv run pytest -q

# 小程序 + Web
cd miniprogram-tests && node --test *.test.js

# 小程序产物校验（需要先安装 tools 依赖）
cd tools && npm ci && node validate.js
```

真实服务冒烟测试：

```bash
MEMO_LITE_PORT=8150 MEMO_LITE_DB=/tmp/e2e.db uv run python -m memo_lite.main
E2E_PORT=8150 uv run python scripts/e2e_live.py
```

CI 在每次 push 到 `main` 和 pull request 时运行：

- 后端 pytest
- 小程序 + Web 的 `node:test`
- 微信 `miniprogram-ci` schema / 语法 / 绑定校验

## 数据与迁移

- 数据库与媒体目录都在本机，备份时建议同时保留两者。
- 纯 JSON 备份只包含正文、标签和置顶状态，不包含媒体字节。
- ZIP 备份包含 `memo-lite-backup.json` 与 `media/`，可以直接通过 `/api/import/zip` 恢复。
- ZIP 导入会把备份中的旧媒体签名替换成目标服务器的签名，因此跨服务器恢复后图片仍然可读。
- 未被任何备忘或历史版本引用的媒体可以通过清理接口删除；清理是全库范围，因为内容寻址文件可能被多个账号共享。

## 已知限制

- 音频播放器提供播放/暂停、进度与拖动，但不支持后台播放和播放列表。
- ZIP 导出使用临时文件与分块响应，超大账户仍建议分多次导出。
- 小程序端受平台限制，文件选择来自微信聊天记录，不能直接浏览设备文件系统。
- 正式环境需要自行准备 HTTPS 域名、反向代理与备案。
