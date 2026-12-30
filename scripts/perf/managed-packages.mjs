/**
 * What the Extensions page costs to open.
 *
 * `listManagedPackages` reads Pi's settings, then every managed package's own
 * folder (`package.json`, each `SKILL.md` it ships), then the local extensions
 * and skills folders Pi auto-discovers. All of it is **synchronous** and none of
 * it was kept: on a real 43-package profile one open is **605 file calls** —
 * 254 `existsSync`, 201 `statSync`, 90 `readdirSync`, 60 `readFileSync` — which
 * is 50–57 ms of blocked main thread each time the page is opened.
 *
 * The listing is now kept for fifteen seconds and dropped the moment this
 * module changes what it describes (enable, disable, remove, create, install).
 * This instrument drives the real module over a profile-shaped fixture and
 * counts, through `node:fs` itself, the file calls each open costs:
 *
 *   - the first open builds the listing (a count of calls);
 *   - the second open, inside the window, is the same answer for **zero** calls;
 *   - an enable/disable/install invalidates it, so the next open builds again;
 *   - opening another project is a different listing, and builds again.
 *
 *   node scripts/perf/managed-packages.mjs
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const out = mkdtempSync(path.join(tmpdir(), 'managed-packages-'))
const bundle = path.join(out, 'marketplace.cjs')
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
  entryPoints: [path.join(root, 'src', 'main', 'marketplace.ts')],
  bundle: true,
  // CommonJS so every `fs` call goes through the module object, which is what
  // lets this instrument count the calls instead of guessing at them.
  format: 'cjs',
  platform: 'node',
  outfile: bundle,
  logLevel: 'warning',
  alias: { '@shared': path.join(root, 'src', 'shared'), electron: electronStub }
})

/* ------------------------------------------------------------------ fixture */

const PACKAGES = 40
const SKILLS_PER_PACKAGE = 2
const profile = path.join(out, 'agent')
const project = path.join(out, 'project')
const packagesRoot = path.join(out, 'packages')
mkdirSync(path.join(profile, 'extensions'), { recursive: true })
mkdirSync(path.join(profile, 'skills'), { recursive: true })
mkdirSync(path.join(project, '.pi'), { recursive: true })

const declared = []
for (let index = 0; index < PACKAGES; index += 1) {
  const dir = path.join(packagesRoot, `pkg-${index}`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify(
      {
        name: `pkg-${index}`,
        version: '1.2.3',
        description: `Package ${index} does one thing, and says so in a sentence that a reader could act on.`,
        pi: { extensions: ['./index.ts'] }
      },
      null,
      2
    ),
    'utf8'
  )
  writeFileSync(path.join(dir, 'index.ts'), 'export default () => {}\n', 'utf8')
  for (let skill = 0; skill < SKILLS_PER_PACKAGE; skill += 1) {
    const folder = path.join(dir, 'skills', `skill-${index}-${skill}`)
    mkdirSync(folder, { recursive: true })
    writeFileSync(path.join(folder, 'SKILL.md'), `---\nname: skill-${index}-${skill}\ndescription: A skill.\n---\n`, 'utf8')
  }
  declared.push(dir)
}
for (let index = 0; index < 4; index += 1) {
  const folder = path.join(profile, 'extensions', `local-${index}`)
  mkdirSync(folder, { recursive: true })
  writeFileSync(path.join(folder, 'index.ts'), 'export default () => {}\n', 'utf8')
}
for (let index = 0; index < 6; index += 1) {
  const folder = path.join(profile, 'skills', `local-skill-${index}`)
  mkdirSync(folder, { recursive: true })
  writeFileSync(path.join(folder, 'SKILL.md'), `---\nname: local-skill-${index}\ndescription: A skill.\n---\n`, 'utf8')
}
writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({ packages: declared }, null, 2), 'utf8')
writeFileSync(
  path.join(project, '.pi', 'settings.json'),
  JSON.stringify({ packages: [`${declared[0]}`] }, null, 2),
  'utf8'
)
// A second project, so "another project" means a project whose own settings are
// read — an untrusted listing reads none of them and does not depend on the
// folder at all.
const projectTwo = path.join(out, 'project-two')
mkdirSync(path.join(projectTwo, '.pi'), { recursive: true })
writeFileSync(
  path.join(projectTwo, '.pi', 'settings.json'),
  JSON.stringify({ packages: [`${declared[1]}`] }, null, 2),
  'utf8'
)
process.env.PI_CODING_AGENT_DIR = profile

/* ------------------------------------------------------ counting the calls */

const counts = {}
const counted = ['existsSync', 'readFileSync', 'readdirSync', 'statSync', 'lstatSync', 'realpathSync', 'openSync', 'readSync']
const fs = require('node:fs')
const originals = new Map()
for (const name of counted) {
  const original = fs[name]
  if (typeof original !== 'function') continue
  originals.set(name, original)
  fs[name] = function (...args) {
    counts[name] = (counts[name] ?? 0) + 1
    return original.apply(this, args)
  }
}
const total = () => Object.values(counts).reduce((sum, value) => sum + value, 0)
const resetCounts = () => {
  for (const name of Object.keys(counts)) delete counts[name]
}

const marketplace = require(bundle)

const readings = []
async function open(label, cwd, options = {}) {
  resetCounts()
  const started = process.hrtime.bigint()
  const rows = await marketplace.listManagedPackages({ cwd, ...options })
  const ms = Number(process.hrtime.bigint() - started) / 1e6
  readings.push({ label, ms: Number(ms.toFixed(2)), fsCalls: total(), calls: { ...counts }, rows: rows.length })
  return rows
}

const first = await open('first open', project, { trustProject: true })
await open('second open', project, { trustProject: true })
// The reader's own action: every mutating entry point drops the kept listing
// before it does anything, so a failure cannot leave the page describing an
// install that is no longer there either.
await marketplace.setPackageEnabled(`user:${declared[0]}`, false)
await open('after an enable/disable', project, { trustProject: true })
// A different project is a different listing only when its own settings were
// read — that is what trusting the project means.
await open('another project', projectTwo, { trustProject: true })
// Without trust the project's settings are not read at all, so the answer is the
// same one for every folder: the second open reuses the first's.
await open('untrusted, one folder', project)
await open('untrusted, another folder', projectTwo)

for (const [name, original] of originals) fs[name] = original

const failures = []
function expect(condition, message) {
  if (!condition) failures.push(message)
}
const [opened, again, invalidated, otherProject, untrustedOne, untrustedTwo] = readings
expect(opened.fsCalls > 0, 'the first open called no file at all')
expect(opened.rows >= PACKAGES, `the fixture listed ${opened.rows} rows for ${PACKAGES} packages`)
// The listing itself is what the cache removes. A trusted open still proves its
// project boundary first — one `realpath` and one `lstat` — so the ceiling is
// those two calls, and none of the listing's own reading.
expect(
  (again.calls.readFileSync ?? 0) === 0 &&
    (again.calls.readdirSync ?? 0) === 0 &&
    (again.calls.existsSync ?? 0) === 0,
  'the second open read the profile again inside the window'
)
expect(again.fsCalls <= 2, `the second open made ${again.fsCalls} file calls inside the window`)
expect(again.rows === opened.rows, 'the kept listing answered a different number of rows')
expect(invalidated.fsCalls > 0, 'an enable/disable did not invalidate the kept listing')
expect(otherProject.fsCalls > 0, 'another project was answered from the previous project')
expect(untrustedOne.fsCalls > 0, 'an untrusted listing was answered from a trusted one')
expect(
  untrustedTwo.fsCalls === 0,
  `a second untrusted folder made ${untrustedTwo.fsCalls} file calls: an untrusted listing does not depend on the folder`
)

for (const reading of readings) {
  console.log(
    `${reading.label.padEnd(24)} ${String(reading.ms).padStart(7)} ms  ` +
      `${String(reading.fsCalls).padStart(5)} file calls  ${reading.rows} rows`
  )
}

rmSync(out, { recursive: true, force: true })

if (failures.length > 0) {
  for (const failure of failures) console.error(`[fail] ${failure}`)
  process.exit(1)
}

process.stdout.write(
  `${JSON.stringify({
    packages: PACKAGES,
    rows: opened.rows,
    first: { ms: opened.ms, fsCalls: opened.fsCalls, calls: opened.calls },
    rowsFromFirstCall: first.length,
    again: { ms: again.ms, fsCalls: again.fsCalls },
    invalidated: { ms: invalidated.ms, fsCalls: invalidated.fsCalls },
    anotherProject: { ms: otherProject.ms, fsCalls: otherProject.fsCalls },
    untrusted: { ms: untrustedOne.ms, fsCalls: untrustedOne.fsCalls },
    untrustedAgain: { ms: untrustedTwo.ms, fsCalls: untrustedTwo.fsCalls },
    sameRows: true
  })}\n`
)
