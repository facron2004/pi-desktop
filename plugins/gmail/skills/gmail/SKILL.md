---
name: gmail
description: '用 gmcli 操作 Gmail：搜索邮件、读取会话、管理标签、草稿和发送。用户提到 Gmail、邮箱、邮件、收件箱、未读、发邮件、回邮件、查邮件时使用。'
---

# gmail

用 `gmcli`（npm 包 `@mariozechner/gmcli`）读写 Gmail。这个包**不注册 MCP、不内置 Gmail API 客户端**：OAuth、令牌和 Gmail 调用都由 gmcli 负责，你只需要在 shell 里跑命令。

**边界**：可以搜索、阅读、整理标签、建草稿和发信；不要假装读过没读到的邮件，不要绕开用户的确认发信，不要把 token、client secret 或 `~/.gmcli/accounts.json` 的内容打进对话。

## 0. 确认安装与账号

```bash
gmcli accounts list --json
```

- 命令不存在（command not found）时装：`npm install -g @mariozechner/gmcli`（Node.js 20+）。gmcli 没有 `--version`，不要用它判断安装。
- 输出 `[]`：还没有账号，按第 1 节配置。
- `accounts list` 只读本地的 `~/.gmcli/accounts.json`，**不验证令牌**；令牌失效要到真正调用 Gmail 时才报错。需要确认连接时跑一次真实读取：

```bash
gmcli <email> search "in:inbox" --max 1 --json
```

- 有多个账号时，用用户说的那个；没说就列出来问一句。下文命令里的 `<email>` 都指已配置的账号。

## 1. 首次配置（让用户在本地终端执行）

这一段是交互流程，不要让工具调用替你跑完：`accounts add` 会打开浏览器并等待回调（约 2 分钟超时），`--manual` 会阻塞读 stdin。

1. 在 [Google Cloud Console](https://console.cloud.google.com/) 建项目，启用 **Gmail API**。
2. **OAuth 同意屏幕**：User type 选 **External**；发布状态为「测试」时，把要用的 Gmail 加进**测试用户**。
3. **凭据 → 创建凭据 → OAuth 客户端 ID**：类型选 **桌面应用**，创建后下载 JSON。

```bash
gmcli accounts credentials <path/to/credentials.json>
gmcli accounts add <email>
```

- `accounts add` 里的邮箱只是**本地标签**，必须和浏览器里授权的 Google 账号一致；gmcli 不校验两者。标签写错时，`accounts list` 显示一个账号，实际用的是另一个账号的授权发信。添加后用一次真实读取核对。
- 重加已存在的标签会报 `Account '...' already exists`，先 `gmcli accounts remove <email>`。
- 浏览器打不开或在远程机器上：`gmcli accounts add <email> --manual`，在本地浏览器打开授权 URL，把跳转后的完整回调 URL 粘回去。manual 流程的固定回调是 `http://localhost:1`（用 Web 应用客户端时要把它加进「已获授权的重定向 URI」）；浏览器流程用随机端口的 `http://localhost:<port>`，没法预先登记，所以**必须用桌面应用客户端**。
- 授权页报 `redirect_uri_mismatch`：凭据类型不是桌面应用，重建一个。

**授权范围**：gmcli 申请的是 `https://mail.google.com/`（完整 Gmail 读写、发送、删除权限），比只读或仅修改更宽。CLI 没有永久删除命令，但令牌本身允许删除；不放心就到 https://myaccount.google.com/permissions 撤销。

数据都在 `~/.gmcli/`：`credentials.json`、`accounts.json`、`attachments/`。gmcli 使用系统默认文件权限（不是 0600/0700），也没有用环境变量提供客户端的入口；共享电脑上请收紧这个目录的权限。不要读取或展示这些文件的内容。

> 同意屏幕停在「测试」时 refresh token 7 天后过期；长期使用要把应用发布到「生产」。

## 2. 命令速查

只有 `search`、`thread` 和 `accounts list` 支持全局 `--json`；`labels`、`drafts`、`send`、`url` 始终输出文本。

空结果是句子而不是表头：`No results`、`No drafts`、`No attachments`、`No accounts configured`。解析前先判断整行。

### 搜索

```bash
gmcli <email> search "in:inbox is:unread" --max 10 --json
```

- `--max` 是**会话数**，不是邮件数。普通输出是会话速览，只显示每个会话第一封邮件的日期、发件人、主题和标签；要按邮件统计或确认某封未读，用 `--json` 遍历 `threads[].messages[]` 的 `labelIds`、`date`。
- 返回结构：`threads[]` 每项有 `id`（会话 id）和 `messages[]`；每条消息有 `id`（**消息 id**）、`threadId`、`from`、`to`、`subject`、`date`、`snippet`、`labelIds`、`hasAttachments`。
- 翻页：把返回的 `nextPageToken` 用 `--page <token>` 传回。
- 查询用 Gmail 自己的语法：

| 查询 | 含义 |
| --- | --- |
| `is:unread` / `is:starred` / `is:important` | 未读、星标、重要 |
| `newer_than:7d` / `after:2024/01/01` | 时间 |
| `from:alice@example.com` / `to:...` | 收发件人 |
| `subject:invoice` | 主题 |
| `has:attachment` / `filename:pdf` | 附件 |
| `label:Work` | 标签 |
| `in:inbox` `in:sent` `in:drafts` `in:trash` `in:spam` | 位置 |

多个条件用空格组合。

### 读取会话

```bash
gmcli <email> thread <threadId>
gmcli <email> thread <threadId> --json
gmcli <email> thread <threadId> --download
```

- 普通输出打印**整个会话**的全部消息，正文没有长度上限；长会话先用 `search` 缩小范围，或加 `--json` 后只取需要的部分。gmcli 没有按消息 id 读一封的命令。
- `--download` 是独立动作：它只下载附件并打印 `FILENAME PATH SIZE` 表，**不打印正文**。要正文先跑一次普通的 `thread`，要附件再跑一次 `--download`。`--download --json` 返回附件数组 `[{messageId,filename,path,size,mimeType,cached}]`，不是会话结构。
- 普通输出里的 `Message-ID:` 行是 Gmail 消息 id（不是 RFC 5322 头），回复时可以用。
- 只有 HTML 正文的邮件会原样输出 HTML 文本，做摘要时自己转成可读文本。

### 标签

```bash
gmcli <email> labels list
gmcli <email> labels <threadId...> --add Work --remove INBOX
```

- `labels list` 输出 `ID	NAME	TYPE` 三列（制表符分隔），没有未读/总数。
- 修改按**会话 id**（不是消息 id），标签名大小写不敏感，且必须来自 `labels list`。
- 多个标签用逗号，**逗号后不要空格**：`--add Work,STARRED` 可以，`--add "Work, STARRED"` 会把 ` STARRED` 当成标签 ID。
- 命令对每个会话逐行输出 `<threadId>: ok` 或 `<threadId>: <错误>`，**即使有失败退出码也是 0**——必须逐行检查，不能只看 `$?`。
- 常用系统标签：`INBOX`（归档时移除）、`UNREAD`（标已读时移除）、`STARRED`、`IMPORTANT`、`TRASH`（进回收站）、`SPAM`。

### 草稿

```bash
gmcli <email> drafts list
gmcli <email> drafts get <draftId>
gmcli <email> drafts create --to <emails> --subject <s> --body <b> [--cc ...] [--bcc ...] [--thread <threadId>] [--reply-to <messageId>] [--attach <file>]...
gmcli <email> drafts send <draftId>
gmcli <email> drafts delete <draftId>
```

- `drafts list` 输出 `ID	MESSAGE_ID`；空时整行是 `No drafts`。
- `drafts get --download` 同样只打印附件表，不打印正文。
- `drafts create --thread <threadId>` 可以把草稿放进已有会话；`send` 没有这个选项，只能靠 `--reply-to`。

### 发送

```bash
gmcli <email> send --to alice@example.com --subject "周报" --body "..." [--cc ...] [--bcc ...] [--reply-to <messageId>] [--attach /abs/path.pdf]...
```

- 纯文本正文；`--attach` 可重复，路径用绝对路径最稳。
- `--reply-to` 要**消息 id**：从 `search --json` 的 `threads[].messages[].id` 或 `thread` 输出的 `Message-ID:` 行拿；传会话 id / `threadId` 会 404。
- 值以 `-` 开头时（列表正文、diff、以 `-` 开头的主题）必须用等号形式：`--body="- 第一项"`、`--subject=...`；字面值 `--json` 也要用等号，否则会被全局过滤掉。
- 正文是多行时先赋给 shell 变量再传入：

```bash
body='第一行

第二行'
gmcli <email> send --to alice@example.com --subject "Re: 周报" --body "$body"
```

### 网页链接

```bash
gmcli <email> url <threadId...>
```

输出 `id	https://mail.google.com/...`，可以直接给用户点开。它只拼链接，不校验账号，未知邮箱也会成功。

## 3. 发送与破坏性操作

- **发送前必须让用户确认**：列出收件人、抄送、主题和正文摘要，得到明确同意后再跑 `send` 或 `drafts send`。现在没有插件自带的确认弹窗——发信就是一条 shell 命令，安全性依赖这条规则和 Pi 的工具审批；保持命令审批开启。
- 用户没有明确说「发」时，用 `drafts create` 建草稿，让用户自己在 Gmail 里检查。
- 主题、收件人、抄送、密送里不能有换行（`\r`/`\n`），地址先校验格式；gmcli 不做这些检查，换行会写进 MIME 头。
- `drafts delete` 不可撤销；删除前先问。
- gmcli 命令只能把邮件移到 `TRASH`，没有永久删除命令。
- 失败时把 gmcli 的报错原样告诉用户，不要编造结果；标签修改、`accounts remove` 和 `url` 要看输出而不是退出码。

## 4. 常见错误

| 报错 | 处理 |
| --- | --- |
| `No credentials configured` | 先跑 `gmcli accounts credentials <file.json>` |
| `No accounts configured` / `Account '...' not found` | `gmcli accounts add <email>` |
| `Account '...' already exists` | 先 `gmcli accounts remove <email>`，再重新 add |
| `invalid_grant` | 令牌被撤销或过期：remove 后重新 add；Google 账号里还留着旧授权时，先到 https://myaccount.google.com/permissions 移除 |
| `No refresh token received` | Google 没有发新的 refresh token：先移除本应用的访问，再重新 add |
| `redirect_uri_mismatch` | 凭据不是桌面应用；Web 客户端只能配 `--manual` + `http://localhost:1` |
| 403 / `Access blocked` | 同意屏幕没配好，或当前账号不在测试用户里 |
| `429` / 配额 | Gmail API 每分钟配额，稍后重试或减小 `--max` |
| `Not found: <email>`（`accounts remove`） | 账号本来就不存在；退出码仍是 0 |
