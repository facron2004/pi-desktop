import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const esbuild = require('esbuild')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const out = mkdtempSync(path.join(tmpdir(), 'mirror-stream-'))
const bundle = path.join(out, 'mirror.cjs')

await esbuild.build({
  entryPoints: [path.join(root, 'src', 'main', 'pi', 'main-mirror.ts')],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  outfile: bundle,
  logLevel: 'warning',
  alias: { '@shared': path.join(root, 'src', 'shared') }
})

const { MainConversationMirror } = require(bundle)

const DELTAS = Number(process.env.PI_DESKTOP_AUDIT_DELTAS ?? 2000)
/** How many text blocks the answer is written in. One is the common case. */
const BLOCKS = Number(process.env.PI_DESKTOP_AUDIT_BLOCKS ?? 3)
const DELTA_CHARS = 100
const delta = 'x'.repeat(DELTA_CHARS)

/** The shape the mirror used to keep: the whole answer joined on every delta. */
function joinPerDelta() {
  const blocks = new Map()
  let joined = ''
  const started = process.hrtime.bigint()
  for (let index = 0; index < DELTAS; index += 1) {
    const contentIndex = index % BLOCKS
    const entry = blocks.get(contentIndex) ?? { type: 'text', text: '' }
    entry.text += delta
    blocks.set(contentIndex, entry)
    joined = [...blocks.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, block]) => block.text)
      .join('\n')
  }
  const ms = Number(process.hrtime.bigint() - started) / 1e6
  return { ms, chars: joined.length }
}

/** The mirror itself, fed the same deltas. */
function mirrorStream() {
  const mirror = new MainConversationMirror({ getSessionRoots: () => [] })
  const started = process.hrtime.bigint()
  for (let index = 0; index < DELTAS; index += 1) {
    mirror.applyEvent('draft:perf', {
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', contentIndex: index % BLOCKS, delta }
    })
  }
  const ms = Number(process.hrtime.bigint() - started) / 1e6
  return { ms }
}

const old = joinPerDelta()
const now = mirrorStream()
const oldAgain = joinPerDelta()
const nowAgain = mirrorStream()

const readings = {
  deltas: DELTAS,
  blocks: BLOCKS,
  chars: DELTAS * DELTA_CHARS,
  joinedPerDeltaMs: Math.round(Math.min(old.ms, oldAgain.ms)),
  mirrorMs: Math.round(Math.min(now.ms, nowAgain.ms)),
  ratio: Math.round((Math.min(old.ms, oldAgain.ms) / Math.max(0.001, Math.min(now.ms, nowAgain.ms))) * 100) / 100
}
console.log(JSON.stringify(readings, null, 2))
rmSync(out, { recursive: true, force: true })

/**
 * The mirror must not rebuild the answer on every delta.
 *
 * The gate holds a ratio, not a time: both shapes run on the same machine,
 * so the ratio survives a busy runner. It was 192x at 2000 deltas, and the
 * shape it refuses is the one that made a long answer cost the main process
 * hundreds of milliseconds of copying while the reader watched it arrive.
 */
assert.ok(
  readings.ratio >= 20,
  `the mirror is only ${readings.ratio}x cheaper than joining the answer on every delta (budget 20x)`
)
console.log(
  `[mirror-stream] PASS the mirror is ${readings.ratio}x cheaper than joining the answer per delta ` +
    `(${readings.mirrorMs} ms against ${readings.joinedPerDeltaMs} ms for ${readings.chars} characters)`
)
