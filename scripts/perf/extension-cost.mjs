/**
 * Time Pi's first get_state with no extensions, tiny files, and the
 * desktop loadout with bundled or runtime-imported TypeBox constructors.
 *
 *   node scripts/perf/extension-cost.mjs
 */
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { StringDecoder } from 'node:string_decoder'
import { buildToolTypes } from '../build-tool-types.mts'

const require = createRequire(import.meta.url)
const esbuild = require('esbuild')
const electron = require('electron')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const cli = path.join(
  root,
  'node_modules',
  '@earendil-works',
  'pi-coding-agent',
  'dist',
  'bundle',
  'cli.js'
)

const work = mkdtempSync(path.join(tmpdir(), 'ext-cost-'))
const agentDir = path.join(work, 'agent')
const cwd = path.join(work, 'cwd')
const extDir = path.join(work, 'ext')
mkdirSync(agentDir, { recursive: true })
mkdirSync(cwd, { recursive: true })
mkdirSync(extDir, { recursive: true })

/* --------------------------------------------------- the app's real extensions */

const bundle = path.join(work, 'extensions.mjs')
const toolTypes = buildToolTypes(root)
await esbuild.build({
  define: { __PI_TOOL_TYPES__: JSON.stringify(toolTypes) },
  stdin: {
    contents: `
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { hooksExtension } from './src/main/pi/hooks'
import { browserUseExtension } from './src/main/pi/browser-use'
import { permissionExtension } from './src/main/pi/permissions'
import { workspaceToolsExtension } from './src/main/pi/workspace-tools'
import { taskModesExtension } from './src/main/pi/task-modes'
import { subagentExtension } from './src/main/pi/subagent'
import { swarmExtension } from './src/main/pi/swarm'
import { computerUseExtension } from './src/main/pi/computer-use'
import { imageToolExtension } from './src/main/pi/image-tool'
import { contextBreakdownExtension } from './src/main/pi/context-breakdown'
import { generationTimingExtension } from './src/main/pi/generation-timing'
import { providerControlsExtension } from './src/main/pi/provider-controls'

const dir = process.argv[2]
const title = 'pi-desktop-permissions-audit'
const files = {
  'permissions.mjs': permissionExtension(title, true, path.join(dir, 'task-modes.mjs'), path.join(dir, 'swarm.mjs'), path.join(dir, 'computer.mjs'), path.join(dir, 'image.mjs')),
  'subagent-permissions.mjs': permissionExtension(title, false),
  'workspace-tools.mjs': workspaceToolsExtension(),
  'task-modes.mjs': taskModesExtension(false, 'default', 'pi-desktop-task-modes'),
  'subagent.mjs': subagentExtension({}, path.join(dir, 'subagent-permissions.mjs'), title, false, { command: 'pi', prefixArgs: [] }, [], path.join(dir, 'workspace-tools.mjs')),
  'swarm.mjs': swarmExtension({ permissionExtensionPath: path.join(dir, 'subagent-permissions.mjs'), permissionTitle: title, trustProject: false, fallbackInvocation: { command: 'pi', prefixArgs: [] }, workspaceToolsExtensionPath: path.join(dir, 'workspace-tools.mjs') }),
  'providers.mjs': providerControlsExtension(),
  'hooks.mjs': hooksExtension(),
  'browser.mjs': browserUseExtension(),
  'computer.mjs': computerUseExtension(),
  'image.mjs': imageToolExtension(),
  'context-breakdown.mjs': contextBreakdownExtension(),
  'generation-timing.mjs': generationTimingExtension()
}
for (const [name, source] of Object.entries(files)) {
  writeFileSync(path.join(dir, name), source, 'utf8')
  const baseline = source.replace(__PI_TOOL_TYPES__, () => "import { Type } from 'typebox';")
  writeFileSync(path.join(dir, 'baseline-' + name), baseline, 'utf8')
}
process.stdout.write(JSON.stringify(Object.fromEntries(Object.entries(files).map(([name, source]) => [name, source.length]))))
`,
    resolveDir: root,
    sourcefile: 'extension-audit-entry.ts',
    loader: 'ts'
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: bundle,
  logLevel: 'warning',
  alias: { '@shared': path.join(root, 'src', 'shared') }
})

const sizes = JSON.parse(execFileSync(process.execPath, [bundle, extDir], { encoding: 'utf8' }))
const perProcess = ['permissions.mjs', 'subagent-permissions.mjs', 'workspace-tools.mjs', 'task-modes.mjs', 'subagent.mjs', 'swarm.mjs']
const staticFiles = ['hooks.mjs', 'browser.mjs', 'providers.mjs', 'computer.mjs', 'image.mjs', 'context-breakdown.mjs', 'generation-timing.mjs']
const extensionPaths = (names) => names.map((name) => path.join(extDir, name))

/* ------------------------------------------------------------------- the run */

/** Start Pi and time how long it takes to answer the first state read. */
function bootMs(extensions) {
  return new Promise((resolve, reject) => {
    const args = [cli, '--mode', 'rpc']
    for (const file of extensions) args.push('--extension', file)
    // Use the same Node runtime as the desktop. Bare module imports can
    // take very different paths under a separately installed Node.
    const child = spawn(electron, args, {
      cwd,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        PI_CODING_AGENT_DIR: agentDir,
        PI_CODING_AGENT_SESSION_DIR: path.join(agentDir, 'sessions')
      }
    })
    const decoder = new StringDecoder('utf8')
    let buffer = ''
    const started = Date.now()
    let elapsed
    child.once('close', (code) => {
      clearTimeout(timer)
      if (elapsed === undefined) reject(new Error(`Pi exited before get_state (${code})`))
      else resolve(elapsed)
    })
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error('Pi did not answer its state read in time'))
    }, 120_000)
    child.stdout.on('data', (chunk) => {
      buffer += decoder.write(chunk)
      let index = buffer.indexOf('\n')
      while (index !== -1) {
        const line = buffer.slice(0, index).replace(/\r$/, '')
        buffer = buffer.slice(index + 1)
        if (line.includes('"id":"boot-probe"')) {
          clearTimeout(timer)
          elapsed = Date.now() - started
          child.kill()
          return
        }
        index = buffer.indexOf('\n')
      }
    })
    child.stderr.on('data', () => {})
    child.on('error', reject)
    // The request goes out as soon as stdin is up: Pi answers it once it is
    // loaded, which is exactly the moment the app waits for.
    child.stdin.write(JSON.stringify({ type: 'get_state', id: 'boot-probe' }) + '\n')
  })
}

const median = (values) => [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)]

/**
 * Twelve trivial extensions.
 *
 * This separates the two costs: if a tiny file costs the same as a real one,
 * the price is per file (Pi's loader), and folding the app's eleven into one
 * would pay it once. If the tiny ones are nearly free, the price is the
 * bytes, and folding them saves nothing.
 */
const tinySource = `export default function (pi) {
  pi.registerCommand('audit-tiny', { description: 'audit', handler: async () => {} })
}
`
for (let index = 0; index < 12; index += 1) {
  writeFileSync(path.join(extDir, `tiny-${index}.mjs`), tinySource, 'utf8')
}
const tinyFiles = Array.from({ length: 12 }, (_, index) => `tiny-${index}.mjs`)

/**
 * The set the main conversation's process actually loads.
 *
 * The app writes thirteen files, but two of them — the subagent's own
 * permissions and the workspace tools — are only handed to the *child*
 * process the subagent spawns. The conversation's own Pi loads eleven.
 */
const mainProcessFiles = [
  'permissions.mjs',
  'task-modes.mjs',
  'subagent.mjs',
  'swarm.mjs',
  'providers.mjs',
  'hooks.mjs',
  'browser.mjs',
  'computer.mjs',
  'image.mjs',
  'context-breakdown.mjs',
  'generation-timing.mjs'
]

const cases = [
  { name: 'none', files: [] },
  { name: 'twelve-tiny', files: tinyFiles },
  { name: 'main-process', files: mainProcessFiles },
  { name: 'runtime-import', files: mainProcessFiles.map((name) => 'baseline-' + name) },
  { name: 'all-thirteen', files: [...perProcess, ...staticFiles] }
]

const readings = []
for (let round = 0; round < 4; round += 1) {
  // The order alternates: a machine that gets busier during a round would
  // otherwise make the later cases look worse than the earlier ones, and the
  // difference between two cases would be the machine rather than the
  // extensions.
  const order = round % 2 === 0 ? cases : [...cases].reverse()
  for (const entry of order) {
    const ms = await bootMs(extensionPaths(entry.files))
    const found = readings.find((reading) => reading.name === entry.name)
    if (found) found.runs.push(ms)
    else readings.push({ name: entry.name, files: entry.files.length, runs: [ms] })
  }
}

const byName = new Map(readings.map((reading) => [reading.name, reading]))
const bare = byName.get('none')
const app = byName.get('main-process')
const tiny = byName.get('twelve-tiny')

/**
 * The ratios are taken *per round*, not between the medians.
 *
 * A machine that is busy for one minute and idle for the next moves the
 * medians apart: the bare start-up measured while the disk was busy can be
 * slower than the eleven-extension one measured while it was quiet, and the
 * difference between them says more about the machine than about the
 * extensions. Pairing the two readings of the same round cancels that.
 */
const ratios = []
const perFile = []
if (bare && app) {
  for (let index = 0; index < Math.min(bare.runs.length, app.runs.length); index += 1) {
    ratios.push(app.runs[index] / bare.runs[index])
  }
}
if (bare && tiny) {
  for (let index = 0; index < Math.min(bare.runs.length, tiny.runs.length); index += 1) {
    perFile.push((tiny.runs[index] - bare.runs[index]) / 12)
  }
}

console.log(JSON.stringify({
  extensionBytes: sizes,
  readings: readings.map((reading) => ({
    name: reading.name,
    files: reading.files,
    runs: reading.runs,
    medianMs: median(reading.runs)
  })),
  // The app's share of Pi's start-up, as a ratio: a ratio survives a machine
  // that is three times slower than this one, which an absolute budget does
  // not.
  appShareRatio: ratios.length ? Math.round(median(ratios) * 100) / 100 : undefined,
  perFileOverheadMs: perFile.length ? Math.round(median(perFile)) : undefined
}, null, 2))
rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
