---
name: office-docs
description: '处理 Word .docx 文档：读取、创建、修改、排版、表格、图片、页眉页脚与交付校验。当用户提到 Word、docx、合同、报告、公文、简历、标书、说明书、文档排版或批量替换时使用。'
---

# office-docs

用 `python-docx` 读写 Word 文档。核心原则：**先读后写，保留原样式，输出到新文件，写完重新打开校验**。

## 1. 环境自检

```bash
python -c "import docx; print(docx.__version__)"
```

缺失时安装：

```bash
python -m pip install python-docx
```

需要把结果转成 PDF 时，优先用本机 Word 或 LibreOffice；`python-docx` 本身不做渲染和分页。

## 2. 先读：摸清结构再动手

修改任何已有文档前，先列出段落、样式、表格和节。

```python
from docx import Document

doc = Document("input.docx")
print("sections:", len(doc.sections))
for index, paragraph in enumerate(doc.paragraphs):
    text = paragraph.text.strip()
    if text:
        print(f"P{index:03d} [{paragraph.style.name}] {text[:100]}")
for t_index, table in enumerate(doc.tables):
    print(f"TABLE {t_index}: {len(table.rows)} rows x {len(table.columns)} cols")
    for row in table.rows[:3]:
        print("  |", " | ".join(cell.text.strip().replace("\n", " ")[:40] for cell in row.cells))
```

还要看页眉页脚、图片和分节：

```python
for section in doc.sections:
    print("header:", [p.text for p in section.header.paragraphs if p.text.strip()])
    print("footer:", [p.text for p in section.footer.paragraphs if p.text.strip()])
for shape in doc.inline_shapes:
    print("image:", shape.width, shape.height)
```

## 3. 新建文档：标题、正文、列表、表格、图片

```python
from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml.ns import qn
from docx.shared import Cm, Pt

doc = Document()
section = doc.sections[0]
section.top_margin = Cm(2.54)
section.bottom_margin = Cm(2.54)
section.left_margin = Cm(3.0)
section.right_margin = Cm(3.0)

normal = doc.styles["Normal"]
normal.font.name = "Calibri"
normal.font.size = Pt(11)
# 中文必须单独指定 eastAsia 字体，否则会回退到默认宋体/等线。
normal.element.rPr.rFonts.set(qn("w:eastAsia"), "微软雅黑")

title = doc.add_heading("季度经营报告", level=0)
title.alignment = WD_ALIGN_PARAGRAPH.CENTER
doc.add_paragraph("汇报人：张三    日期：2026-03-31")
doc.add_heading("一、核心结论", level=1)
doc.add_paragraph("本季度收入同比增长 18%，主要由企业版续费驱动。")

doc.add_heading("二、重点数据", level=1)
table = doc.add_table(rows=1, cols=3)
table.style = "Table Grid"
for cell, text in zip(table.rows[0].cells, ["指标", "本季度", "环比"]):
    cell.text = text
for metric, value, delta in [("收入", "1,240 万", "+18%"), ("毛利", "68%", "+2.1pp"), ("续费率", "92%", "-0.5pp")]:
    cells = table.add_row().cells
    for cell, text in zip(cells, [metric, value, delta]):
        cell.text = text

doc.add_heading("三、下一步", level=1)
for item in ["完成企业版定价改版", "补齐华东区渠道", "把续费率拉回 93%"]:
    doc.add_paragraph(item, style="List Bullet")

doc.add_picture("chart.png", width=Cm(14))
doc.save("report.docx")
```

## 4. 修改现有文档

### 4.1 替换一段文字，不破坏样式

直接给 `paragraph.text` 赋值会丢掉所有 run 级格式。短段落可以整体替换后复制第一个 run 的格式：

```python
import copy

def replace_paragraph_text(paragraph, new_text: str) -> None:
    if not paragraph.runs:
        paragraph.add_run(new_text)
        return
    first = paragraph.runs[0]
    template = copy.deepcopy(first._element)
    for run in paragraph.runs:
        run._element.getparent().remove(run._element)
    paragraph._p.append(template)
    paragraph.runs[0].text = new_text
```

### 4.2 替换页眉、页脚和表格单元格

```python
for section in doc.sections:
    for paragraph in section.header.paragraphs:
        for run in paragraph.runs:
            run.text = run.text.replace("旧公司名", "新公司名")
    for paragraph in section.footer.paragraphs:
        for run in paragraph.runs:
            run.text = run.text.replace("旧公司名", "新公司名")

for table in doc.tables:
    for row in table.rows:
        for cell in row.cells:
            for paragraph in cell.paragraphs:
                for run in paragraph.runs:
                    run.text = run.text.replace("{{甲方}}", "某某科技有限公司")
```

### 4.3 删除段落

```python
def delete_paragraph(paragraph) -> None:
    element = paragraph._element
    element.getparent().remove(element)
    paragraph._p = paragraph._element = None
```

## 5. 排版要点

- 标题用 `add_heading` / `Heading 1..9`，不要用手动加粗的大字号冒充标题；目录和导航依赖标题样式。
- 字号、行距、段前段后统一改 `style`，不要逐段设置。
- 表格先设 `Table Grid` 再改列宽；`table.autofit = False` 时逐格设置 `cell.width`。
- 图片用 `add_picture(path, width=Cm(...))`，只给一个维度，另一边等比缩放。
- 页码、目录、交叉引用是 Word 域，`python-docx` 只能写域代码，不能计算页码；需要精确目录时用 Word 打开后更新域，并在交付说明里写清楚。
- 中文文档同时设置 `font.name` 和 `w:eastAsia`；只设前者时中文仍是默认字体。

## 6. 写后校验

```python
check = Document("report.docx")
assert len(check.paragraphs) > 0
print("paragraphs:", len(check.paragraphs), "tables:", len(check.tables))
print("first:", check.paragraphs[0].text)
```

交付前至少核对：标题文字、关键数字、表格行列数、图片数量、页眉页脚是否替换干净、文件能否再次打开。

## 7. 交付约定

- 默认输出 `<原名>-edited.docx`，不覆盖源文件；用户明确要求覆盖时再覆盖。
- 报告里写清楚改了哪些段落/表格、哪些地方需要 Word 打开后手动更新（目录、页码、域）。
- 不伪造版式效果；没有渲染器时不要声称“已排版成两页”。
