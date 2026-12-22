#!/usr/bin/env node
/**
 * Publish the packages in `plugins/` to the registry their manifests declare.
 *
 * Each package carries `publishConfig.registry` (GitHub Packages) and
 * `publishConfig.access: public`, and the shop's local shelf installs the same
 * packages from that registry (falling back to the shipped folder when it is
 * unavailable), so a release is one command after `npm login` against it:
 *
 *   node scripts/publish-plugins.mjs --dry-run
 *   node scripts/publish-plugins.mjs
 *
 * A version that is already on the registry is skipped, so re-running after a
 * partial release is safe. A package that is not scoped to `@facron2004/` is
 * refused instead of being published under an unexpected name.
 */
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginsRoot = path.resolve(here, '..', 'plugins')
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const dryRun = process.argv.includes('--dry-run')
const windowsShell = process.platform === 'win32'

function npmRun(args, cwd) {
  return spawnSync(npm, args, {
    cwd,
    shell: windowsShell,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  })
}

const who = npmRun(['whoami'])
if (who.status !== 0 || !who.stdout.trim()) {
  console.error(who.stderr.trim() || 'npm is not logged in.')
  console.error('Run `npm login` first, then run this script again.')
  process.exit(1)
}
const account = who.stdout.trim()
console.log(`Publishing as ${account}${dryRun ? ' (dry run)' : ''}`)

const folders = readdirSync(pluginsRoot, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort()

let published = 0
for (const folder of folders) {
  const dir = path.join(pluginsRoot, folder)
  let manifest
  try {
    manifest = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'))
  } catch {
    continue
  }
  if (!manifest.name || !manifest.version) continue
  if (!manifest.name.startsWith('@facron2004/')) {
    console.error(`Refusing ${manifest.name}: expected an @facron2004/… package name.`)
    process.exit(1)
  }

  const registry = manifest.publishConfig && manifest.publishConfig.registry
  const existing = npmRun(
    ['view', `${manifest.name}@${manifest.version}`, 'version', ...(registry ? ['--registry', registry] : [])],
    dir
  )
  if (existing.status === 0 && existing.stdout.trim() === manifest.version) {
    console.log(`- ${manifest.name}@${manifest.version} is already published; skipped.`)
    continue
  }

  console.log(`\n▶ ${manifest.name}@${manifest.version}`)
  const result = spawnSync(
    npm,
    ['publish', '--access', 'public', ...(dryRun ? ['--dry-run'] : [])],
    { cwd: dir, shell: windowsShell, stdio: 'inherit' }
  )
  if (result.status !== 0) {
    console.error(`\nFailed to publish ${manifest.name}. Nothing after it was attempted.`)
    process.exit(result.status ?? 1)
  }
  published += 1
}

console.log(`\n${dryRun ? 'Dry run complete' : 'Published'} ${published} package${published === 1 ? '' : 's'}.`)
