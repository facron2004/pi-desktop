import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { installSourceKind } from '../src/main/marketplace'
import {
  MIN_CURATED_STARS,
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
    assert.ok(
      Number.isFinite(listing.stars) && listing.stars >= MIN_CURATED_STARS,
      `${listing.id} (${listing.repo}) is below the ${MIN_CURATED_STARS}-star floor`
    )
    assert.ok(Number.isFinite(listing.forks) && listing.forks >= 0, `${listing.id} forks`)
    assert.equal(listing.url, `https://github.com/${listing.repo}`)
    assert.match(listing.updatedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/, listing.id)
    assert.ok(
      Date.parse(listing.updatedAt) <= Date.parse('2027-01-02T00:00:00Z'),
      `${listing.id} updatedAt is not later than the snapshot`
    )
  }
  const cards = officialMarketplaceEntries()
  assert.equal(cards.length, OFFICIAL_LISTINGS.length)
  assert.deepEqual(
    cards.map((entry) => [entry.stars, entry.forks, entry.updatedAt]),
    OFFICIAL_LISTINGS.map((listing) => [listing.stars, listing.forks, listing.updatedAt])
  )
  assert.ok(cards.some((entry) => entry.kind === 'plugin'))
  assert.ok(cards.some((entry) => entry.kind === 'skill'))
  assert.ok(cards.every((entry) => entry.source === 'official' && entry.official === false && entry.icon))
  assert.ok(
    cards.every((entry) => entry.stars >= MIN_CURATED_STARS),
    'curated cards carry their real GitHub stars, not a zero placeholder'
  )
  for (let index = 1; index < cards.length; index += 1) {
    assert.ok(
      cards[index - 1].stars >= cards[index].stars,
      `curated cards are ordered by stars: ${cards[index - 1].id} before ${cards[index].id}`
    )
  }
})

test('the curated shelf pins the star snapshot, the repository push dates and the declared contents', () => {
  assert.equal(MIN_CURATED_STARS, 100)
  const pinned: [string, number][] = [
    ['official:matt-pocock-skills', 363834],
    ['official:superpowers', 346649],
    ['official:anthropic-skills', 214108],
    ['official:pi-lens', 573]
  ]
  for (const [id, stars] of pinned) {
    assert.equal(findOfficialListing(id)?.stars, stars, `${id} star snapshot`)
  }
  assert.equal(findOfficialListing('official:superpowers')?.updatedAt, '2027-01-01T00:50:39Z')
  assert.equal(findOfficialListing('official:pi-lens')?.updatedAt, '2027-01-01T06:46:20Z')
  assert.equal(findOfficialListing('official:superpowers')?.declares?.skills.includes('test-driven-development'), true)
  assert.equal(findOfficialListing('official:superpowers-zh')?.declares?.skills.includes('chinese-code-review'), true)
  assert.equal(findOfficialListing('official:mitsupi')?.declares?.skills.includes('mermaid'), true)
  assert.equal(findOfficialListing('official:pi-skills')?.declares?.skills.includes('brave-search'), true)
  assert.equal(
    findOfficialListing('official:vercel-agent-skills')?.declares?.skills.includes('vercel-react-best-practices'),
    true
  )
  assert.equal(findOfficialListing('official:bigpowers')?.declares?.skills.includes('using-bigpowers'), true)
})

test('curated cards show stars, the sheet shows stars and forks, and locals do not inherit a star reading', () => {
  const source = readFileSync(path.resolve('src/renderer/src/components/Marketplace.tsx'), 'utf8')
  assert.match(source, /entry\.source === 'local' \? null : entry\.source === 'pi' \? \(/)
  assert.match(source, /\) : entry\.stars > 0 \? \(/)
  assert.doesNotMatch(source, /entry\.source === 'local' \|\| entry\.source === 'official' \? null/)
  assert.match(
    source,
    /entry\.source === 'pi'\s*\? \[\{ label: t\('Downloads per month'\), value: formatDownloads\(entry\.downloads \?\? 0\) \}\]/
  )
  assert.match(
    source,
    /\{ label: t\('Stars'\), value: String\(entry\.stars\) \},\s*\{ label: t\('Forks'\), value: String\(entry\.forks\) \}/
  )
  assert.doesNotMatch(source, /entry\.source === 'official'\s*\?\s*\[\]/)
  for (const entry of officialMarketplaceEntries()) {
    assert.ok(entry.stars >= MIN_CURATED_STARS)
    assert.ok(entry.forks > 0)
  }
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
