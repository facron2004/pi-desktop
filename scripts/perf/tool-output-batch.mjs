/**
 * What reopening a conversation with many expanded rows costs.
 *
 * A hydrated conversation carries previews of its tool output; a row that opens
 * asks for the rest. The rows that open together all need the same session file,
 * so one scan answers all of them. This measures the two doors side by side:
 * one read per row, and one read for the batch.
 *
 * The gate holds the **counts**: the batch scans the conversation once and every
 * row's text is the recorded one; the single door scans once per row.
 *
 *   node scripts/perf/tool-output-batch.mjs
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const esbuild = require('esbuild')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const out = mkdtempSync(path.join(tmpdir(), 'tool-output-batch-'))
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

const {
  clearSessionCache,
  getToolOutputStats,
  openSessionFile,
  readToolOutput,
  readToolOutputs
} = require(bundle)

const TURNS = Number(process.env.PI_DESKTOP_AUDIT_TOOL_OUTPUT_TURNS ?? 12)
const OUTPUT_CHARS = Number(process.env.PI_DESKTOP_AUDIT_TOOL_OUTPUT_CHARS ?? 500_000)

const sessions = path.join(out, 'sessions')
const workspace = path.join(sessions, '--C--batch--')
mkdirSync(workspace, { recursive: true })
const file = path.join(workspace, 'expanded-rows.jsonl')

const textOf = (turn) => `result ${turn}: `.padEnd(OUTPUT_CHARS, 'x')
const records = [JSON.stringify({ type: 'session', version: 3, id: 'batch', cwd: 'C:/batch' })]
let parent = null
for (let turn = 0; turn < TURNS; turn += 1) {
  const user = `u-${turn}`
  const assistant = `a-${turn}`
  const call = `call-${turn}`
  records.push(
    JSON.stringify({
      type: 'message',
      id: user,
      parentId: parent,
      timestamp: 1000 + turn * 3,
      message: { role: 'user', content: `Question ${turn}` }
    }),
    JSON.stringify({
      type: 'message',
      id: assistant,
      parentId: user,
      timestamp: 1001 + turn * 3,
      message: {
        role: 'assistant',
        content: [{ type: 'toolCall', id: call, name: 'read', arguments: { path: 'module.ts' } }]
      }
    }),
    JSON.stringify({
      type: 'message',
      id: `r-${turn}`,
      parentId: assistant,
      timestamp: 1002 + turn * 3,
      message: {
        role: 'toolResult',
        toolCallId: call,
        toolName: 'read',
        content: [{ type: 'text', text: textOf(turn) }]
      }
    })
  )
  parent = `r-${turn}`
}
writeFileSync(file, records.join('\n') + '\n', 'utf8')
const sourceMb = Math.round((Buffer.byteLength(records.join('\n')) / 1048576) * 10) / 10

process.env.PI_CODING_AGENT_SESSION_DIR = sessions
clearSessionCache()
const opened = await openSessionFile(file, sessions)
assert.ok(opened, 'the fixture did not open')
await opened.handle.close().catch(() => {})

const ids = Array.from({ length: TURNS }, (_, index) => `call-${index}`)
const time = async (task) => {
  const started = process.hrtime.bigint()
  const value = await task()
  return { ms: Number(process.hrtime.bigint() - started) / 1e6, value }
}

// One row at a time: the door a single opened row uses.
const singles = await time(async () => {
  const answers = []
  for (const id of ids) answers.push(await readToolOutput(file, id, [sessions]))
  return answers
})
const afterSingles = getToolOutputStats()

// The batch: the door the rows that open together use.
const batch = await time(() => readToolOutputs(file, ids, [sessions]))
const afterBatch = getToolOutputStats()

const singlesMatch = singles.value.every((entry, index) => entry?.text === textOf(index))
const batchMatch = ids.every((id, index) => batch.value[id]?.text === textOf(index))
const missing = await readToolOutputs(file, ['call-not-there'], [sessions])

console.log(
  JSON.stringify(
    {
      turns: TURNS,
      outputChars: OUTPUT_CHARS,
      sourceMb,
      singleMs: Math.round(singles.ms),
      singleCalls: afterSingles.calls,
      singleScans: afterSingles.scans,
      batchMs: Math.round(batch.ms),
      batchCalls: afterBatch.calls - afterSingles.calls,
      batchScans: afterBatch.scans - afterSingles.scans,
      speedup: Math.round((singles.ms / Math.max(1, batch.ms)) * 10) / 10,
      singlesMatch,
      batchMatch,
      missingIds: Object.keys(missing).length
    },
    null,
    2
  )
)
rmSync(out, { recursive: true, force: true })

/**
 * The batch is one request, every row is the recorded text, and an id the file
 * does not hold is simply absent.
 *
 * `calls` is the gate — a request per row is what made ten expanded rows pay ten
 * times for the same file — while `scans` counts the physical passes over the
 * file (a tail window that misses falls back to the head, so a batch may pass
 * twice and a single row may too).
 */
assert.equal(afterSingles.calls, TURNS, `the single door was used ${afterSingles.calls} times, not ${TURNS}`)
assert.equal(afterBatch.calls - afterSingles.calls, 1, 'the batch did not ask for the conversation once')
assert.ok(afterBatch.scans - afterSingles.scans <= 2, 'the batch passed over the file more than twice')
assert.equal(singlesMatch, true, 'a single read did not return the recorded text')
assert.equal(batchMatch, true, 'a batch read did not return every recorded text')
assert.equal(Object.keys(missing).length, 0, 'an id the file does not hold came back')
assert.ok(batch.ms * 3 <= singles.ms, `the batch won ${(singles.ms / batch.ms).toFixed(1)}x, not 3x`)
console.log(
  `[tool-output-batch] PASS ${TURNS} expanded rows read the conversation once ` +
    `(${Math.round(batch.ms)} ms, ${afterBatch.scans - afterSingles.scans} pass(es)) instead of ${TURNS} ` +
    `times (${Math.round(singles.ms)} ms, ${afterSingles.scans} pass(es), ` +
    `${(singles.ms / batch.ms).toFixed(1)}x) and every text is the recorded one`
)
