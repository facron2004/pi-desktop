# Marketplace: Pi's official package catalog

The desk page behind the sidebar's **插件与技能 / Plugins & skills** entry is a
client for Pi's package gallery — the npm packages tagged `pi-package`, which
`https://pi.dev/packages` displays. It is laid out as a shop aisle: two kind tabs (插件 / 技能)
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

The gallery's eligibility rule is npm's `pi-package` keyword. `pi.dev/packages`
renders the gallery on the server, and every dynamic route (`?page=`, `?name=`)
now answers a desktop `fetch` with a Cloudflare challenge — which is what broke
search and **加载更多 / Load more**; a browser solves the challenge, a plain
HTTP client cannot. The page therefore reads an npm-derived index instead
(`src/main/npm-catalog.ts`):
`https://pi-package.rectorspace.com/data/packages.min.json` — an unofficial
community index built from npm search, each package's manifest types, monthly
downloads and repository, rebuilt daily. One document (~3 MB) answers every
query: search, the type tabs, sorting and paging run locally, so the server's
cold page is no longer on the reader's path.

The index is cached twice: in memory and in `<userData>/npm-catalog.json`. A copy
younger than six hours answers without the network; an older copy (up to a week)
is painted immediately while a fresh one is fetched for the next query, and a
manual refresh waits for the network. Revalidation sends the document's `ETag`
and `Last-Modified`, so an unchanged index costs a 304 instead of megabytes. A
failed refresh keeps the kept index — a shop showing yesterday's catalog is
better than an empty error screen. The app prefetches the index a few seconds
after the window is up (harness runs excepted).

`pi.dev`'s server-rendered first page remains the fallback when the index cannot
be read at all. `src/main/pi-catalog.ts` still parses its markup, deliberately
tolerantly — attributes first, visible text as a fallback — so a small markup
change loses a field rather than the whole page. Its dynamic routes stay
unusable, so the fallback serves only page 1 of a type with no search term; the
same module keeps its own in-memory and disk caches
(`<userData>/marketplace-catalog.json`).

The bundled `marketplace-data.ts` snapshot and the GitHub topic search in
`src/main/marketplace.ts` are still there — the install paths, the package
manager and their tests use them — but the page no longer reads them. The card
renders either shape: a catalog entry shows monthly downloads and its author, a
bundled GitHub entry shows stars and forks.

## What npm adds to a card

The catalog's card says what a package is called, who publishes it and how many
downloads it gets. Everything a reader checks before installing — the version
actually published, the licence, the README, how many entries its `pi` manifest
declares, the project homepage — lives in npm's registry. The card's mark and
the details sheet are built from that split:

- **The mark** is the GitHub owner's avatar (`github.com/<owner>.png`), read from
  the repository the index row (or the fallback card) carries. A card whose first GitHub link is the
  catalog's own report link would otherwise wear the same mark as every other
  package, so `repositoryOf` only accepts an exact two-segment repository path.
  A package with no repository link tries its npm scope as an owner; the
  deterministic initial tile is the fallback for a blocked image or an offline
  machine, never a broken frame. The avatar fades in when its bytes arrive, and
  the card's repository line is a button that opens the project on GitHub.
- **The version** is read from the index row itself and shown in the card's meta
  line, so a card is complete before npm answers. (A pi.dev fallback card reads
  it from the card's own report link, `package-version=…`.)
- **The details sheet** asks `marketplace:piPackageDetails` for one package when
  it opens. The main process reads `/latest` (version, licence, keywords,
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
| `src/main/npm-catalog.ts` | Reads the npm-derived package index: row mapping, local search/type/sort/paging, the memory + disk cache, ETag revalidation and stale-while-revalidate |
| `src/main/pi-catalog.ts` | Fetches and parses `pi.dev/packages` for the fallback first page: search, type, sort, paging, the repository/version fields, the memory + disk page cache |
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
and the Gmail calls), three separate Office packages — Word, Excel and PowerPoint,
each with a scoped name and GitHub Packages `publishConfig` — and the
Xiaohongshu and Douyin content packages, which drive their own CLIs
(`xhs` from `xhs-cli`; the official `douyin-open-cli`) instead of registering an
MCP server. Both are read-first: publishing or posting asks the reader to
confirm the target and the copy before a write, and the Douyin skill checks the
installed version's `help` because official releases have dropped commands
between versions.
