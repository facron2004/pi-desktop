# 开发文档

[返回项目首页](../README.md) · [使用指南](user-guide.md) · [贡献约定](../AGENTS.md)

## 环境与启动

需要 Node.js 22.19+、npm 和 Git。Pi 作为项目依赖安装，版本以 `package.json` 中的 `@earendil-works/pi-coding-agent` 为准。

```bash
git clone https://github.com/facron2004/pi-desktop.git
cd pi-desktop
npm ci
npm run dev
```

## 常用命令

| 命令 | 用途 |
| --- | --- |
| `npm run dev` | 启动 Electron 开发环境与热更新（同时监听手机端 bundle）。 |
| `npm run remote:watch` | 只监听并重建手机端 bundle。 |
| `npm run typecheck` | 检查主进程、preload 与渲染器的 TypeScript 类型。 |
| `npm run lint` | 先跑仓库约定检查，再跑 ESLint；CI 与发布流程的第一个门。 |
| `npm run lint:repo` | 只跑不依赖第三方库的约定检查：BOM、换行、行尾空白、`readline`、stdout 与渲染器越界。 |
| `npm run lint:eslint` | 只跑 ESLint（需要语法树的规则：未使用绑定、Hook 顺序、死赋值、丢失的 `cause`）。 |
| `npm test` | 运行全部单元与集成套件（主进程、IPC、渲染器、对抗用例），约两分钟。 |
| `node tests/run.mjs --only=<名称>` | 用同一套打包器、mock 与环境只跑匹配的套件，便于调试。 |
| `npm run test:ui` | 构建后用真实 Electron 渲染器跑界面回归检查（隔离 profile）。 |
| `npm run test:e2e` | 启动真实内置 CLI 的一次完整运行（需要供应商认证，会产生费用）。 |
| `npm run build` | 生成生产构建到 `out/`（桌面端与手机端）。 |
| `npm run build:remote` | 只构建手机端 bundle。 |
| `npm run start` | 预览已构建的应用。 |
| `npm run dist` | 按 electron-builder 配置生成发布包到 `release/`。 |
| `npm run dist:dir` | 生成解包应用目录。 |
| `pwsh -File scripts/prepare-release-assets.ps1 -Version <版本>` | 把 `release/` 里的产物整理成发布资产：免安装 zip、发布用文件名和 `SHA256SUMS.txt`。 |
| `npm run icon` | 重新生成应用图标。 |
| `npm run installer-art` | 重新生成旧 NSIS 向导的页眉与侧栏位图（当前发布流程已不再使用）。 |

## Windows 安装器外观

Windows 发布包使用应用自绘的安装向导，不再显示 NSIS 页面。安装界面是一个无边框 Electron 窗口，页面与样式在 `setup/index.html`，安装逻辑在 `src/main/setup/`。主进程入口根据参数分流：`--setup` 或 portable 启动时由 electron-builder 注入的 `PORTABLE_EXECUTABLE_FILE` 进入安装界面，`--uninstall` 进入卸载界面，其余情况启动正常应用。

发布产物是 electron-builder 的 `portable` 目标：外层 NSIS 自解压壳完全静默，只负责把应用解压到临时目录并启动安装界面；实际安装、快捷方式、卸载注册表项和卸载清理都由应用自己完成。自动更新复用同一产物，使用 `--updated /S --force-run --install-dir=<现有目录>` 静默完成覆盖安装。

安装位置遵循固定规则：无论选择哪个文件夹，安装程序都会在其中创建 `Pi Desktop` 子文件夹；若所选路径已以 `Pi Desktop` 结尾则保持不变。`scripts/make-installer-art.mjs` 与 `build/installerHeader.bmp`、`build/installerSidebar.bmp` 仅作为旧 NSIS 构建的参考保留。

协议冒烟检查：

```bash
node scripts/rpc-smoke.mjs "C:/path/to/project"
node scripts/rpc-ui-smoke.mjs
```

`rpc-smoke` 会启动真实内置 CLI 并操作测试会话；运行前确认指定的工作目录。`rpc-ui-smoke` 通过临时扩展检查 select、confirm、input、editor 等 UI 往返。

`npm run test:e2e` 会发起真实模型任务并验证事件投影与停止流程，需要已有供应商认证，可能产生模型调用费用。

`npm run test:ui` 自己完成构建，然后用真实渲染器（隔离的 userData、夹具项目与本地假供应商）检查对话、侧栏、任务栏、工具面板、蜂群页、侧边对话、终端、对话框与中文界面等 45 项行为；单测看不到的 DOM、CSS 与几何规则由它把关。

## 项目结构

```text
src/
├─ main/                    Electron 主进程、窗口、IPC、设置与会话索引
│  ├─ pi/                   CLI 定位、RPC 客户端、运行时、子智能体与任务模式
│  ├─ channels/             飞书 / 微信 IM 频道
│  ├─ memory/               持久记忆的提取与存储
│  ├─ providers/            模型提供商的配置存储
│  ├─ setup/                应用自绘安装 / 卸载界面（`setup/index.html`）的逻辑
│  ├─ git.ts                分支、工作区、差异和提交操作
│  ├─ sessions.ts           会话读取、搜索与用量汇总
│  └─ screenshot.ts         显式启用的截图辅助入口
├─ remote/src/              手机远程访问 Web App（独立 bundle）
├─ preload/                 contextBridge，渲染器访问主进程的唯一入口
├─ shared/types.ts          共享协议及业务类型
└─ renderer/src/
   ├─ components/           会话、输入框、设置、工具面板和查看器
   ├─ lib/thread.ts         Pi 事件与历史会话的统一投影
   ├─ lib/tool-renderers.ts  工具类型与摘要
   ├─ store/useAppStore.ts   运行状态、会话切换和应用操作
   └─ styles/               CSS、主题和设计 Token
```

## Pi 协议与状态

Pi Desktop 通过子进程的 stdin/stdout 与 Pi RPC 通信，stderr 仅用于诊断。应用不重新实现 Pi agent。

- JSONL 只按 LF 换行符（U+000A）拆帧，不能使用 readline，因为 JSON 字符串允许包含 U+2028 和 U+2029。
- 请求通过 `id` 关联响应，不能依赖返回顺序。
- 会话由 [`lib/thread.ts`](../src/renderer/src/lib/thread.ts) 投影，实时事件和历史回放共用同一 reducer。
- 工具以 `toolCallId` 去重并保留首次出现的位置；partial result 是最新快照，不是增量。
- `agent_settled` 才表示本次运行落定，不能把 `agent_end` 当作工作结束。
- 扩展对话框必须使用 Pi 原始请求 id 回答，不能创建新 id。
- 在会话切换等操作前清空待绘制更新，防止内容写入另一会话。

新增 Pi 能力时先检查上游协议文档，依次补齐共享类型、IPC、preload、store 和必要的事件投影。完整约定见 [AGENTS.md](../AGENTS.md)。

## 渲染器与窗口

渲染器开启 `contextIsolation`，不启用 `nodeIntegration`。文件、Git、系统字体及其他本机操作必须经过类型化桥接，MCP 的凭证值不得进入渲染器。

窗口可能在 Pi 停止前销毁。发送事件使用 `sendToWindow`，访问窗口前检查 `isDestroyed()`；延迟保存等计时器也需要在关闭时清理。

## 样式与界面验证

使用普通 CSS 和 [`tokens.css`](../src/renderer/src/styles/tokens.css) 中的语义变量，保持明暗主题、字体缩放和窄窗口下的可用性。

修改会话或交互后，除类型与单元测试外，还应运行实际 Electron 界面。主进程提供由环境变量显式启用的截图入口：

```powershell
$env:PI_DESKTOP_SCREENSHOT = 'output/screenshot.png'
$env:PI_DESKTOP_USER_DATA = 'output/screenshot-profile'
$env:PI_DESKTOP_WORKSPACE = 'C:/path/to/project'
$env:PI_DESKTOP_THEME = 'light'
npm run build
npx electron .
```

使用独立 `PI_DESKTOP_USER_DATA` 保护日常配置。协议或会话验证还应指定独立的 `PI_CODING_AGENT_SESSION_DIR`。全部截图参数见 [AGENTS.md 的 Screenshot harness](../AGENTS.md#screenshot-harness)。

## 持续集成

`.github/workflows/ci.yml` 在每次推送到 `main` 与每个 Pull Request 上运行：规范检查（`npm run lint`，仓库约定 + ESLint）、类型检查、全部单元套件，以及 `npm run test:ui` 的真实渲染器验收。发布工作流（`release.yml`）只由标签触发，并保留自己的一份规范检查、类型检查与单元测试，所以发布永远不是从一棵未验证的树上切出来的；真实渲染器验收留在 CI——标签通常切自已通过 CI 的提交，把它放进发布任务只会让发布更容易被一个与产物无关的界面检查卡住。单元套件里有一个只在 CI 出现的偶发情形：`node --test` 的一个子进程在报告任何测试之前就退出了（runner 同时跑四个套件时偶尔起不来下一个 worker）。`tests/run.mjs` 区分「具名测试失败」与「套件文件没有报告任何测试」，只有后者会原地重跑一次；具名断言失败从不重试。

## 提交与发布

提交前运行 `npm run lint`、`npm run typecheck`、相关测试和 `git diff --check`。对界面与打包改动，应同时保存实际运行证据。

发布时同步 `package.json` 与 `package-lock.json` 的版本，更新 [`CHANGELOG.md`](../CHANGELOG.md) 和 `docs/releases/v<版本>.md`。`docs/releases/` 是版本说明的唯一来源：它既是 GitHub Release 正文，也是应用内「更新内容」的离线副本；`scripts/prepare-release-assets.ps1` 同时会把它复制为发布资产 `RELEASE_NOTES.md`，供旧版本在检查到新版本后单独读取。构建后的 EXE、ZIP 与校验文件通过 GitHub Release 分发，不提交到 Git。

发布包应在独立配置与会话目录中实际启动，检查应用版本、内置 Pi、关键页面与正常退出，并核对包中构建文件。ARM64 构建成功与在 ARM64 设备实际运行是不同的验证范围，发布说明应分别记录。

## 用 GitHub Actions 发布

`.github/workflows/release.yml` 在推上 `v*` 标签时自动打包并发布 Windows 版：

1. 核对标签与 `package.json` 的版本一致，然后跑类型检查、单元测试和 `npm run dist`。
2. 用 `scripts/prepare-release-assets.ps1` 整理产物：免安装 zip、发布用的文件名（`Pi.Desktop-<版本>-x64.exe` 这种不带空格的名字）、`RELEASE_NOTES.md` 和 `SHA256SUMS.txt`。
3. 用 `gh release create` 建 Release，版本说明取 `docs/releases/<标签>.md`；没有这份文件就用 GitHub 生成的说明。同名 Release 已存在时改成覆盖上传。
4. 单独一个 job 把 README 里的下载链接改到新版本，并提交回默认分支。

发布本身不做代码签名。应用内更新读的是 `releases/latest`，所以 Release 不能是草稿或预发布，否则旧版本收不到更新提示。

应用内更新不占用整条横幅，而集中在侧栏「设置」旁的更新按钮浮窗里：浮窗列出当前版本、安装包大小、是否可重启安装，并直接呈现该版本的更新内容；下载时显示百分比与已下载字节数，随后依次是校验安装包、等待重启、准备重启和正在重启安装，操作按钮也放在浮窗内。「关于」页保留相同的阶段说明、完整更新内容入口与手动更新按钮。点击重启后，屏幕中央会显示一条浮条展示更新进度，应用关闭时浮条随窗口一起消失。浮窗读取更新内容时使用 `docs/releases/v<版本>.md`（当前版本随包内置）或发布资产 `RELEASE_NOTES.md`，主进程把读到的内容缓存在 `userData/update-notes/v<版本>.md`。点击重启前会在 `userData/update-attempt.json` 写下这次尝试；新版本启动时消费该记录并让浮窗随旧进程自然消失，旧版本在安装失败后重新启动时则提示更新未完成，可重试。

发布步骤：

```bash
# 先改好 package.json、package-lock.json、CHANGELOG.md 和 docs/releases/v<版本>.md
git tag v0.11.7
git push origin v0.11.7
```

也可以在 Actions 页面手动触发这个工作流，填上版本号，并选择建草稿还是预发布。
