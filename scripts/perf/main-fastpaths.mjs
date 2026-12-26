/**
 * Main-process fast-path benchmark and regression gate.
 *
 * Covers the five main-process optimization sets implemented in this workspace:
 *   1. `workspace-files.ts`: `createDeniedExternalChecker` batch snapshot vs
 *      per-file `isDeniedExternalFile` over 2,400 workspace files.
 *   2. `memory/service.ts`: `MemoryService.generate` O(limit) early pruning on
 *      a large unlearned session library vs O(N) path canonicalization.
 *   3. `editor-launch.ts` & `native-icons.ts`: CWD-free PATH scan + stat-cached
 *      `editorLaunchSpec` and persisted disk-cached `nativeAppIcons` (zero
 *      `where.exe` spawns).
 *   4. `fonts.ts`: `querySystemFonts` persisted disk cache across restarts vs
 *      cold OS registry / fontconfig query.
 *   5. `sessions.ts`: stat-validated `getAggregatedUsage` cache, `listSessions`
 *      delta fast path, and `searchSessions` (>512 small-file text cache,
 *      validated candidate cache, and large `toolResult` prefix prefilter).
 *
 *   node scripts/perf/main-fastpaths.mjs
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const require = createRequire(import.meta.url)
const esbuild = require('esbuild')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const out = mkdtempSync(path.join(tmpdir(), 'pi-main-fastpaths-'))

const electronStubPlugin = {
  name: 'electron-stub',
  setup(build) {
    build.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'electron-stub' }))
    build.onLoad({ filter: /.*/, namespace: 'electron-stub' }, () => ({
      contents: `
        const path = require('node:path')
        const stubPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII='
        exports.app = {
          getAppPath() {
            return ${JSON.stringify(root)}
          },
          getPath(name) {
            return process.env.PI_DESKTOP_USER_DATA || path.join(require('node:os').tmpdir(), 'pi-stub-' + name)
          },
          async getFileIcon() {
            return { isEmpty: () => false, toDataURL: () => stubPng }
          }
        }
      `,
      loader: 'js'
    }))
  }
}

const entryFile = path.join(out, 'entry.ts')
writeFileSync(
  entryFile,
  [
    `export * as workspaceFilesMod from ${JSON.stringify(path.join(root, 'src', 'main', 'workspace-files.ts'))}`,
    `export * as memoryServiceMod from ${JSON.stringify(path.join(root, 'src', 'main', 'memory', 'service.ts'))}`,
    `export * as memoryStoreMod from ${JSON.stringify(path.join(root, 'src', 'main', 'memory', 'store.ts'))}`,
    `export * as editorLaunchMod from ${JSON.stringify(path.join(root, 'src', 'main', 'editor-launch.ts'))}`,
    `export * as nativeIconsMod from ${JSON.stringify(path.join(root, 'src', 'main', 'native-icons.ts'))}`,
    `export * as fontsMod from ${JSON.stringify(path.join(root, 'src', 'main', 'fonts.ts'))}`,
    `export * as sessionsMod from ${JSON.stringify(path.join(root, 'src', 'main', 'sessions.ts'))}`,
    `export * as sessionFileMod from ${JSON.stringify(path.join(root, 'src', 'main', 'pi', 'session-file.ts'))}`
  ].join('\n') + '\n',
  'utf8'
)
const bundleFile = path.join(out, 'main-fastpaths.cjs')
await esbuild.build({
  entryPoints: [entryFile],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  outfile: bundleFile,
  logLevel: 'warning',
  plugins: [electronStubPlugin],
  alias: { '@shared': path.join(root, 'src', 'shared') }
})

const time = async (task) => {
  const started = process.hrtime.bigint()
  const value = await task()
  return { ms: Number(process.hrtime.bigint() - started) / 1e6, value }
}

const round2 = (n) => Math.round(n * 100) / 100
const round1 = (n) => Math.round(n * 10) / 10

const {
  workspaceFilesMod,
  memoryServiceMod,
  memoryStoreMod,
  editorLaunchMod,
  nativeIconsMod,
  fontsMod,
  sessionsMod,
  sessionFileMod
} = require(bundleFile)

const results = {}

try {
  // 1. workspace-files: createDeniedExternalChecker vs per-file isDeniedExternalFile
  {
    const FILE_COUNT = 2_400
    const DIRS = 12
    const wsDir = path.join(out, 'ws-denied')
    const secretDir = path.join(out, 'user-data')
    mkdirSync(secretDir, { recursive: true })
    const secretFile = path.join(secretDir, 'im-channels.json')
    writeFileSync(secretFile, '{"token":"secret"}\n', 'utf8')
    const secretStats = statSync(secretFile, { bigint: true })
    const files = []
    for (let d = 0; d < DIRS; d += 1) {
      const sub = path.join(wsDir, `dir-${d}`)
      mkdirSync(sub, { recursive: true })
      for (let i = 0; i < FILE_COUNT / DIRS; i += 1) {
        const file = path.join(sub, `file-${i}.ts`)
        writeFileSync(file, `export const v = ${i}\n`, 'utf8')
        files.push({ file, stats: statSync(file, { bigint: true }) })
      }
    }

    const beforeConc8 = await time(async () => {
      let next = 0
      let denied = 0
      const worker = async () => {
        while (next < files.length) {
          const item = files[next++]
          if (await workspaceFilesMod.isDeniedExternalFile(item.file, item.stats, [secretFile])) denied += 1
        }
      }
      await Promise.all(Array.from({ length: 8 }, () => worker()))
      return denied
    })

    const afterSnapshot = await time(async () => {
      const checker = await workspaceFilesMod.createDeniedExternalChecker([secretFile])
      let denied = 0
      for (const item of files) {
        if (checker.isDenied(item.file, item.stats)) denied += 1
      }
      assert.equal(checker.isDenied(secretFile), true, 'snapshot checker must reject denied secret path')
      assert.equal(
        checker.isDenied(path.join(wsDir, 'alias.txt'), secretStats),
        true,
        'snapshot checker must reject denied secret by (dev, ino)'
      )
      return denied
    })

    assert.equal(beforeConc8.value, 0)
    assert.equal(afterSnapshot.value, 0)
    assert.ok(
      afterSnapshot.ms < beforeConc8.ms,
      `snapshot checker (${round2(afterSnapshot.ms)} ms) must beat per-file isDeniedExternalFile (${round2(beforeConc8.ms)} ms)`
    )
    results.deniedExternalChecker = {
      files: FILE_COUNT,
      beforeConc8Ms: round2(beforeConc8.ms),
      afterSnapshotMs: round2(afterSnapshot.ms),
      speedupX: round1(beforeConc8.ms / Math.max(0.01, afterSnapshot.ms))
    }
  }

  // 2. memory/service: MemoryService.generate O(limit) early pruning
  {
    const SESSION_COUNT = 600
    const memDir = path.join(out, 'memory-bench')
    const sessDir = path.join(memDir, 'sessions')
    mkdirSync(sessDir, { recursive: true })
    const metas = []
    for (let i = 0; i < SESSION_COUNT; i += 1) {
      const file = path.join(sessDir, `mem-${String(i).padStart(4, '0')}.jsonl`)
      writeFileSync(
        file,
        `${JSON.stringify({ type: 'session', version: 3, id: `m-${i}`, cwd: 'C:/mem-proj' })}\n`,
        'utf8'
      )
      metas.push({
        file,
        id: `m-${i}`,
        cwd: 'C:/mem-proj',
        preview: `prompt ${i}`,
        createdAt: 1_700_000_000_000 + i * 1000,
        updatedAt: 1_700_000_000_000 + i * 1000,
        messageCount: 6,
        model: 'test/model'
      })
    }
    const descending = [...metas].reverse()

    // Baseline cost of canonicalizing all N uncached paths (what unpruned generateInternal did)
    const baselineUnpruned = await time(async () => {
      let resolved = 0
      for (const m of descending) {
        if (sessionFileMod.canonicalSessionFile(m.file)) resolved += 1
      }
      return resolved
    })

    // Fresh uncached filenames for the real pruned MemoryService.generate run
    const sessDirPruned = path.join(memDir, 'sessions-pruned')
    mkdirSync(sessDirPruned, { recursive: true })
    const prunedMetas = []
    for (let i = 0; i < SESSION_COUNT; i += 1) {
      const file = path.join(sessDirPruned, `pruned-${String(i).padStart(4, '0')}.jsonl`)
      writeFileSync(
        file,
        `${JSON.stringify({ type: 'session', version: 3, id: `p-${i}`, cwd: 'C:/mem-proj' })}\n`,
        'utf8'
      )
      prunedMetas.push({
        file,
        id: `p-${i}`,
        cwd: 'C:/mem-proj',
        preview: `prompt ${i}`,
        createdAt: 1_700_000_000_000 + i * 1000,
        updatedAt: 1_700_000_000_000 + i * 1000,
        messageCount: 6,
        model: 'test/model'
      })
    }
    const prunedDescending = [...prunedMetas].reverse()
    const store = new memoryStoreMod.MemoryStore(path.join(memDir, 'store'))
    store.ensure()
    const picked = []
    const service = new memoryServiceMod.MemoryService(
      store,
      () => ({ memoriesEnabled: true }),
      {
        list: async () => prunedDescending,
        extract: async (_s, file) => {
          picked.push(file)
          return { added: 0, skipped: 'bench', marked: true }
        }
      }
    )
    const pathsBefore = sessionFileMod.getSessionPathCacheStats()
    const afterPruned = await time(() => service.generate({ limit: 4 }))
    const pathsAfter = sessionFileMod.getSessionPathCacheStats()
    service.dispose()

    const pathMisses = pathsAfter.misses - pathsBefore.misses
    assert.equal(picked.length, 4)
    assert.ok(pathMisses <= 8, `MemoryService.generate resolved ${pathMisses} paths for limit=4 on ${SESSION_COUNT} sessions`)
    results.memoryGeneratePruning = {
      sessions: SESSION_COUNT,
      limit: 4,
      baselineFullCanonicalizeMs: round2(baselineUnpruned.ms),
      afterPrunedMs: round2(afterPruned.ms),
      pathMisses,
      speedupX: round1(baselineUnpruned.ms / Math.max(0.01, afterPruned.ms))
    }
  }

  // 3. editor-launch & native-icons
  {
    const fakeEditorRoot = path.join(out, 'fake-vscode')
    const fakeBin = path.join(fakeEditorRoot, 'bin')
    const fakeCli = path.join(fakeEditorRoot, 'resources', 'app', 'out')
    mkdirSync(fakeBin, { recursive: true })
    mkdirSync(fakeCli, { recursive: true })
    writeFileSync(path.join(fakeEditorRoot, 'Code.exe'), 'MZ', 'utf8')
    writeFileSync(path.join(fakeCli, 'cli.js'), 'module.exports = {}\n', 'utf8')
    writeFileSync(path.join(fakeBin, 'code.cmd'), '@echo off\r\n"%~dp0..\\Code.exe" "%~dp0..\\resources\\app\\out\\cli.js" %*\r\n', 'utf8')

    let whereBaselineMs = null
    if (process.platform === 'win32') {
      const whereProbe = await time(async () => {
        await execFileAsync('where.exe', ['cmd'], { timeout: 5_000 })
      })
      whereBaselineMs = round2(whereProbe.ms)
    }

    const fakeEnv = { ...process.env, PATH: fakeBin, Path: fakeBin, PATHEXT: '.COM;.EXE;.BAT;.CMD' }
    editorLaunchMod.clearEditorLaunchCacheForTests()
    const coldEditor = await time(() =>
      editorLaunchMod.editorLaunchSpec('vscode', 'C:/project', { platform: 'win32', env: fakeEnv })
    )
    const warmEditor = await time(() =>
      editorLaunchMod.editorLaunchSpec('vscode', 'C:/project', { platform: 'win32', env: fakeEnv })
    )
    const editorStats = editorLaunchMod.getEditorLaunchStats()
    assert.ok(coldEditor.value && coldEditor.value.executable.endsWith('Code.exe'))
    assert.deepEqual(warmEditor.value, coldEditor.value)
    assert.equal(editorStats.pathScans, 1, 'cold scan ran once without where.exe')
    assert.equal(editorStats.cacheHits, 1, 'warm lookup hit stat-validated cache')

    const iconsCacheDir = path.join(out, 'icons-cache')
    const prevPath = process.env.PATH
    const prevPath2 = process.env.Path
    process.env.PATH = fakeBin
    process.env.Path = fakeBin
    try {
      nativeIconsMod.configureNativeIconsCache(iconsCacheDir)
      nativeIconsMod.resetNativeIconsCacheForTests()
      const iconsCold = await time(() => nativeIconsMod.nativeAppIcons())
      await nativeIconsMod.flushNativeIconsCacheForTests()
      nativeIconsMod.resetNativeIconsCacheForTests()
      const iconsBefore = nativeIconsMod.getNativeIconsStats()
      const iconsWarmRestart = await time(() => nativeIconsMod.nativeAppIcons())
      const iconsAfter = nativeIconsMod.getNativeIconsStats()
      assert.deepEqual(iconsWarmRestart.value, iconsCold.value)
      assert.equal(iconsAfter.pathScans - iconsBefore.pathScans, 0, 'warm restart scanned PATH 0 times')
      assert.equal(iconsAfter.iconLoads - iconsBefore.iconLoads, 0, 'warm restart extracted 0 icons')
      assert.ok(iconsAfter.diskHits - iconsBefore.diskHits >= 1, 'warm restart served from persisted disk cache')

      results.editorAndIcons = {
        windowsWhereBaselineMs: whereBaselineMs,
        editorColdPathScanMs: round2(coldEditor.ms),
        editorWarmCachedMs: round2(warmEditor.ms),
        editorWarmVsWhereSpeedupX: whereBaselineMs ? round1(whereBaselineMs / Math.max(0.01, warmEditor.ms)) : null,
        iconsColdMs: round2(iconsCold.ms),
        iconsWarmRestartMs: round2(iconsWarmRestart.ms),
        iconsWarmPathScans: iconsAfter.pathScans - iconsBefore.pathScans,
        iconsWarmLoads: iconsAfter.iconLoads - iconsBefore.iconLoads
      }
    } finally {
      if (prevPath === undefined) delete process.env.PATH
      else process.env.PATH = prevPath
      if (prevPath2 === undefined) delete process.env.Path
      else process.env.Path = prevPath2
      nativeIconsMod.configureNativeIconsCache(null)
    }
  }

  // 4. fonts: querySystemFonts persisted disk cache across restarts
  {
    const fontsCacheDir = path.join(out, 'fonts-cache')
    fontsMod.configureSystemFontsCache(fontsCacheDir)
    fontsMod.resetSystemFontsCacheForTests()
    const coldFonts = await time(() => fontsMod.querySystemFonts())
    await fontsMod.flushSystemFontsCacheForTests()
    fontsMod.resetSystemFontsCacheForTests()
    const beforeWarm = fontsMod.getSystemFontsStats()
    const warmRestartFonts = await time(() => fontsMod.querySystemFonts())
    const afterWarm = fontsMod.getSystemFontsStats()
    fontsMod.configureSystemFontsCache(null)

    assert.deepEqual(warmRestartFonts.value, coldFonts.value)
    assert.equal(afterWarm.osScans - beforeWarm.osScans, 0, 'warm restart ran 0 OS font queries')
    assert.equal(afterWarm.diskHits - beforeWarm.diskHits, 1, 'warm restart hit persisted font disk cache')
    results.systemFonts = {
      families: coldFonts.value.length,
      coldOsQueryMs: round2(coldFonts.ms),
      warmDiskRestartMs: round2(warmRestartFonts.ms),
      speedupX: round1(coldFonts.ms / Math.max(0.01, warmRestartFonts.ms))
    }
  }

  // 5. sessions: getAggregatedUsage cache, listSessions delta fast path, searchSessions >512 + toolResult prefilter
  {
    const COUNT = 1_000
    const FOLDERS = 8
    const sessionsRoot = path.join(out, 'sessions-bench')
    mkdirSync(sessionsRoot, { recursive: true })
    const settledAt = new Date(Date.now() - 2 * 60 * 60_000)
    const folderPaths = []
    let activeFile = ''
    for (let f = 0; f < FOLDERS; f += 1) {
      const folder = path.join(sessionsRoot, `--proj-${f}--`)
      mkdirSync(folder, { recursive: true })
      folderPaths.push(folder)
      for (let i = 0; i < COUNT / FOLDERS; i += 1) {
        const id = `${f}-${i}`
        const file = path.join(folder, `s-${id}.jsonl`)
        const records = [
          JSON.stringify({
            type: 'session',
            version: 3,
            id: `sess-${id}`,
            cwd: `C:/proj${f}`,
            timestamp: settledAt.toISOString()
          }),
          JSON.stringify({
            type: 'message',
            id: `u-${id}`,
            parentId: null,
            timestamp: settledAt.toISOString(),
            message: { role: 'user', content: `Prompt for conversation ${id} discussing caching.` }
          }),
          JSON.stringify({
            type: 'message',
            id: `a-${id}`,
            parentId: `u-${id}`,
            timestamp: settledAt.toISOString(),
            message: {
              role: 'assistant',
              model: 'bench/model',
              content: `Response for ${id}: cache validated cleanly.`,
              usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150 }
            }
          })
        ]
        // Include a large toolResult containing `"user"`/`"assistant"` in 2 files to benchmark prefiltering.
        if (f === 0 && i < 2) {
          records.push(
            JSON.stringify({
              type: 'message',
              id: `t-${id}`,
              parentId: `a-${id}`,
              timestamp: settledAt.toISOString(),
              message: {
                role: 'toolResult',
                content: '{"role":"user","role":"assistant","blob":"tool-payload"} '.repeat(12_000)
              }
            })
          )
        }
        writeFileSync(file, `${records.join('\n')}\n`, 'utf8')
        utimesSync(file, settledAt, settledAt)
        if (f === 0 && i === 2) activeFile = file
      }
      utimesSync(folder, settledAt, settledAt)
    }
    utimesSync(sessionsRoot, settledAt, settledAt)

    const prevRoot = process.env.PI_CODING_AGENT_SESSION_DIR
    process.env.PI_CODING_AGENT_SESSION_DIR = sessionsRoot
    try {
      sessionsMod.clearSessionCache()
      const usageCold = await time(() => sessionsMod.getAggregatedUsage(sessionsRoot))
      const usageStatsBefore = sessionsMod.getAggregatedUsageCacheStats()
      const opensBefore = sessionsMod.getSessionVerificationStats().fileOpens
      const usageWarmCached = await time(() => sessionsMod.getAggregatedUsage(sessionsRoot))
      const usageStatsAfter = sessionsMod.getAggregatedUsageCacheStats()
      const opensAfter = sessionsMod.getSessionVerificationStats().fileOpens
      assert.equal(usageWarmCached.value.allTime.tokens.totalTokens, usageCold.value.allTime.tokens.totalTokens)
      assert.equal(usageStatsAfter.hits - usageStatsBefore.hits, 1, 'warm getAggregatedUsage hit aggregate cache')
      assert.equal(opensAfter - opensBefore, 0, 'warm getAggregatedUsage opened 0 files')

      // listSessions full warm walk vs stat-validated per-turn delta fast path
      await sessionsMod.listSessions(undefined, sessionsRoot)
      const listWarmWalk = await time(() => sessionsMod.listSessions(undefined, sessionsRoot))
      appendFileSync(
        activeFile,
        `${JSON.stringify({
          type: 'message',
          id: 'turn-delta-1',
          parentId: 'a-0-2',
          timestamp: Date.now(),
          message: { role: 'user', content: 'delta follow-up' }
        })}\n`,
        'utf8'
      )
      const listBefore = sessionsMod.getSessionListStats()
      const listDeltaFast = await time(() =>
        sessionsMod.listSessions(undefined, sessionsRoot, { changed: [activeFile], delta: true })
      )
      const listAfter = sessionsMod.getSessionListStats()
      assert.equal(listAfter.dirFastHits - listBefore.dirFastHits, 1, 'delta refresh took directory-stat fast path')
      assert.equal(listAfter.metaChecks - listBefore.metaChecks, 1)
      assert.equal(listDeltaFast.value.total, COUNT)
      assert.equal(listDeltaFast.value.changed.length, 1)

      // searchSessions: >512 small files stay in searchTextCache + validated candidate cache
      const searchMiss1 = await time(() =>
        sessionsMod.searchSessions('zzz-no-match-one', 20, { sessionRoots: [sessionsRoot] })
      )
      const textStatsAfter1 = sessionsMod.getSessionSearchTextCacheStats()
      const candBefore2 = sessionsMod.getSearchCandidatesCacheStats()
      const searchMiss2 = await time(() =>
        sessionsMod.searchSessions('yyy-no-match-two', 20, { sessionRoots: [sessionsRoot] })
      )
      const textStatsAfter2 = sessionsMod.getSessionSearchTextCacheStats()
      const candAfter2 = sessionsMod.getSearchCandidatesCacheStats()
      assert.ok(textStatsAfter1.entries >= COUNT, `expected >= ${COUNT} cached search texts, got ${textStatsAfter1.entries}`)
      assert.equal(textStatsAfter2.reads - textStatsAfter1.reads, 0, '2nd miss across 1,000 files read 0 files from disk')
      assert.equal(candAfter2.hits - candBefore2.hits, 1, '2nd search reused validated candidate cache')

      results.sessions = {
        conversations: COUNT,
        usageColdMs: round2(usageCold.ms),
        usageWarmCachedMs: round2(usageWarmCached.ms),
        usageSpeedupX: round1(usageCold.ms / Math.max(0.01, usageWarmCached.ms)),
        listWarmWalkMs: round2(listWarmWalk.ms),
        listDeltaFastMs: round2(listDeltaFast.ms),
        listDeltaSpeedupX: round1(listWarmWalk.ms / Math.max(0.01, listDeltaFast.ms)),
        searchMiss1Ms: round2(searchMiss1.ms),
        searchMiss2Ms: round2(searchMiss2.ms),
        searchCachedEntries: textStatsAfter1.entries,
        searchSpeedupX: round1(searchMiss1.ms / Math.max(0.01, searchMiss2.ms))
      }
    } finally {
      sessionsMod.clearSessionCache()
      if (prevRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
      else process.env.PI_CODING_AGENT_SESSION_DIR = prevRoot
    }
  }

  console.log(JSON.stringify(results, null, 2))
  console.log('[main-fastpaths] PASS all 5 main-process fast-path gates verified')
} finally {
  rmSync(out, { recursive: true, force: true })
}
