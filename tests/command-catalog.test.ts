import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { PiCommand } from '@shared/types'
import {
  configureSkillCommandsCache,
  discoverSkillCommands,
  invalidateSkillCommandsCache,
  seedSkillCommandsCache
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
