# Word 文档

Word `.docx` 的读取、生成、修改与排版。基于 `python-docx`，先读后写，输出新文件，写完重新打开校验。

> **独立包**：一个文件夹、一份 `pi` manifest 和它自己的技能；安装与运行都不依赖插件市场。

## 状态

| 项目 | 说明 |
|---|---|
| 连接器 | Python 库：`python-docx` |
| 检查 | `python -c "import docx; print(docx.__version__)"` |
| 就绪 | 上面的自检能输出版本号 |
| MCP | 不注册；文档读写全部在本机 Python 进程中完成 |

## 能做什么

- 读取段落、样式、表格、页眉页脚和图片，先摸清结构再改。
- 生成报告、合同、公文、简历、说明书：标题层级、正文、列表、表格、图片。
- 替换文字、页眉页脚和表格单元格，保留原有 run 级格式。
- 中文排版：同时设置拉丁字体和 `w:eastAsia`，避免中文回退到默认字体。
- 交付前核对段落数、表格数、关键文字和图片数量。

## 前置条件

```bash
python -m pip install python-docx
```

`python-docx` 不做渲染和分页；需要 PDF 时用本机 Word 或 LibreOffice 转换，并在结果里说明。

## 安装

```bash
pi install npm:@facron2004/pi-office-word
```

安装后重启 Pi（或 Pi Desktop）。新对话里说「把这份合同里的甲方改成某某公司」「按这个大纲写一份周报」，模型会加载 `office-docs` 技能。
