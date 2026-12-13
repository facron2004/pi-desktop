/**
 * The storage page's walk, and how many file stats it keeps in flight.
 *
 * The page measures what the app keeps on disk before it paints. On a real
 * profile the walk is dominated by the Pi CLI overlay: an npm tree of sixteen
 * thousand files, and one `lstat` costs about a millisecond there (antivirus,
 * a roaming folder). Walking them one at a time kept the page on *Measuring…*
 * for seventeen seconds; with a bounded pool of stats it reads five
 * (`docs/performance-baseline.md`). This check holds the shape as a **count**,
 * because a count does not move with the runner's load:
 *
 * - the peak number of `lstat` calls in flight is the pool (8 or more; the old
 *   serial walk peaks at 1), and
 * - the report counts exactly the bytes and files it was given, area by area,
 *   so "parallel" can never mean "skipped half the tree".
 *
 * The fixture is deliberately one directory with many files: the pool fills
 * the moment the directory is enumerated, whatever the disk's latency is.
 *
 *   node scripts/perf/storage-walk.mjs
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

async function esbuildBuild(entry, outfile) {
  const esbuild = require('esbuild')
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile,
    external: ['electron'],
    alias: { '@shared': path.join(root, 'src', 'shared') },
    logLevel: 'silent'
  })
}

const FX_FILES_IN_PACKAGE = 300

/** A profile-shaped fixture; every file's bytes are known here. */
function createFixture() {
  const base = mkdtempSync(path.join(tmpdir(), 'storage-walk-'))
  const userData = path.join(base, 'userData')
  const sessions = path.join(base, 'sessions')
  const expected = {
    conversations: { bytes: 0, files: 0 },
    sideChats: { bytes: 0, files: 0 },
    chats: { bytes: 0, files: 0 },
    memories: { bytes: 0, files: 0 },
    indexes: { bytes: 0, files: 0 },
    updates: { bytes: 0, files: 0 },
    cli: { bytes: 0, files: 0 },
    logs: { bytes: 0, files: 0 },
    state: { bytes: 0, files: 0 }
  }

  const write = (file, size, area) => {
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, 'x'.repeat(size))
    expected[area].bytes += size
    expected[area].files += 1
  }

  write(path.join(sessions, '--C--project--', 'one.jsonl'), 100, 'conversations')
  write(path.join(sessions, '--C--project--', 'two.jsonl'), 110, 'conversations')
  write(path.join(sessions, 'flat.jsonl'), 20, 'conversations')
  write(path.join(sessions, '_side-chats', '--C--project--', 'side.jsonl'), 30, 'sideChats')
  write(path.join(userData, 'chats', 'note.txt'), 20, 'chats')
  write(path.join(userData, 'memories', 'memories.json'), 10, 'memories')
  write(path.join(userData, 'session-search-index', 'a.json'), 30, 'indexes')
  write(path.join(userData, 'session-index.json'), 40, 'indexes')
  write(path.join(userData, 'updates', 'installer.exe'), 50, 'updates')
  write(path.join(userData, 'logs', 'pi-desktop.log'), 11, 'logs')
  write(path.join(userData, 'settings.json'), 3, 'state')
  write(path.join(userData, 'cwd-gate', 'claim.json'), 4, 'state')

  const pkg = path.join(userData, 'pi-cli', 'installed', '1.0.0', 'node_modules', 'pack')
  for (let index = 0; index < FX_FILES_IN_PACKAGE; index += 1) {
    write(path.join(pkg, `file-${index}.js`), 7, 'cli')
  }
  write(path.join(userData, 'pi-cli', 'current.json'), 18, 'cli')

  return { base, userData, sessions, expected }
}

const fixture = createFixture()
const bundle = path.join(fixture.base, 'storage-usage.mjs')
await esbuildBuild(path.join(root, 'src', 'main', 'storage-usage.ts'), bundle)

// Count the stats while they are in flight. The patch lands before the bundle's
// first import of `node:fs/promises`, so its named binding is the counting one.
let inFlight = 0
let peak = 0
let calls = 0
const realStat = fs.promises.lstat
fs.promises.lstat = async function countingLstat(...args) {
  inFlight += 1
  calls += 1
  if (inFlight > peak) peak = inFlight
  try {
    return await realStat.apply(fs.promises, args)
  } finally {
    inFlight -= 1
  }
}

const { readStorageUsage } = await import(pathToFileURL(bundle).href)
const report = await readStorageUsage({
  userData: fixture.userData,
  sessionRoots: [fixture.sessions],
  logsDir: path.join(fixture.userData, 'logs')
})

const mismatches = []
for (const area of report.areas) {
  const want = fixture.expected[area.id]
  if (!want) {
    mismatches.push(`${area.id}: unexpected area`)
    continue
  }
  if (area.bytes !== want.bytes) mismatches.push(`${area.id}: ${area.bytes} bytes, wanted ${want.bytes}`)
  if (area.files !== want.files) mismatches.push(`${area.id}: ${area.files} files, wanted ${want.files}`)
}
if (report.areas.length !== Object.keys(fixture.expected).length) {
  mismatches.push(`${report.areas.length} areas, wanted ${Object.keys(fixture.expected).length}`)
}

rmSync(fixture.base, { recursive: true, force: true })

// A patch that missed the module's binding would report zero calls, which is
// not "parallel" — say so instead of passing on a broken instrument.
if (calls === 0) {
  console.error('storage-walk: the lstat counter saw no calls; the instrument is broken, not the walk')
  process.exit(1)
}

console.log(JSON.stringify({
  peakInFlight: peak,
  calls,
  files: report.areas.reduce((sum, area) => sum + area.files, 0),
  exact: mismatches.length === 0,
  mismatch: mismatches[0] ?? null
}))
