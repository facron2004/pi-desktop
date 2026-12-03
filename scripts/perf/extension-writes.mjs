/**
 * What the per-process extension files cost before Pi can start.
 *
 * Every conversation writes six extension files (plus the instructions file)
 * before Pi is spawned, and the spawn waits for them. The write is on the
 * critical path of the reader's first prompt, and on Windows a file creation
 * is not free: Defender looks at every one of them.
 *
 * This writes the app's real generated files, into a fresh folder each round,
 * and reports the median.
 *
 *   node scripts/perf/extension-writes.mjs
 */
import { createRequire } from 'node:module'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const esbuild = require('esbuild')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const out = mkdtempSync(path.join(tmpdir(), 'extension-writes-'))
const bundle = path.join(out, 'generators.mjs')

await esbuild.build({
  stdin: {
    contents: [
      "import { permissionExtension } from './src/main/pi/permissions'",
      "import { workspaceToolsExtension } from './src/main/pi/workspace-tools'",
      "import { taskModesExtension } from './src/main/pi/task-modes'",
      "import { subagentExtension } from './src/main/pi/subagent'",
      "import { swarmExtension } from './src/main/pi/swarm'",
      '',
      'const title = "pi-desktop-permissions-audit"',
      'export function sources(dir) {',
      '  return {',
      '    "permissions.mjs": permissionExtension(title, true, dir + "/task-modes.mjs", dir + "/swarm.mjs", dir + "/computer.mjs", dir + "/image.mjs"),',
      '    "subagent-permissions.mjs": permissionExtension(title, false),',
      '    "workspace-tools.mjs": workspaceToolsExtension(),',
      '    "task-modes.mjs": taskModesExtension(false, "default", "pi-desktop-task-modes"),',
      '    "subagent.mjs": subagentExtension({}, dir + "/subagent-permissions.mjs", title, false, { command: "pi", prefixArgs: [] }, [], dir + "/workspace-tools.mjs"),',
      '    "swarm.mjs": swarmExtension({ permissionExtensionPath: dir + "/subagent-permissions.mjs", permissionTitle: title, trustProject: false, fallbackInvocation: { command: "pi", prefixArgs: [] }, workspaceToolsExtensionPath: dir + "/workspace-tools.mjs" })',
      '  }',
      '}'
    ].join(String.fromCharCode(10)),
    resolveDir: root,
    sourcefile: 'extension-generators-entry.ts',
    loader: 'ts'
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: bundle,
  logLevel: 'warning',
  alias: { '@shared': path.join(root, 'src', 'shared') }
})

const { sources } = await import(pathToFileURL(bundle).href)

const now = () => Number(process.hrtime.bigint()) / 1e6

/** One round: a fresh folder, six files, the way a process start writes them. */
function writeRound() {
  const dir = mkdtempSync(path.join(out, 'round-'))
  try {
    const files = sources(dir)
    const started = now()
    mkdirSync(dir, { recursive: true })
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(path.join(dir, name), content, 'utf8')
    }
    const ms = now() - started
    const bytes = Object.values(files).reduce((sum, content) => sum + content.length, 0)
    return { ms, bytes }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const rounds = []
for (let index = 0; index < 7; index += 1) rounds.push(writeRound())
rounds.sort((left, right) => left.ms - right.ms)
const median = rounds[Math.floor(rounds.length / 2)]

console.log(JSON.stringify({
  files: 6,
  bytes: Math.round(median.bytes / 1024),
  runs: rounds.map((round) => Math.round(round.ms * 100) / 100),
  medianMs: Math.round(median.ms * 100) / 100
}, null, 2))
rmSync(out, { recursive: true, force: true })
