# 移动端 App（PWA）设计与实现契约

状态：**已实现**。本文是 `src/remote/` 与主进程 `/api/*` 扩展的契约；
实现与本文冲突时，先改本文再改代码。

> 落地结果（2026-12）：`src/remote/` 已按 §3 的文件图重写，`/api/status`、
> `/api/activity`、`/api/session/name` 与 §5.1 的静态资源白名单已经上线；
> PWA 资源（manifest / sw.js / 图标 / boot.css）由 `remoteUiFile` 白名单服务；
> `npm run remote:preview` + `node output/audit/check-remote-app.mjs` 是移动端
> 的本地预览与真浏览器审计（19 项全绿，390×844 DPR3）；
> `tests/remote-app.test.ts` 钉住路由、存储、清单/图标与 16px/44px/100dvh 声明；
> `tests/remote-access.test.ts` 覆盖新端点与静态资源。

## 1. 目标

把「扫二维码得到一个网页」补齐成**可安装的移动端 App**（PWA），并补齐
移动端真正缺的功能。优先级按产品决定排列：

1. **多项目 / 多会话与后台运行状态**：手机上能一眼看到「哪些对话正在跑、哪些在等我回答」。
2. **对话阅读体验**：Markdown、代码块、工具调用、长输出、思考块在手机上可读。
3. **离线与断线体验**：锁屏/切后台回来不丢草稿、不炸页面，重连自动补齐。
4. **安装与首次配对**：扫码即连，连上后引导「添加到主屏幕」，之后从图标启动。
5. **会话操作**：重命名、继续、停止、新建对话。

不在本轮范围：推送通知（需要 HTTPS/APNs/FCM）、原生壳（Capacitor）、
切换模型/用量等 provider 相关操作（AGENTS.md 的封闭 API 列表）。

## 2. 现状（改造前）

- `src/remote/` 是一个 3 视图的单文件 React 页面（`RemoteApp.tsx` 1128 行）：
  项目 → 会话 → 对话，靠 `useState` 切换视图，无 URL 路由、无本地缓存、
  无安装能力；断线后只有一个 1.5s 重连循环。
- `src/main/remote-access.ts` 的 `serveUi` 只允许 `/` 与 `/assets/<name>`，
  MIME 表只有 html/js/css/svg，`Cache-Control: no-store` 全局生效。
- 手机 API 是封闭列表：`/api/workspaces`、`/api/workspaces/:id/sessions`、
  `/api/session`、`/api/events`(SSE)、`/api/message`、`/api/stop`、`/api/dialog`。
- 通知/离线/安装都无从谈起：局域网 HTTP 不是 secure context，
  Service Worker 与 Android 的「安装」都要求 HTTPS。

### 2.1 关于 HTTP 与 secure context 的事实（决定第 6 节的做法）

- Service Worker 只在 secure context（HTTPS / localhost）可用。
- Android Chrome 的「安装应用」(WebAPK) 同样要求 HTTPS；HTTP 站点只能
  「添加到主屏幕」得到普通快捷方式。
- iOS Safari 的「添加到主屏幕」**不要求** HTTPS：加了
  `apple-mobile-web-app-capable` 后就是一个独立窗口的 App。

因此：**iOS 得到真正的独立 App；Android 得到桌面图标 + 页面内全屏 UI**，
Service Worker 作为渐进增强（secure context 下自动启用，包括后续上 HTTPS）。
按钮与文案必须如实说明，不能承诺 Android 上不存在的安装形态。

## 3. 目录与文件契约

```
src/remote/
  index.html                      # PWA meta / manifest 链接 / 启动画面
  public/
    manifest.webmanifest
    sw.js                         # 只缓存 app shell，绝不缓存 /api/*
    favicon.svg
    icons/icon-192.png icon-512.png icon-maskable-512.png apple-touch-icon.png
  src/
    main.tsx                      # 挂载 + 注册 SW（secure context 才注册）
    RemoteApp.tsx                 # 外壳：路由、连接状态、Toast、Sheet 宿主
    session-state.ts              # 既有快照合并逻辑（保留，勿重写）
    lib/
      api.ts                      # 类型化 fetch 客户端 + 端点
      route.ts                    # hash 路由解析/生成
      storage.ts                  # localStorage：token、草稿、缓存、偏好
      store.ts                    # zustand store（唯一状态源）
      use-conversation.ts         # SSE + 快照 + 重连 + visibility
      use-activity.ts             # 后台运行状态轮询
      format.ts                   # 时间、时长、工具名/状态文案
      connection-info.ts          # 在线状态/版本/网络/地址的只读投影
      drawer.ts                   # 抽屉的项目→对话投影与撰写目标
      mobile.ts                   # 平台识别、设备名、震动、安装提示捕获
      markdown.tsx                # Markdown 渲染（代码块/表格/链接）
    components/                   # 叶子组件（见 §7）
      ConversationDrawer.tsx      # 首页左上角打开的对话抽屉（项目→对话）
    views/                        # PairView / HomeView / ProjectView / ConversationView
    styles/
      tokens.css  shell.css  lists.css  conversation.css  sheets.css
docs/remote-mobile-app.md         # 本文
scripts/remote-preview.mjs        # 预览/审计用的 mock 服务（见 §9）
output/audit/check-remote-app.mjs # 真浏览器审计（见 §9）
tests/remote-app.test.ts          # 纯逻辑 + 资源一致性
```

约束：

- `src/remote/**` 已被 `tsconfig.web.json` 与 ESLint 的 browser 组覆盖；
  `verbatimModuleSyntax` 开启，`import type` 必须显式。不得引入 Node 内置模块。
- 可以复用 `@renderer/lib/thread`、`@renderer/lib/stream-events`
  （既有先例：`session-state.ts`）。**不得**引入桌面渲染器的组件或样式。
- 不得新增运行时依赖。图标用 `lucide-react`，Markdown 用 `react-markdown` + `remark-gfm`。

## 4. 路由契约（`lib/route.ts`）

hash 路由，刷新/深链/Android 返回键都走它：

| hash | 视图 |
|---|---|
| `#/` | 首页（运行中 + 最近 + 项目列表） |
| `#/p/<workspaceId>` | 项目详情（该项目的对话列表 + 新建对话） |
| `#/p/<workspaceId>/s/<sessionId>` | 对话 |
| `#pair=<secret>` | 配对（首次扫码；配对成功后 `history.replaceState` 抹掉） |

- `parseRoute(hash): Route`，`formatRoute(route): string`，`ROUTE_HOME` 常量。
- 所有 id 走 `encodeURIComponent`；解析失败回落到首页，不抛错。
- 返回键：`popstate` 驱动；对话页返回 → 项目页，项目页返回 → 首页，首页返回 → 不动（由系统处理）。
- 启动时优先恢复上次离开的路由（`storage.lastRoute`），但只在配对有效时。

## 5. 服务端契约（`src/main/remote-access.ts` + `src/shared/types.ts`）

### 5.1 静态资源（`serveUi`）

允许并只允许这些形状（其余一律 `return false`，落到 404/401）：

| 路径 | 文件 | Content-Type | Cache-Control |
|---|---|---|---|
| `/`、`/index.html` | `index.html` | `text/html; charset=utf-8` | `no-store` |
| `/boot.css` | `boot.css` | `text/css; charset=utf-8` | `no-store` |
| `/assets/<[\w.-]+>` | `assets/<name>` | 按扩展名 | `public, max-age=31536000, immutable` |
| `/manifest.webmanifest` | 同名 | `application/manifest+json; charset=utf-8` | `no-store` |
| `/sw.js` | 同名 | `text/javascript; charset=utf-8` | `no-store` |
| `/favicon.svg` | 同名 | `image/svg+xml` | `public, max-age=86400` |
| `/icons/<[\w.-]+>` | `icons/<name>` | `image/png` | `public, max-age=86400` |
| `/apple-touch-icon.png` | 同名 | `image/png` | `public, max-age=86400` |

- 仍然只读 `uiDirectory` 内部（`path.resolve` + 前缀校验），不递归。
- CSP 修正为：
  `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`。
- `X-Content-Type-Options: nosniff` 保留，所以 MIME 必须准。

### 5.2 `GET /api/status`（bearer）

```ts
interface RemoteServerInfo {
  name: string            // 'Pi Desktop'
  version: string         // app.getVersion()
  device: RemoteAccessDevice          // 本次请求的这台手机
  pairedDevices: number               // 含自己在内
  capabilities: { activity: true; rename: true }
}
```

- `version` 通过构造函数新选项 `version?: string` 注入（`app-main.ts` 传 `app.getVersion()`），
  缺省 `'unknown'`，保持既有测试构造可编译。
- 不得回显 `pairingUrl`（含配对密钥）。

### 5.3 `GET /api/activity`（bearer）

```ts
interface RemoteActivityRun {
  workspaceId: string
  sessionId: string
  name?: string
  preview: string
  isRunning: boolean
  waitingForDesktop: boolean
  updatedAt: number
}
interface RemoteWorkspaceActivity {
  id: string
  sessions: number
  running: number
  updatedAt: number | null
}
interface RemoteActivity {
  checkedAt: number
  runs: RemoteActivityRun[]      // isRunning || waitingForDesktop，按 updatedAt 倒序，最多 20 条
  workspaces: RemoteWorkspaceActivity[]
}
```

- 对每个已登记 workspace 调 `listSessions(workspace.path)`（有缓存），
  用 `supervisor.sessionInfo(file)?.running` 与 `pendingDialogs` 判定；
  失败的项目跳过但保留 `sessions: 0`，不整体 500。
- 每个 await 之后重新 `requireActiveDevice`；workspace 数量上限 24。
- 只读投影，不触发 `ensure`，不启动 Pi 进程。

### 5.4 `POST /api/session/name`（same-origin + bearer）

body `{ workspaceId, sessionId, name }`，`name` trim 后 1..`MAX_REMOTE_SESSION_NAME_CHARS`(120)：

- 200：`{ ok: true, name }`（返回落盘后的名字）
- 400：`'Enter a name for this conversation.'` / `'That name is too long.'`
- 401/404/503 与既有写端点一致（404 走 `resolveSession`）。

实现：解析会话 → `openSessionFile(ref.file, undefined, true)` 拿可写验证句柄 →
`supervisor.rename(opened.target, name, opened.handle)`（未落盘时回退
`{ hotOnly: true }`）→ `finally` 关闭句柄 → 再 `requireActiveSession`。
与 `ipc.ts` 的 `sessions:rename` 同一条路径，桌面因此会自动看到改名。

### 5.5 不改动的部分

`/api/workspaces`、`/api/workspaces/:id/sessions`、`/api/session`、`/api/events`、
`/api/message`、`/api/stop`、`/api/dialog`、配对、撤销、限流、状态文件全部保持原样。
`tests/remote-access.test.ts` 现有 30 条断言不得回退。

**只增不改的字段（手机可忽略）：** `/api/home` 增加 `sessionsTruncated`（哪些项目的
`sessions` 只是最新一页，手机据此再读一次 `/api/workspaces/:id/sessions`）；
`/api/session` 增加 `pendingDialogs`（同一对话可同时有多个阻塞问题，见 §7.6）；
`RemoteDialogRequest` 增加 `summary`（工具审批的工具名与命令/文件名，由主进程生成，
审批载荷与 `cwd` 永不作为字段离开主进程；shell 命令作为 `summary` 文本下发，因为它就是读者要批准的内容）。`pendingDialog` 保留为队列头，老手机照常工作。

## 6. PWA 契约

### 6.1 `manifest.webmanifest`

```json
{
  "name": "Pi Desktop",
  "short_name": "Pi",
  "description": "在手机上查看 Pi Desktop 的项目对话、发送消息、回答提问。",
  "lang": "zh-CN",
  "start_url": "/",
  "scope": "/",
  "display": "standalone",
  "orientation": "portrait",
  "background_color": "#14161a",
  "theme_color": "#14161a",
  "icons": [
    { "src": "/icons/icon-192.png", "sizes": "192x192", "type": "image/png" },
    { "src": "/icons/icon-512.png", "sizes": "512x512", "type": "image/png" },
    { "src": "/icons/icon-maskable-512.png", "sizes": "512x512", "type": "image/png", "purpose": "maskable" }
  ]
}
```

图标由 `scripts/make-remote-icons.mjs` 从 `build/icon-geometric.png` 生成
（Electron `nativeImage`，与 `scripts/make-icon.mjs` 同一手法）；脚本产物提交进仓库，
`npm run icon:remote` 可重跑。maskable 版四周留 10% 安全区底色。

### 6.2 `sw.js`

- 只做 app shell：安装时 `cache.addAll(['/', '/manifest.webmanifest', ...])` 不预缓存
  带 hash 的资源（它们由 `assets` 请求的 cache-first 规则顺带缓存）。
- `fetch` 策略：`/api/` 一律 `network-only`（不缓存、不拦截）；导航请求
  network-first，失败回落缓存 `/`；`/assets/` cache-first；其余 network-first。
- 不注册 push、不同步后台（本轮无通知）。
- 注册条件：`location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1'`
  且 `'serviceWorker' in navigator`。HTTP 局域网下不注册，也不报错。

### 6.3 `index.html`

- `viewport`: `width=device-width, initial-scale=1, viewport-fit=cover`。
- `theme-color` 两条（`prefers-color-scheme` 各一）。
- `apple-mobile-web-app-capable=yes`、`apple-mobile-web-app-status-bar-style=black-translucent`、
  `apple-mobile-web-app-title=Pi`、`apple-touch-icon=/apple-touch-icon.png`。
- 首帧背景色内联在 `<style>`（启动瞬间不闪白），与 `tokens.css` 的暗色背景一致。
- `format-detection` 关掉电话号码自动识别。

### 6.4 安装引导

`mobile.ts` 捕获 `beforeinstallprompt`（Android/桌面 Chrome）暴露 `canPromptInstall`；
iOS 判 `navigator.standalone === false && /iP(hone|ad|od)/` 给出手动步骤文案。
首次配对成功后在首页输入框下方给一张可关闭的「安装到主屏幕」卡片
（`storage.installHintDismissed`），设备 Sheet 里始终保留入口。

## 7. 客户端契约

### 7.1 store（`lib/store.ts`，zustand）

```ts
type ConnectionPhase = 'idle' | 'connecting' | 'online' | 'reconnecting' | 'offline' | 'unauthorized'

interface ConversationState {
  items: ThreadItem[]
  running: boolean
  runStartedAt: number            // 本轮开始时刻，0 表示空闲；运行行的秒表用它
  pendingUser: { text, at } | null // 已发送但尚未被 Pi 回显的消息，先画后发
  dialogQueue: RemoteDialogRequest[] // 同一对话同时打开的阻塞问题，按到达顺序
  dialog: RemoteDialogRequest | null // 队列头，卡片画的就是它
  truncated: boolean
  loading: boolean
  stream: 'connecting' | 'live' | 'retrying' | 'offline'
  unread: boolean
  error: string
  sending: boolean                // 发送请求在途
  stopping: boolean               // 停止请求在途
  answeringDialog: boolean        // 回答请求在途（防重复提交）
  updatedAt: number
}

interface AppState {
  token: string
  device: RemoteServerInfo | null
  connection: ConnectionPhase
  workspaces: RemoteWorkspace[]
  workspacesLoading: boolean
  workspacesError: string
  sessions: Record<string, RemoteSession[]>      // workspaceId → 列表
  sessionsTruncated: Record<string, boolean>     // 该列表只是 /api/home 的一页
  sessionsLoading: Record<string, boolean>
  activity: RemoteActivity | null
  conversations: Record<string, ConversationState>  // key = `${workspaceId}/${sessionId}`
  drafts: Record<string, string>                 // 持久化
  route: Route
  toast: string
  sheet: null | 'device' | 'install' | 'session-actions'
  // actions…
}
```

- `conversationKey(workspaceId, sessionId)` 是唯一 key 格式。
- 所有网络 action 自己处理 401 → `unpair()`（清 token、回配对页）。
- 草稿写 `storage.drafts`（防抖 300ms），离开/重进对话恢复。
- 未读：对话在后台时收到 `agent_settled` 或 `remote_dialog_request` → 该 key `unread = true`；
  打开对话清除。**第一次看到一份会话库不算未读**：`loadAccount` / `refreshHome` /
  `refreshActivity` / `loadSessions` 会用 `seedSeen` 记录每一行的 `updatedAt`（不只是运行中的行），
  否则服务端重启或首次配对后整个列表都是未读点。
- 发送先行：`sendMessage` 在 POST 之前写 `pendingUser`，并在 20 秒后兜底清除；
  Pi 的 `message_start` 回显同一段文字、快照最后一条用户消息与之相同、或 `agent_settled`
  都会清掉它。**它是一条待回显的气泡，不是第二份 transcript**。
- 首页的「最近」用 `recentSessions(workspaces, sessions, runningKeys)` 排除已在运行带中的会话，
  同一对话不会在页面上出现两次；运行带由 `runningRows` 排序，等待回答的先于仅仅在跑的。

### 7.2 连接（`lib/use-conversation.ts`）

- 打开对话：先注册 SSE 再读快照（顺序不可反），快照帧期间的事件缓冲后
  `restoreRemoteSessionItems` 合并（沿用 `session-state.ts`）。
- 断线：指数退避 1s→2s→4s→8s（上限 10s），`visibilitychange` 变可见立刻重试并清零退避。
- `online`/`offline` 事件同步 `connection` 相位。
- 页面隐藏 30s 后暂停重连（省电），恢复可见即重连。隐藏期间的帧不靠
  `requestAnimationFrame`（隐藏页不画帧）：批次有 256 条上限，并用 ~250ms 定时器落地。
- `agent_start` / `message_start` 走「立即应用」路径：它们带的是运行状态（运行行与秒表、
  回显清掉待定气泡），排队只做 items 归约，永远不会执行这两个分支。
- 错误优先级：401 > 服务器错误 > 网络错误；网络错误时保留页面已有内容并显示「离线」条，
  **不得**清空 transcript。

### 7.3 阅读（`ConversationView` + `components/message/*`）

**一个页面，三个订阅者。** `ConversationView` 只画 bar；`Transcript` 只订阅
`conversations[key].items`；`ConversationDock` 只订阅草稿与发送/停止/对话框。
输入一个字符只重渲染 composer，流式一帧只重渲染 transcript——以前两者是同一个组件，
每次按键都遍历整段对话，每帧都重建输入区。

- **路由分包**：`RemoteApp` 用 `lib/lazy-view.tsx`（不是 `React.lazy`）加载对话页，
  首页不需要先下载对话引擎。首包 508.6 KB → 281.4 KB（gzip 157 → 88 KB），
  另出 `ConversationView-*.js` 228.2 KB（gzip 69.8 KB），只在打开对话时加载。
- **行元素复用**：`lib/stable-rows.ts` 的 `stableRowNodes` / `useStableRows` 在 item 对象与
  工具 id 集都未变时返回上一帧的 React element，一帧流式只重算变化的那一行；
  不再挂载的行会从缓存中删除。不要把它下沉到组件内部——投影层才是唯一的位置。
- 用户消息：中性气泡（不是强调色卡片），1 行元信息「你」；图片按服务端占位文本照实显示。
- 助手消息：按 `AssistantBlock` 顺序渲染；`text` 走 Markdown；`thinking` 折叠成一行
  「思考过程」；`toolCall` 由同 `toolCallId` 的 `ToolItem` 渲染成行，不重复出块。
- 工具行：紧凑一行（图标 + 动词 + 对象 + 状态 + 时长），点击展开参数/输出；bash 行也可展开；
  输出超过 40 行分页（每页 40 行），不是一次性渲染整段日志。
- 未知工具名也有行（扩展/MCP 是正常情况）。
- Markdown：代码块带语言标签 + 复制；表格横向滚动；外链 `target=_blank rel=noopener`。
- 运行行：呼吸点 + 「Pi 正在工作」+ 本轮的秒表；它只是读数，不是控件（停止在输入区）。
- 滚动：贴底时自动跟随；上滑后显示「回到最新」，不得强制拉回；新对话重置分页窗口。
- 空对话/加载中/被截断各有明确文案；错误是左边一条 2px 红线的行，不是红底卡片。

### 7.4 首页与对话抽屉（`HomeView` + `ConversationDrawer`）

首页只做一件事：写下一句新对话。它不再是一张分组列表。

- **左上角是抽屉按钮**（`data-drawer-button`），右上角是「设备与连接」。有运行时抽屉按钮
  带一个计数徽标，`aria-label` 同时说出「N 个对话正在运行 / 在等你回答」。
- **输入框上方是电脑信息**（`data-machine-info`，整行可点，进入设备 Sheet）：
  名称 `Pi Desktop`、在线状态点与文字（已连接 / 正在连接… / 离线）、版本（`vX`，老桌面答
  `unknown` 时省略）、网络类型（局域网 / Tailscale / 公共地址）和本页的加载地址
  （`location.host`）。全部来自 `/api/status` 与页面自身，不新增路由。
- **工作摘要在信息下方一行**（`data-home-runs`，只有运行时出现）：优先说「N 个对话在等你回答」，
  否则「N 个对话正在运行」；点击打开抽屉。它不是列表，只是旧首页运行带保留下来的一句话。
- **撰写目标**（`data-compose-target`）：封闭 API 要求新对话带 `workspaceId`，所以输入框上方
  有一枚项目 chip，显示当前项目并可点开 `NewChatSheet` 换一个。选择记在
  `storage.compose-workspace.v1`（`composeWorkspaceId`），随启动恢复；项目不存在时回退到第一个，
  但不回写偏好。
- **输入区**（`data-home-compose`）是首页的正文：草稿键 `new/<workspaceId>`、附件、16px 输入、
  IME 安全 Enter 与项目页同一套 `Composer`；发送走 `startConversation`，成功后直接进入新对话，
  失败在框下 `role="alert"` 行内说明。安装提示仍是框下的一枚紧凑 chip。
- **对话抽屉**（`ConversationDrawer`，`<dialog data-drawer>`）按电脑端侧边栏的逻辑组织：
  项目行可展开/收起（`aria-expanded`，`data-drawer-project`），展开后是该项目的对话行
  （`data-drawer-session`，运行/待回答/未读标记与列表一致）；点项目行的笔形按钮把撰写目标切到
  该项目并聚焦首页输入框；点对话进入会话并关闭抽屉；点抽屉外的遮罩（dialog 自身）或按 Escape
  /关闭按钮关闭。项目顺序沿用桌面 `projectOrder`，对话按 `updatedAt` 倒序。
- 抽屉的数据是 `/api/home` 已下发库的本地投影（`lib/drawer.ts` 的 `drawerProjects`），
  搜索也是本地过滤（项目名命中保留其全部对话，对话命中只保留命中行），展开与过滤都不发请求；
  抽屉头部有刷新按钮（`refreshHome`），不再有下拉刷新。
- 被服务端截断的项目（`sessionsTruncated`）在展开或搜索时补读一次
  `/api/workspaces/:id/sessions`，计数显示为 `N+ 个对话`；`refreshHome` 不会用一页覆盖
  已读到的完整列表。
- 首次打开时只展开「有运行中对话的项目」和「当前撰写项目」（`defaultExpandedProjects`）。
- 断线/重连时显示顶部条（`连接已断开，正在重连…` / `离线 · 显示的是上次内容`）。
- 加载中画骨架行，不画「暂无内容」；空库才说空。项目读失败且没有任何缓存时，首页给错误与重试；
  有缓存时照常显示输入框与抽屉（连接条说明原因）。
- **活动轮询跟着答案走**（`lib/use-activity.ts`）：有运行中的行时每 4 秒一次，空闲时每 12 秒；
  页面隐藏即停表，`visibilitychange` 变可见立刻问一次；同一时刻只有一个请求在途。

### 7.5 会话操作与输入区

- 对话页 AppBar 菜单（`Sheet`）：重命名（`/api/session/name`）、停止运行（`/api/stop`）、复制最后回答、重新加载。
- 运行中时 AppBar 多一个停止按钮（草稿非空时也能停）；输入区空着时，同一个圆形按钮就是停止。
- **输入区只有一个圆形控件**：有草稿 → 发送（`ArrowUp`），运行中且空 → 停止（`Square`）；
  请求在途时按钮内是 spinner，标签读「发送中… / 正在停止…」。不再有悬浮在 transcript 上的第二个停止按钮。
- 文本框自适应高度，最多 150px，超过后在框内滚动；`font-size: 16px`；IME 组合期间的 Enter
  不发送；Enter 发送、Shift+Enter 换行。
- 项目页：常驻的新对话输入区（`data-newchat`，同样的发送按钮），第一条消息走
  `POST /api/message` 无 `sessionId`，返回 `sessionId` 后跳转；失败在框下 `role="alert"` 行内显示。
- 长按/更多不实现；操作只从 AppBar 菜单与行内按钮进入，避免与滚动冲突。

### 7.6 对话框（`DialogCard`）

沿用 `session-state.ts` 的 `confirmDialogActions`，select/confirm/input/editor 四类；
`answerDialog` 409 时清卡片并重读快照。卡片**停在输入区上方**（不遮输入、不压暗页面）：

- select 的选项是编号行（圆形数字 chip），`(Recommended)` 显示成「推荐」标签，
  **发给 Pi 的仍是它原本给出的完整字符串**；
- 选项下方有一行自定义回答（`或写下你的回答…`）：`select` 也接受读者自己的话，
  发送 `{ value: text }`；输入会清掉已选行，已选与已输入永远只有一个高亮；
- 正在发送时只有被按下的那一行改词（`· 发送中…`），其余按钮禁用但保持原文；
- 取消同样回一条答复，绝不把 Pi 永久挂起。
- **同一对话可以有多个问题同时打开**（并行工具调用各自等待审批）。服务端按对话排队，
  `/api/session` 的 `pendingDialogs` 带全部问题；手机按 id 收进 `dialogQueue`，答完队头
  自动显示下一个，`remote_dialog_closed` 只移除那一个 id。
- **工具审批带 `summary`**（`bash: <命令>`，edit/write 为 `write: <文件名>`），主进程生成；
  审批载荷与 `cwd` 不上手机；shell 命令作为 `summary` 的文本下发，因为它是读者要批准的内容。
- **手机看不全的问题留在电脑上**：标题、正文、占位符或编辑器预填超过 2000 字符的对话框
  不再被静默截断后转发（计划模式审阅就是这样一个 confirm），由桌面回答。
- 卡片不是模态：`role="status"` 会播报新问题，卡片本身可聚焦，问题结束且焦点没被别处
  拿走时交还输入区。

## 8. 视觉与 class 约定

- 所有选择器以 `.m-` 前缀（mobile）：`.m-shell`、`.m-bar`、`.m-list`、`.m-row`、
  `.m-conv`、`.m-composer`、`.m-sheet`、`.m-banner`、`.m-dialog-card`。
- 设计语言是**安静的仪器**：近黑画布（暗色 `#0f1012`，亮色 `#fbfbf9`）、白色/浅灰分组卡片、
  1px 细线分隔；珊瑚色 `--m-accent` **只留给活着的东西与品牌标记**，不拿来做按钮底色。
- 主按钮是墨色（`--m-primary` / `--m-primary-ink`），危险操作用 `--m-danger` 文字与
  `--m-danger-ink` 底色；用户气泡是中性灰，不是强调色。
- 设计 token（`styles/tokens.css`）：暗色为默认，`@media (prefers-color-scheme: light)` 覆盖；
  圆角 `--m-r-1/2/3`、间距 `--m-sp-1..5`、字号 `--m-fs-caption/body/chat/title`。
- 触控目标 ≥ 44px；输入框 `font-size: 16px`（iOS 防缩放）；`env(safe-area-inset-*)` 全部处理；
  `height: 100dvh` 有界外壳 + 内部独立滚动（沿用现有约束，见 `tests/ux-runtime-wave2.test.ts`）。
- 只有 `prefers-reduced-motion` 之外才做过渡；运行中的指示是**呼吸点**，不是 spinner。
  运行中的工具行只保留图标的强调色墨水——每行一个呼吸光晕已退役。

### 8.1 结构钩子（审计与测试依赖，不得改名）

| 选择器 | 位置 |
|---|---|
| `[data-app="remote"]` | 外壳根节点 |
| `[data-view="pair"|"home"|"project"|"conversation"]` | 当前视图容器 |
| `[data-connection="idle|connecting|online|reconnecting|offline|unauthorized"]` | 外壳根节点上 |
| `[data-banner="reconnect"]` | 断线/重连条 |
| `[data-install-card]`、`[data-install-action]` | 安装引导卡片与按钮 |
| `[data-device-button]`、`[data-sheet="device"|"install"|"session-actions"|"new-chat"]` | 设备 Sheet 与项目选择 Sheet |
| `[data-drawer-button]`、`[data-machine-info]`、`[data-home-runs]` | 首页：抽屉入口、电脑信息行、工作摘要行 |
| `[data-home-compose]`、`[data-compose-target]` | 首页撰写区与新对话的项目 chip |
| `[data-drawer]`、`[data-drawer-project]`、`[data-drawer-project-new]`、`[data-drawer-session]`、`[data-compose-workspace]` | 对话抽屉与项目选择 Sheet 的行 |
| `[data-session-row]` | 项目页的对话行 |
| `[data-composer-form]`、`[data-composer]`、`[data-send]`、`[data-stop]` | 输入区（`data-stop` 在运行且草稿为空时出现） |
| `[data-stop-header]`、`[data-conversation-menu]` | 对话页 AppBar 的停止与菜单 |
| `[data-newchat]` | 项目页常驻的新对话输入区 |
| `[data-pending]` | 已发送、等待 Pi 回显的用户气泡 |
| `[data-md]`、`[data-code-block]`、`[data-tool-row]`、`[data-thinking-row]`、`[data-user-message]`、`[data-assistant-message]` | 对话内容 |
| `[data-dialog-card]`、`[data-dialog-option]` | 阻塞对话框 |
| `[data-dialog]`（原生 dialog 元素上） | Sheet 根节点 |
| `[data-toast]` | Toast |

## 9. 验证

1. `npm run typecheck`、`npm run lint`、`npm test` 全绿。
2. `npm run remote:preview`：本地 mock 服务（`scripts/remote-preview.mjs`）用假数据
   （3 个项目、若干运行/等待/已结束对话、Markdown/代码/工具/长输出的对话）服务
   `out/remote`，用于设计与审计，不需要启动 Electron。
3. `node output/audit/check-remote-app.mjs`：Electron 以 390×844（DPR 3、移动 UA）打开预览服务，
   断言：外壳 100dvh 内滚、安装入口存在、首页为「电脑信息 + 撰写框」、抽屉按项目列出对话并
   能打开一个会话、对话渲染 Markdown/代码/工具行、发送与停止打到 mock、断线条出现、
   返回键路由、无横向溢出、控制台无错误；截图落 `output/audit/shots/`。
4. `tests/remote-app.test.ts`：路由解析、草稿持久化、退避策略、activity 归并、
   manifest/sw/icons 一致性（manifest 引用的文件必须存在、图标尺寸正确）、
   `index.html` 的 PWA meta、CSS 触控目标/16px 输入（结构断言）；
   以及本轮与既有契约：抽屉的项目→对话投影与本地过滤、撰写目标回退与记忆、
   电脑信息行、行元素复用与缓存裁剪、
   发送先行气泡与回显清除、三订阅者拆分与路由分包、单按钮发送/停止、
   自适应活动轮询、自定义对话框回答。
5. 主进程侧：`tests/remote-access.test.ts` 增补 `serveUi` 白名单/MIME/Cache-Control、
   `/api/status`、`/api/activity`、`/api/session/name`（含 401/400/404 分支）。

## 10. 已知限制（要写进界面与文档）

- 局域网 HTTP 不加密：设置页与手机设备 Sheet 都说明；公网地址必须是 HTTPS，但 TLS 在隧道提供方终止，不是端到端加密。
- Android 上 HTTP 站点无法得到独立窗口，只能「添加到主屏幕」；HTTPS（隧道 / Tailscale Serve）下才可完整安装并启用 Service Worker。
- 读者发送的图片与模型回复中的图片会显示（快照保留最近 3 张、合计 ≤ 900 000 个 base64 字符）；工具结果中的图片仍是占位文本。
- 消息/历史有服务端上限（100 条、单字符串 64k、整份快照 256k），超出的部分如实标注「已省略」。
- Cloudflare Quick Tunnel 每次启动都会换一个 `trycloudflare.com` 地址，已配对的手机会因为 origin 变化而需要重新配对；它也不保证 SSE，实时靠手机端的看门狗回退到快照读取。日常使用应选择命名隧道、自有 HTTPS 地址或 Tailscale。
- Tailscale 以 100.x 地址列出；MagicDNS 名称需要在「自有公共地址」里填写（通常配合 `tailscale serve` 的 HTTPS 地址）。

## 11. 跨网络访问与第二轮手机体验（2026-12）

### 11.1 三条通路，一个服务

`/api/*` 与静态资源仍由同一个 HTTP 服务提供，区别只在地址与来源：

| 通路 | 地址来源 | 客户端来源 | HTTPS |
|---|---|---|---|
| 局域网 | 私有 IPv4 + 端口 | 私有 IPv4 / IPv6 ULA | 否 |
| Tailscale | 100.64/10 地址 | tailnet 对端 | 否（WireGuard 加密链路） |
| 公网 | 设置里的自有地址，或应用托管的 Cloudflare Quick Tunnel | 隧道连接器（回环/局域网） | 是（隧道提供方终止） |

- Host 白名单是精确匹配：localhost、每张本地网卡、当前公网地址；通配符与未配置的域名一律 421（防 DNS rebinding）。
- 公网请求必须经本机回环或局域网到达；路由器端口转发到桌面仍被来源检查拒绝。
- 公网地址只接受 HTTPS；`http:` 仅限回环、RFC 1918 与 tailnet 地址。
- 配对限流同时有每来源 8 次/分钟与全局 40 次/分钟；转发头只在已配置的公网 Host 上、且值能被 `net.isIP` 解析时才作为来源。

### 11.2 桌面设置页

「远程访问」页在连接开关下多了：

- 地址列表（同一 Wi-Fi / Tailscale / 公网），点选决定二维码打开的地址，另可复制；
- 「跨网络访问」组：Cloudflare Quick Tunnel 开关与状态、自有公网地址输入、本地端口（留空自动；固定端口让主屏幕图标的 origin 稳定）；
- 端口绑定失败会恢复上一个监听并说明，不会留下「开关开着但没有服务」的状态；
- 隧道启动期间已生成配对码时显示「等待地址」，不会把配对码藏起来或让读者误以为没有生成。

### 11.3 手机端

- **图片**：输入区新增相机/相册入口，选中后在本地降采样（最长边 ≤ 1600px，单张 ≤ 300 000 个 base64 字符），随 prompt 以 Pi 的 inline image 形状发送；气泡显示缩略图，点开全屏查看。离线缓存不保存图片字节（超出上限时剥离图片后再存文本），避免为一张图丢掉整段对话。
- **导航**：`navigate` 用 `pushState` 记录来源，Back 优先 `history.back()`；从首页直接打开对话后返回的是首页，而不是一个没去过的项目页。深链在配对完成后继续打开。
- **冷启动**：token 同步读取，已有配对时首帧不再闪配对页；首页、项目、活动与最近对话写入有界快照（`pi-remote.home.v1`），离线启动先画上次的库。
- **可靠性**：所有 JSON 请求 20 秒超时；SSE 握手 15 秒超时；可见页面每 15 秒检查一次流是否静默超过 45 秒，静默则重连并重读快照；settle 后不再用周期快照覆盖正在直播的 transcript。
- **状态**：被删除的对话显示终止提示与返回入口，不再保留一个只能失败的输入区；思考内容被剥离时显示「思考已省略」而不是空抽屉；未读点有「未读」文本替代；运行中的操作栏不再压缩两个 44px 按钮。
- **操作**：首页即新对话撰写框（项目 chip 可换项目，对话菜单的「新对话」也会回到这里）；
  settled 回答右上角有单条复制；活动轮询发现运行开始/结束时只重读受影响的项目。
- **可读性**：`--m-text-faint` 与浅色强调色调整到满足 4.5:1；输入区发送/附件按钮、跳转、输出分页、思考行、横幅按钮与安装卡片都达到 44px 触控目标（视觉尺寸可小，命中区域补齐）。
- **键盘**：`visualViewport` 写入 `--m-viewport-h`，iOS 键盘弹出时外壳随之缩短，输入区保持可见。

### 11.4 验证

- `tests/remote-tunnel.test.ts`：跨 chunk 的地址解析、启动超时、提前退出、ENOENT、停止后旧进程输出失效。
- `tests/remote-access.test.ts`：Tailscale 地址、公网地址校验（HTTPS/自有网络）、公网 Host 白名单与 HSTS、转发 IP 只接受合法 IP、全局配对预算、图片校验（类型/签名/数量）。
- `tests/remote-app.test.ts`：首帧不闪配对页、Back 弹栈、离线首页快照、图片入口与占位、删除对话的终止态、新对话入口、44px 目标、请求超时与看门狗。
- `npm run typecheck`、`npm run lint`、`npm test` 全绿。

## 12. 撰写式首页与对话抽屉（2026-12）

首页从「运行中 / 最近 / 项目」三段列表改为**一个新对话输入框**，层级（项目 → 对话）移进
左上角按钮打开的抽屉。目标是：打开即能写，历史仍在一步之内，且不新增任何 API。

- **不新增路由**：电脑信息只用 `/api/status`（版本、网络、配对设备）与页面自身的
  `location.host`；抽屉是 `/api/home` 已下发数据的本地投影，展开、收起、过滤都不发请求——
  例外是被服务端截断的项目（`sessionsTruncated`），它在该组展开或搜索时补读一次完整列表。
- **项目是撰写目标**：封闭 API 要求新对话带 `workspaceId`，所以输入框上方有项目 chip；
  选择写入 `pi-remote.compose-workspace.v1`，随启动恢复，项目消失时回退第一个但不覆盖偏好。
  原「新对话先选项目、再进项目页」的流程改为「选项目、留在首页输入」。
- **抽屉与电脑端侧边栏同构**：项目行展开/收起（`aria-expanded`）、对话行进入会话；
  点遮罩、Escape 或关闭按钮退出；首次打开只展开有运行中对话的项目和当前撰写项目。
- **保留的行为**：流式（会话页未改）、草稿（`new/<workspaceId>` 与附件键不变）、
  离线缓存（`/api/home` 快照）、发送/停止（会话页单圆钮未改）、
  运行中/待回答/未读标记（抽屉行复用 `SessionRow`）、项目页深链（`#/p/<id>` 仍在）。
  阻塞对话框（`DialogCard`）此后增加了审批摘要、问题队列、焦点与播报，见 §7.6。
- **验证**：`npm run build:remote` 后 `npm run remote:preview`，在 390×844 真浏览器里检查
  首页只有信息行 + 撰写框、抽屉分组与开合、对话进入、遮罩关闭、无横向溢出；
  `tests/remote-app.test.ts` 钉住上述投影与钩子。
