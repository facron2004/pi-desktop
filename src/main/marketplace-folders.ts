import { lstat } from 'node:fs/promises'
import { shell } from 'electron'
import type { ManagedPackage, MarketplaceActionResult } from '@shared/marketplace'
import { findLocalPackage } from './local-packages'
import { listManagedPackages } from './marketplace'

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
    open?: (target: string) => Promise<string>
    reveal?: (target: string) => void
    list?: (options: { cwd?: string }) => Promise<ManagedPackage[]>
    shipped?: (id: string, root?: string) => Promise<{ dir: string } | undefined>
  } = {}
): Promise<MarketplaceActionResult> {
  if (typeof id !== 'string' || !id.trim()) {
    return { ok: false, output: 'Invalid marketplace entry id.' }
  }
  const open = options.open ?? ((target: string) => shell.openPath(target))
  const shipped = options.shipped ?? findLocalPackage
  const pkg = await shipped(id)
  if (pkg) return openTarget(pkg.dir, open, false)

  const list = options.list ?? listManagedPackages
  const rows = await list({ cwd: options.cwd })
  const row = rows.find((entry) => entry.id === id)
  if (!row) return { ok: false, output: 'That package is not one this build ships.' }
  const target = row.path ?? row.source
  if (!target) return { ok: false, output: 'That package does not live in a folder on this machine.' }
  let directory: boolean
  try {
    directory = (await lstat(target)).isDirectory()
  } catch {
    return { ok: false, output: 'The package folder could not be found.' }
  }
  const reveal = options.reveal ?? ((file: string) => shell.showItemInFolder(file))
  return openTarget(target, open, !directory, reveal)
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
