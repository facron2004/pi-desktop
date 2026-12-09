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
import path from 'node:path'
import { tmpdir } from 'node:os'
import type { AppSettings, Workspace } from '../src/shared/types'
import { folderKey } from '../src/main/folder-key'
import { effectiveTrust, workspaceForCwd } from '../src/main/project-trust'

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
