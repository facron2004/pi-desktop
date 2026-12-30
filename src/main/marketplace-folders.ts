import { lstat, readlink, realpath } from 'node:fs/promises'
import type { Stats } from 'node:fs'
import path from 'node:path'
import { shell } from 'electron'
import type { ManagedPackage, MarketplaceActionResult } from '@shared/marketplace'
import { findLocalPackage } from './local-packages'
import {
  isUnsafeMarketplacePathInput,
  isUnsafeResolvedMarketplacePath,
  listManagedPackages
} from './marketplace'
import { isPathWithin, withoutWindowsNamespacePrefix } from './workspace-files'

async function verifyOpenableTarget(
  rawTarget: string,
  scope: ManagedPackage['scope'],
  cwd: string | undefined,
  trustProject: boolean | undefined
): Promise<{ target: string; directory: boolean } | null> {
  if (!rawTarget || isUnsafeMarketplacePathInput(rawTarget) || !path.isAbsolute(rawTarget)) {
    return null
  }
  const lexicalTarget = path.resolve(rawTarget)
  if (isUnsafeResolvedMarketplacePath(lexicalTarget)) return null

  if (scope === 'project') {
    if (trustProject !== true || !cwd || !cwd.trim() || isUnsafeMarketplacePathInput(cwd)) {
      return null
    }
    const lexicalCwd = path.resolve(cwd.trim())
    if (isUnsafeResolvedMarketplacePath(lexicalCwd)) return null
    let realCwd: string
    try {
      realCwd = await realpath(lexicalCwd)
      if (isUnsafeResolvedMarketplacePath(realCwd) || !(await lstat(realCwd)).isDirectory()) {
        return null
      }
    } catch {
      return null
    }

    const withinReal = isPathWithin(realCwd, lexicalTarget)
    const withinLexical = isPathWithin(lexicalCwd, lexicalTarget)
    if (!withinReal && !withinLexical) return null

    const walkBase = withinReal ? realCwd : lexicalCwd
    const rel = path.relative(walkBase, lexicalTarget)
    const segments = rel ? rel.split(/[\\/]+/).filter(Boolean) : []
    let cursor = walkBase
    for (const segment of segments) {
      cursor = path.join(cursor, segment)
      let stepStat: Stats
      try {
        stepStat = await lstat(cursor)
      } catch {
        return null
      }
      if (stepStat.isSymbolicLink()) {
        let linkTarget: string
        try {
          linkTarget = withoutWindowsNamespacePrefix(await readlink(cursor))
        } catch {
          return null
        }
        if (!linkTarget || isUnsafeMarketplacePathInput(linkTarget)) return null
        const resolvedLink = path.isAbsolute(linkTarget)
          ? path.resolve(linkTarget)
          : path.resolve(path.dirname(cursor), linkTarget)
        if (isUnsafeResolvedMarketplacePath(resolvedLink)) return null
        if (!isPathWithin(realCwd, resolvedLink) && !isPathWithin(lexicalCwd, resolvedLink)) {
          return null
        }
      }
    }

    try {
      const realTarget = await realpath(lexicalTarget)
      if (isUnsafeResolvedMarketplacePath(realTarget) || !isPathWithin(realCwd, realTarget)) {
        return null
      }
      const stats = await lstat(realTarget)
      if (!stats.isDirectory() && !stats.isFile()) return null
      return { target: realTarget, directory: stats.isDirectory() }
    } catch {
      return null
    }
  }

  let linkStat: Stats
  try {
    linkStat = await lstat(lexicalTarget)
  } catch {
    return null
  }
  if (linkStat.isSymbolicLink()) {
    let linkTarget: string
    try {
      linkTarget = withoutWindowsNamespacePrefix(await readlink(lexicalTarget))
    } catch {
      return null
    }
    if (!linkTarget || isUnsafeMarketplacePathInput(linkTarget)) return null
    const resolvedLink = path.isAbsolute(linkTarget)
      ? path.resolve(linkTarget)
      : path.resolve(path.dirname(lexicalTarget), linkTarget)
    if (isUnsafeResolvedMarketplacePath(resolvedLink)) return null
  }

  try {
    const realTarget = await realpath(lexicalTarget)
    if (isUnsafeResolvedMarketplacePath(realTarget)) return null
    const stats = await lstat(realTarget)
    if (!stats.isDirectory() && !stats.isFile()) return null
    return {
      target: linkStat.isSymbolicLink() ? realTarget : lexicalTarget,
      directory: stats.isDirectory()
    }
  } catch {
    return null
  }
}

/**
 * The one door that hands the OS a package's own folder.
 *
 * `shell:openPath` admits only documents the app wrote inside a registered
 * project, so a skill folder or an extension file is refused there. Two kinds
 * of id reach this door: a shipped package (`local:<name>`, resolved through
 * the same scan its card was drawn from) and a managed row (`user:local:<file>`,
 * `project:<source>`, …) that Pi discovers on this machine. Both are resolved
 * here, in main; the renderer never names a path.
 */
export async function openMarketplaceFolder(
  id: string,
  options: {
    cwd?: string
    trustProject?: boolean
    open?: (target: string) => Promise<string>
    reveal?: (target: string) => void
    list?: (options: { cwd?: string; trustProject?: boolean }) => Promise<ManagedPackage[]>
    shipped?: (id: string, root?: string) => Promise<{ dir: string } | undefined>
  } = {}
): Promise<MarketplaceActionResult> {
  if (typeof id !== 'string' || !id.trim()) {
    return { ok: false, output: 'Invalid marketplace entry id.' }
  }
  const open = options.open ?? ((target: string) => shell.openPath(target))
  const shipped = options.shipped ?? findLocalPackage
  const pkg = await shipped(id)
  if (pkg) {
    if (isUnsafeMarketplacePathInput(pkg.dir) || isUnsafeResolvedMarketplacePath(path.resolve(pkg.dir))) {
      return { ok: false, output: 'The package folder could not be found.' }
    }
    return openTarget(pkg.dir, open, false)
  }

  const list = options.list ?? listManagedPackages
  const rows = await list({ cwd: options.cwd, trustProject: options.trustProject })
  const row = rows.find((entry) => entry.id === id)
  if (!row) return { ok: false, output: 'That package is not one this build ships.' }
  if (row.scope === 'project' && options.trustProject !== true) {
    return { ok: false, output: 'The package folder could not be found.' }
  }
  const rawTarget = row.scope === 'project' ? row.path : (row.path ?? row.source)
  if (!rawTarget) return { ok: false, output: 'That package does not live in a folder on this machine.' }

  const verified = await verifyOpenableTarget(rawTarget, row.scope, options.cwd, options.trustProject)
  if (!verified) {
    return { ok: false, output: 'The package folder could not be found.' }
  }
  const reveal = options.reveal ?? ((file: string) => shell.showItemInFolder(file))
  return openTarget(verified.target, open, !verified.directory, reveal)
}

/** A directory opens in the file manager; a file is revealed beside its siblings. */
async function openTarget(
  target: string,
  open: (target: string) => Promise<string>,
  revealIt: boolean,
  reveal?: (target: string) => void
): Promise<MarketplaceActionResult> {
  if (revealIt) {
    try {
      reveal?.(target)
    } catch (error) {
      return { ok: false, output: error instanceof Error ? error.message : String(error) }
    }
    return { ok: true, output: target, path: target }
  }
  let failure: string
  try {
    failure = await open(target)
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error)
  }
  if (failure) return { ok: false, output: failure }
  return { ok: true, output: target, path: target }
}
