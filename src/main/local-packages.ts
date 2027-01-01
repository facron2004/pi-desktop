import { app, shell } from 'electron'
import { lstat, readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import type {
  MarketplaceActionResult,
  MarketplaceEntry,
  MarketplaceLocalCli,
  MarketplaceSetup
} from '@shared/marketplace'

/**
 * The Pi packages this application ships beside itself, in `plugins/`.
 *
 * They are ordinary Pi packages (a `package.json` with a `pi` manifest) and
 * are published to npm as `@facron2004/pi-*`; the shop lists the shipped copy
 * from this folder so the shelf works without registry access. A package's
 * `install` is its npm specifier, and the shelf falls back to this folder when
 * the registry does not answer (see `installMarketplaceEntry`).
 */

const MAX_PACKAGES = 50
const MAX_MANIFEST_BYTES = 64 * 1024
const MAX_ICON_BYTES = 128 * 1024
const MAX_README_BYTES = 48 * 1024
const MAX_DECLARED_SKILLS = 40
/** Short status/requirement chips the details sheet prints under the card. */
const MAX_PACKAGE_TAGS = 6
const MAX_PACKAGE_TAG_LENGTH = 24
/** A shop category is a slug, so it can be a stable chip value. */
const CATEGORY_PATTERN = /^[a-z][a-z0-9-]{0,23}$/

const ICON_TYPES: Record<string, string> = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg'
}

export interface LocalPackage {
  /** Stable marketplace id, `local:<package name>`. */
  id: string
  /** Absolute package directory; the only path `pi install` is given. */
  dir: string
  entry: MarketplaceEntry
}

/** Where the repository's `plugins/` folder lives in this build. */
export function localPluginsRoot(): string {
  if (app.isPackaged) return path.join(process.resourcesPath, 'plugins')
  return path.join(app.getAppPath(), 'plugins')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function authorName(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined
  if (isRecord(value)) return text(value.name) || undefined
  return undefined
}

/** `owner/repo` from a manifest's repository field, when it names GitHub. */
function repositoryName(value: unknown): string {
  const url = typeof value === 'string' ? value : isRecord(value) ? text(value.url) : ''
  const match = /github\.com[/:]([^/\s]+)\/([^/\s#?]+?)(?:\.git)?(?:[/#?]|$)/i.exec(url)
  return match ? `${match[1]}/${match[2]}` : ''
}

/**
 * The package's own icon as a data URL.
 *
 * `pi.icon` names a file inside the package; `icon.png`/`icon.svg` at its root
 * are the defaults. The image is read here because the renderer cannot touch
 * the filesystem, and an `<img>` with a data URL needs no extra door.
 */
async function readIcon(dir: string, manifest: Record<string, unknown>): Promise<string | undefined> {
  const pi = isRecord(manifest.pi) ? manifest.pi : null
  const named = text(pi?.icon)
  const candidates = named ? [named] : ['icon.svg', 'icon.png', 'icon.webp', 'icon.jpg']
  for (const candidate of candidates) {
    const file = path.resolve(dir, candidate)
    // A manifest cannot point at a file outside its own folder.
    if (file !== path.resolve(dir) && !file.startsWith(path.resolve(dir) + path.sep)) continue
    const type = ICON_TYPES[path.extname(file).toLowerCase()]
    if (!type) continue
    try {
      const info = await lstat(file)
      if (!info.isFile() || info.size <= 0 || info.size > MAX_ICON_BYTES) continue
      const bytes = await readFile(file)
      return `data:${type};base64,${bytes.toString('base64')}`
    } catch {
      /* try the next spelling */
    }
  }
  return undefined
}

/**
 * The package's README, bounded, for the details sheet's preview.
 *
 * A package that ships no README is normal; the sheet then shows the manifest's
 * facts alone. A README larger than the bound is skipped rather than read into
 * memory — a preview never needs more than its opening sections.
 */
async function readReadme(dir: string): Promise<string | undefined> {
  for (const name of ['README.md', 'readme.md', 'README.MD']) {
    const file = path.join(dir, name)
    try {
      const info = await lstat(file)
      if (!info.isFile() || info.size <= 0 || info.size > MAX_README_BYTES) continue
      return (await readFile(file)).toString('utf8')
    } catch {
      /* try the next spelling */
    }
  }
  return undefined
}

/** True when `file` is the package folder or below it. */
function insidePackage(dir: string, file: string): boolean {
  const root = path.resolve(dir)
  const target = path.resolve(file)
  return target === root || target.startsWith(root + path.sep)
}

/**
 * A skill declaration as the names a reader can recognise.
 *
 * `pi.skills` commonly names the skills folder (`./skills`), which is one path
 * for eight skills. The sheet's "what's inside" wants the eight names, so a
 * folder is read one level deep for its `SKILL.md` children; a file entry is
 * kept as written. Bounded, and a link is never followed.
 */
async function expandSkillEntries(dir: string, entries: string[]): Promise<string[]> {
  const names: string[] = []
  for (const entry of entries) {
    const resolved = path.resolve(dir, entry)
    if (!insidePackage(dir, resolved)) continue
    try {
      const info = await lstat(resolved)
      if (info.isFile()) {
        names.push(path.basename(resolved))
        continue
      }
      if (!info.isDirectory()) continue
      const children = (await readdir(resolved, { withFileTypes: true })).filter(
        (child) => child.isDirectory() && !child.isSymbolicLink()
      )
      const matched = await Promise.all(
        children.map(async (child) => {
          try {
            const skill = await lstat(path.join(resolved, child.name, 'SKILL.md'))
            return skill.isFile() ? child.name : null
          } catch {
            /* not a skill folder */
            return null
          }
        })
      )
      for (const name of matched) {
        if (!name) continue
        names.push(name)
        if (names.length >= MAX_DECLARED_SKILLS) return names
      }
    } catch {
      /* a declaration that does not resolve is not a name */
    }
  }
  return names
}

function cleanCommand(value: unknown): string {
  const command = text(value)
  return command && command.length <= 260 && !/[\0\r\n]/.test(command) ? command : ''
}

function stringArgs(value: unknown, maxItems = 20, maxLength = 200): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) return undefined
  const args = value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item.length > 0 && item.length <= maxLength && !/[\0\r\n]/.test(item))
  return args.length === value.length ? args.slice(0, maxItems) : undefined
}

/**
 * A package's own finish step, read from the manifest this build ships.
 *
 * Only the folder the app scanned can define one, so the renderer can never
 * name a command; the shape is validated here and the main process runs it
 * without a shell.
 */
function readSetup(pi: Record<string, unknown> | null): MarketplaceSetup | undefined {
  const raw = isRecord(pi?.setup) ? pi.setup : null
  if (!raw) return undefined
  if (raw.kind === 'api-key') {
    const command = cleanCommand(raw.command)
    if (!command) return undefined
    const statusArgs = stringArgs(raw.statusArgs) ?? ['auth', 'status']
    const loginArgs = stringArgs(raw.loginArgs) ?? ['auth', 'login', '--api-key-stdin', '--replace']
    const hintUrl = text(raw.hintUrl)
    return {
      kind: 'api-key',
      command,
      statusArgs,
      loginArgs,
      keyLabel: text(raw.keyLabel).slice(0, 80) || undefined,
      hint: text(raw.hint).slice(0, 240) || undefined,
      hintUrl: /^https?:\/\//i.test(hintUrl) ? hintUrl.slice(0, 300) : undefined
    }
  }
  if (raw.kind === 'mcp') {
    const server = isRecord(raw.server) ? raw.server : null
    if (!server) return undefined
    const name = text(server.name)
    const command = cleanCommand(server.command)
    const args = stringArgs(server.args, 30, 300)
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(name) || !command || !args) return undefined
    const env: Record<string, string> = {}
    if (isRecord(server.env)) {
      for (const [key, value] of Object.entries(server.env)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
        if (typeof value !== 'string' || value.length > 600 || /[\0\r\n]/.test(value)) continue
        env[key] = value
      }
    }
    return {
      kind: 'mcp',
      server: {
        name,
        command,
        args,
        ...(Object.keys(env).length > 0 ? { env } : {}),
        description: text(server.description).slice(0, 300) || undefined
      },
      note: text(raw.note).slice(0, 300) || undefined
    }
  }
  return undefined
}

/**
 * The command-line tool a package wraps, read from the manifest this build
 * ships.
 *
 * A CLI-backed package is a plugin on the shelf — the same rule `setup`
 * follows — because it is an integration rather than a folder of skills. The
 * app never runs the command; the reader installs and signs in from the
 * package's README and skill.
 */
function readCli(pi: Record<string, unknown> | null): MarketplaceLocalCli | undefined {
  const raw = isRecord(pi?.cli) ? pi.cli : null
  if (!raw) return undefined
  const command = text(raw.command)
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(command)) return undefined
  const line = (value: unknown): string | undefined => {
    const detail = text(value)
    return detail && detail.length <= 600 && !/[\0\r\n]/.test(detail) ? detail : undefined
  }
  const cli: MarketplaceLocalCli = { command }
  const install = line(raw.install)
  if (install) cli.install = install
  const login = line(raw.login)
  if (login) cli.login = login
  const status = line(raw.status)
  if (status) cli.status = status
  return cli
}

interface LoadedManifest {
  manifest: Record<string, unknown>
  mtimeMs: number
}

async function readManifest(dir: string): Promise<LoadedManifest | null> {
  const file = path.join(dir, 'package.json')
  try {
    const info = await lstat(file)
    if (!info.isFile() || info.size <= 0 || info.size > MAX_MANIFEST_BYTES) return null
    const parsed: unknown = JSON.parse(await readFile(file, 'utf8'))
    return isRecord(parsed) ? { manifest: parsed, mtimeMs: info.mtimeMs } : null
  } catch {
    return null
  }
}

async function loadLocalPackage(root: string, folder: string): Promise<LocalPackage | null> {
  const dir = path.join(root, folder)
  const loaded = await readManifest(dir)
  if (!loaded) return null
  const { manifest, mtimeMs } = loaded
  const name = text(manifest.name)
  if (!name) return null
  const pi = isRecord(manifest.pi) ? manifest.pi : null
  const extensions = Array.isArray(pi?.extensions)
    ? pi.extensions.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : []
  const skills = Array.isArray(pi?.skills)
    ? pi.skills.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : []
  // A package without a `pi` manifest is not something Pi can load.
  if (extensions.length === 0 && skills.length === 0) return null
  const keywords = Array.isArray(manifest.keywords)
    ? manifest.keywords.filter((item): item is string => typeof item === 'string').slice(0, 12)
    : []
  const updatedAt = new Date(mtimeMs).toISOString()
  const displayName = text(manifest.displayName) || text(pi?.displayName) || name
  const annotation = text(pi?.annotation).slice(0, 400)
  const categoryValue = text(pi?.category).toLowerCase()
  // No category is a card without a chip, not a shelf called "Local".
  const category = CATEGORY_PATTERN.test(categoryValue) ? categoryValue : ''
  // Status/requirements the package itself declares (CLI, API key, Python
  // library…). They are badges in the details sheet, not search words.
  const tags = Array.isArray(pi?.tags)
    ? pi.tags
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter((item) => item.length > 0 && item.length <= MAX_PACKAGE_TAG_LENGTH)
        .slice(0, MAX_PACKAGE_TAGS)
    : []
  const [declaredSkills, icon, readme] = await Promise.all([
    expandSkillEntries(dir, skills),
    readIcon(dir, manifest),
    readReadme(dir)
  ])
  const setup = readSetup(pi)
  const cli = readCli(pi)
  const resolvedDir = path.resolve(dir)
  const entry: MarketplaceEntry = {
    id: `local:${name}`,
    // An extension, a finish step or a CLI makes a package an integration;
    // a plain folder of skills stays on the Skills tab.
    kind: extensions.length > 0 || setup || cli ? 'plugin' : 'skill',
    name: displayName,
    repo: repositoryName(manifest.repository),
    url: '',
    description: text(manifest.description),
    ...(annotation ? { annotation } : {}),
    stars: 0,
    forks: 0,
    language: null,
    topics: keywords,
    license: text(manifest.license) || null,
    updatedAt,
    // The package is published to npm under its own name, and that is the
    // command the shelf prints and `pi install` runs. The folder this build
    // ships stays the offline fallback (see `installMarketplaceEntry`), so a
    // reader without registry access still gets the same package.
    install: `npm:${name}`,
    npmPackage: name,
    localPath: resolvedDir,
    official: true,
    category,
    tags,
    source: 'local',
    author: authorName(manifest.author),
    version: text(manifest.version) || undefined,
    icon,
    packageType: 'package',
    // The sheet's "what's inside" and README preview have no npm document to
    // read for a local package; they come from the folder itself.
    declares: { extensions, skills: declaredSkills },
    readme,
    setup,
    cli
  }
  return { id: entry.id, dir: resolvedDir, entry }
}

/**
 * Every package in `root`, in name order.
 *
 * `root` defaults to the build's own folder; the parameter exists so the test
 * can hand it a fixture directory. A directory that is a link is skipped, the
 * same rule the repository walk uses.
 */
export async function listLocalPackages(root: string = localPluginsRoot()): Promise<LocalPackage[]> {
  let children
  try {
    children = await readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  const folders = children
    .filter((child) => child.isDirectory() && !child.isSymbolicLink())
    .map((child) => child.name)
    .sort()
    .slice(0, MAX_PACKAGES)

  const loaded = await Promise.all(folders.map((folder) => loadLocalPackage(root, folder)))
  return loaded.filter((pkg): pkg is LocalPackage => pkg !== null)
}

/** The marketplace cards for the local packages, ready for the shop grid. */
export async function localMarketplaceEntries(root?: string): Promise<MarketplaceEntry[]> {
  return (await listLocalPackages(root)).map((pkg) => pkg.entry)
}

/**
 * Resolve an id the renderer sent back to the folder that was scanned.
 *
 * The renderer never names a path: `pi install` receives only this resolved
 * directory, and only for an id the scan itself produced.
 */
export async function findLocalPackage(id: string, root?: string): Promise<LocalPackage | undefined> {
  const wanted = id.trim().toLowerCase()
  if (!wanted.startsWith('local:')) return undefined
  return (await listLocalPackages(root)).find((pkg) => pkg.id.toLowerCase() === wanted)
}

/**
 * Open a local package's own folder in the system file manager.
 *
 * The folder is not a document the export door can open — `shell:openPath`
 * may only hand the OS the files this app wrote — so the shelf carries its own
 * call, and the directory is resolved here from an id the scan produced. The
 * opener is a parameter so the test can watch it without a desktop.
 */
export async function openLocalPackageFolder(
  id: string,
  open: (dir: string) => Promise<string> = (dir) => shell.openPath(dir),
  root?: string
): Promise<MarketplaceActionResult> {
  if (typeof id !== 'string' || !id.trim()) {
    return { ok: false, output: 'Invalid marketplace entry id.' }
  }
  const pkg = await findLocalPackage(id, root)
  if (!pkg) {
    return { ok: false, output: 'That package is not one this build ships.' }
  }
  let failure: string
  try {
    failure = await open(pkg.dir)
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error)
  }
  if (failure) return { ok: false, output: failure }
  return { ok: true, output: pkg.dir, path: pkg.dir }
}
