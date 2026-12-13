# pi-office-powerpoint

PowerPoint `.pptx` 的读取、生成、修改与 16:9 排版。基于 `python-pptx`，先定叙事结构，再一页一个观点地生成。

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
pi install ./plugins/office-powerpoint
```

安装后重启 Pi Desktop。新对话里说「按这份大纲生成一份 10 页的路演 PPT」「把这份材料压缩成 5 页」，模型会加载 `office-slides` 技能。

## GitHub Packages

这个包已带 scoped 名称、`publishConfig`（`npm.pkg.github.com`）和 `repository.directory`。配置有 `write:packages` 权限的 token 后可以发布：

```bash
NPM_TOKEN=... npm publish
```

发布后可以用 `pi install npm:@facron2004/pi-office-powerpoint` 安装。
