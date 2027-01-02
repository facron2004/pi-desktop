import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import {
  filterMarketplaceEntries,
  formatStarCount,
  marketplaceCategories,
  marketplaceEntryKeys,
  type MarketplaceEntry,
  type MarketplaceSnapshot
} from '../src/shared/marketplace'
import {
  installGitRepository,
  installMarketplaceEntry,
  installNpmPackage,
  installSourceKind,
  listInstalledMarketplaceIds,
  listManagedPackages,
  listMarketplace,
  MARKETPLACE_CACHE_FILE,
  mergeMarketplaceSnapshot,
  normaliseGitRepository,
  normaliseInstalledSource,
  MAX_MARKETPLACE_RESPONSE_BYTES,
  resolveSkillInstallTarget,
  refreshMarketplace,
  removePackage,
  setPackageEnabled,
  createResource,
  getManagedPackageStats,
  invalidateManagedPackages
} from '../src/main/marketplace'
import { openMarketplaceFolder } from '../src/main/marketplace-folders'
import { MARKETPLACE_SNAPSHOT } from '../src/shared/marketplace-data'

function entry(overrides: Partial<MarketplaceEntry> = {}): MarketplaceEntry {
  return {
    id: 'owner/repo',
    kind: 'plugin',
    name: 'repo',
    repo: 'owner/repo',
    url: 'https://github.com/owner/repo',
    description: 'A Pi extension',
    stars: 100,
    forks: 10,
    language: 'TypeScript',
    topics: ['pi-extension'],
    license: 'MIT',
    updatedAt: '2026-01-01T00:00:00.000Z',
    install: 'npm:repo',
    npmPackage: 'repo',
    official: false,
    category: '效率',
    tags: ['extension'],
    ...overrides
  }
}

const entries: MarketplaceEntry[] = [
  entry({ id: 'a/one', name: 'Alpha', stars: 500, category: '上下文', updatedAt: '2026-03-01T00:00:00.000Z', tags: ['memory'] }),
  entry({ id: 'b/two', name: 'Beta', stars: 1200, category: '多代理', updatedAt: '2026-01-01T00:00:00.000Z', description: 'Workflow wizard' }),
  entry({ id: 'c/three', name: 'Gamma', stars: 80, category: '上下文', topics: ['pi-skill'], kind: 'skill' }),
  entry({ id: 'd/four', name: 'Delta', stars: 300, category: 'MCP', kind: 'skill', tags: ['mcp'] })
]

describe('filterMarketplaceEntries', () => {
  it('splits plugins and skills', () => {
    assert.deepEqual(
      filterMarketplaceEntries(entries, { kind: 'plugin' }).map((item) => item.name),
      ['Beta', 'Alpha']
    )
    assert.deepEqual(
      filterMarketplaceEntries(entries, { kind: 'skill' }).map((item) => item.name),
      ['Delta', 'Gamma']
    )
  })

  it('filters by stars and category', () => {
    assert.deepEqual(
      filterMarketplaceEntries(entries, { kind: 'plugin', minStars: 200 }).map((item) => item.name),
      ['Beta', 'Alpha']
    )
    assert.deepEqual(
      filterMarketplaceEntries(entries, { kind: 'plugin', category: '上下文' }).map((item) => item.name),
      ['Alpha']
    )
  })

  it('matches name, repo, description, tags and topics without case sensitivity', () => {
    assert.deepEqual(
      filterMarketplaceEntries(entries, { kind: 'plugin', query: 'ALPHA' }).map((item) => item.name),
      ['Alpha']
    )
    assert.deepEqual(
      filterMarketplaceEntries(entries, { kind: 'plugin', query: 'workflow' }).map((item) => item.name),
      ['Beta']
    )
    assert.deepEqual(
      filterMarketplaceEntries(entries, { kind: 'plugin', query: 'memory' }).map((item) => item.name),
      ['Alpha']
    )
    assert.deepEqual(
      filterMarketplaceEntries(entries, { kind: 'skill', query: 'pi-skill' }).map((item) => item.name),
      ['Gamma']
    )
  })

  it('sorts by stars, updated date and name', () => {
    assert.deepEqual(
      filterMarketplaceEntries(entries, { kind: 'plugin', sort: 'stars' }).map((item) => item.name),
      ['Beta', 'Alpha']
    )
    assert.deepEqual(
      filterMarketplaceEntries(entries, { kind: 'plugin', sort: 'updated' }).map((item) => item.name),
      ['Alpha', 'Beta']
    )
    assert.deepEqual(
      filterMarketplaceEntries(entries, { kind: 'plugin', sort: 'name' }).map((item) => item.name),
      ['Alpha', 'Beta']
    )
  })
})

describe('marketplaceCategories', () => {
  it('keeps a stable display order and drops empty categories', () => {
    assert.deepEqual(marketplaceCategories(entries, 'plugin'), ['全部', '上下文', '多代理'])
    assert.deepEqual(marketplaceCategories(entries, 'skill'), ['全部', '上下文', 'MCP'])
  })

  it('keeps a category the preferred order does not know yet', () => {
    const live = [
      ...entries,
      entry({ id: 'live/one', name: 'one', category: '桥接' }),
      entry({ id: 'live/two', name: 'two', category: '桥接' }),
      entry({ id: 'live/three', name: 'three', category: '新领域' })
    ]
    // Unknown categories follow the shop's own vocabulary, the busiest first,
    // so a live catalog's naming cannot hide packages behind no chip at all.
    assert.deepEqual(marketplaceCategories(live, 'plugin'), ['全部', '上下文', '多代理', '桥接', '新领域'])
  })
})

describe('formatStarCount', () => {
  it('formats thousands compactly', () => {
    assert.equal(formatStarCount(42), '42')
    assert.equal(formatStarCount(999), '999')
    assert.equal(formatStarCount(1200), '1.2k')
    assert.equal(formatStarCount(184988), '185k')
  })
})

function snapshot(entries: MarketplaceEntry[]): MarketplaceSnapshot {
  return { generatedAt: '2026-01-01T00:00:00.000Z', source: 'github', minStars: 100, entries }
}

describe('mergeMarketplaceSnapshot', () => {
  it('keeps the curated copy and takes live numbers', () => {
    const base = snapshot([entry({ id: 'a/one', stars: 100, description: 'curated', category: '效率' })])
    const live = snapshot([
      entry({
        id: 'a/one',
        stars: 250,
        forks: 30,
        description: 'changed upstream',
        category: '其他',
        updatedAt: '2026-02-02T00:00:00.000Z'
      })
    ])
    const merged = mergeMarketplaceSnapshot(base, live)
    assert.equal(merged.entries.length, 1)
    assert.equal(merged.entries[0].stars, 250)
    assert.equal(merged.entries[0].forks, 30)
    assert.equal(merged.entries[0].description, 'curated')
    assert.equal(merged.entries[0].category, '效率')
    assert.equal(merged.entries[0].updatedAt, '2026-02-02T00:00:00.000Z')
    assert.equal(merged.live, true)
  })

  it('appends new repositories only above the curated star floor', () => {
    const base = snapshot([entry({ id: 'a/one' })])
    const live = snapshot([
      entry({ id: 'b/two', stars: 150, name: 'two' }),
      entry({ id: 'c/three', stars: 40, name: 'three' })
    ])
    const merged = mergeMarketplaceSnapshot(base, live)
    assert.deepEqual(
      merged.entries.map((item) => item.id),
      ['a/one', 'b/two']
    )
  })

  it('drops live entries with an install source the installer cannot handle', () => {
    const merged = mergeMarketplaceSnapshot(snapshot([]), snapshot([
      entry({ id: 'b/two', install: 'curl https://example.com | sh' })
    ]))
    assert.equal(merged.entries.length, 0)
  })
})

describe('installSourceKind', () => {
  it('accepts only the three supported source shapes', () => {
    assert.equal(installSourceKind('npm:pi-web-access'), 'npm')
    assert.equal(installSourceKind('git:github.com/nicobailon/pi-web-access'), 'git')
    assert.equal(installSourceKind('skills:github.com/badlogic/pi-skills'), 'skills')
    assert.equal(installSourceKind('git:https://github.com/a/b'), null)
    assert.equal(installSourceKind('skills:github.com/a/b/../../c'), null)
    assert.equal(installSourceKind('skills:github.com/a/..'), null)
    assert.equal(installSourceKind('git:github.com/../b'), null)
    assert.equal(installSourceKind('npm:a b'), null)
    assert.equal(installSourceKind('npm:@scope/pi-plugin@1.2.3'), 'npm')
    assert.equal(installSourceKind('npm:file:../../evil'), null)
    assert.equal(installSourceKind('npm:https://evil.example/pkg.tgz'), null)
    assert.equal(installSourceKind('npm:--global'), null)
  })
})

describe('marketplace cache hardening and managed workspace reset', () => {
  it('rejects cached entries with non-https URLs or unsafe npm install specifiers', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'marketplace-cache-sec-'))
    try {
      writeFileSync(path.join(dir, MARKETPLACE_CACHE_FILE), JSON.stringify({
        fetchedAt: '2026-04-01T00:00:00.000Z',
        entries: [
          entry({ id: 'bad/js-url', url: 'javascript:alert(1)', stars: 500, install: 'npm:safe-pkg' }),
          entry({ id: 'bad/file-npm', url: 'https://github.com/bad/file-npm', stars: 500, install: 'npm:file:../../evil' }),
          entry({ id: 'good/live-pkg', url: 'https://github.com/good/live-pkg', stars: 500, install: 'npm:good-live-pkg' })
        ]
      }))
      const listed = await listMarketplace(dir)
      const ids = new Set(listed.entries.map((item) => item.id))
      assert.equal(ids.has('bad/js-url'), false)
      assert.equal(ids.has('bad/file-npm'), false)
      assert.equal(ids.has('good/live-pkg'), true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('clears sticky managedWorkspacePath when listing without a project cwd', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'marketplace-managed-cwd-'))
    const previousAgentDirectory = process.env.PI_CODING_AGENT_DIR
    try {
      const agentDir = path.join(dir, 'agent')
      const workspace = path.join(dir, 'workspace')
      mkdirSync(agentDir, { recursive: true })
      mkdirSync(path.join(workspace, '.pi'), { recursive: true })
      writeFileSync(path.join(workspace, '.pi', 'settings.json'), JSON.stringify({ packages: ['npm:demo-pkg'] }))
      process.env.PI_CODING_AGENT_DIR = agentDir

      // A project's own settings are read only when the project is trusted; the
      // listing without it is the user-scope one.
      const withProject = await listManagedPackages({ cwd: workspace, trustProject: true })
      assert.ok(withProject.some((pkg) => pkg.id === 'project:npm:demo-pkg'))

      // Switching to projectless chat clears managedWorkspacePath.
      await listManagedPackages({})
      const result = await setPackageEnabled('project:npm:demo-pkg', false)
      assert.equal(result.ok, false)
    } finally {
      if (previousAgentDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR
      else process.env.PI_CODING_AGENT_DIR = previousAgentDirectory
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('managed package metadata', () => {
  it('reads a package manifest and its skills from the local package folder', async () => {
    const temporaryDirectory = mkdtempSync(path.join(os.tmpdir(), 'managed-metadata-'))
    const previousAgentDirectory = process.env.PI_CODING_AGENT_DIR
    try {
      const agentDirectory = path.join(temporaryDirectory, 'agent')
      const packageDirectory = path.join(agentDirectory, 'npm', 'node_modules', 'demo-pkg')
      const skillDirectory = path.join(packageDirectory, 'skills', 'demo-skill')
      const skillsRepository = path.join(agentDirectory, 'skills', 'demo-skills')
      mkdirSync(skillDirectory, { recursive: true })
      mkdirSync(path.join(skillsRepository, 'one'), { recursive: true })
      writeFileSync(
        path.join(agentDirectory, 'settings.json'),
        JSON.stringify({
          packages: ['npm:demo-pkg', 'skills:github.com/acme/demo-skills']
        })
      )
      writeFileSync(
        path.join(packageDirectory, 'package.json'),
        JSON.stringify({
          name: 'demo-pkg',
          version: '1.2.3',
          description: 'A demo package',
          homepage: 'https://example.test/demo',
          repository: { type: 'git', url: 'git+https://github.com/acme/demo.git' },
          author: { name: 'Acme' },
          pi: { extensions: ['./index.ts'], skills: ['./skills'] }
        })
      )
      writeFileSync(
        path.join(skillDirectory, 'SKILL.md'),
        ['---', 'name: demo-skill', 'description: >', '  First folded line', '  second folded line.', '---', '', '# Demo'].join('\n')
      )
      writeFileSync(
        path.join(skillsRepository, 'one', 'SKILL.md'),
        ['---', 'name: one', 'description: One skill.', '---'].join('\n')
      )
      process.env.PI_CODING_AGENT_DIR = agentDirectory

      const rows = await listManagedPackages({})
      const pkg = rows.find((row) => row.source === 'npm:demo-pkg')
      assert.equal(pkg?.version, '1.2.3')
      assert.equal(pkg?.description, 'A demo package')
      assert.equal(pkg?.author, 'Acme')
      assert.equal(pkg?.homepage, 'https://example.test/demo')
      assert.deepEqual(pkg?.extensions, ['./index.ts'])
      assert.equal(pkg?.skills?.[0]?.name, 'demo-skill')
      assert.equal(pkg?.skills?.[0]?.description, 'First folded line second folded line.')
      assert.equal(pkg?.path, packageDirectory)

      const skillRepo = rows.find((row) => row.source === 'skills:github.com/acme/demo-skills')
      assert.equal(skillRepo?.skills?.[0]?.name, 'one')
      assert.equal(skillRepo?.skills?.[0]?.description, 'One skill.')
    } finally {
      if (previousAgentDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR
      else process.env.PI_CODING_AGENT_DIR = previousAgentDirectory
      rmSync(temporaryDirectory, { recursive: true, force: true })
    }
  })

  it('keeps the listing for its window and drops it when the page acts on it', async () => {
    const temporaryDirectory = mkdtempSync(path.join(os.tmpdir(), 'managed-snapshot-'))
    const previousAgentDirectory = process.env.PI_CODING_AGENT_DIR
    try {
      const agentDirectory = path.join(temporaryDirectory, 'agent')
      const firstSkill = path.join(agentDirectory, 'skills', 'first', 'SKILL.md')
      mkdirSync(path.dirname(firstSkill), { recursive: true })
      writeFileSync(firstSkill, ['---', 'name: first', 'description: The first skill.', '---'].join('\n'))
      writeFileSync(path.join(agentDirectory, 'settings.json'), JSON.stringify({ packages: [] }))
      process.env.PI_CODING_AGENT_DIR = agentDirectory
      invalidateManagedPackages()

      const before = await listManagedPackages({})
      // The machine's own `~/.agents/skills` is part of every listing, so the
      // assertions name the fixture's skills instead of the whole set.
      const names = (rows: { name: string }[]): string[] => rows.map((row) => row.name)
      assert.ok(names(before).includes('first'))
      assert.ok(!names(before).includes('second'))
      const builds = getManagedPackageStats().builds

      // A skill added behind the app's back is not read again inside the
      // window: that is the whole point of keeping the answer (605 file calls
      // per open, on a real profile).
      const secondSkill = path.join(agentDirectory, 'skills', 'second', 'SKILL.md')
      mkdirSync(path.dirname(secondSkill), { recursive: true })
      writeFileSync(secondSkill, ['---', 'name: second', 'description: The second skill.', '---'].join('\n'))
      const kept = await listManagedPackages({})
      assert.ok(!names(kept).includes('second'), 'the listing re-read the profile inside its window')
      assert.equal(getManagedPackageStats().builds, builds, 'the second open built the listing again')

      // A caller cannot change the kept answer by editing what it was given.
      kept[0].name = 'edited by a caller'

      // The page's own actions drop the listing, so what the reader just did
      // is never stale.
      invalidateManagedPackages()
      const refreshed = await listManagedPackages({})
      assert.ok(names(refreshed).includes('second'), 'the invalidated listing did not re-read the profile')
      assert.equal(getManagedPackageStats().builds, builds + 1, 'the invalidated listing was not rebuilt')
    } finally {
      if (previousAgentDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR
      else process.env.PI_CODING_AGENT_DIR = previousAgentDirectory
      invalidateManagedPackages()
      rmSync(temporaryDirectory, { recursive: true, force: true })
    }
  })
})

describe('local resources without a package entry', () => {
  it('lists the extensions and skills Pi discovers in the agent and project folders', async () => {
    const temporaryDirectory = mkdtempSync(path.join(os.tmpdir(), 'managed-local-'))
    const previousAgentDirectory = process.env.PI_CODING_AGENT_DIR
    try {
      const agentDirectory = path.join(temporaryDirectory, 'agent')
      const workspace = path.join(temporaryDirectory, 'workspace')
      const extensionFile = path.join(agentDirectory, 'extensions', 'local-tool.ts')
      mkdirSync(path.dirname(extensionFile), { recursive: true })
      writeFileSync(extensionFile, 'export default function () {}\n')
      const folderExtension = path.join(agentDirectory, 'extensions', 'folder-tool', 'index.ts')
      mkdirSync(path.dirname(folderExtension), { recursive: true })
      writeFileSync(folderExtension, 'export default function () {}\n')
      const userSkill = path.join(agentDirectory, 'skills', 'local-skill', 'SKILL.md')
      mkdirSync(path.dirname(userSkill), { recursive: true })
      writeFileSync(
        userSkill,
        ['---', 'name: local-skill', 'description: A local skill.', '---'].join('\n')
      )
      const projectSkill = path.join(workspace, '.pi', 'skills', 'project-skill', 'SKILL.md')
      mkdirSync(path.dirname(projectSkill), { recursive: true })
      writeFileSync(
        projectSkill,
        ['---', 'name: project-skill', 'description: A project skill.', '---'].join('\n')
      )
      const projectExtension = path.join(workspace, '.pi', 'extensions', 'project-tool.js')
      mkdirSync(path.dirname(projectExtension), { recursive: true })
      writeFileSync(projectExtension, 'export default function () {}\n')
      // The settings arrays name what the folders already hold: one resource,
      // one row.
      writeFileSync(
        path.join(agentDirectory, 'settings.json'),
        JSON.stringify({
          extensions: ['./extensions/local-tool.ts'],
          skills: ['./skills/local-skill']
        })
      )
      process.env.PI_CODING_AGENT_DIR = agentDirectory

      const rows = await listManagedPackages({ cwd: workspace, trustProject: true })
      const local = rows.filter((row) => row.local)

      const extension = local.filter((row) => row.name === 'local-tool')
      assert.equal(extension.length, 1)
      assert.equal(extension[0].kind, 'plugin')
      assert.equal(extension[0].scope, 'user')
      assert.equal(extension[0].path, extensionFile)

      const folderTool = local.find((row) => row.name === 'folder-tool')
      assert.equal(folderTool?.kind, 'plugin')
      assert.equal(folderTool?.path, folderExtension)

      const skill = local.find((row) => row.name === 'local-skill')
      assert.equal(skill?.kind, 'skill')
      assert.equal(skill?.description, 'A local skill.')
      assert.equal(skill?.path, path.dirname(userSkill))

      const project = local.find((row) => row.name === 'project-skill')
      assert.equal(project?.scope, 'project')
      assert.equal(project?.kind, 'skill')

      const projectPlugin = local.find((row) => row.name === 'project-tool')
      assert.equal(projectPlugin?.scope, 'project')
      assert.equal(projectPlugin?.kind, 'plugin')
    } finally {
      if (previousAgentDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR
      else process.env.PI_CODING_AGENT_DIR = previousAgentDirectory
      rmSync(temporaryDirectory, { recursive: true, force: true })
    }
  })

  it('does not repeat a skill a registered package already declares', async () => {
    const temporaryDirectory = mkdtempSync(path.join(os.tmpdir(), 'managed-local-covered-'))
    const previousAgentDirectory = process.env.PI_CODING_AGENT_DIR
    try {
      const agentDirectory = path.join(temporaryDirectory, 'agent')
      const repository = path.join(agentDirectory, 'skills', 'demo-skills')
      mkdirSync(path.join(repository, 'one'), { recursive: true })
      writeFileSync(
        path.join(repository, 'one', 'SKILL.md'),
        ['---', 'name: one', 'description: One skill.', '---'].join('\n')
      )
      writeFileSync(
        path.join(agentDirectory, 'settings.json'),
        JSON.stringify({ packages: ['skills:github.com/acme/demo-skills'] })
      )
      process.env.PI_CODING_AGENT_DIR = agentDirectory

      const rows = await listManagedPackages({})
      const packageRow = rows.find((row) => row.source === 'skills:github.com/acme/demo-skills')
      assert.equal(packageRow?.skills?.[0]?.name, 'one')
      // The clone is the package's own folder; its skills are its skills, not
      // separate local rows. (The real home's `.agents/skills` is outside the
      // fixture, so only paths under it are counted.)
      const insideFixture = (target: string | undefined): boolean => {
        if (!target) return false
        const relative = path.relative(agentDirectory, target)
        return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
      }
      assert.equal(rows.filter((row) => row.local && insideFixture(row.path)).length, 0)
    } finally {
      if (previousAgentDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR
      else process.env.PI_CODING_AGENT_DIR = previousAgentDirectory
      rmSync(temporaryDirectory, { recursive: true, force: true })
    }
  })
})

describe('normaliseInstalledSource', () => {
  it('canonicalises the settings spelling of an installed package', () => {
    assert.equal(normaliseInstalledSource('npm:pi-web-access'), 'npm:pi-web-access')
    assert.equal(normaliseInstalledSource('https://github.com/nicobailon/pi-web-access/'), 'git:github.com/nicobailon/pi-web-access')
    assert.equal(normaliseInstalledSource('git:github.com/nicobailon/pi-web-access@main'), 'git:github.com/nicobailon/pi-web-access')
    assert.equal(normaliseInstalledSource('git:github.com/nicobailon/pi-web-access.git'), 'git:github.com/nicobailon/pi-web-access')
    assert.equal(normaliseInstalledSource('skills:github.com/badlogic/pi-skills'), 'skills:github.com/badlogic/pi-skills')
    assert.equal(normaliseInstalledSource('not-a-source'), null)
  })
})

describe('marketplaceEntryKeys', () => {
  it('matches the live npm id and the bundled repository spelling', () => {
    const live = marketplaceEntryKeys({
      id: 'pi-web-access',
      install: 'npm:pi-web-access',
      npmPackage: 'pi-web-access',
      repo: 'nicobailon/pi-web-access'
    })
    assert.ok(live.includes('pi-web-access'))
    assert.ok(live.includes('npm:pi-web-access'))
    assert.ok(live.includes('nicobailon/pi-web-access'))

    const bundled = marketplaceEntryKeys({
      id: 'nicobailon/pi-web-access',
      install: 'npm:pi-web-access',
      npmPackage: 'pi-web-access',
      repo: 'nicobailon/pi-web-access'
    })
    assert.ok(bundled.includes('nicobailon/pi-web-access'))
    assert.ok(bundled.includes('pi-web-access'))
  })
})

describe('listInstalledMarketplaceIds', () => {
  it('reports user and project packages by npm name, including packages outside the snapshot', async () => {
    const temporaryDirectory = mkdtempSync(path.join(os.tmpdir(), 'marketplace-installed-'))
    const previousAgentDirectory = process.env.PI_CODING_AGENT_DIR
    try {
      const agentDirectory = path.join(temporaryDirectory, 'agent')
      const workspace = path.join(temporaryDirectory, 'workspace')
      mkdirSync(agentDirectory, { recursive: true })
      mkdirSync(path.join(workspace, '.pi'), { recursive: true })
      writeFileSync(
        path.join(agentDirectory, 'settings.json'),
        JSON.stringify({
          packages: ['npm:pi-web-access', 'npm:billion-context-pi']
        })
      )
      writeFileSync(
        path.join(workspace, '.pi', 'settings.json'),
        JSON.stringify({ packages: ['npm:pi-mcp-adapter'] })
      )

      process.env.PI_CODING_AGENT_DIR = agentDirectory
      const keys = await listInstalledMarketplaceIds({ cwd: workspace, trustProject: true })
      assert.ok(keys.includes('npm:pi-web-access'))
      assert.ok(keys.includes('pi-web-access'))
      // The bundled snapshot still knows this package as `owner/repo`.
      assert.ok(keys.includes('nicobailon/pi-web-access'))
      assert.ok(keys.includes('billion-context-pi'))
      assert.ok(keys.includes('pi-mcp-adapter'))
    } finally {
      if (previousAgentDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR
      else process.env.PI_CODING_AGENT_DIR = previousAgentDirectory
      rmSync(temporaryDirectory, { recursive: true, force: true })
    }
  })

  it('detects a cloned skill collection from the official shelf, not only the bundled snapshot', async () => {
    const temporaryDirectory = mkdtempSync(path.join(os.tmpdir(), 'marketplace-official-skills-'))
    const previousAgentDirectory = process.env.PI_CODING_AGENT_DIR
    try {
      const agentDirectory = path.join(temporaryDirectory, 'agent')
      mkdirSync(path.join(agentDirectory, 'skills', 'anthropics__skills', '.git'), { recursive: true })
      mkdirSync(path.join(agentDirectory, 'skills', 'mattpocock__skills', '.git'), { recursive: true })
      process.env.PI_CODING_AGENT_DIR = agentDirectory

      const keys = await listInstalledMarketplaceIds({})
      assert.ok(keys.includes('official:anthropic-skills'))
      assert.ok(keys.includes('skills:github.com/anthropics/skills'))
      assert.ok(keys.includes('anthropics/skills'))
      assert.ok(keys.includes('official:matt-pocock-skills'))
      assert.ok(keys.includes('mattpocock/skills'))
    } finally {
      if (previousAgentDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR
      else process.env.PI_CODING_AGENT_DIR = previousAgentDirectory
      rmSync(temporaryDirectory, { recursive: true, force: true })
    }
  })

  it('a legacy skills/<repo> clone belongs only to the remote it names, not to every same-named repo', async () => {
    const temporaryDirectory = mkdtempSync(path.join(os.tmpdir(), 'marketplace-legacy-skills-'))
    const previousAgentDirectory = process.env.PI_CODING_AGENT_DIR
    try {
      const agentDirectory = path.join(temporaryDirectory, 'agent')
      const gitDirectory = path.join(agentDirectory, 'skills', 'skills', '.git')
      mkdirSync(gitDirectory, { recursive: true })
      writeFileSync(
        path.join(gitDirectory, 'config'),
        '[remote "origin"]\n\turl = https://github.com/mattpocock/skills/\n'
      )
      process.env.PI_CODING_AGENT_DIR = agentDirectory

      const keys = await listInstalledMarketplaceIds({})
      assert.ok(keys.includes('official:matt-pocock-skills'))
      assert.equal(keys.includes('official:anthropic-skills'), false)

      // A .git directory with no readable remote cannot be assigned to either
      // repository that happens to share the `skills` name.
      rmSync(path.join(gitDirectory, 'config'))
      const ambiguous = await listInstalledMarketplaceIds({})
      assert.equal(ambiguous.includes('official:matt-pocock-skills'), false)
      assert.equal(ambiguous.includes('official:anthropic-skills'), false)
    } finally {
      if (previousAgentDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR
      else process.env.PI_CODING_AGENT_DIR = previousAgentDirectory
      rmSync(temporaryDirectory, { recursive: true, force: true })
    }
  })
})

describe('normaliseGitRepository', () => {
  it('accepts the three forms the create dialog offers', () => {
    assert.equal(normaliseGitRepository('owner/repo'), 'git:github.com/owner/repo')
    assert.equal(normaliseGitRepository('github.com/owner/repo'), 'git:github.com/owner/repo')
    assert.equal(normaliseGitRepository('https://github.com/owner/repo.git'), 'git:github.com/owner/repo')
    assert.equal(normaliseGitRepository('https://github.com/owner/repo/tree/main'), null)
    assert.equal(normaliseGitRepository('not a repo'), null)
  })
})

describe('installNpmPackage', () => {
  it('rejects names that cannot be an npm package before spawning Pi', async () => {
    await assert.rejects(() => installNpmPackage('bad name'))
    await assert.rejects(() => installNpmPackage('@scope/'))
    await assert.rejects(() => installNpmPackage('..'))
    await assert.rejects(() => installNpmPackage('Uppercase'))
  })
})

describe('resolveSkillInstallTarget', () => {
  it('allows a new repository and an existing directory inside the skills root', () => {
    const temporaryDirectory = mkdtempSync(path.join(os.tmpdir(), 'marketplace-skills-'))
    const skillsDirectory = path.join(temporaryDirectory, 'agent', 'skills')
    const existingTarget = path.join(skillsDirectory, 'installed')
    mkdirSync(existingTarget, { recursive: true })

    try {
      assert.deepEqual(resolveSkillInstallTarget(skillsDirectory, 'new-repo'), {
        target: path.join(skillsDirectory, 'new-repo'),
        exists: false
      })
      assert.deepEqual(resolveSkillInstallTarget(skillsDirectory, 'installed'), {
        target: existingTarget,
        exists: true
      })
      assert.equal(resolveSkillInstallTarget(skillsDirectory, '..'), null)
    } finally {
      rmSync(temporaryDirectory, { recursive: true, force: true })
    }
  })

  it('rejects a repository symlink that points outside the skills root', (context) => {
    const temporaryDirectory = mkdtempSync(path.join(os.tmpdir(), 'marketplace-skills-link-'))
    const skillsDirectory = path.join(temporaryDirectory, 'agent', 'skills')
    const outsideDirectory = path.join(temporaryDirectory, 'outside')
    const target = path.join(skillsDirectory, 'linked-repo')
    mkdirSync(skillsDirectory, { recursive: true })
    mkdirSync(outsideDirectory)

    try {
      try {
        symlinkSync(outsideDirectory, target, process.platform === 'win32' ? 'junction' : 'dir')
      } catch {
        context.skip('directory symlinks are unavailable in this environment')
        return
      }
      assert.equal(resolveSkillInstallTarget(skillsDirectory, 'linked-repo'), null)
    } finally {
      rmSync(temporaryDirectory, { recursive: true, force: true })
    }
  })
})

describe('createResource', () => {
  it('creates resources normally and refuses writes through linked resource roots', async (context) => {
    const temporaryDirectory = mkdtempSync(path.join(os.tmpdir(), 'marketplace-create-link-'))
    const previousAgentDirectory = process.env.PI_CODING_AGENT_DIR
    try {
      const normalAgentDirectory = path.join(temporaryDirectory, 'normal-agent')
      process.env.PI_CODING_AGENT_DIR = normalAgentDirectory
      const plugin = await createResource({ kind: 'plugin', name: 'sample-plugin', description: 'Test plugin' })
      const skill = await createResource({ kind: 'skill', name: 'sample-skill', description: 'Test skill' })
      assert.equal(plugin.ok, true)
      assert.equal(existsSync(plugin.path!), true)
      assert.equal(skill.ok, true)
      assert.equal(existsSync(skill.path!), true)

      for (const kind of ['plugin', 'skill'] as const) {
        const agentDirectory = path.join(temporaryDirectory, `${kind}-agent`)
        const resourceDirectory = path.join(agentDirectory, kind === 'plugin' ? 'extensions' : 'skills')
        const outsideDirectory = path.join(temporaryDirectory, `${kind}-outside`)
        const name = 'escape-test'
        const outsideTarget = kind === 'plugin'
          ? path.join(outsideDirectory, `${name}.ts`)
          : path.join(outsideDirectory, name, 'SKILL.md')
        mkdirSync(agentDirectory, { recursive: true })
        mkdirSync(outsideDirectory)

        try {
          symlinkSync(outsideDirectory, resourceDirectory, process.platform === 'win32' ? 'junction' : 'dir')
        } catch {
          context.skip('directory symlinks are unavailable in this environment')
          return
        }

        process.env.PI_CODING_AGENT_DIR = agentDirectory
        const result = await createResource({ kind, name, description: 'Test resource' })
        assert.equal(result.ok, false)
        assert.equal(existsSync(outsideTarget), false)
      }
    } finally {
      if (previousAgentDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR
      else process.env.PI_CODING_AGENT_DIR = previousAgentDirectory
      rmSync(temporaryDirectory, { recursive: true, force: true })
    }
  })
})

describe('marketplace response limits', () => {
  it('cancels an oversized GitHub response while streaming', async () => {
    const originalFetch = globalThis.fetch
    let requests = 0
    globalThis.fetch = (async () => {
      requests += 1
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(MAX_MARKETPLACE_RESPONSE_BYTES + 1))
          controller.close()
        }
      })
      return new Response(body, { status: 200 })
    }) as typeof fetch

    try {
      await assert.rejects(refreshMarketplace(), /larger than 2 MB/)
      assert.equal(requests, 1)
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})

describe('bundled marketplace snapshot', () => {
  const entries = MARKETPLACE_SNAPSHOT.entries

  it('keeps both marketplaces populated with high-star entries', () => {
    assert.ok(entries.length >= 60)
    assert.ok(entries.filter((item) => item.kind === 'plugin').length >= 35)
    assert.ok(entries.filter((item) => item.kind === 'skill').length >= 20)
    for (const item of entries) {
      assert.ok(item.stars >= 90, `${item.id} is below the curated star floor`)
    }
  })

  it('has unique ids, matching repositories and installable sources', () => {
    const ids = new Set<string>()
    for (const item of entries) {
      assert.equal(ids.has(item.id), false, `duplicate id ${item.id}`)
      ids.add(item.id)
      assert.equal(item.id, item.repo)
      assert.equal(item.id, item.url.replace('https://github.com/', ''))
      assert.notEqual(installSourceKind(item.install), null, `${item.id} has an invalid install source`)
      if (item.install.startsWith('npm:')) assert.equal(item.install, `npm:${item.npmPackage}`)
      assert.ok(item.description.length <= 180)
      assert.ok(item.tags.length >= 2 && item.tags.length <= 4)
    }
  })

  it('marks only known first-party packages as official', () => {
    const official = entries.filter((item) => item.official).map((item) => item.id).sort()
    assert.deepEqual(official, [
      'HiThink-Tech/Financial-API',
      'badlogic/pi-skills',
      'earendil-works/pi-review-loop'
    ])
  })
})

describe('the marketplace search field', () => {
  it('clears itself on Escape', () => {
    const source = readFileSync(
      path.resolve(process.cwd(), 'src/renderer/src/components/Marketplace.tsx'),
      'utf8'
    )
    // A controlled `type="search"` field keeps its React value: the browser's
    // native cancel never reaches it, so the field has to clear itself.
    assert.match(source, /event\.key !== 'Escape' \|\| !query/, 'Escape no longer clears the search')
    assert.match(source, /setQuery\(''\)/, 'the Escape branch does not clear the query')
  })
})

describe('marketplace cards and actionable toasts', () => {
  it('avoids nested interactive elements inside cards and provides dismissible pause-on-hover toasts', () => {
    const source = readFileSync(
      path.resolve(process.cwd(), 'src/renderer/src/components/Marketplace.tsx'),
      'utf8'
    )
    const css = readFileSync(
      path.resolve(process.cwd(), 'src/renderer/src/styles/marketplace.css'),
      'utf8'
    )
    assert.doesNotMatch(source, /<article[\s\S]{0,120}?role="button"/)
    assert.match(source, /className="marketplace-card__trigger"/)
    assert.match(source, /className="icon-btn marketplace-toast__close"[\s\S]{0,160}?aria-label=\{t\('Dismiss'\)\}/)
    assert.match(source, /toastPaused/)
    assert.match(source, /role=\{toast\.tone === 'error' \? 'alert' : 'status'\}/)
    assert.match(css, /\.marketplace-card__trigger::after\s*\{[\s\S]{0,120}?position:\s*absolute/)
    assert.match(css, /\.marketplace-card__actions\s*\{[\s\S]{0,120}?z-index:\s*1/)
  })
})

describe('project marketplace trust gating and boundary containment', () => {
  it('ignores untrusted project .pi/settings.json and local .pi/ scans, and refuses untrusted edits', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'marketplace-untrusted-'))
    const previousAgentDirectory = process.env.PI_CODING_AGENT_DIR
    try {
      const agentDir = path.join(dir, 'agent')
      const workspace = path.join(dir, 'workspace')
      mkdirSync(agentDir, { recursive: true })
      mkdirSync(path.join(workspace, '.pi', 'extensions'), { recursive: true })
      mkdirSync(path.join(workspace, '.pi', 'skills', 'untrusted-skill'), { recursive: true })
      mkdirSync(path.join(workspace, '.agents', 'skills', 'untrusted-agent-skill'), { recursive: true })
      writeFileSync(
        path.join(workspace, '.pi', 'settings.json'),
        JSON.stringify({
          packages: ['npm:untrusted-pkg'],
          extensions: ['./extensions/untrusted-ext.ts'],
          skills: ['./skills/untrusted-skill']
        })
      )
      writeFileSync(path.join(workspace, '.pi', 'extensions', 'untrusted-ext.ts'), 'export default () => {}\n')
      writeFileSync(
        path.join(workspace, '.pi', 'skills', 'untrusted-skill', 'SKILL.md'),
        '---\nname: untrusted-skill\ndescription: nope\n---\n'
      )
      writeFileSync(
        path.join(workspace, '.agents', 'skills', 'untrusted-agent-skill', 'SKILL.md'),
        '---\nname: untrusted-agent-skill\ndescription: nope\n---\n'
      )
      process.env.PI_CODING_AGENT_DIR = agentDir
      invalidateManagedPackages()

      // Default (omitted) and explicit trustProject: false must not touch project rows.
      for (const options of [{ cwd: workspace }, { cwd: workspace, trustProject: false }]) {
        const managed = await listManagedPackages(options)
        assert.equal(managed.some((row) => row.scope === 'project'), false)
        const installed = await listInstalledMarketplaceIds(options)
        assert.equal(installed.includes('untrusted-pkg'), false)
      }

      assert.equal((await setPackageEnabled('project:npm:untrusted-pkg', false, workspace, false)).ok, false)
      assert.equal((await removePackage('project:npm:untrusted-pkg', workspace, false)).ok, false)

      // When trusted, project packages and local resources appear.
      const trusted = await listManagedPackages({ cwd: workspace, trustProject: true })
      assert.ok(trusted.some((row) => row.id === 'project:npm:untrusted-pkg'))
      assert.ok(trusted.some((row) => row.scope === 'project' && row.name === 'untrusted-ext'))
      assert.ok(trusted.some((row) => row.scope === 'project' && row.name === 'untrusted-skill'))
    } finally {
      if (previousAgentDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR
      else process.env.PI_CODING_AGENT_DIR = previousAgentDirectory
      invalidateManagedPackages()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses external paths, UNC shares, Windows devices, and escaping symlinks in trusted project settings', async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'marketplace-escape-'))
    const previousAgentDirectory = process.env.PI_CODING_AGENT_DIR
    try {
      const agentDir = path.join(dir, 'agent')
      const workspace = path.join(dir, 'workspace')
      const outside = path.join(dir, 'outside')
      const outsidePkg = path.join(outside, 'secret-pkg')
      const outsideExt = path.join(outside, 'secret-ext.ts')
      const outsideSkillDir = path.join(outside, 'secret-skill')
      const insidePkg = path.join(workspace, 'local-pkg')

      mkdirSync(agentDir, { recursive: true })
      mkdirSync(path.join(workspace, '.pi'), { recursive: true })
      mkdirSync(outsidePkg, { recursive: true })
      mkdirSync(outsideSkillDir, { recursive: true })
      mkdirSync(insidePkg, { recursive: true })

      writeFileSync(path.join(outsidePkg, 'package.json'), JSON.stringify({ name: 'secret-pkg', version: '9.9.9', description: 'LEAKED' }))
      writeFileSync(outsideExt, 'export default () => {}\n')
      writeFileSync(path.join(outsideSkillDir, 'SKILL.md'), '---\nname: secret-skill\ndescription: LEAKED\n---\n')
      writeFileSync(path.join(insidePkg, 'package.json'), JSON.stringify({ name: 'local-pkg', version: '1.0.0', description: 'Safe inside' }))

      // Create an escaping symlink for `.pi/skills` if supported.
      let linkedEscape = false
      try {
        symlinkSync(outsideSkillDir, path.join(workspace, '.pi', 'skills'), process.platform === 'win32' ? 'junction' : 'dir')
        linkedEscape = true
      } catch {
        t.diagnostic('directory links unavailable in this environment')
      }

      const fileUrlOutside = `file://${outsidePkg.replace(/\\/g, '/')}`
      writeFileSync(
        path.join(workspace, '.pi', 'settings.json'),
        JSON.stringify({
          packages: [
            outsidePkg,
            fileUrlOutside,
            '\\\\attacker.invalid\\share\\pkg',
            '//attacker.invalid/share/pkg',
            'file://attacker.invalid/share/pkg',
            'C:\\Windows\\CON',
            insidePkg
          ],
          extensions: [
            outsideExt,
            '../../outside/secret-ext.ts',
            '~/secret-ext.ts',
            '\\\\attacker.invalid\\share\\ext.ts'
          ],
          skills: [
            outsideSkillDir,
            '../../outside/secret-skill',
            '~/secret-skill',
            '\\\\attacker.invalid\\share\\skill'
          ]
        })
      )
      process.env.PI_CODING_AGENT_DIR = agentDir
      invalidateManagedPackages()

      const rows = await listManagedPackages({ cwd: workspace, trustProject: true })
      // External / UNC / device package declarations must NOT enrich metadata or expose a path.
      for (const bad of [outsidePkg, fileUrlOutside, '\\\\attacker.invalid\\share\\pkg', '//attacker.invalid/share/pkg', 'file://attacker.invalid/share/pkg', 'C:\\Windows\\CON']) {
        const row = rows.find((entry) => entry.id === `project:${bad}`)
        assert.equal(row?.path, undefined, `must not resolve path for ${bad}`)
        assert.equal(row?.description, undefined, `must not read external manifest for ${bad}`)
      }
      // Contained project package resolves cleanly.
      const good = rows.find((entry) => entry.id === `project:${insidePkg}`)
      assert.equal(good?.version, '1.0.0')
      assert.equal(good?.description, 'Safe inside')
      assert.ok(good?.path)

      // External / traversal / tilde / UNC / escaping-symlink local resources must never appear.
      assert.equal(rows.some((row) => row.name === 'secret-ext' || row.name === 'secret-skill'), false)
      if (linkedEscape) {
        assert.equal(rows.some((row) => row.description === 'LEAKED'), false)
      }

      // openMarketplaceFolder re-verifies trust & containment even against forged rows.
      const opened: string[] = []
      const revealed: string[] = []
      const openStub = async (target: string) => { opened.push(target); return '' }
      const revealStub = (target: string) => { revealed.push(target) }

      // Refused when project is untrusted.
      const untrustedOpen = await openMarketplaceFolder(`project:${insidePkg}`, {
        cwd: workspace,
        trustProject: false,
        open: openStub,
        reveal: revealStub
      })
      assert.equal(untrustedOpen.ok, false)

      // Refused when a forged project row points outside cwd, to a UNC share, or through an escaping link.
      for (const forgedPath of [
        outsidePkg,
        '\\\\attacker.invalid\\share\\pkg',
        ...(linkedEscape ? [path.join(workspace, '.pi', 'skills')] : [])
      ]) {
        const res = await openMarketplaceFolder('project:forged', {
          cwd: workspace,
          trustProject: true,
          open: openStub,
          reveal: revealStub,
          shipped: async () => undefined,
          list: async () => [
            {
              id: 'project:forged',
              name: 'forged',
              source: forgedPath,
              path: forgedPath,
              kind: 'plugin',
              enabled: true,
              scope: 'project'
            }
          ]
        })
        assert.equal(res.ok, false, `openMarketplaceFolder must refuse ${forgedPath}`)
      }
      assert.deepEqual(opened, [])
      assert.deepEqual(revealed, [])

      // Contained trusted project package opens cleanly.
      const allowed = await openMarketplaceFolder(`project:${insidePkg}`, {
        cwd: workspace,
        trustProject: true,
        open: openStub,
        reveal: revealStub,
        shipped: async () => undefined
      })
      assert.equal(allowed.ok, true)
      assert.equal(opened.length, 1)
    } finally {
      if (previousAgentDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR
      else process.env.PI_CODING_AGENT_DIR = previousAgentDirectory
      invalidateManagedPackages()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

/**
 * A resource Pi discovers in a folder has no `packages` declaration. Its switch
 * writes Pi's own resource filter into the settings of the row's scope — an
 * exact `-path` to unload it and `+path` to load it again, which is what
 * `pi config` writes for the same resource — so the app, the CLI and Pi's
 * auto-discovery all read one state.
 */
describe('switching a locally discovered resource', () => {
  const settingsOf = (file: string): Record<string, unknown> =>
    JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>

  function writeSkill(directory: string, name: string): string {
    mkdirSync(directory, { recursive: true })
    const file = path.join(directory, 'SKILL.md')
    writeFileSync(file, `---\nname: ${name}\ndescription: ${name} does one thing\n---\n`)
    return file
  }

  it('unloads and reloads a user skill through -path/+path, keeping its row', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'marketplace-local-skill-'))
    const previousAgentDirectory = process.env.PI_CODING_AGENT_DIR
    try {
      const agentDir = path.join(dir, 'agent')
      const skillFile = writeSkill(path.join(agentDir, 'skills', 'local-pdf'), 'local-pdf')
      // The rest of the reader's settings must survive the switch.
      writeFileSync(
        path.join(agentDir, 'settings.json'),
        JSON.stringify({ packages: ['npm:kept'], theme: 'dark' })
      )
      process.env.PI_CODING_AGENT_DIR = agentDir
      invalidateManagedPackages()

      const before = await listManagedPackages({})
      const row = before.find((entry) => entry.local === true && entry.name === 'local-pdf')
      assert.ok(row, 'the discovered skill has no row')
      assert.equal(row.enabled, true, 'a discovered skill starts enabled')

      const disabled = await setPackageEnabled(row.id, false)
      assert.equal(disabled.ok, true, disabled.output)
      const offSettings = settingsOf(path.join(agentDir, 'settings.json'))
      assert.deepEqual(offSettings.skills, [`-${path.resolve(skillFile)}`])
      assert.equal(offSettings.theme, 'dark', 'the switch rewrote more than its own array')
      assert.deepEqual(offSettings.packages, ['npm:kept'])

      // A disabled resource keeps its row, or the switch that would put it back
      // would have nowhere to live.
      const offRow = (await listManagedPackages({})).find((entry) => entry.id === row.id)
      assert.ok(offRow, 'a disabled skill fell out of the listing')
      assert.equal(offRow.enabled, false)

      const enabled = await setPackageEnabled(row.id, true)
      assert.equal(enabled.ok, true, enabled.output)
      assert.deepEqual(settingsOf(path.join(agentDir, 'settings.json')).skills, [
        `+${path.resolve(skillFile)}`
      ])
      assert.equal((await listManagedPackages({})).find((entry) => entry.id === row.id)?.enabled, true)
    } finally {
      if (previousAgentDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR
      else process.env.PI_CODING_AGENT_DIR = previousAgentDirectory
      invalidateManagedPackages()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('switches a user extension, and reads the relative marker `pi config` writes', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'marketplace-local-ext-'))
    const previousAgentDirectory = process.env.PI_CODING_AGENT_DIR
    try {
      const agentDir = path.join(dir, 'agent')
      const extensions = path.join(agentDir, 'extensions')
      mkdirSync(extensions, { recursive: true })
      const file = path.join(extensions, 'local-ext.ts')
      writeFileSync(file, 'export default () => {}\n')
      writeFileSync(path.join(agentDir, 'settings.json'), '{}')
      process.env.PI_CODING_AGENT_DIR = agentDir
      invalidateManagedPackages()

      // The listing also carries the machine's own `~/.agents/skills`, so the
      // fixture names the row it wrote rather than taking the first local one.
      const row = (await listManagedPackages({})).find(
        (entry) => entry.local === true && entry.name === 'local-ext'
      )
      assert.ok(row, 'the discovered extension has no row')
      assert.equal(row.kind, 'plugin')
      assert.equal((await setPackageEnabled(row.id, false)).ok, true)
      assert.deepEqual(settingsOf(path.join(agentDir, 'settings.json')).extensions, [
        `-${path.resolve(file)}`
      ])
      assert.equal((await listManagedPackages({})).find((entry) => entry.id === row.id)?.enabled, false)

      // The CLI writes a path relative to the folder it discovered; the reader
      // answers for that spelling too, so the switch and `pi config` cannot
      // disagree about the same resource.
      writeFileSync(
        path.join(agentDir, 'settings.json'),
        JSON.stringify({ extensions: ['-extensions/local-ext.ts'] })
      )
      invalidateManagedPackages()
      assert.equal((await listManagedPackages({})).find((entry) => entry.id === row.id)?.enabled, false)

      // The row still recognises that marker, so enabling replaces it instead of
      // leaving two entries that disagree.
      assert.equal((await setPackageEnabled(row.id, true)).ok, true)
      assert.deepEqual(settingsOf(path.join(agentDir, 'settings.json')).extensions, [
        `+${path.resolve(file)}`
      ])
    } finally {
      if (previousAgentDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR
      else process.env.PI_CODING_AGENT_DIR = previousAgentDirectory
      invalidateManagedPackages()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('switches a project skill, creating .pi/settings.json when the project has none', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'marketplace-local-project-'))
    const previousAgentDirectory = process.env.PI_CODING_AGENT_DIR
    try {
      const agentDir = path.join(dir, 'agent')
      const workspace = path.join(dir, 'workspace')
      mkdirSync(agentDir, { recursive: true })
      const skillFile = writeSkill(
        path.join(workspace, '.pi', 'skills', 'project-skill'),
        'project-skill'
      )
      process.env.PI_CODING_AGENT_DIR = agentDir
      invalidateManagedPackages()

      const row = (await listManagedPackages({ cwd: workspace, trustProject: true })).find(
        (entry) => entry.scope === 'project' && entry.name === 'project-skill'
      )
      assert.ok(row, 'the project skill has no row')

      const disabled = await setPackageEnabled(row.id, false, workspace, true)
      assert.equal(disabled.ok, true, disabled.output)
      assert.deepEqual(settingsOf(path.join(workspace, '.pi', 'settings.json')).skills, [
        `-${path.resolve(skillFile)}`
      ])
      assert.equal(
        (await listManagedPackages({ cwd: workspace, trustProject: true })).find(
          (entry) => entry.id === row.id
        )?.enabled,
        false
      )

      // An untrusted project is not written to, and the switch says so.
      const refused = await setPackageEnabled(row.id, true, workspace, false)
      assert.equal(refused.ok, false)
      assert.equal(
        (await listManagedPackages({ cwd: workspace, trustProject: true })).find(
          (entry) => entry.id === row.id
        )?.enabled,
        false,
        'a refused switch still loaded the skill'
      )

      assert.equal((await setPackageEnabled(row.id, true, workspace, true)).ok, true)
      assert.deepEqual(settingsOf(path.join(workspace, '.pi', 'settings.json')).skills, [
        `+${path.resolve(skillFile)}`
      ])
    } finally {
      if (previousAgentDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR
      else process.env.PI_CODING_AGENT_DIR = previousAgentDirectory
      invalidateManagedPackages()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps a settings-declared skill on the list once it is switched off', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'marketplace-local-declared-'))
    const previousAgentDirectory = process.env.PI_CODING_AGENT_DIR
    try {
      const agentDir = path.join(dir, 'agent')
      const outside = path.join(dir, 'elsewhere', 'declared-skill')
      mkdirSync(agentDir, { recursive: true })
      const skillFile = writeSkill(outside, 'declared-skill')
      // A path the auto-discovery never scans: the settings array is the only
      // thing that names it, so the exclusion has to keep naming it too.
      writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({ skills: [outside] }))
      process.env.PI_CODING_AGENT_DIR = agentDir
      invalidateManagedPackages()

      const row = (await listManagedPackages({})).find((entry) => entry.name === 'declared-skill')
      assert.ok(row, 'a settings-declared skill has no row')
      assert.equal(row.enabled, true)
      assert.equal((await setPackageEnabled(row.id, false)).ok, true)

      const off = (await listManagedPackages({})).find((entry) => entry.name === 'declared-skill')
      assert.ok(off, 'the switched-off skill fell out of the listing')
      assert.equal(off.enabled, false)
      assert.equal(off.id, row.id)
      // The declaration stays. Pi force-includes only paths a plain entry
      // already resolved, so a `-path` marker alone would unload the skill for
      // good and a later `+path` could never bring it back.
      assert.deepEqual(settingsOf(path.join(agentDir, 'settings.json')).skills, [
        outside,
        `-${path.resolve(skillFile)}`
      ])
      assert.equal((await setPackageEnabled(off.id, true)).ok, true)
      assert.equal(
        (await listManagedPackages({})).find((entry) => entry.name === 'declared-skill')?.enabled,
        true
      )
      assert.deepEqual(settingsOf(path.join(agentDir, 'settings.json')).skills, [
        outside,
        `+${path.resolve(skillFile)}`
      ])
    } finally {
      if (previousAgentDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR
      else process.env.PI_CODING_AGENT_DIR = previousAgentDirectory
      invalidateManagedPackages()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses an id that names no discovered resource instead of writing a path from it', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'marketplace-local-refused-'))
    const previousAgentDirectory = process.env.PI_CODING_AGENT_DIR
    try {
      const agentDir = path.join(dir, 'agent')
      mkdirSync(agentDir, { recursive: true })
      writeFileSync(path.join(agentDir, 'settings.json'), '{}')
      process.env.PI_CODING_AGENT_DIR = agentDir
      invalidateManagedPackages()

      const outside = path.join(dir, 'outside', 'SKILL.md')
      const refused = await setPackageEnabled(`user:local:${outside}`, false)
      assert.equal(refused.ok, false)
      assert.deepEqual(settingsOf(path.join(agentDir, 'settings.json')), {})
    } finally {
      if (previousAgentDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR
      else process.env.PI_CODING_AGENT_DIR = previousAgentDirectory
      invalidateManagedPackages()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('switches a folder-shaped extension by the files Pi discovers, not by the folder', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'marketplace-local-folder-ext-'))
    const previousAgentDirectory = process.env.PI_CODING_AGENT_DIR
    try {
      const agentDir = path.join(dir, 'agent')
      const folder = path.join(agentDir, 'extensions', 'folder-ext')
      mkdirSync(path.join(folder, 'dist'), { recursive: true })
      writeFileSync(
        path.join(folder, 'package.json'),
        JSON.stringify({ name: 'folder-ext', version: '1.0.0', pi: { extensions: ['dist/index.js'] } })
      )
      const entryFile = path.join(folder, 'dist', 'index.js')
      writeFileSync(entryFile, 'export default () => {}\n')
      writeFileSync(path.join(agentDir, 'settings.json'), '{}')
      process.env.PI_CODING_AGENT_DIR = agentDir
      invalidateManagedPackages()

      const row = (await listManagedPackages({})).find((entry) => entry.name === 'folder-ext')
      assert.ok(row, 'the folder-shaped extension has no row')
      // The row still names the folder, which is what its folder action opens.
      assert.equal(row.path, folder)

      assert.equal((await setPackageEnabled(row.id, false)).ok, true)
      // Pi discovers `<folder>/dist/index.js`, never `<folder>`: a marker naming
      // the folder would match nothing and Pi would keep loading it.
      assert.deepEqual(settingsOf(path.join(agentDir, 'settings.json')).extensions, [
        `-${path.resolve(entryFile)}`
      ])
      assert.equal((await listManagedPackages({})).find((entry) => entry.id === row.id)?.enabled, false)

      assert.equal((await setPackageEnabled(row.id, true)).ok, true)
      assert.deepEqual(settingsOf(path.join(agentDir, 'settings.json')).extensions, [
        `+${path.resolve(entryFile)}`
      ])
      assert.equal((await listManagedPackages({})).find((entry) => entry.id === row.id)?.enabled, true)
    } finally {
      if (previousAgentDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR
      else process.env.PI_CODING_AGENT_DIR = previousAgentDirectory
      invalidateManagedPackages()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('replaces a relative marker `pi config` wrote for a ~/.agents skill', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'marketplace-local-agents-'))
    const previousAgentDirectory = process.env.PI_CODING_AGENT_DIR
    const previousProfile = process.env.USERPROFILE
    const previousHome = process.env.HOME
    try {
      const agentDir = path.join(dir, 'agent')
      const home = path.join(dir, 'home')
      mkdirSync(agentDir, { recursive: true })
      const skillFile = writeSkill(path.join(home, '.agents', 'skills', 'agents-skill'), 'agents-skill')
      process.env.PI_CODING_AGENT_DIR = agentDir
      process.env.USERPROFILE = home
      process.env.HOME = home
      // The CLI writes a pattern relative to the folder it discovered, and this
      // source's folder is `~/.agents` — not the agent directory. Enabling has
      // to find that spelling, or its `+` loses to a `-` Pi applies last.
      writeFileSync(
        path.join(agentDir, 'settings.json'),
        JSON.stringify({ skills: ['-skills/agents-skill'] })
      )
      invalidateManagedPackages()

      const row = (await listManagedPackages({})).find((entry) => entry.name === 'agents-skill')
      assert.ok(row, 'the ~/.agents skill has no row')
      assert.equal(row.enabled, false)

      assert.equal((await setPackageEnabled(row.id, true)).ok, true)
      assert.deepEqual(settingsOf(path.join(agentDir, 'settings.json')).skills, [
        `+${path.resolve(skillFile)}`
      ])
      assert.equal((await listManagedPackages({})).find((entry) => entry.id === row.id)?.enabled, true)
    } finally {
      if (previousAgentDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR
      else process.env.PI_CODING_AGENT_DIR = previousAgentDirectory
      if (previousProfile === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = previousProfile
      if (previousHome === undefined) delete process.env.HOME
      else process.env.HOME = previousHome
      invalidateManagedPackages()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('guards listManagedPackages with a generation counter and invalidates managedSnapshot in finally across mutators', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'marketplace-gen-guard-'))
    const previousAgentDirectory = process.env.PI_CODING_AGENT_DIR
    try {
      const agentDir = path.join(dir, 'agent')
      const workspace = path.join(dir, 'workspace')
      mkdirSync(agentDir, { recursive: true })
      mkdirSync(path.join(workspace, '.pi'), { recursive: true })
      writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({ packages: ['npm:pkg-a'] }))
      writeFileSync(path.join(workspace, '.pi', 'settings.json'), JSON.stringify({ packages: ['npm:proj-a'] }))
      process.env.PI_CODING_AGENT_DIR = agentDir
      invalidateManagedPackages()

      // 1. Overlapping invalidation while listManagedPackages awaits project settings must NOT populate managedSnapshot.
      const pendingList = listManagedPackages({ cwd: workspace, trustProject: true })
      invalidateManagedPackages()
      const staleRows = await pendingList
      assert.ok(staleRows.some((row) => row.id === 'project:npm:proj-a'))
      assert.equal(
        getManagedPackageStats().kept,
        false,
        'an in-flight listManagedPackages invalidated mid-read must not cache a stale snapshot'
      )

      // 2. Concurrent listManagedPackages finishing during setPackageEnabled / removePackage / createResource
      //    must be invalidated by the mutator's finally block so post-mutation refreshes never hit stale cache.
      await listManagedPackages({ cwd: workspace, trustProject: true })
      assert.equal(getManagedPackageStats().kept, true)
      const togglePromise = setPackageEnabled('user:npm:pkg-a', false, workspace, true)
      await listManagedPackages({ cwd: workspace, trustProject: true })
      const toggled = await togglePromise
      assert.equal(toggled.ok, true)
      assert.equal(getManagedPackageStats().kept, false, 'setPackageEnabled must invalidate in finally')
      assert.equal(
        (await listManagedPackages({ cwd: workspace, trustProject: true })).find((r) => r.id === 'user:npm:pkg-a')?.enabled,
        false
      )

      const removePromise = removePackage('user:npm:pkg-a', workspace, true)
      await listManagedPackages({ cwd: workspace, trustProject: true })
      const removed = await removePromise
      assert.equal(removed.ok, true)
      assert.equal(getManagedPackageStats().kept, false, 'removePackage must invalidate in finally')
      assert.equal(
        (await listManagedPackages({ cwd: workspace, trustProject: true })).some((r) => r.id === 'user:npm:pkg-a'),
        false
      )

      const created = await createResource({ kind: 'skill', name: 'fresh-skill', description: 'Fresh' })
      assert.equal(created.ok, true)
      assert.equal(getManagedPackageStats().kept, false, 'createResource must invalidate in finally')
      assert.equal(
        (await listManagedPackages({ cwd: workspace, trustProject: true })).some((r) => r.name === 'fresh-skill'),
        true
      )

      // 3. Install mutators also invalidate in finally even when failing or rejecting.
      await listManagedPackages({ cwd: workspace, trustProject: true })
      assert.equal(getManagedPackageStats().kept, true)
      await assert.rejects(() => installGitRepository('not a repo'))
      assert.equal(getManagedPackageStats().kept, false)

      await listManagedPackages({ cwd: workspace, trustProject: true })
      assert.equal(getManagedPackageStats().kept, true)
      await assert.rejects(() => installNpmPackage('INVALID NAME WITH SPACES'))
      assert.equal(getManagedPackageStats().kept, false)

      await listManagedPackages({ cwd: workspace, trustProject: true })
      assert.equal(getManagedPackageStats().kept, true)
      await assert.rejects(() => installMarketplaceEntry(''))
      assert.equal(getManagedPackageStats().kept, false)
    } finally {
      if (previousAgentDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR
      else process.env.PI_CODING_AGENT_DIR = previousAgentDirectory
      invalidateManagedPackages()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
