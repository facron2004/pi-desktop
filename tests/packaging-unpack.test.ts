import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { builtinModules } from 'node:module'
import path from 'node:path'

/**
 * Pi runs as a plain Node child process — `locate.ts` launches
 * `app.asar.unpacked/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js`
 * — and a child process cannot see inside `app.asar`: only real files resolve.
 * A module the bundle imports while it runs that stayed in the archive
 * therefore resolves to nothing, and Pi does not fail loudly. That is how an
 * attached screenshot became "[Image omitted: could not be resized below the
 * inline image size limit.]" in a released build: photon-node was in the
 * archive, `loadPhoton()` answered null, and the picture was dropped without a
 * word about why.
 *
 * The two definitions that have to agree are the bundle's own runtime imports
 * and `asarUnpack` in electron-builder.yml, so this suite reads both rather
 * than restating a list that can drift.
 */

const PI_BUNDLE = path.join(
  'node_modules',
  '@earendil-works',
  'pi-coding-agent',
  'dist',
  'bundle'
)
const BUILTINS = new Set(builtinModules)

/**
 * The scripts of the CLI bundle, wherever the bundler nested them.
 *
 * The bundle is the entry the app launches (`dist/bundle/cli.js`), not the
 * unbundled `dist/index.js` route the standalone `pi` package publishes.
 */
function bundleScripts(dir: string, into: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) bundleScripts(full, into)
    else if (entry.name.endsWith('.js')) into.push(full)
  }
  return into
}

/** The package a bare specifier names, subpaths dropped. */
function packageOf(specifier: string): string {
  const [first, second] = specifier.split('/')
  return first.startsWith('@') ? `${first}/${second}` : first
}

/**
 * Every package the bundle imports at runtime.
 *
 * A dynamic `import()` is resolved against the filesystem when the code runs,
 * so it is the class of import the archive breaks. Static imports were
 * resolved when the bundle was built (the chunks that ship carry their
 * dependencies inline), and a Node builtin is never on disk.
 */
function runtimeImports(): string[] {
  const found = new Set<string>()
  for (const file of bundleScripts(PI_BUNDLE)) {
    const text = readFileSync(file, 'utf8')
    for (const match of text.matchAll(/\b(?:import|require)\(\s*["']([^"']+)["']\s*\)/g)) {
      const specifier = match[1]
      if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('#')) {
        continue
      }
      if (BUILTINS.has(specifier.replace(/^node:/, ''))) continue
      found.add(packageOf(specifier))
    }
  }
  return [...found].sort()
}

/** The folders `asarUnpack` copies out of the archive, as module paths. */
function unpackedFolders(): string[] {
  const lines = readFileSync('electron-builder.yml', 'utf8').split(/\r?\n/)
  const start = lines.findIndex((line) => line.trim() === 'asarUnpack:')
  assert.ok(start >= 0, 'electron-builder.yml has no asarUnpack list')
  const folders: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break
    const entry = line.match(/^\s+-\s+(\S+)\s*$/)
    if (!entry) continue
    folders.push(entry[1].replace(/\/\*\*\/\*$/, '').replace(/\/\*$/, ''))
  }
  return folders
}

const installed = (folder: string): boolean => existsSync(path.join(folder, 'package.json'))

test('a module the CLI imports at runtime is unpacked from the archive', () => {
  assert.ok(existsSync(PI_BUNDLE), `the Pi CLI is not installed at ${PI_BUNDLE}`)
  const unpacked = unpackedFolders()
  const missing = runtimeImports()
    .map((pkg) => path.posix.join('node_modules', pkg))
    .filter((folder) => installed(folder))
    .filter((folder) => !unpacked.includes(folder))
  assert.deepEqual(
    missing,
    [],
    'these modules are imported at runtime but left inside app.asar, where the Pi child process cannot see them'
  )
})

test('photon-node, the image resizer, is unpacked', () => {
  // The regression this suite was written for. Without it every attachment is
  // answered with the "could not be resized" omission instead of a picture.
  assert.ok(unpackedFolders().includes('node_modules/@silvia-odwyer/photon-node'))
})

test('every unpacked folder exists in the installed dependencies', () => {
  // A glob left behind by a dependency that was renamed or dropped is not an
  // unpack — the build copies nothing and the runtime import stops resolving.
  assert.deepEqual(
    unpackedFolders().filter((folder) => !existsSync(folder)),
    []
  )
})
