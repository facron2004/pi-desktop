import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  APP_USER_DATA_NAME,
  isProjectlessPath,
  isolateUserDataEnvironment,
  LEGACY_MIGRATION_MARKER,
  LEGACY_USER_DATA_NAME,
  legacyUserDataDir,
  migrateLegacyUserData,
  projectlessPaths,
  resolveDefaultUserDataDir
} from '../src/main/user-data'

test('userData isolation redirects the home and Pi config roots into the sandbox', () => {
  const env: NodeJS.ProcessEnv = {
    HOME: 'C:/Users/real',
    USERPROFILE: 'C:/Users/real',
    PI_CODING_AGENT_DIR: 'C:/Users/real/.pi/agent',
    PI_CODING_AGENT_SESSION_DIR: 'C:/Users/real/.pi/agent/sessions'
  }
  const userData = path.resolve('isolated-user-data')
  const home = path.join(userData, 'home')
  const agent = path.join(home, '.pi', 'agent')

  isolateUserDataEnvironment(userData, env)

  assert.equal(env.HOME, home)
  assert.equal(env.USERPROFILE, home)
  assert.equal(env.PI_CODING_AGENT_DIR, agent)
  assert.equal(env.PI_CODING_AGENT_SESSION_DIR, path.join(agent, 'sessions'))
})

test('package.json productName and app-main pin userData to Pi Desktop before taking the single-instance lock', () => {
  const pkg = JSON.parse(readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')) as {
    name?: string
    productName?: string
  }
  assert.equal(pkg.productName, APP_USER_DATA_NAME)
  assert.notEqual(
    APP_USER_DATA_NAME.toLowerCase(),
    LEGACY_USER_DATA_NAME.toLowerCase(),
    'userData directory must stay distinct from pi-desktop / PI-Desktop even on case-insensitive filesystems'
  )

  const appMain = readFileSync(path.join(process.cwd(), 'src/main/app-main.ts'), 'utf8')
  const setUserDataAt = appMain.indexOf('const defaultUserData = resolveDefaultUserDataDir(')
  const lockAt = appMain.indexOf('const primaryInstance = claimSingleInstance()')
  assert.ok(setUserDataAt >= 0 && lockAt > setUserDataAt, 'default userData must be configured before claimSingleInstance()')
})

test('legacyUserDataDir and projectlessPaths recognize legacy chats only for the standard profile', () => {
  const appData = path.resolve('fake-roaming')
  const userData = resolveDefaultUserDataDir(appData)
  assert.equal(path.basename(userData), APP_USER_DATA_NAME)

  const legacy = legacyUserDataDir(userData, appData, {})
  assert.equal(legacy, path.join(appData, LEGACY_USER_DATA_NAME))

  // Harness / test isolation must never look back at the legacy roaming folder.
  assert.equal(legacyUserDataDir(userData, appData, { PI_DESKTOP_USER_DATA: userData }), null)
  assert.equal(legacyUserDataDir(path.join(appData, 'custom-dir'), appData, {}), null)

  const roots = projectlessPaths(userData, appData, {})
  assert.deepEqual(roots, [
    path.join(userData, 'chats'),
    path.join(appData, LEGACY_USER_DATA_NAME, 'chats')
  ])
  assert.equal(isProjectlessPath(path.join(userData, 'chats'), userData, appData, {}), true)
  assert.equal(isProjectlessPath(path.join(appData, LEGACY_USER_DATA_NAME, 'chats'), userData, appData, {}), true)
  if (process.platform === 'win32') {
    assert.equal(isProjectlessPath(path.join(appData, 'PI-Desktop', 'chats'), userData, appData, {}), true)
  }
  assert.equal(isProjectlessPath(path.join(appData, 'other-project'), userData, appData, {}), false)
  assert.equal(
    isProjectlessPath(path.join(appData, LEGACY_USER_DATA_NAME, 'chats'), userData, appData, {
      PI_DESKTOP_USER_DATA: userData
    }),
    false
  )
})

test('migrateLegacyUserData copies only Pi Desktop data non-destructively even when target already has Chromium files', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-user-data-migrate-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  const legacy = path.join(root, 'PI-Desktop')
  const target = path.join(root, APP_USER_DATA_NAME)
  const outside = path.join(root, 'outside-secret.txt')
  await writeFile(outside, 'must-not-copy', 'utf8')

  // Target already exists with Chromium bootstrap files (no settings.json yet).
  await mkdir(path.join(target, 'GPUPersistentCache'), { recursive: true })
  await writeFile(path.join(target, 'Local State'), '{"chromium":true}', 'utf8')

  // Legacy holds a mix of Pi Desktop state, foreign PI-Desktop files, Chromium
  // lock/profile files, and heavy rebuildable caches.
  await mkdir(path.join(legacy, 'memories', 'sub'), { recursive: true })
  await mkdir(path.join(legacy, 'chats'), { recursive: true })
  await mkdir(path.join(legacy, 'browser-use'), { recursive: true })
  await mkdir(path.join(legacy, 'pi-cli'), { recursive: true })
  await mkdir(path.join(legacy, 'Cache'), { recursive: true })
  await writeFile(path.join(legacy, 'settings.json'), '{"theme":"dark"}', 'utf8')
  await writeFile(path.join(legacy, 'side-chats.json'), '{"version":1,"bindings":{}}', 'utf8')
  await writeFile(path.join(legacy, 'im-channels.json'), '{"channels":[]}', 'utf8')
  await writeFile(path.join(legacy, 'memories', 'sub', 'note.md'), 'remembered', 'utf8')
  await writeFile(path.join(legacy, 'chats', 'draft.html'), '<h1>hi</h1>', 'utf8')
  await writeFile(path.join(legacy, 'browser-use', 'state.json'), '{"ok":true}', 'utf8')
  // Foreign / Chromium / cache files that must NOT be copied.
  await writeFile(path.join(legacy, 'storage-location.json'), '{"otherApp":true}', 'utf8')
  await writeFile(path.join(legacy, '.updaterId'), 'foreign-id', 'utf8')
  await writeFile(path.join(legacy, 'lockfile'), 'locked-by-other-app', 'utf8')
  await writeFile(path.join(legacy, 'Preferences'), '{"otherChromium":true}', 'utf8')
  await writeFile(path.join(legacy, 'pi-cli', 'current.json'), '{"version":"1.12.0"}', 'utf8')
  await writeFile(path.join(legacy, 'Cache', 'blob'), 'cache', 'utf8')

  // Attempt a symlink escape inside chats (skip if OS disallows symlinks).
  let createdSymlink = false
  try {
    await symlink(outside, path.join(legacy, 'chats', 'escape.txt'))
    createdSymlink = true
  } catch {
    /* Windows without developer mode may refuse file symlinks */
  }

  const first = await migrateLegacyUserData({ userData: target, legacyDir: legacy })
  assert.equal(first.status, 'migrated')
  assert.deepEqual(first.failed, [])

  // Pi Desktop state copied accurately.
  assert.equal(await readFile(path.join(target, 'settings.json'), 'utf8'), '{"theme":"dark"}')
  assert.equal(await readFile(path.join(target, 'side-chats.json'), 'utf8'), '{"version":1,"bindings":{}}')
  assert.equal(await readFile(path.join(target, 'im-channels.json'), 'utf8'), '{"channels":[]}')
  assert.equal(await readFile(path.join(target, 'memories', 'sub', 'note.md'), 'utf8'), 'remembered')
  assert.equal(await readFile(path.join(target, 'chats', 'draft.html'), 'utf8'), '<h1>hi</h1>')
  assert.equal(await readFile(path.join(target, 'browser-use', 'state.json'), 'utf8'), '{"ok":true}')
  assert.equal(existsSync(path.join(target, LEGACY_MIGRATION_MARKER)), true)

  // Foreign, Chromium, cache, and symlinked entries were NOT copied.
  assert.equal(existsSync(path.join(target, 'storage-location.json')), false)
  assert.equal(existsSync(path.join(target, '.updaterId')), false)
  assert.equal(existsSync(path.join(target, 'lockfile')), false)
  assert.equal(existsSync(path.join(target, 'Preferences')), false)
  assert.equal(existsSync(path.join(target, 'pi-cli')), false)
  assert.equal(existsSync(path.join(target, 'Cache')), false)
  if (createdSymlink) {
    assert.equal(existsSync(path.join(target, 'chats', 'escape.txt')), false)
  }

  // Legacy directory was left untouched for the other app.
  assert.equal(await readFile(path.join(legacy, 'storage-location.json'), 'utf8'), '{"otherApp":true}')
  assert.equal(await readFile(path.join(legacy, 'settings.json'), 'utf8'), '{"theme":"dark"}')

  // Second run short-circuits immediately via the marker.
  const second = await migrateLegacyUserData({ userData: target, legacyDir: legacy })
  assert.equal(second.status, 'already-migrated')
  assert.deepEqual(second.copied, [])
})

test('migrateLegacyUserData never overwrites an already-initialized Pi Desktop profile', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-user-data-init-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  const legacy = path.join(root, LEGACY_USER_DATA_NAME)
  const target = path.join(root, APP_USER_DATA_NAME)
  await mkdir(legacy, { recursive: true })
  await mkdir(target, { recursive: true })
  await writeFile(path.join(legacy, 'settings.json'), '{"theme":"light"}', 'utf8')
  await writeFile(path.join(legacy, 'hooks.json'), '{"hooks":[1]}', 'utf8')
  await writeFile(path.join(target, 'settings.json'), '{"theme":"dark"}', 'utf8')

  const result = await migrateLegacyUserData({ userData: target, legacyDir: legacy })
  assert.equal(result.status, 'already-initialized')
  assert.equal(await readFile(path.join(target, 'settings.json'), 'utf8'), '{"theme":"dark"}')
  assert.equal(existsSync(path.join(target, 'hooks.json')), false)
})
