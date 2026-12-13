---
name: office-slides
description: '处理 PowerPoint .pptx：读取、生成、修改、版式、标题与要点、表格、图表、图片、演讲者备注与 16:9 排版。当用户提到 PPT、pptx、演示文稿、幻灯片、路演、汇报材料或提案时使用。'
---

# office-slides

用 `python-pptx` 生成和修改演示文稿。核心原则：**先定叙事结构，再写页面；一页一个观点；生成后重新打开核对页数和文字**。

## 1. 环境自检

```bash
python -c "import pptx; print(pptx.__version__)"
```

缺失时安装：

```bash
python -m pip install python-pptx
```

需要 PDF 时用本机 PowerPoint 或 LibreOffice 转换；`python-pptx` 不负责渲染。

## 2. 先读：版式、文字、备注

```python
from pptx import Presentation

prs = Presentation("input.pptx")
print("size:", prs.slide_width, prs.slide_height, "slides:", len(prs.slides))
for index, slide in enumerate(prs.slides, start=1):
    print(f"--- slide {index} layout={slide.slide_layout.name}")
    for shape in slide.shapes:
        if shape.has_text_frame and shape.text_frame.text.strip():
            print("  text:", shape.text_frame.text.strip().replace("\n", " | ")[:120])
        if shape.has_table:
            print("  table:", len(shape.table.rows), "x", len(shape.table.columns))
    if slide.has_notes_slide and slide.notes_slide.notes_text_frame.text.strip():
        print("  notes:", slide.notes_slide.notes_text_frame.text.strip()[:120])
```

## 3. 叙事结构

生成之前先把大纲写成列表，再逐页展开：

```text
1. 封面：一句话主张
2. 问题：谁的什么问题，有多大
3. 方案：我们怎么做（一页一个机制）
4. 证据：数据、案例、对比
5. 计划：里程碑与资源
6. 结尾：明确的请求或下一步
```

一页一个观点；标题写结论，不写“背景介绍”。正文每页不超过 5 条要点，每条不超过两行。

## 4. 新建 16:9 演示文稿

```python
from pptx import Presentation
from pptx.dml.color import RGBColor
from pptx.enum.text import PP_ALIGN
from pptx.util import Inches, Pt

prs = Presentation()
prs.slide_width = Inches(13.333)
prs.slide_height = Inches(7.5)
blank = prs.slide_layouts[6]

INK = RGBColor(0x1F, 0x29, 0x37)
MUTED = RGBColor(0x6B, 0x72, 0x80)
ACCENT = RGBColor(0x25, 0x63, 0xEB)

def add_text(slide, left, top, width, height, text, size, bold=False, color=INK, align=PP_ALIGN.LEFT):
    box = slide.shapes.add_textbox(Inches(left), Inches(top), Inches(width), Inches(height))
    frame = box.text_frame
    frame.word_wrap = True
    paragraph = frame.paragraphs[0]
    paragraph.alignment = align
    run = paragraph.add_run()
    run.text = text
    run.font.size = Pt(size)
    run.font.bold = bold
    run.font.color.rgb = color
    return box

def new_slide(title, kicker=None):
    slide = prs.slides.add_slide(blank)
    if kicker:
        add_text(slide, 0.9, 0.55, 11.5, 0.4, kicker, 13, color=ACCENT)
    add_text(slide, 0.9, kicker and 0.95 or 0.7, 11.5, 1.0, title, 30, bold=True)
    return slide

cover = prs.slides.add_slide(blank)
add_text(cover, 0.9, 2.3, 11.5, 0.5, "2026 年度计划", 16, color=ACCENT)
add_text(cover, 0.9, 2.9, 11.5, 1.4, "把续费率拉回 93%", 44, bold=True)
add_text(cover, 0.9, 4.6, 11.5, 0.5, "增长团队 · 2026-03-31", 14, color=MUTED)

problem = new_slide("企业版续费率连续两个季度下滑", "01 · 问题")
for index, line in enumerate(["Q4 续费率 92.0%，环比 -0.5pp", "流失集中在 50 人以下团队", "首年客户缺少第二次价值确认"]):
    add_text(problem, 1.0, 2.1 + index * 0.7, 11.0, 0.5, f"·  {line}", 18)

plan = new_slide("三步把续费率拉回 93%", "02 · 方案")
table_shape = plan.shapes.add_table(4, 3, Inches(0.9), Inches(2.0), Inches(11.5), Inches(2.6))
table = table_shape.table
for column, text in enumerate(["动作", "负责人", "完成时间"]):
    table.cell(0, column).text = text
for row, values in enumerate(
    [("上线 30 天价值回顾", "客户成功", "4 月"), ("企业版定价改版", "产品", "5 月"), ("渠道伙伴培训", "销售", "6 月")],
    start=1,
):
    for column, text in enumerate(values):
        table.cell(row, column).text = text

prs.save("plan.pptx")
```

## 5. 中文（CJK）字体

`run.font.name` 只设置拉丁字体；中文要同时写 east-asian 字体，否则 PowerPoint 会回退：

```python
from pptx.oxml.ns import qn

def set_font(run, latin="Arial", east_asian="微软雅黑", size=None, bold=None):
    run.font.name = latin
    if size is not None:
        run.font.size = size
    if bold is not None:
        run.font.bold = bold
    rpr = run._r.get_or_add_rPr()
    ea = rpr.find(qn("a:ea"))
    if ea is None:
        ea = rpr.makeelement(qn("a:ea"), {})
        rpr.append(ea)
    ea.set("typeface", east_asian)
```

## 6. 表格、图表、图片、备注

```python
# 表格：先定行列，再填内容；表头加粗。
shape = slide.shapes.add_table(rows=3, cols=2, left=Inches(1), top=Inches(2), width=Inches(11), height=Inches(2))
table = shape.table
table.cell(0, 0).text = "指标"

# 原生图表：PowerPoint 里可继续编辑。
from pptx.chart.data import CategoryChartData
from pptx.enum.chart import XL_CHART_TYPE

chart_data = CategoryChartData()
chart_data.categories = ["Q1", "Q2", "Q3"]
chart_data.add_series("收入", (120, 135, 158))
slide.shapes.add_chart(XL_CHART_TYPE.COLUMN_CLUSTERED, Inches(1), Inches(2), Inches(8), Inches(4), chart_data)

# 图片：只给一个维度，保持比例。
slide.shapes.add_picture("chart.png", Inches(1), Inches(2), width=Inches(6))

# 演讲者备注。
slide.notes_slide.notes_text_frame.text = "这里补充口径：收入含税，续费率按客户数计算。"
```

## 7. 修改已有演示文稿

- 追页用 `prs.slides.add_slide(layout)`；删页没有公开 API，需要操作 `prs.slides._sldIdLst` 并丢弃关系，风险较高，优先新建一份并保留原文件。
- 替换文字时按 `shape.has_text_frame` 逐段处理；表格按 `shape.has_table` 逐格处理。
- 保留母版和主题：用 `Presentation("input.pptx")` 打开后加页，新页沿用同一主题。
- 不要复制粘贴整个版式来“仿制”设计；用母版里的 layout 占位符。

## 8. 写后校验

```python
check = Presentation("plan.pptx")
print("slides:", len(check.slides), "size:", check.slide_width, check.slide_height)
for index, slide in enumerate(check.slides, start=1):
    texts = [s.text_frame.text for s in slide.shapes if s.has_text_frame and s.text_frame.text.strip()]
    print(index, texts[:2])
```

交付前核对：页数、每页标题、表格行列、图表数量、备注、有没有文字溢出（长标题在 16:9 下是否超过两行）、中文字体是否设置。

## 9. 交付约定

- 默认输出 `<原名>-edited.pptx` 或按用户指定命名，不覆盖源文件。
- 在大纲阶段先让用户确认结构，再批量生成页面。
- 说明哪些效果需要在 PowerPoint 里手动调整（动画、切换、复杂 SmartArt、精确分页）。
