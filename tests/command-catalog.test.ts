import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { PiCommand } from '@shared/types'
import {
  configureSkillCommandsCache,
  discoverSkillCommands,
  invalidateSkillCommandsCache,
  seedSkillCommandsCache,
  snapshotSkillCommandsCacheGuard
} from '../src/main/pi/command-catalog'

function writeSkill(dir: string, folder: string, frontmatter: string, body = 'Body\n'): string {
  const target = path.join(dir, folder)
  mkdirSync(target, { recursive: true })
  const file = path.join(target, 'SKILL.md')
  writeFileSync(file, `---\n${frontmatter}\n---\n${body}`, 'utf8')
  return file
}

test('discoverSkillCommands scans user/package/project skills directly and honors trustProject & precedence', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pi-cmd-catalog-'))
  const fakeHome = path.join(root, 'home')
  const agentDir = path.join(fakeHome, '.pi', 'agent')
  const workspace = path.join(root, 'workspace')
  const localPkg = path.join(root, 'local-pkg')
  const npmPkg = path.join(agentDir, 'npm', 'node_modules', '@acme', 'kit')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  mkdirSync(path.join(workspace, '.git'), { recursive: true })

  const prevAgentDir = process.env.PI_CODING_AGENT_DIR
  const prevHome = process.env.HOME
  process.env.PI_CODING_AGENT_DIR = agentDir
  process.env.HOME = fakeHome
  configureSkillCommandsCache(null)
  invalidateSkillCommandsCache()
  t.after(() => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    configureSkillCommandsCache(null)
    invalidateSkillCommandsCache()
    rmSync(root, { recursive: true, force: true })
  })

  // User skills under ~/.pi/agent/skills and ~/.agents/skills.
  writeSkill(
    path.join(agentDir, 'skills'),
    'alpha',
    'name: alpha\ndescription: User alpha skill'
  )
  writeSkill(
    path.join(agentDir, 'skills'),
    'shared',
    'name: shared\ndescription: User shared version'
  )
  // Ignored directory via .gitignore inside skills root.
  writeFileSync(path.join(agentDir, 'skills', '.gitignore'), 'ignored-dir/\n', 'utf8')
  writeSkill(
    path.join(agentDir, 'skills'),
    'ignored-dir',
    'name: ignored\ndescription: Should be ignored'
  )
  writeSkill(
    path.join(fakeHome, '.agents', 'skills'),
    'agent-skill',
    'name: agent-skill\ndescription: >\n  Folded multi-line\n  description'
  )

  // Package skills: npm package with pi.skills manifest + local package with convention skills/.
  mkdirSync(npmPkg, { recursive: true })
  writeFileSync(
    path.join(npmPkg, 'package.json'),
    JSON.stringify({ name: '@acme/kit', pi: { skills: ['custom-skills'] } }),
    'utf8'
  )
  writeSkill(
    path.join(npmPkg, 'custom-skills'),
    'pkg-npm',
    'name: pkg-npm\ndescription: From npm package'
  )
  writeSkill(
    path.join(localPkg, 'skills'),
    'pkg-local',
    'name: pkg-local\ndescription: From local package'
  )
  writeFileSync(
    path.join(agentDir, 'settings.json'),
    JSON.stringify({ packages: ['npm:@acme/kit@1.0.0', localPkg] }),
    'utf8'
  )

  // Project-local skills (must only load when trustProject === true).
  writeSkill(
    path.join(workspace, '.pi', 'skills'),
    'project-only',
    'name: project-only\ndescription: Project skill'
  )
  writeSkill(
    path.join(workspace, '.pi', 'skills'),
    'shared',
    'name: shared\ndescription: Project wins collision'
  )
  writeSkill(
    path.join(workspace, '.agents', 'skills'),
    'project-agent',
    'name: project-agent\ndescription: Project agents skill'
  )

  // Untrusted: project skills are hidden, user & package skills load.
  const untrusted = await discoverSkillCommands(workspace, undefined, false)
  const untrustedByName = new Map(untrusted.map((c) => [c.name, c]))
  assert.deepEqual(
    [...untrustedByName.keys()].sort(),
    ['skill:agent-skill', 'skill:alpha', 'skill:pkg-local', 'skill:pkg-npm', 'skill:shared']
  )
  assert.equal(untrustedByName.get('skill:shared')?.description, 'User shared version')
  assert.equal(untrustedByName.get('skill:agent-skill')?.description, 'Folded multi-line description\n')

  // Trusted: project skills appear and override user skill on name collision.
  const trusted = await discoverSkillCommands(workspace, undefined, true)
  const trustedByName = new Map(trusted.map((c) => [c.name, c]))
  assert.deepEqual(
    [...trustedByName.keys()].sort(),
    [
      'skill:agent-skill',
      'skill:alpha',
      'skill:pkg-local',
      'skill:pkg-npm',
      'skill:project-agent',
      'skill:project-only',
      'skill:shared'
    ]
  )
  assert.equal(trustedByName.get('skill:shared')?.description, 'Project wins collision')
})

test('stat-validated cache invalidates immediately on SKILL.md edit, addition, or removal, and persists across restarts', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pi-cmd-cache-'))
  const fakeHome = path.join(root, 'home')
  const agentDir = path.join(fakeHome, '.pi', 'agent')
  const workspace = path.join(root, 'workspace')
  const cacheFile = path.join(root, 'skill-catalog-cache.json')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(workspace, { recursive: true })

  const prevAgentDir = process.env.PI_CODING_AGENT_DIR
  const prevHome = process.env.HOME
  process.env.PI_CODING_AGENT_DIR = agentDir
  process.env.HOME = fakeHome
  configureSkillCommandsCache(cacheFile)
  invalidateSkillCommandsCache()
  t.after(() => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    configureSkillCommandsCache(null)
    invalidateSkillCommandsCache()
    rmSync(root, { recursive: true, force: true })
  })

  const skillFile = writeSkill(
    path.join(agentDir, 'skills'),
    'beta',
    'name: beta\ndescription: Version one'
  )

  const first = await discoverSkillCommands(workspace, undefined, false)
  assert.equal(first.length, 1)
  assert.equal(first[0]?.description, 'Version one')

  // Simulate an in-place edit (different size + mtime) -> invalidated immediately without waiting for TTL.
  writeFileSync(skillFile, '---\nname: beta\ndescription: Version two updated\n---\nBody\n', 'utf8')
  const future = new Date(Date.now() + 5000)
  utimesSync(skillFile, future, future)

  const afterEdit = await discoverSkillCommands(workspace, undefined, false)
  assert.equal(afterEdit[0]?.description, 'Version two updated')

  // Adding a second skill invalidates the directory stat immediately.
  writeSkill(path.join(agentDir, 'skills'), 'gamma', 'name: gamma\ndescription: Third skill')
  const afterAdd = await discoverSkillCommands(workspace, undefined, false)
  assert.deepEqual(afterAdd.map((c) => c.name).sort(), ['skill:beta', 'skill:gamma'])

  // Simulate restart: reset diskCacheLoaded by re-configuring cacheFile without deleting the file,
  // and prove a live query callback is NOT called because the persistent disk snapshot validates fresh.
  let liveCalled = 0
  configureSkillCommandsCache(cacheFile)
  // Clear only memory map via fresh cache load by querying with a live callback that would fire on miss.
  const restarted = await discoverSkillCommands(workspace, undefined, false, {
    queryLiveCommands: async () => {
      liveCalled += 1
      return []
    }
  })
  assert.equal(liveCalled, 0, 'fresh stat-validated cache should hit without calling queryLiveCommands')
  assert.deepEqual(restarted.map((c) => c.name).sort(), ['skill:beta', 'skill:gamma'])
})

test('Tier 2 queryLiveCommands and seedSkillCommandsCache reuse warm runtime answers without spawning', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pi-cmd-live-'))
  const fakeHome = path.join(root, 'home')
  const agentDir = path.join(fakeHome, '.pi', 'agent')
  const workspace = path.join(root, 'workspace')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(workspace, { recursive: true })

  const prevAgentDir = process.env.PI_CODING_AGENT_DIR
  const prevHome = process.env.HOME
  process.env.PI_CODING_AGENT_DIR = agentDir
  process.env.HOME = fakeHome
  configureSkillCommandsCache(null)
  invalidateSkillCommandsCache()
  t.after(() => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    configureSkillCommandsCache(null)
    invalidateSkillCommandsCache()
    rmSync(root, { recursive: true, force: true })
  })

  const liveList: PiCommand[] = [
    { name: 'compact', source: 'extension', description: 'Non-skill' },
    { name: 'skill:from-live', source: 'skill', description: 'Answered by live runtime' }
  ]

  let queries = 0
  const fromLive = await discoverSkillCommands(workspace, undefined, false, {
    queryLiveCommands: async () => {
      queries += 1
      return liveList
    }
  })
  assert.equal(queries, 1)
  assert.deepEqual(fromLive.map((c) => c.name), ['skill:from-live'])

  // Second call hits Tier 1 stat-validated cache without re-querying the live runtime.
  const cached = await discoverSkillCommands(workspace, undefined, false, {
    queryLiveCommands: async () => {
      queries += 1
      return liveList
    }
  })
  assert.equal(queries, 1)
  assert.deepEqual(cached.map((c) => c.name), ['skill:from-live'])

  // Passive seeding via seedSkillCommandsCache populates Tier 1 for customPiPath too.
  seedSkillCommandsCache(workspace, '/custom/pi', false, [
    { name: 'skill:seeded', source: 'skill', description: 'Seeded passively' }
  ])
  const seeded = await discoverSkillCommands(workspace, '/custom/pi', false, {
    queryLiveCommands: async () => {
      throw new Error('should not be called after passive seed')
    }
  })
  assert.deepEqual(seeded.map((c) => c.name), ['skill:seeded'])
})

test('symlink directory cycles terminate cleanly and Tier 2 watches baseDir parent for sibling additions', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pi-cmd-cycle-'))
  const fakeHome = path.join(root, 'home')
  const agentDir = path.join(fakeHome, '.pi', 'agent')
  const skillsDir = path.join(agentDir, 'skills')
  const pkgSkillsDir = path.join(root, 'pkg', 'skills')
  const workspace = path.join(root, 'workspace')
  mkdirSync(skillsDir, { recursive: true })
  mkdirSync(pkgSkillsDir, { recursive: true })
  mkdirSync(workspace, { recursive: true })

  const prevAgentDir = process.env.PI_CODING_AGENT_DIR
  const prevHome = process.env.HOME
  process.env.PI_CODING_AGENT_DIR = agentDir
  process.env.HOME = fakeHome
  configureSkillCommandsCache(null)
  invalidateSkillCommandsCache()
  t.after(() => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    configureSkillCommandsCache(null)
    invalidateSkillCommandsCache()
    rmSync(root, { recursive: true, force: true })
  })

  writeSkill(skillsDir, 'real-skill', 'name: real-skill\ndescription: Survives symlink cycle')
  const nested = path.join(skillsDir, 'nested')
  mkdirSync(nested, { recursive: true })
  // Create a cycle pointing back to the skills root (junction works without admin on Windows).
  const cycleLink = path.join(nested, 'loop-back')
  symlinkSync(skillsDir, cycleLink, process.platform === 'win32' ? 'junction' : 'dir')

  const discovered = await discoverSkillCommands(workspace, undefined, false)
  assert.deepEqual(discovered.map((c) => c.name), ['skill:real-skill'])

  // Tier 2 / Tier 4 watched paths include dirname(baseDir) so adding a sibling
  // skill directory inside a package invalidates the cached list immediately.
  invalidateSkillCommandsCache()
  const pkgSkillFile = writeSkill(pkgSkillsDir, 'one', 'name: pkg-one\ndescription: First pkg skill')
  let liveCalls = 0
  const first = await discoverSkillCommands(workspace, undefined, false, {
    queryLiveCommands: async () => {
      liveCalls += 1
      return [
        {
          name: 'skill:pkg-one',
          description: 'First pkg skill',
          source: 'skill',
          sourceInfo: { path: pkgSkillFile, baseDir: path.dirname(pkgSkillFile) }
        }
      ]
    }
  })
  assert.equal(liveCalls, 1)
  assert.deepEqual(first.map((c) => c.name), ['skill:pkg-one'])

  // Add a sibling skill directory under pkg/skills -> mtime of dirname(baseDir) changes -> cache misses!
  writeSkill(pkgSkillsDir, 'two', 'name: pkg-two\ndescription: Second pkg skill')
  const future = new Date(Date.now() + 5000)
  utimesSync(pkgSkillsDir, future, future)

  const second = await discoverSkillCommands(workspace, undefined, false, {
    queryLiveCommands: async () => {
      liveCalls += 1
      return [
        {
          name: 'skill:pkg-one',
          description: 'First pkg skill',
          source: 'skill',
          sourceInfo: { path: pkgSkillFile, baseDir: path.dirname(pkgSkillFile) }
        },
        {
          name: 'skill:pkg-two',
          description: 'Second pkg skill',
          source: 'skill',
          sourceInfo: { path: path.join(pkgSkillsDir, 'two', 'SKILL.md'), baseDir: path.join(pkgSkillsDir, 'two') }
        }
      ]
    }
  })
  assert.equal(liveCalls, 2, 'adding a sibling skill under dirname(baseDir) must invalidate Tier 2 cache')
  assert.deepEqual(second.map((c) => c.name).sort(), ['skill:pkg-one', 'skill:pkg-two'])
})

test('concurrent invalidation or mutation during async discovery or passive seed never poisons memory or disk cache', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pi-cmd-race-'))
  const fakeHome = path.join(root, 'home')
  const agentDir = path.join(fakeHome, '.pi', 'agent')
  const skillsDir = path.join(agentDir, 'skills')
  const workspace = path.join(root, 'workspace')
  const diskCache = path.join(root, 'skill-catalog-cache.json')
  mkdirSync(skillsDir, { recursive: true })
  mkdirSync(workspace, { recursive: true })

  const prevAgentDir = process.env.PI_CODING_AGENT_DIR
  const prevHome = process.env.HOME
  process.env.PI_CODING_AGENT_DIR = agentDir
  process.env.HOME = fakeHome
  configureSkillCommandsCache(diskCache)
  invalidateSkillCommandsCache()
  t.after(() => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    configureSkillCommandsCache(null)
    invalidateSkillCommandsCache()
    rmSync(root, { recursive: true, force: true })
  })

  writeSkill(skillsDir, 'before-skill', 'name: before-skill\ndescription: Present before mutation')

  // 1. Start an async Tier 2 discovery and invalidate while it is in flight.
  let releaseLive!: (value: PiCommand[]) => void
  let startedLive!: () => void
  const liveStarted = new Promise<void>((resolve) => { startedLive = resolve })
  const staleDiscovery = discoverSkillCommands(workspace, undefined, false, {
    queryLiveCommands: () => {
      startedLive()
      return new Promise<PiCommand[]>((resolve) => { releaseLive = resolve })
    }
  })
  await liveStarted

  // Package/resource mutation writes a new skill and invalidates cache mid-flight.
  writeSkill(skillsDir, 'after-skill', 'name: after-skill\ndescription: Added during in-flight discovery')
  const future = new Date(Date.now() + 5000)
  utimesSync(skillsDir, future, future)
  invalidateSkillCommandsCache()

  // Resolving the stale discovery must NOT store stale pre-mutation skills into memory or disk cache.
  releaseLive([{ name: 'skill:before-skill', description: 'Stale', source: 'skill' }])
  const staleResult = await staleDiscovery
  assert.deepEqual(staleResult.map((c) => c.name), ['skill:before-skill'])
  assert.equal(existsSync(diskCache), false, 'stale in-flight discovery must not persist to disk cache')

  // Next discovery must not hit a poisoned cache; it sees both skills from disk.
  const fresh = await discoverSkillCommands(workspace, undefined, false)
  assert.deepEqual(fresh.map((c) => c.name).sort(), ['skill:after-skill', 'skill:before-skill'])

  // 2. Passive seedSkillCommandsCache with a pre-request guard rejects stale results after invalidation or fingerprint change.
  invalidateSkillCommandsCache()
  const guardBeforeInvalidation = snapshotSkillCommandsCacheGuard(workspace, false)
  invalidateSkillCommandsCache()
  seedSkillCommandsCache(
    workspace,
    '/custom/pi',
    false,
    [{ name: 'skill:stale-seed', description: 'Stale seed', source: 'skill' }],
    guardBeforeInvalidation
  )
  assert.equal(existsSync(diskCache), false, 'seedSkillCommandsCache must skip store when generation changed')

  const guardBeforeMutation = snapshotSkillCommandsCacheGuard(workspace, false)
  writeSkill(skillsDir, 'third-skill', 'name: third-skill\ndescription: Fingerprint changed')
  const future2 = new Date(Date.now() + 10000)
  utimesSync(skillsDir, future2, future2)
  seedSkillCommandsCache(
    workspace,
    '/custom/pi',
    false,
    [{ name: 'skill:stale-fingerprint', description: 'Stale seed', source: 'skill' }],
    guardBeforeMutation
  )
  assert.equal(existsSync(diskCache), false, 'seedSkillCommandsCache must skip store when rootFingerprint changed')

  // ipc.ts must capture snapshotSkillCommandsCacheGuard before awaiting supervisor.request('get_commands').
  const ipcSource = readFileSync(path.resolve(process.cwd(), 'src/main/ipc.ts'), 'utf8')
  const guardPos = ipcSource.indexOf('snapshotSkillCommandsCacheGuard(')
  const requestPos = ipcSource.indexOf(
    'await supervisor.request(key, command, safePayload, timeoutMs, hint)',
    guardPos
  )
  assert.ok(guardPos > 0 && requestPos > guardPos, 'ipc.ts must snapshot guard before awaiting get_commands RPC')
  const seedPos = ipcSource.indexOf('seedSkillCommandsCache(', requestPos)
  assert.ok(seedPos > requestPos, 'ipc.ts must pass captured guard to seedSkillCommandsCache after RPC')
})

test('Tier 3 handles unambiguous package object entries (skills: [], skills: undefined, autoload: false) without RPC', async (t) => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pi-cmd-catalog-pkgobj-'))
  const prevAgent = process.env.PI_CODING_AGENT_DIR
  const prevHome = process.env.HOME
  t.after(() => {
    configureSkillCommandsCache(null)
    invalidateSkillCommandsCache()
    if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = prevAgent
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    rmSync(tmp, { recursive: true, force: true })
  })

  const fakeHome = path.join(tmp, 'home')
  const agentDir = path.join(fakeHome, '.pi', 'agent')
  const workspace = path.join(tmp, 'workspace')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  process.env.HOME = fakeHome
  process.env.PI_CODING_AGENT_DIR = agentDir

  // Package 1: skills explicitly disabled via skills: []
  const disabledPkg = path.join(tmp, 'pkg-disabled')
  writeSkill(path.join(disabledPkg, 'skills'), 'hidden-skill', 'name: hidden-skill\ndescription: Should be skipped')

  // Package 2: object entry with skills: undefined and pi.extensions manifest -> falls back to skills/
  const defaultPkg = path.join(tmp, 'pkg-default')
  mkdirSync(defaultPkg, { recursive: true })
  writeFileSync(path.join(defaultPkg, 'package.json'), JSON.stringify({ name: 'pkg-default', pi: { extensions: ['./ext.js'] } }))
  writeSkill(path.join(defaultPkg, 'skills'), 'visible-skill', 'name: visible-skill\ndescription: Loaded from convention skills dir')

  // Package 3: autoload: false with empty skills -> contributes no skills
  const noAutoloadPkg = path.join(tmp, 'pkg-no-autoload')
  writeSkill(path.join(noAutoloadPkg, 'skills'), 'autoload-off', 'name: autoload-off\ndescription: Should not load')

  writeFileSync(
    path.join(agentDir, 'settings.json'),
    JSON.stringify({
      packages: [
        { source: disabledPkg, extensions: [], skills: [], prompts: [], themes: [] },
        { source: defaultPkg, extensions: [] },
        { source: noAutoloadPkg, autoload: false, skills: [] }
      ]
    })
  )

  configureSkillCommandsCache(null)
  invalidateSkillCommandsCache()
  const commands = await discoverSkillCommands(workspace, undefined, false)
  assert.deepEqual(commands.map((c) => c.name), ['skill:visible-skill'])
})
