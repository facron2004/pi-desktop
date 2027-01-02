import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { countChangedFiles } from '../src/renderer/src/lib/changes'
import { systemRendersEmoji } from '../src/renderer/src/lib/emoji-probe'
import { diffableEdits, summarizeTool, toolRendererOf, toolToneOf } from '../src/renderer/src/lib/tool-renderers'
import { filterModels, getModelSearchCacheStats, normalizeModelSearchText } from '../src/renderer/src/lib/model-search'
import {
  formatClock,
  formatExactTokens,
  formatSessionTimestamp,
  formatTokens,
  formatUsageTokens,
  isToday
} from '../src/renderer/src/lib/format'
import { dateTimeFormat, formatDefaultDateTime, formatNumber } from '../src/renderer/src/lib/intl'
import { sortModelsByRecency } from '../src/renderer/src/lib/model-recency'
import type { ModelInfo } from '../src/shared/types'
import {
  enforceSessionLru,
  hasToolItemChange,
  hasToolProgressChange,
  touchSessionLru
} from '../src/renderer/src/store/useAppStore'
import type { SessionThread } from '../src/renderer/src/store/useAppStore'
import type { ToolItem } from '../src/renderer/src/lib/thread'
import {
  readHistoryFirstVisibleTurn,
  readToolOpen,
  writeHistoryFirstVisibleTurn,
  writeToolOpen
} from '../src/renderer/src/lib/view-state'
import { fileTone, languageOf } from '../src/renderer/src/lib/files'
import {
  isLongPlainPrompt,
  mayOverflowPromptFold,
  promptFoldHeight,
  promptOverflows,
  USER_PROMPT_FOLD_LINES
} from '../src/renderer/src/lib/user-prompt-fold'
import { sameJsonBounded, sameRowContent } from '../src/renderer/src/lib/reuse-items'
import { parseAnsi, stripAnsi } from '../src/renderer/src/lib/ansi'
import { collectSegmentHighlightSlices } from '../src/renderer/src/lib/code-search'

test('file tone and syntax lookup treat prototype property names as ordinary filenames', () => {
  assert.equal(fileTone('constructor'), 'plain')
  assert.equal(fileTone('file.constructor'), 'plain')
  assert.equal(fileTone('file.__proto__'), 'plain')
  assert.equal(languageOf('constructor'), '')
  assert.equal(languageOf('toString'), '')
  assert.equal(languageOf('file.constructor'), '')
  assert.equal(languageOf('file.__proto__'), '')
})

test('file tone and language detection cover PowerShell modules, scripts, and dotfiles', () => {
  assert.equal(fileTone('deploy.ps1'), 'shell')
  assert.equal(fileTone('module.psm1'), 'shell')
  assert.equal(fileTone('.env'), 'shell')
  assert.equal(languageOf('deploy.ps1'), 'powershell')
  assert.equal(languageOf('C:\\Scripts\\Build.PSM1'), 'powershell')
  assert.equal(languageOf('manifest.psd1'), 'powershell')
  assert.equal(languageOf('format.ps1xml'), 'powershell')
  assert.equal(languageOf('run.bat'), 'bat')
  assert.equal(languageOf('start.CMD'), 'bat')
  assert.equal(languageOf('config.fish'), 'fish')
  assert.equal(languageOf('env.nu'), 'nushell')
  assert.equal(languageOf('Dockerfile.prod'), 'dockerfile')
  assert.equal(languageOf('.env.local'), 'dotenv')
  assert.equal(languageOf('src/Makefile'), 'makefile')
})

test('file icons cover source aliases, build scripts, and the code fallback', () => {
  const tones = {
    'web/index.HTM': 'html',
    'index.xhtml': 'html',
    'C:\\src\\main.PYI': 'python',
    'main.rs': 'rust',
    'build.cjs': 'js',
    'component.jsx': 'js',
    'component.vue': 'vue',
    'styles.less': 'style',
    'main.go': 'go',
    'module.cppm': 'cpp',
    'Gemfile': 'ruby',
    'Dockerfile.prod': 'shell',
    '.env.local': 'shell',
    'package.jsonl': 'json',
    'types.pyx': 'code',
    'shader.wgsl': 'code',
    'rules.bzl': 'code',
    'queries.gql': 'code',
    'icon.svg': 'image',
    'notes.txt': 'plain',
    'unknown.custom': 'plain'
  }
  for (const [file, tone] of Object.entries(tones)) {
    assert.equal(fileTone(file), tone, file)
  }
})

function mockTool(toolName: string, status: ToolItem['status'], path?: string, edits?: { oldText?: string; newText?: string }[]): ToolItem {
  return {
    id: `tool-${Math.random()}`,
    kind: 'tool',
    toolCallId: `call-${Math.random()}`,
    toolName,
    status,
    args: { path, edits },
    timestamp: Date.now(),
    order: 1
  }
}

function mockThread(overrides: Partial<SessionThread> = {}): SessionThread {
  return {
    status: { running: false, phase: 'idle' },
    isStreaming: false,
    run: { phase: 'idle', turns: 0, settled: true },
    items: [{ id: 'item-1', kind: 'user', text: 'hi', images: [], timestamp: 1, order: 1 }],
    uiRequests: [],
    queue: { steering: [], followUp: [] },
    forkTargets: [],
    forking: false,
    clientKey: 'client-mock',
    version: 1,
    ...overrides
  }
}

test('countChangedFiles correctly counts distinct files and filters unconfirmed edits', () => {
  // Empty
  assert.equal(countChangedFiles([]), 0)

  // Proposed, error, aborted edits must NOT be counted as file changes
  const unconfirmed = [
    mockTool('edit', 'proposed', 'src/a.ts'),
    mockTool('edit', 'running', 'src/b.ts'),
    mockTool('edit', 'error', 'src/c.ts'),
    mockTool('edit', 'aborted', 'src/d.ts')
  ]
  assert.equal(countChangedFiles(unconfirmed), 0)

  // Non-edit/write tools must NOT be counted
  const otherTools = [
    mockTool('read', 'ok', 'src/a.ts'),
    mockTool('bash', 'ok')
  ]
  assert.equal(countChangedFiles(otherTools), 0)

  // Multiple successful edits and writes to same and different files
  const successful = [
    mockTool('edit', 'ok', 'src/file1.ts'),
    mockTool('edit', 'ok', 'src/file1.ts'), // duplicate
    mockTool('write', 'ok', 'src/file2.ts'),
    mockTool('edit', 'ok', 'src/file3.ts')
  ]
  assert.equal(countChangedFiles(successful), 3)
})

test('diffableEdits extracts edit pairs without throwing', () => {
  const readTool = mockTool('read', 'ok', 'file.ts')
  assert.deepEqual(diffableEdits(readTool), [])

  const editTool = mockTool('edit', 'ok', 'file.ts', [
    { oldText: 'const a = 1', newText: 'const a = 2' }
  ])
  const pairs = diffableEdits(editTool)
  assert.equal(pairs.length, 1)
  assert.equal(pairs[0].oldText, 'const a = 1')
  assert.equal(pairs[0].newText, 'const a = 2')
})

test('enforceSessionLru evicts oldest inactive threads when limit is exceeded', () => {
  // Setup 5 inactive sessions with maxInactive = 2
  touchSessionLru('C:/sessions/session1.jsonl')
  touchSessionLru('C:/sessions/session2.jsonl')
  touchSessionLru('C:/sessions/session3.jsonl')
  touchSessionLru('C:/sessions/session4.jsonl')
  touchSessionLru('C:/sessions/session5.jsonl')

  const threads: Record<string, SessionThread> = {
    'C:/sessions/session1.jsonl': mockThread(),
    'C:/sessions/session2.jsonl': mockThread(),
    'C:/sessions/session3.jsonl': mockThread(),
    'C:/sessions/session4.jsonl': mockThread(),
    'C:/sessions/session5.jsonl': mockThread()
  }

  // Active session is session5; limit = 2 inactive
  // 4 inactive sessions: session1, session2, session3, session4.
  // 4 - 2 = 2 oldest inactive evicted: session1, session2.
  // 2 most recent inactive retained: session3, session4.
  // Active session5 retained.
  const result = enforceSessionLru(threads, 'C:/sessions/session5.jsonl', 2)

  // session1 and session2 should have items dropped and version reset to 0
  assert.equal(result['C:/sessions/session1.jsonl'].version, 0)
  assert.equal(result['C:/sessions/session1.jsonl'].items.length, 0)
  assert.equal(result['C:/sessions/session2.jsonl'].version, 0)
  assert.equal(result['C:/sessions/session2.jsonl'].items.length, 0)

  // session3, session4 and active session5 retain items
  assert.equal(result['C:/sessions/session3.jsonl'].version, 1)
  assert.equal(result['C:/sessions/session3.jsonl'].items.length, 1)
  assert.equal(result['C:/sessions/session4.jsonl'].version, 1)
  assert.equal(result['C:/sessions/session4.jsonl'].items.length, 1)
  assert.equal(result['C:/sessions/session5.jsonl'].version, 1)
  assert.equal(result['C:/sessions/session5.jsonl'].items.length, 1)
})

test('enforceSessionLru protects streaming, queued, running, and draft sessions from eviction', () => {
  const threads: Record<string, SessionThread> = {
    'draft:new-chat': mockThread({ isStreaming: false }),
    'C:/sessions/streaming.jsonl': mockThread({ isStreaming: true }),
    'C:/sessions/queued.jsonl': mockThread({ queue: { steering: ['next'], followUp: [] } }),
    'C:/sessions/running.jsonl': mockThread({ run: { phase: 'generating', turns: 1, settled: false } }),
    'C:/sessions/dialog.jsonl': mockThread({ uiRequest: { id: 'req-1', method: 'confirm', message: 'ok?' } as any }),
    'C:/sessions/stale.jsonl': mockThread()
  }

  // Limit = 0 inactive
  // Only stale.jsonl should be evicted!
  const result = enforceSessionLru(threads, undefined, 0)

  assert.equal(result['draft:new-chat'].version, 1)
  assert.equal(result['C:/sessions/streaming.jsonl'].version, 1)
  assert.equal(result['C:/sessions/queued.jsonl'].version, 1)
  assert.equal(result['C:/sessions/running.jsonl'].version, 1)
  assert.equal(result['C:/sessions/dialog.jsonl'].version, 1)

  // Stale session is evicted
  assert.equal(result['C:/sessions/stale.jsonl'].version, 0)
  assert.equal(result['C:/sessions/stale.jsonl'].items.length, 0)
})

test('enforceSessionLru preserves historyFirstVisibleTurn while clearing cached expansions and protects queued uiRequests', () => {
  const evictedKey = 'C:/sessions/evicted-with-window.jsonl'
  const queuedUiKey = 'C:/sessions/queued-ui.jsonl'
  writeToolOpen(evictedKey, 'tool-1', true)
  writeHistoryFirstVisibleTurn(evictedKey, 4)

  const threads: Record<string, SessionThread> = {
    [evictedKey]: mockThread({
      models: [{ id: 'm1', provider: 'p1', api: 'openai-completions', name: 'M1', reasoning: false, input: ['text'], contextWindow: 8192, maxTokens: 1024 }],
      commands: [{ name: 'cmd', source: 'extension' } as any],
      forkTargets: [{ entryId: 'e1', text: 'hi' }],
      stats: { tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 }, cost: 0 } as any,
      contextBreakdown: { systemPromptTokens: 1, toolsTokens: 1, messagesTokens: 1, totalTokens: 3 } as any,
      uiWidgets: [{ key: 'w', lines: ['line'] }]
    }),
    [queuedUiKey]: mockThread({
      uiRequests: [{ id: 'req-2', method: 'input', title: 'Ask', placeholder: 'Answer' } as any]
    })
  }

  const result = enforceSessionLru(threads, undefined, 0)

  assert.equal(result[evictedKey].items.length, 0)
  assert.equal(result[evictedKey].version, 0)
  assert.deepEqual(result[evictedKey].models, [])
  assert.deepEqual(result[evictedKey].commands, [])
  assert.deepEqual(result[evictedKey].forkTargets, [])
  assert.equal(result[evictedKey].stats, undefined)
  assert.equal(result[evictedKey].contextBreakdown, undefined)
  assert.deepEqual(result[evictedKey].uiWidgets, [])
  assert.equal(readToolOpen(evictedKey, 'tool-1'), undefined)
  assert.equal(readHistoryFirstVisibleTurn(evictedKey), 4)

  assert.equal(result[queuedUiKey].version, 1)
  assert.equal(result[queuedUiKey].items.length, 1)
})

test('turn memoization logic ignores run changes for historical turns', () => {
  function equalTurnView(
    prev: { isLastTurn: boolean; run: any; turnId: string },
    next: { isLastTurn: boolean; run: any; turnId: string }
  ): boolean {
    if (prev.isLastTurn !== next.isLastTurn) return false
    if (next.isLastTurn && prev.run !== next.run) return false
    return prev.turnId === next.turnId
  }

  const run1 = { phase: 'idle', turns: 1, settled: true }
  const run2 = { phase: 'generating', turns: 2, settled: false }

  // Historical turn: run changed from run1 to run2 -> must evaluate as EQUAL (no re-render!)
  assert.equal(
    equalTurnView(
      { isLastTurn: false, run: run1, turnId: 'turn-1' },
      { isLastTurn: false, run: run2, turnId: 'turn-1' }
    ),
    true
  )

  // Live turn: run changed from run1 to run2 -> must evaluate as NOT EQUAL (must re-render!)
  assert.equal(
    equalTurnView(
      { isLastTurn: true, run: run1, turnId: 'turn-2' },
      { isLastTurn: true, run: run2, turnId: 'turn-2' }
    ),
    false
  )
})

test('model search normalizes separators and requires every token', () => {
  assert.equal(normalizeModelSearchText('Claude-Sonnet_4.5'), 'claude sonnet 4 5')
  const models: ModelInfo[] = [
    { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', provider: 'anthropic', api: '', reasoning: true, input: ['text'], contextWindow: 1, maxTokens: 1 },
    { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', provider: 'openai', api: '', reasoning: true, input: ['text'], contextWindow: 1, maxTokens: 1 }
  ]
  assert.deepEqual(filterModels(models, 'sonnet 4'), [models[0]])
  assert.deepEqual(filterModels(models, 'gpt terra'), [models[1]])
  assert.deepEqual(filterModels(models, 'missing'), [])
})

test('model search reuses normalized haystacks per keystroke and still tracks in-place field edits', () => {
  const models: ModelInfo[] = Array.from({ length: 120 }, (_, index) => ({
    id: `claude-sonnet-${index % 7}-model-${index}`,
    name: `Claude Sonnet ${index % 7} Variant ${index}`,
    provider: ['anthropic', 'openrouter', 'copilot'][index % 3] ?? 'anthropic',
    api: 'messages',
    reasoning: true,
    input: ['text'],
    contextWindow: 200_000,
    maxTokens: 8_192
  }))
  const reference = (query: string) => {
    const tokens = normalizeModelSearchText(query).split(' ').filter(Boolean)
    if (tokens.length === 0) return [...models]
    return models.filter((model) => {
      const haystack = normalizeModelSearchText(`${model.name ?? ''} ${model.id} ${model.provider}`)
      return tokens.every((token) => haystack.includes(token))
    })
  }

  const beforeFirst = getModelSearchCacheStats()
  assert.deepEqual(filterModels(models, 'claude son'), reference('claude son'))
  const afterFirst = getModelSearchCacheStats()
  assert.equal(afterFirst.misses - beforeFirst.misses, models.length, 'the first query should normalize each model once')
  assert.equal(afterFirst.hits, beforeFirst.hits)

  const queries = ['claude', 'sonnet 4', 'openrouter sonnet', 'variant 11', 'copilot model', 'anthropic claude']
  const beforeRepeat = getModelSearchCacheStats()
  for (const query of queries) {
    assert.deepEqual(filterModels(models, query), reference(query))
  }
  const afterRepeat = getModelSearchCacheStats()
  assert.equal(afterRepeat.misses - beforeRepeat.misses, 0, 'repeat keystrokes re-normalized model text')
  assert.equal(afterRepeat.hits - beforeRepeat.hits, models.length * queries.length)

  // In-place mutation must invalidate just the touched model's entry.
  models[5]!.name = 'ZZZ Renamed In Place'
  models[9]!.provider = 'mutated-provider'
  const beforeEdit = getModelSearchCacheStats()
  assert.deepEqual(filterModels(models, 'claude'), reference('claude'))
  assert.deepEqual(filterModels(models, 'zzz renamed'), [models[5]])
  assert.deepEqual(filterModels(models, 'mutated-provider'), [models[9]])
  const afterEdit = getModelSearchCacheStats()
  assert.equal(afterEdit.misses - beforeEdit.misses, 2, 'only the two edited models should re-normalize')
  const beforeRehit = getModelSearchCacheStats()
  assert.deepEqual(filterModels(models, 'mutated-provider zzz'), reference('mutated-provider zzz'))
  assert.equal(getModelSearchCacheStats().misses, beforeRehit.misses, 'refreshed entries were not reused')

  // An empty query still returns a fresh copy of the array.
  const empty = filterModels(models, '   ')
  assert.deepEqual(empty, models)
  assert.notEqual(empty, models)
})

test('model recency ordering keeps first-seen order for unused models', () => {
  const models = [
    { provider: 'a', id: 'one' },
    { provider: 'a', id: 'two' },
    { provider: 'b', id: 'three' }
  ]
  assert.deepEqual(
    sortModelsByRecency(models, { 'b/three': 10, 'a/two': 20 }).map((model) => model.id),
    ['two', 'three', 'one']
  )
  assert.deepEqual(sortModelsByRecency(models, {}), models)
})

test('the usage measure keeps one decimal at every scale', () => {
  // The overview reads as a column of digits (20.4K / 81.9K / 61.2K / 325), so
  // the reading must not switch rounding with the magnitude.
  assert.equal(formatUsageTokens(0), '0')
  assert.equal(formatUsageTokens(325), '325')
  assert.equal(formatUsageTokens(1_000), '1.0K')
  assert.equal(formatUsageTokens(20_400), '20.4K')
  assert.equal(formatUsageTokens(81_945), '81.9K')
  assert.equal(formatUsageTokens(1_250_000), '1.3M')
  assert.equal(formatUsageTokens(undefined), '—')
})

test('abbreviated token counts always use an uppercase K', () => {
  assert.equal(formatTokens(999), '999')
  assert.equal(formatTokens(1_000), '1.0K')
  assert.equal(formatTokens(20_400), '20K')
  assert.equal(formatTokens(1_250_000), '1.3M')
  assert.equal(formatTokens(undefined), '—')
})

test('a token count past a thousand million reads in B, not four digits of M', () => {
  // 1,234,567,890 used to print "1234.5M" on every surface that counts tokens;
  // the ladder's last rung is now billions.
  assert.equal(formatTokens(1_000_000_000), '1.0B')
  assert.equal(formatTokens(1_234_567_890), '1.2B')
  assert.equal(formatUsageTokens(1_000_000_000), '1.0B')
  assert.equal(formatUsageTokens(1_234_567_890), '1.2B')
  assert.equal(formatUsageTokens(9_870_000_000), '9.9B')
  // The boundary belongs to the rung above: 999.95M rounds to 1000.0M, so the
  // reading steps to B instead of printing a thousand millions.
  assert.equal(formatTokens(999_950_000), '1.0B')
  assert.equal(formatTokens(999_949_999), '999.9M')
  assert.equal(formatUsageTokens(999_950_000), '1.0B')
  assert.equal(formatUsageTokens(999_949_999), '999.9M')
})

test('exact token counts keep their separators for a usage breakdown', () => {
  assert.equal(formatExactTokens(4173), `${(4173).toLocaleString()} tok`)
  assert.equal(formatExactTokens(4_354_048), `${(4_354_048).toLocaleString()} tok`)
  assert.equal(formatExactTokens(0), '0 tok')
  assert.equal(formatExactTokens(undefined), '—')
  assert.equal(formatExactTokens(null), '—')
})

test('formatSessionTimestamp keeps the hover card date compact and numeric', () => {
  const at = new Date(2026, 11, 2, 19, 56).getTime()
  assert.equal(formatSessionTimestamp(at), '2026-12-2 19:56')
  assert.equal(formatSessionTimestamp(new Date(2026, 0, 9, 4, 5).getTime()), '2026-1-9 04:05')
  assert.equal(formatSessionTimestamp(undefined), '')
  assert.equal(formatSessionTimestamp(Number.NaN), '')
})

test('formatClock keeps today short and dates older messages', () => {
  const now = new Date(2026, 10, 13, 20, 55)
  const at = (day: number, hour = 10, minute = 46) => new Date(2026, 10, day, hour, minute).getTime()
  const timeOnly = new Date(at(13)).toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit'
  })

  assert.equal(formatClock(undefined, now), '')
  assert.equal(formatClock(at(13), now), timeOnly)

  // "Today" is a calendar-day comparison, not a 24-hour one: a message from
  // late yesterday still has to carry its date.
  const lateYesterday = new Date(2026, 10, 12, 23, 59)
  const yesterday = formatClock(lateYesterday.getTime(), now)
  assert.notEqual(yesterday, timeOnly)
  assert.ok(yesterday.includes('12'), `Expected a dated clock, got ${yesterday}`)
  assert.ok(
    yesterday.endsWith(
      lateYesterday.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
    ),
    `Expected the time to survive, got ${yesterday}`
  )

  // Within the year the date stays compact; an older year is spelled out.
  assert.ok(!formatClock(at(12), now).includes('2026'))
  assert.ok(formatClock(new Date(2025, 10, 12, 10, 46).getTime(), now).includes('2025'))
})

test('the clock reads exactly as the spec call it replaced, in both languages', () => {
  // `formatClock` now formats through one cached `Intl.DateTimeFormat` per
  // locale and shape (`scripts/perf/format-clock.mjs` holds the cost). The cache
  // is an optimisation, not a second format: every shape still has to read as
  // `Date#toLocaleTimeString`/`toLocaleDateString` print it, or a reopened
  // conversation would show a different clock than the one it showed live.
  const now = new Date(2026, 10, 13, 20, 55)
  const cases = [
    new Date(2026, 10, 13, 9, 5),
    new Date(2026, 10, 12, 23, 59),
    new Date(2026, 0, 4, 0, 0),
    new Date(2025, 10, 12, 10, 46)
  ]
  for (const language of ['en', 'zh-CN'] as const) {
    const locale = language === 'zh-CN' ? 'zh-CN' : undefined
    const timeOf = (date: Date) =>
      date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
    const dayOf = (date: Date, sameYear: boolean) =>
      date.toLocaleDateString(locale, {
        ...(sameYear ? {} : { year: 'numeric' }),
        month: 'short',
        day: 'numeric'
      })
    for (const date of cases) {
      const sameDay =
        date.getFullYear() === now.getFullYear() &&
        date.getMonth() === now.getMonth() &&
        date.getDate() === now.getDate()
      const expected = sameDay
        ? timeOf(date)
        : `${dayOf(date, date.getFullYear() === now.getFullYear())} ${timeOf(date)}`
      assert.equal(formatClock(date.getTime(), now, language), expected, `${language} ${date.toISOString()}`)
    }
  }
})

test('the shared Intl cache reads exactly as the spec calls it replaces', () => {
  // `lib/intl.ts` is the only place the renderer builds a formatter
  // (`scripts/lint.mjs` refuses one anywhere else), so these are the readings
  // every surface goes through: a settings row, a calendar sheet, a grouped
  // number and the default date-time. Each must equal the `toLocale*` call it
  // replaced — the cache is a cost saving, not a second format.
  const moment = new Date(2026, 11, 6, 19, 56, 12)
  const options = { year: 'numeric', month: 'short', day: 'numeric' } as const
  for (const locale of [undefined, 'en', 'zh-CN'] as const) {
    assert.equal(
      dateTimeFormat(locale, 'memory-date', options).format(moment),
      moment.toLocaleDateString(locale, options),
      `memory date (${locale ?? 'default'})`
    )
    assert.equal(
      dateTimeFormat(locale, 'weekday-narrow', { weekday: 'narrow' }).format(moment),
      moment.toLocaleDateString(locale, { weekday: 'narrow' }),
      `weekday (${locale ?? 'default'})`
    )
    assert.equal(
      formatDefaultDateTime(moment, locale),
      moment.toLocaleString(locale),
      `default date-time (${locale ?? 'default'})`
    )
    assert.equal(
      formatNumber(4_354_048, locale),
      (4_354_048).toLocaleString(locale),
      `grouped number (${locale ?? 'default'})`
    )
  }
  // One instance per shape: asking again returns the same formatter.
  assert.equal(
    dateTimeFormat('zh-CN', 'memory-date', options),
    dateTimeFormat('zh-CN', 'memory-date', options)
  )
})

test('isToday is a calendar-day test, not a 24-hour window', () => {
  const justAfterMidnight = new Date(2026, 10, 13, 0, 30)
  assert.equal(isToday(new Date(2026, 10, 13, 0, 1).getTime(), justAfterMidnight), true)
  assert.equal(isToday(new Date(2026, 10, 12, 23, 59).getTime(), justAfterMidnight), false)
  assert.equal(isToday(new Date(2026, 10, 13).getTime(), justAfterMidnight), true)
  assert.equal(isToday(undefined, justAfterMidnight), false)
  assert.equal(isToday(Number.NaN, justAfterMidnight), false)
})

test('large ordinary pasted lines can keep a single paragraph, while Markdown keeps its parser', () => {
  const plain = '样本 123 的记录，完成。\n'.repeat(1000) + 'End.'
  assert.equal(isLongPlainPrompt(plain), true)
  assert.equal(isLongPlainPrompt('short\nprompt'), false)
  assert.equal(isLongPlainPrompt('x'.repeat(20000)), false)
  for (const line of [
    '', '  indented', '1. list item', '---', '===', '# Title', '> note',
    '**bold**', 'a_b_c', '~~deleted~~', '`code`', '| a | b |', '[ref]: /a',
    'https://example.org', 'WWW.example.org', 'id@example.org', 'a &amp; b', '<br>', 'a  '
  ]) {
    assert.equal(isLongPlainPrompt(plain + '\n' + line + '\nlast'), false, line)
  }
})

test('a long prompt folds by line count, so a font-scale preset keeps the same lines', () => {
  assert.equal(USER_PROMPT_FOLD_LINES, 16)
  assert.equal(promptFoldHeight(18), 288)
  // Exactly the cap fits; a hair past it does not. The one-pixel tolerance
  // absorbs subpixel line-box rounding, which would otherwise fold a prompt
  // whose sixteenth line merely rendered at 16.4px.
  assert.equal(promptOverflows(16 * 18, 18), false)
  assert.equal(promptOverflows(16 * 18 + 2, 18), true)
  // The cap moves with the line box, so the visible count stays 16 lines.
  assert.equal(promptFoldHeight(22.5), 360)
  assert.equal(promptOverflows(300, 22.5), false)
  assert.equal(promptOverflows(400, 22.5), true)
  // An unusable reading never folds: a clipped prompt with no way back is the
  // one failure this control must not have.
  assert.equal(promptOverflows(400, Number.NaN), false)
  assert.equal(promptOverflows(400, 0), false)

  // Conservative short-prompt pre-check skips layout measurement on short plain
  // prompts while always allowing long, multi-line, or block-markdown prompts.
  assert.equal(mayOverflowPromptFold(''), false)
  assert.equal(mayOverflowPromptFold('fix the failing test'), false)
  assert.equal(mayOverflowPromptFold('line 1\nline 2\nline 3'), false)
  assert.equal(mayOverflowPromptFold('x'.repeat(80)), true)
  assert.equal(mayOverflowPromptFold('中'.repeat(40)), true)
  assert.equal(mayOverflowPromptFold('a\n'.repeat(8)), true)
  assert.equal(mayOverflowPromptFold('para 1\n\npara 2'), true)
  assert.equal(mayOverflowPromptFold('1. first item'), true)
  assert.equal(mayOverflowPromptFold('+ bullet item'), true)
  assert.equal(mayOverflowPromptFold('  - indented bullet'), true)
  assert.equal(mayOverflowPromptFold('intro\n  indented line'), true)
  assert.equal(mayOverflowPromptFold('![shot](a.png)'), true)
  assert.equal(mayOverflowPromptFold('```ts\nconst a = 1\n```'), true)
  assert.equal(mayOverflowPromptFold('# Heading'), true)
  assert.equal(mayOverflowPromptFold('| a | b |'), true)
})

test('sameJsonBounded preserves JSON equivalence and bails out without full serialization on huge payloads', () => {
  assert.equal(sameJsonBounded({ a: 1, b: undefined }, { a: 1 }), true)
  assert.equal(sameJsonBounded({ a: 1, b: () => {} }, { a: 1 }), true)
  assert.equal(sameJsonBounded({ a: -0 }, { a: 0 }), true)
  assert.equal(sameJsonBounded({ a: Number.NaN, b: Number.POSITIVE_INFINITY }, { a: null, b: null }), true)
  assert.equal(sameJsonBounded([1, undefined, () => {}], [1, null, null]), true)
  assert.equal(
    sameJsonBounded({ d: new Date(1_700_000_000_000) }, { d: new Date(1_700_000_000_000).toISOString() }),
    true
  )
  assert.equal(sameJsonBounded({ x: { toJSON: () => undefined } }, {}), true)

  // Non-enumerable properties must be ignored (matching `JSON.stringify`).
  const nonEnum = Object.defineProperty({ b: 2 }, 'a', { value: 1, enumerable: false })
  assert.equal(sameJsonBounded({ a: 1 }, nonEnum), false)

  // Top-level `toJSON()` returning undefined has no JSON representation (`JSON.stringify` -> undefined).
  assert.equal(
    sameJsonBounded({ toJSON: () => undefined }, { toJSON: () => undefined }),
    false
  )

  // Matched keys invoke `toJSON()` at most once per side (never twice on the right object).
  let leftToJsonCalls = 0
  let rightToJsonCalls = 0
  const leftObj = {
    a: { toJSON: () => { leftToJsonCalls += 1; return 42 } },
    omitted: undefined
  }
  const rightObj = {
    a: { toJSON: () => { rightToJsonCalls += 1; return 42 } },
    extraOmitted: undefined
  }
  assert.equal(sameJsonBounded(leftObj, rightObj), true)
  assert.equal(leftToJsonCalls, 1)
  assert.equal(rightToJsonCalls, 1)

  // Shared DAG sub-objects are not cycles; true cycles return false without throwing.
  const shared = { k: 'v' }
  assert.equal(sameJsonBounded({ a: shared, b: shared }, { a: { k: 'v' }, b: { k: 'v' } }), true)
  const cyclicA: Record<string, unknown> = {}
  cyclicA.self = cyclicA
  const cyclicB: Record<string, unknown> = {}
  cyclicB.self = cyclicB
  assert.equal(sameJsonBounded(cyclicA, cyclicB), false)

  // Oversized payloads (>32 KB cap) bail out false and early-mismatching fields bail out immediately.
  const huge = 'x'.repeat(40_000)
  assert.equal(sameJsonBounded({ text: huge }, { text: 'x'.repeat(40_000) }), false)
  let touchedHuge = false
  const lazyDiffA = {
    version: 1,
    get huge() {
      touchedHuge = true
      return huge
    }
  }
  const lazyDiffB = { version: 2, huge }
  assert.equal(sameJsonBounded(lazyDiffA, lazyDiffB), false)
  assert.equal(touchedHuge, false, 'early mismatch should not touch later oversized properties')

  const toolA: ToolItem = {
    id: 't1',
    kind: 'tool',
    toolCallId: 'c1',
    toolName: 'read',
    args: { path: 'a.ts', extra: undefined },
    status: 'ok',
    timestamp: 1,
    order: 1
  }
  const toolB: ToolItem = { ...toolA, args: { path: 'a.ts' } }
  assert.equal(sameRowContent(toolA, toolB), true)
})

test('parseAnsi and stripAnsi handle SGR, non-SGR CSI, OSC, charsets, resets, and incomplete escapes', () => {
  assert.deepEqual(parseAnsi('plain text'), [{ text: 'plain text' }])
  assert.equal(stripAnsi('plain text'), 'plain text')

  const styled = '\u001b[1;32mPASS\u001b[0m \u001b[2mdim\u001b[22m\u001b[38;5;196mext\u001b[39m'
  assert.deepEqual(parseAnsi(styled), [
    { text: 'PASS', tone: 'green', bold: true },
    { text: ' ' },
    { text: 'dim', tone: 'dim', dim: true },
    { text: 'ext' }
  ])
  assert.equal(stripAnsi(styled), 'PASS dimext')

  // Non-m CSI, OSC (BEL & ST), charset designation, full reset, and trailing incomplete escapes.
  const mixed =
    'a\u001b[2Kb\u001b]0;title\u0007c\u001b]8;;https://x\u001b\\d\u001b(Be\u001b[31mf\u001bcg\u001b[31'
  assert.deepEqual(parseAnsi(mixed), [
    { text: 'abcde' },
    { text: 'f', tone: 'red' },
    { text: 'g' }
  ])
  assert.equal(stripAnsi(mixed), 'abcdefg')
  assert.equal(stripAnsi('hello\u001b'), 'hello')

  // Truecolor (38;2;r;g;b), colon separators, empty/trailing SGR reset, and invalid extended mode fallback.
  const extended = '\u001b[38;2;255;0;128;1mbold\u001b[mplain\u001b[92;mreset\u001b[38;1mkeep\u001b[31:1mcolon'
  assert.deepEqual(parseAnsi(extended), [
    { text: 'bold', bold: true },
    { text: 'plainreset' },
    { text: 'keep', bold: true },
    { text: 'colon', tone: 'red', bold: true }
  ])
  assert.equal(stripAnsi(extended), 'boldplainresetkeepcolon')
})

test('collectSegmentHighlightSlices matches O(S*R) reference across multi-segment and multi-hit spans', () => {
  const segments = [
    { start: 0, end: 5 },
    { start: 5, end: 12 },
    { start: 12, end: 20 },
    { start: 20, end: 25 }
  ]
  const ranges: [number, number][] = [
    [1, 3], // inside seg 0
    [4, 7], // spans seg 0 -> seg 1
    [8, 10], // second match inside seg 1
    [12, 22] // spans seg 2 -> seg 3
  ]
  const actual = collectSegmentHighlightSlices(segments, ranges)
  assert.deepEqual(actual, [
    { segmentIndex: 3, slices: [[0, 2]] },
    { segmentIndex: 2, slices: [[0, 8]] },
    { segmentIndex: 1, slices: [[3, 5], [0, 2]] },
    { segmentIndex: 0, slices: [[4, 5], [1, 3]] }
  ])
  assert.deepEqual(collectSegmentHighlightSlices([], ranges), [])
  assert.deepEqual(collectSegmentHighlightSlices(segments, []), [])
})

test('tool progress-only chunks bump progress change without bumping lifecycle tool change', () => {
  const runningTool: ToolItem = {
    id: 't1',
    kind: 'tool',
    toolCallId: 'c1',
    toolName: 'bash',
    args: { command: 'npm test' },
    status: 'running',
    progress: 'line 1',
    timestamp: 100,
    order: 1
  }
  const progressUpdate: ToolItem = { ...runningTool, progress: 'line 1\nline 2', sequence: 2 }
  assert.equal(hasToolItemChange([runningTool], [progressUpdate]), false)
  assert.equal(hasToolProgressChange([runningTool], [progressUpdate]), true)

  // Subagent/swarm details update or lifecycle transition must still bump tool lifecycle revision.
  const detailsUpdate: ToolItem = { ...runningTool, details: { tasks: [{ id: '1', status: 'running' }] } }
  assert.equal(hasToolItemChange([runningTool], [detailsUpdate]), true)
  assert.equal(hasToolProgressChange([runningTool], [detailsUpdate]), true)

  const finishedTool: ToolItem = { ...progressUpdate, status: 'ok', result: 'done', durationMs: 420 }
  assert.equal(hasToolItemChange([progressUpdate], [finishedTool]), true)
  assert.equal(hasToolProgressChange([progressUpdate], [finishedTool]), true)
})

/**
 * The app fetches the system emoji font only when the system cannot draw one.
 *
 * The fetch is 10 MB across the bridge on every launch, and on a machine whose
 * font works it repairs nothing (measured: `app:emojiFont` took 13-50 ms in the
 * launch trace, and Chromium drew the emoji on its own). The probe compares a
 * real emoji with a codepoint no font has; every unknown answer asks for the
 * font, because a screen of boxes is worse than a wasted read.
 */
test('the emoji probe asks for the font unless the system drew a glyph', () => {
  const surface = (emoji, tofu) => ({ render: (text) => (text === '\u{10FFFF}' ? tofu : emoji) })
  assert.equal(systemRendersEmoji(surface('emoji-png', 'tofu-png')), true)
  assert.equal(systemRendersEmoji(surface('same-png', 'same-png')), false)
  // Unknown answers load the font: an empty draw, a surface that throws, no surface.
  assert.equal(systemRendersEmoji(surface('', 'tofu-png')), false)
  assert.equal(systemRendersEmoji({ render: () => { throw new Error('no canvas') } }), false)
  assert.equal(systemRendersEmoji(undefined), false)
})

test('summarizeTool covers all Swarm tools with readable labels and concise details', () => {
  const swarmCall = (toolName: string, args: Record<string, unknown> = {}): ToolItem => ({
    id: `swarm-${toolName}`,
    kind: 'tool',
    toolCallId: `call-${toolName}`,
    toolName,
    args,
    status: 'ok',
    timestamp: 1,
    order: 1
  })

  assert.equal(toolRendererOf('swarm_revert'), 'subagent')
  assert.equal(toolToneOf('swarm_revert'), 'subagent')

  assert.deepEqual(summarizeTool(swarmCall('swarm_spawn', { name: 'alpha', role: 'Fix auth tests' })), {
    label: 'Spawn worker',
    detail: 'alpha · Fix auth tests',
    tone: 'subagent'
  })
  assert.deepEqual(summarizeTool(swarmCall('swarm_spawn', { name: 'alpha', model: 'anthropic/claude' })), {
    label: 'Spawn worker',
    detail: 'alpha · anthropic/claude',
    tone: 'subagent'
  })

  assert.deepEqual(summarizeTool(swarmCall('swarm_task', { name: 'alpha', task: 'Patch login flow' })), {
    label: 'Assign worker',
    detail: 'alpha · Patch login flow',
    tone: 'subagent'
  })
  assert.deepEqual(
    summarizeTool(swarmCall('swarm_task', { tasks: [{ name: 'alpha', task: 'Single batch task' }] })),
    { label: 'Assign worker', detail: 'alpha · Single batch task', tone: 'subagent' }
  )
  assert.deepEqual(
    summarizeTool(
      swarmCall('swarm_task', {
        tasks: [
          { name: 'alpha', task: 'A' },
          { name: 'beta', task: 'B' }
        ],
        backlog: ['C', 'D', 'E']
      })
    ),
    { label: 'Assign worker', detail: '2 tasks +3 backlog · alpha, beta', tone: 'subagent' }
  )
  assert.deepEqual(
    summarizeTool(
      swarmCall('swarm_task', {
        tasks: [
          { name: 'w1', task: '1' },
          { name: 'w2', task: '2' },
          { name: 'w3', task: '3' },
          { name: 'w4', task: '4' }
        ]
      })
    ),
    { label: 'Assign worker', detail: '4 tasks · w1, w2, w3 +1', tone: 'subagent' }
  )

  assert.deepEqual(summarizeTool(swarmCall('swarm_message', { name: 'alpha', message: 'Re-run unit tests' })), {
    label: 'Message worker',
    detail: 'alpha · Re-run unit tests',
    tone: 'subagent'
  })

  assert.deepEqual(summarizeTool(swarmCall('swarm_collect', { names: ['alpha', 'beta'], waitMode: 'any' })), {
    label: 'Collect workers',
    detail: 'alpha, beta · any',
    tone: 'subagent'
  })
  assert.deepEqual(summarizeTool(swarmCall('swarm_collect', { name: 'alpha' })), {
    label: 'Collect workers',
    detail: 'alpha',
    tone: 'subagent'
  })
  assert.deepEqual(summarizeTool(swarmCall('swarm_collect', {})), {
    label: 'Collect workers',
    detail: '',
    tone: 'subagent'
  })

  assert.deepEqual(summarizeTool(swarmCall('swarm_status', {})), {
    label: 'Swarm',
    detail: '',
    tone: 'subagent'
  })
  assert.deepEqual(summarizeTool(swarmCall('swarm_status', { diffOffset: 0 })), {
    label: 'Swarm',
    detail: 'diff',
    tone: 'subagent'
  })
  assert.deepEqual(summarizeTool(swarmCall('swarm_status', { diffOffset: 16000 })), {
    label: 'Swarm',
    detail: 'diff @ 16000',
    tone: 'subagent'
  })

  assert.deepEqual(
    summarizeTool(
      swarmCall('swarm_integrate', {
        head: 'a1b2c3d4e5f67890',
        checks: ['npm run typecheck', 'npm run lint', 'npm test']
      })
    ),
    { label: 'Integrate swarm', detail: 'a1b2c3d4 · npm run typecheck, npm run lint +1', tone: 'subagent' }
  )

  assert.deepEqual(summarizeTool(swarmCall('swarm_revert', { name: 'alpha' })), {
    label: 'Revert worker',
    detail: 'alpha',
    tone: 'subagent'
  })

  assert.deepEqual(summarizeTool(swarmCall('swarm_disband', { name: 'alpha' })), {
    label: 'Disband worker',
    detail: 'alpha',
    tone: 'subagent'
  })
  assert.deepEqual(summarizeTool(swarmCall('swarm_disband', {})), {
    label: 'Disband team',
    detail: '',
    tone: 'subagent'
  })
})

test('Swarm chat cards, result panel, task rail, and inspector route wire cleanly', () => {
  const read = (rel: string) => readFileSync(path.resolve(process.cwd(), rel), 'utf8')
  const resultPanel = read('src/renderer/src/components/conversation/ToolResultPanel.tsx')
  const toolCard = read('src/renderer/src/components/ToolCard.tsx')
  const taskPanel = read('src/renderer/src/components/TaskPanel.tsx')
  const app = read('src/renderer/src/App.tsx')
  const types = read('src/shared/types.ts')

  // Swarm reports render as Markdown except raw unified diffs (`swarm_status` with `diffOffset`).
  assert.match(resultPanel, /const isSwarmMarkdownResult =/)
  assert.match(resultPanel, /item\.toolName === 'swarm_status' && typeof item\.args\?\.diffOffset !== 'number'/)
  assert.match(resultPanel, /item\.toolName === 'subagent' \|\| isSwarmMarkdownResult/)
  assert.match(resultPanel, /isSwarmMarkdownResult && Boolean\(visibleResult\) && item\.args\?\.wait !== false/)

  // ToolCard exposes a quick Open Swarm action on swarm_* calls in both presentations.
  assert.match(toolCard, /const isSwarmTool = item\.toolName\.startsWith\('swarm_'\)/)
  assert.match(toolCard, /detail:\s*\{\s*tab:\s*'swarm'\s*\}/)
  assert.equal((toolCard.match(/title=\{t\('Open Swarm'\)\}/g) ?? []).length, 2)

  // TaskPanel mounts an isolated SwarmTeamSection that opens the Swarm page.
  assert.match(taskPanel, /const SwarmTeamSection = memo\(function SwarmTeamSection\(\)/)
  assert.match(taskPanel, /title=\{t\('Swarm team'\)\}/)
  assert.match(taskPanel, /t\('Open Swarm'\)/)
  assert.match(taskPanel, /detail:\s*\{\s*tab:\s*'swarm'\s*\}/)

  // Shared InspectorRequest and App.tsx route `{ tab: 'swarm' }` to SwarmPanel.
  assert.match(types, /export interface InspectorRequest \{[\s\S]{0,160}?'swarm'/)
  assert.match(app, /if \(request\?\.tab === 'swarm'\) \{\s*handlePanelViewChange\('swarm'\)\s*setChangesOpen\(true\)\s*return\s*\}/)
})
