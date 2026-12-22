# Gmail for Pi

在 Pi / Pi Desktop 里读写 Gmail。这个包是 [`gmcli`](https://www.npmjs.com/package/@mariozechner/gmcli) 的薄封装：搜索、读取、标签、草稿和发送全部由 gmcli 完成，包本身只提供一份教会助手使用 gmcli 的技能，不注册 MCP，也不内置第二套 OAuth / Gmail API 客户端。

> **独立包**：一个文件夹、一份 `pi` manifest 和一份 Gmail 技能；安装和连接都不依赖插件市场。

## 状态

| 项目 | 说明 |
|---|---|
| 连接器 | CLI：`gmcli` |
| 检查 | `gmcli accounts list --json` |
| 就绪 | 列表里有你的邮箱，且用该邮箱执行一次搜索能返回结果 |
| MCP | 不注册；OAuth、令牌和 Gmail API 调用都由 gmcli 负责 |

- 授权走 gmcli：浏览器里点同意，refresh token 存在 `~/.gmcli/`，不经过对话、不粘贴 token。
- 一个账号配置一次，之后直接让助手查邮件、发邮件。
- 支持多账号：命令的第一个参数就是账号邮箱。

## 功能

| 能力 | 对应命令 |
| --- | --- |
| 搜索会话（Gmail 查询语法、翻页） | `gmcli <email> search "<query>" --max N [--page TOKEN] --json` |
| 读取整个会话（解码正文、列附件） | `gmcli <email> thread <threadId>`，附件另跑 `--download` |
| 列出 / 修改标签 | `gmcli <email> labels list`、`gmcli <email> labels <threadId...> --add L --remove L` |
| 草稿 | `gmcli <email> drafts list / get / create / send / delete` |
| 发送（抄送、密送、回复、附件） | `gmcli <email> send --to ... --subject ... --body ... [--cc] [--bcc] [--reply-to] [--attach]` |
| Gmail 网页链接 | `gmcli <email> url <threadId...>` |

发给助手的话就是普通请求：

> 看看我最近 5 封未读邮件
>
> 搜索上周来自 github 的邮件
>
> 给 alice@example.com 发一封邮件，主题是「周报」，正文……
>
> 把这封邮件标为已读并归档

助手会先运行 `gmcli accounts list --json` 看账号，再按技能里的说明调用命令。

## 安装

1. 在本机装好 gmcli：`npm install -g @mariozechner/gmcli`（需要 Node.js 20+；gmcli 没有 `--version`）。
2. 安装这个包：

   ```bash
   pi install npm:@facron2004/pi-gmail-plugin
   ```

3. 确认 CLI 可用：`gmcli accounts list --json` 能输出 `[]` 就说明安装成功。

> 这个包从 npm 安装；重新执行上面的 `pi install npm:@facron2004/pi-gmail-plugin` 即可升级。

## 首次授权

这一段会打开浏览器、等待回调，**请在你的本地终端里执行**，不要让助手替你跑。

### 1. 准备 Google OAuth 客户端（只需一次）

1. 打开 [Google Cloud Console](https://cloud.google.com/console)，新建或选择一个项目。
2. **API 和服务 → 库**：启用 **Gmail API**。
3. **API 和服务 → OAuth 同意屏幕**：User type 选 **External**，填写应用名和支持邮箱。发布状态为 **测试** 时，把自己的 Gmail 地址加到 **测试用户**。
4. **API 和服务 → 凭据 → 创建凭据 → OAuth 客户端 ID**：应用类型选 **桌面应用**，创建后下载 JSON。

### 2. 交给 gmcli

```bash
gmcli accounts credentials <下载的 credentials.json>
gmcli accounts add <你的邮箱>
```

浏览器会打开 Google 授权页，点「继续 / 允许」后自动完成。

- `accounts add` 后面的邮箱只是**本地标签**，必须和浏览器里授权的 Google 账号一致；gmcli 不会校验。标签写错时，`accounts list` 显示的名字和实际发信的账号不是一回事。
- 远程机器或浏览器打不开：用 `gmcli accounts add <邮箱> --manual`，在本地浏览器打开授权 URL，再把跳转后的完整回调 URL 粘回去。manual 流程的固定回调是 `http://localhost:1`；浏览器流程用随机端口的 `http://localhost:<port>`，无法预先登记，所以**必须用「桌面应用」客户端**。
- 授权页报 `redirect_uri_mismatch`：客户端建成了「Web 应用」。重建为「桌面应用」；Web 客户端只能配合 `--manual`，并把 `http://localhost:1` 加进「已获授权的重定向 URI」。

### 3. 开始使用

```bash
gmcli accounts list --json
gmcli <你的邮箱> search "in:inbox is:unread" --max 5
```

之后就回到 Pi 里，直接用自然语言让助手处理邮件。

## 搜索语法

`search` 使用 Gmail 自己的查询语法：

| 查询 | 含义 |
| --- | --- |
| `is:unread` / `is:starred` / `is:important` | 未读、星标、重要 |
| `newer_than:7d` / `after:2024/01/01` | 时间 |
| `from:alice@example.com` / `to:...` | 收发件人 |
| `subject:invoice` | 主题 |
| `has:attachment` / `filename:pdf` | 附件 |
| `label:Work` | 标签 |
| `in:inbox` `in:sent` `in:drafts` `in:trash` `in:spam` | 位置 |

多个条件用空格组合，例如 `from:github is:unread newer_than:3d`。`--max` 统计的是**会话**，不是邮件；普通输出每个会话只显示第一封邮件。

## 令牌与安全

- 全部状态在 `~/.gmcli/`：
  - `credentials.json`：OAuth 客户端（client ID / secret）
  - `accounts.json`：各账号的 refresh token
  - `attachments/`：`--download` 保存的附件
- **授权范围**：gmcli 申请的是 `https://mail.google.com/`，即完整的 Gmail 读写、发送和删除权限（比只读或仅修改更宽）。CLI 没有永久删除命令，但令牌本身允许删除；不放心可以在 https://myaccount.google.com/permissions 撤销。
- 凭据和令牌是**明文**保存在本机，和 `gh`、`gcloud` 等 CLI 的做法一致；gmcli 使用系统默认文件权限（不是 0600/0700），也没有用环境变量提供客户端的入口。共享电脑上请收紧 `~/.gmcli/` 的权限。
- **发送没有应用内确认框**：发信是一条 shell 命令，是否先确认由技能规则和 Pi 的工具审批决定。建议保持命令审批开启；用户没有明确说「发」时，助手只建草稿。
- 助理侧规则写在 [skills/gmail/SKILL.md](skills/gmail/SKILL.md)：发送前确认、主题/地址不允许换行、`drafts delete` 先问。
- 撤销授权：`gmcli accounts remove <email>` 删除本地令牌，再到 Google 账号的「第三方应用」页面移除访问。gmcli 不会向 Google 发撤销请求。

## 常见问题

**`No credentials configured`**

先执行 `gmcli accounts credentials <credentials.json>`。

**`No accounts configured` / `Account '...' not found`**

还没有添加账号，或邮箱标签拼错了：`gmcli accounts add <email>`。`accounts list` 只读本地文件，不验证令牌是否还有效。

**`redirect_uri_mismatch`**

创建的是「Web 应用」而不是「桌面应用」客户端。改成桌面应用；Web 客户端只能配 `--manual` 并把 `http://localhost:1` 加进重定向 URI。

**`Access blocked: This app's request is invalid` / 403**

OAuth 同意屏幕没配置好，或当前账号不在「测试用户」里。补上测试用户；应用处于「测试」状态时 refresh token 7 天后会过期，需要重新 `accounts add`。

**`invalid_grant` / `No refresh token received`**

refresh token 被撤销或过期，或 Google 这次没有发新的 refresh token。先到 https://myaccount.google.com/permissions 移除本应用的访问，再 `gmcli accounts remove <email>` 后重新 `gmcli accounts add <email>`。

**429 / 配额不足**

Gmail API 有每分钟配额。稍后再试，或减小 `--max`。

## 能力边界

- 发送为纯文本正文（gmcli 没有 HTML 正文选项）；支持 `--attach` 附件。
- 读取按**整个会话**，正文没有长度上限；没有按消息 id 读一封的命令，长会话请先用 `search` 缩小范围。
- `thread --download` 和 `drafts get --download` 只下载附件并打印路径表，不打印正文；要正文请单独跑一次不带 `--download` 的命令。
- 标签修改按**会话**生效，不是单封邮件；`labels list` 不提供未读/总数。
- 删除只能移到 `TRASH`，没有永久删除命令（但令牌权限更宽，见上）。
- 只有 `search`、`thread` 和 `accounts list` 支持 `--json`；`labels`、`drafts`、`send` 和 `url` 始终输出文本。
- 空结果输出的是句子（`No results`、`No drafts`、`No attachments`、`No accounts configured`），不是空表。
- 回复用 `--reply-to <messageId>`，消息 id 来自 `search --json` 的 `threads[].messages[].id`；`threads[].id` 是会话 id，不能用在 `--reply-to` 上。

## 目录

```
plugins/gmail/
├─ package.json           # Pi 包清单：技能 + pi.cli 声明
├─ icon.svg
├─ skills/gmail/SKILL.md  # 助手使用 gmcli 的完整说明
└─ README.md
```

没有需要构建或类型检查的源码；改技能只改 `SKILL.md`。
