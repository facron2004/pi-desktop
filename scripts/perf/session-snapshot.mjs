/**
 * What the phone's conversation snapshot costs the desktop.
 *
 * `GET /api/session` is the other big phone route, and the one that runs on
 * every connect and every reconnect: it opens the conversation, projects the
 * last `MAX_REMOTE_MESSAGES` of it, deep-clones the result through
 * `safeRemoteValue`, serialises it and (since the wire change) gzips it. It was
 * a candidate for an `ETag` and a `304` like `/api/activity`, so this measures
 * what that could actually save:
 *
 *   - the body is **bounded** — a hundred messages, each capped — so it is far
 *     smaller than the session file it comes from;
 *   - the whole answer costs a few milliseconds, and travels as under a
 *     kilobyte once compressed.
 *
 * Those two numbers are what closed the lead (`docs/performance-baseline.md`,
 * *Closed leads*): an `ETag` would add a branch to the phone's streaming state
 * machine to save about that much. The instrument stays, because the bound is
 * the thing worth holding — a snapshot that grew with the conversation would be
 * a real regression.
 *
 *   node scripts/perf/session-snapshot.mjs
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const out = mkdtempSync(path.join(tmpdir(), 'session-snapshot-'))
const bundle = path.join(out, 'remote-access.mjs')
const electronStub = path.join(out, 'electron-stub.mjs')
writeFileSync(
  electronStub,
  [
    'export const app = {',
    "  getPath: () => process.env.TEMP ?? '/tmp',",
    '  getAppPath: () => process.cwd(),',
    "  getName: () => 'pi-desktop',",
    "  getVersion: () => '0.0.0-perf',",
    '  isPackaged: false,',
    '  on: () => {},',
    '  quit: () => {}',
    '}',
    'export const ipcMain = { handle: () => {}, on: () => {}, removeHandler: () => {} }',
    'export const shell = { openExternal: async () => {}, openPath: async () => {} }',
    'export const dialog = {}',
    'export default { app, ipcMain, shell, dialog }',
    ''
  ].join('\n')
)

const esbuild = require('esbuild')
await esbuild.build({
  entryPoints: [path.join(root, 'src', 'main', 'remote-access.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: bundle,
  logLevel: 'warning',
  alias: { '@shared': path.join(root, 'src', 'shared'), electron: electronStub }
})
const { RemoteAccessService } = await import(pathToFileURL(bundle).href)

/* ------------------------------------------------------------------ fixture */

const TURNS = 40
const TOKEN = 'a'.repeat(32)
const userData = path.join(out, 'userData')
const sessions = path.join(out, 'sessions')
const project = path.join(out, 'project')
mkdirSync(userData, { recursive: true })
mkdirSync(sessions, { recursive: true })
mkdirSync(project, { recursive: true })
const folder = `--${project.replace(/^[\\/]+/, '').replace(/[\\/:]/g, '-')}--`
mkdirSync(path.join(sessions, folder), { recursive: true })

const answerOf = (turn) =>
  `Answer ${turn}: ` +
  'The reader keeps the parsed result in a cache that the parser reads, and the panel asks for it once. '.repeat(24)
const resultOf = (turn) =>
  `result ${turn}: ` + 'the reader keeps this line in the panel\n'.repeat(260)
const records = [{ type: 'session', version: 3, id: 'conv', cwd: project, timestamp: new Date().toISOString() }]
let parent = null
for (let turn = 0; turn < TURNS; turn += 1) {
  const user = `u-${turn}`
  const assistant = `a-${turn}`
  const result = `r-${turn}`
  records.push(
    {
      type: 'message',
      id: user,
      parentId: parent,
      timestamp: Date.now(),
      message: {
        role: 'user',
        content: `Question ${turn}: explain the reader and the panel, with the three cases that matter for the streaming path.`
      }
    },
    {
      type: 'message',
      id: assistant,
      parentId: user,
      timestamp: Date.now(),
      message: { role: 'assistant', content: answerOf(turn) }
    },
    {
      type: 'message',
      id: result,
      parentId: assistant,
      timestamp: Date.now(),
      message: {
        role: 'toolResult',
        toolCallId: `call-${turn}`,
        toolName: 'read',
        content: [{ type: 'text', text: resultOf(turn) }]
      }
    }
  )
  parent = result
}
const conversationBytes = records.reduce((sum, record) => sum + Buffer.byteLength(JSON.stringify(record)), 0)
writeFileSync(path.join(sessions, folder, 'conv.jsonl'), `${records.map((record) => JSON.stringify(record)).join('\n')}\n`)

const device = {
  id: 'phone-1',
  name: 'Phone',
  pairedAt: 1,
  tokenHash: createHash('sha256').update(TOKEN).digest('hex')
}
writeFileSync(
  path.join(userData, 'remote-access.json'),
  JSON.stringify({ enabled: true, devices: [device] })
)
process.env.PI_CODING_AGENT_SESSION_DIR = sessions

const { EventEmitter } = require('node:events')
const service = new RemoteAccessService({
  userData,
  uiDirectory: userData,
  version: '0.0.0-perf',
  machineName: () => 'perf-machine',
  settings: { get: () => ({ workspaces: [{ id: 'w', name: 'W', path: project }] }) },
  supervisor: Object.assign(new EventEmitter(), { sessionInfo: () => undefined, runningKeys: () => [] }),
  customInstructions: () => undefined
})
// The state file is read asynchronously after construction; wait for it before
// forcing the two fields the harness normally sets by hand.
await new Promise((resolve) => setTimeout(resolve, 80))
service.server = {}
service.enabled = true
service.devices = [device]

async function read(acceptEncoding) {
  const headers = {
    host: '127.0.0.1',
    origin: 'http://127.0.0.1',
    authorization: `Bearer ${TOKEN}`
  }
  if (acceptEncoding) headers['accept-encoding'] = acceptEncoding
  const request = Object.assign(Readable.from([]), {
    method: 'GET',
    url: '/api/session?workspaceId=w&sessionId=conv',
    headers,
    socket: { remoteAddress: '127.0.0.1' }
  })
  let status = 0
  const responseHeaders = {}
  let bytes = Buffer.alloc(0)
  const response = {
    req: request,
    setHeader: (name, value) => {
      responseHeaders[String(name).toLowerCase()] = value
    },
    writeHead: (code, extra) => {
      status = code
      Object.assign(responseHeaders, extra ?? {})
    },
    end: (value) => {
      if (value !== undefined) bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value))
    }
  }
  const started = process.hrtime.bigint()
  await service.handleRequest(request, response)
  return {
    status,
    ms: Number(process.hrtime.bigint() - started) / 1e6,
    bytes: bytes.byteLength,
    body: bytes
  }
}

const warm = await read('gzip')
if (warm.status !== 200) {
  console.error(`[fail] the snapshot answered ${warm.status}`)
  process.exit(1)
}
const firstMs = warm.ms
const runs = []
for (let index = 0; index < 7; index += 1) runs.push(await read('gzip'))
const plain = await read()
const sorted = [...runs].sort((left, right) => left.ms - right.ms)
const medianMs = sorted[Math.floor(sorted.length / 2)].ms

const failures = []
function expect(condition, message) {
  if (!condition) failures.push(message)
}
const snapshot = JSON.parse(plain.body.toString('utf8'))
const messages = Array.isArray(snapshot.messages) ? snapshot.messages : []
expect(messages.length <= 100, `the snapshot carried ${messages.length} messages`)
expect(
  JSON.stringify(messages).includes('Answer '),
  'the snapshot does not carry the conversation'
)
// The message cap bounds it; the ceiling here is a hang net, not a target.
expect(plain.bytes < 512 * 1024, `the snapshot body is ${Math.round(plain.bytes / 1024)} KB`)
expect(medianMs < 50, `building the snapshot took ${medianMs.toFixed(1)} ms`)
expect(runs[0].bytes === plain.bytes || runs[0].bytes * 8 < plain.bytes, 'the snapshot was not compressed')
// The reconnect path: an unchanged conversation must not be projected and
// serialised again, so the kept answer is a fraction of the first one.
expect(medianMs * 2 < firstMs, `the kept snapshot (${medianMs.toFixed(2)} ms) was not cheaper than the first (${firstMs.toFixed(2)} ms)`)

const kb = (bytes) => `${Math.round(bytes / 1024)} KB`
console.log(
  `${TURNS} turns (${kb(conversationBytes)} on disk): the snapshot is ${kb(plain.bytes)} / ` +
    `${runs[0].bytes} B gzipped, ${messages.length} messages — ` +
    `${firstMs.toFixed(2)} ms the first time, ${medianMs.toFixed(2)} ms after that`
)

rmSync(out, { recursive: true, force: true })

if (failures.length > 0) {
  for (const failure of failures) console.error(`[fail] ${failure}`)
  process.exit(1)
}

process.stdout.write(
  `${JSON.stringify({
    turns: TURNS,
    conversationKb: Math.round(conversationBytes / 1024),
    messages: messages.length,
    plainBytes: plain.bytes,
    gzipBytes: runs[0].bytes,
    ratio: Number((plain.bytes / runs[0].bytes).toFixed(1)),
    firstMs: Number(firstMs.toFixed(2)),
    buildMs: Number(medianMs.toFixed(2))
  })}\n`
)
