# 小红书运营

小红书内容运营，装进 Pi。一个技能带三份参考：标题句式库、合规清单、数据复盘手册。

> **独立包**：一个文件夹、一份 `pi` manifest 和它自己的技能；安装与登录都不依赖插件市场。

## 状态

| 项目 | 说明 |
|---|---|
| 连接器 | CLI：`xhs`（npm 包 `xhs-cli`） |
| 检查 | `xhs account current` |
| 就绪 | 当前账号已登录，且 `xhs recent --limit 5` 能返回笔记 |
| MCP | 不注册；登录态和平台调用都由 `xhs` 负责 |

## 能做什么

- **选题**：按人群、痛点、内容形态给出可执行的选题表。
- **标题**：一次给 5 个 20 字以内的候选，标出推荐项和理由。
- **正文**：钩子、铺垫、主体、结论、互动，直接可粘贴的成稿。
- **封面**：3:4 大字文案、画面描述和配色建议。
- **标签**：1 个大词 + 2 个精准词 + 2 个长尾词。
- **内容日历**：一周/一个月的栏目与节奏。
- **数据复盘**：曝光、点击、完读、互动、收藏、涨粉的诊断顺序和动作。

## 安装与连接

```bash
pi install npm:@facron2004/pi-xiaohongshu
```

这个包用小红书创作者 CLI `xhs`（npm 包 `xhs-cli`），不注册 MCP。需要 Node.js 20+ 和本机 Chrome：

```bash
npm install -g xhs-cli
xhs account add <name>
xhs account use <name>
xhs login
```

`xhs login` 会打开创作中心，扫码后登录态会保存。常用命令：`xhs recent --limit 20`、`xhs detail <noteId>`、`xhs metrics`、`xhs posted`，以及填发布表单的 `xhs post --title ... --content ... --image ...`。`xhs post` 默认只填表单，由你在浏览器里核对并点发布；只有明确要求时才加 `--publish`。

新对话里说「帮我写一篇油皮防晒的小红书笔记」「给我 5 个装修避坑标题」「这周的笔记数据怎么复盘」，模型会加载这个技能。

## 边界

- 不自动发布、不批量养号、不刷量、不伪造体验。
- 合规清单是写作检查，不构成法律意见；医疗、金融、教育等类目请确认资质和平台报备要求。
- 数据区间是经验参考，不是平台承诺；判断看趋势，不看单篇。

## 目录

```text
skills/xiaohongshu/
  SKILL.md                 主流程
  references/
    title-patterns.md      标题句式库
    compliance.md          合规检查清单
    review-metrics.md      数据复盘手册
```
