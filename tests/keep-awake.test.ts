import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { powerSaveBlocker } from 'electron'
import { applyKeepAwake, keepAwakeBlockerId } from '../src/main/keep-awake'
import { SettingsStore } from '../src/main/settings'
import { translate } from '../src/renderer/src/lib/i18n'

/**
 * The switch's two halves: the blocker the main process holds while Pi Desktop
 * runs, and the preference a launch restores. The Electron mock in
 * `tests/run.mjs` records every blocker call, so these assertions read what the
 * module actually asked the OS for.
 */

const mock = powerSaveBlocker as unknown as {
  _started: () => [number, string][]
  _clear: () => void
}

/** Start each case from no blocker and no remembered id. */
function releaseAll(): void {
  applyKeepAwake(false)
  mock._clear()
}

/** The mocked `app.getPath('userData')`, as `SettingsStore` resolves it. */
mkdirSync('C:/tmp', { recursive: true })

test('turning the switch on holds the display awake', () => {
  releaseAll()
  applyKeepAwake(true)
  assert.deepEqual(mock._started(), [[1, 'prevent-display-sleep']])
  assert.equal(keepAwakeBlockerId(), 1)
})

test('applying the same state twice stacks no second blocker', () => {
  releaseAll()
  applyKeepAwake(true)
  applyKeepAwake(true)
  assert.equal(mock._started().length, 1)
})

test('turning the switch off releases the hold, and doing it twice is a no-op', () => {
  releaseAll()
  applyKeepAwake(true)
  applyKeepAwake(false)
  assert.deepEqual(mock._started(), [])
  assert.equal(keepAwakeBlockerId(), null)
  applyKeepAwake(false)
  assert.deepEqual(mock._started(), [])
})

test('a hold that ended outside the module is renewed by the next apply', () => {
  releaseAll()
  applyKeepAwake(true)
  const first = keepAwakeBlockerId()
  assert.ok(first !== null)
  powerSaveBlocker.stop(first)
  applyKeepAwake(true)
  const started = mock._started()
  assert.equal(started.length, 1)
  assert.notEqual(started[0]?.[0], first)
})

test('the preference is off by default and survives a save and a cold read', () => {
  releaseAll()
  const fileName = `settings-keep-awake-${process.pid}.json`
  const file = path.join('C:/tmp', fileName)
  rmSync(file, { force: true })
  try {
    assert.equal(new SettingsStore(fileName).get().keepAwake, false)
    assert.equal(new SettingsStore(fileName).patch({ keepAwake: true }).keepAwake, true)
    // A second store reads the file from disk, the way the next launch does.
    assert.equal(new SettingsStore(fileName).get().keepAwake, true)
    new SettingsStore(fileName).patch({ keepAwake: false })
    assert.equal(new SettingsStore(fileName).get().keepAwake, false)
  } finally {
    rmSync(file, { force: true })
  }
})

test('a launch restores the switch and a save applies it at once', () => {
  releaseAll()
  const appMain = readFileSync(path.resolve(process.cwd(), 'src/main/app-main.ts'), 'utf8')
  assert.match(appMain, /applyKeepAwake\(settingsStore\.get\(\)\.keepAwake === true\)/)
  const ipc = readFileSync(path.resolve(process.cwd(), 'src/main/ipc.ts'), 'utf8')
  assert.match(ipc, /if \('keepAwake' in patch\) applyKeepAwake\(next\.keepAwake === true\)/)
})

test('the setting is a translated switch on the General page', () => {
  releaseAll()
  const general = readFileSync(
    path.resolve(process.cwd(), 'src/renderer/src/components/settings/GeneralSettings.tsx'),
    'utf8'
  )
  assert.match(general, /t\('Keep the screen awake'\)/)
  assert.match(general, /saveToggle\('awake', \{ keepAwake: checked \}\)/)
  assert.notEqual(translate('Keep the screen awake', 'zh-CN'), 'Keep the screen awake')
})
