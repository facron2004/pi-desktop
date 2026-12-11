# Marketplace: Pi's official package catalog

The desk page behind the sidebar's **插件与技能 / Plugins & skills** entry is a
client for Pi's own package catalog — `https://pi.dev/packages`, the list npm
publishes for Pi. It is laid out as a shop aisle: two kind tabs (插件 / 技能)
with the page's actions on the right, a centred search, the catalog's category
chips, and then two columns of compact card rows — mark, name and description,
one meta line, an **安装 / Install** button — with an infinite **加载更多** list
under them. Every card installs through `pi install npm:<package>`; a card that
is already installed shows **使用 / Use** instead, and that action leaves the
shop for a new conversation whose composer wears the plugin or skill as a chip —
the same capsule a slash command gets, labelled with the entry's own name. A
send turns the chip into the matching `/skill:name` command when Pi publishes
one (with the typed prompt as its argument), otherwise into a sentence naming
the plugin; Backspace twice takes the chip away, and the reader's own draft text
is never replaced. Pressing the card itself opens a details sheet with the full
description, metadata, tags and install source. Keeping the
page to two sections and one search row is deliberate: themes and prompt
templates are files the agent reads, not packages this page installs, and the
old sort control and **我的 / Mine** filter were catalog chrome the reader does
not need to reach a package. Installed resources are managed in two places that
share one implementation: the desk page's **管理** view keeps the full set of
tabs, and Settings → Extensions carries separate **插件 / Plugins**,
**技能 / Skills** and **MCP** pages, each the same manager with one resource
pinned. The project-trust switch lives in General → Project safety.

An installed package still shows **已安装 / Installed** on its card: the page
reads Pi's `packages` settings (agent and project `settings.json`) and checks the
agent skills directory, then matches those sources back to catalog entries. The
match does not depend on the bundled snapshot: a live catalog entry uses its npm
package name as `id`, while the snapshot uses `owner/repo`, so the installed list
carries the canonical source, npm name and repository path and the card accepts
any of them. A package installed from the live catalog therefore shows
**已安装 / Installed** even when it is not in the bundled snapshot.

The top row also carries **创建** and **管理**. 创建 opens a dialog with three
starting points: a GitHub repository, an npm package, or a locally scaffolded
plugin/skill under the Pi agent directory. 管理 swaps the page body for a
resource manager: installed packages can be enabled, disabled, or removed by
rewriting the matching Pi settings entry, and MCP servers can be toggled or
removed in their user/project `mcp.json` files.

## Where the data comes from

`pi.dev/packages` is server-rendered HTML, not a JSON API: each card is an
`<article data-package-card="true">` whose fields live on `data-*` attributes and
in a handful of classes. `src/main/pi-catalog.ts` parses that markup, and it is
deliberately tolerant — attributes first, visible text as a fallback — so a small
markup change loses a field rather than the whole catalog. Search and type
filters are sent to the server (the catalog holds thousands of packages, so a
local filter over page 1 would hide most of them).

A cold page takes seconds on the server, so pages are cached twice: in memory
and in `<userData>/marketplace-catalog.json`. A page younger than five minutes
is returned as is; an older one (up to a day) is still painted immediately while
a fresh copy is fetched in the background for the next open, and a failed
request falls back to the cached page. A manual refresh waits for the network.
The app also prefetches the landing page a few seconds after the window is up
(harness runs excepted), so the first visit in a session is usually already
warm.

The bundled `marketplace-data.ts` snapshot and the GitHub topic search in
`src/main/marketplace.ts` are still there — the install paths, the package
manager and their tests use them — but the page no longer reads them. The card
renders either shape: a catalog entry shows monthly downloads and its author, a
bundled GitHub entry shows stars and forks.

## Files

| Path | Role |
|---|---|
| `src/main/pi-catalog.ts` | Fetches and parses `pi.dev/packages`: search, type, sort, paging, the memory + disk page cache and stale-while-revalidate |
| `src/shared/marketplace.ts` | `MarketplaceEntry` / `MarketplaceSnapshot` / `PiCatalogPage` types plus the pure filter, sort and download-format helpers |
| `src/shared/marketplace-data.ts` | The bundled GitHub snapshot (kept for the install path and its data contract test) |
| `src/main/marketplace.ts` | `listInstalledMarketplaceIds`, `installNpmPackage`, `installGitRepository`, `createResource`, the package manager and MCP helpers |
| `src/main/ipc.ts` | `marketplace:piCatalog` plus the install/manage handlers |
| `src/preload/index.ts` | `window.pi.marketplace` bridge |
| `src/renderer/src/components/Marketplace.tsx` | The page: kind tabs, category chips, 我的 filter, centred search, sort, paging, two-column card rows, install confirm |
| `src/renderer/src/components/ResourceManager.tsx` | Create dialog (GitHub / npm / own) and the management view for packages + MCP servers |
| `src/renderer/src/styles/marketplace.css` | Page and card styles; tokens only |
| `tests/pi-catalog.test.ts` | Catalog card parsing, filtered counts, entity decoding, download labels |
| `tests/marketplace.test.ts` | Filter/merge/install-source unit tests and the bundled snapshot's data contract |

## Install sources

An entry's `install` field is one of three shapes, and the main process is the
only thing that turns it into a command:

- `npm:<package>` — `pi install npm:<package>` (every catalog entry)
- `git:github.com/<owner>/<repo>` — `pi install git:...` for a Pi package repo
  without an npm release
- `skills:github.com/<owner>/<repo>` — a plain skill collection (no
  `package.json` `pi` manifest, e.g. `badlogic/pi-skills`). It is cloned with
  `--depth 1` into `$PI_CODING_AGENT_DIR/skills/<repo>` (default
  `~/.pi/agent/skills/<repo>`), or pulled with `--ff-only` when it is already
  there.

The renderer sends only a package name: `marketplace:installNpm` validates it
against npm's own alphabet (optionally behind one `@scope/`) before spawning
anything, so a catalog page cannot become an arbitrary command.

The git and skills shapes still exist in the main process for the entries of the
bundled snapshot (`marketplace:install` looks an id up in that snapshot rather
than trusting a source string from the renderer) and for the **创建** dialog's
GitHub-repository door (`installGitRepository`). The catalog page itself only
ever produces `npm:` installs, because that is what it lists.
