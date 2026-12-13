# pi-office-word

Word `.docx` 的读取、生成、修改与排版。基于 `python-docx`，先读后写，输出新文件，写完重新打开校验。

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
pi install ./plugins/office-word
```

安装后重启 Pi Desktop。新对话里说「把这份合同里的甲方改成某某公司」「按这个大纲写一份周报」，模型会加载 `office-docs` 技能。

## GitHub Packages

这个包已带 scoped 名称、`publishConfig`（`npm.pkg.github.com`）和 `repository.directory`。配置有 `write:packages` 权限的 token 后可以发布：

```bash
NPM_TOKEN=... npm publish
```

发布后可以用 `pi install npm:@facron2004/pi-office-word` 安装。
