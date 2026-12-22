# Product Manager Suite

Everything a product manager needs in Pi, in one package.

> **Standalone package.** One folder, one `pi` manifest, five extensions and eight
> skills. It installs with `pi install` and does not require the plugin marketplace.

## Status

| Item | Value |
|---|---|
| Connector | None; the `pm-connectors` skill documents optional MCP recipes for third-party tools |
| Check | After install, Pi lists the `pm_*` tools and the eight skills |
| MCP | No server is registered by this package |

## What's inside

| Toolkit | What it adds |
|---|---|
| `pm-toolkit` | PRD and document skeletons, user stories, RICE/ICE prioritisation, roadmaps and launch checklists, research guides, product metrics and A/B experiment maths |
| `pm-competitor` | Weighted feature matrices, battlecards, pricing comparison and an evidence source log |
| `pm-pricing` | Van Westendorp price sensitivity, tier and feature matrices, value-metric scoring and a migration-aware pricing report |
| `pm-feedback` | CSV/JSON/lines feedback parsing, deterministic keyword pre-clustering and bilingual theme reports |
| `pm-connectors` | Connector recipes and least-privilege guardrails for Jira, Linear, Notion, Slack, Feishu, DingTalk, analytics, support and CRM MCP servers |

The skills (`pm-product`, `pm-research`, `pm-metrics`, `pm-comms`,
`pm-competitor`, `pm-pricing`, `pm-feedback`, `pm-connectors`) are loaded beside
them, so the model has both the tools and the way to use them.

## Install

```bash
pi install npm:@facron2004/pi-pm-suite
```

## Layout

```
extensions/   one extension per toolkit (registered tools and commands)
src/          each toolkit's own source, namespaced by toolkit
skills/       the eight skills the package declares
```

The extensions deliberately stay separate files: each registers its own tools
and commands, and Pi attributes a tool to the file that registered it. One
`package.json` installs all of them.
