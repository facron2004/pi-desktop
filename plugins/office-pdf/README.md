# PDF 文档

PDF 的读取、拆分、合并与简单生成。基于 `pypdf`，先读页数和文字，输出新文件，写完重新打开校验。

> **独立包**：一个文件夹、一份 `pi` manifest 和它自己的技能；安装与运行都不依赖插件市场。

## 状态

| 项目 | 说明 |
|---|---|
| 连接器 | Python 库：`pypdf` |
| 检查 | `python -c "import pypdf; print(pypdf.__version__)"` |
| 就绪 | 上面的自检能输出版本号 |
| MCP | 不注册；读写全部在本机 Python 进程中完成 |

## 能做什么

- 读页数、元数据和可提取的文字，先摸清文件再改。
- 拆分、合并、旋转、抽取页面，输出到新文件。
- 用 `reportlab` 生成简单的文字型 PDF。
- 交付前重新打开，核对页数和关键文字。

扫描件没有文字层时要说明，不要把空白提取说成「已读完」。不处理加密破解，也不去除水印或版权标记。

## 前置条件

```bash
python -m pip install pypdf
python -m pip install reportlab
```

`reportlab` 只在需要新建 PDF 时安装。版式精确的合同、公文仍优先用 Word 技能生成 `.docx`，再由本机 Word 或 LibreOffice 导出 PDF。

## 安装

```bash
pi install npm:@facron2004/pi-office-pdf
```

安装后重启 Pi（或 Pi Desktop）。新对话里说「把这份 PDF 拆成单页」「把这三份合成一份」，模型会加载 `office-pdf` 技能。
