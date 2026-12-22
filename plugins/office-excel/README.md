# Excel 表格

Excel `.xlsx` / `.csv` 的读取、生成、公式、格式、筛选与图表。基于 `openpyxl` 和 `pandas`，先看清工作簿结构，再决定读值还是读公式。

> **独立包**：一个文件夹、一份 `pi` manifest 和它自己的技能；安装与运行都不依赖插件市场。

## 状态

| 项目 | 说明 |
|---|---|
| 连接器 | Python 库：`openpyxl` + `pandas` |
| 检查 | `python -c "import openpyxl, pandas; print(openpyxl.__version__, pandas.__version__)"` |
| 就绪 | 上面的自检能输出两个版本号 |
| MCP | 不注册；表格读写全部在本机 Python 进程中完成 |

## 能做什么

- 读取工作表、尺寸、公式或缓存值；处理 `.xlsm` 宏和多工作表。
- 新建报表：表头、数字格式、列宽、冻结窗格、自动筛选、条件格式、数据验证和原生图表。
- 用 pandas 做数据清洗、对账和 CSV 转换（`utf-8-sig`，Excel 直接打开）。
- 大文件用 `read_only` / `write_only` 流式处理。
- 交付前核对工作表名、行列数、公式、格式和图表数量。

## 前置条件

```bash
python -m pip install openpyxl pandas
```

## 安装

```bash
pi install npm:@facron2004/pi-office-excel
```

安装后重启 Pi（或 Pi Desktop）。新对话里说「把这份明细做成月度汇总表」「对一下这两张表的差异」，模型会加载 `office-sheets` 技能。
