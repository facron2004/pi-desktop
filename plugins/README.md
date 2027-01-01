# Pi plugins & skills

Every package in this folder is a self-contained Pi package with its own
`package.json`, icon, README and skills. All of them are published to GitHub Packages
(`npm.pkg.github.com`) under the `@facron2004` scope, so the install command
is the package name — never a local path.

| Package | npm | Connector / status check |
|---|---|---|
| 抖音短视频 | `@facron2004/pi-douyin` | CLI `douyin-open-cli` — `douyin-open-cli auth status` |
| Gmail | `@facron2004/pi-gmail-plugin` | CLI `gmcli` + Google OAuth — `gmcli accounts list --json` |
| 同花顺 iFinD | `@facron2004/pi-hithink-ifind` | CLI + API Key — `hithink-finance auth status` |
| Mermaid Diagrams | `@facron2004/pi-mermaid-plugin` | No external connector |
| Excel 表格 | `@facron2004/pi-office-excel` | Python `openpyxl` + `pandas` |
| Word 文档 | `@facron2004/pi-office-word` | Python `python-docx` |
| PowerPoint 演示 | `@facron2004/pi-office-powerpoint` | Python `python-pptx` |
| PDF 文档 | `@facron2004/pi-office-pdf` | Python `pypdf` |
| Product Manager Suite | `@facron2004/pi-pm-suite` | No connector; `pm-connectors` documents optional MCP recipes |
| 小红书运营 | `@facron2004/pi-xiaohongshu` | CLI `xhs` — `xhs account current` |

## Install

```bash
pi install npm:@facron2004/pi-douyin
```

Replace the last segment with the package you want. The app's own shelf installs
the npm package first and falls back to the copy shipped in this folder when the
registry is unavailable. From the CLI, npm must be signed in to GitHub Packages
for the `@facron2004` scope (`@facron2004:registry=https://npm.pkg.github.com`).

## Publish

Each package publishes to the registry its `publishConfig` names
(`npm.pkg.github.com`); a version already on that registry is skipped, so a
partial release can be re-run.

```bash
npm login
node scripts/publish-plugins.mjs --dry-run
node scripts/publish-plugins.mjs
```

Publishing also requires the npm account to own the `@facron2004` scope.
