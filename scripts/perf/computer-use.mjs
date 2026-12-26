/**
 * The Computer Use tool's per-call cost.
 *
 * The old tool spawned a PowerShell process and compiled its C# interop class
 * for every action: 1.2-1.6 seconds per call on the machine this was measured
 * on. One warm helper answers the same request in about a millisecond.
 *
 * The benchmark runs the same window-list action with the same helper code
 * in a fresh process and then through the normal tool on a warm process.
 * It times screenshots separately.
 *
 *   node scripts/perf/computer-use.mjs
 */
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

if (process.platform !== 'win32') {
  console.log(JSON.stringify({ skipped: true, reason: 'Computer Use is Windows only' }, null, 2))
  process.exit(0)
}

const require = createRequire(import.meta.url)
const esbuild = require('esbuild')
const nodeChildProcess = require('node:child_process')
const realSpawn = nodeChildProcess.spawn
let spawns = 0
const children = []
nodeChildProcess.spawn = (command, args, options) => {
  if (/powershell|win-desktop/i.test(command)) spawns += 1
  const child = realSpawn(command, args, options)
  children.push(child)
  return child
}
syncBuiltinESMExports()

const dir = mkdtempSync(path.join(root, '.tmp-computer-use-perf-'))
const bundle = path.join(dir, 'generators.mjs')

const median = (values) => {
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}
const rounded = (ms) => Math.round(ms * 100) / 100

/** The old shape: a fresh PowerShell, one request, the process exits. */
function oneShot(scriptFile) {
  return new Promise((resolve, reject) => {
    const started = performance.now()
    const child = realSpawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', scriptFile],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
    )
    let out = ''
    let err = ''
    const timer = setTimeout(() => {
      try { child.kill() } catch {}
      reject(new Error('a one-shot helper did not answer in 60 s'))
    }, 60000)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { out += chunk })
    child.stderr.on('data', (chunk) => { err = (err + chunk).slice(-8000) })
    const onError = (error) => { clearTimeout(timer); reject(error) }
    child.on('error', onError)
    child.stdin.on('error', onError)
    child.on('close', () => {
      clearTimeout(timer)
      const line = out
        .split(/\r?\n/)
        .map((item) => item.trim())
        .filter((item) => item.startsWith('{'))
        .pop()
      try {
        const message = JSON.parse(line)
        if (!message || message.ok !== true || message.id !== 1 || !Array.isArray(message.windows)) {
          throw new Error((message && message.error) || err.trim() || 'no result')
        }
        resolve(performance.now() - started)
      } catch (error) {
        reject(new Error(err.trim() || String(error)))
      }
    })
    try {
      child.stdin.write(`${JSON.stringify({ id: 1, action: 'list_windows' })}\n`)
      child.stdin.end()
    } catch (error) {
      clearTimeout(timer)
      reject(error)
    }
  })
}

try {
  await esbuild.build({
    stdin: {
      contents:
        "import { computerUseExtension, computerUseHelperScript, precompileComputerUseHelper } from './src/main/pi/computer-use'\n" +
        'export { computerUseExtension, computerUseHelperScript, precompileComputerUseHelper }',
      resolveDir: root,
      sourcefile: 'computer-use-entry.ts',
      loader: 'ts'
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile: bundle,
    logLevel: 'warning',
    alias: { '@shared': path.join(root, 'src', 'shared') }
  })
  const { computerUseExtension, computerUseHelperScript, precompileComputerUseHelper } = await import(pathToFileURL(bundle).href)

  // The old shape, three calls, the same script the warm helper runs.
  const oneShotScript = path.join(dir, 'one-shot.ps1')
  writeFileSync(oneShotScript, computerUseHelperScript(), 'utf8')
  const oneShotRuns = []
  for (let index = 0; index < 3; index += 1) oneShotRuns.push(await oneShot(oneShotScript))
  const freshMedian = median(oneShotRuns)

  // Warm the cached standalone helper binary inside this isolated scratch dir
  // so steady-state cold startup measures the cached exe path.
  const cacheDir = path.join(dir, 'cache')
  process.env.PI_DESKTOP_COMPUTER_CACHE_DIR = cacheDir
  await precompileComputerUseHelper(cacheDir)

  const extensionFile = path.join(dir, 'computer.mjs')
  writeFileSync(extensionFile, computerUseExtension(), 'utf8')
  const module = await import(pathToFileURL(extensionFile).href)
  let tool
  module.default({
    registerTool: (definition) => { tool = definition },
    on: () => () => {},
    getActiveTools: () => []
  })

  const time = async (params) => {
    const started = performance.now()
    const result = await tool.execute('perf', params)
    return { ms: performance.now() - started, result }
  }

  // One persistent helper from here on; every call below must reuse it.
  const spawnsBefore = spawns
  const cold = await time({ action: 'list_windows' })
  if (cold.result.isError) throw new Error(cold.result.content[0]?.text ?? 'the first call failed')

  const lists = []
  for (let index = 0; index < 30; index += 1) {
    const call = await time({ action: 'list_windows' })
    if (call.result.isError) throw new Error(call.result.content[0]?.text ?? 'a warm call failed')
    lists.push(call.ms)
  }

  const shots = []
  let screenshotText = ''
  for (let index = 0; index < 5; index += 1) {
    const shot = await time({ action: 'screenshot' })
    if (shot.result.isError) {
      screenshotText = shot.result.content[0]?.text ?? ''
      if (shots.length > 0 || !/Could not capture the screen|handle is invalid/i.test(screenshotText)) {
        throw new Error(screenshotText || 'the screenshot failed')
      }
      break
    }
    shots.push({ ms: shot.ms, result: shot.result })
  }
  const helperSpawns = spawns - spawnsBefore
  const unavailable = shots.length === 0
  const lastShot = shots[shots.length - 1]
  const warmMedian = median(lists)

  console.log(JSON.stringify({
    fresh: {
      medianMs: rounded(freshMedian),
      minMs: rounded(Math.min(...oneShotRuns)),
      calls: oneShotRuns.length
    },
    warm: {
      listWindowsMedianMs: rounded(warmMedian),
      listWindowsMinMs: rounded(Math.min(...lists)),
      listWindowsMaxMs: rounded(Math.max(...lists)),
      listWindowsCalls: lists.length
    },
    windowListRatio: Math.round((freshMedian / warmMedian) * 10) / 10,
    coldMs: rounded(cold.ms),
    spawns: helperSpawns,
    actions: 1 + lists.length + shots.length,
    screenshots: unavailable
      ? { available: false, reason: screenshotText.replace(/\s+/g, ' ').slice(0, 160) }
      : {
          available: true,
          medianMs: rounded(median(shots.map((shot) => shot.ms))),
          minMs: rounded(Math.min(...shots.map((shot) => shot.ms))),
          mimeType: lastShot.result.content[1]?.mimeType,
          width: lastShot.result.details?.width,
          height: lastShot.result.details?.height,
          chars: lastShot.result.details?.image?.data?.length ?? 0
        }
  }, null, 2))
} finally {
  const exits = children.map((child) =>
    child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve()
      : new Promise((resolve) => {
          child.once('close', () => resolve())
          try { child.kill() } catch { resolve() }
        })
  )
  await Promise.race([Promise.all(exits), new Promise((resolve) => setTimeout(resolve, 2500))])
  rmSync(dir, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
}
