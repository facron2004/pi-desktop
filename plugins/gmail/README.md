# Gmail for Pi

在 Pi / Pi Desktop 里直接读写 Gmail：一次 Google OAuth 授权，之后助手就能调用 `gmail_*` 工具搜索、读取、发送和整理邮件。

- 授权走 **OAuth 2.0 回环（loopback）流程**：浏览器里点同意，refresh token 存在本机，不经过对话、不粘贴 token。
- 支持 **PKCE**、`state` 校验、可撤销授权；access token 过期自动刷新。
- 纯 TypeScript 扩展，无运行时依赖（`typebox`、Pi 的扩展 API 由宿主提供）。

## 功能

| 工具 | 作用 |
| --- | --- |
| `gmail_status` | 查看是否已配置 OAuth 客户端、是否已授权、令牌位置、回调地址；`verify: true` 会真正请求 Gmail 校验令牌并显示邮件总数 |
| `gmail_login` | 启动 OAuth 授权（打开浏览器，等待回环回调），保存 refresh token；可顺带保存 clientId / clientSecret |
| `gmail_logout` | 撤销并删除本地令牌（保留 OAuth 客户端，方便下次登录） |
| `gmail_search` | 用 Gmail 搜索语法查邮件，返回 id、发件人、主题、时间、摘要 |
| `gmail_read_message` | 按 id 读取一封邮件：头部、正文（纯文本或 HTML 转文本）、附件列表 |
| `gmail_send` | 发送邮件，支持抄送、密送、HTML、回复到指定 thread；在 Desktop 里默认弹确认框 |
| `gmail_draft` | 只创建草稿，不发送 |
| `gmail_labels` | 列出系统/自定义标签及未读数 |
| `gmail_modify_message` | 给邮件加/去标签：已读、星标、归档、回收站等 |

命令：`/gmail`、`/gmail status`、`/gmail login`、`/gmail logout`。

## 安装

### Pi Desktop

1. 打开 **插件市场**（侧边栏的商店图标）。
2. 「本地插件」区域会列出仓库 `plugins/` 下的包；找到 **Gmail**，点 **安装**。
3. 安装完成后可直接在新会话里让助手使用 Gmail 工具。

打包版把插件放在 `resources/plugins/gmail`，同样会出现在本地插件列表里；也可以在 Pi 的 CLI 里安装：

```bash
pi install "E:\Program\Pi Desktop\plugins\gmail"
```

> 本地插件安装的是这个文件夹本身；之后修改代码无需重新安装，重开会话即可生效。

## 首次授权

### 1. 准备 Google OAuth 客户端（只需一次）

1. 打开 [Google Cloud Console](https://console.cloud.google.com/)，新建或选择一个项目。
2. **API 和服务 → 库**：启用 **Gmail API**。
3. **API 和服务 → OAuth 同意屏幕**：User type 选 **External**，填写应用名和支持邮箱。发布状态为 **测试** 时，把自己的 Gmail 地址加到 **测试用户**。
4. **API 和服务 → 凭据 → 创建凭据 → OAuth 客户端 ID**：应用类型选 **桌面应用**，创建后复制 **client ID**（和 **client secret**）。
5. 回调地址无需手填。桌面应用允许 `http://127.0.0.1` 回环地址；本插件默认使用：
   `http://127.0.0.1:47821/oauth2callback`
   如果 47821 被占用，会自动换一个随机端口；那种情况下错误信息里会给出实际回调地址。

### 2. 让助手登录

直接对助手说：

> 帮我登录 Gmail，clientId 是 xxx，clientSecret 是 xxx

助手会调用 `gmail_login`：保存客户端、打开浏览器、等待你点「继续 / 允许」。授权成功后返回邮箱地址和已授予的权限。

也可以自己在 Pi 里运行：

```
/gmail login
```

按提示输入 clientId 和 clientSecret（输入内容会显示在终端里，注意遮挡）。已经用环境变量配置过客户端时，登录不会再询问：

```powershell
$env:GMAIL_OAUTH_CLIENT_ID = "....apps.googleusercontent.com"
$env:GMAIL_OAUTH_CLIENT_SECRET = "...."
```

### 3. 开始使用

授权完成后无需再做任何配置，直接说：

> 看看我最近 5 封未读邮件
>
> 搜索上周来自 github 的邮件
>
> 给 alice@example.com 发一封邮件，主题是「周报」，正文……
>
> 把这封邮件标为已读并归档

## 搜索语法

`gmail_search` 使用 Gmail 自己的查询语法，常用：

| 查询 | 含义 |
| --- | --- |
| `is:unread` | 未读 |
| `newer_than:7d` | 最近 7 天 |
| `from:alice@example.com` | 指定发件人 |
| `subject:invoice` | 主题包含 |
| `has:attachment` | 带附件 |
| `label:work` | 指定标签 |
| `in:anywhere` | 包含垃圾邮件和回收站 |

多个条件用空格组合，例如 `from:github is:unread newer_than:3d`。

## 令牌与安全

- 默认存储目录：`~/.pi/agent/gmail/`（Windows：`%USERPROFILE%\.pi\agent\gmail\`）。设置 `PI_CODING_AGENT_DIR` 时跟随该目录。
  - `credentials.json`：OAuth 客户端（clientId / clientSecret）
  - `token.json`：refresh token、缓存的 access token、邮箱、scope
- 文件以 `0600`、目录以 `0700` 写入；Windows 上由用户目录 ACL 保护。
- client secret 和 refresh token 都是**明文**保存在本机，和 `gh`、`gcloud` 等 CLI 的做法一致。共享电脑上建议只使用环境变量提供客户端，并定期 `/gmail logout`。
- 授权范围：`gmail.modify`、`gmail.send`、`gmail.labels`、`userinfo.email`。插件不会删除邮件（只能移到回收站），也不会读取 Google Drive 等其他数据。
- 撤销授权：`/gmail logout` 会先调用 Google 的 revoke 端点，再删除本地令牌；也可以到 Google 账号的「第三方应用」页面移除。

## 常见问题

**`redirect_uri_mismatch`**
创建的是 **Web 应用** 而不是 **桌面应用** 客户端。改成桌面应用，或把错误信息里显示的 `http://127.0.0.1:.../oauth2callback` 原样加到该客户端的「已获授权的重定向 URI」。

**`Access blocked: This app's request is invalid` / 403**
OAuth 同意屏幕没配置好，或当前账号不在「测试用户」里。补上测试用户；应用处于「测试」状态时 refresh token 7 天后会过期，需要重新登录。

**`invalid_grant`**
refresh token 被撤销、过期或客户端不匹配。运行 `/gmail logout` 后重新 `/gmail login`。

**浏览器没打开 / 在远程机器上**
桌面环境里 `gmail_login` 会自动打开浏览器；打不开时通知里会给出授权 URL。若是远程机器，先在本地做端口转发（`ssh -L 47821:127.0.0.1:47821 user@host`），再在本地浏览器打开通知里的 URL——回调必须回到 Pi 所在机器的 127.0.0.1。超时默认 180 秒，可用 `timeoutSeconds` 调整（30–600），超时后的错误信息里也会再给一次 URL。

**`insufficientPermissions` / 缺少 scope**
授权时没有勾选全部权限。重新执行 `gmail_login`（`force: true`）并允许所有请求的权限。

**429 / 配额不足**
Gmail API 有每分钟配额。插件对 429/5xx 自动重试一次；仍失败时稍后再试，或减少 `maxResults`。

## 开发

```bash
cd plugins/gmail
node scripts/smoke.mjs       # 离线检查：PKCE、MIME、回环服务器、工具注册、schema
node scripts/load-check.mjs  # 用 Pi 同一套 jiti 加载器加载扩展（假 API）
npx tsc -p tsconfig.json     # 类型检查
```

目录：

```
plugins/gmail/
├─ package.json          # Pi 包清单（pi.extensions 指向扩展入口）
├─ icon.svg
├─ extensions/gmail.ts   # 注册工具、/gmail 命令、系统提示
├─ src/oauth.ts          # PKCE、回环服务器、token 交换/刷新/撤销
├─ src/gmail.ts          # Gmail API 客户端
├─ src/mime.ts           # RFC 5322/2047 组包、HTML→文本、正文解析
├─ src/store.ts          # 凭据与令牌的本地存储
└─ scripts/              # 离线冒烟与加载检查
```

## 已知限制

- 单账号：一个 Pi 配置对应一个 Gmail 账号；切换账号用 `/gmail logout`。
- 暂不支持**发送附件**（读取时会列出附件元数据），也不支持下载附件内容。
- 正文读取上限 20,000 字符，超出会标注截断；需要全文时按 id 再读或缩小范围。
- 邮件发送后无法撤回；凡是有交互界面（Desktop / TUI），`gmail_send` 默认先弹确认框，`confirm: false` 可跳过，纯打印模式没有确认框。
