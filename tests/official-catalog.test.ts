import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { installSourceKind } from '../src/main/marketplace'
import {
  OFFICIAL_LISTINGS,
  findOfficialListing,
  officialIconUrl,
  officialMarketplaceEntries
} from '../src/shared/official-catalog'

test('the curated shelf is a closed list with icons, both languages and a real install source', () => {
  const ids = new Set<string>()
  assert.ok(OFFICIAL_LISTINGS.length >= 5 && OFFICIAL_LISTINGS.length <= 56)
  for (const listing of OFFICIAL_LISTINGS) {
    assert.match(listing.id, /^official:[a-z0-9-]+$/)
    assert.equal(ids.has(listing.id), false, listing.id)
    ids.add(listing.id)
    assert.ok(listing.description.trim().length > 20, listing.id)
    assert.match(listing.annotation, /[\u4e00-\u9fff]/, listing.id)
    assert.equal(findOfficialListing(listing.id)?.install, listing.install)
    assert.ok(installSourceKind(listing.install), `${listing.id} install ${listing.install}`)
    const icon = officialIconUrl(listing.id)
    assert.ok(icon?.startsWith('data:image/svg+xml;base64,'), listing.id)
    assert.match(listing.note, /Pi Desktop/)
  }
  const cards = officialMarketplaceEntries()
  assert.equal(cards.length, OFFICIAL_LISTINGS.length)
  assert.ok(cards.some((entry) => entry.kind === 'plugin'))
  assert.ok(cards.some((entry) => entry.kind === 'skill'))
  assert.ok(cards.every((entry) => entry.source === 'official' && entry.official === false && entry.icon))
})

test('every shipped plugin has an English description, a Chinese annotation and an icon', () => {
  const root = path.resolve('plugins')
  const folders = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory())
  assert.ok(folders.length >= 8)
  for (const folder of folders) {
    const manifest = JSON.parse(readFileSync(path.join(root, folder.name, 'package.json'), 'utf8')) as {
      description?: string
      pi?: { annotation?: string; icon?: string }
    }
    assert.match(manifest.description ?? '', /[A-Za-z]/, folder.name)
    assert.match(manifest.pi?.annotation ?? '', /[\u4e00-\u9fff]/, folder.name)
    assert.equal(manifest.pi?.icon, './icon.svg', folder.name)
    const icon = readFileSync(path.join(root, folder.name, 'icon.svg'), 'utf8')
    assert.match(icon, /<svg[\s>]/, folder.name)
  }
})
