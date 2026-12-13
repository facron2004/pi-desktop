import test from 'node:test'
import assert from 'node:assert/strict'
import {
  isValidNpmPackageName,
  normalizeRepositoryUrl,
  parseNpmPackageDetails
} from '../src/main/npm-details'

const LATEST = {
  name: 'pi-web-access',
  version: '0.48.0',
  description: 'Web search, URL fetching and more for Pi.',
  license: 'MIT',
  homepage: 'https://github.com/nicobailon/pi-web-access#readme',
  repository: {
    type: 'git',
    url: 'git+https://github.com/nicobailon/pi-web-access.git'
  },
  keywords: ['pi-package', 'pi', 'web-search', 'fetch'],
  author: { name: 'Nico Bailon', email: 'nicopreme@example.com' },
  maintainers: [{ name: 'nicopreme' }, { name: 'nicopreme' }, { name: 'earendil' }],
  engines: { node: '>=22.19.0' },
  pi: {
    extensions: ['./dist'],
    skills: ['./skills/research', { path: './skills/writing' }]
  }
}

const README = '# pi-web-access\n\nWeb search for Pi.'

test('the npm name alphabet guards the registry URL', () => {
  assert.equal(isValidNpmPackageName('pi-web-access'), true)
  assert.equal(isValidNpmPackageName('@earendil-works/pi-web'), true)
  assert.equal(isValidNpmPackageName('  pi-web-access  '), true)
  assert.equal(isValidNpmPackageName(''), false)
  assert.equal(isValidNpmPackageName('../etc/passwd'), false)
  assert.equal(isValidNpmPackageName('pi web'), false)
  assert.equal(isValidNpmPackageName('.hidden'), false)
  assert.equal(isValidNpmPackageName('_private'), false)
  assert.equal(isValidNpmPackageName('a'.repeat(215)), false)
})

test('repository spellings normalise to one https link', () => {
  assert.equal(
    normalizeRepositoryUrl('git+https://github.com/nicobailon/pi-web-access.git'),
    'https://github.com/nicobailon/pi-web-access'
  )
  assert.equal(
    normalizeRepositoryUrl({ type: 'git', url: 'git://github.com/nicobailon/pi-web-access.git' }),
    'https://github.com/nicobailon/pi-web-access'
  )
  assert.equal(
    normalizeRepositoryUrl('git@github.com:nicobailon/pi-web-access.git'),
    'https://github.com/nicobailon/pi-web-access'
  )
  assert.equal(
    normalizeRepositoryUrl('github:nicobailon/pi-web-access'),
    'https://github.com/nicobailon/pi-web-access'
  )
  assert.equal(
    normalizeRepositoryUrl('https://github.com/nicobailon/pi-web-access/tree/main/src'),
    'https://github.com/nicobailon/pi-web-access'
  )
  assert.equal(normalizeRepositoryUrl('not a url'), null)
  assert.equal(normalizeRepositoryUrl('ftp://example.com/repo'), null)
  assert.equal(normalizeRepositoryUrl(null), null)
})

test('the sheet reads npm latest, its counter and the README file', () => {
  const details = parseNpmPackageDetails('pi-web-access', LATEST, { downloads: 160_546 }, README)
  assert.ok(details)
  assert.equal(details.package, 'pi-web-access')
  assert.equal(details.version, '0.48.0')
  assert.equal(details.description, LATEST.description)
  assert.equal(details.license, 'MIT')
  assert.equal(details.homepage, 'https://github.com/nicobailon/pi-web-access#readme')
  assert.equal(details.repository, 'https://github.com/nicobailon/pi-web-access')
  assert.equal(details.npmUrl, 'https://www.npmjs.com/package/pi-web-access')
  assert.deepEqual(details.keywords, ['pi-package', 'pi', 'web-search', 'fetch'])
  assert.equal(details.author, 'Nico Bailon')
  assert.deepEqual(details.maintainers, ['nicopreme', 'earendil'])
  assert.equal(details.engines, '>=22.19.0')
  assert.equal(details.weeklyDownloads, 160_546)
  assert.equal(details.readme, README)
  assert.deepEqual(details.extensions, ['./dist'])
  assert.deepEqual(details.skills, ['./skills/research', './skills/writing'])
})

test('a README does not stand in for a manifest', () => {
  assert.equal(parseNpmPackageDetails('x', null, { downloads: 5 }, README), null)
})

test('a missing answer is null, and a meaningless one is too', () => {
  assert.equal(parseNpmPackageDetails('x', null, null, null), null)
  assert.equal(parseNpmPackageDetails('x', {}, null, null), null)
})

test('the reading is bounded', () => {
  const details = parseNpmPackageDetails(
    'x',
    {
      version: '1.0.0',
      description: 'd'.repeat(10_000),
      author: 'a'.repeat(500),
      keywords: Array.from({ length: 30 }, (_, index) => `word-${index}`.repeat(30)),
      maintainers: Array.from({ length: 20 }, (_, index) => ({ name: `person-${index}` }))
    },
    { downloads: 12 },
    'a'.repeat(30_000)
  )
  assert.ok(details)
  assert.equal(details.description?.length, 4_000)
  assert.equal(details.author?.length, 200)
  assert.equal(details.keywords.length, 16)
  assert.equal(details.keywords[0].length, 64)
  assert.equal(details.maintainers.length, 6)
  assert.equal(details.readme?.length, 24_000)
})

test('a bad downloads answer is unknown, not zero', () => {
  const details = parseNpmPackageDetails('x', { version: '1.0.0' }, { downloads: 'nope' })
  assert.ok(details)
  assert.equal(details.weeklyDownloads, null)
})

test('an author string keeps the name, not the contact block', () => {
  const details = parseNpmPackageDetails('x', {
    version: '1.0.0',
    author: 'Nico Bailon <nico@example.com> (https://example.com)'
  })
  assert.equal(details?.author, 'Nico Bailon')
})

test('a homepage the sheet can open is a web address, nothing else', () => {
  const safe = parseNpmPackageDetails('x', {
    version: '1.0.0',
    homepage: 'https://example.com/project'
  })
  assert.equal(safe?.homepage, 'https://example.com/project')
  const unsafe = parseNpmPackageDetails('x', {
    version: '1.0.0',
    homepage: 'javascript:alert(1)'
  })
  assert.equal(unsafe?.homepage, null)
})
