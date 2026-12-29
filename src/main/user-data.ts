import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, lstat, mkdir, readdir, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { folderKey } from './folder-key'

/**
 * The canonical folder name under `<appData>` for Pi Desktop's Electron
 * `userData` directory.
 *
 * Without `productName` in `package.json`, Electron fell back to the npm
 * package name (`pi-desktop`). On Windows' case-insensitive filesystem that
 * resolved to the exact same directory as the separate `PI-Desktop` app
 * (`net.aiuo.pi-desktop`, whose `userData` is `<appData>/PI-Desktop`), causing
 * Chromium's `ProcessSingleton` lock (`app.requestSingleInstanceLock()`) and
 * Chromium profile files to collide between the two unrelated applications.
 */
export const APP_USER_DATA_NAME = 'Pi Desktop'

/** The old npm-name folder `<appData>/pi-desktop` used before v0.17.10. */
export const LEGACY_USER_DATA_NAME = 'pi-desktop'

/** Written once legacy Pi Desktop state has been safely copied across. */
export const LEGACY_MIGRATION_MARKER = '.legacy-user-data-migrated-v1'

/**
 * User-owned state files migrated once from `<appData>/pi-desktop` to
 * `<appData>/Pi Desktop`. `settings.json` is copied last so a crash partway
 * through leaves the target unfinished and lets the next launch finish any
 * remaining entries without overwriting what already landed.
 */
export const LEGACY_USER_DATA_FILES = [
  'hooks.json',
  'scheduled-tasks.json',
  'side-chats.json',
  'remote-access.json',
  'im-channels.json',
  'im-inbound-seen.json',
  'window-state.json',
  'update-state.json',
  'update-checks.json',
  'data-imports.json',
  'session-timing.json',
  'session-timing.json.journal',
  'model-stalls.jsonl',
  'settings.json'
] as const

/**
 * User-owned directories migrated once from `<appData>/pi-desktop` to
 * `<appData>/Pi Desktop`. Rebuildable caches (`pi-cli`, `session-search-index`)
 * and Chromium profile folders are excluded so migration stays fast and never
 * touches locked or foreign Chromium databases.
 */
export const LEGACY_USER_DATA_DIRS = [
  'memories',
  'chats',
  'browser-use',
  'computer-use'
] as const

const BEST_EFFORT_DIRS = new Set<string>(['browser-use', 'computer-use'])
const MAX_MIGRATE_DEPTH = 16

/** Keep a harness userData override from falling through to the real home. */
export function isolateUserDataEnvironment(
  userData: string,
  env: NodeJS.ProcessEnv = process.env
): void {
  const home = path.join(path.resolve(userData), 'home')
  const agent = path.join(home, '.pi', 'agent')
  env.HOME = home
  env.USERPROFILE = home
  env.PI_CODING_AGENT_DIR = agent
  env.PI_CODING_AGENT_SESSION_DIR = path.join(agent, 'sessions')
}

/** The default `userData` directory (`<appData>/Pi Desktop`). */
export function resolveDefaultUserDataDir(appDataDir: string): string {
  return path.join(path.resolve(appDataDir), APP_USER_DATA_NAME)
}

/**
 * The legacy `<appData>/pi-desktop` folder when `userData` is the standard
 * `<appData>/Pi Desktop` profile (never during `PI_DESKTOP_USER_DATA` or
 * temp-folder test runs).
 */
export function legacyUserDataDir(
  userData: string,
  appData?: string,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  if (env.PI_DESKTOP_USER_DATA?.trim()) return null
  if (!userData || typeof userData !== 'string') return null
  const resolved = path.resolve(userData)
  if (path.basename(resolved).toLowerCase() !== APP_USER_DATA_NAME.toLowerCase()) return null
  const parent = path.dirname(resolved)
  if (appData && folderKey(parent) !== folderKey(path.resolve(appData))) return null
  return path.join(parent, LEGACY_USER_DATA_NAME)
}

/**
 * Every projectless chat folder this profile recognizes: the active
 * `<userData>/chats` folder first, followed by the legacy `<appData>/pi-desktop/chats`
 * folder so historical projectless conversations stay grouped under "Chats"
 * instead of appearing as a separate project named "chats".
 */
export function projectlessPaths(
  userData: string,
  appData?: string,
  env: NodeJS.ProcessEnv = process.env
): string[] {
  const current = path.join(path.resolve(userData), 'chats')
  const legacy = legacyUserDataDir(userData, appData, env)
  return legacy ? [current, path.join(legacy, 'chats')] : [current]
}

/** True when `candidate` is either the active or legacy projectless chats folder. */
export function isProjectlessPath(
  candidate: string,
  userData: string,
  appData?: string,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (!candidate || typeof candidate !== 'string') return false
  const key = folderKey(candidate)
  return projectlessPaths(userData, appData, env).some((root) => folderKey(root) === key)
}

export interface LegacyMigrationFailure {
  entry: string
  error: string
}

export interface LegacyMigrationResult {
  status: 'migrated' | 'already-migrated' | 'already-initialized' | 'no-legacy' | 'same-dir' | 'skipped'
  copied: string[]
  failed: LegacyMigrationFailure[]
}

async function entryExists(target: string): Promise<boolean> {
  try {
    await lstat(target)
    return true
  } catch {
    return false
  }
}

async function copyFileAtomicallyIfMissing(src: string, dst: string): Promise<'copied' | 'exists'> {
  if (await entryExists(dst)) return 'exists'
  await mkdir(path.dirname(dst), { recursive: true })
  const tmp = `${dst}.migrate-${randomUUID()}.tmp`
  try {
    await copyFile(src, tmp)
    if (await entryExists(dst)) {
      await unlink(tmp).catch(() => {})
      return 'exists'
    }
    await rename(tmp, dst)
    return 'copied'
  } catch (error) {
    await unlink(tmp).catch(() => {})
    throw error
  }
}

async function copyDirectoryTree(
  srcDir: string,
  dstDir: string,
  rootName: string,
  failed: LegacyMigrationFailure[],
  depth = 0
): Promise<boolean> {
  if (depth > MAX_MIGRATE_DEPTH) return false
  let entries
  try {
    entries = await readdir(srcDir, { withFileTypes: true })
  } catch (error) {
    failed.push({
      entry: rootName,
      error: error instanceof Error ? error.message : String(error)
    })
    return false
  }
  await mkdir(dstDir, { recursive: true })
  let copiedAny = false
  for (const entry of entries) {
    // Never follow symlinks out of the legacy folder.
    if (entry.isSymbolicLink()) continue
    const src = path.join(srcDir, entry.name)
    const dst = path.join(dstDir, entry.name)
    const rel = `${rootName}/${entry.name}`
    if (entry.isDirectory()) {
      const childCopied = await copyDirectoryTree(src, dst, rel, failed, depth + 1)
      if (childCopied) copiedAny = true
      continue
    }
    if (!entry.isFile()) continue
    try {
      const result = await copyFileAtomicallyIfMissing(src, dst)
      if (result === 'copied') copiedAny = true
    } catch (error) {
      failed.push({
        entry: rel,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }
  return copiedAny
}

async function writeMarker(
  markerPath: string,
  payload: { version: 1; migratedAt: number; from: string | null; copied: string[] }
): Promise<void> {
  const tmp = `${markerPath}.${randomUUID()}.tmp`
  try {
    await mkdir(path.dirname(markerPath), { recursive: true })
    await writeFile(tmp, JSON.stringify(payload, null, 2), 'utf8')
    await rename(tmp, markerPath)
  } catch {
    await unlink(tmp).catch(() => {})
  }
}

/**
 * Copy Pi Desktop's own state from `<appData>/pi-desktop` into
 * `<appData>/Pi Desktop` once, without deleting or modifying anything in the
 * legacy folder.
 *
 * Non-destructive copy is required because on Windows `<appData>/pi-desktop`
 * may also be the live data directory of the separate `PI-Desktop` application.
 * Only Pi Desktop's explicit allowlist of files and folders is read, symlinks
 * are skipped, and existing files in the destination are never overwritten.
 */
export async function migrateLegacyUserData(options: {
  userData: string
  legacyDir: string | null
}): Promise<LegacyMigrationResult> {
  if (!options.legacyDir) {
    return { status: 'skipped', copied: [], failed: [] }
  }
  const target = path.resolve(options.userData)
  const legacy = path.resolve(options.legacyDir)
  const markerPath = path.join(target, LEGACY_MIGRATION_MARKER)
  if (existsSync(markerPath)) {
    return { status: 'already-migrated', copied: [], failed: [] }
  }
  if (existsSync(path.join(target, 'settings.json'))) {
    await writeMarker(markerPath, { version: 1, migratedAt: Date.now(), from: null, copied: [] })
    return { status: 'already-initialized', copied: [], failed: [] }
  }

  let legacyStats
  try {
    legacyStats = await lstat(legacy)
  } catch {
    await writeMarker(markerPath, { version: 1, migratedAt: Date.now(), from: null, copied: [] })
    return { status: 'no-legacy', copied: [], failed: [] }
  }
  if (legacyStats.isSymbolicLink() || !legacyStats.isDirectory()) {
    return { status: 'skipped', copied: [], failed: [] }
  }

  await mkdir(target, { recursive: true })
  const [realLegacy, realTarget] = await Promise.all([
    realpath(legacy).catch(() => legacy),
    realpath(target).catch(() => target)
  ])
  if (folderKey(realLegacy) === folderKey(realTarget)) {
    return { status: 'same-dir', copied: [], failed: [] }
  }

  const copied: string[] = []
  const failed: LegacyMigrationFailure[] = []

  for (const dirName of LEGACY_USER_DATA_DIRS) {
    const srcDir = path.join(realLegacy, dirName)
    let st
    try {
      st = await lstat(srcDir)
    } catch {
      continue
    }
    if (st.isSymbolicLink() || !st.isDirectory()) continue
    const dstDir = path.join(realTarget, dirName)
    const beforeFailed = failed.length
    const copiedAny = await copyDirectoryTree(srcDir, dstDir, dirName, failed)
    if (copiedAny || failed.length === beforeFailed) copied.push(dirName)
  }

  for (const fileName of LEGACY_USER_DATA_FILES) {
    const srcFile = path.join(realLegacy, fileName)
    let st
    try {
      st = await lstat(srcFile)
    } catch {
      continue
    }
    if (st.isSymbolicLink() || !st.isFile()) continue
    const dstFile = path.join(realTarget, fileName)
    try {
      const result = await copyFileAtomicallyIfMissing(srcFile, dstFile)
      if (result === 'copied') copied.push(fileName)
    } catch (error) {
      failed.push({
        entry: fileName,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }

  const hasCoreFailure = failed.some((item) => {
    const top = item.entry.split('/')[0]
    return !BEST_EFFORT_DIRS.has(top)
  })
  if (!hasCoreFailure) {
    await writeMarker(markerPath, {
      version: 1,
      migratedAt: Date.now(),
      from: realLegacy,
      copied
    })
  }

  return { status: 'migrated', copied, failed }
}
