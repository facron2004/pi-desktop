<div align="center">

<img src="build/icon-geometric.png" alt="Pi Desktop" width="76" />

# Pi Desktop

**为 Pi coding agent 打造的桌面工作台**

在一个窗口里完成对话、代码修改、Git 审查与终端操作。

[![Release](https://img.shields.io/github/v/release/facron2004/pi-desktop?style=flat-square&color=2563eb)](https://github.com/facron2004/pi-desktop/releases/latest) [![Platform](https://img.shields.io/badge/Windows-x64%20%7C%20ARM64-0078D4?style=flat-square)](https://github.com/facron2004/pi-desktop/releases/latest) [![Pi](https://img.shields.io/badge/Pi-1.12.0-7c3aed?style=flat-square)](https://github.com/earendil-works/pi) [![Electron](https://img.shields.io/badge/Electron-44.10-47848F?style=flat-square&logo=electron&logoColor=white)](package.json) [![React](https://img.shields.io/badge/React-19-149ECA?style=flat-square&logo=react&logoColor=white)](package.json) [![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?style=flat-square&logo=typescript&logoColor=white)](package.json) [![License](https://img.shields.io/badge/License-MIT-16a34a?style=flat-square)](LICENSE)

[下载](https://github.com/facron2004/pi-desktop/releases/latest) · [快速上手](#快速上手) · [使用指南](docs/user-guide.md) · [扩展市场说明](docs/marketplace.md) · [Mermaid 图表插件](docs/mermaid-plugin.md) · [PM 插件套件](docs/pm-plugin-suite.md) · [开发文档](docs/development.md) · [更新日志](CHANGELOG.md)

</div>

![Pi Desktop 浅色工作台](docs/screenshots/workbench-light.png)

<p align="center"><sub>实际应用截图（浅色三栏工作台、任务进度轨道、Mermaid 图表与代码改动摘要）；对话与项目内容为演示数据。</sub></p>

## 简介

Pi Desktop 是 [Pi coding agent](https://github.com/earendil-works/pi) 的独立 Electron 图形客户端，通过 RPC 协议驱动 Pi。它在一个窗口内整合对话信息流、任务轨道、文件与差异审查、内置终端以及插件与自动化工作台，同时完整保留 Pi 的模型、工具、会话树、技能与扩展生态。

## 核心功能

| 能力 | 说明 |
| --- | --- |
| 会话与项目 | 按项目管理对话（支持自定义 Emoji 图标与配色），检索、重命名、置顶、导出 HTML、浏览会话树并分支；多会话可在后台并行运行，空转 RPC 进程自动 LRU 回收。 |
| 对话信息流 | 微任务合批与单帧原子流式渲染，长回答按已完成 Markdown 块缓存、只重解析仍在增长的尾部，桌面与手机共用同一套分块与表格渲染；保留独立滚动记忆、子智能体标题栏状态入口，以及轮次速度、Token 缓存命中与上下文环形指示器。 |
| Git 工作流 | 查看分支、工作区状态、变更/全量双索引文件树与逐文件 Diff 对比，暂存、提交、回退改动，并管理分支；空会话可勾选创建工作树，选择已检出的分支会打开对应目录；侧栏会话行会标出该对话创建的 Pull Request，悬停可看标题、仓库与改动行数；可为一轮改动预览并整轮撤销。 |
| 工作区工具 | 文件名与全文搜索、语法高亮、代码变更审查、图片查看与输入框生图、内置浏览器视图，以及支持 PowerShell、CMD、Git Bash 和 WSL 的集成终端；文件预览工具栏可直接用默认应用打开当前文件，并在不卸载代码的情况下刷新。 |
| 浏览器操作 | 在 设置 → 扩展 → 插件 → 内置能力 中开启后，代理可打开右侧浏览器面板并直接操作网页：读取页面结构与元素编号、点击、输入、按键、滚动、截图和查看控制台；也可改用本机 Chrome / Edge（自动优先 Chrome），使用独立的自动化配置、默认无头运行，不接触你自己的浏览器登录。 |
| 存储与数据迁移 | 「存储与数据」按「你的数据 / 可重建」展示占用、占比条与测量时间，可逐项清理缓存与索引、已下载更新、旧版 Pi CLI 和日志；「数据迁移」可把 Claude Code / Codex 的对话全部或逐条导入为新的 Pi 会话，工具调用与子智能体记录不导入。两页都在 设置 → 数据 下。 |
| 模型与任务 | 配置提供商和模型（可从内置提供商目录一键预填，也可自定义 API），选择权限与推理强度；支持普通、Goal、Plan、Swarm 和 Subagent 模式，Swarm 支持直接在普通文件夹中协作，在 Git 仓库中则为成员创建独立工作树，改动通过项目检查后再合入；右侧任务轨道实时同步分支变更、计划进度与交付物；会话上下文页按条列出系统 / 工具 / 消息的占用，并可回到对应轮次。 |
| 扩展与插件市场 | 官方货架，不再读取 Pi 社区目录。自带包（Product Manager Suite、同花顺 iFinD、Word / Excel / PowerPoint、小红书、抖音、Mermaid、Gmail）标为官方，各有图标和中文说明；另有 35 个精选上游插件和技能（如 Superpowers、Anthropic Skills、Ponytail、Mem0、pi-web-access），只收 GitHub 100 星以上、可安装的项目，按星标排序；卡片显示星标，详情页显示星标与 fork 快照，说明与图标由本应用补齐，安装仍走上游来源。安装后可用 API Key 或 MCP 一步完成配置（Gmail 包改为 gmcli 技能，需先在终端安装并授权 gmcli），安装过程实时显示进度，也可创建本地资源；技能默认按需加载（`desktop_skill` 工具），可在设置 → 扩展 → 技能中改为完整广告；设置 → 扩展管理已安装的插件、技能、MCP 与钩子。 |
| Mermaid 图表 | 对话里的 Mermaid 代码块直接渲染为可缩放、可全屏、可导出 SVG 的图表；输入框提供流程图、泳道图、时序图等 13 个产品经理模板；作图规范、校验与技能改由可安装的 Mermaid Diagrams 插件提供。 |
| 产品经理插件套件 | 一个可安装的 Product Manager Suite 包，内含 5 套工具与 8 个技能：PRD / 用户故事 / 优先级 / 实验、竞品情报、用户反馈聚类、定价与包装、Jira / Linear / Notion / 飞书等 MCP 连接配方。 |
| 自动化、IM 与远程 | 设置一次性或周期定时任务（也可让智能体在对话中代建）；接入飞书（扫码一键创建应用，官方长连接）、微信（官方智能机器人 iLink，扫码登录）与企业微信（官方智能机器人）频道，双向驱动对话并在完成、需确认时推送；在可信局域网中配对手机远程查看、发送、停止、应答确认与新建对话；Windows 安装版支持应用内检测 GitHub Release 并完成 SHA-256 校验自动安装。 |
| 记忆、快捷键与外观 | 按项目保存可管理的会话记忆；支持自定义与检索应用快捷键、自动标题、主题预设（菜单以 ChatGPT / Claude / Pi / GitHub / Vitesse / Nord 各自标志区分）、强调色、可搜索字体、10–20 px 文字大小，以及侧栏运行标记（转圈或矩阵雨，减少动态效果时回退为转圈）。 |

<details>
<summary>更多界面：深色工作台与变更审查、扩展市场、外观设置</summary>

### 深色工作台与文件变动审查

![Pi Desktop 深色工作台与文件变动审查](docs/screenshots/workbench-dark.png)

### 插件与技能市场（官方货架）

![Pi Desktop 扩展市场](docs/screenshots/extensions-marketplace.png)

### 外观设置

![Pi Desktop 外观设置](docs/screenshots/appearance-settings.png)

</details>

## 下载与安装

当前发布版本为 **v0.18.2**，内置 **Pi 1.12.0**。安装版与免安装版均无需额外安装 Node.js 或 Pi CLI。

| 平台 | 下载 |
| --- | --- |
| Windows x64 安装版 | [下载 EXE](https://github.com/facron2004/pi-desktop/releases/download/v0.18.2/Pi.Desktop-0.18.2-x64.exe) |
| Windows ARM64 安装版 | [下载 EXE](https://github.com/facron2004/pi-desktop/releases/download/v0.18.2/Pi.Desktop-0.18.2-arm64.exe) |
| Windows x64 / ARM64 通用安装版 | [下载 EXE](https://github.com/facron2004/pi-desktop/releases/download/v0.18.2/Pi.Desktop-0.18.2.exe) |
| Windows x64 免安装版 | [下载 ZIP](https://github.com/facron2004/pi-desktop/releases/download/v0.18.2/Pi.Desktop-0.18.2-portable-x64.zip) |

免安装版解压后运行 `Pi Desktop.exe`。文件校验值见 [SHA256SUMS.txt](https://github.com/facron2004/pi-desktop/releases/download/v0.18.2/SHA256SUMS.txt)，版本说明见 [v0.18.2 更新说明](docs/releases/v0.18.2.md)。

## 快速上手

1. 启动应用，打开希望 Pi 处理的项目文件夹（或把文件夹拖进窗口）。
2. 在「设置 → 模型管理」添加提供商，填写 Base URL 和 API Key，拉取模型、检测连通性后保存。已有的 Pi 登录或配置可复用，详见 [认证说明](docs/user-guide.md#模型与认证)。
3. 输入任务，或用 `@` 引用项目文件，发送后查看回复与工具过程。
4. 在工具面板查看文件和 Git 更改，确认后再提交需要保留的修改。

重启应用会恢复上次的项目并进入新聊天；点击侧栏中的历史会话后才会继续该会话。Pi 使用当前用户的权限执行操作，项目配置与扩展的加载可在设置中控制。

## 常用快捷键

| 快捷键 | 操作 |
| --- | --- |
| `Ctrl+N` | 新聊天 |
| `Ctrl+B` | 显示或隐藏侧栏 |
| `Ctrl+J` / `Ctrl+Alt+T` | 开合工具栏 / 任务状态栏 |
| `Ctrl+Shift+E` / `Ctrl+Shift+R` | 打开项目文件页 / 变更文件页 |
| `Ctrl+Alt+B` / `Ctrl+Alt+M` | 打开浏览器页 / 音乐页 |
| `Ctrl+Alt+I` / `Ctrl+Alt+S` | 打开图片页 / 集群页 |
| `Ctrl+Shift+S` / `Ctrl+Shift+M` | 开合定时任务 / 插件市场 |
| `Ctrl+Alt+R` | 打开评审页 |
| `Ctrl+Shift+P` | 命令启动器 |
| `Ctrl+F` | 搜索当前会话 |
| `Ctrl+Alt+↑` / `Ctrl+Alt+↓` | 切换上一个 / 下一个会话 |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | 切换工具面板的下一页 / 上一页 |
| `Ctrl+P` / `Ctrl+T` | 切换模型 / 推理强度 |
| `` Ctrl+` `` | 打开终端 |
| `Ctrl+/` | 查看完整快捷键列表 |

更多操作见 [使用指南](docs/user-guide.md)。

## 本地开发

需要 **Node.js 22.19+** 与 npm。

```bash
git clone https://github.com/facron2004/pi-desktop.git
cd pi-desktop
npm ci
npm run dev
```

构建、测试、打包与协议约定见 [开发文档](docs/development.md)，提交修改前请阅读 [AGENTS.md](AGENTS.md)。

## 反馈与许可

遇到问题可提交 [Issue](https://github.com/facron2004/pi-desktop/issues)，并附应用版本、操作系统、复现步骤与已脱敏的截图或日志。

项目采用 [MIT 许可证](LICENSE)。感谢 [Pi](https://github.com/earendil-works/pi) 及其贡献者；Pi Desktop 是独立的社区客户端。
