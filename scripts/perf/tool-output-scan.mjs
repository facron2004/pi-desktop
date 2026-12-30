/**
 * What finding one tool row's output costs in a large conversation.
 *
 * A reopened conversation carries previews of its tool output; a row the reader
 * opens asks for the rest, and the main process finds it by scanning the
 * session file: a JSONL where tool results are 98–99 % of the bytes. The scan
 * used to build an alternation of every wanted id and run it against **every
 * line**, and then `JSON.stringify` a record's whole `details` (a subagent's
 * child transcript, a computer screenshot) purely to compare its size with the
 * cap.
 *
 * This instrument drives the real `readToolOutputs` over a conversation of the
 * shape that hurts — 23 MB, 2 000 tool results of 8 KB — for one row, twelve
 * rows, and a row old enough to force the head pass. It reports the time and
 * the physical passes for each, and checks that the text it returns is the text
 * the file records.
 *
 *   node scripts/perf/tool-output-scan.mjs
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const out = mkdtempSync(path.join(tmpdir(), 'tool-output-scan-'))
const bundle = path.join(out, 'sessions.cjs')

const esbuild = require('esbuild')
await esbuild.build({
  entryPoints: [path.join(root, 'src', 'main', 'sessions.ts')],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  outfile: bundle,
  logLevel: 'warning',
  alias: { '@shared': path.join(root, 'src', 'shared') }
})
const { clearSessionCache, getToolOutputStats, openSessionFile, readToolOutputs } = require(bundle)

/* ------------------------------------------------------------------ fixture */

const RESULTS = 2_000
const OUTPUT_CHARS = 8 * 1024
const sessions = path.join(out, 'sessions')
const workspace = path.join(sessions, '--C--scan--')
mkdirSync(workspace, { recursive: true })
const file = path.join(workspace, 'large-conversation.jsonl')

const textOf = (row) => `result ${row}: ` + 'the reader keeps this line '.repeat(Math.ceil(OUTPUT_CHARS / 26))
const detailsOf = (row) => ({
  truncation: { outputLines: 120, truncated: true },
  transcript: `child transcript ${row}: ` + 'a row of the child conversation\n'.repeat(20)
})
const records = [JSON.stringify({ type: 'session', version: 3, id: 'scan', cwd: 'C:/scan' })]
for (let row = 0; row < RESULTS; row += 1) {
  const id = `call-${row.toString().padStart(5, '0')}`
  records.push(
    JSON.stringify({
      type: 'message',
      id: `u-${row}`,
      parentId: row === 0 ? null : `r-${row - 1}`,
      timestamp: 1000 + row * 3,
      message: {
        role: 'user',
        content: `Question ${row}: read the module and report every export it has, then explain the three that matter.`
      }
    }),
    JSON.stringify({
      type: 'message',
      id: `a-${row}`,
      parentId: `u-${row}`,
      timestamp: 1001 + row * 3,
      message: {
        role: 'assistant',
        content: [{ type: 'toolCall', id, name: 'read', arguments: { path: 'module.ts' } }]
      }
    }),
    JSON.stringify({
      type: 'message',
      id: `r-${row}`,
      parentId: `a-${row}`,
      timestamp: 1002 + row * 3,
      message: {
        role: 'toolResult',
        toolCallId: id,
        toolName: 'read',
        content: [{ type: 'text', text: textOf(row) }],
        details: detailsOf(row)
      }
    })
  )
}
writeFileSync(file, records.join('\n') + '\n', 'utf8')
const sourceMb = Math.round((Buffer.byteLength(records.join('\n')) / 1048576) * 10) / 10
const idOf = (row) => `call-${row.toString().padStart(5, '0')}`

process.env.PI_CODING_AGENT_SESSION_DIR = sessions
clearSessionCache()
assert.ok(await openSessionFile(file, sessions), 'the fixture did not open')

/* ---------------------------------------------------------------- readings */

const failures = []
function expect(condition, message) {
  if (!condition) failures.push(message)
}

async function read(label, ids) {
  const before = getToolOutputStats()
  const started = process.hrtime.bigint()
  const found = await readToolOutputs(file, ids, [sessions])
  const ms = Number(process.hrtime.bigint() - started) / 1e6
  const after = getToolOutputStats()
  return {
    label,
    ms,
    ids: ids.length,
    scans: after.scans - before.scans,
    found: Object.keys(found).length,
    foundById: found
  }
}

// The last row: a 4 MB tail window holds it, so this is the common case.
const one = await read('one row, newest', [idOf(RESULTS - 1)])
// Twelve rows opened together — the batch the store sends.
const twelve = await read('twelve rows, newest', Array.from({ length: 12 }, (_, step) => idOf(RESULTS - 1 - step)))
// A row older than the tail window: the scan falls back to the head, so this
// pays two physical passes and that is the cost a deep row really has.
const deep = await read('one row, from the head', [idOf(2)])

expect(one.found === 1, `one row found ${one.found} results`)
expect(twelve.found === 12, `twelve rows found ${twelve.found} results`)
expect(deep.found === 1, `the head row found ${deep.found} results`)
expect(one.scans === 1, `one row cost ${one.scans} passes`)
expect(deep.scans === 2, `a row from the head cost ${deep.scans} passes`)
// The text is the file's own: a scan that answers faster must answer the same.
expect(
  one.foundById[idOf(RESULTS - 1)]?.text === textOf(RESULTS - 1),
  'the returned text is not the recorded one'
)
expect(
  one.foundById[idOf(RESULTS - 1)]?.details?.truncation?.outputLines === 120,
  'the returned details are not the recorded ones'
)
expect(twelve.foundById[idOf(RESULTS - 1)].text.length <= 8 * 1024 * 1024, 'the text was not bounded')

for (const reading of [one, twelve, deep]) {
  console.log(
    `${reading.label.padEnd(22)} ${String(reading.ms.toFixed(1)).padStart(7)} ms  ` +
      `${reading.scans} pass(es)  ${reading.found} result(s)`
  )
}

rmSync(out, { recursive: true, force: true })

if (failures.length > 0) {
  for (const failure of failures) console.error(`[fail] ${failure}`)
  process.exit(1)
}

process.stdout.write(
  `${JSON.stringify({
    megabytes: sourceMb,
    results: RESULTS,
    one: { ms: Number(one.ms.toFixed(1)), scans: one.scans },
    twelve: { ms: Number(twelve.ms.toFixed(1)), scans: twelve.scans },
    deep: { ms: Number(deep.ms.toFixed(1)), scans: deep.scans },
    sameText: true
  })}\n`
)
