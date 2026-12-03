/**
 * What the sidebar's list costs after every turn.
 *
 * When a turn settles, the renderer refreshes the conversation list. That list
 * is global — every conversation of every project — so the refresh walks every
 * session file: one stat each, and a full parse of the file that changed.
 *
 * This measures the three shapes: the first listing (cold: every file is
 * parsed), the listing that follows (warm: the files are unchanged, so only
 * their stats are read), and the listing after the active conversation grew
 * (the shape every turn pays: the stats, plus one file parsed again).
 *
 *   node scripts/perf/session-list.mjs
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const esbuild = require('esbuild')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const out = mkdtempSync(path.join(tmpdir(), 'session-list-'))
const bundle = path.join(out, 'sessions.cjs')

await esbuild.build({
  entryPoints: [path.join(root, 'src', 'main', 'sessions.ts')],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  outfile: bundle,
  logLevel: 'warning',
  alias: { '@shared': path.join(root, 'src', 'shared') }
})

const { listSessions, getSessionMetaCacheStats } = require(bundle)

const COUNT = Number(process.env.PI_DESKTOP_AUDIT_SESSIONS ?? 300)
const DIRS = 3
const TURNS = Number(process.env.PI_DESKTOP_AUDIT_TURNS ?? 6)

/** How many turns the active conversation holds: a long one, so its parse shows. */
const ACTIVE_TURNS = Number(process.env.PI_DESKTOP_AUDIT_ACTIVE_TURNS ?? 2000)

function buildLibrary(dir) {
  const sessions = path.join(dir, 'sessions')
  mkdirSync(sessions, { recursive: true })
  for (let index = 0; index < DIRS; index += 1) {
    const folder = path.join(sessions, '--proj-' + index + '--')
    mkdirSync(folder, { recursive: true })
    for (let conversation = 0; conversation < COUNT / DIRS; conversation += 1) {
      // The first conversation of the first project is the long one: it is the
      // file a turn appends to, and the one whose parse the turn pays.
      const turns = index === 0 && conversation === 0 ? ACTIVE_TURNS : TURNS
      const records = [
        JSON.stringify({
          type: 'session',
          version: 3,
          id: 's-' + index + '-' + conversation,
          cwd: 'C:/proj' + index,
          timestamp: new Date().toISOString()
        })
      ]
      for (let turn = 0; turn < turns; turn += 1) {
        records.push(
          JSON.stringify({
            type: 'message',
            id: 'u-' + conversation + '-' + turn,
            parentId: turn === 0 ? null : 'a-' + conversation + '-' + (turn - 1),
            timestamp: Date.now(),
            message: { role: 'user', content: 'Question ' + turn + ' about the module and its exports.' }
          }),
          JSON.stringify({
            type: 'message',
            id: 'a-' + conversation + '-' + turn,
            parentId: 'u-' + conversation + '-' + turn,
            timestamp: Date.now(),
            message: { role: 'assistant', content: 'Answer ' + turn + ': the module exports a loader and a parser.' }
          })
        )
      }
      writeFileSync(
        path.join(folder, 's-' + index + '-' + conversation + '.jsonl'),
        records.join('\n') + '\n',
        'utf8'
      )
    }
  }
  return sessions
}

const library = buildLibrary(out)
const active = path.join(library, '--proj-0--', 's-0-0.jsonl')
// The listing walks every root it knows: the fixture and whatever Pi's own
// session folder is. Only the fixture belongs to this measurement.
process.env.PI_CODING_AGENT_SESSION_DIR = library

const time = async (task) => {
  const started = process.hrtime.bigint()
  await task()
  return Number(process.hrtime.bigint() - started) / 1e6
}

const cold = await time(() => listSessions(undefined, library))
const warm = await time(() => listSessions(undefined, library))
const scansBefore = getSessionMetaCacheStats().scans
// The turn that changes things: Pi appended to the active conversation. The
// records continue the same branch, so the metadata is extended from them
// rather than read from the file again.
appendFileSync(
  active,
  JSON.stringify({
    type: 'message',
    id: 'appended',
    // The appended record hangs on the branch's last entry: that is what a
    // turn writes, and it is what the append path recognises.
    parentId: 'a-0-' + (ACTIVE_TURNS - 1),
    timestamp: Date.now(),
    message: { role: 'user', content: 'one more' }
  }) + '\n',
  'utf8'
)
const afterAppend = await time(() => listSessions(undefined, library))
const warmAgain = await time(() => listSessions(undefined, library))
const stats = getSessionMetaCacheStats()

console.log(
  JSON.stringify({
    sessions: COUNT,
    activeTurns: ACTIVE_TURNS,
    coldMs: Math.round(cold),
    warmMs: Math.round(warm),
    afterAppendMs: Math.round(afterAppend),
    warmAgainMs: Math.round(warmAgain),
    perFileMs: Math.round((warm / Math.max(1, COUNT)) * 1000) / 1000,
    scansBeforeAppend: scansBefore,
    scansAfterAppend: stats.scans,
    appends: stats.appends
  }, null, 2)
)
rmSync(out, { recursive: true, force: true })

/**
 * The turn that appends to a conversation must not read the file again.
 *
 * The count is a count and not a time: the appended records continue the same
 * branch, so the metadata is extended from them. A reader that reads the file
 * again would show up here as a scan, whatever the machine's load is.
 */
assert.equal(
  stats.scans,
  scansBefore,
  `the listing after the append read ${stats.scans - scansBefore} files again`
)
assert.ok(stats.appends >= 1, 'the appended records did not take the append path')
console.log(
  `[session-list] PASS a listing after a turn extends the metadata instead of reading the file ` +
    `(${stats.appends} appends, ${stats.scans} scans)`
)
