import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  aclChildrenSecured,
  needsUserDataAclSweep,
  parseWindowsUserSid,
  parseWindowsUserName,
  secureUserDataDirectory,
  secureUserDataDirectoryAsync,
  SettingsStore,
  windowsRootDirectory,
  windowsUserDataAclCommands,
  windowsUserDataAclSecure,
  windowsSystemDirectory,
  windowsUserDataChildAclCommands,
  dedupeWorkspaces
} from '../src/main/settings'
import { emojiFontCandidates } from '../src/main/emoji-font'
import { findCscCompiler } from '../src/main/pi/computer-use'
import type { Workspace } from '../src/shared/types'

const workspace = (id: string, path: string, lastOpenedAt: number): Workspace => ({
  id,
  path,
  name: id,
  lastOpenedAt
})

/**
 * `whoami` / `icacls` by their full path, the way `settings.ts` runs them.
 *
 * A bare name is resolved through `PATH`, and a shell that puts its own
 * `whoami` first (Git Bash ships one that has no `/user`) fails the call
 * while the app — which never looks at `PATH` for these — works.
 */
const system32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32')
const whoami = path.join(system32, 'whoami.exe')
const icacls = path.join(system32, 'icacls.exe')

/**
 * Whether this machine can run the ACL tools at all.
 *
 * `icacls` is a privileged tool: an agent sandbox can refuse to start it, and a
 * test that then throws from inside the repair says "the repair is broken" when
 * the truth is "this machine cannot ask". Reported as a skip rather than a pass,
 * so the difference stays visible.
 */
function aclToolsAvailable(): boolean {
  try {
    execFileSync(icacls, ['/?'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

test('the data-folder gate finds the system tools without SystemRoot', () => {
  if (process.platform !== 'win32') return
  // An installer can rewrite the machine's environment block and leave neither
  // `SystemRoot` nor a usable `windir` behind (`windir` is sometimes the literal
  // `%SystemRoot%`). The gate used to stop there, before a single tool ran; the
  // candidates are now checked by the tool existing, so the launch survives.
  assert.match(windowsSystemDirectory({}) ?? '', /system32$/i)
  assert.match(windowsSystemDirectory({ windir: '%SystemRoot%' }) ?? '', /system32$/i)
  assert.equal(
    windowsSystemDirectory({ SystemRoot: '%NOPE%', windir: '%SystemRoot%' }),
    windowsSystemDirectory({})
  )
  // A block that points somewhere real is still used.
  const real = process.env.SystemRoot ?? 'C:\\Windows'
  assert.equal(
    (windowsSystemDirectory({ SystemRoot: real }) ?? '').toLowerCase(),
    path.join(real, 'System32').toLowerCase()
  )
})

/**
 * The folder the mocked `app.getPath('userData')` points at.
 *
 * It is created rather than assumed: a clean CI runner has no `C:\tmp`, and the
 * settings tests failed there with ENOENT before this. Nothing else depends on
 * the folder existing up front, so creating it is all the tests need.
 */
const SETTINGS_DIRECTORY = 'C:/tmp'
mkdirSync(SETTINGS_DIRECTORY, { recursive: true })

/** A settings file inside {@link SETTINGS_DIRECTORY}. */
const settingsFile = (fileName: string): string => path.join(SETTINGS_DIRECTORY, fileName)

test('user data directory permissions are restricted on POSIX', { skip: process.platform === 'win32' ? 'POSIX permissions only' : false }, () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'pi-user-data-permissions-'))
  try {
    chmodSync(directory, 0o755)
    assert.equal(secureUserDataDirectory(directory), true)
    assert.equal(statSync(directory).mode & 0o777, 0o700)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('user data directory restriction reports an unusable path on POSIX', { skip: process.platform === 'win32' ? 'POSIX permissions only' : false }, () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-user-data-invalid-'))
  const file = path.join(root, 'not-a-directory')
  try {
    writeFileSync(file, 'data')
    assert.equal(secureUserDataDirectory(file), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('user data security refuses a filesystem root', () => {
  assert.equal(secureUserDataDirectory(path.parse(path.resolve('/')).root), false)
})

test('Windows user SID parsing uses the stable CSV SID field', () => {
  assert.equal(
    parseWindowsUserSid('"DOMAIN\\user,name","S-1-5-21-123-456-789-1001"\r\n'),
    'S-1-5-21-123-456-789-1001'
  )
  assert.equal(parseWindowsUserSid('unexpected output'), undefined)
  assert.equal(
    parseWindowsUserName('"DOMAIN\\user,name","S-1-5-21-123-456-789-1001"\r\n'),
    'DOMAIN\\user,name'
  )
  assert.equal(parseWindowsUserName('unexpected output'), undefined)
})

test('Windows user-data ACL plan secures the root without walking its children', () => {
  const directory = 'C:\\Users\\user\\AppData\\Roaming\\Pi Desktop'
  const commands = windowsUserDataAclCommands(directory, 'S-1-5-21-123-456-789-1001')
  assert.deepEqual(commands, [
    [directory, '/reset', '/Q', '/L'],
    [directory, '/inheritance:r', '/Q', '/L'],
    [
      directory,
      '/grant:r',
      '*S-1-5-21-123-456-789-1001:(OI)(CI)F',
      '*S-1-5-18:(OI)(CI)F',
      '*S-1-5-32-544:(OI)(CI)F',
      '/Q',
      '/L'
    ]
  ])
  // The recursive pass is its own one-time command, not part of every launch.
  assert.deepEqual(windowsUserDataChildAclCommands(directory), [
    [path.win32.join(directory, '*'), '/reset', '/T', '/C', '/L', '/Q']
  ])
})

test('Windows ACL validation allowlists exact principals instead of substring matches', () => {
  const account = 'DOMAIN\\user'
  const sid = 'S-1-5-21-123-456-789-1001'
  const secured = [
    'C:\\data',
    '    DOMAIN\\user:(OI)(CI)(F)',
    '    NT AUTHORITY\\SYSTEM:(OI)(CI)(F)',
    '    BUILTIN\\Administrators:(OI)(CI)(F)'
  ].join('\r\n')
  assert.equal(windowsUserDataAclSecure(secured, account, sid), true)
  assert.equal(windowsUserDataAclSecure(`${secured}\r\n    Everyone:(OI)(CI)(F)`, account, sid), false)
  assert.equal(windowsUserDataAclSecure(`${secured}\r\n    DOMAIN\\user-other:(OI)(CI)(F)`, account, sid), false)
  assert.equal(windowsUserDataAclSecure(`${secured}\r\n    DOMAIN\\other:(OI)(CI)(RX)`, account, sid), false)
  assert.equal(windowsUserDataAclSecure(secured.replace('DOMAIN\\user', 'DOMAIN\\user-other'), account, sid), false)
  assert.equal(windowsUserDataAclSecure(secured.replace('(OI)(CI)(F)', '(I)(OI)(CI)(F)'), account, sid), false)
})

test('Windows user-data ACL repair removes an extra Everyone full-control ACE', (t) => {
  if (process.platform !== 'win32') return
  if (!aclToolsAvailable()) return t.skip('this machine cannot run icacls')
  const directory = mkdtempSync(path.join(tmpdir(), 'pi-user-data-acl-extra-principal-'))
  try {
    const identity = execFileSync(whoami, ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' })
    const account = parseWindowsUserName(identity)
    const sid = parseWindowsUserSid(identity)
    assert.ok(account)
    assert.ok(sid)
    execFileSync(icacls, [directory, '/inheritance:r', '/Q', '/L'])
    execFileSync(icacls, [
      directory,
      '/grant:r',
      `*${sid}:(OI)(CI)F`,
      '*S-1-5-18:(OI)(CI)F',
      '*S-1-5-32-544:(OI)(CI)F',
      '*S-1-1-0:(OI)(CI)F',
      '/Q',
      '/L'
    ])
    const before = execFileSync(icacls, [directory, '/L'], { encoding: 'utf8' })
    assert.equal(windowsUserDataAclSecure(before, account, sid, directory), false)

    assert.equal(secureUserDataDirectory(directory), true, 'the unsafe root ACL should be repaired')
    const after = execFileSync(icacls, [directory, '/L'], { encoding: 'utf8' })
    assert.equal(windowsUserDataAclSecure(after, account, sid, directory), true, `unexpected repaired ACL:\n${after}`)
    assert.doesNotMatch(after, /Everyone:\(OI\)\(CI\)\(F\)/i)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('the asynchronous user-data check decides like the synchronous one', { skip: process.platform === 'win32' ? 'POSIX permissions only' : false }, async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'pi-user-data-async-'))
  const file = path.join(directory, 'not-a-directory')
  try {
    chmodSync(directory, 0o755)
    assert.equal(await secureUserDataDirectoryAsync(directory), true)
    assert.equal(statSync(directory).mode & 0o777, 0o700)
    writeFileSync(file, 'data')
    assert.equal(await secureUserDataDirectoryAsync(file), false)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('the asynchronous user-data security refuses a filesystem root', async () => {
  assert.equal(await secureUserDataDirectoryAsync(path.parse(path.resolve('/')).root), false)
})

test('the asynchronous Windows user-data check repairs an unsafe root ACL', async (t) => {
  if (process.platform !== 'win32') return
  if (!aclToolsAvailable()) return t.skip('this machine cannot run icacls')
  const directory = mkdtempSync(path.join(tmpdir(), 'pi-user-data-acl-async-'))
  try {
    const identity = execFileSync(whoami, ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' })
    const account = parseWindowsUserName(identity)
    const sid = parseWindowsUserSid(identity)
    assert.ok(account)
    assert.ok(sid)
    execFileSync(icacls, [directory, '/inheritance:r', '/Q', '/L'])
    execFileSync(icacls, [
      directory,
      '/grant:r',
      `*${sid}:(OI)(CI)F`,
      '*S-1-5-18:(OI)(CI)F',
      '*S-1-5-32-544:(OI)(CI)F',
      '*S-1-1-0:(OI)(CI)(F)',
      '/Q',
      '/L'
    ])
    const before = execFileSync(icacls, [directory, '/L'], { encoding: 'utf8' })
    assert.equal(windowsUserDataAclSecure(before, account, sid, directory), false)

    // The launch awaits this before the window is created: it has to make the
    // same decision the synchronous pass made, or the folder would be read
    // while it was still open to everyone.
    assert.equal(await secureUserDataDirectoryAsync(directory), true, 'the unsafe root ACL should be repaired')
    const after = execFileSync(icacls, [directory, '/L'], { encoding: 'utf8' })
    assert.equal(windowsUserDataAclSecure(after, account, sid, directory), true, `unexpected repaired ACL:\n${after}`)
    assert.doesNotMatch(after, /Everyone:\(OI\)\(CI\)\(F\)/i)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('project trust defaults off and legacy trust is re-enabled only after an explicit choice', () => {
  const fileName = `settings-project-trust-${process.pid}.json`
  const file = settingsFile(fileName)
  try {
    writeFileSync(file, JSON.stringify({ trustProject: true, theme: 'light' }), 'utf8')
    const migrated = new SettingsStore(fileName)
    assert.equal(migrated.get().trustProject, false)
    assert.equal('projectTrustReviewed' in migrated.get(), false)

    migrated.patch({ language: 'zh' })
    assert.equal(new SettingsStore(fileName).get().trustProject, false)

    migrated.patch({ trustProject: true })
    assert.equal(new SettingsStore(fileName).get().trustProject, true)
  } finally {
    rmSync(file, { force: true })
  }
})

test('settings:patch refuses a chat folder or Pi path that is not a safe path', () => {
  const fileName = `settings-patch-guard-${process.pid}.json`
  const file = settingsFile(fileName)
  try {
    const store = new SettingsStore(fileName)
    // The chat folder roots session discovery, so a relative value or the drive
    // root would widen the containment check every renderer-supplied session
    // path goes through. The CLI path decides what gets spawned.
    assert.throws(() => store.patch({ externalChatFolder: 'relative/chats' }), /absolute path/)
    assert.throws(
      () => store.patch({ externalChatFolder: path.parse(path.resolve('C:/')).root }),
      /filesystem root/
    )
    assert.throws(() => store.patch({ piPath: 'pi' }), /absolute path/)
    // The image folder is resolved against whichever project generates the
    // picture, so a value that escapes one project is never a valid setting.
    assert.throws(() => store.patch({ imageOutputDir: '../outside' }), /inside the project/)
    assert.throws(() => store.patch({ imageOutputDir: 'C:\\Windows' }), /inside the project/)
    assert.throws(() => store.patch(null as never), /expects an object/)
    // A refused patch writes nothing: the stored file still has no such folder.
    assert.equal(new SettingsStore(fileName).get().externalChatFolder, undefined)

    const folder = path.join(path.parse(path.resolve('C:/')).root, 'tmp', 'pi-chat-folder-guard')
    store.patch({ externalChatFolder: folder })
    assert.equal(new SettingsStore(fileName).get().externalChatFolder, folder)
    store.patch({ imageOutputDir: 'pictures/generated' })
    assert.equal(new SettingsStore(fileName).get().imageOutputDir, 'pictures/generated')
  } finally {
    rmSync(file, { force: true })
  }
})

test('a settings lock held by another instance is waited out without blocking the thread', async () => {
  const fileName = `settings-lock-wait-${process.pid}.json`
  const file = settingsFile(fileName)
  const lockDir = `${file}.lock`
  try {
    const store = new SettingsStore(fileName)
    // A free file is not waited on at all.
    const freeStart = Date.now()
    await store.waitForLock(1_000)
    assert.ok(Date.now() - freeStart < 500, 'an unlocked settings file must not be waited on')

    // Another instance holds the lock. The async wait polls instead of blocking,
    // and the sync write that follows gives up in tens of milliseconds instead
    // of freezing the main thread for most of a second.
    mkdirSync(lockDir)
    const heldStart = Date.now()
    await store.waitForLock(120)
    assert.ok(Date.now() - heldStart >= 100, 'a held lock should be waited for')
    const patchStart = Date.now()
    assert.throws(() => store.patch({ theme: 'light' }), /lock/i)
    assert.ok(
      Date.now() - patchStart < 500,
      `a held lock must not block the main thread for long (took ${Date.now() - patchStart} ms)`
    )
  } finally {
    rmSync(lockDir, { recursive: true, force: true })
    rmSync(file, { force: true })
  }
})

test('an invalid settings file is preserved before defaults are written', () => {
  const fileName = `settings-invalid-recovery-${process.pid}.json`
  const file = settingsFile(fileName)
  const original = '{"theme":'
  try {
    writeFileSync(file, original, 'utf8')
    const store = new SettingsStore(fileName)
    store.patch({ theme: 'light' })

    const recoveryName = readdirSync(path.dirname(file)).find((name) =>
      name.startsWith(`${path.basename(file)}.corrupt-`)
    )
    assert.ok(recoveryName, 'saving recovered settings should leave a named copy of the invalid file')
    assert.equal(readFileSync(path.join(path.dirname(file), recoveryName), 'utf8'), original)
    assert.equal(new SettingsStore(fileName).get().theme, 'light')
  } finally {
    rmSync(file, { force: true })
    for (const name of readdirSync(path.dirname(file))) {
      if (name.startsWith(`${path.basename(file)}.corrupt-`)) {
        rmSync(path.join(path.dirname(file), name), { force: true })
      }
    }
  }
})

test('a transient settings read error cannot overwrite the persisted file with defaults', (t) => {
  const fileName = `settings-read-failure-${process.pid}.json`
  const file = settingsFile(fileName)
  t.after(() => rmSync(file, { force: true }))
  const registered = workspace('saved-workspace', 'C:/saved-workspace', 1)
  const pinned = 'C:/saved.jsonl'
  const original = JSON.stringify({ workspaces: [registered], pinnedSessions: [pinned], language: 'zh' })
  writeFileSync(file, original, 'utf8')
  const store = new SettingsStore(fileName)

  const readFileSyncBeforeMock = fs.readFileSync
  let unavailable = true
  const read = t.mock.method(fs, 'readFileSync', (input, options) => {
    if (input === file && unavailable) {
      unavailable = false
      throw Object.assign(new Error('Settings temporarily unavailable'), { code: 'EBUSY' })
    }
    return readFileSyncBeforeMock(input, options)
  })
  syncBuiltinESMExports()
  try {
    assert.throws(() => store.patch({ theme: 'light' }), { code: 'EBUSY' })
    assert.equal(readFileSync(file, 'utf8'), original)
  } finally {
    read.mock.restore()
    syncBuiltinESMExports()
  }

  store.patch({ theme: 'light' })
  const saved = new SettingsStore(fileName).get()
  assert.equal(saved.theme, 'light')
  assert.equal(saved.language, 'zh')
  assert.deepEqual(saved.workspaces.map(({ id }) => id), [registered.id])
  assert.deepEqual(saved.pinnedSessions, [pinned])
})

test('the matrix live animation survives a save and a fresh read', () => {
  const fileName = `settings-live-animation-${process.pid}.json`
  const file = settingsFile(fileName)
  try {
    const store = new SettingsStore(fileName)
    store.patch({ progressAnimation: 'matrix' })
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).progressAnimation, 'matrix')
    // A new store is the next launch: the choice must not fall back to the
    // dots on the read path that normalises every other appearance field.
    assert.equal(new SettingsStore(fileName).get().progressAnimation, 'matrix')
  } finally {
    rmSync(file, { force: true })
  }
})

test('valid JSON with malformed workspace and path settings falls back without crashing', () => {
  const fileName = `settings-malformed-values-${process.pid}.json`
  const file = settingsFile(fileName)
  try {
    writeFileSync(file, JSON.stringify({
      workspaces: [{ id: 'broken', path: { value: 'C:/project' }, name: 'Broken' }],
      externalChatFolder: { trim: false },
      externalChatFolderHistory: ['C:/previous'],
      piPath: { trim: false },
      model: { trim: false },
      customInstructions: { trim: false },
      subagentModel: { trim: false },
      imageOutputDir: '../escape',
      terminalFontSize: 40,
      reduceMotion: 'yes',
      keepAwake: 'yes',
      progressAnimation: 'rainbow'
    }), 'utf8')

    const store = new SettingsStore(fileName)
    const settings = store.get()
    assert.deepEqual(settings.workspaces, [])
    assert.equal(settings.externalChatFolder, undefined)
    assert.deepEqual(settings.externalChatFolderHistory, ['C:/previous'])
    assert.equal(settings.piPath, undefined)
    assert.equal(settings.model, undefined)
    assert.equal(settings.customInstructions, undefined)
    assert.equal(settings.subagentModel, undefined)
    // A folder that would leave the project is not a setting the generator can
    // honour, so the stored value falls back to the app's default.
    assert.equal(settings.imageOutputDir, 'output/generated')
    // The terminal size is a readable whole number of pixels, and the motion
    // switch is a boolean; anything else follows the app defaults.
    assert.equal(settings.terminalFontSize, undefined)
    assert.equal(settings.reduceMotion, false)
    // The display hold is a boolean too: a string ("false" included) must not
    // read as a request to keep the screen on.
    assert.equal(settings.keepAwake, false)
    // A live animation is one of the two the renderer can draw; anything else
    // falls back to the dots the app has always shown.
    assert.equal(settings.progressAnimation, 'dots')
    assert.doesNotThrow(() => store.patch({ language: 'zh' }))
  } finally {
    rmSync(file, { force: true })
  }
})

test('workspace order follows the list, not last use', () => {
  const alpha = workspace('alpha', 'C:/alpha', 100)
  const beta = workspace('beta', 'C:/beta', 9000)
  const gamma = workspace('gamma', 'C:/gamma', 500)

  assert.deepEqual(
    dedupeWorkspaces([alpha, beta, gamma]).map((item) => item.id),
    ['alpha', 'beta', 'gamma']
  )
})

test('a duplicate replaces its entry without moving it', () => {
  const alphaPath = path.resolve(tmpdir(), 'alpha')
  const original = workspace('alpha', alphaPath, 100)
  const newer = workspace('alpha-new', `${alphaPath}${path.sep}`, 9000)
  const beta = workspace('beta', path.resolve(tmpdir(), 'beta'), 100)

  const result = dedupeWorkspaces([original, beta, newer])

  assert.deepEqual(result.map((item) => item.id), ['alpha-new', 'beta'])
})

test('a workspace keeps its own trust answer, and only a boolean one', () => {
  const registered = { ...workspace('trusted', path.resolve(tmpdir(), 'trusted'), 100), trust: true }
  const restored = dedupeWorkspaces([registered])
  assert.equal(restored[0]?.trust, true)

  // A hand-edited file saying "trusted" with a string is not a choice.
  const bogus = { ...workspace('bogus', path.resolve(tmpdir(), 'bogus'), 100), trust: 'yes' }
  const clean = dedupeWorkspaces([bogus])
  assert.equal('trust' in (clean[0] ?? {}), false)
})
test('workspace identity preserves case-sensitive paths outside Windows', () => {
  const lower = workspace('lower', path.resolve(tmpdir(), 'Pi Desktop'), 100)
  const upper = workspace('upper', path.resolve(tmpdir(), 'pi desktop'), 200)
  const result = dedupeWorkspaces([lower, upper])

  if (process.platform === 'win32') {
    assert.deepEqual(result.map((item) => item.id), ['upper'])
  } else {
    assert.deepEqual(result.map((item) => item.id), ['lower', 'upper'])
  }
})

test('the projectless chats folder is never a project', () => {
  const fileName = `settings-projectless-${process.pid}.json`
  const projectless = path.join(SETTINGS_DIRECTORY, 'chats')
  const chatty = workspace('session-01a25036', projectless, 500)
  const alpha = workspace('alpha', 'C:/alpha', 100)
  writeFileSync(
    settingsFile(fileName),
    JSON.stringify({
      workspaces: [alpha, chatty],
      activeWorkspaceId: chatty.id,
      projectOrder: [projectless, 'C:/alpha'],
      hiddenProjects: []
    }),
    'utf8'
  )
  try {
    const settings = new SettingsStore(fileName).get()
    // A build that opened a projectless chat registered its folder, which put a
    // "chats" project above the reader's real ones. The folder is not a
    // project, so reading the file drops it — and the order goes with it.
    assert.deepEqual(settings.workspaces.map((item) => item.id), ['alpha'])
    assert.equal(settings.activeWorkspaceId, null)
    assert.deepEqual(settings.projectOrder, ['C:/alpha'])
  } finally {
    rmSync(settingsFile(fileName), { force: true })
  }
})

test('a project auto-registered from a session under the OS temp folder is debris', () => {
  const fileName = `settings-scratch-workspace-${process.pid}.json`
  const scratch = path.join(tmpdir(), 'pi-runtime-1798033689518-test')
  const ordered = path.join(tmpdir(), 'pi-runtime-suite-1798033690366-test', 'other')
  // The auto-registration `projectSettingsPatch` writes when a conversation in
  // an unknown folder is opened; a folder the reader picked themselves wears a
  // generated id instead.
  const auto = workspace('session-01a2a328', scratch, 500)
  const picked = workspace(
    '8d1c2f40-9a3b-4c5d-8e7f-0123456789ab',
    path.join(tmpdir(), 'a-folder-the-reader-chose'),
    400
  )
  const alpha = workspace('alpha', 'C:/alpha', 100)
  writeFileSync(
    settingsFile(fileName),
    JSON.stringify({
      workspaces: [auto, picked, alpha],
      activeWorkspaceId: auto.id,
      projectOrder: [scratch, ordered, 'C:/alpha', picked.path],
      hiddenProjects: []
    }),
    'utf8'
  )
  try {
    const store = new SettingsStore(fileName)
    const settings = store.get()
    // Opening a fixture conversation used to register the folder the harness
    // ran `pi` in, so a run of Pi's upstream suite left `pi-runtime-*` projects
    // in the sidebar. The auto-registered row is dropped (and the order with
    // it); a folder the reader picked is kept wherever it is.
    assert.deepEqual(settings.workspaces.map((item) => item.id), [picked.id, 'alpha'])
    assert.equal(settings.activeWorkspaceId, null)
    // A path a kept workspace owns keeps its place; a path nothing owns is debris.
    assert.deepEqual(settings.projectOrder, ['C:/alpha', picked.path])

    // The read is where the migration happens; the next write persists it.
    store.patch({ language: 'zh' })
    const saved = JSON.parse(readFileSync(settingsFile(fileName), 'utf8')) as {
      workspaces: { id: string }[]
      projectOrder: string[]
    }
    assert.deepEqual(saved.workspaces.map((item) => item.id), [picked.id, 'alpha'])
    assert.deepEqual(saved.projectOrder, ['C:/alpha', picked.path])
  } finally {
    rmSync(settingsFile(fileName), { force: true })
  }
})

test('a workspace added later joins at the end', () => {
  const alpha = workspace('alpha', 'C:/alpha', 9000)
  const beta = workspace('beta', 'C:/beta', 100)
  const gamma = workspace('gamma', 'C:/gamma', 50)

  assert.deepEqual(
    dedupeWorkspaces([alpha, beta, gamma]).map((item) => item.id),
    ['alpha', 'beta', 'gamma']
  )
})

test('an unrelated settings save keeps the workspace order', () => {
  const fileName = `settings-order-${process.pid}.json`
  const store = new SettingsStore(fileName)
  try {
    store.patch({
      workspaces: [
        workspace('alpha', 'C:/alpha', 100),
        workspace('beta', 'C:/beta', 9000),
        workspace('gamma', 'C:/gamma', 500)
      ]
    })
    store.patch({ theme: 'light' })

    assert.deepEqual(
      store.get().workspaces.map((item) => item.id),
      ['alpha', 'beta', 'gamma']
    )
    // A restart reads the same order back; nothing re-sorts it on load.
    assert.deepEqual(
      new SettingsStore(fileName).get().workspaces.map((item) => item.id),
      ['alpha', 'beta', 'gamma']
    )
  } finally {
    rmSync(settingsFile(fileName), { force: true })
  }
})

test('workspace authorization sees a removal persisted by another settings store', () => {
  const fileName = `settings-workspace-auth-${process.pid}.json`
  const file = settingsFile(fileName)
  const first = new SettingsStore(fileName)
  try {
    first.patch({ workspaces: [workspace('alpha', 'C:/workspace', 100)] })
    assert.equal(first.getRegisteredWorkspaces().some((item) => item.id === 'alpha'), true)

    const second = new SettingsStore(fileName)
    second.removeWorkspace('alpha')

    assert.equal(first.get().workspaces.length, 0, 'the first process refreshes its settings view')
    assert.equal(first.getRegisteredWorkspaces().some((item) => item.id === 'alpha'), false)
  } finally {
    rmSync(file, { force: true })
  }
})

test('independent settings stores merge partial updates against the latest file', () => {
  const fileName = `settings-cross-process-patch-${process.pid}.json`
  const file = settingsFile(fileName)
  const first = new SettingsStore(fileName)
  const second = new SettingsStore(fileName)
  try {
    first.patch({ theme: 'light' })
    second.patch({ language: 'zh' })

    const saved = new SettingsStore(fileName).get()
    assert.equal(saved.theme, 'light')
    assert.equal(saved.language, 'zh')
    assert.equal(first.get().language, 'zh')
  } finally {
    rmSync(file, { force: true })
  }
})

test('a folder that has just been added takes the first row', () => {
  const fileName = `settings-new-folder-first-${process.pid}.json`
  const file = settingsFile(fileName)
  const store = new SettingsStore(fileName)
  try {
    store.addWorkspace(workspace('alpha', 'C:/alpha', 100))
    store.addWorkspace(workspace('beta', 'C:/beta', 200))
    // The newest folder is the row the reader is looking for.
    assert.deepEqual(store.get().projectOrder, ['C:/beta', 'C:/alpha'])

    // Re-opening an existing folder must not move it: only a new one does.
    store.addWorkspace(workspace('alpha', 'C:/alpha', 300))
    assert.deepEqual(store.get().projectOrder, ['C:/beta', 'C:/alpha'])
    assert.deepEqual(
      store.get().workspaces.map((item) => item.path),
      ['C:/alpha', 'C:/beta']
    )
  } finally {
    rmSync(file, { force: true })
  }
})

test('the newest folder keeps the first row when another store adds one too', () => {
  const fileName = `settings-new-folder-first-cross-${process.pid}.json`
  const file = settingsFile(fileName)
  const first = new SettingsStore(fileName)
  const second = new SettingsStore(fileName)
  try {
    first.addWorkspace(workspace('alpha', 'C:/alpha', 100))
    second.addWorkspace(workspace('beta', 'C:/beta', 200))

    // Both folders survive; the one added last is first.
    assert.deepEqual(new SettingsStore(fileName).get().projectOrder, ['C:/beta', 'C:/alpha'])
  } finally {
    rmSync(file, { force: true })
  }
})

test('workspace mutations from independent settings stores retain both folders', () => {
  const fileName = `settings-cross-process-workspaces-${process.pid}.json`
  const file = settingsFile(fileName)
  const first = new SettingsStore(fileName)
  const second = new SettingsStore(fileName)
  try {
    first.addWorkspace(workspace('alpha', 'C:/alpha', 100))
    second.addWorkspace(workspace('beta', 'C:/beta', 200))

    assert.deepEqual(
      new SettingsStore(fileName).get().workspaces.map((item) => item.id),
      ['alpha', 'beta']
    )
  } finally {
    rmSync(file, { force: true })
  }
})

test('stale settings stores keep independent scalar, list and keyed updates', () => {
  const fileName = `settings-cross-process-patch-${process.pid}.json`
  const file = settingsFile(fileName)
  const first = new SettingsStore(fileName)
  const second = new SettingsStore(fileName)
  try {
    first.patch({
      theme: 'light',
      pinnedSessions: ['C:/sessions/one.jsonl'],
      lastSessions: { 'C:/alpha': 'one.jsonl' }
    })
    second.patch({
      language: 'zh',
      pinnedSessions: ['C:/sessions/two.jsonl'],
      lastSessions: { 'C:/beta': 'two.jsonl' }
    })

    const saved = new SettingsStore(fileName).get()
    assert.equal(saved.theme, 'light')
    assert.equal(saved.language, 'zh')
    assert.deepEqual(saved.pinnedSessions, ['C:/sessions/one.jsonl', 'C:/sessions/two.jsonl'])
    assert.deepEqual(saved.lastSessions, {
      'C:/alpha': 'one.jsonl',
      'C:/beta': 'two.jsonl'
    })
    assert.equal(first.get().language, 'zh')
  } finally {
    rmSync(file, { force: true })
  }
})

test('stale workspace writes keep new folders and merge separate project edits', () => {
  const fileName = `settings-cross-process-workspaces-${process.pid}.json`
  const file = settingsFile(fileName)
  const first = new SettingsStore(fileName)
  const second = new SettingsStore(fileName)
  try {
    first.addWorkspace(workspace('alpha', 'C:/alpha', 100))
    second.patch({ workspaces: [workspace('beta', 'C:/beta', 200)] })

    const editorA = new SettingsStore(fileName)
    const editorB = new SettingsStore(fileName)
    const alpha = editorA.get().workspaces.find((item) => item.id === 'alpha')!
    editorA.patch({ workspaces: [{ ...alpha, name: 'Renamed project' }] })
    editorB.patch({ workspaces: [{ ...alpha, icon: '📦' }] })

    const saved = new SettingsStore(fileName).get()
    assert.deepEqual(saved.workspaces.map((item) => item.id), ['alpha', 'beta'])
    assert.equal(saved.workspaces[0].name, 'Renamed project')
    assert.equal(saved.workspaces[0].icon, '📦')
  } finally {
    rmSync(file, { force: true })
  }
})

test('view-based settings patches preserve concurrent edits after the main cache refreshes', () => {
  const fileName = `settings-view-baseline-${process.pid}.json`
  const file = settingsFile(fileName)
  const local = new SettingsStore(fileName)
  try {
    const a = 'C:/one'
    const b = 'C:/two'
    const c = 'C:/three'
    const seen = local.patch({
      workspaces: [workspace('alpha', a, 100)],
      pinnedSessions: ['C:/sessions/first.jsonl'],
      projectOrder: [a, b],
      lastSessions: { [a]: 'first.jsonl' }
    })
    const peer = new SettingsStore(fileName)
    peer.patch({
      workspaces: [{ ...seen.workspaces[0], name: 'Edited by peer' }],
      pinnedSessions: ['C:/sessions/first.jsonl', 'C:/sessions/peer.jsonl'],
      projectOrder: [b, a],
      lastSessions: { [a]: 'first.jsonl', [b]: 'peer.jsonl' }
    })
    assert.equal(local.get().workspaces[0].name, 'Edited by peer')

    local.patch({
      workspaces: [{ ...seen.workspaces[0], icon: '📦' }],
      pinnedSessions: [],
      projectOrder: [a, b, c],
      lastSessions: { [a]: 'next.jsonl' }
    }, {
      workspaces: seen.workspaces,
      pinnedSessions: seen.pinnedSessions,
      projectOrder: seen.projectOrder,
      lastSessions: seen.lastSessions
    })

    const saved = new SettingsStore(fileName).get()
    assert.deepEqual(saved.pinnedSessions, ['C:/sessions/peer.jsonl'])
    assert.deepEqual(saved.projectOrder, [b, a, c])
    assert.deepEqual(saved.lastSessions, { [a]: 'next.jsonl', [b]: 'peer.jsonl' })
    assert.equal(saved.workspaces[0].name, 'Edited by peer')
    assert.equal(saved.workspaces[0].icon, '📦')
  } finally {
    rmSync(file, { force: true })
  }
})

test('workspace removal is atomic with hiding and keeps another process addition', () => {
  const fileName = `settings-cross-process-remove-${process.pid}.json`
  const file = settingsFile(fileName)
  const first = new SettingsStore(fileName)
  const second = new SettingsStore(fileName)
  try {
    first.addWorkspace(workspace('alpha', 'C:/alpha', 100))
    second.addWorkspace(workspace('beta', 'C:/beta', 200))
    first.patch({ hiddenProjects: ['C:/other'] })

    first.removeWorkspace('alpha', 'C:/alpha')

    const saved = new SettingsStore(fileName).get()
    assert.deepEqual(saved.workspaces.map((item) => item.id), ['beta'])
    assert.deepEqual(saved.hiddenProjects, ['C:/other', 'C:/alpha'])
  } finally {
    rmSync(file, { force: true })
  }
})

test('an explicit project hide takes effect after another store makes the project visible', (t) => {
  const fileName = `settings-hide-after-restore-${process.pid}.json`
  const file = settingsFile(fileName)
  t.after(() => rmSync(file, { force: true }))
  const project = 'C:/project'
  const peer = new SettingsStore(fileName)
  peer.patch({ hiddenProjects: [project] })
  const local = new SettingsStore(fileName)

  peer.patch({ hiddenProjects: ['C:/another'] })
  local.removeWorkspace(undefined, project)

  assert.deepEqual(new SettingsStore(fileName).get().hiddenProjects, ['C:/another', project])
})

test('a delayed removal keeps a replacement registration at the same path visible', (t) => {
  const fileName = `settings-remove-replaced-workspace-${process.pid}.json`
  t.after(() => rmSync(settingsFile(fileName), { force: true }))
  const project = 'C:/worktree'
  const local = new SettingsStore(fileName)
  const peer = new SettingsStore(fileName)
  local.addWorkspace(workspace('previous', project, 100))
  peer.removeWorkspace('previous')
  peer.addWorkspace(workspace('replacement', project, 200))

  local.removeWorkspace('previous', project)
  const saved = new SettingsStore(fileName).get()
  assert.deepEqual(saved.workspaces.map((item) => item.id), ['replacement'])
  assert.equal(saved.activeWorkspaceId, 'replacement')
  assert.deepEqual(saved.hiddenProjects, [])
})

test('registering a project moves it to the first row after another store changes the order', (t) => {
  const fileName = `settings-register-after-reorder-${process.pid}.json`
  const file = settingsFile(fileName)
  t.after(() => rmSync(file, { force: true }))
  const project = 'C:/project'
  const other = 'C:/another'
  const peer = new SettingsStore(fileName)
  peer.patch({ projectOrder: [project, other] })
  const local = new SettingsStore(fileName)

  peer.patch({ projectOrder: [other, project] })
  assert.deepEqual(peer.get().projectOrder, [other, project])
  local.addWorkspace(workspace('project', project, 100))

  const saved = new SettingsStore(fileName).get()
  assert.deepEqual(saved.workspaces.map(({ id }) => id), ['project'])
  assert.deepEqual(saved.projectOrder, [project, other])
})

test('a reorder from an older view keeps a concurrently registered project in its slot', (t) => {
  const fileName = `settings-reorder-after-register-${process.pid}.json`
  t.after(() => rmSync(settingsFile(fileName), { force: true }))
  const local = new SettingsStore(fileName)
  const alpha = 'C:/alpha'
  const beta = 'C:/beta'
  const gamma = 'C:/gamma'
  local.addWorkspace(workspace('alpha', alpha, 100))
  const seen = local.addWorkspace(workspace('beta', beta, 200))

  const peer = new SettingsStore(fileName)
  assert.deepEqual(peer.addWorkspace(workspace('gamma', gamma, 300)).projectOrder, [gamma, beta, alpha])
  local.patch({ projectOrder: [alpha, beta] }, { projectOrder: seen.projectOrder })

  const saved = new SettingsStore(fileName).get()
  assert.deepEqual(saved.projectOrder, [gamma, alpha, beta])
  assert.deepEqual(saved.workspaces.map(({ id }) => id), ['alpha', 'beta', 'gamma'])
})

test('a stale reorder keeps the intermediate position of a project added by a peer', (t) => {
  const fileName = `settings-reorder-with-peer-slot-${process.pid}.json`
  t.after(() => rmSync(settingsFile(fileName), { force: true }))
  const local = new SettingsStore(fileName)
  const alpha = 'C:/alpha'
  const beta = 'C:/beta'
  const gamma = 'C:/gamma'
  const seen = local.patch({ projectOrder: [alpha, beta] })

  const peer = new SettingsStore(fileName)
  peer.addWorkspace(workspace('gamma', gamma, 100))
  peer.patch({ projectOrder: [alpha, gamma, beta] })
  local.patch({ projectOrder: [beta, alpha] }, { projectOrder: seen.projectOrder })

  assert.deepEqual(new SettingsStore(fileName).get().projectOrder, [beta, gamma, alpha])
})

test('projectOrder keeps the display order and drops duplicate paths', () => {
  const fileName = `project-order-${process.pid}.json`
  const store = new SettingsStore(fileName)
  const paths = process.platform === 'win32'
    ? ['C:/alpha', 'c:/alpha/', 'C:/beta']
    : ['/tmp/alpha', '/tmp/ALPHA', '/tmp/beta']
  const expected = process.platform === 'win32'
    ? ['C:/alpha', 'C:/beta']
    : ['/tmp/alpha', '/tmp/ALPHA', '/tmp/beta']
  try {
    store.patch({
      projectOrder: paths
    })
    assert.deepEqual(store.get().projectOrder, expected)
    assert.deepEqual(new SettingsStore(fileName).get().projectOrder, expected)
  } finally {
    rmSync(settingsFile(fileName), { force: true })
  }
})

test('malformed shortcut patches preserve saved bindings while an empty object clears them', () => {
  const fileName = `settings-shortcut-patch-${process.pid}.json`
  const file = settingsFile(fileName)
  try {
    const store = new SettingsStore(fileName)
    const bindings = { 'new-chat': [['Ctrl', 'N']] }
    store.patch({ shortcutBindings: bindings })
    store.patch({ shortcutBindings: { broken: 'not-an-array' } as unknown as typeof bindings })
    assert.deepEqual(new SettingsStore(fileName).get().shortcutBindings, { 'new-chat': ['Ctrl', 'N'] })
    store.patch({ shortcutBindings: {} })
    assert.equal(new SettingsStore(fileName).get().shortcutBindings, undefined)
  } finally {
    rmSync(file, { force: true })
  }
})

test('shortcutBindings persists multi-chord, legacy, and unbound entries while stripping malformed data', () => {
  const fileName = `settings-shortcuts-${process.pid}.json`
  const file = settingsFile(fileName)
  try {
    writeFileSync(
      file,
      JSON.stringify({
        shortcutBindings: {
          'new-chat': [['Ctrl', 'N'], ['Ctrl', 'Shift', 'O'], []],
          'focus-composer': ['Ctrl', 'Alt', 'K'],
          'toggle-sidebar': [],
          broken: 'not-an-array'
        }
      }),
      'utf8'
    )

    const loaded = new SettingsStore(fileName).get().shortcutBindings
    assert.deepEqual(loaded, {
      'new-chat': [['Ctrl', 'N'], ['Ctrl', 'Shift', 'O']],
      'focus-composer': ['Ctrl', 'Alt', 'K'],
      'toggle-sidebar': []
    })

    const store = new SettingsStore(fileName)
    store.patch({ shortcutBindings: {} })
    assert.equal(new SettingsStore(fileName).get().shortcutBindings, undefined)
  } finally {
    rmSync(file, { force: true })
  }
})

/**
 * A conversation switch used to pay for a whole settings write — a lock, a
 * temporary file and a rename, 11-19 ms of synchronous file work for a 16 KB
 * file. The switch moves one field, so that field is kept in memory and written
 * once per quiet period, with the next ordinary patch, or at quit.
 */
test('an open-conversation hint is kept in memory and written once per quiet period', () => {
  const fileName = `settings-last-session-${process.pid}.json`
  const file = settingsFile(fileName)
  try {
    const store = new SettingsStore(fileName)
    const first = store.patchLastSession('C:/projects/one', 'C:/projects/one/a.jsonl')
    assert.equal(
      first.lastSessions?.['C:/projects/one'],
      'C:/projects/one/a.jsonl',
      'the hint is not readable before it is written'
    )
    assert.equal(fs.existsSync(file), false, 'a conversation switch wrote the settings file')

    // A burst of switches moves the hint in memory and still writes nothing.
    store.patchLastSession('C:/projects/one', 'C:/projects/one/b.jsonl')
    store.patchLastSession('C:/projects/two', 'C:/projects/two/c.jsonl')
    assert.equal(fs.existsSync(file), false, 'the burst wrote the settings file')

    // One flush writes all of it, once.
    store.flushLastSession()
    const written = JSON.parse(readFileSync(file, 'utf8')) as { lastSessions?: Record<string, string> }
    assert.deepEqual(written.lastSessions, {
      'C:/projects/one': 'C:/projects/one/b.jsonl',
      'C:/projects/two': 'C:/projects/two/c.jsonl'
    })
    const mtime = statSync(file).mtimeMs
    store.flushLastSession()
    assert.equal(statSync(file).mtimeMs, mtime, 'a second flush wrote the file again')
  } finally {
    rmSync(file, { force: true })
  }
})

test('a conversation-open hint rides with the next ordinary patch and cancels its own write', () => {
  const fileName = `settings-last-session-patch-${process.pid}.json`
  const file = settingsFile(fileName)
  try {
    const store = new SettingsStore(fileName)
    store.patchLastSession('C:/projects/one', 'C:/projects/one/a.jsonl')
    store.patch({ theme: 'dark' })
    const written = JSON.parse(readFileSync(file, 'utf8')) as {
      theme?: string
      lastSessions?: Record<string, string>
    }
    assert.equal(written.theme, 'dark')
    assert.equal(
      written.lastSessions?.['C:/projects/one'],
      'C:/projects/one/a.jsonl',
      'the pending hint was not written with the patch'
    )
    // Its own timer no longer has anything to write.
    const mtime = statSync(file).mtimeMs
    store.flushLastSession()
    assert.equal(statSync(file).mtimeMs, mtime, 'the hint was written twice')
  } finally {
    rmSync(file, { force: true })
  }
})

test('an open-conversation hint reaches disk on its own timer', async () => {
  const fileName = `settings-last-session-timer-${process.pid}.json`
  const file = settingsFile(fileName)
  try {
    const store = new SettingsStore(fileName)
    store.patchLastSession('C:/projects/one', 'C:/projects/one/a.jsonl')
    assert.equal(fs.existsSync(file), false, 'the hint was written immediately')
    const deadline = Date.now() + 5_000
    while (!fs.existsSync(file) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.equal(fs.existsSync(file), true, 'the hint never reached disk')
    const written = JSON.parse(readFileSync(file, 'utf8')) as { lastSessions?: Record<string, string> }
    assert.equal(written.lastSessions?.['C:/projects/one'], 'C:/projects/one/a.jsonl')
  } finally {
    rmSync(file, { force: true })
  }
})

test('a normal quit writes the pending conversation-open hint', () => {
  // The wiring, since the quit itself is Electron's: `before-quit` flushes the
  // hint, so an ordinary exit does not lose the reader's last switch.
  const source = readFileSync(path.resolve(process.cwd(), 'src/main/app-main.ts'), 'utf8')
  assert.match(source, /app\.on\('before-quit'[\s\S]{0,800}settings\?\.flushLastSession\(\)/)
})

test('interrupted or missing Windows child ACL sweep retries via marker check rather than only didUserDataAclChange', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-acl-marker-'))
  const sid = 'S-1-5-21-1000-2000-3000-1001'
  try {
    assert.equal(aclChildrenSecured(dir, sid), false)
    if (process.platform === 'win32') {
      assert.equal(needsUserDataAclSweep(dir, sid), true, 'missing marker must schedule a retry sweep')
    }

    // Corrupt marker still triggers retry.
    writeFileSync(path.join(dir, '.acl-children-secured-v1'), '{broken', 'utf8')
    assert.equal(aclChildrenSecured(dir, sid), false)
    if (process.platform === 'win32') {
      assert.equal(needsUserDataAclSweep(dir, sid), true)
    }

    // Different SID triggers retry.
    writeFileSync(
      path.join(dir, '.acl-children-secured-v1'),
      JSON.stringify({ sid: 'S-1-5-21-9999', at: Date.now() }),
      'utf8'
    )
    assert.equal(aclChildrenSecured(dir, sid), false)
    if (process.platform === 'win32') {
      assert.equal(needsUserDataAclSweep(dir, sid), true)
    }

    // Matching SID completes the gate with zero further sweep scheduling.
    writeFileSync(
      path.join(dir, '.acl-children-secured-v1'),
      JSON.stringify({ sid, at: Date.now() }),
      'utf8'
    )
    assert.equal(aclChildrenSecured(dir, sid), true)
    assert.equal(needsUserDataAclSweep(dir, sid), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  const appMain = readFileSync(path.resolve(process.cwd(), 'src/main/app-main.ts'), 'utf8')
  assert.match(
    appMain,
    /needsUserDataAclSweep\([\s\S]{0,120}scheduleUserDataAclSweep\(/,
    'app-main must schedule the child ACL sweep whenever the completion marker is missing'
  )
})

test('shared Windows root and system helpers skip damaged %SystemRoot% values across tools and fonts', () => {
  const fakeRoot = mkdtempSync(path.join(tmpdir(), 'pi-fake-win-'))
  try {
    mkdirSync(path.join(fakeRoot, 'System32'), { recursive: true })
    mkdirSync(path.join(fakeRoot, 'Fonts'), { recursive: true })
    mkdirSync(path.join(fakeRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319'), { recursive: true })
    writeFileSync(path.join(fakeRoot, 'System32', 'taskkill.exe'), '')
    writeFileSync(path.join(fakeRoot, 'Fonts', 'seguiemj.ttf'), '')
    writeFileSync(path.join(fakeRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'), '')

    // Unexpanded %SystemRoot% in WINDIR/SystemRoot is skipped in favor of a valid candidate.
    assert.equal(
      windowsRootDirectory({ SystemRoot: '%SystemRoot%', windir: fakeRoot }),
      fakeRoot
    )
    assert.equal(
      windowsSystemDirectory({ SystemRoot: '', WINDIR: '%SystemRoot%', windir: fakeRoot }, 'taskkill.exe'),
      path.join(fakeRoot, 'System32')
    )
    const fontPaths = emojiFontCandidates('win32', {
      SystemRoot: undefined,
      WINDIR: '%SystemRoot%',
      windir: fakeRoot,
      LOCALAPPDATA: '%LOCALAPPDATA%'
    })
    assert.deepEqual(fontPaths, [path.join(fakeRoot, 'Fonts', 'seguiemj.ttf')])

    if (process.platform === 'win32') {
      assert.equal(
        findCscCompiler({ SystemRoot: undefined, WINDIR: '%SystemRoot%', windir: fakeRoot }),
        path.join(fakeRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
      )
      // Under a fully damaged env block (SystemRoot unset, WINDIR='%SystemRoot%'),
      // fall back to C:\Windows rather than joining literal '%SystemRoot%'.
      const damagedFonts = emojiFontCandidates('win32', { SystemRoot: undefined, WINDIR: '%SystemRoot%' })
      assert.equal(damagedFonts.some((entry) => entry.includes('%')), false)
      assert.match(windowsSystemDirectory({ WINDIR: '%SystemRoot%' }, 'taskkill.exe') ?? '', /system32$/i)
    }
  } finally {
    rmSync(fakeRoot, { recursive: true, force: true })
  }
})
