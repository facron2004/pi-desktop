/**
 * What reading a conversation costs.
 *
 * The phone's snapshot reads the session file through the same reader the
 * desktop hydrates with, and a file under the reader's window is read whole.
 * The phone asks for that snapshot after a run settles, so the cost lands on
 * the main process — the one the desktop's window is waiting on.
 *
 *   node scripts/perf/session-read.mjs
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const esbuild = require('esbuild')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const out = mkdtempSync(path.join(tmpdir(), 'session-read-'))
const bundle = path.join(out, 'read.cjs')

await esbuild.build({
  entryPoints: [path.join(root, 'src', 'main', 'sessions.ts')],
  bundle: true,
  // CommonJS: the module reaches for Node's built-ins through require.
  format: 'cjs',
  platform: 'node',
  outfile: bundle,
  logLevel: 'warning',
  alias: { '@shared': path.join(root, 'src', 'shared') }
})

const { readSessionConversation, getSessionConversationCacheStats } = require(bundle)

/** A conversation of roughly `megabytes` megabytes, in Pi's own record shape. */
function writeConversation(target, megabytes) {
  const records = [
    JSON.stringify({
      type: 'session',
      version: 3,
      id: 'bench',
      cwd: target,
      timestamp: new Date().toISOString()
    })
  ]
  const body =
    'The loader keeps the parsed result in a cache and the parser reads it back, so the second call is cheaper than the first. '
  let index = 0
  let bytes = records[0].length
  while (bytes < megabytes * 1024 * 1024) {
    const user = JSON.stringify({
      type: 'message',
      id: `u-${index}`,
      parentId: index === 0 ? null : `a-${index - 1}`,
      timestamp: Date.now(),
      message: { role: 'user', content: `Question ${index}: ${body}` }
    })
    const answer = JSON.stringify({
      type: 'message',
      id: `a-${index}`,
      parentId: `u-${index}`,
      timestamp: Date.now(),
      message: { role: 'assistant', content: `Answer ${index}: ${body}` }
    })
    records.push(user, answer)
    bytes += user.length + answer.length
    index += 1
  }
  writeFileSync(target, `${records.join('\n')}\n`, 'utf8')
  return index
}

/** The reader's window: a file over it is read as its newest window. */
const READER_WINDOW_MB = 24

const readings = []
for (const megabytes of [1, 8, 24]) {
  const file = path.join(out, `session-${megabytes}.jsonl`)
  const turns = writeConversation(file, megabytes)
  const coldStarted = process.hrtime.bigint()
  const first = await readSessionConversation(file)
  const coldMs = Number(process.hrtime.bigint() - coldStarted) / 1e6
  const warmStarted = process.hrtime.bigint()
  await readSessionConversation(file)
  const warmMs = Number(process.hrtime.bigint() - warmStarted) / 1e6
  // Pi appends a turn: the next read extends the projection from the appended
  // records instead of reading the file again. The phone asks for its snapshot
  // at that moment, and so does the mirror.
  const readsBefore = getSessionConversationCacheStats().reads
  appendFileSync(
    file,
    JSON.stringify({
      type: 'message',
      id: `u-${turns}`,
      parentId: `a-${turns - 1}`,
      timestamp: Date.now(),
      message: { role: 'user', content: 'One more question.' }
    }) + '\n',
    'utf8'
  )
  const appendedStarted = process.hrtime.bigint()
  const appended = await readSessionConversation(file)
  const appendedMs = Number(process.hrtime.bigint() - appendedStarted) / 1e6
  const stats = getSessionConversationCacheStats()
  readings.push({
    megabytes,
    turns,
    messages: first.messages.length,
    appendedMessages: appended.messages.length,
    coldMs: Math.round(coldMs),
    warmMs: Math.round(warmMs),
    appendedMs: Math.round(appendedMs),
    readsBeforeAppend: readsBefore,
    readsAfterAppend: stats.reads,
    appends: stats.appends
  })
}

console.log(JSON.stringify(readings, null, 2))
rmSync(out, { recursive: true, force: true })

/**
 * A read after Pi appended a turn must not read the file again.
 *
 * The count is a count and not a time: the appended records continue the same
 * branch, so the projection is extended from them. A reader that started at
 * the first byte would show up here as a read, whatever the machine's load is.
 */
for (const reading of readings) {
  // A file over the reader's window cannot be extended: the window moves as
  // the file grows, so the head of the conversation falls out of it and the
  // reader has to take the window again.
  if (reading.megabytes >= READER_WINDOW_MB) continue
  assert.equal(
    reading.readsAfterAppend,
    reading.readsBeforeAppend,
    `the read after the append read the file again (${reading.megabytes} MB)`
  )
  assert.equal(reading.appendedMessages, reading.messages + 1, 'the appended message is in the projection')
}
console.log(
  `[session-read] PASS a read after a turn extends the projection instead of reading the file ` +
    `(${readings
      .filter((reading) => reading.megabytes < READER_WINDOW_MB)
      .map((reading) => `${reading.megabytes} MB: ${reading.appendedMs} ms against ${reading.coldMs} ms`)
      .join(', ')})`
)
