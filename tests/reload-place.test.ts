/**
 * A window reload comes back to the conversation it was reading.
 *
 * A launch starts a new chat on purpose — the project is reopened, never the
 * conversation. But a *reload* is the same window coming back: the crash
 * recovery reloads a window whose renderer died, and the in-app Browser page
 * (and the run streaming behind it) die with that renderer. The app used to
 * land on a new chat while the run kept writing into a transcript nobody could
 * see any more — reported as "opening the browser left the original
 * conversation". The record of where the window was lives in `sessionStorage`,
 * which survives a reload and dies with the window; this suite holds the
 * record, its project check, and both sides of the wiring.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  RELOAD_PLACE_KEY,
  clearReloadPlace,
  parseReloadPlace,
  placeForWorkspace,
  readReloadPlace,
  rememberReloadPlace,
  type ReloadPlace
} from '../src/renderer/src/lib/reload-place'

const app = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/App.tsx'), 'utf8')
const store = readFileSync(
  path.resolve(process.cwd(), 'src/renderer/src/store/useAppStore.ts'),
  'utf8'
)

function fakeStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial))
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value)
    },
    removeItem: (key: string) => {
      values.delete(key)
    },
    values
  }
}

const place: ReloadPlace = {
  version: 1,
  workspace: 'E:\\Program\\AI Video',
  sessionFile: 'C:\\Users\\me\\.pi\\agent\\sessions\\--E--Program-AI Video--\\s.jsonl',
  draftId: null
}

test('the place round-trips through the window’s own storage', () => {
  const storage = fakeStorage()
  assert.equal(readReloadPlace(storage), null, 'a fresh window has no place to restore')
  rememberReloadPlace(place, storage)
  assert.deepEqual(readReloadPlace(storage), place)
  assert.ok(storage.values.has(RELOAD_PLACE_KEY), 'the record has one fixed key')
  clearReloadPlace(storage)
  assert.equal(readReloadPlace(storage), null)
})

test('a record that cannot be trusted is not a place to restore', () => {
  assert.equal(parseReloadPlace('not json'), null)
  assert.equal(parseReloadPlace('null'), null)
  assert.equal(parseReloadPlace('{"version":2}'), null)
  assert.equal(parseReloadPlace('{"version":1,"workspace":42}'), null)
  const empty = parseReloadPlace('{"version":1,"workspace":"","sessionFile":"","draftId":""}')
  assert.deepEqual(empty, { version: 1, workspace: null, sessionFile: null, draftId: null })
  // A storage that refuses the write (a full quota) is not a failed launch.
  const broken = {
    getItem: () => {
      throw new Error('denied')
    },
    setItem: () => {
      throw new Error('quota')
    },
    removeItem: () => {
      throw new Error('denied')
    }
  }
  rememberReloadPlace(place, broken)
  assert.equal(readReloadPlace(broken), null)
})

test('a place belongs to the project it was read in', () => {
  assert.equal(placeForWorkspace(place, 'e:/program/ai video')?.sessionFile, place.sessionFile)
  assert.equal(placeForWorkspace(place, 'E:\\Program\\Amazon'), null)
  // A projectless chat matches only the projectless launch.
  const projectless: ReloadPlace = { ...place, workspace: null }
  assert.equal(placeForWorkspace(projectless, null)?.sessionFile, place.sessionFile)
  assert.equal(placeForWorkspace(projectless, 'E:\\Program\\AI Video'), null)
  assert.equal(placeForWorkspace(place, null), null)
  // A place with nothing on it is not a place to come back to.
  assert.equal(
    placeForWorkspace({ version: 1, workspace: 'E:\\Program\\AI Video', sessionFile: null, draftId: null }, 'E:\\Program\\AI Video'),
    null
  )
})

test('the shell records where the window is, once the start has settled', () => {
  const main = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/main.tsx'), 'utf8')
  assert.match(
    main,
    /bootstrap\(\)\.then\(\(\) => \{\s*root\.render\([\s\S]*?<App \/>/,
    'the shell must wait for the saved place to be read before mounting'
  )
  assert.match(app, /rememberReloadPlace\(\{/)
  assert.match(app, /workspace: workspace\?\.path \?\? null/)
  assert.match(app, /sessionFile: activeSessionFile \?\? null/)
  assert.match(app, /draftId: draftId \?\? null/)
})

test('bootstrap comes back to the recorded place instead of a new chat', () => {
  assert.match(store, /const reloadPlace = readReloadPlace\(\)/, 'the start never reads the place')
  assert.match(
    store,
    /placeForWorkspace\(reloadPlace, target\.path\)/,
    'the place is restored without checking it belongs to the project being reopened'
  )
  assert.match(store, /'restore-reload'/, 'the reload restore is not a distinct restore')
  assert.match(
    store,
    /restoreDraftId && restoreDraftId\.startsWith\('draft:'\)/,
    'an arbitrary stored id could name a conversation file through the draft door'
  )
  assert.match(
    store,
    /restoredDraftId = preferredDraft \?\? savedDrafts\.lastDraftKeys/,
    'a reload must reopen the draft it was showing, not the project’s remembered one'
  )
})
