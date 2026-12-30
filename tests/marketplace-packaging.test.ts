import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

// The suite is bundled into a temporary folder, so the repository is the
// process's working directory, the way every other source-reading suite reads it.
const read = (file: string): string => readFileSync(path.resolve(process.cwd(), file), 'utf8')

test('a card carries the version and its own repository door', () => {
  const marketplace = read('src/renderer/src/components/Marketplace.tsx')
  assert.match(marketplace, /marketplace-card__version/)
  assert.match(marketplace, /onOpenRepo\(entry\)/)
  assert.match(marketplace, /className="marketplace-card__repo"/)
  assert.match(marketplace, /entry\.repo \? \(/)
})

test('the mark falls back from the owner to the npm scope to the initial tile', () => {
  const marketplace = read('src/renderer/src/components/Marketplace.tsx')
  assert.match(marketplace, /function scopeOwner\(/)
  assert.match(marketplace, /const owner = repoOwner \|\| scopeOwner\(entry\)/)
  assert.match(marketplace, /hsl\(/)
  const css = read('src/renderer/src/styles/marketplace.css')
  assert.match(css, /\.marketplace-card__avatar\[data-loaded='true'\]/)
})

test('the details sheet reads npm once per open and renders what it declares', () => {
  const marketplace = read('src/renderer/src/components/Marketplace.tsx')
  assert.match(marketplace, /window\.pi\?\.marketplace\?\.piPackageDetails/)
  assert.match(marketplace, /readCachedDetails\(npmPackage\)/)
  assert.match(marketplace, /rememberDetails\(value\)/)
  assert.match(marketplace, /const readme = details\?\.readme \?\? entry\.readme \?\? null/)
  assert.match(marketplace, /readmeExcerpt\(readme\)/)
  assert.match(
    marketplace,
    /const declaredExtensions = details\?\.extensions \?\? entry\.declares\?\.extensions \?\? \[\]/
  )
  assert.match(
    marketplace,
    /const declaredSkills = details\?\.skills \?\? entry\.declares\?\.skills \?\? \[\]/
  )
  assert.match(marketplace, /insideNames\(declaredExtensions, 12\)/)
  assert.match(marketplace, /insideNames\(declaredSkills, 12\)/)
  // A local package has no npm document: its declarations and README are read
  // from the folder the scan already visited, and the folder is its own door.
  assert.match(marketplace, /Open the package folder/)
  assert.match(marketplace, /onOpenFolder=\{openPackageFolder\}/)
  assert.match(marketplace, /detailKeywords\(details\?\.keywords/)
  assert.match(marketplace, /<Markdown stripHtml>\{excerpt\.text\}<\/Markdown>/)
  assert.match(marketplace, /marketplace-detail__readme-body[\s\S]{0,160}role="region"/)
  assert.match(marketplace, /marketplace-detail__readme-body[\s\S]{0,200}tabIndex=\{0\}/)
  assert.match(marketplace, /Could not load package details\./)
})

test('the main process validates the name, bounds the reading and caches it', () => {
  const main = read('src/main/npm-details.ts')
  assert.match(main, /export function isValidNpmPackageName/)
  assert.match(main, /export function normalizeRepositoryUrl/)
  assert.match(main, /export function parseNpmPackageDetails/)
  assert.match(main, /MAX_README_CHARS = 24_000/)
  assert.match(main, /MAX_README_BYTES/)
  assert.match(main, /cdn\.jsdelivr\.net\/npm/)
  assert.match(main, /configureNpmDetailsCache/)
  assert.match(main, /marketplace-details\.json|writeChain/)
  const ipc = read('src/main/ipc.ts')
  assert.match(ipc, /marketplace:piPackageDetails/)
  assert.match(ipc, /configureNpmDetailsCache\(path\.join\(app\.getPath\('userData'\), 'marketplace-details\.json'\)\)/)
  const types = read('src/shared/types.ts')
  assert.match(types, /piPackageDetails\(name: string\): Promise<MarketplacePackageDetails \| null>/)
  const preload = read('src/preload/index.ts')
  assert.match(preload, /ipcRenderer\.invoke\('marketplace:piPackageDetails', name\)/)
})

test('a superseded append cannot leave the footer loading', () => {
  const marketplace = read('src/renderer/src/components/Marketplace.tsx')
  // Two requests can overlap: an append, then a search that supersedes it. The
  // search clears the footer itself when it starts — its results replace the
  // append's, so the footer must not keep saying "Loading…" — and the request
  // that lost the race must not clear it for the one that won, or a newer
  // append's spinner disappears under it.
  assert.match(marketplace, /if \(append\) setLoadingMore\(true\)\s*else \{[\s\S]{0,260}?setLoadingMore\(false\)/)
  assert.match(
    marketplace,
    /finally \{\s*if \(append && seq === requestSeq\.current\) setLoadingMore\(false\)/
  )
  assert.doesNotMatch(
    marketplace,
    /if \(append\) setLoadingMore\(false\)/,
    'a superseded append clears the footer the newer request owns'
  )
})

test('the catalog reads a repository only from an exact two-segment link', () => {
  const catalog = read('src/main/pi-catalog.ts')
  assert.match(catalog, /function repositoryOf/)
  assert.match(catalog, /for \(const match of block\.matchAll/)
  assert.match(catalog, /if \(!repo\) continue/)
  assert.match(catalog, /function versionOf/)
  assert.match(catalog, /package-version=/)
})
