---
name: office-pdf
description: '处理 PDF：读取页数和文字、拆分、合并、旋转、抽取页面，以及生成简单文字型 PDF。当用户提到 PDF、扫描件、合并拆分、抽取页面或把文档导出成 PDF 时使用。'
---

# office-pdf

用 `pypdf` 处理 PDF。核心原则：**先读页数和文字，再决定改哪些页；输出到新文件，写完重新打开校验**。

## 1. 环境自检

```bash
python -c "import pypdf; print(pypdf.__version__)"
```

缺失时安装：

```bash
python -m pip install pypdf
```

新建文字型 PDF 时再装 `reportlab`：

```bash
python -m pip install reportlab
```

## 2. 先读：页数、元数据、文字层

```python
from pypdf import PdfReader

reader = PdfReader("input.pdf")
print("pages:", len(reader.pages))
print("encrypted:", reader.is_encrypted)
if reader.metadata:
    print("title:", reader.metadata.title)
for index, page in enumerate(reader.pages[:5]):
    text = page.extract_text() or ""
    print(f"P{index:03d} chars={len(text)} {text[:80]!r}")
```

- `extract_text()` 为空通常是扫描件，没有文字层。说明这一点，不要假装已经读到正文。
- 文件加密且没有用户提供的密码时停下来问，不要尝试破解。
- 不去除水印、版权标记或所有权标记。

## 3. 拆分、合并、抽取、旋转

一律另存，不覆盖源文件。

```python
from pypdf import PdfReader, PdfWriter

reader = PdfReader("input.pdf")
writer = PdfWriter()
for number in (0, 2, 4):  # 0-based
    writer.add_page(reader.pages[number])
writer.write("input-excerpt.pdf")
```

合并：

```python
writer = PdfWriter()
for path in ("a.pdf", "b.pdf"):
    for page in PdfReader(path).pages:
        writer.add_page(page)
writer.write("merged.pdf")
```

旋转某一页（顺时针角度，90 的倍数）：

```python
page = reader.pages[0]
page.rotate(90)
```

## 4. 新建简单 PDF

只用于文字、标题和简单表格说明。需要精确分页、页眉或中文公文版式时，用 Word 技能写 `.docx`，再交给本机 Word 或 LibreOffice 导出，并在结果里写明转换方式。

```python
from reportlab.lib.pagesizes import A4
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas

pdfmetrics.registerFont(TTFont("YaHei", r"C:\Windows\Fonts\msyh.ttc"))
c = canvas.Canvas("note.pdf", pagesize=A4)
c.setFont("YaHei", 12)
width, height = A4
c.drawString(72, height - 72, "会议纪要")
c.save()
```

找不到中文字体时不要用默认英文字体硬写中文；说明缺字体，或改用 Word 技能。

## 5. 写后校验

```python
check = PdfReader("merged.pdf")
print("pages:", len(check.pages))
print("first:", (check.pages[0].extract_text() or "")[:120])
```

交付前至少核对：页数、抽取范围、关键文字是否还在、文件能否再次打开。扫描件校验页数即可，不要声称文字已核对。

## 6. 交付约定

- 默认输出 `<原名>-edited.pdf` 或按操作命名（`-excerpt`、`-merged`），不覆盖源文件。
- 报告里写清楚动了哪些页，以及哪些页没有文字层。
- 没有渲染器时不要声称「版式已对齐」或「共两页排版完成」。
