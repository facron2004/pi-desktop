# 产品经理插件套件

一个包，五套工具。核心原则：**能确定性计算的就用工具，需要判断的交给模型，外部数据交给 MCP。**

## 一个包里的五套工具

| 模块 | 解决的问题 | 核心工具 | 技能 |
| --- | --- | --- | --- |
| [pm-toolkit](pm-toolkit.md) | 日常产品文档、优先级、实验、文档检查 | `pm_doc`、`pm_prioritize`、`pm_experiment`、`pm_check` | `pm-product`、`pm-research`、`pm-metrics`、`pm-comms` |
| pm-competitor | 竞品矩阵、功能差距、battlecard、价格对比 | `pm_competitor` | `pm-competitor` |
| pm-feedback | 用户反馈 / 工单 / 评论的主题聚类和报告 | `pm_feedback` | `pm-feedback` |
| pm-pricing | 定价研究、套餐矩阵、价值指标 | `pm_pricing` | `pm-pricing` |
| pm-connectors | Jira、Linear、Notion、Slack、飞书、分析、客服、CRM 的 MCP 连接配方 | `pm_connector` | `pm-connectors` |

五个模块共用 [plugins/pm-suite](../plugins/pm-suite/README.md) 这一个 Pi 包：
`package.json` 的 `pi.extensions` 列出五个扩展文件，`pi.skills` 指向合并后的
八个技能目录，没有额外 npm 依赖。安装一次，五个工具和八个技能全部就绪。

## 安装

在 Pi Desktop 仓库根目录：

```bash
pi install ./plugins/pm-suite
```

或打开应用里的「插件与技能」页，在插件列表最前的 **Product Manager Suite**
卡片上点「安装」。

## 怎么选

- **写 PRD、拆故事、排优先级、做实验**：从 `pm-toolkit` 模块开始。
- **要回答“竞品在做什么、我们差在哪”**：`pm-competitor`。
- **有一批 app store 评论、客服工单、访谈记录**：`pm-feedback` 做确定性预聚类，模型再做语义归纳。
- **要设计套餐、涨价、做 Van Westendorp**：`pm-pricing`。
- **要把 Jira/Linear/Notion/Slack/飞书/分析/CRM 接进 Pi**：`pm-connectors` 先给只读 recipe 和权限边界，实际连接由 MCP 配置完成。

## 设计边界

1. **不把模型当计算器**：RICE、ICE、样本量、显著性、漏斗、VW 价格曲线都是本地公式，结果可复核。
2. **不伪造数据**：没有连接器就说没有；没有样本就标注样本量；不做“行业平均”的假引用。
3. **默认只读**：任何外部系统的写操作都要有人明确确认。
4. **隐私优先**：密钥只进 MCP 配置；用户反馈、工单、CRM 文本脱敏后再进入提示词。
5. **输出可评审**：Markdown 表格、来源、日期、假设和下一步动作缺一不可。

## 验证

每个包都有独立的 `tests/pm-*.test.ts`，覆盖各自的确定性逻辑和模板。统一运行：

```bash
node tests/run.mjs
```
