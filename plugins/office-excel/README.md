# pi-office-excel

Excel `.xlsx` / `.csv` 的读取、生成、公式、格式、筛选与图表。基于 `openpyxl` 和 `pandas`，先看清工作簿结构，再决定读值还是读公式。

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
pi install ./plugins/office-excel
```

安装后重启 Pi Desktop。新对话里说「把这份明细做成月度汇总表」「对一下这两张表的差异」，模型会加载 `office-sheets` 技能。

## GitHub Packages

这个包已带 scoped 名称、`publishConfig`（`npm.pkg.github.com`）和 `repository.directory`。配置有 `write:packages` 权限的 token 后可以发布：

```bash
NPM_TOKEN=... npm publish
```

发布后可以用 `pi install npm:@facron2004/pi-office-excel` 安装。
