# 同花顺 iFinD

同花顺 iFinD 金融数据，装进 Pi。一个包装了 10 个技能，覆盖 A 股行情、财务、估值、指数、基金、特色数据和研究取数。

> **独立包**：一个文件夹、一份 `pi` manifest 和它自己的技能；安装与认证都不依赖插件市场。

## 状态

| 项目 | 说明 |
|---|---|
| 连接器 | CLI + API Key：`hithink-finance` |
| 检查 | `hithink-finance auth status` |
| 就绪 | 认证通过，且一次 `hithink-finance ... --format json` 查询能返回数据 |
| MCP | 不注册；数据服务由 `hithink-finance` 直接调用 |

| 技能 | 能做什么 |
|---|---|
| `hithink-finance-shared` | 安装自检、API Key 认证、配置、诊断、JSON 输出与安全规则 |
| `hithink-finance-symbol` | 股票/指数代码搜索与名称消歧 |
| `hithink-finance-market` | 行情快照、集合竞价、历史 K 线、交易日历、复权因子、公司行动、全市场面板 |
| `hithink-finance-financials` | 利润表、资产负债表、现金流量表、财务指标 |
| `hithink-finance-valuation` | 市盈率、市净率、市销率、市现率快照 |
| `hithink-finance-index` | 指数、概念、行业、地域目录与成分股 |
| `hithink-finance-fund` | 基金档案、经理、持仓、净值、收益、ETF/LOF |
| `hithink-finance-special-data` | 涨停池、跌停池、炸板池、连板天梯、热股榜、龙虎榜、游资机构榜 |
| `hithink-finance-research` | 本地 DuckDB 面板导出、只读 SQL、描述性统计与可复现数据集 |
| `hithink-finance-data` | 本地 DuckDB 初始化、同步、校验、迁移、修复与导出 |

## 前置条件

1. 安装同花顺金融数据 CLI，并确认它在 PATH 上：

   ```bash
   hithink-finance --version
   ```

2. 配置 API Key（三选一）：

   ```bash
   hithink-finance auth login
   ```

   或设置 `HITHINK_FINANCE_API_KEY`，或在命令里使用 `--api-key-stdin`。

3. 本地行情/研究能力需要本地 DuckDB 库；第一次使用按 `hithink-finance-data` 技能初始化并同步。

## 安装

从 npm 安装：

```bash
pi install npm:@facron2004/pi-hithink-ifind
```

安装后会直接弹出 API Key 配置框：粘贴密钥、保存即可（密钥写入 `hithink-finance` 自己的系统凭据库，不经过 Pi Desktop 的设置文件）。配置完成后重启 Pi Desktop，新对话里直接说「查一下贵州茅台近一年的日线」「今天涨停板有哪些」「宁德时代最新估值」，模型会调用对应技能和 CLI。

也可以在终端手动配置：

```bash
hithink-finance auth login --api-key-stdin --replace
```

## 边界

- 只返回数据和中立统计，不提供投资建议、买卖判断或收益承诺。
- 全市场、长区间、多标的查询默认落盘（`--output <path>`），只汇报路径、行数和元信息，避免把巨量 JSON 塞进上下文。
- 删除、迁移、修复等有副作用的命令需要明确确认。

## 来源

技能文件来自本机安装的同花顺官方 `hithink-finance` 技能集，打包在此以便一次安装。使用受同花顺 iFinD 服务条款与你的账号权限约束。
