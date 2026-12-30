import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import type { ContextEntry, Usage } from '../src/shared/types'
import { createContextSearch } from '../src/renderer/src/lib/context-search'
import type { ThreadItem } from '../src/renderer/src/lib/thread'
import { lastUsageOf, responseCacheHit } from '../src/renderer/src/lib/context-usage'
import { CONTEXT_BUCKET_LABELS } from '../src/renderer/src/lib/context-overview'
import { translate } from '../src/renderer/src/lib/i18n'

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

test('the context page reads as proportional blocks, a chart, two sections and a ledger', () => {
  const page = read('src/renderer/src/components/SessionContextPanel.tsx')
  const overview = read('src/renderer/src/components/ContextOverview.tsx')

  assert.match(page, /const Overview = memo\(ContextOverview\)/)
  assert.match(page, /<Overview snapshot=\{snapshot\} breakdown=\{breakdown\} used=\{used\} onFilter=\{selectFilter\} \/>/,
    'the gauge is followed by the used-context reading')
  assert.match(page, /const Usage = memo\(ContextUsageSummary\)/)
  assert.match(page, /<Usage \/>/, 'the message ledger opens with the usage summary')
  assert.match(page, /<details className="ctx-details" onToggle=/, 'the usage table waits folded')
  assert.match(page, /<summary>\{t\('Details'\)\}<\/summary>/)
  assert.match(page, /detailsLoaded && <Statistics snapshot=\{snapshot\}/, 'mount statistics only after opening Details')
  assert.match(overview, /t\('Used context'\)/)
  assert.match(overview, /t\('Conversation'\)/)
  assert.match(overview, /t\('Configuration and rules'\)/)
  assert.match(overview, /t\('Added over time'\)/)
  assert.match(overview, /t\('Peak'\)/)
  assert.match(overview, /t\('Cumulative'\)/)
})

test('the role chips and the entry rows share one vocabulary', () => {
  const page = read('src/renderer/src/components/SessionContextPanel.tsx')

  assert.match(page, /contextRoleCounts\(scope\.map\(\(row\) => row\.entry\)\)/,
    'the chips count the rows the list can show')
  assert.match(page, /roleOrder\.filter\(\(kind\) => counts\[kind\] > 0 \|\| kind === role\)/,
    'a selected role remains visible when a search has no results for it')
  assert.match(page, /className="context-row__role" data-role=\{role\}/,
    'every entry says which side of the conversation it came from')
  assert.doesNotMatch(page, /groupLabels|context-list__groups.*System prompt/,
    'the retired group tabs are gone')
})

test('context search narrows without losing later hits, labels, or the original message order', () => {
  const entries: ContextEntry[] = [
    { group: 'system', category: 'rules', text: 'Read', chars: 4 },
    { group: 'messages', category: 'user', text: 'Re: READ 文件', chars: 11 },
    { group: 'messages', category: 'toolResult', name: 'read', text: '文件', chars: 2 },
    { group: 'messages', category: 'assistant', text: 'reply', chars: 5 }
  ]
  const search = createContextSearch(entries, undefined, () => '规则')
  const ids = (term: string) => search(term).map(row => row.index)
  assert.deepEqual(ids(''), [1, 2, 3])
  const first = search('re')
  assert.deepEqual(first.map(row => row.hit), [0, 0, -1, 0])
  assert.deepEqual(search('read').map(row => row.hit), [0, 4, -1])
  assert.equal(first[1].hit, 0, 'prior results stay immutable')
  assert.deepEqual(ids('read!'), [])
  assert.deepEqual(ids('read!!'), [])
  assert.deepEqual(ids('re'), [0, 1, 2, 3])
  assert.deepEqual(ids('规则'), [0])
  assert.deepEqual(ids('文件'), [1, 2])
  assert.deepEqual(ids(''), [1, 2, 3])
  const tool = createContextSearch(entries, { tool: 'read' }, label => label)
  assert.deepEqual(tool('').map(row => row.index), [2])
  assert.deepEqual(tool('rea').map(row => row.index), [2])
  assert.deepEqual(tool('规则'), [])
})

test('opening and typing in a long context reads each search body at most once per snapshot', () => {
  let reads = 0
  const entries = Array.from({ length: 3600 }, (_, i): ContextEntry => ({
    group: 'messages', category: 'assistant', chars: 6,
    get text() {
      reads++
      return i % 30 === 0 ? 'Needle' : 'Sample'
    }
  }))
  const search = createContextSearch(entries, undefined, label => label)
  assert.equal(search('').length, entries.length)
  assert.equal(reads, 0)
  for (const term of ['n', 'ne', 'nee', 'need', 'needle', 'ne']) {
    assert.equal(search(term).length, 120)
    assert.equal(reads, entries.length)
  }
  assert.equal(search('sample').length, 3480)
  assert.equal(reads, entries.length)
})

test('the page divides the last column into weighted cells and adapts to narrow panels', () => {
  const css = read('src/renderer/src/styles/session-context.css')
  const overview = read('src/renderer/src/components/ContextOverview.tsx')

  assert.doesNotMatch(css, /\.ctx-cards?\b/)
  assert.match(css, /\.ctx-used \{[^}]*display: flex;/)
  assert.match(css, /\.ctx-used__block \{[^}]*flex-basis: 0;[^}]*min-width: 0;[^}]*min-height: 0;/)
  assert.match(css, /\.ctx-used__pair \{[^}]*flex-direction: column;/)
  assert.match(css, /@container overview [^{]*\{[\s\S]*?\.ctx-used__block \+ \.ctx-used__tail \{[^}]*flex-direction: column;/)
  assert.match(overview, /flexGrow: total\(pair\)/)
  assert.match(overview, /flexGrow: tokens, '--block-color': segmentColors\[id\]/)
  assert.match(overview, /className="ctx-used__block"[^]*?<BucketIcon[^]*?ctx-used__name[^]*?ctx-used__share[^]*?ctx-used__amount/)
  assert.doesNotMatch(overview, /ctx-used__bar|ctx-used__legend/)
  assert.match(css, /\.ctx-timeline__plot \{[^}]*display: flex;[^}]*height: 64px/)
  assert.match(css, /\.ctx-bucket \{[^}]*grid-template-columns: 16px minmax\(0, 1fr\) 5\.5em 4\.2em/)
  assert.match(css, /\.ctx-usage__figures \{[^}]*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/)
  assert.match(css, /\.ctx-details > summary \{[^}]*cursor: pointer/)
  assert.doesNotMatch(css, /\.context-row__role \{[^}]*(border-radius|background):/)
  // The folded table is the same table: no second stylesheet, no second surface.
  assert.doesNotMatch(css, /\.ctx-details \.context-stats \{[^}]*border: 1px solid/)
})

test('one quiet disclosure per message opens a scrollable JSON record in place', () => {
  const page = read('src/renderer/src/components/SessionContextPanel.tsx')
  const row = page.slice(page.indexOf('const ContextRow ='), page.indexOf('const Overview ='))
  const css = read('src/renderer/src/styles/session-context.css')
  assert.match(row, /data-pi-tip-ignore/)
  assert.match(row, /<button type="button" aria-expanded=\{open\}/)
  assert.doesNotMatch(row, /<strong>|title=|anchor=|t\('chars'\)|context-row__size/)
  assert.match(row, /open && [\s\S]*<ContextMessageJson /)
  assert.match(page, /<CopyButton text=\{json\}/)
  assert.match(css, /\.ctx-messages \.context-row__label \{[^}]*white-space: nowrap;[^}]*text-overflow: ellipsis;/)
  assert.match(css, /\.context-message-json pre \{[^}]*max-height:[^}]*overflow: auto;/)
})

test('the page labels read Chinese', () => {
  const readings: [string, string][] = [
    ['Used context', '已用上下文'],
    ['Other messages', '其他消息'],
    ['Added over time', '随时间新增'],
    ['Cumulative', '累计'],
    ['Peak', '峰值'],
    ['Configuration and rules', '配置与规则'],
    ['Tool outputs', '工具输出'],
    ['Project rules', '项目规则'],
    ['MCP instructions', 'MCP 指令'],
    ['Recorded', '已记录'],
    ['User', '用户'],
    ['Assistant', '助手'],
    ['Last response', '最近一次响应']
  ]
  for (const [english, chinese] of readings) assert.equal(translate(english, 'zh-CN'), chinese)
  // The section rows pass their labels through `t()`, so the literal `t('…')`
  // scan cannot see them. They still have to read Chinese.
  for (const label of CONTEXT_BUCKET_LABELS) {
    assert.notEqual(translate(label, 'zh-CN'), label, `${label} has no Chinese reading`)
  }
})

test('the newest response is the last answer that reported usage', () => {
  const usage = (input: number): Usage => ({ input, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: input })
  const items = [
    { kind: 'user' },
    { kind: 'assistant', usage: usage(1) },
    { kind: 'tool' },
    { kind: 'assistant', usage: usage(2) },
    { kind: 'assistant' }
  ] as unknown as ThreadItem[]
  const newest = items[3] as unknown as { usage?: Usage }

  assert.equal(lastUsageOf(items), newest.usage, 'the newest reading wins')
  assert.equal(lastUsageOf([]), undefined, 'no answer, no reading')
  assert.equal(lastUsageOf([{ kind: 'user' }] as unknown as ThreadItem[]), undefined)
})

test('a response cache hit leaves unreported prompt tokens out of the base', () => {
  const base = { output: 10, cacheWrite: 0, totalTokens: 0 }
  assert.equal(
    responseCacheHit({ ...base, input: 100, cacheRead: 900 }),
    '90%',
    'the hit is the cached share of the prompt, not of the answer'
  )
  assert.equal(
    responseCacheHit({ ...base, input: 100, cacheRead: 900, unknownCacheInput: 100 }),
    '100%',
    'input whose cache state was not reported is taken out rather than counted as a miss'
  )
  assert.equal(
    responseCacheHit({ ...base, input: 100, cacheRead: 900, cacheUnknown: true }),
    '—',
    'a provider that reports no cache reading gets a dash, not a guess'
  )
  assert.equal(responseCacheHit({ ...base, input: 0, cacheRead: 0 }), '—', 'no prompt tokens, no percentage')
  assert.equal(
    responseCacheHit({ ...base, input: 9_999, cacheRead: 1 }),
    '<0.1%',
    'a sliver of cache still reads as a sliver'
  )
})
