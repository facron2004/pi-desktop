# 抖音短视频

抖音短视频策划，装进 Pi。从选题到分镜、标题、话题和发布后复盘，一套能直接开拍的流程。

> **独立包**：一个文件夹、一份 `pi` manifest 和它自己的技能；安装与登录都不依赖插件市场。

## 状态

| 项目 | 说明 |
|---|---|
| 连接器 | CLI：`douyin-open-cli` |
| 检查 | `douyin-open-cli auth status` |
| 就绪 | 状态显示已登录，且 `douyin-open-cli video list` 等只读命令能返回结果 |
| MCP | 不注册；登录态和平台调用都由 `douyin-open-cli` 负责 |

## 能做什么

- **选题**：按赛道、人设、目标给出 5 个可拍选题，写清人群和钩子。
- **3 秒钩子**：10 种开场句式，按口播、剧情、测评、教程分类。
- **脚本**：完整口播稿、剧情脚本、测评结构、教程步骤，带时间轴。
- **分镜表**：镜号、时长、画面、台词、字幕、音效，一行一个镜头。
- **标题与话题**：标题、描述、5–8 个话题标签。
- **发布与复盘**：封面、发布时间、评论区运营、2 秒跳出/完播/互动/转粉的诊断顺序。

## 安装与连接

```bash
pi install npm:@facron2004/pi-douyin
```

这个包用抖音开放平台的官方 CLI `douyin-open-cli`，不注册 MCP。先按官方指南安装（Windows 用 `install.ps1 -AddToPath`，macOS/Linux 用 `install.sh`）：

`https://lf-aihub.douyinpic.com/obj/developer/douyin-open-cli/douyin-open-cli-installation-guide.md`

然后扫码登录：

```bash
douyin-open-cli auth login
douyin-open-cli auth status
```

常用命令：`video list`、`video get`、`video text`、`video parse`、`search all`、`search video`、`comment list`、`user profile`、`user favorites`，以及（版本支持时）`video upload` → `video upload-image` → `video publish`。写操作会先请你确认文件和文案，再加 `--yes` 执行；以安装版本的 `douyin-open-cli help` 为准。

新对话里说「帮我写一个 60 秒口播脚本」「这个产品怎么做测评视频」「这条视频完播率低怎么改」，模型会加载这个技能。

## 边界

- 不自动发布、不批量搬运、不刷量、不伪造数据。
- 合规清单是写作检查，不构成法律意见；医疗、金融、教育等类目请确认资质和平台报备要求。
- 数据区间是经验参考，不是平台承诺；判断看趋势和同赛道对比。

## 目录

```text
skills/douyin/
  SKILL.md                 主流程
  references/
    script-templates.md    四类完整脚本模板
    metrics.md             数据诊断手册
```
