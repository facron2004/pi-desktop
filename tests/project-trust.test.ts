/**
 * The project-trust choice belongs to one folder.
 *
 * Pi's `--approve` / `--no-approve` decides whether a project's own `.pi`
 * configuration (extensions, skills, settings, MCP servers) may load, and it is
 * a decision about a working directory. The app used to keep one switch for every
 * project; a workspace may now carry its own `trust`, written where the project is
 * created or edited. The Settings switch is the default for projects that have no
 * choice of their own, and for folders that are not projects at all.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import type { AppSettings, Workspace } from '../src/shared/types'
import { folderKey } from '../src/main/folder-key'
import { effectiveTrust, workspaceForCwd } from '../src/main/project-trust'
import { dedupeWorkspaces } from '../src/main/settings'

const workspace = (over: Partial<Workspace> & { path: string }): Workspace => ({
  id: over.id ?? over.path,
  path: over.path,
  name: over.name ?? 'project',
  lastOpenedAt: 1,
  ...over
})

const settings = (
  workspaces: Workspace[],
  trustProject: boolean
): Pick<AppSettings, 'workspaces' | 'trustProject'> => ({ workspaces, trustProject })

const alphaPath = path.resolve(tmpdir(), 'pi-desktop-trust', 'alpha')
const betaPath = path.resolve(tmpdir(), 'pi-desktop-trust', 'beta')
const extraPath = path.resolve(tmpdir(), 'pi-desktop-trust', 'alpha-extra')

test('a folder key ignores a trailing separator', () => {
  assert.equal(folderKey(`${alphaPath}${path.sep}`), folderKey(alphaPath))
})

test('a folder claimed twice resolves to its primary owner, whatever the list order', () => {
  // A hand-edited settings file can name one folder as project A's secondary
  // folder and project B's primary one. Trust has to answer with one owner, and
  // the primary claim is that owner; array order must not decide it.
  const secondary = workspace({ id: 'secondary', path: alphaPath, folders: [alphaPath, extraPath], trust: false })
  const primary = workspace({ id: 'primary', path: extraPath, trust: true })

  assert.equal(workspaceForCwd([secondary, primary], extraPath)?.id, 'primary')
  assert.equal(workspaceForCwd([primary, secondary], extraPath)?.id, 'primary')
  assert.equal(effectiveTrust(settings([secondary, primary], false), extraPath), true)
})

test('the workspace list repairs the folders a hand-edited file can hold', () => {
  const base = workspace({ id: 'alpha', path: alphaPath, folders: [alphaPath, ` ${extraPath} `, extraPath] })
  const repaired = dedupeWorkspaces([base])[0]
  assert.deepEqual(repaired?.folders, [extraPath], 'folders are trimmed, deduped and never the primary')

  const junk = { ...workspace({ id: 'junk', path: alphaPath }), folders: [42, null, {}, extraPath] as unknown as string[] }
  const cleaned = dedupeWorkspaces([junk])[0]
  assert.deepEqual(cleaned?.folders, [extraPath], 'a non-string folder is ignored')

  const degenerate = { ...workspace({ id: 'one', path: alphaPath }), folders: [alphaPath, alphaPath + path.sep] }
  const stripped = dedupeWorkspaces([degenerate])[0]
  assert.equal('folders' in (stripped ?? {}), false, 'a folder that is only the primary is not a second folder')

  const stringField = { ...workspace({ id: 'stringy', path: alphaPath }), folders: extraPath as unknown as string[] }
  const healed = dedupeWorkspaces([stringField])[0]
  assert.equal('folders' in (healed ?? {}), false, 'a string instead of a list is refused')
})

test('a workspace is found by its primary or by a secondary folder', () => {
  const alpha = workspace({ id: 'alpha', path: alphaPath, folders: [alphaPath, extraPath] })
  const beta = workspace({ id: 'beta', path: betaPath })

  assert.equal(workspaceForCwd([alpha, beta], alphaPath)?.id, 'alpha')
  assert.equal(workspaceForCwd([alpha, beta], extraPath)?.id, 'alpha')
  assert.equal(workspaceForCwd([alpha, beta], path.join(alphaPath, 'src')) , undefined)
  assert.equal(workspaceForCwd([alpha, beta], undefined), undefined)
  assert.equal(workspaceForCwd([alpha, beta], '   '), undefined)
})

test('the project answer wins over the Settings default', () => {
  const trusted = workspace({ id: 'trusted', path: alphaPath, trust: true })
  const untrusted = workspace({ id: 'untrusted', path: betaPath, trust: false })

  assert.equal(effectiveTrust(settings([trusted, untrusted], false), alphaPath), true)
  assert.equal(effectiveTrust(settings([trusted, untrusted], true), betaPath), false)
})

test('a project with no answer inherits the Settings default', () => {
  const inherits = workspace({ id: 'inherits', path: alphaPath })
  assert.equal(effectiveTrust(settings([inherits], true), alphaPath), true)
  assert.equal(effectiveTrust(settings([inherits], false), alphaPath), false)
})

test('a secondary folder uses its project answer, a stranger uses the default', () => {
  const alpha = workspace({ id: 'alpha', path: alphaPath, folders: [alphaPath, extraPath], trust: false })
  const beta = workspace({ id: 'beta', path: betaPath, trust: true })

  assert.equal(effectiveTrust(settings([alpha, beta], true), extraPath), false)
  assert.equal(effectiveTrust(settings([alpha, beta], false), path.resolve(tmpdir(), 'elsewhere')), false)
  assert.equal(effectiveTrust(settings([alpha, beta], true), path.resolve(tmpdir(), 'elsewhere')), true)
})

test('a chat with no project follows the default', () => {
  const alpha = workspace({ id: 'alpha', path: alphaPath, trust: true })
  assert.equal(effectiveTrust(settings([alpha], false), undefined), false)
  assert.equal(effectiveTrust(settings([alpha], true), ''), true)
})

test('deleting workspace trust returns an explicit choice back to the Settings default', () => {
  const explicit = workspace({ id: 'alpha', path: alphaPath, trust: false })
  assert.equal(effectiveTrust(settings([explicit], true), alphaPath), false)
  const reset = { ...explicit }
  delete reset.trust
  assert.equal(effectiveTrust(settings([reset], true), alphaPath), true)
  assert.equal(effectiveTrust(settings([reset], false), alphaPath), false)
})

test('per-project trust: false still matches when a workspace root traverses a symlink or junction', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-desktop-trust-link-'))
  try {
    const realProj = path.join(dir, 'real-project')
    const linkProj = path.join(dir, 'link-project')
    const realExtra = path.join(dir, 'real-extra')
    const linkExtra = path.join(dir, 'link-extra')
    mkdirSync(realProj, { recursive: true })
    mkdirSync(realExtra, { recursive: true })
    try {
      const linkType = process.platform === 'win32' ? 'junction' : 'dir'
      symlinkSync(realProj, linkProj, linkType)
      symlinkSync(realExtra, linkExtra, linkType)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP') {
        t.skip(`directory links unavailable (${code})`)
        return
      }
      throw error
    }

    const canonicalRealProj = realpathSync(realProj)
    const canonicalRealExtra = realpathSync(realExtra)

    // Registered via symlink/junction with trust: false while global trustProject: true;
    // resolveRuntimeCwd passes the realpath to PiRuntime and readAgentPresets.
    const linkedWs = workspace({
      id: 'linked',
      path: linkProj,
      folders: [linkExtra],
      trust: false
    })
    assert.equal(workspaceForCwd([linkedWs], canonicalRealProj)?.id, 'linked')
    assert.equal(effectiveTrust(settings([linkedWs], true), canonicalRealProj), false)
    assert.equal(workspaceForCwd([linkedWs], canonicalRealExtra)?.id, 'linked')
    assert.equal(effectiveTrust(settings([linkedWs], true), canonicalRealExtra), false)

    // Reverse direction: registered via real path, queried via symlink/junction.
    const realWs = workspace({ id: 'real', path: canonicalRealProj, trust: false })
    assert.equal(workspaceForCwd([realWs], linkProj)?.id, 'real')
    assert.equal(effectiveTrust(settings([realWs], true), linkProj), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
