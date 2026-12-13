---
name: office-sheets
description: '处理 Excel .xlsx/.xlsm/.csv：读取、生成、公式、格式、冻结窗格、筛选、图表、数据透视前的数据整理与大文件读写。当用户提到 Excel、xlsx、csv、表格、报表、对账、数据清洗、公式或图表时使用。'
---

# office-sheets

用 `openpyxl` 和 `pandas` 处理表格。核心原则：**先看清工作簿结构，再决定读值还是读公式；写入后重新打开校验**。

## 1. 环境自检

```bash
python -c "import openpyxl, pandas; print(openpyxl.__version__, pandas.__version__)"
```

缺失时安装：

```bash
python -m pip install openpyxl pandas
```

## 2. 先读：工作表、尺寸、公式还是值

```python
from openpyxl import load_workbook

path = "input.xlsx"
wb = load_workbook(path, data_only=False)  # False：读公式原文
for ws in wb.worksheets:
    print(ws.title, ws.max_row, "x", ws.max_column, "state:", ws.sheet_state)
    for row in ws.iter_rows(min_row=1, max_row=min(ws.max_row, 5), values_only=True):
        print("  ", row)

wb_values = load_workbook(path, data_only=True)  # True：读 Excel 缓存的计算结果
print(wb_values[wb.sheetnames[0]]["C2"].value)
```

- `data_only=True` 只有在文件被 Excel 计算并保存过之后才有值；新生成、从未打开过的文件读到的是 `None`。
- `.xlsm` 用 `keep_vba=True` 打开并另存，否则宏会丢失。
- `.xls` 旧格式 `openpyxl` 不支持，先用 Excel 或 LibreOffice 转成 `.xlsx`。

## 3. 用 pandas 快速读表

```python
import pandas as pd

df = pd.read_excel("input.xlsx", sheet_name="明细", header=0)
print(df.shape, df.dtypes)
print(df.head())
df.to_csv("明细.csv", index=False, encoding="utf-8-sig")  # Excel 打开中文 CSV 用带 BOM 的 UTF-8
```

多表、跳行、指定列：

```python
sheets = pd.read_excel("input.xlsx", sheet_name=None)  # 读全部工作表
df = pd.read_excel("input.xlsx", sheet_name="明细", skiprows=2, usecols="A:F")
```

## 4. 新建工作簿：格式、公式、冻结、筛选、图表

```python
from openpyxl import Workbook
from openpyxl.chart import BarChart, Reference
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter

wb = Workbook()
ws = wb.active
ws.title = "月度汇总"

headers = ["月份", "收入", "成本", "毛利", "毛利率"]
ws.append(headers)
rows = [("1月", 120, 70), ("2月", 135, 78), ("3月", 158, 88)]
for index, (month, revenue, cost) in enumerate(rows, start=2):
    ws.cell(row=index, column=1, value=month)
    ws.cell(row=index, column=2, value=revenue)
    ws.cell(row=index, column=3, value=cost)
    ws.cell(row=index, column=4, value=f"=B{index}-C{index}")
    ws.cell(row=index, column=5, value=f"=IF(B{index}=0,0,D{index}/B{index})")
    ws.cell(row=index, column=5).number_format = "0.0%"

head_fill = PatternFill("solid", fgColor="1E3A8A")
thin = Side(style="thin", color="D1D5DB")
for cell in ws[1]:
    cell.font = Font(bold=True, color="FFFFFF")
    cell.fill = head_fill
    cell.alignment = Alignment(horizontal="center")
for row in ws.iter_rows(min_row=1, max_row=ws.max_row, min_col=1, max_col=5):
    for cell in row:
        cell.border = Border(bottom=thin)

for column, width in {"A": 10, "B": 14, "C": 14, "D": 14, "E": 12}.items():
    ws.column_dimensions[column].width = width
ws.freeze_panes = "A2"
ws.auto_filter.ref = f"A1:E{ws.max_row}"

chart = BarChart()
chart.title = "收入与成本"
chart.y_axis.title = "万元"
chart.add_data(Reference(ws, min_col=2, max_col=3, min_row=1, max_row=ws.max_row), titles_from_data=True)
chart.set_categories(Reference(ws, min_col=1, min_row=2, max_row=ws.max_row))
ws.add_chart(chart, "G2")

wb.save("monthly.xlsx")
```

## 5. 常用操作

- **插入/删除行列**：`ws.insert_rows(3)`、`ws.delete_cols(2)`。样式不会自动跟随，插行后重新套用格式。
- **合并单元格**：先写左上角的值，再 `ws.merge_cells("A1:D1")`。
- **条件格式**：

  ```python
  from openpyxl.formatting.rule import CellIsRule
  ws.conditional_formatting.add("E2:E100", CellIsRule(operator="lessThan", formula=["0.3"], fill=PatternFill("solid", fgColor="FEE2E2")))
  ```

- **数据验证下拉**：

  ```python
  from openpyxl.worksheet.datavalidation import DataValidation
  dv = DataValidation(type="list", formula1='"草稿,审核中,已完成"', allow_blank=True)
  ws.add_data_validation(dv)
  dv.add("F2:F200")
  ```

- **隐藏工作表**：`ws.sheet_state = "hidden"`；不要用 `del wb[ws.title]` 删除用户可能还需要的数据。

## 6. 大文件与内存

```python
from openpyxl import load_workbook

wb = load_workbook("big.xlsx", read_only=True, data_only=True)  # 只读流式
for ws in wb.worksheets:
    for row in ws.iter_rows(values_only=True):
        ...
wb.close()
```

写入十万行以上用 `write_only=True`，只追加、不读回；需要在图表或格式里引用时，先落盘再用普通模式补。

## 7. 写后校验

```python
check = load_workbook("monthly.xlsx", data_only=False)
assert check.sheetnames == ["月度汇总"]
ws = check["月度汇总"]
print(ws.max_row, ws.max_column, ws["E2"].value)
print("charts:", len(ws._charts))
```

交付前核对：工作表名、行列数、公式是否仍在（`data_only=False`）、百分比/日期格式、图表数量、冻结窗格和筛选范围。

## 8. 交付约定

- 默认输出 `<原名>-edited.xlsx` 或一个新文件名，不覆盖源文件。
- CSV 默认 `utf-8-sig`，方便 Excel 直接打开。
- 公式写成 Excel 公式而不是 Python 算完的固定值，除非用户明确要静态结果。
- 对账、清洗类任务先给出行数/金额的核对摘要，再交付文件。
