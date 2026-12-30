/**
 * Scratch: how long does a 400-turn conversation take to open, and what does
 * revealing the whole history cost?
 *
 * The fixture is synthetic: four records per turn (user, assistant + toolCall,
 * toolResult, final answer). It is written into the workspace's session folder
 * so the sidebar lists it exactly as it lists a real one.
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const require = createRequire(import.meta.url)
const here = path.dirname(fileURLToPath(import.meta.url))
const realRoot = path.resolve(here, '..', '..')
const out = path.join(realRoot, 'output', 'audit')
const electron = require(path.join(realRoot, 'node_modules', 'electron'))

// `output/` is ignored by Git, so a fresh checkout — the CI runner, or a
// colleague's clone — has no `output/audit` to put the profile in. Create it:
// the gate runs in CI, and a missing scratch directory is not a result.
mkdirSync(out, { recursive: true })
const profile = mkdtempSync(path.join(out, 'long-session-'))
const workspace = path.join(profile, 'workspace')
const agent = path.join(profile, 'home', '.pi', 'agent')
const sessions = path.join(agent, 'sessions')
const encoded = `--${workspace.replace(/^[\\/]+/, '').replace(/[\\/:]/g, '-')}--`
mkdirSync(workspace, { recursive: true })
mkdirSync(path.join(sessions, encoded), { recursive: true })
const sessionFile = path.join(sessions, encoded, 'long-session.jsonl')

const TURNS = Number(process.env.PI_DESKTOP_AUDIT_TURNS ?? 400)
const records = [{ type: 'session', version: 3, id: 'long-session', cwd: workspace, timestamp: new Date().toISOString() }]
let parentId = null
for (let index = 0; index < TURNS; index += 1) {
  const stamp = Date.now() - (TURNS - index) * 60_000
  const user = `user-${index}`
  const assistant = `assistant-${index}`
  const result = `result-${index}`
  const final = `final-${index}`
  records.push({
    type: 'message', id: user, parentId, timestamp: stamp,
    message: { role: 'user', content: `Question ${index}: review module ${index} and report the shape of its exports.`, timestamp: stamp }
  })
  records.push({
    type: 'message', id: assistant, parentId: user, timestamp: stamp + 1000,
    message: {
      role: 'assistant', model: 'fixture/model', timestamp: stamp + 1000, stopReason: 'toolUse',
      content: [
        { type: 'text', text: `Looking at module ${index} first.` },
        { type: 'toolCall', id: `call-${index}`, name: 'read', arguments: { path: `src/module-${index}.ts` } }
      ]
    }
  })
  records.push({
    type: 'message', id: result, parentId: assistant, timestamp: stamp + 2000,
    message: {
      role: 'toolResult', toolCallId: `call-${index}`, toolName: 'read', isError: false, timestamp: stamp + 2000,
      content: [{ type: 'text', text: `export const name = 'module-${index}'\nexport function run() { return ${index} }` }]
    }
  })
  records.push({
    type: 'message', id: final, parentId: result, timestamp: stamp + 3000,
    message: {
      role: 'assistant', model: 'fixture/model', timestamp: stamp + 3000, stopReason: 'stop',
      usage: { input: 120, output: 40, cacheRead: 0, cacheWrite: 0, totalTokens: 160 },
      content: [{ type: 'text', text: `Answer ${index}: module ${index} exports \`name\` and \`run\`, and the file is small enough to read whole.` }]
    }
  })
  parentId = final
}
writeFileSync(sessionFile, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`)

const evalScript = `(async () => {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const frame = () => new Promise((resolve) => requestAnimationFrame(resolve))
  const visible = async (selector, text) => {
    const start = performance.now()
    do {
      await frame()
      if (document.querySelector(selector)?.textContent?.includes(text)) return
    } while (performance.now() - start < 30000)
    throw new Error('Missing transcript text: ' + text)
  }
  const until = async (fn, ms = 30000) => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      const value = fn()
      if (value) return value
      await wait(60)
    }
    return undefined
  }
  const store = await until(() => window.__piDesktopStore)
  if (!store) return { error: 'no store' }
  const meta = await until(() => store.getState().sessions.find(
    (row) => typeof row.file === 'string' && row.file.toLowerCase().endsWith('long-session.jsonl')
  ), 30000)
  if (!meta) return { error: 'fixture session was not listed', listed: store.getState().sessions.length }

  // 1. A cold open through the same door the sidebar uses.
  const openStart = performance.now()
  await store.getState().selectSession(meta, 'long-session-audit')
  await visible('.thread', 'Answer ${TURNS - 1}')
  const openMs = Math.round(performance.now() - openStart)
  await wait(80)
  const thread = document.querySelector('.thread')
  const initial = {
    openMs,
    items: store.getState().items.length,
    turns: document.querySelectorAll('.turn').length,
    railNodes: document.querySelectorAll('.session-rail *').length,
    domNodes: thread ? thread.querySelectorAll('*').length : 0,
    scrollHeight: thread?.scrollHeight ?? 0,
    clientHeight: thread?.clientHeight ?? 0,
    historyLabel: document.querySelector('.thread__history button')?.textContent ?? null
  }

  // 2. One warm hydrate over the bridge, for the parse/project split.
  const hydrateStart = performance.now()
  const hydration = await window.pi.sessions.hydrate(meta.file)
  const hydrateMs = Math.round(performance.now() - hydrateStart)

  // A cached conversation still pays for its navigation rail on every switch.
  const switches = []
  for (let i = 0; i < 5; i++) {
    await store.getState().newChat()
    await until(() => !document.querySelector('.thread'))
    const start = performance.now()
    await store.getState().selectSession(meta, 'long-session-switch')
    await visible('.thread', 'Answer ${TURNS - 1}')
    switches.push(Math.round(performance.now() - start))
    await wait(100)
  }
  initial.switchMedianMs = switches.sort((a, b) => a - b)[2]
  const marker = document.querySelector('[data-rail-marker]')
  marker?.focus({ preventScroll: true })
  initial.railPreview = !!await until(() =>
    marker?.querySelector('.session-rail__response')?.textContent?.includes('Answer 0:'), 2000)
  marker?.blur()

  // 3. Reveal the whole history, one page per click, and measure the wall
  //    time and the DOM that results.
  const revealStart = performance.now()
  let clicks = 0
  while (clicks < 40) {
    const button = document.querySelector('.thread__history button')
    if (!button) break
    button.click()
    clicks += 1
    await wait(120)
  }
  await until(() => document.querySelector('.thread')?.textContent?.includes('Question 0:'), 30000)
  const revealMs = Math.round(performance.now() - revealStart)
  const expandedThread = document.querySelector('.thread')
  const expanded = {
    clicks,
    revealMs,
    turns: document.querySelectorAll('.turn').length,
    domNodes: expandedThread ? expandedThread.querySelectorAll('*').length : 0,
    scrollHeight: expandedThread?.scrollHeight ?? 0
  }

  // 4. Return at the bottom and select a middle prompt before the rest
  //    has mounted. A rail click must never land on an empty placeholder.
  if (${TURNS} > 100) {
    expandedThread.scrollTop = expandedThread.scrollHeight
    await frame()
    await frame()
    await store.getState().newChat()
    await until(() => !document.querySelector('.thread'))
    await store.getState().selectSession(meta, 'long-session-bottom')
    await visible('.thread', 'Answer ${TURNS - 1}:')
    const thread = document.querySelector('.thread')
    expanded.bottomGap = thread.scrollHeight - thread.scrollTop - thread.clientHeight
    expanded.bottomFirstTurns = thread.querySelectorAll('.turn').length
    thread.scrollTop -= 160
    await frame()
    await frame()
    expanded.afterScrollGap = thread.scrollHeight - thread.scrollTop - thread.clientHeight
    expanded.afterScrollTurns = thread.querySelectorAll('.turn').length
    document.querySelectorAll('[data-rail-marker]')[${Math.floor(TURNS / 2)}]?.click()
    expanded.middleJump = !!await until(() =>
      thread.querySelector('.turn--flash')?.textContent?.includes('Question ${Math.floor(TURNS / 2)}:'), 3000)
    await wait(500)
  }

  // A viewport jump through the whole document.
  const scrollStart = performance.now()
  document.querySelector('.thread').scrollTop = 0
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  const scrollMs = Math.round(performance.now() - scrollStart)

  // 5. Leave the conversation and come back. The reveal state is per process
  //    (view-state.ts), so a reader who expanded once pays the mount again.
  await store.getState().newChat()
  await wait(120)
  const remountStart = performance.now()
  await store.getState().selectSession(meta, 'long-session-remount')
  await visible('.thread', 'Question 0:')
  const remountMs = Math.round(performance.now() - remountStart)
  const remountThread = document.querySelector('.thread')
  const firstTurns = remountThread.querySelectorAll('.turn').length
  if (firstTurns < ${TURNS}) await visible('.thread', 'Answer ${Math.floor(TURNS / 2)}:')
  const remount = {
    remountMs,
    firstTurns,
    completeMs: Math.round(performance.now() - remountStart),
    scrollTop: remountThread.scrollTop,
    turns: document.querySelectorAll('.turn').length,
    domNodes: remountThread ? remountThread.querySelectorAll('*').length : 0
  }
  // Count geometry reads from one keyboard step, separately from the timing.
  const rect = Element.prototype.getBoundingClientRect
  let turnReads = 0
  try {
    Element.prototype.getBoundingClientRect = function () {
      if (this.hasAttribute('data-turn')) turnReads++
      return rect.call(this)
    }
    remountThread.focus({ preventScroll: true })
    remountThread.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true }))
  } finally {
    Element.prototype.getBoundingClientRect = rect
  }
  remount.turnReads = turnReads
  remount.jumped = Boolean(remountThread.querySelector('.turn--flash'))
  await wait(300)

  const heapMb = performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1024 / 1024) : null
  // An empty patch notifies subscribers without changing a selected field.
  // Report this separately from the cost of rendering a streamed delta.
  await wait(250)
  const notifyMs = Array.from({ length: 9 }, () => {
    const start = performance.now()
    for (let i = 0; i < 100; i++) store.setState({})
    return (performance.now() - start) / 100
  }).sort((a, b) => a - b)[4]
  const originalLanguage = store.getState().settings.language
  const setLanguage = (language) =>
    store.setState((state) => ({ settings: { ...state.settings, language } }))
  const copyLabel = () => document.querySelector('.assistant__copy')?.getAttribute('aria-label')
  const labels = []
  try {
    for (const language of ['en', 'zh-CN', 'en']) {
      const previous = copyLabel()
      const changed = (store.getState().settings.language ?? 'en') !== language
      setLanguage(language)
      if (changed) await until(() => copyLabel() && copyLabel() !== previous, 3000)
      labels.push(copyLabel())
    }
  } finally {
    setLanguage(originalLanguage)
  }

  // Exercise the deferred Markdown assembly after timing, without touching the OS clipboard.
  let copied = ''
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (text) => { copied = text } }
  })
  try {
    remountThread?.querySelector('.assistant__copy')?.click()
  } finally {
    delete navigator.clipboard
  }

  // Feed the renderer a replacement snapshot with the same row count and
  // last row. An append-only cache must not retain the previous first cell.
  const originalItems = store.getState().items
  const last = originalItems.findLastIndex((item) => item.kind === 'assistant')
  const setTable = (first) => {
    const items = originalItems.slice()
    const text = ['| A | B |', '| --- | ---: |', '| ' + first + ' | 1 |', '| end | 2 |', ''].join('\\n')
    items[last] = { ...items[last], streaming: true, blocks: [{ type: 'text', text }] }
    store.setState({ items })
  }
  const firstCell = () => {
    const table = document.querySelector('.thread .assistant__text table')
    return table?.rows.length === 3 && table.rows[2].cells[1]?.textContent === '2'
      ? table.rows[1].cells[0].textContent : null
  }
  const tableCells = []
  let stream
  try {
    for (const value of ['item0', 'other']) {
      setTable(value)
      await until(() => firstCell() === value, 5000)
      tableCells.push(firstCell())
    }
    if (${process.env.PI_DESKTOP_AUDIT_STREAM === '1'}) {
      // Drive the real store once per animation frame. Report scheduling
      // intervals separately from synchronous store work and final DOM catch-up.
      const intervals = []
      const writes = []
      let previous = await frame()
      let lastWrite = 0
      let text = 'Streaming probe '
      for (let i = 0; i < 70; i++) {
        const items = originalItems.slice()
        text += i + ' '
        items[last] = { ...items[last], streaming: true, blocks: [{ type: 'text', text }] }
        const start = performance.now()
        lastWrite = start
        store.setState({ items })
        const elapsed = performance.now() - start
        const now = await frame()
        if (i >= 10) {
          intervals.push(now - previous)
          writes.push(elapsed)
        }
        previous = now
      }
      // The generic 60 ms poll hides short delays. Sample just the final
      // answer on each frame, starting at the last write, not the next frame.
      const expected = text.trim()
      const turns = document.querySelectorAll('.thread .turn')
      const complete = () => turns[turns.length - 1]?.textContent?.includes(expected)
      let visible = Boolean(complete())
      while (!visible && performance.now() - lastWrite < 5000) {
        await frame()
        visible = Boolean(complete())
      }
      const catchUpMs = performance.now() - lastWrite
      const stats = values => {
        values.sort((a, b) => a - b)
        return { median: values[29], p95: values[56], max: values[59] }
      }
      stream = { visible, catchUpMs, frameMs: stats(intervals), storeMs: stats(writes) }
    }
  } finally {
    store.setState({ items: originalItems })
  }
  // After timing, exercise the folded rows on a remounted turn. Its tool
  // must survive both levels of disclosure without duplicating the row.
  const firstTurn = remountThread.querySelector('.turn')
  firstTurn.querySelector('.run-outcome[aria-expanded="false"]')?.click()
  const head = await until(() => firstTurn.querySelector('.process__head'), 3000)
  const toolRows = []
  if (head) {
    // A click that lands in the middle of the fold's closing transition can be
    // swallowed, and the old shape took the very next read as the answer — so a
    // lost click surfaced as "tool disclosure did not fold and unfold", which is
    // a claim about the component for something the runner did. Each step asks
    // again until the disclosure reports the state it was asked for, and a state
    // that never arrives is reported as such instead of being read as the state.
    const reachDisclosure = async (open) => {
      const deadline = Date.now() + 6000
      do {
        if (head.getAttribute('aria-expanded') === String(open)) return true
        head.click()
        await until(() => head.getAttribute('aria-expanded') === String(open), 700)
      } while (Date.now() < deadline)
      return head.getAttribute('aria-expanded') === String(open)
    }
    for (const open of [true, false, true]) {
      const reached = await reachDisclosure(open)
      // ProcessTrail keeps its body mounted while it folds — the closing beat
      // is a transition, not an unmount — and then unmounts it through the
      // delayed-unmount hook. Both are the folded state: data-closing is set
      // while the beat runs, and the body is gone once it ends. Reading only
      // the attribute made a runner slow enough to finish the beat report
      // "folded: false" for a disclosure that had folded, so the fold is read
      // as either shape and the rows are read to prove the fold neither loses
      // nor duplicates one.
      const body = firstTurn.querySelector('.process__body')
      toolRows.push({
        reached,
        asked: open,
        ariaExpanded: head.getAttribute('aria-expanded'),
        bodyMounted: body !== null,
        rows: Array.from(firstTurn.querySelectorAll('.process__body .tool'), row => row.textContent),
        folded: body === null || body.getAttribute('data-closing') === 'true'
      })
    }
  }
  let search
  if (${process.env.PI_DESKTOP_AUDIT_SEARCH === '1'}) {
    window.dispatchEvent(new Event('pi:search-conversation'))
    const input = await until(() => document.querySelector('.thread-search input'), 3000)
    if (!input) return { error: 'conversation search did not open' }
    const target = 'module-${TURNS - 1}.ts'
    const turns = remountThread.querySelectorAll('.turn')
    const lastTurn = turns[turns.length - 1]
    const count = () => document.querySelector('.thread-search__count')?.textContent || ''
    const row = () => lastTurn.querySelector('.process__body .tool')?.textContent || ''
    const setQuery = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    const measure = async (query, ready) => {
      const start = performance.now()
      setQuery.call(input, query)
      input.dispatchEvent(new Event('input', { bubbles: true }))
      while (!ready() && performance.now() - start < 10000) {
        await new Promise(resolve => requestAnimationFrame(resolve))
      }
      return { ms: Math.round(performance.now() - start), ready: ready(), count: count(), row: row() }
    }
    const hit = () => row().includes(target) && count().includes('1')
    // Two queries can keep the same turn open. Its Markdown still needs
    // to remove the old mark and paint the new one.
    const answer = 'Answer ${TURNS - 1}'
    const phrase = 'module ${TURNS - 1} exports'
    const marked = text => Array.from(lastTurn.querySelectorAll('.assistant__text mark'))
      .some(mark => mark.textContent === text)
    search = [
      await measure(target.toUpperCase(), hit),
      await measure('no-such-module-xyz', () => !row() && Boolean(count()) && !count().includes('1')),
      await measure(target, hit),
      await measure(answer, () => marked(answer)),
      await measure(phrase, () => marked(phrase) && !marked(answer))
    ]
  }
  return {
    search,
    toolRows,
    stream,
    tableCells,
    copied,
    labels,
    notifyMs,
    initial,
    hydrate: { messages: hydration.messages.length, truncated: hydration.historyTruncated, ms: hydrateMs },
    expanded,
    remount,
    scrollMs,
    heapMb
  }
})()`

const shot = path.join(out, 'long-session.png')
try {
  const run = await promisify(execFile)(electron, [realRoot], {
    cwd: realRoot,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: undefined,
      NODE_OPTIONS: undefined,
      PI_DESKTOP_USER_DATA: profile,
      PI_DESKTOP_WORKSPACE: workspace,
      PI_CODING_AGENT_DIR: agent,
      PI_CODING_AGENT_SESSION_DIR: sessions,
      PI_DESKTOP_RPC_TRACE: '0',
      PI_DESKTOP_SCREENSHOT: shot,
      PI_DESKTOP_SCREENSHOT_DELAY: '3000',
      PI_DESKTOP_EVAL: evalScript,
      PI_DESKTOP_EVAL_DELAY: '800'
    },
    windowsHide: true,
    timeout: 240000,
    maxBuffer: 16 * 1024 * 1024
  })
  const output = run.stdout + run.stderr
  const marker = '[pi-desktop] eval result: '
  const at = output.indexOf(marker)
  let readings = null
  if (at >= 0) {
    // The result is one line; the lines after it are the app's own logs.
    const line = output.slice(at + marker.length).split('\n')[0]
    try {
      readings = JSON.parse(line)
    } catch {
      readings = null
    }
  }
  console.log(readings ? JSON.stringify(readings, null, 2) : 'no eval result:\n' + output.slice(-2000))
  assert.ok(readings, 'the measurement did not run')
  assert.ok(!readings.error, readings.error)
  assert.ok(readings.initial.railPreview, 'the focused marker must expose the answer preview')
  assert.ok(readings.initial.railNodes <= TURNS * 2 + 8, 'the rail mounted hidden previews')
  if (TURNS > 100) {
    assert.ok(readings.expanded.bottomGap <= 1, 'restoring the history moved the reader away from the bottom')
    assert.ok(readings.expanded.bottomFirstTurns < TURNS, 'the bottom waited for the whole history')
    assert.ok(readings.expanded.afterScrollGap > 80, 'restoration swallowed the first upward scroll')
    if (TURNS >= 400) {
      assert.ok(readings.expanded.afterScrollTurns < TURNS, 'a small scroll mounted the entire history')
    }
    assert.ok(readings.expanded.middleJump, 'a rail click during restore did not reach the middle turn')
    assert.ok(readings.remount.firstTurns < TURNS, 'the first prompt waited for the whole history')
  }
  assert.equal(readings.remount.turns, TURNS, 'the previously expanded history must finish mounting')
  assert.ok(readings.remount.scrollTop <= 1, 'restoring the history moved the reader away from the top')
  assert.ok(readings.remount.jumped, 'Alt+Down did not reach the next turn')
  assert.ok(readings.remount.turnReads <= Math.ceil(Math.log2(TURNS + 1)) + 1, 'the keyboard step measured every row')
  if (process.env.PI_DESKTOP_AUDIT_SEARCH === '1') {
    assert.ok(readings.search.every(sample => sample.ready), 'search did not update the result count and tool disclosure')
  }
  // The body stays mounted while it folds (that is the closing transition), so
  // the disclosure is the collapsed state, not an empty child list; the row
  // itself must be the same one before, during and after the fold.
  assert.deepEqual(
    readings.toolRows.map((sample) => sample.reached),
    [true, true, true],
    'the process disclosure never reported the state it was asked for: ' +
      readings.toolRows.map((sample) => `asked ${sample.asked}, read ${sample.ariaExpanded}`).join('; ')
  )
  assert.deepEqual(
    readings.toolRows.map((sample) => sample.folded),
    [false, true, false],
    'tool disclosure did not fold and unfold'
  )
  // The folded sample is read either during the closing beat (body still
  // mounted, rows there) or after it (body unmounted, no rows): both are the
  // fold. The two open samples must show the one row, and it must be the same
  // row before and after the fold.
  assert.deepEqual(
    readings.toolRows.map((sample) => sample.rows.length),
    [1, readings.toolRows[1].bodyMounted ? 1 : 0, 1],
    'tool disclosure lost or duplicated a row'
  )
  assert.deepEqual(readings.toolRows[0].rows, readings.toolRows[2].rows, 'reopening changed the tool row')
  if (process.env.PI_DESKTOP_AUDIT_STREAM === '1') {
    assert.equal(readings.stream?.visible, true, 'the complete streamed text must reach the DOM')
  }
  assert.deepEqual(readings.tableCells, ['item0', 'other'], 'streamed table retained stale cells')
  assert.ok(readings.labels.every(Boolean), 'the remounted answer needs a copy label')
  assert.notEqual(readings.labels[0], readings.labels[1], 'the language switch must reach historical rows')
  assert.equal(readings.labels[0], readings.labels[2], 'switching back must restore the original label')
  assert.equal(
    readings.copied,
    'Answer 0: module 0 exports `name` and `run`, and the file is small enough to read whole.',
    'copying a remounted answer must preserve Markdown and exclude process commentary'
  )
  // The first view folds the history, so it may not render the whole
  // conversation: that fold is what keeps opening a long conversation cheap.
  assert.ok(
    readings.initial.domNodes <= 600,
    `the first view rendered ${readings.initial.domNodes} DOM nodes (budget 600)`
  )
  // And a turn may not get heavier: the remount cost follows the node count.
  //
  // 60 was the count before the prompt's fixed height. `user-msg__body` is the
  // box the clamp applies to — it has to be the Markdown's own box, or the fold
  // would take the attachment strip and the action row with it — so every
  // prompt costs one more node and 400 turns cost 400 more. The budget moves by
  // exactly that one node: a turn that grows again still fails, and the message
  // now names the wrapper so the next author knows what was already paid for.
  const TURN_NODE_BUDGET = 61
  const nodesPerTurn = Math.round(readings.expanded.domNodes / Math.max(1, readings.expanded.turns))
  assert.ok(
    nodesPerTurn <= TURN_NODE_BUDGET,
    `a turn cost ${nodesPerTurn} DOM nodes (budget ${TURN_NODE_BUDGET}; the prompt body wrapper ` +
      `is already counted, so this is a new node)`
  )
  console.log(
    `[long-session] PASS the first view renders ${readings.initial.domNodes} DOM nodes, ` +
      `a turn costs ${nodesPerTurn}, and the remount takes ${readings.remount.remountMs} ms`
  )
} finally {
  if (process.env.PI_DESKTOP_VERIFY_KEEP !== '1') rmSync(profile, { recursive: true, force: true })
}
