import assert from 'node:assert/strict'
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { ipcMain } from 'electron'
import { registerIpc, type IpcContext } from '../src/main/ipc'
import type { AgentMessage } from '../src/shared/types'
import { contextMessageRecords, contextSnapshot, savedContextMessages } from '../src/main/session-context'
import { clearSessionCache, contextFileStamp, invalidateSessionCache, readSavedContext, readSavedContextSnapshot } from '../src/main/sessions'
import { contextShareLabel, contextStats, contextTurnStats, matchesContextFilter, rankedTurnMessages } from '../src/renderer/src/lib/context-stats'
import { contextDestination } from '../src/renderer/src/lib/context-jump'
import { itemsFromMessages } from '../src/renderer/src/lib/thread'
import { buildTurns } from '../src/renderer/src/lib/turns'

const message = (role: string, content: string, extra: Partial<AgentMessage> = {}): AgentMessage =>
  ({ role, content, timestamp: 1, ...extra })

test('a small message keeps its share even when its entire turn rounds down to zero tokens', () => {
  const snapshot = contextSnapshot([
    message('user', 'x'.repeat(10000)), message('assistant', 'ok'), message('user', 'x'), message('assistant', 'y')
  ], 'live')
  const [turn] = contextTurnStats(snapshot.turns, 100)
  const [row] = rankedTurnMessages(turn)
  assert.equal(turn.tokens, 0)
  assert.equal(row.tokens, 0)
  assert.equal(contextShareLabel(row.estimate, turn.estimate), '50%')
  assert.equal(contextShareLabel(row.estimate, 100), '<0.1%')
})

test('context links survive compacted prefixes, equal timestamps, repeated text and steering', () => {
  const retained = [
    message('user', 'same'),
    message('assistant', '', { content: [
      { type: 'thinking', thinking: 'hidden' }, { type: 'text', text: 'same' },
      { type: 'toolCall', name: 'read', id: 'x', arguments: {} }
    ] }),
    message('toolResult', 'result', { toolCallId: 'x' }),
    message('user', 'same'),
    message('assistant', 'same')
  ]
  const turns = buildTurns(itemsFromMessages([message('user', 'same'), message('assistant', 'same'), ...retained]))
  const turn = turns[1]
  const snapshot = contextSnapshot(retained, 'live')
  const destinations = snapshot.turns[0].messages.map(row => contextDestination(turns, row.anchor!))
  assert.deepEqual(destinations.map(dest => dest?.key), [
    turn.user!.id, turn.assistants[0].id + '-1', turn.tools[0].id, turn.steers[0].id, turn.assistants[1].id + '-0'
  ])
  assert.ok(destinations.every(dest => dest?.turnId === turn.id))
  assert.equal(destinations[1]?.commentary, true)
  assert.equal(destinations[4]?.commentary, false)
  assert.equal(contextDestination([], snapshot.entries[0].anchor!), undefined)
})

test('call, result and error links target the precise parallel tool, even if the result arrived first', () => {
  const messages = [
    message('user', 'files'),
    message('assistant', '', { content: [
      { type: 'toolCall', name: 'read', id: 'a', arguments: { path: 'a' } },
      { type: 'toolCall', name: 'read', id: 'b', arguments: { path: 'b' } }
    ] }),
    message('toolResult', 'same', { toolCallId: 'b', isError: true }),
    message('toolResult', 'same', { toolCallId: 'a' }),
    message('bashExecution', '', { command: 'pwd', output: 'here' })
  ]
  const turns = buildTurns(itemsFromMessages(messages))
  const snapshot = contextSnapshot(messages, 'saved')
  const [a, b] = turns[0].tools
  const bash = turns[0].bash[0].id
  assert.deepEqual(snapshot.entries.map(entry => contextDestination(turns, entry.anchor!)?.key),
    [bash, bash, a.id, b.id, a.id, b.id, turns[0].user!.id])
  assert.equal(contextDestination(turns, snapshot.turns[0].messages[1].anchor!)?.key, a.id)
  assert.equal(contextDestination(turns, { kind: 'tool', toolCallId: 'missing' }), undefined)
})

test('the saved context follows the active leaf, checkpoint, retained suffix and edits through the verified handle', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pi-context-'))
  const file = path.join(directory, 'session.jsonl')
  const records = [
    { type: 'session', id: 'session' },
    { type: 'message', id: 'a', parentId: null, message: message('user', 'summarized') },
    { type: 'message', id: 'b', parentId: 'a', message: message('user', 'before edit') },
    { type: 'message', id: 'c', parentId: 'b', message: message('system', 'old prompt') },
    { type: 'compaction', id: 'd', parentId: 'c', firstKeptEntryId: 'b', summary: 'brief', systemMessage: message('system', 'checkpoint') },
    { type: 'message', id: 'e', parentId: 'd', message: message('assistant', 'abandoned branch') },
    { type: 'context_edit', id: 'f', parentId: 'd', targetId: 'b', replacement: { content: 'corrected' } },
    { type: 'message', id: 'g', parentId: 'f', message: message('user', 'latest') }
  ]
  try {
    await writeFile(file, records.map(record => JSON.stringify(record)).join('\n'))
    const handle = await open(file, 'r')
    try {
      const { messages, partial } = await readSavedContext(path.join(directory, 'never-open-this.jsonl'), handle)
      assert.equal(partial, false)
      assert.deepEqual(messages.map(msg => msg.summary ?? msg.content), ['checkpoint', 'brief', 'corrected', 'latest'])
    } finally {
      await handle.close()
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('only a stable saved file can reuse the last inspector snapshot', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pi-context-cache-'))
  const file = path.join(directory, 'session.jsonl')
  const other = path.join(directory, 'other.jsonl')
  const record = (text: string) => JSON.stringify({ type: 'message', id: 'a', message: message('user', text) })
  async function read(target = file) {
    const handle = await open(target, 'r')
    try {
      // Keep the lookup name fixed. Only the verified handle identifies
      // which bytes are safe to reuse when the named file was replaced.
      const expectedStamp = await contextFileStamp(handle)
      const result = await readSavedContextSnapshot(file, handle)
      assert.equal(result.stamp, expectedStamp)
      return result
    } finally {
      await handle.close()
    }
  }
  try {
    await writeFile(file, record('one'))
    await writeFile(other, record('two'))
    const first = await read()
    // The call answers the projection and the stamp it was read under; the
    // projection is what a repeat is meant to reuse.
    assert.equal((await read()).snapshot, first.snapshot)
    assert.equal((await read(other)).snapshot.entries[0].text, 'two')
    assert.notEqual((await read()).snapshot, first.snapshot, 'only one projection is retained')
    await writeFile(file, record('longer'))
    const changed = await read()
    assert.equal(changed.snapshot.entries[0].text, 'longer')
    assert.equal((await read()).snapshot, changed.snapshot)
    invalidateSessionCache(file)
    assert.notEqual((await read()).snapshot, changed.snapshot)
    await writeFile(file, 'broken\n' + JSON.stringify({
      type: 'message', id: 'b', parentId: 'missing', message: message('user', 'tail')
    }))
    const partial = await read()
    assert.equal(partial.snapshot.historyPartial, true)
    assert.notEqual((await read()).snapshot, partial.snapshot)
  } finally {
    clearSessionCache()
    await rm(directory, { recursive: true, force: true })
  }
})

test('only the last compaction participates and deleted messages stay out', () => {
  const messages = savedContextMessages([
    { id: 'a', type: 'custom_message', content: 'removed' },
    { id: 'b', type: 'compaction', firstKeptEntryId: 'a', summary: 'old' },
    { id: 'c', type: 'compaction', firstKeptEntryId: 'a', summary: 'current' },
    { id: 'd', type: 'context_edit', targetId: 'a', replacement: null },
    { id: 'e', type: 'branch_summary', summary: 'fork' }
  ])
  assert.deepEqual(messages.map(msg => msg.summary), ['current', 'fork'])
})

test('context entries replay prompt patches and tool removal without leaking signatures, media, details or excluded commands', () => {
  const snapshot = contextSnapshot([
    message('system', 'base', {
      sections: { cwd: 'old', stale: 'delete me' }, toolsAdded: [{ name: 'gone' }]
    }),
    message('system', 'extra', {
      sections: { cwd: 'new', stale: null, tools: 'read a file' },
      toolsRemoved: [{ name: 'gone' }], toolsAdded: [{ name: 'read', parameters: { file: 'string' } }]
    }),
    message('user', 'question'),
    message('assistant', '', { content: [
      { type: 'thinking', thinking: 'hidden' },
      { type: 'toolCall', name: 'read', id: 'x', arguments: { file: 'test.ts' } }
    ] }),
    message('toolResult', '', { toolName: 'read', details: { secret: 'hidden' }, content: [
      { type: 'image', mimeType: 'image/png', data: 'hidden' },
      { type: 'text', text: 'answer' }
    ] }),
    message('bashExecution', '', { command: 'hidden', excludeFromContext: true })
  ], 'live')
  assert.deepEqual(snapshot.entries.map(row => row.category), ['system', 'cwd', 'toolGuide', 'definition', 'toolResult', 'toolCall', 'user'])
  assert.equal(snapshot.entries[0].text, 'base\n\nextra')
  assert.equal(snapshot.entries[1].text, 'new')
  assert.equal(snapshot.entries[4].images, 1)
  assert.match(snapshot.entries[5].text, /test\.ts/)
  assert.doesNotMatch(JSON.stringify(snapshot), /hidden|delete me|gone/)
})

test('message JSON uses the original ordered blocks and excludes private data and unlisted messages', () => {
  const long = 'x'.repeat(80_000) + '\u2028end'
  const messages = [
    message('system', 'private'),
    message('user', 'private', { excludeFromContext: true }),
    message('assistant', '', { model: 'fixture', content: [
      { type: 'thinking', thinking: 'readable', thinkingSignature: 'private' },
      { type: 'thinking', thinking: 'private', redacted: true },
      { type: 'text', text: 'response', textSignature: 'private' },
      { type: 'toolCall', id: 'a', name: 'read', arguments: { file: 'test' } }
    ] }),
    message('toolResult', '', { toolCallId: 'a', details: { private: true }, content: [
      { type: 'image', mimeType: 'image/png', data: 'private' },
      { type: 'text', text: long }
    ] })
  ]
  for (const source of ['live', 'saved'] as const) {
    const snapshot = contextSnapshot(messages, source)
    const records = contextMessageRecords(snapshot, messages)
    assert.deepEqual(snapshot.entries.map(e => e.messageIndex), [undefined, 3, 2, 2])
    assert.deepEqual([...records.keys()], [3, 2])
    assert.equal(records.get(2)?.model, 'fixture')
    assert.deepEqual(records.get(2)?.content, [
      { type: 'thinking', thinking: 'readable' },
      { type: 'text', text: 'response' },
      { type: 'toolCall', name: 'read', id: 'a', namespace: undefined, arguments: { file: 'test' } }
    ])
    assert.doesNotMatch(JSON.stringify([...records.values()]), /private/)
    assert.ok(snapshot.entries[1].text.length < long.length)
    assert.equal(JSON.parse(JSON.stringify(records.get(3))).content[1].text, long)
  }
})

test('the JSON disclosure is scoped to one inspector and rejects stale or changed records', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pi-context-details-'))
  const file = path.join(directory, 'session.jsonl')
  const ipc = ipcMain as unknown as {
    _reset(): void
    _invoke(channel: string, event: unknown, ...args: unknown[]): Promise<any>
  }
  const a = { sender: {} }
  const b = { sender: {} }
  const read = (event: object, id: unknown) => ipc._invoke('sessions:contextMessageJson', event, id, 0)
  ipc._reset()
  try {
    registerIpc({
      settings: { get: () => ({ externalChatFolder: directory }) },
      supervisor: {
        has: (key: string) => key === 'live',
        request: async () => ({ messages: [message('user', 'live text')] })
      }
    } as unknown as IpcContext)
    await writeFile(file, JSON.stringify({ type: 'message', id: 'a', message: message('user', 'saved text') }))
    const first = await ipc._invoke('sessions:context', a, file)
    await assert.rejects(read(b, undefined), /Invalid context row/)
    const second = await ipc._invoke('sessions:context', b, file)
    assert.notEqual(first.snapshotId, second.snapshotId)
    await assert.rejects(read(b, first.snapshotId))
    assert.equal(JSON.parse(await read(a, first.snapshotId)).content, 'saved text')
    await writeFile(file, JSON.stringify({ type: 'message', id: 'b', message: message('user', 'replacement') }))
    await assert.rejects(read(b, second.snapshotId), /changed/)
    const live = await ipc._invoke('sessions:context', a, 'live')
    await assert.rejects(read(a, first.snapshotId))
    await ipc._invoke('sessions:releaseContext', a, first.snapshotId)
    assert.equal(JSON.parse(await read(a, live.snapshotId)).content, 'live text')
    await ipc._invoke('sessions:releaseContext', a, live.snapshotId)
    await assert.rejects(read(a, live.snapshotId))
  } finally {
    ipc._reset()
    clearSessionCache()
    await rm(directory, { recursive: true, force: true })
  }
})

test('summary-only sessions:context callers (retainRecords: false) never clobber an active inspector or retain live records', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pi-context-ring-'))
  const file = path.join(directory, 'session.jsonl')
  const ipc = ipcMain as unknown as {
    _reset(): void
    _invoke(channel: string, event: unknown, ...args: unknown[]): Promise<any>
  }
  const sender = { sender: {} }
  const read = (id: unknown) => ipc._invoke('sessions:contextMessageJson', sender, id, 0)
  ipc._reset()
  try {
    registerIpc({
      settings: { get: () => ({ externalChatFolder: directory }) },
      supervisor: {
        has: (key: string) => key === 'live',
        request: async () => ({ messages: [message('user', 'live text')] })
      }
    } as unknown as IpcContext)
    await writeFile(file, JSON.stringify({ type: 'message', id: 'a', message: message('user', 'saved text') }))

    // Summary-only read before any inspector opens must not retain an inspection slot.
    const ringOnlyLive = await ipc._invoke('sessions:context', sender, 'live', { retainRecords: false })
    assert.equal(ringOnlyLive.source, 'live')
    assert.equal(ringOnlyLive.snapshotId, undefined)
    await assert.rejects(read(undefined), /Invalid context row/)

    // Inspector opens saved session and receives snapshotId.
    const panelSaved = await ipc._invoke('sessions:context', sender, file)
    assert.ok(panelSaved.snapshotId)

    // ContextRing opens on both saved and live sessions with retainRecords: false.
    const ringSaved = await ipc._invoke('sessions:context', sender, file, { retainRecords: false })
    assert.equal(ringSaved.snapshotId, undefined)
    const ringLive = await ipc._invoke('sessions:context', sender, 'live', { retainRecords: false })
    assert.equal(ringLive.snapshotId, undefined)

    // Inspector's snapshotId must remain intact and expandable.
    assert.equal(JSON.parse(await read(panelSaved.snapshotId)).content, 'saved text')

    // Same invariant when the inspector owns a live snapshot.
    const panelLive = await ipc._invoke('sessions:context', sender, 'live')
    assert.ok(panelLive.snapshotId)
    const ringSavedAfterLive = await ipc._invoke('sessions:context', sender, file, { retainRecords: false })
    assert.equal(ringSavedAfterLive.snapshotId, undefined)
    assert.equal(JSON.parse(await read(panelLive.snapshotId)).content, 'live text')
  } finally {
    ipc._reset()
    clearSessionCache()
    await rm(directory, { recursive: true, force: true })
  }
})

test('oversized rows retain their original size while the snapshot prioritizes recent messages', () => {
  const large = message('toolResult', 'a'.repeat(100_000))
  const snapshot = contextSnapshot([...Array(60).fill(large), message('user', 'recent')], 'saved')
  assert.equal(snapshot.entries[0].text, 'recent')
  assert.equal(snapshot.entries[1].chars, 100_000)
  assert.ok(snapshot.entries[1].text.length < 100_000)
  assert.equal(snapshot.partial, true)
  assert.ok(snapshot.entries.reduce((total, row) => total + row.text.length, 0) <= 3 * 1024 * 1024)
  const stats = contextStats(snapshot)
  assert.equal(stats.categories[0].count, 60)
  assert.equal(stats.categories[0].tokens, 1_500_000)
})

test('content categories and the tool view account for mixed messages without counting their bodies twice', () => {
  const snapshot = contextSnapshot([
    message('system', '', {
      sections: { preamble: 'base', rules: 'help', project_context: 'work', skills: 'test', tools: 'tools' },
      toolsAdded: [{ name: 'read' }, { name: 'mcp__notes__search' }]
    }),
    message('user', 'test'),
    message('assistant', '', { content: [
      { type: 'thinking', thinking: '1234', thinkingSignature: 'private' },
      { type: 'thinking', thinking: 'private', redacted: true },
      { type: 'text', text: 'done' },
      { type: 'toolCall', id: 'a', name: 'read', arguments: {} },
      { type: 'toolCall', id: 'b', name: 'read', arguments: {} }
    ] }),
    message('toolResult', 'body', { toolName: 'read' }),
    message('toolResult', 'fail', { toolName: 'read', isError: true }),
    message('bashExecution', '', { command: 'echo', output: 'text' }),
    message('bashExecution', '', { command: 'skip', excludeFromContext: true }),
    message('custom', 'more', { customType: 'read' }),
    message('compactionSummary', '', { summary: 'past' }),
    message('branchSummary', '', { summary: 'fork' })
  ], 'live')
  const split = { systemPrompt: 101, toolDefinitions: 98, conversationMessages: 130, source: 'request' as const }
  const stats = contextStats(snapshot, split, 329)
  const total = (group: string) => stats.categories.filter(row => row.group === group).reduce((sum, row) => sum + row.tokens, 0)
  assert.deepEqual([total('system'), total('tools'), total('messages')], [101, 98, 130])
  assert.equal(stats.unattributed, 0)
  assert.equal(stats.denominator, 329)
  const read = stats.tools.find(item => item.tool === 'read')!
  assert.equal(read.calls, 2)
  assert.equal(read.tokens, read.definition + read.input + read.output)
  assert.equal(stats.tools.find(item => item.tool === 'mcp__notes__search')?.calls, 0)
  assert.deepEqual(snapshot.entries.filter(entry => matchesContextFilter(entry, { tool: 'read' })).map(e => e.category),
    ['definition', 'toolError', 'toolResult', 'toolCall', 'toolCall'])
  assert.equal(snapshot.measures.find(row => row.category === 'assistant')?.chars, 4)
  assert.equal(snapshot.measures.find(row => row.category === 'thinking')?.chars, 4)
  assert.equal(snapshot.measures.find(row => row.category === 'toolCall')?.chars, 12)
  assert.doesNotMatch(JSON.stringify(snapshot), /private|1234|skip/)
  assert.equal(stats.categories.length, 18)
  assert.ok(stats.categories.every((row, i) => !i || stats.categories[i - 1].tokens >= row.tokens))
})

test('images retain their own weight and follow their tool without sending the data', () => {
  const snapshot = contextSnapshot([
    message('toolResult', '', { toolName: 'screen', content: [
      { type: 'image', mimeType: 'image/png', data: 'secret' },
      { type: 'image', mimeType: 'image/png', data: 'secret' },
      { type: 'text', text: 'more' }
    ] }),
    message('user', 'test')
  ], 'saved')
  const stats = contextStats(snapshot)
  assert.equal(stats.scaled, false)
  assert.equal(stats.denominator, 2402)
  assert.equal(stats.tools[0].output, 2401)
  assert.equal(stats.categories[0].category, 'image')
  assert.equal(stats.categories[0].count, 2)
  assert.equal(stats.categories[0].tokens, 2400)
  assert.equal(snapshot.entries.filter(row => matchesContextFilter(row, { category: 'image' })).length, 1)
  assert.doesNotMatch(JSON.stringify(snapshot), /secret/)
})

test('missing prompt sources remain unattributed and a partial history does not inherit the full budget', () => {
  const snapshot = contextSnapshot([message('user', 'hi')], 'saved')
  const split = { systemPrompt: 200, toolDefinitions: 100, conversationMessages: 10, source: 'request' as const }
  const stats = contextStats(snapshot, split, 310)
  assert.equal(stats.unattributed, 300)
  assert.equal(stats.categories[0].tokens, 10)
  const partial = contextStats({ ...snapshot, historyPartial: true }, split, 310)
  assert.equal(partial.denominator, 1)
  assert.equal(partial.scaled, false)
})

test('turns divide only the conversation budget and rank individual parallel results by their original sizes', () => {
  const snapshot = contextSnapshot([
    message('system', 'shared prompt', { toolsAdded: [{ name: 'read' }] }),
    message('user', 'first prompt'),
    message('assistant', '', { content: [
      { type: 'text', text: 'reading' },
      { type: 'thinking', thinking: 'never displayed' },
      { type: 'toolCall', id: 'a', name: 'read', arguments: { path: 'large.ts' } },
      { type: 'toolCall', id: 'b', name: 'read', arguments: { path: 'tiny.ts' } }
    ] }),
    message('toolResult', 'tiny', { toolCallId: 'b', toolName: 'read' }),
    message('toolResult', 'x'.repeat(90000), { toolCallId: 'a', toolName: 'read' }),
    message('user', 'a steer'),
    message('assistant', 'done'),
    message('user', 'second prompt'),
    message('assistant', 'second reply')
  ], 'live')
  const stats = contextStats(snapshot, { systemPrompt: 150, toolDefinitions: 50, conversationMessages: 10003, source: 'request' }, 10203)
  const turns = contextTurnStats(snapshot.turns, stats.messageTokens)
  assert.deepEqual(turns.map(turn => [turn.number, turn.prompt, turn.count]), [[2, 'second prompt', 2], [1, 'first prompt', 6]])
  assert.equal(turns.reduce((sum, turn) => sum + turn.tokens, 0), 10003)
  assert.equal(stats.denominator - stats.messageTokens, 200)
  for (const turn of turns) {
    const ranked = rankedTurnMessages(turn)
    assert.equal(ranked.reduce((sum, entry) => sum + entry.tokens, 0), turn.tokens)
    assert.ok(ranked.every((row, i) => !i || ranked[i - 1].tokens >= row.tokens))
  }
  const ranked = rankedTurnMessages(turns[1])
  assert.equal(ranked[0].number, 4)
  assert.equal(ranked[0].category, 'toolResult')
  assert.equal(ranked[0].target, 'large.ts')
  assert.equal(ranked[0].weight, 90000)
  assert.equal(snapshot.entries[ranked[0].entryStart].text.length, 65536)
  assert.equal(ranked.find(row => row.number === 3)?.target, 'tiny.ts')
  assert.equal(ranked.find(row => row.number === 2)?.entryCount, 3)
  assert.doesNotMatch(JSON.stringify(snapshot), /never displayed/)
})

test('retained summaries and partial prefixes are separate from numbered prompts, including goal continuations', () => {
  const snapshot = contextSnapshot(savedContextMessages([
    { id: 'a', type: 'message', message: message('user', 'compacted away') },
    { id: 'b', type: 'message', message: message('assistant', 'retained tail') },
    { id: 'c', type: 'compaction', firstKeptEntryId: 'b', summary: 'older work' },
    { id: 'd', type: 'message', message: message('user', 'keep') },
    { id: 'e', type: 'message', message: message('assistant', 'done') },
    { id: 'f', type: 'custom_message', customType: 'desktop-goal-continue', content: 'continue' },
    { id: 'g', type: 'message', message: message('assistant', 'again') }
  ]), 'saved')
  assert.deepEqual(snapshot.turns.map(turn => [turn.number, turn.count]), [[2, 2], [1, 2], [0, 2]])
  assert.equal(snapshot.turns[0].goal, true)
  assert.equal(snapshot.turns[2].messages[0].category, 'compactionSummary')
  assert.doesNotMatch(JSON.stringify(snapshot), /compacted away/)
})

test('turns attribute images, late results and reused call ids once, with no cumulative request usage', () => {
  const call = (path: string) => message('assistant', '', { content: [
    { type: 'toolCall', id: 'same', name: 'read', arguments: { path } }
  ] })
  const snapshot = contextSnapshot([
    message('user', 'one'), call('a'), message('assistant', 'done'),
    message('user', 'two'), message('toolResult', 'late', { toolCallId: 'same' }),
    call('b'), message('toolResult', '', { toolCallId: 'same', content: [
      { type: 'image', mimeType: 'image/png', data: 'never sent' }
    ] }),
    message('bashExecution', '', { excludeFromContext: true, output: 'ignored' })
  ], 'live')
  const stats = contextStats(snapshot)
  const turns = contextTurnStats(snapshot.turns, stats.messageTokens)
  const first = rankedTurnMessages(turns[1])
  const second = rankedTurnMessages(turns[0])
  assert.equal(first.find(row => row.category === 'toolResult')?.target, 'a')
  assert.equal(second[0].target, 'b')
  assert.equal(second[0].weight, 4800)
  assert.doesNotMatch(JSON.stringify(snapshot), /never sent|ignored/)
})

test('turn totals and ranking survive preview exhaustion and cap message metadata', () => {
  const snapshot = contextSnapshot([
    message('user', 'oldest'), message('toolResult', 'x'.repeat(200000)),
    ...Array(56).fill(message('assistant', 'x'.repeat(70000)))
  ], 'saved')
  const [turn] = contextTurnStats(snapshot.turns, contextStats(snapshot).messageTokens)
  assert.equal(turn.prompt, 'oldest')
  assert.equal(turn.tokens, Math.ceil((200006 + 56 * 70000) / 4))
  const [biggest] = rankedTurnMessages(turn)
  assert.equal(biggest.number, 2)
  assert.equal(biggest.entryCount, 0)
  assert.equal(biggest.incomplete, true)
  const many = contextSnapshot([message('user', 'test'), ...Array(5100).fill(message('assistant', 'abcd'))], 'saved')
  assert.equal(many.turns[0].count, 5101)
  assert.equal(many.turns[0].messages.length, 5000)
  assert.equal(many.turns[0].weight, 5101 * 4)
})
