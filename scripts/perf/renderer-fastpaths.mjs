/**
 * Deterministic renderer fast-path benchmark verifying real before/after
 * speedups, work counts, and output parity across Phase 2 optimizations (#1–#5, #7).
 *
 * Run from the repo root:
 *   node scripts/perf/renderer-fastpaths.mjs
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { buildSync } from 'esbuild'

const build = buildSync({
  stdin: {
    contents: `
      export { selectLauncherSessions, sessionIndex, toDiskConversationRow } from './live-sessions'
      export { collectProjects, collectProjectDescriptors, overlayProjectsWithLiveSessions } from './projects'
      export { buildAttentionSignature, filterByArchive, groupArchivedByProject } from './sidebar-view'
      export { sameJsonBounded, sameRowContent } from './reuse-items'
      export { collectSegmentHighlightSlices } from './code-search'
      export { sessionMetrics } from './session-metrics'
      export { applyEventBatch } from './thread'
      export { parseAnsi, stripAnsi } from './ansi'
      export { mayOverflowPromptFold } from './user-prompt-fold'
    `,
    resolveDir: path.resolve('src/renderer/src/lib')
  },
  alias: { '@shared': path.resolve('src/shared') },
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false
})

const mod = await import(
  'data:text/javascript;base64,' + Buffer.from(build.outputFiles[0].contents).toString('base64')
)

function medianUs(fn, batch = 1) {
  const run = () => {
    const start = performance.now()
    for (let i = 0; i < batch; i += 1) fn(i)
    return performance.now() - start
  }
  run() // warm up caches / JIT
  while (run() < 8 && batch < 500_000) batch *= 2
  const samples = Array.from({ length: 7 }, run).sort((a, b) => a - b)
  return +((samples[3] * 1000) / batch).toFixed(4)
}

function normalisePathKey(value) {
  return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

function archiveSessionKey(file) {
  if (!/^(?:[a-z]:[\\/]|\\\\|\/\/)/i.test(file)) return file
  return file.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

// ---------------------------------------------------------------------------
// Fixture: 6,000 sessions across 24 projects (newest-first by updatedAt)
// ---------------------------------------------------------------------------
const N_SESSIONS = 6_000
const N_PROJECTS = 24
const workspaces = Array.from({ length: N_PROJECTS }, (_, i) => ({
  id: `ws-${i}`,
  path: `C:\\Users\\dev\\Projects\\workspace-${String(i).padStart(2, '0')}`,
  name: `workspace-${String(i).padStart(2, '0')}`,
  lastOpenedAt: 1_700_000_000_000 - i * 10_000
}))
const sessions = Array.from({ length: N_SESSIONS }, (_, i) => {
  const ws = workspaces[i % N_PROJECTS]
  return {
    id: `sess-${i}`,
    file: `C:\\Users\\dev\\.pi\\agent\\sessions\\--workspace-${String(i % N_PROJECTS).padStart(2, '0')}--\\2026-12-26_${String(i).padStart(5, '0')}.jsonl`,
    cwd: ws.path,
    name: i % 3 === 0 ? `Refactor module ${i}` : '',
    preview: `Investigate performance issue #${i}`,
    createdAt: 1_700_000_000_000 - i * 1_000,
    updatedAt: 1_700_000_000_000 - i * 1_000,
    messageCount: 12
  }
})
const threads = {
  [sessions[17].file]: { isStreaming: true, status: { cwd: sessions[17].cwd }, items: [] },
  [sessions[420].file]: { isStreaming: false, notice: 'unread', status: { cwd: sessions[420].cwd }, items: [] }
}
const sessionNotices = { [sessions[900].file]: 'error' }
const activeFile = sessions[0].file
const archivedEmpty = new Set()

// Pre-warm WeakMap sessionIndex / sessionCwdsCache (warm app steady state)
mod.sessionIndex(sessions)
mod.collectProjectDescriptors(workspaces, sessions)

// ---------------------------------------------------------------------------
// #1 Launcher: selectLauncherSessions + collectProjectDescriptors vs 6k clone+sort
// ---------------------------------------------------------------------------
const RANK = { 'needs-input': 4, running: 3, error: 2, unread: 1, idle: 0 }
function baselineLauncher() {
  const seen = new Set()
  const entries = []
  for (const row of sessions.map((s) => ({ ...s, onDisk: true }))) {
    if (!row.file || row.file === activeFile || seen.has(row.file)) continue
    seen.add(row.file)
    const thread = threads[row.file]
    const indicator = thread?.isStreaming ? 'running' : (thread?.notice ?? sessionNotices[row.file] ?? 'idle')
    entries.push({ session: row, indicator, rank: RANK[indicator] })
  }
  entries.sort((a, b) => b.rank - a.rank || b.session.updatedAt - a.session.updatedAt)
  const attention = entries.filter((e) => e.rank > 0)
  const recent = entries.filter((e) => e.rank === 0).slice(0, 5)
  const projects = mod.collectProjects(workspaces, sessions)
  return { attention, recent, projects }
}

function fastLauncher() {
  const { attention, recent } = mod.selectLauncherSessions({
    sessions,
    liveRows: [],
    threads,
    sessionNotices,
    activeKey: activeFile,
    archivedSessions: [],
    sideParentByKey: {},
    recentLimit: 5
  })
  const projects = mod.collectProjectDescriptors(workspaces, sessions)
  return { attention, recent, projects }
}

{
  const expected = baselineLauncher()
  const actual = fastLauncher()
  assert.deepEqual(
    actual.attention.map((e) => `${e.session.file}:${e.indicator}`),
    expected.attention.map((e) => `${e.session.file}:${e.indicator}`)
  )
  assert.deepEqual(
    actual.recent.map((e) => e.session.file),
    expected.recent.map((e) => e.session.file)
  )
  assert.deepEqual(
    actual.projects.map((p) => `${p.path}:${p.name}`),
    expected.projects.map((p) => `${p.path}:${p.name}`)
  )
}
const launcherOldUs = medianUs(baselineLauncher, 1)
const launcherNewUs = medianUs(fastLauncher, 16)

// ---------------------------------------------------------------------------
// #2 Sidebar: buildAttentionSignature, filterByArchive empty, liveRows overlay
// ---------------------------------------------------------------------------
function baselineAttentionSignature() {
  const cwdByFile = new Map()
  for (const s of sessions) {
    if (s.cwd) cwdByFile.set(normalisePathKey(s.file), s.cwd)
  }
  const rows = []
  const seen = new Set()
  for (const [key, thread] of Object.entries(threads)) {
    const ind = thread.isStreaming ? 'running' : (thread.notice ?? 'idle')
    if (ind === 'idle') continue
    seen.add(key)
    const cwd = thread.status.cwd || cwdByFile.get(normalisePathKey(key))
    rows.push(`${key}\u0000${ind}\u0000${cwd ? normalisePathKey(cwd) : ''}`)
  }
  for (const [file, notice] of Object.entries(sessionNotices)) {
    if (seen.has(file)) continue
    const cwd = cwdByFile.get(normalisePathKey(file))
    rows.push(`${file}\u0000${notice}\u0000${cwd ? normalisePathKey(cwd) : ''}`)
  }
  rows.sort()
  return rows.join('\u0001')
}

const fastAttentionSignature = () =>
  mod.buildAttentionSignature(sessions, threads, workspaces[0].path, sessionNotices, archivedEmpty)

assert.equal(fastAttentionSignature(), baselineAttentionSignature())
const attentionOldUs = medianUs(baselineAttentionSignature, 1)
const attentionNewUs = medianUs(fastAttentionSignature, 16)

// Count file reads during warm buildAttentionSignature (should be 0!)
let attentionFileReads = 0
const trackedSessions = sessions.map((row) => ({ ...row, get file() { attentionFileReads += 1; return row.file } }))
mod.sessionIndex(trackedSessions)
attentionFileReads = 0
mod.buildAttentionSignature(trackedSessions, threads, workspaces[0].path, sessionNotices, archivedEmpty)
assert.equal(attentionFileReads, 0, 'warm buildAttentionSignature should do 0 session.file reads')

const baselineFilterEmpty = () => {
  const keys = new Set(Array.from(archivedEmpty, archiveSessionKey))
  return sessions.filter((s) => keys.has(archiveSessionKey(s.file)) === false)
}
const fastFilterEmpty = () => mod.filterByArchive(sessions, archivedEmpty, 'hidden')
assert.equal(fastFilterEmpty().length, sessions.length)
const archiveEmptyOldUs = medianUs(baselineFilterEmpty, 1)
const archiveEmptyNewUs = medianUs(fastFilterEmpty, 16)

const diskRows = sessions.map(mod.toDiskConversationRow)
const baseDiskProjects = mod.collectProjects(workspaces, diskRows)
const liveRow = {
  id: 'draft-live',
  file: 'draft:live-1',
  cwd: workspaces[0].path,
  name: '',
  preview: 'Live draft',
  createdAt: 1_700_000_010_000,
  updatedAt: 1_700_000_010_000,
  messageCount: 1,
  onDisk: false
}
const baselineOverlay = () => mod.collectProjects(workspaces, [liveRow, ...diskRows])
const fastOverlay = () => mod.overlayProjectsWithLiveSessions(baseDiskProjects, [liveRow])
assert.equal(fastOverlay()[0].sessions[0].file, baselineOverlay()[0].sessions[0].file)
assert.equal(fastOverlay()[0].sessions.length, baselineOverlay()[0].sessions.length)
const liveOverlayOldUs = medianUs(baselineOverlay, 1)
const liveOverlayNewUs = medianUs(fastOverlay, 16)

// ---------------------------------------------------------------------------
// #3 reuse-items.ts: sameJsonBounded vs double JSON.stringify on 500 KB details
// ---------------------------------------------------------------------------
const bigDetailsA = {
  summary: 'Subagent run #1',
  tasks: Array.from({ length: 400 }, (_, i) => ({
    id: `task-${i}`,
    status: 'ok',
    output: 'x'.repeat(1_200)
  }))
}
const bigDetailsEarlyDiff = { ...bigDetailsA, summary: 'Subagent run #2' }
const bigDetailsClone = structuredClone(bigDetailsA)
const MAX_JSON = 32 * 1024
function baselineSameJson(l, r) {
  const lt = JSON.stringify(l)
  const rt = JSON.stringify(r)
  if (lt.length > MAX_JSON || rt.length > MAX_JSON) return false
  return lt === rt
}
assert.equal(mod.sameJsonBounded(bigDetailsA, bigDetailsEarlyDiff), false)
assert.equal(mod.sameJsonBounded(bigDetailsA, bigDetailsClone), false)
const sameJsonDiffOldUs = medianUs(() => baselineSameJson(bigDetailsA, bigDetailsEarlyDiff), 1)
const sameJsonDiffNewUs = medianUs(() => mod.sameJsonBounded(bigDetailsA, bigDetailsEarlyDiff), 64)
const sameJsonCapOldUs = medianUs(() => baselineSameJson(bigDetailsA, bigDetailsClone), 1)
const sameJsonCapNewUs = medianUs(() => mod.sameJsonBounded(bigDetailsA, bigDetailsClone), 16)

// ---------------------------------------------------------------------------
// #4 code-search.ts: collectSegmentHighlightSlices O(R log S) vs O(S * R)
// ---------------------------------------------------------------------------
const segments = Array.from({ length: 15_000 }, (_, i) => ({ start: i * 6, end: i * 6 + 6 }))
const ranges = Array.from({ length: 500 }, (_, i) => [i * 180 + 2, i * 180 + 5])
function baselineCodeMatch() {
  const out = []
  for (let s = segments.length - 1; s >= 0; s -= 1) {
    const seg = segments[s]
    const slices = []
    for (let r = 0; r < ranges.length; r += 1) {
      const [mStart, mEnd] = ranges[r]
      if (mEnd <= seg.start || mStart >= seg.end) continue
      slices.push([Math.max(0, mStart - seg.start), Math.min(seg.end - seg.start, mEnd - seg.start)])
    }
    if (slices.length > 0) out.push({ segmentIndex: s, slices: slices.reverse() })
  }
  return out
}
assert.deepEqual(mod.collectSegmentHighlightSlices(segments, ranges), baselineCodeMatch())
const codeSearchOldUs = medianUs(baselineCodeMatch, 1)
const codeSearchNewUs = medianUs(() => mod.collectSegmentHighlightSlices(segments, ranges), 16)

// ---------------------------------------------------------------------------
// #5 session-metrics.ts: incremental summarizeItems + cached timing aggregates
// ---------------------------------------------------------------------------
const baseHistory = []
const timing = {
  modelDurationsMs: {},
  ttftDurationsMs: {},
  toolDurationsMs: {},
  runDurationsMs: {},
  generationWindowMs: {},
  generationOutputTokens: {}
}
for (let t = 0; t < 400; t += 1) {
  const ts = 1_700_000_000_000 + t * 5_000
  baseHistory.push({ kind: 'user', id: `u-${t}`, text: `Turn ${t}`, images: [], timestamp: ts, order: t * 4 })
  baseHistory.push({
    kind: 'tool',
    id: `tc-${t}-1`,
    toolCallId: `c-${t}-1`,
    toolName: 'bash',
    args: { command: 'echo ok' },
    status: 'ok',
    durationMs: 120,
    timestamp: ts + 100,
    order: t * 4 + 1
  })
  baseHistory.push({
    kind: 'tool',
    id: `tc-${t}-2`,
    toolCallId: `c-${t}-2`,
    toolName: 'read',
    args: { path: 'a.ts' },
    status: 'ok',
    durationMs: 30,
    timestamp: ts + 200,
    order: t * 4 + 2
  })
  baseHistory.push({
    kind: 'assistant',
    id: `a-${t}`,
    timestamp: ts + 300,
    order: t * 4 + 3,
    streaming: false,
    durationMs: 850,
    runId: `r-${t}`,
    usage: { input: 2_000, output: 300, cacheRead: 1_500, cacheWrite: 100, totalTokens: 3_900 },
    blocks: [{ type: 'text', text: 'Done.' }]
  })
  timing.generationWindowMs[`user:${t}:${ts}:r-${t}`] = 600
  timing.generationOutputTokens[`user:${t}:${ts}:r-${t}`] = 300
  timing.modelDurationsMs[`assistant:${ts + 300}:0`] = 850
  timing.ttftDurationsMs[`r-${t}`] = 180
}
const ctx = { sessionKey: 'perf-session', runId: 'r-400', turnId: 'turn-400' }
// Start turn 400 via live reducer so snapshot link exists.
const turn400 = mod.applyEventBatch(baseHistory, [
  { event: { type: 'message_start', message: { role: 'user', content: 'next', timestamp: 1_700_005_000_000 } }, context: ctx },
  { event: { type: 'tool_execution_start', toolCallId: 'c-400', toolName: 'bash', args: { command: 'npm test' } }, context: ctx }
])
// Warm base digest for turn400
mod.sessionMetrics(turn400, undefined, { runId: 'r-400', settled: false }, timing)

const turn400Next = mod.applyEventBatch(turn400, [
  {
    event: {
      type: 'tool_execution_update',
      toolCallId: 'c-400',
      toolName: 'bash',
      partialResult: { content: [{ type: 'text', text: 'line 1\nline 2' }] }
    },
    context: ctx
  }
])
// Verify incremental metrics match a cold unlinked copy 100%
const coldCopy = turn400Next.slice()
const coldTiming = structuredClone(timing)
assert.deepEqual(
  mod.sessionMetrics(turn400Next, undefined, { runId: 'r-400', settled: false }, timing),
  mod.sessionMetrics(coldCopy, undefined, { runId: 'r-400', settled: false }, coldTiming)
)
// Measure pure incremental `sessionMetrics` cost on brand-new uncached
// snapshots linked to `turn400` (each snapshot is visited at most once so
// exact-array WeakMap hits never inflate the incremental measurement).
const METRICS_BATCH = 64
const METRICS_SAMPLES = 7
const preparedUpdates = Array.from({ length: (METRICS_SAMPLES + 1) * METRICS_BATCH }, (_, i) =>
  mod.applyEventBatch(turn400, [
    {
      event: {
        type: 'tool_execution_update',
        toolCallId: 'c-400',
        toolName: 'bash',
        partialResult: { content: [{ type: 'text', text: `chunk ${i}` }] }
      },
      context: ctx
    }
  ])
)
const metricsColdUs = medianUs(() => {
  const freshItems = turn400Next.slice()
  const freshTiming = {
    modelDurationsMs: { ...timing.modelDurationsMs },
    ttftDurationsMs: { ...timing.ttftDurationsMs },
    toolDurationsMs: { ...timing.toolDurationsMs },
    runDurationsMs: { ...timing.runDurationsMs },
    generationWindowMs: { ...timing.generationWindowMs },
    generationOutputTokens: { ...timing.generationOutputTokens }
  }
  mod.sessionMetrics(freshItems, undefined, { runId: 'r-400', settled: false }, freshTiming)
}, 1)
let preparedCursor = 0
const incrementalSamples = []
for (let sample = 0; sample < METRICS_SAMPLES + 1; sample += 1) {
  const start = performance.now()
  for (let i = 0; i < METRICS_BATCH; i += 1) {
    mod.sessionMetrics(preparedUpdates[preparedCursor++], undefined, { runId: 'r-400', settled: false }, timing)
  }
  const elapsedUs = ((performance.now() - start) * 1000) / METRICS_BATCH
  if (sample > 0) incrementalSamples.push(elapsedUs)
}
incrementalSamples.sort((a, b) => a - b)
const metricsIncrementalUs = +incrementalSamples[Math.floor(METRICS_SAMPLES / 2)].toFixed(4)

// ---------------------------------------------------------------------------
// #7 ansi.ts: parseAnsi / stripAnsi indexOf(ESC) vs char-by-char
// ---------------------------------------------------------------------------
const ESC = '\u001b'
const ansiSample = `${ESC}[32mPASS${ESC}[0m src/renderer/src/components/Thread.test.ts (14.2ms)\n  ${ESC}[2m✓ renders 400 turns without blocking${ESC}[0m\n`.repeat(3_000)
function baselineParseAnsi(text) {
  const segments = []
  let plain = ''
  let index = 0
  while (index < text.length) {
    const ch = text[index]
    if (ch !== ESC) {
      plain += ch
      index += 1
      continue
    }
    if (text[index + 1] === '[') {
      let end = index + 2
      while (end < text.length) {
        const code = text.charCodeAt(end)
        if (code >= 0x40 && code <= 0x7e) break
        end += 1
      }
      if (end >= text.length) break
      if (text[end] === 'm' && plain) {
        segments.push(plain)
        plain = ''
      }
      index = end + 1
      continue
    }
    index += 2
  }
  if (plain) segments.push(plain)
  return segments.join('')
}
assert.equal(mod.stripAnsi(ansiSample), baselineParseAnsi(ansiSample))
assert.equal(mod.parseAnsi(ansiSample).map((s) => s.text).join(''), baselineParseAnsi(ansiSample))
const ansiOldUs = medianUs(() => baselineParseAnsi(ansiSample), 1)
const ansiParseNewUs = medianUs(() => mod.parseAnsi(ansiSample), 4)
const ansiStripNewUs = medianUs(() => mod.stripAnsi(ansiSample), 4)

const ratio = (before, after) => +((before / after)).toFixed(1)

console.log(
  JSON.stringify(
    {
      launcher: {
        baselineUs: launcherOldUs,
        fastUs: launcherNewUs,
        speedupX: ratio(launcherOldUs, launcherNewUs)
      },
      sidebarAttention: {
        baselineUs: attentionOldUs,
        fastUs: attentionNewUs,
        speedupX: ratio(attentionOldUs, attentionNewUs),
        warmFileReads: attentionFileReads
      },
      sidebarArchiveEmpty: {
        baselineUs: archiveEmptyOldUs,
        fastUs: archiveEmptyNewUs,
        speedupX: ratio(archiveEmptyOldUs, archiveEmptyNewUs)
      },
      sidebarLiveOverlay: {
        baselineUs: liveOverlayOldUs,
        fastUs: liveOverlayNewUs,
        speedupX: ratio(liveOverlayOldUs, liveOverlayNewUs)
      },
      sameJsonEarlyDiff500KB: {
        baselineUs: sameJsonDiffOldUs,
        fastUs: sameJsonDiffNewUs,
        speedupX: ratio(sameJsonDiffOldUs, sameJsonDiffNewUs)
      },
      sameJsonOverCap500KB: {
        baselineUs: sameJsonCapOldUs,
        fastUs: sameJsonCapNewUs,
        speedupX: ratio(sameJsonCapOldUs, sameJsonCapNewUs)
      },
      codeSearchHighlight15kX500: {
        baselineUs: codeSearchOldUs,
        fastUs: codeSearchNewUs,
        speedupX: ratio(codeSearchOldUs, codeSearchNewUs)
      },
      sessionMetrics400Turns: {
        coldUs: metricsColdUs,
        incrementalUs: metricsIncrementalUs,
        speedupX: ratio(metricsColdUs, metricsIncrementalUs)
      },
      ansi380KB: {
        baselineUs: ansiOldUs,
        parseAnsiUs: ansiParseNewUs,
        parseSpeedupX: ratio(ansiOldUs, ansiParseNewUs),
        stripAnsiUs: ansiStripNewUs,
        stripSpeedupX: ratio(ansiOldUs, ansiStripNewUs)
      }
    },
    null,
    2
  )
)
