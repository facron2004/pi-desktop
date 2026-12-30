/**
 * What the phone's answers weigh on the wire.
 *
 * The phone's two largest answers — the home screen (every project's page of
 * conversations plus the activity summary) and one project's listing — are
 * JSON built from rows that share all of their keys, and they were sent as
 * plain text: a phone on the same Wi-Fi paid for every byte, a phone over the
 * tunnel paid seconds for a screen it had already seen. `sendJsonBody` now
 * gzips an answer the request will decode, and this instrument is what says
 * how much that is worth and that nothing else changed:
 *
 *   - the same JSON, byte for byte, whether it arrived compressed or not;
 *   - a request that sends no `Accept-Encoding`, or refuses gzip with `q=0`,
 *     still gets identity;
 *   - an answer under the threshold is never wrapped in a codec that costs
 *     more than it saves;
 *   - what the compression itself costs the main thread.
 *
 * The service is the real one, wired to fakes exactly as `tests/remote-access`
 * wires it, on session files written into a temporary session root: the walk,
 * the projection and the serialization are the app's own.
 *
 *   node scripts/perf/remote-wire.mjs
 */
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gzipSync, gunzipSync } from 'node:zlib'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

const PROJECTS = 12
const CONVERSATIONS = 120
const TOKEN = 'a'.repeat(32)
/** Supervisor lookups one home answer makes; see the note at the service. */
let sessionInfoCalls = 0

/* ------------------------------------------------------------------ fixture */

const out = mkdtempSync(path.join(tmpdir(), 'remote-wire-'))
const userData = path.join(out, 'userData')
const uiDirectory = path.join(out, 'ui')
const sessionRoot = path.join(out, 'sessions')
mkdirSync(userData, { recursive: true })
mkdirSync(uiDirectory, { recursive: true })
mkdirSync(sessionRoot, { recursive: true })
// The listing reads the root Pi's own environment names, once per process.
process.env.PI_CODING_AGENT_SESSION_DIR = sessionRoot

/**
 * A conversation in the shape Pi writes, with a name and a preview the listing
 * reads. The wording is deliberately unlike the synthetic rows of a micro
 * benchmark: the ratio this prints must be one a real library could reach.
 */
function writeConversation(workspacePath, folder, id, index) {
  const stamp = Date.now() - index * 600_000
  const prompt = `In packages/core, why does the connection pool keep handing back a socket the server already closed? Check the retry path and the idle eviction timer (#${index}).`
  const answer = 'The eviction timer compares against the last write, not the last read, so a connection the peer dropped while idle is still considered fresh. I moved the check to the read stamp and added a regression test.'
  const records = [
    { type: 'session', version: 3, id, cwd: workspacePath, timestamp: new Date(stamp).toISOString() },
    {
      type: 'message',
      id: `${id}-user`,
      parentId: null,
      timestamp: stamp,
      message: { role: 'user', content: prompt }
    },
    {
      type: 'message',
      id: `${id}-answer`,
      parentId: `${id}-user`,
      timestamp: stamp + 500,
      message: { role: 'assistant', content: answer }
    }
  ]
  writeFileSync(
    path.join(sessionRoot, folder, `${id}.jsonl`),
    `${records.map((record) => JSON.stringify(record)).join('\n')}\n`,
    'utf8'
  )
}

const workspaces = []
for (let project = 0; project < PROJECTS; project += 1) {
  const workspacePath = path.join(out, 'projects', `project-${project}`)
  mkdirSync(workspacePath, { recursive: true })
  const folder = `--${workspacePath.replace(/^[\\/]+/, '').replace(/[\\/:]/g, '-')}--`
  mkdirSync(path.join(sessionRoot, folder), { recursive: true })
  for (let index = 0; index < CONVERSATIONS; index += 1) {
    writeConversation(workspacePath, folder, `conversation-${project}-${index}`, index)
  }
  workspaces.push({ id: `workspace-${project}`, name: `Project ${project}`, path: workspacePath })
}

writeFileSync(
  path.join(userData, 'remote-access.json'),
  JSON.stringify({
    enabled: true,
    devices: [{ id: 'phone-1', name: 'Phone', pairedAt: 1, tokenHash: createHash('sha256').update(TOKEN).digest('hex') }]
  })
)

/* ------------------------------------------------------------- the service */

const esbuild = require('esbuild')
/**
 * `remote-access.ts` reaches `electron` through the modules beside it (the CLI
 * discovery and the supervisor), and this instrument runs under plain Node: the
 * stand-in answers the handful of members those modules touch at import time.
 * Nothing here is asked for Electron's real behaviour.
 */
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
    '  whenReady: () => Promise.resolve(),',
    '  on: () => {},',
    '  quit: () => {}',
    '}',
    'export const ipcMain = { handle: () => {}, on: () => {}, removeHandler: () => {} }',
    'export const shell = { openExternal: async () => {}, openPath: async () => {} }',
    'export const dialog = {}',
    'export const BrowserWindow = class {}',
    'export default { app, ipcMain, shell, dialog, BrowserWindow }',
    ''
  ].join('\n')
)
async function bundle(entry, name) {
  const outfile = path.join(out, name)
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile,
    logLevel: 'warning',
    alias: { '@shared': path.join(root, 'src', 'shared'), electron: electronStub }
  })
  return import(pathToFileURL(outfile).href)
}

const { RemoteAccessService } = await bundle(path.join(root, 'src', 'main', 'remote-access.ts'), 'remote-access.mjs')

const service = new RemoteAccessService({
  userData,
  uiDirectory,
  version: '0.0.0-perf',
  machineName: () => 'perf-machine',
  settings: { get: () => ({ workspaces }) },
  // Counting the supervisor lookups: a home answer used to ask "is this one
  // running?" once per row — twice, for the page and for the activity summary —
  // and one answer about the whole screen is enough when nothing runs.
  supervisor: Object.assign(new EventEmitter(), {
    sessionInfo: () => {
      sessionInfoCalls += 1
      return undefined
    },
    runningKeys: () => []
  }),
  customInstructions: () => undefined
})
const internals = service
internals.server = {}
internals.enabled = true
internals.devices = [
  {
    id: 'phone-1',
    name: 'Phone',
    pairedAt: 1,
    tokenHash: createHash('sha256').update(TOKEN).digest('hex')
  }
]

/** One request through the real handler, with the bytes it answered. */
async function request(urlPath, { acceptEncoding } = {}) {
  const headers = {
    host: '127.0.0.1',
    origin: 'http://127.0.0.1',
    authorization: `Bearer ${TOKEN}`
  }
  if (acceptEncoding !== undefined) headers['accept-encoding'] = acceptEncoding
  const request = Object.assign(Readable.from([]), {
    method: 'GET',
    url: urlPath,
    headers,
    socket: { remoteAddress: '127.0.0.1' }
  })
  let status = 0
  let responseHeaders = {}
  let bytes = Buffer.alloc(0)
  const response = {
    req: request,
    setHeader: (name, value) => {
      responseHeaders[String(name).toLowerCase()] = value
    },
    writeHead: (code, extra) => {
      status = code
      for (const [name, value] of Object.entries(extra ?? {})) {
        responseHeaders[String(name).toLowerCase()] = value
      }
      return response
    },
    end: (value) => {
      if (value !== undefined) bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8')
    }
  }
  await internals.handleRequest(request, response)
  const coding = responseHeaders['content-encoding']
  return {
    status,
    headers: responseHeaders,
    bytes,
    coding,
    body: coding === 'gzip' ? gunzipSync(bytes).toString('utf8') : bytes.toString('utf8'),
    wireBytes: bytes.byteLength
  }
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.floor(sorted.length / 2)]
}

const failures = []
function expect(condition, message) {
  if (!condition) failures.push(message)
}

/** Warm the listing so the measurement is the answer, not the first disk read. */
await request('/api/home')

/* -------------------------------------------------------------- the readings */

sessionInfoCalls = 0
const home = await request('/api/home', { acceptEncoding: 'gzip, deflate, br' })
const homeLookups = sessionInfoCalls
const homePlain = await request('/api/home')
const homeRefused = await request('/api/home', { acceptEncoding: 'gzip;q=0, identity' })
const listingUrl = '/api/workspaces/workspace-0/sessions'
const listing = await request(listingUrl, { acceptEncoding: 'gzip' })
const listingPlain = await request(listingUrl)
const small = await request('/api/workspaces', { acceptEncoding: 'gzip' })

expect(home.status === 200, `the home answer answered ${home.status}`)
// A count, not a time: one home answer used to ask the supervisor about every
// row it touched (the 120-row page and the full activity list, per project).
expect(
  homeLookups === 0,
  `a home answer with nothing running asked the supervisor ${homeLookups} time(s)`
)
expect(home.coding === 'gzip', `the home answer was sent as ${home.coding ?? 'identity'}`)
expect(listing.coding === 'gzip', `the project listing was sent as ${listing.coding ?? 'identity'}`)
/**
 * The home answer carries the moment it was read (`activity.checkedAt`), so two
 * calls are never byte-identical; every other field must be.
 */
function withoutReadMoment(body) {
  const parsed = JSON.parse(body)
  if (parsed?.activity) delete parsed.activity.checkedAt
  return JSON.stringify(parsed)
}
expect(
  withoutReadMoment(home.body) === withoutReadMoment(homePlain.body),
  'the compressed home answer does not decode to the plain one'
)
expect(listing.body === listingPlain.body, 'the compressed listing does not decode to the plain one')
expect(homeRefused.coding === undefined, `a request that refuses gzip was sent ${homeRefused.coding}`)
expect(
  withoutReadMoment(homeRefused.body) === withoutReadMoment(homePlain.body),
  'the refused-gzip answer differs from the plain one'
)
expect(home.headers.vary === 'Accept-Encoding', 'the home answer carries no Vary to key the two encodings')
expect(
  small.coding === undefined,
  `a small answer (${small.wireBytes} bytes) was compressed, which costs more than it saves`
)
expect(
  Number(home.headers['content-length']) === home.wireBytes,
  'the home answer names a Content-Length that is not the bytes it sent'
)

/** What the home answer costs the main thread, compression included. */
const answerMs = []
for (let round = 0; round < 5; round += 1) {
  const started = process.hrtime.bigint()
  await request('/api/home', { acceptEncoding: 'gzip' })
  answerMs.push(Number(process.hrtime.bigint() - started) / 1e6)
}

/**
 * The codec on its own, on the largest body the server sends: this is what the
 * main thread pays to make the answer small, so it is the number that decides
 * whether the level is worth raising.
 */
const gzipMs = []
for (let round = 0; round < 5; round += 1) {
  const started = process.hrtime.bigint()
  gzipSync(homePlain.body)
  gzipMs.push(Number(process.hrtime.bigint() - started) / 1e6)
}

const rows = [
  {
    answer: '/api/home',
    rows: PROJECTS * CONVERSATIONS,
    plain: homePlain.wireBytes,
    compressed: home.wireBytes,
    ratio: homePlain.wireBytes / home.wireBytes
  },
  {
    answer: 'one project listing',
    rows: CONVERSATIONS,
    plain: listingPlain.wireBytes,
    compressed: listing.wireBytes,
    ratio: listingPlain.wireBytes / listing.wireBytes
  }
]

for (const row of rows) {
  console.log(
    `${row.answer.padEnd(20)} ${String(row.rows).padStart(5)} rows  ` +
      `${String(row.plain).padStart(8)} B -> ${String(row.compressed).padStart(7)} B  ` +
      `${row.ratio.toFixed(1)}x`
  )
}
console.log(
  `a small answer (${small.wireBytes} B) stays ${small.coding ?? 'identity'}; ` +
    `the home answer costs ${median(answerMs).toFixed(2)} ms to build and ` +
    `${median(gzipMs).toFixed(2)} ms to compress`
)

// The service was never listening — its `server` is a stand-in — so there is
// no listener to close; the fixture is the only thing to take away.
internals.enabled = false
rmSync(out, { recursive: true, force: true })

if (failures.length > 0) {
  for (const failure of failures) console.error(`[fail] ${failure}`)
  process.exit(1)
}

process.stdout.write(
  `${JSON.stringify({
    home: { plain: homePlain.wireBytes, compressed: home.wireBytes, ratio: rows[0].ratio },
    listing: { plain: listingPlain.wireBytes, compressed: listing.wireBytes, ratio: rows[1].ratio },
    small: { bytes: small.wireBytes, coding: small.coding ?? 'identity' },
    homeAnswerMs: median(answerMs),
    homeSupervisorLookups: homeLookups,
    rowsInHome: PROJECTS * CONVERSATIONS,
    gzipMs: median(gzipMs),
    identical: true
  })}\n`
)
process.exit(0)
