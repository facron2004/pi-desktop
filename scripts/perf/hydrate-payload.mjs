/**
 * What a reopened conversation carries across the bridge.
 *
 * A conversation's recorded tool output is most of its bytes, and the
 * transcript only shows it when the reader opens that row. Hydration therefore
 * carries a preview of each long result and the row fetches the rest from the
 * session file. This measures the payload before and after, the time the
 * bridge's copy costs, and that the fetched text is the recorded one.
 *
 * The gate holds the **counts**: every long result is marked as truncated, the
 * payload is at least 8x smaller, and the fetch returns exactly the recorded
 * characters.
 *
 *   node scripts/perf/hydrate-payload.mjs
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
const out = mkdtempSync(path.join(tmpdir(), 'hydrate-payload-'))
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
  openSessionFile,
  readSessionConversation,
  readToolOutput,
  truncateHydratedToolOutputs,
  clearSessionCache
} = require(bundle)

const TURNS = Number(process.env.PI_DESKTOP_AUDIT_HYDRATE_TURNS ?? 20)
const OUTPUT_CHARS = Number(process.env.PI_DESKTOP_AUDIT_HYDRATE_OUTPUT ?? 500_000)

const sessions = path.join(out, 'sessions')
const workspace = path.join(sessions, '--C--hydrate--')
mkdirSync(workspace, { recursive: true })
const file = path.join(workspace, 'long-output.jsonl')

const records = [JSON.stringify({ type: 'session', version: 3, id: 'hydrate', cwd: 'C:/hydrate' })]
/** A `computer` result: one screenshot, stored in both `content` and `details`. */
const SCREENSHOT = 'iVBORw0KGgo'.padEnd(200_000, 'A')
/** A `subagent` result: the child run's transcript lives in `details.results[].messages`. */
const CHILD_MESSAGES = Array.from({ length: 40 }, (_, index) => ({
  type: 'message',
  role: index % 2 === 0 ? 'user' : 'assistant',
  timestamp: index,
  content: `child step ${index}: `.padEnd(4000, 'c')
}))
let parent = null
for (let turn = 0; turn < TURNS; turn += 1) {
  const user = `u-${turn}`
  const assistant = `a-${turn}`
  const call = `call-${turn}`
  const computer = turn === 0
  const subagent = turn === 1
  records.push(
    JSON.stringify({
      type: 'message',
      id: user,
      parentId: parent,
      timestamp: 1000 + turn * 3,
      message: { role: 'user', content: `Question ${turn}: read the module.` }
    }),
    JSON.stringify({
      type: 'message',
      id: assistant,
      parentId: user,
      timestamp: 1001 + turn * 3,
      message: {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: call,
            name: computer ? 'computer' : subagent ? 'subagent' : 'read',
            arguments: { path: 'module.ts' }
          }
        ]
      }
    }),
    computer
      ? JSON.stringify({
          type: 'message',
          id: `r-${turn}`,
          parentId: assistant,
          timestamp: 1002 + turn * 3,
          message: {
            role: 'toolResult',
            toolCallId: call,
            toolName: 'computer',
            content: [
              { type: 'text', text: 'clicked at 10,20' },
              { type: 'image', data: SCREENSHOT, mimeType: 'image/png' }
            ],
            details: { action: 'click', image: { data: SCREENSHOT, mimeType: 'image/png' } }
          }
        })
      : subagent
        ? JSON.stringify({
            type: 'message',
            id: `r-${turn}`,
            parentId: assistant,
            timestamp: 1002 + turn * 3,
            message: {
              role: 'toolResult',
              toolCallId: call,
              toolName: 'subagent',
              content: [{ type: 'text', text: '1 task completed' }],
              details: {
                results: [
                  {
                    task: 'inspect the module',
                    label: 'inspect',
                    status: 'completed',
                    output: 'inspected',
                    messages: CHILD_MESSAGES
                  }
                ]
              }
            }
          })
        : JSON.stringify({
            type: 'message',
            id: `r-${turn}`,
            parentId: assistant,
            timestamp: 1002 + turn * 3,
            message: {
              role: 'toolResult',
              toolCallId: call,
              toolName: 'read',
              content: [{ type: 'text', text: `line ${turn}: `.padEnd(OUTPUT_CHARS, 'x') }]
            }
          })
  )
  parent = `r-${turn}`
}
writeFileSync(file, records.join('\n') + '\n', 'utf8')

process.env.PI_CODING_AGENT_SESSION_DIR = sessions
clearSessionCache()
const opened = await openSessionFile(file, sessions)
assert.ok(opened, 'the fixture did not open')
const time = async (task) => {
  const started = process.hrtime.bigint()
  const value = await task()
  return { ms: Number(process.hrtime.bigint() - started) / 1e6, value }
}

const hydration = await time(() => readSessionConversation(opened.target, opened.handle))
await opened.handle.close().catch(() => {})
const messages = hydration.value.messages
const fullCopy = await time(() => Buffer.byteLength(JSON.stringify(messages), 'utf8'))
const truncated = truncateHydratedToolOutputs(messages)
const truncatedCopy = await time(() => Buffer.byteLength(JSON.stringify(truncated.messages), 'utf8'))

const fetchedStarted = process.hrtime.bigint()
const fetched = await readToolOutput(file, 'call-7', [sessions])
const fetchedMs = Number(process.hrtime.bigint() - fetchedStarted) / 1e6
const fetchedShotStarted = process.hrtime.bigint()
const fetchedShot = await readToolOutput(file, 'call-0', [sessions])
const fetchedShotMs = Number(process.hrtime.bigint() - fetchedShotStarted) / 1e6
const fetchedChildStarted = process.hrtime.bigint()
const fetchedChild = await readToolOutput(file, 'call-1', [sessions])
const fetchedChildMs = Number(process.hrtime.bigint() - fetchedChildStarted) / 1e6

const recorded = (turn) => `line ${turn}: `.padEnd(OUTPUT_CHARS, 'x')
const fetchMatches = Boolean(fetched) && fetched.text === recorded(7) && fetched.totalChars === OUTPUT_CHARS
const imageEntry = truncated.truncated.find((entry) => entry.image === true)
const detailsEntry = truncated.truncated.find((entry) => entry.details === true)
const hydratedChild = truncated.messages.find(
  (message) => message.role === 'toolResult' && message.toolCallId === 'call-1'
)
const carriedChildMessages = hydratedChild?.details?.results?.[0]?.messages?.length ?? 0
const shotData = fetchedShot?.details?.image?.data
const imageFetched = shotData === SCREENSHOT
const childMessages = fetchedChild?.details?.results?.[0]?.messages?.length ?? 0
const childFetched = childMessages === CHILD_MESSAGES.length

console.log(
  JSON.stringify(
    {
      turns: TURNS,
      outputChars: OUTPUT_CHARS,
      sourceMb: Math.round((Buffer.byteLength(records.join('\n')) / 1048576) * 10) / 10,
      messages: messages.length,
      fullPayloadMb: Math.round((fullCopy.value / 1048576) * 10) / 10,
      truncatedPayloadMb: Math.round((truncatedCopy.value / 1024) * 10) / 10 / 10,
      payloadRatio: Math.round((fullCopy.value / Math.max(1, truncatedCopy.value)) * 10) / 10,
      fullCopyMs: Math.round(fullCopy.ms),
      truncatedCopyMs: Math.round(truncatedCopy.ms),
      truncatedCount: truncated.truncated.length,
      imagePreviews: imageEntry ? 1 : 0,
      detailsPreviews: detailsEntry ? 1 : 0,
      childMessagesCarried: carriedChildMessages,
      fetchMatches,
      imageFetched,
      childFetched,
      fetchedMs: Math.round(fetchedMs),
      fetchedShotMs: Math.round(fetchedShotMs),
      fetchedChildMs: Math.round(fetchedChildMs),
      previewChars: truncated.messages.find((message) => message.role === 'toolResult')?.content?.[0]?.text?.length ?? 0
    },
    null,
    2
  )
)
rmSync(out, { recursive: true, force: true })

/**
 * Every long result is a preview on the bridge, and the file still has it all.
 *
 * The ratio is the point of the change; the counts are what make it a gate that
 * does not move with the runner's load. The fetch proves nothing was lost: the
 * text, the screenshot and the child transcript are the recorded ones, read
 * back through the verified gate.
 */
assert.equal(truncated.truncated.length, TURNS, `only ${truncated.truncated.length} of ${TURNS} results were previewed`)
assert.equal(imageEntry?.toolCallId, 'call-0', 'the computer result was not marked for its image')
assert.equal(detailsEntry?.toolCallId, 'call-1', 'the subagent result was not marked for its details')
assert.equal(carriedChildMessages, 0, 'the hydrated subagent result still carries the child transcript')
assert.ok(truncatedCopy.value * 8 <= fullCopy.value, `the payload shrank ${(fullCopy.value / truncatedCopy.value).toFixed(1)}x, not 8x`)
assert.equal(fetchMatches, true, 'the fetched output is not the recorded one')
assert.equal(imageFetched, true, 'the fetched details do not carry the recorded screenshot')
assert.equal(childFetched, true, 'the fetched details do not carry the child transcript')
console.log(
  `[hydrate-payload] PASS a ${TURNS}-turn conversation ships ` +
    `${(fullCopy.value / 1048576).toFixed(1)} MB of messages as ${(truncatedCopy.value / 1024).toFixed(0)} KB ` +
    `(${(fullCopy.value / truncatedCopy.value).toFixed(1)}x) with ${truncated.truncated.length} previews ` +
    `(a screenshot and a subagent transcript left out), and the full text, screenshot and child ` +
    `transcript are read back from the session file ` +
    `(${Math.round(fetchedMs)} ms / ${Math.round(fetchedShotMs)} ms / ${Math.round(fetchedChildMs)} ms)`
)
