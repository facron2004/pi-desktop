# PowerPoint 演示

PowerPoint `.pptx` 的读取、生成、修改与 16:9 排版。基于 `python-pptx`，先定叙事结构，再一页一个观点地生成。

> **独立包**：一个文件夹、一份 `pi` manifest 和它自己的技能；安装与运行都不依赖插件市场。

## 状态

| 项目 | 说明 |
|---|---|
| 连接器 | Python 库：`python-pptx` |
| 检查 | `python -c "import pptx; print(pptx.__version__)"` |
| 就绪 | 上面的自检能输出版本号 |
| MCP | 不注册；演示文稿读写全部在本机 Python 进程中完成 |

## 能做什么

- 读取幻灯片版式、文字、表格和演讲者备注。
- 生成 16:9 演示文稿：封面、问题、方案、证据、计划、结尾。
- 表格、原生图表、图片、演讲者备注和中文字体（`a:ea`）设置。
- 修改已有演示文稿时保留母版和主题。
- 交付前核对页数、标题、表格行列、图表数量和文字溢出。

## 前置条件

第一次使用前安装：

```bash
python -m pip install python-pptx
```

`python-pptx` 不负责渲染和动画；需要 PDF 时用本机 PowerPoint 或 LibreOffice 转换，并在结果里说明哪些效果需要手动调整。

## 安装

```bash
pi install npm:@facron2004/pi-office-powerpoint
```

安装后重启 Pi（或 Pi Desktop）。新对话里说「按这份大纲生成一份 10 页的路演 PPT」「把这份材料压缩成 5 页」，模型会加载 `office-slides` 技能。
