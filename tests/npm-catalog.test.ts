import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { isValidNpmPackageName } from '../src/shared/marketplace'
import {
  configureNpmCatalogCache,
  entryFromIndexRow,
  fetchNpmCatalog,
  flushNpmCatalogCacheForTests,
  normalizeIndexDocument,
  queryCatalog,
  resetNpmCatalogForTests
} from '../src/main/npm-catalog'

/** One row in the shape the npm-derived index publishes. */
function row(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'pi-web-access',
    description: 'Web search, URL fetching and more for Pi.',
    author: null,
    types: ['extension'],
    categories: ['web'],
    npmUrl: 'https://www.npmjs.com/package/pi-web-access',
    repoUrl: 'https://github.com/nicobailon/pi-web-access',
    repoOwner: 'nicobailon',
    repoName: 'pi-web-access',
    version: '0.48.0',
    publishedAt: '2026-11-15T19:02:00.512Z',
    downloadsMonth: 1328209,
    stars: 120,
    lastPush: '2026-12-01T00:00:00Z',
    install: 'pi install npm:pi-web-access',
    ...over
  }
}

test('an index row becomes one installable catalog entry', () => {
  const entry = entryFromIndexRow(row())
  assert.ok(entry)
  assert.equal(entry.id, 'pi-web-access')
  assert.equal(entry.kind, 'plugin')
  assert.equal(entry.name, 'pi-web-access')
  assert.equal(entry.repo, 'nicobailon/pi-web-access')
  assert.equal(entry.url, 'https://www.npmjs.com/package/pi-web-access')
  assert.equal(entry.install, 'npm:pi-web-access')
  assert.equal(entry.npmPackage, 'pi-web-access')
  assert.equal(entry.downloads, 1328209)
  assert.equal(entry.author, 'nicobailon')
  assert.equal(entry.version, '0.48.0')
  assert.equal(entry.updatedAt, '2026-12-01T00:00:00.000Z')
  assert.equal(entry.source, 'pi')
  assert.deepEqual(entry.tags, ['extension'])
})

test('a package name that npm could not install is not drawn', () => {
  assert.equal(entryFromIndexRow(row({ name: 'not a package' })), null)
  assert.equal(entryFromIndexRow(row({ name: '../escape' })), null)
  assert.equal(entryFromIndexRow(null), null)
  assert.equal(isValidNpmPackageName('@scope/pi-tools'), true)
  assert.equal(isValidNpmPackageName('pi-tools@1.0.0'), false)
})

test('a skill-only package is a skill, and a mixed package belongs to both tabs', () => {
  const onlySkill = entryFromIndexRow(row({ name: 'pi-skill', types: ['skill'] }))
  const mixed = entryFromIndexRow(row({ name: 'pi-both', types: ['skill', 'extension'] }))
  assert.ok(onlySkill && mixed)
  assert.equal(onlySkill.kind, 'skill')
  assert.equal(mixed.kind, 'plugin')
  assert.deepEqual(mixed.tags, ['skill', 'extension'])

  const skills = queryCatalog([onlySkill, mixed], { kind: 'skill' })
  assert.deepEqual(
    skills.entries.map((entry) => entry.id),
    ['pi-both', 'pi-skill']
  )
  // The tab's copy wears the tab's kind; a mixed package used from the Skills
  // tab is a skill there.
  assert.equal(skills.entries[0].kind, 'skill')
  const plugins = queryCatalog([onlySkill, mixed], { kind: 'plugin' })
  assert.deepEqual(
    plugins.entries.map((entry) => entry.id),
    ['pi-both']
  )
  assert.equal(plugins.entries[0].kind, 'plugin')
})

test('the index is deduped by name and rows without a package are skipped', () => {
  const entries = normalizeIndexDocument({
    packages: [row(), row({ description: 'second copy' }), row({ name: 'Bad Name' })]
  })
  assert.equal(entries.length, 1)
  assert.equal(entries[0].description, 'Web search, URL fetching and more for Pi.')
  assert.throws(
    () => normalizeIndexDocument({ entries: [] }),
    /unexpected document/
  )
  assert.throws(
    () => normalizeIndexDocument({ packages: [] }),
    /listed no packages/
  )
})

test('search matches every word across name, description, repo and topics', () => {
  const web = entryFromIndexRow(row())
  const local = entryFromIndexRow(
    row({ name: 'pi-offline', description: 'An offline note taker.', repoOwner: 'localdev', repoName: 'pi-offline', categories: ['notes'], types: ['extension'] })
  )
  assert.ok(web && local)
  const byDescription = queryCatalog([web, local], { query: 'web search' })
  assert.deepEqual(byDescription.entries.map((entry) => entry.id), ['pi-web-access'])
  const byRepo = queryCatalog([web, local], { query: 'localdev' })
  assert.deepEqual(byRepo.entries.map((entry) => entry.id), ['pi-offline'])
  const byTopic = queryCatalog([web, local], { query: 'notes' })
  assert.deepEqual(byTopic.entries.map((entry) => entry.id), ['pi-offline'])
  const none = queryCatalog([web, local], { query: 'nothing-matches' })
  assert.equal(none.total, 0)
})

test('sorting and paging run over the whole filtered index', () => {
  const entries = [
    entryFromIndexRow(row({ name: 'a-package', downloadsMonth: 10, lastPush: '2026-12-01T00:00:00Z' })),
    entryFromIndexRow(row({ name: 'b-package', downloadsMonth: 30, lastPush: '2026-12-03T00:00:00Z' })),
    entryFromIndexRow(row({ name: 'c-package', downloadsMonth: 20, lastPush: '2026-12-02T00:00:00Z' }))
  ].filter((entry): entry is NonNullable<typeof entry> => Boolean(entry))
  assert.deepEqual(
    queryCatalog(entries, {}).entries.map((entry) => entry.id),
    ['b-package', 'c-package', 'a-package']
  )
  assert.deepEqual(
    queryCatalog(entries, { sort: 'name' }).entries.map((entry) => entry.id),
    ['a-package', 'b-package', 'c-package']
  )
  assert.deepEqual(
    queryCatalog(entries, { sort: 'updated' }).entries.map((entry) => entry.id),
    ['b-package', 'c-package', 'a-package']
  )
})

test('the page size is 50 and a later page keeps the filtered total', () => {
  const entries = Array.from({ length: 120 }, (_, index) =>
    entryFromIndexRow(
      row({ name: `pi-package-${index}`, downloadsMonth: 1000 - index })
    )
  ).filter((entry): entry is NonNullable<typeof entry> => Boolean(entry))
  const first = queryCatalog(entries, { page: 1 })
  assert.equal(first.entries.length, 50)
  assert.equal(first.total, 120)
  assert.equal(first.pageSize, 50)
  assert.equal(first.entries[0].id, 'pi-package-0')
  const last = queryCatalog(entries, { page: 3 })
  assert.equal(last.entries.length, 20)
  assert.equal(queryCatalog(entries, { page: 9 }).entries.length, 0)
})

test('the index is fetched once, revalidated on force, and kept when a refresh fails', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-npm-catalog-'))
  const originalFetch = globalThis.fetch
  t.after(() => {
    globalThis.fetch = originalFetch
    configureNpmCatalogCache(null)
    resetNpmCatalogForTests()
    rmSync(dir, { recursive: true, force: true })
  })
  configureNpmCatalogCache(path.join(dir, 'npm-catalog.json'))
  resetNpmCatalogForTests()

  let calls = 0
  globalThis.fetch = (async () => {
    calls += 1
    return new Response(JSON.stringify({ packages: [row()] }), {
      status: 200,
      headers: { etag: 'W/"1"' }
    })
  }) as typeof fetch

  const first = await fetchNpmCatalog({})
  assert.equal(first.entries.length, 1)
  const cached = await fetchNpmCatalog({})
  assert.equal(cached.entries.length, 1)
  assert.equal(calls, 1)

  await fetchNpmCatalog({ force: true })
  assert.equal(calls, 2)

  // A conditional answer moves the kept copy forward without re-downloading.
  let conditional: string | null = null
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    calls += 1
    conditional = (init?.headers as Record<string, string>)['If-None-Match'] ?? null
    return new Response(null, { status: 304 })
  }) as typeof fetch
  await fetchNpmCatalog({ force: true })
  assert.equal(conditional, 'W/"1"')
  assert.equal(calls, 3)

  // A failed refresh still answers from the kept index.
  globalThis.fetch = (async () => {
    calls += 1
    throw new Error('offline')
  }) as typeof fetch
  const kept = await fetchNpmCatalog({ force: true })
  assert.equal(kept.entries.length, 1)
  assert.equal(calls, 4)

  // The disk copy is the warm start of the next process.
  await flushNpmCatalogCacheForTests()
  assert.equal(existsSync(path.join(dir, 'npm-catalog.json')), true)
  resetNpmCatalogForTests()
  const restored = await fetchNpmCatalog({})
  assert.equal(restored.entries.length, 1)
  assert.equal(calls, 4)
})

test('a cold index with no network is the one failure a query reports', async (t) => {
  const originalFetch = globalThis.fetch
  t.after(() => {
    globalThis.fetch = originalFetch
    configureNpmCatalogCache(null)
    resetNpmCatalogForTests()
  })
  configureNpmCatalogCache(null)
  resetNpmCatalogForTests()
  globalThis.fetch = (async () => {
    throw new Error('offline')
  }) as typeof fetch
  await assert.rejects(() => fetchNpmCatalog({}), /could not be reached/)
})
test('queryCatalog caches per-kind sorted views and search haystacks without changing results', () => {
  const entries = normalizeIndexDocument({
    packages: [
      {
        name: 'pi-zebra',
        types: ['extension'],
        downloadsMonth: 20,
        stars: 5,
        lastPush: '2026-06-01T00:00:00Z',
        description: 'MCP helper for git'
      },
      {
        name: 'pi-alpha',
        types: ['extension', 'skill'],
        downloadsMonth: 20,
        stars: 12,
        lastPush: '2026-09-15T00:00:00Z',
        description: 'Git workflow tools'
      },
      {
        name: 'pi-middle',
        types: ['extension'],
        downloadsMonth: 100,
        stars: 1,
        lastPush: '2026-09-15T00:00:00Z',
        description: 'Fast MCP client'
      }
    ]
  })

  // Repeated queries across sorts and multi-token search preserve exact order.
  assert.deepEqual(
    queryCatalog(entries, { kind: 'plugin', sort: 'updated' }).entries.map((e) => e.id),
    ['pi-alpha', 'pi-middle', 'pi-zebra']
  )
  assert.deepEqual(
    queryCatalog(entries, { kind: 'plugin', sort: 'updated', query: 'mcp' }).entries.map((e) => e.id),
    ['pi-middle', 'pi-zebra']
  )
  assert.deepEqual(
    queryCatalog(entries, { kind: 'plugin', sort: 'downloads', query: 'git' }).entries.map((e) => e.id),
    ['pi-alpha', 'pi-zebra']
  )
  assert.deepEqual(
    queryCatalog(entries, { kind: 'skill', sort: 'name' }).entries.map((e) => e.id),
    ['pi-alpha']
  )

  // Length mutation on the same array invalidates the cached view.
  entries.push({
    ...entries[0],
    id: 'pi-newest',
    name: 'pi-newest',
    updatedAt: '2027-01-01T00:00:00.000Z',
    description: 'Fresh MCP extension'
  })
  assert.deepEqual(
    queryCatalog(entries, { kind: 'plugin', sort: 'updated', query: 'mcp' }).entries.map((e) => e.id),
    ['pi-newest', 'pi-middle', 'pi-zebra']
  )
})
