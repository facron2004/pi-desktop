# Marketplace: Pi Desktop's official shelf

The desk page behind the sidebar's **插件与技能 / Plugins & skills** entry is
Pi Desktop's own shelf. It does not read Pi's community catalog
(`pi.dev/packages` or the npm `pi-package` index). Two kind tabs (插件 / 技能)
with the page's actions on the right, a centred search, the shelf's category
chips, and then two columns of compact card rows — mark, name and description,
one meta line, an **安装 / Install** button. A shipped card installs from its
npm name, falling back to the folder in this build; a curated card installs
from the upstream source named in `official-catalog.ts`. A card that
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
rewriting the matching Pi settings entry, a locally discovered skill or
extension is switched by Pi's own exact `-path`/`+path` resource filter — the
marker `pi config` writes, so the two cannot disagree — and MCP servers can be
toggled or removed in their user/project `mcp.json` files. A local row has no
declaration to remove, so its second action is the folder it lives in.

## Skills and context

Skills are installed globally, and Pi advertises every installed skill's name,
description and path in the system prompt of every conversation; full
instructions load only when one is used. A shelf of forty skills is still a few
thousand tokens before the reader types anything. Settings → Extensions →
Skills therefore owns one switch, **向模型列出已安装技能 / Advertise installed
skills**. It is off by default: `before_agent_start` in the desktop's task-mode
extension (`src/main/pi/task-modes.ts`) filters the skill section out of each
run's system prompt, and a small `desktop_skill` tool takes its place —
`search` matches names and descriptions, `load` returns a skill's instructions
without its frontmatter. `/skill:name` keeps working either way, because Pi
expands that command before the run starts. Turning the switch on restores Pi's
own behaviour and removes the tool; a live conversation hears the change on its
next turn through `/desktop-skills all|on-demand`.

## Where the data comes from

The page lists two kinds of card, and nothing else:

- **Official** — the packages in [`plugins/`](../plugins). Each one ships its
  own icon, an English description and a Chinese annotation (`pi.annotation`).
- **Curated** — a short list in `src/shared/official-catalog.ts`. These are
  upstream plugins and skills we selected. Every row is an established,
  installable project: its GitHub repository clears the `MIN_CURATED_STARS`
  floor (100 stars), the list is ordered by stars, and the star/fork readings
  are a snapshot from 2027-01-01 rather than a live count. The description,
  Chinese annotation and icon are written here; the install source is still the
  upstream package (`npm:`, `git:github.com/…` or `skills:github.com/…`). The
  renderer sends only the `official:` id, and `installMarketplaceEntry` looks
  that id up.

Search, the type tabs and the category chips run on that list. There is no
network catalog and no **加载更多 / Load more**. Refresh re-reads the shipped
`plugins/` folder. The old npm index reader (`src/main/npm-catalog.ts`) and the
`pi.dev` fallback (`src/main/pi-catalog.ts`) are no longer on this page's path,
and the app does not prefetch them.

The gallery used to follow npm's `pi-package` keyword. `pi.dev/packages`
renders that gallery on the server, and its dynamic routes answer a desktop
`fetch` with a Cloudflare challenge. Those readers are still in the tree for
their tests. The page does not call them, and startup does not prefetch the
index.

The bundled `marketplace-data.ts` snapshot and the GitHub topic search in
`src/main/marketplace.ts` remain for the install paths, the package manager and
their tests. The page does not read them. A curated card shows the note and
icon written here plus the GitHub star snapshot; a shipped package links its
own repository but carries no GitHub star/fork reading, so it shows neither a
download nor a star count.

## What a card shows

A shipped package and a curated package both wear the icon that ships with this
build. The card line is the Chinese annotation when the UI is Chinese, and the
English description otherwise. The card meta line carries the GitHub star
snapshot on a curated card (e.g. 4.2k), and the details sheet prints both Stars
and Forks. A curated sheet shows the note written in `official-catalog.ts` and
does not ask npm for a README. A shipped package may
still ask `marketplace:piPackageDetails` when its sheet opens, because its
folder does not carry the registry's version and weekly count:

- **The mark** on a card without its own icon would be the GitHub owner's avatar
  (`github.com/<owner>.png`). The shelf's cards all have an icon, so that avatar
  is only the fallback. The repository line is a button that opens the project
  on GitHub.
- **The details sheet** for a shipped package asks `marketplace:piPackageDetails`
  when it opens. The main process reads `/latest` (version, licence, keywords,
  author, maintainers, engines, the `pi` manifest), npm's weekly counter and the
  README file from the package's own tarball — pinned to the version `/latest`
  named, so a package with a long history does not make the sheet download its
  whole registry document (the most-downloaded ones exceed 10 MB). The file
  comes from jsDelivr, then unpkg, and finally the GitHub repository's raw copy,
  because either CDN can be unreachable on a given network. Each read is
  bounded, and the result is cached in memory and in
  `<userData>/marketplace-details.json` (six hours, or thirty minutes when the
  weekly count is missing). It never invents a value: a failed counter prints no
  weekly reading, and a failed registry answer leaves the catalog's facts with a
  quiet retry.
- The sheet renders the README as a bounded preview, not as a page: badges and
  pictures are stripped before Markdown sees them (the renderer's policy only
  admits its own images and GitHub avatars), headings are reduced to body size,
  and the full text is one click away on npm. Keywords drop npm's discovery
  words (`pi-package`, `pi`, …); the `pi` manifest's paths become the named
  chips under **What's inside**; the install command gets a copy control.

## Files

| Path | Role |
|---|---|
| `src/shared/official-catalog.ts` | The curated upstream shelf: descriptions, Chinese annotations, icons and install sources. The page renders it directly; install looks an id up here |
| `src/main/npm-catalog.ts` | The old npm-derived index reader. The shop no longer calls it |
| `src/main/pi-catalog.ts` | The old `pi.dev/packages` reader. The shop no longer calls it |
| `src/main/local-packages.ts` | Reads the packages this build ships in `plugins/`: manifest, category, declared skills/extensions, icon, README and `pi.setup`, with the folder itself as the install source |
| `src/main/marketplace-setup.ts` | Runs a package's finish step: an API key on the CLI's stdin, or an MCP server through `pi mcp add` |
| `src/main/npm-details.ts` | Reads npm's `latest` manifest, full document and weekly counter for one package; validates names, normalises repository URLs and caches the reading |
| `src/shared/marketplace.ts` | `MarketplaceEntry` / `MarketplacePackageDetails` / `MarketplaceSnapshot` / `PiCatalogPage` types plus the pure filter, sort and download-format helpers |
| `src/shared/marketplace-data.ts` | The bundled GitHub snapshot (kept for the install path and its data contract test) |
| `src/main/marketplace.ts` | `listInstalledMarketplaceIds`, `installNpmPackage`, `installGitRepository`, `createResource`, the package manager and MCP helpers |
| `src/main/ipc.ts` | `marketplace:piCatalog` / `marketplace:piPackageDetails` plus the install/manage handlers |
| `src/preload/index.ts` | `window.pi.marketplace` bridge |
| `src/renderer/src/components/Marketplace.tsx` | The page: kind tabs, category chips, centred search, paging, two-column card rows, the details sheet, install confirm |
| `src/renderer/src/components/MarketplaceSetupDialog.tsx` | The finish step after install: API key or MCP connection |
| `src/renderer/src/lib/marketplace-details.ts` | The sheet's reading of a README, keywords and manifest paths |
| `src/renderer/src/components/ResourceManager.tsx` | Create dialog (GitHub / npm / own) and the management view for packages + MCP servers |
| `src/renderer/src/styles/marketplace.css` | Page and card styles; tokens only |
| `tests/npm-catalog.test.ts` | Index row mapping, the two type tabs, search, sorting and paging, the cache, ETag revalidation and the stale fallback |
| `tests/pi-catalog.test.ts` | Catalog card parsing for the pi.dev fallback: repository/version fields, filtered counts, entity decoding, download labels |
| `tests/npm-details.test.ts` | Name validation, repository normalisation, the registry reading and its bounds |
| `tests/marketplace-details.test.ts` | README preview, keyword and manifest-path helpers |
| `tests/local-packages.test.ts` | The local manifest reading, category/declarations/README, icon containment and id resolution |
| `tests/marketplace.test.ts` | Filter/merge/install-source unit tests and the bundled snapshot's data contract |

## Install sources

An entry's `install` field is one of three shapes, and the main process is the
only thing that turns it into a command:

- `npm:<package>` — `pi install npm:<package>` (every catalog entry)
- `git:github.com/<owner>/<repo>` — `pi install git:...` for a Pi package repo
  without an npm release
- `skills:github.com/<owner>/<repo>` — a plain skill collection (no
  `package.json` `pi` manifest, e.g. `badlogic/pi-skills`). It is cloned with
  `--depth 1` into `$PI_CODING_AGENT_DIR/skills/<owner>__<repo>` (default
  `~/.pi/agent/skills/<owner>__<repo>`), or pulled with `--ff-only` when it is
  already there. Owner-qualifying keeps two repositories named `skills`
  (`mattpocock/skills`, `anthropics/skills`) from pulling over each other.
  Legacy `skills/<repo>` clones are still recognized as installed; a clone
  whose `.git/config` names a different remote belongs only to that remote.

The renderer sends only a package name: `marketplace:installNpm` validates it
against npm's own alphabet (optionally behind one `@scope/`) before spawning
anything, so a catalog page cannot become an arbitrary command.

The git and skills shapes are resolved in the main process for the `official:`
id the renderer sends (`marketplace:install` looks it up in
`official-catalog.ts`), for the entries of the bundled snapshot, and for the
**创建** dialog's GitHub-repository door (`installGitRepository`). The renderer
never sends a source string for a catalog card to run.

## The local shelf

The packages in [`plugins/`](../plugins) are ordinary Pi packages, published to
GitHub Packages (`npm.pkg.github.com`) as `@facron2004/pi-*` while this build
also ships a copy so the shelf works without registry access. `src/main/local-packages.ts`
scans the folder this build ships (`extraResources` when packaged, the
repository folder in development) and turns each package into a
`source: 'local'` card:

- its `displayName` (or `pi.displayName`, or the package name) as the title;
- its `pi.category` as the shop category (`finance`, `office`, `social`,
  `productivity`, `dev`; a manifest that names none gets no chip), so these
  packages join the same chips as the catalog;
- its `pi.icon` (or `icon.svg` / `icon.png`) as a bounded data URL, read only
  from inside the package folder;
- its `pi.extensions` and `pi.skills` as **What's inside** — a skills folder is
  expanded to the names it holds — and its README as the sheet's preview;
- its `pi.cli` as the command-line tool the package wraps (`command`, plus
  optional install/login/status lines). The app never runs it; the README and
  skill tell the reader how to install and sign in, and the details sheet names
  the executable. A CLI package is an integration, so it is shown under
  **Plugins**, like a package with a `pi.setup` finish step; a package that only
  carries skills stays under **Skills**.
- its `pi.tags` as the status chips the details sheet prints under the card
  (at most six, 24 characters each): the CLI, an API key, a Python library or
  `No setup`. They are requirements, not search words — `keywords` stay the
  search haystack — and every package's README opens with the same status
  table, so a package can be read and installed without the marketplace.
- its npm specifier (`npm:@facron2004/pi-…`) as the install source, which is
  also the command the details sheet prints. The renderer sends back only
  `local:<package name>`, and `marketplace:install` resolves that id through the
  same scan: it tries the npm install first and falls back to the shipped folder
  when the registry is unavailable or the version is not published yet. No
  renderer-supplied path ever reaches the CLI.

There is no Local tab, no Local group and no Local tag: the packages sit first
in the tab their shape names, with their category and a
`N skills · M extensions` reading, no download or star count. The details sheet
prints the folder, the CLI command when there is one, and can open the folder.

**An install is not the finish.** A manifest may declare `pi.setup`, which the
scan passes to `marketplace:setupStatus` / `marketplace:runSetup`
(`src/main/marketplace-setup.ts`). The page opens `MarketplaceSetupDialog` right
after a successful install, and the details sheet can reopen it later.

- `kind: 'api-key'` runs the package's own CLI (`hithink-finance auth login
  --api-key-stdin --replace`); the key goes to the child on stdin and lands in
  the CLI's credential store, never in argv, the environment, a log or the app's
  settings.
- `kind: 'mcp'` registers the declared server with `pi mcp add`, which writes
  `~/.pi/agent/mcp.json`. The dialog reads that file for its status and says
  the server was added, not connected — Pi connects it on its next start. A
  first `npx` run can take longer than Pi's 60-second MCP timeout; a reconnect
  then succeeds.

The setup command is validated in the main process and can only come from a
package the scan produced; the renderer never names one.

The shelf currently ships Mermaid, the Product Manager Suite, Hithink iFinD
(API-key setup), the Gmail package (one skill driving `gmcli`, which owns OAuth
and the Gmail calls), four separate Office packages — Word, Excel, PowerPoint and PDF,
each with a scoped name and GitHub Packages `publishConfig` — and the
Xiaohongshu and Douyin content packages, which drive their own CLIs
(`xhs` from `xhs-cli`; the official `douyin-open-cli`) instead of registering an
MCP server. Both are read-first: publishing or posting asks the reader to
confirm the target and the copy before a write, and the Douyin skill checks the
installed version's `help` because official releases have dropped commands
between versions.
