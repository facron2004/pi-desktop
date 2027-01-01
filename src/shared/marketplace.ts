/**
 * Marketplace domain types.
 *
 * An entry is one package on the official shelf: either a package this build
 * ships, or an upstream package the shelf curates. Older rows could also come
 * from Pi's community index or a GitHub topic search, so the source stays
 * explicit on the entry.
 */
export type MarketplaceKind = 'plugin' | 'skill' | 'theme' | 'prompt'

export type MarketplaceSort = 'downloads' | 'stars' | 'updated' | 'name'

/**
 * `local` ships in `plugins/`. `official` is an upstream package this shelf
 * curates. `pi` and `github` remain for the old community index and snapshot.
 */
export type MarketplaceEntrySource = 'pi' | 'github' | 'local' | 'official'

/**
 * How an installed package is finished: a credential the CLI owns, or an MCP
 * server the app registers with Pi.
 *
 * The manifest that ships with the app declares it; the renderer never invents
 * a command. An API key is written to the child's stdin and never into the
 * settings file or a command line.
 */
export interface MarketplaceApiKeySetup {
  kind: 'api-key'
  /** CLI executable, e.g. `hithink-finance`. */
  command: string
  /** Arguments that report whether a key is saved. */
  statusArgs?: string[]
  /** Arguments that read the key from stdin and save it. */
  loginArgs?: string[]
  /** What the field asks for, e.g. `iFinD API Key`. */
  keyLabel?: string
  /** Where the reader gets a key, shown as a sentence. */
  hint?: string
  /** An https page that issues keys. */
  hintUrl?: string
}

export interface MarketplaceMcpSetup {
  kind: 'mcp'
  server: {
    /** Server name in `mcp.json`; Pi prefixes its tools with `mcp__<name>__`. */
    name: string
    command: string
    args: string[]
    env?: Record<string, string>
    description?: string
  }
  /** What the first use needs, e.g. a QR login. */
  note?: string
}

export type MarketplaceSetup = MarketplaceApiKeySetup | MarketplaceMcpSetup

/**
 * The command-line tool a local package drives.
 *
 * A package that wraps a CLI (同花顺's `hithink-finance`, 抖音's
 * `douyin-open-cli`, 小红书's `xhs`) declares it in its `pi` manifest. The
 * shelf shows such a package under Plugins, and the details sheet names the
 * command; the app never runs it — the reader installs and signs in with the
 * package's own instructions.
 */
export interface MarketplaceLocalCli {
  /** Executable on PATH, e.g. `douyin-open-cli`. */
  command: string
  /** How the reader installs it. */
  install?: string
  /** How the reader signs in. */
  login?: string
  /** How the reader checks the login. */
  status?: string
}

export interface MarketplaceSetupStatus {
  kind: MarketplaceSetup['kind']
  configured: boolean
  /** A short reading for the sheet, e.g. the profile or server name. */
  detail?: string
}

export interface MarketplaceSetupResult {
  ok: boolean
  configured: boolean
  output: string
}

export interface MarketplaceSetupInput {
  apiKey?: string
}

export interface MarketplaceEntry {
  /** The npm package name, unique inside a snapshot. */
  id: string
  kind: MarketplaceKind
  /** Display name; the npm package name. */
  name: string
  /** `owner/repo` on GitHub when the catalog links one. */
  repo: string
  /** The catalog page for this package. */
  url: string
  description: string
  /**
   * Chinese card line, when the shelf wrote one.
   *
   * `description` stays English so the other language still has a sentence.
   * The card picks this when the UI is Chinese.
   */
  annotation?: string
  stars: number
  forks: number
  language: string | null
  topics: string[]
  license: string | null
  /** ISO date of the last publish, as reported by the catalog. */
  updatedAt: string
  /**
   * How the entry is installed:
   * - `npm:<package>` — a published Pi package, installed by `pi install npm:...`
   * - `git:github.com/<owner>/<repo>` — a Pi package in a git repository
   * - `skills:github.com/<owner>/<repo>` — a plain skill collection cloned into
   *   `<agent dir>/skills/<repo>` (the layout Pi discovers recursively)
   */
  install: string
  /** npm package name when the repository publishes one. */
  npmPackage: string | null
  /** Known first-party packages get a mark in the UI. */
  official: boolean
  /** Shop category used for the filter row. */
  category: string
  /** Short badges shown under the description. */
  tags: string[]
  /** Where the entry came from. Absent means the bundled GitHub snapshot. */
  source?: MarketplaceEntrySource
  /**
   * The folder this build ships a local package from.
   *
   * `install` is the package's npm specifier now that the shelf publishes to
   * npm; the shipped copy stays as the offline fallback and as the folder the
   * details sheet names.
   */
  localPath?: string
  /** Monthly npm downloads, from Pi's catalog. */
  downloads?: number
  /** npm scope/author shown on the card. */
  author?: string
  /**
   * The package's own mark, as a data URL.
   *
   * Only a local package carries one: its folder ships the image, and the main
   * process hands it over bounded. Catalog cards use the GitHub owner's avatar.
   */
  icon?: string
  /** Pi's own resource type (`extension`, `skill`, `theme`, `prompt`, `package`). */
  packageType?: string
  /**
   * What a local package declares in its `pi` manifest.
   *
   * A catalog entry's "what's inside" comes from npm; a package this build
   * ships has no registry document, so the scan reads the declarations — and a
   * skills folder is expanded to the names it holds — from the folder itself.
   */
  declares?: {
    extensions: string[]
    skills: string[]
  }
  /** A local package's README, bounded; the details sheet draws a preview. */
  readme?: string
  /** How the package is finished after install; only a local package has one. */
  setup?: MarketplaceSetup
  /** The CLI a local package drives; only a local package has one. */
  cli?: MarketplaceLocalCli
  /**
   * The published version the catalog links, when its card names one.
   *
   * It is read from the card's own report link and needs no second request;
   * the details sheet may replace it with npm's `latest` version.
   */
  version?: string
}

/**
 * What npm publishes about one package, beyond the catalog's card.
 *
 * The catalog lists a package's name, author and monthly downloads; the rest —
 * the version actually published, the licence, what the `pi` manifest declares,
 * the README — lives in npm's registry. This is the bounded reading the details
 * sheet paints, fetched once per package and cached on disk.
 */
export interface MarketplacePackageDetails {
  /** The npm package the details describe. */
  package: string
  version: string | null
  description: string | null
  license: string | null
  /** Project homepage, when the manifest names one. */
  homepage: string | null
  /** Normalised https URL of the source repository. */
  repository: string | null
  /** The package's page on npmjs.com. */
  npmUrl: string
  keywords: string[]
  author: string | null
  maintainers: string[]
  /** The Node engine range the package declares, e.g. `>=22.19.0`. */
  engines: string | null
  /** Downloads in the last seven days, from npm's own counter. */
  weeklyDownloads: number | null
  /** README of the latest version, bounded. Markdown; the sheet draws a preview. */
  readme: string | null
  /** Entries declared by the package's `pi` manifest. */
  skills: string[]
  extensions: string[]
}

export interface MarketplaceSnapshot {
  generatedAt: string
  source: MarketplaceEntrySource
  minStars: number
  entries: MarketplaceEntry[]
  /** True when the numbers come from a cached live refresh rather than a bundle. */
  live?: boolean
  /** Everything the catalog matches, not only the page in `entries`. */
  total?: number
}

/**
 * npm's own package-name alphabet, optionally behind one `@scope/`.
 *
 * One rule for every door a name can arrive through — an install request, a
 * settings entry and a catalog index — so a name that cannot be installed is
 * rejected before it becomes part of `pi install`'s argv.
 */
const NPM_PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/

export function isValidNpmPackageName(name: string): boolean {
  return Boolean(name) && name.length <= 214 && NPM_PACKAGE_NAME.test(name)
}

/**
 * Every identifier a catalog entry can be matched against an installed package
 * by.
 *
 * The live catalog uses the npm package name as `id`; the bundled snapshot
 * uses `owner/repo`. One package therefore answers to several spellings, and
 * the installed list from the main process may carry any of them.
 */
export function marketplaceEntryKeys(
  entry: Pick<MarketplaceEntry, 'id' | 'install' | 'npmPackage' | 'repo'>
): string[] {
  const keys = new Set<string>()
  const add = (value: string | null | undefined): void => {
    const trimmed = value?.trim().toLowerCase()
    if (trimmed) keys.add(trimmed)
  }
  add(entry.id)
  add(entry.install)
  add(entry.npmPackage)
  if (entry.npmPackage) add(`npm:${entry.npmPackage}`)
  add(entry.repo)
  return [...keys]
}

/** One page of Pi's official package catalog. */
export interface PiCatalogQuery {
  query?: string
  kind?: MarketplaceKind
  sort?: MarketplaceSort
  page?: number
  /** Skip the in-memory page cache, so Refresh really re-reads the catalog. */
  force?: boolean
}

export interface PiCatalogPage {
  entries: MarketplaceEntry[]
  total: number
  page: number
  pageSize: number
}

export interface MarketplaceInstallResult {
  ok: boolean
  /** CLI output, trimmed for the dialog. */
  output: string
}

/**
 * One live line from an install that is still running.
 *
 * A package install is a `pi install` process that can take a minute and
 * prints its own progress; the dialog shows the newest line so a slow network
 * does not read as a frozen app. `runId` is minted by the renderer, so a
 * dialog ignores a line that belongs to another install.
 */
export interface MarketplaceInstallProgress {
  runId: string
  /** Newest line the CLI printed, already trimmed and shortened. */
  line: string
}

/** A skill a package declares, read from its SKILL.md. */
export interface ManagedPackageSkill {
  name: string
  description?: string
  /** Absolute path of the SKILL.md, when the package was found on disk. */
  path?: string
}

/** One package entry from Pi's `packages` settings, shown in the management view. */
export interface ManagedPackage {
  /** Stable key: `<scope>:<source>`. */
  id: string
  name: string
  source: string
  kind: 'plugin' | 'skill' | 'package'
  /**
   * Whether Pi loads it: a package's own resource filters, or — for a local
   * resource — the `-path`/`+path` marker the switch writes into the settings
   * of its scope.
   */
  enabled: boolean
  scope: 'user' | 'project'
  /** The package's own package.json, when it could be found on disk. */
  version?: string
  description?: string
  homepage?: string
  repository?: string
  author?: string
  /** Absolute package directory, so the detail sheet can name where it lives. */
  path?: string
  /**
   * True for a resource Pi loads from a local folder (`~/.pi/agent/extensions`,
   * a `skills/` directory, a project `.pi/…`, or a `settings` array) rather
   * than from a `packages` declaration. It can be switched — Pi reads an exact
   * `-path`/`+path` entry as an override of its auto-discovery — but there is no
   * declaration to remove, so the row offers its folder instead of a delete.
   */
  local?: boolean
  /** The skills the package declares. */
  skills?: ManagedPackageSkill[]
  /** The extension entries the package declares (`pi.extensions`). */
  extensions?: string[]
}

/** Result of a management/create action. */
export interface MarketplaceActionResult {
  ok: boolean
  output: string
  /** Created file or directory, when the action created a local resource. */
  path?: string
}

export interface CreateResourceInput {
  kind: 'plugin' | 'skill'
  name: string
  description: string
}

export interface MarketplaceFilter {
  kind: MarketplaceKind
  query?: string
  minStars?: number
  category?: string | null
  sort?: MarketplaceSort
}

const collator = new Intl.Collator('en', { sensitivity: 'base' })

/** Filter and sort marketplace entries. Kept pure so both the UI and tests use it. */
export function filterMarketplaceEntries(
  entries: MarketplaceEntry[],
  filter: MarketplaceFilter
): MarketplaceEntry[] {
  const needle = filter.query?.trim().toLowerCase() ?? ''
  const minStars = filter.minStars ?? 0
  const filtered = entries.filter((entry) => {
    if (entry.kind !== filter.kind) return false
    if (entry.stars < minStars) return false
    if (filter.category && entry.category !== filter.category) return false
    if (!needle) return true
    const haystack = [
      entry.name,
      entry.repo,
      entry.description,
      entry.category,
      ...entry.tags,
      ...entry.topics
    ]
      .join('\n')
      .toLowerCase()
    return haystack.includes(needle)
  })

  const sort = filter.sort ?? 'downloads'
  return filtered.sort((a, b) => {
    if (sort === 'updated') {
      const delta = Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
      if (delta !== 0) return delta
    }
    if (sort === 'name') return collator.compare(a.name, b.name)
    const left = sort === 'downloads' ? a.downloads ?? a.stars : a.stars
    const right = sort === 'downloads' ? b.downloads ?? b.stars : b.stars
    if (right !== left) return right - left
    return collator.compare(a.name, b.name)
  })
}

/**
 * Categories that actually have entries of the given kind, in display order.
 *
 * The preferred order is the shop's own vocabulary; a live catalog can name a
 * category that order does not know yet, and dropping it would hide those
 * packages behind no chip at all. Unknown categories follow, ordered by how
 * many entries carry them.
 */
export function marketplaceCategories(entries: MarketplaceEntry[], kind: MarketplaceKind): string[] {
  const preferred = [
    '全部',
    // The local shelf's categories lead: these are the packages a reader can
    // install from this build before the community catalog.
    'finance',
    'office',
    'social',
    'productivity',
    'dev',
    '效率',
    '上下文',
    '多代理',
    'MCP',
    '模型',
    '界面',
    '安全',
    '开发',
    '研究',
    '其他'
  ]
  const counts = new Map<string, number>()
  for (const entry of entries) {
    if (entry.kind !== kind || !entry.category) continue
    counts.set(entry.category, (counts.get(entry.category) ?? 0) + 1)
  }
  const known = preferred.filter((category) => category === '全部' || counts.has(category))
  const extras = [...counts.keys()]
    .filter((category) => !preferred.includes(category))
    .sort((left, right) => (counts.get(right) ?? 0) - (counts.get(left) ?? 0) || collator.compare(left, right))
  return [...known, ...extras]
}

/** Compact star label used on cards: 1.2k, 18.4k. */
export function formatStarCount(stars: number): string {
  if (stars >= 1000) {
    const value = stars / 1000
    return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)}k`
  }
  return String(stars)
}

/**
 * Download counts as the catalog states them: 3.3M/mo, 173.7k/mo.
 *
 * The details sheet also reads npm's weekly counter, and the unit is part of
 * the reading — `174k/wk` and `174k/mo` are different facts about a package.
 */
export function formatDownloads(downloads: number, period: 'month' | 'week' = 'month'): string {
  const unit = period === 'week' ? '/wk' : '/mo'
  if (!Number.isFinite(downloads) || downloads <= 0) return '—'
  if (downloads >= 1_000_000) {
    const value = downloads / 1_000_000
    return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)}M${unit}`
  }
  if (downloads >= 1_000) {
    const value = downloads / 1_000
    return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)}k${unit}`
  }
  return `${downloads}${unit}`
}
