/**
 * What an open tool row costs the phone while a command streams into it.
 *
 * The phone draws one page of a tool result and a label saying how many lines
 * are still hidden, so it needs the whole text's line count. Its own version
 * walked every line of the log on every render — and a command streaming into an
 * open row re-renders on every update, so the cost grew with the log and was paid
 * again on every frame. The desktop's command log already solved this
 * (`lineCountAfterAppend` + `splitLog`'s known total, held by the `command-log`
 * gate); `src/remote/src/lib/tool-log.ts` gives the phone the same machinery.
 *
 * This instrument runs both shapes over the same growing log and compares them:
 *
 *   - the old one (kept here verbatim) walks the whole text per frame;
 *   - the new one counts only the appended tail and stops the page at its
 *     boundary;
 *   - both must produce the same visible page and the same hidden-line label at
 *     every frame.
 *
 *   node scripts/perf/remote-tool-log.mjs
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const out = mkdtempSync(path.join(tmpdir(), 'remote-tool-log-'))
const bundle = path.join(out, 'tool-log.mjs')

const esbuild = require('esbuild')
await esbuild.build({
  entryPoints: [path.join(root, 'src', 'remote', 'src', 'lib', 'tool-log.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: bundle,
  logLevel: 'warning',
  alias: {
    '@shared': path.join(root, 'src', 'shared'),
    '@renderer': path.join(root, 'src', 'renderer', 'src')
  }
})
const { createLineCounter, pageToolOutput } = await import(pathToFileURL(bundle).href)

/** The desktop's own line count, to judge both shapes against. */
const logBundle = path.join(out, 'log-output.mjs')
await esbuild.build({
  entryPoints: [path.join(root, 'src', 'renderer', 'src', 'lib', 'log-output.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: logBundle,
  logLevel: 'warning'
})
const { countLines } = await import(pathToFileURL(logBundle).href)

/* ------------------------------------------------------------------ fixture */

const PAGE = 40
const FIRST = 1_000
const FRAMES = 120
const PER_FRAME = 40
const LINE = '  worker 7 | task finished in 35 ms | compiled module in 12 ms | cache hit\n'

/** The shape the phone shipped: walk every newline, every time. */
function sliceHeadLines(text, limit) {
  let count = 1
  let cut = -1
  let offset = 0
  while (true) {
    const newline = text.indexOf('\n', offset)
    if (newline < 0) break
    if (count === limit) cut = newline
    count += 1
    offset = newline + 1
  }
  if (cut < 0) return { visible: text, remaining: 0 }
  return { visible: text.slice(0, cut), remaining: count - limit }
}

let text = LINE.repeat(FIRST)
const frames = [text]
for (let frame = 0; frame < FRAMES; frame += 1) {
  text += LINE.repeat(PER_FRAME)
  frames.push(text)
}
const finalKb = Math.round(Buffer.byteLength(text) / 1024)

/* ---------------------------------------------------------------- readings */

function measured(run) {
  const started = process.hrtime.bigint()
  const value = run()
  return { ms: Number(process.hrtime.bigint() - started) / 1e6, value }
}

const before = measured(() => {
  const results = []
  for (const frame of frames) results.push(sliceHeadLines(frame, PAGE))
  return results
})
const after = measured(() => {
  const counter = createLineCounter()
  const results = []
  for (const frame of frames) results.push(pageToolOutput(frame, PAGE, counter(frame)))
  return results
})

const oldResults = before.value
const newResults = after.value
const oldMs = before.ms
const newMs = after.ms

const failures = []
function expect(condition, message) {
  if (!condition) failures.push(message)
}

expect(oldResults.length === frames.length && newResults.length === frames.length, 'a frame was skipped')
let overCounted = 0
for (let index = 0; index < frames.length; index += 1) {
  if (oldResults[index].visible !== newResults[index].visible) {
    failures.push(`frame ${index} drew a different page`)
    break
  }
  // The label is judged against the desktop's own line count, not against the
  // shape this replaced: the old one counted a trailing newline as opening an
  // empty line, so a 1 000-line log read "1 001 lines" whenever it ended on one.
  const correct = Math.max(0, countLines(frames[index]) - PAGE)
  if (newResults[index].remaining !== correct) {
    failures.push(
      `frame ${index} hid ${newResults[index].remaining} lines where the log has ${correct}`
    )
    break
  }
  if (oldResults[index].remaining !== correct) overCounted += 1
}
expect(newResults[frames.length - 1].remaining > 0, 'the fixture never overflowed its page')

console.log(
  `${FRAMES} frames of an appending log, final ${finalKb} KB: ` +
    `before ${oldMs.toFixed(1)} ms, after ${newMs.toFixed(2)} ms ` +
    `(${(oldMs / Math.max(newMs, 0.001)).toFixed(0)}x), same pages, ` +
    `${overCounted} frame(s) the old label counted one line too many`
)

rmSync(out, { recursive: true, force: true })

if (failures.length > 0) {
  for (const failure of failures) console.error(`[fail] ${failure}`)
  process.exit(1)
}

process.stdout.write(
  `${JSON.stringify({
    frames: FRAMES,
    finalKb,
    pageLines: PAGE,
    beforeMs: Number(oldMs.toFixed(1)),
    afterMs: Number(newMs.toFixed(2)),
    speedup: Number((oldMs / Math.max(newMs, 0.001)).toFixed(1)),
    samePages: true,
    overCounted
  })}\n`
)
