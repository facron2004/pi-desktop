import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PiRuntime } from '../src/main/pi/runtime'
import { test } from 'node:test'
import { app, ipcMain } from 'electron'
import { bridgeRuntime, registerIpc, type IpcContext } from '../src/main/ipc'
import type { PiEvent, RuntimeEvent, RuntimeQueueEvent } from '../src/shared/types'

interface MockSentMessage {
  channel: string
  payload: any
  timestamp: number
}

function unwrapRuntimeEvents(sent: MockSentMessage[]): RuntimeEvent[] {
  return sent
    .filter((s) => s.channel === 'runtime:event')
    .flatMap((s) => (Array.isArray(s.payload) ? s.payload : [s.payload]))
}

const flushBatch = () => new Promise<void>((resolve) => setTimeout(resolve, 35))

class MockBrowserWindow extends EventEmitter {
  isDestroyedVal = false
  contentsDestroyedVal = false
  sent: MockSentMessage[] = []

  isDestroyed(): boolean {
    return this.isDestroyedVal
  }

  isFocused(): boolean {
    return true
  }

  get webContents() {
    return {
      isDestroyed: () => this.contentsDestroyedVal,
      send: (channel: string, payload: any) => {
        this.sent.push({
          channel,
          payload: JSON.parse(JSON.stringify(payload)),
          timestamp: performance.now()
        })
      }
    }
  }
}

function createTestContext(window: MockBrowserWindow, supervisor: EventEmitter): IpcContext {
  return {
    supervisor: supervisor as any,
    settings: {
      getCached: () => ({ desktopNotifications: false })
    } as any,
    getWindow: () => window as any,
    terminals: {} as any,
    memory: new EventEmitter() as any,
    remote: {} as any,
    remoteReady: Promise.resolve(),
    scheduledTasks: new EventEmitter() as any
  }
}

function inlineRequest(context: IpcContext) {
  const original = ipcMain.handle
  let request: Parameters<typeof ipcMain.handle>[1] | undefined
  try {
    ipcMain.handle = (channel, handler) => {
      if (channel === 'runtime:request') request = handler
    }
    registerIpc(context)
  } finally {
    ipcMain.handle = original
  }
  assert.ok(request)
  bridgeRuntime(context)
  return (owner: string, id: string, command: string) =>
    request!({} as Electron.IpcMainInvokeEvent, 'bash', { id, command }, undefined, undefined, owner)
}

test('bundled Pi delivers every inline output byte before its RPC reply', {
  skip: process.env.PI_DESKTOP_AUDIT_BASH !== '1'
}, async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'pi-inline-audit-'))
  const previousAgent = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = cwd
  t.mock.method(app, 'getPath', () => cwd)
  const runtime = new PiRuntime({ getSessionDir: () => path.join(cwd, 'sessions') })
  const window = new MockBrowserWindow()
  const supervisor = new EventEmitter()
  Object.assign(supervisor, {
    request: (_key: string, type: string, payload: Record<string, unknown>) => runtime.request(type, payload)
  })
  const request = inlineRequest(createTestContext(window, supervisor))
  const id = 'inline-bash-audit'
  const chunks: string[] = []
  runtime.on('event', (event) => {
    if (event.type !== 'bash_execution_update') return
    chunks.push(event.delta)
    supervisor.emit('event', { ownerId: 'draft:audit', event })
  })
  try {
    const started = await runtime.start({ cwd })
    assert.ok(started.ok, started.error)
    const result = await request('draft:audit', id, 'for ((i=0;i<20000;i++)); do echo "line-$i"; done')
    assert.equal(result.exitCode, 0)
    const events = unwrapRuntimeEvents(window.sent)
    t.diagnostic(`CLI chunks ${chunks.length}, IPC sends ${window.sent.length}`)
    assert.ok(events.every(({ event }) => event.id === id))
    const expected = Array.from({ length: 20000 }, (_, i) => 'line-' + i + '\n').join('')
    assert.equal(chunks.join('') === expected, true, 'CLI output differs from generated lines')
    assert.equal(events.map(({ event }) => event.delta).join('') === expected, true, 'IPC output differs at reply')
    await flushBatch()
    assert.equal(unwrapRuntimeEvents(window.sent).length, events.length)
  } finally {
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previousAgent
    await runtime.stop()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('inline command bursts batch across ticks without crossing commands or owners', async () => {
  const window = new MockBrowserWindow()
  const supervisor = new EventEmitter()
  bridgeRuntime(createTestContext(window, supervisor))
  const send = (ownerId: string, id: string, delta: string) =>
    supervisor.emit('event', { ownerId, event: { type: 'bash_execution_update', id, delta } })
  for (let i = 0; i < 1024; i++) send('a', 'inline-bash-1', 'x')
  send('b', 'inline-bash-1', 'other')
  send('a', 'inline-bash-2', 'second')
  send('a', 'inline-bash-1', 'end')
  assert.equal(window.sent.length, 0)
  await Promise.resolve()
  assert.equal(window.sent.length, 0)
  await flushBatch()
  assert.equal(window.sent.length, 2)
  assert.deepEqual(unwrapRuntimeEvents(window.sent).map(({ ownerId, event }) =>
    [ownerId, event.id, event.delta]), [
    ['a', 'inline-bash-1', 'x'.repeat(1024)],
    ['a', 'inline-bash-2', 'second'],
    ['a', 'inline-bash-1', 'end'],
    ['b', 'inline-bash-1', 'other']
  ])
  send('a', 'inline-bash-1', 'before')
  send('a', 'terminal-1', 'terminal')
  assert.equal(window.sent.length, 4)
  await Promise.resolve()
  assert.equal(window.sent.length, 4)
})

test('inline RPC success and failure flush only the command owner before returning', async () => {
  const window = new MockBrowserWindow()
  const supervisor = new EventEmitter()
  const send = (ownerId: string, id: string) =>
    supervisor.emit('event', { ownerId, event: { type: 'bash_execution_update', id, delta: 'x' } })
  Object.assign(supervisor, {
    request: async (_key: string, _type: string, { id, command }: { id: string; command: string }) => {
      send('saved', id)
      if (command === 'fail') throw new Error('command failed')
    }
  })
  const request = inlineRequest(createTestContext(window, supervisor))
  send('other', 'inline-bash-other')
  await request('draft', 'inline-bash-a', 'ok')
  assert.equal(window.sent.length, 1)
  await assert.rejects(request('draft', 'inline-bash-b', 'fail'), /command failed/)
  assert.deepEqual(unwrapRuntimeEvents(window.sent).map(({ event }) => event.id), ['inline-bash-a', 'inline-bash-b'])
  await flushBatch()
  assert.equal(window.sent.length, 3)
})

test('the first nonempty text delta bypasses batching across rekey and later deltas still merge', async () => {
  const window = new MockBrowserWindow()
  const supervisor = new EventEmitter()
  bridgeRuntime(createTestContext(window, supervisor))
  const send = (ownerId: string, type: string, delta?: string) => supervisor.emit('event', {
    ownerId, event: { type: 'message_update', assistantMessageEvent: { type, delta, contentIndex: 0 } }
  })
  const texts = () => unwrapRuntimeEvents(window.sent)
    .map(({ event }) => (event.assistantMessageEvent as { delta?: string })?.delta)
    .filter(Boolean)
  send('draft:1', 'text_start')
  send('draft:1', 'text_delta', '')
  supervisor.emit('rekey', { from: 'draft:1', to: 'file' })
  send('other', 'text_delta', 'other')
  send('file', 'text_delta', 'first')
  send('file', 'text_delta', 'sec')
  send('file', 'text_delta', 'ond')
  assert.deepEqual(texts(), ['first'])
  await flushBatch()
  assert.deepEqual(texts(), ['first', 'other', 'second'])
  send('file', 'text_start')
  send('file', 'text_delta', 'third')
  assert.equal(texts().at(-1), 'third')
})

test('IPC: multi-session interleaved streaming token coalescing across distinct sessions', async () => {
  const window = new MockBrowserWindow()
  const supervisor = new EventEmitter()
  bridgeRuntime(createTestContext(window, supervisor))

  // Dispatch 9 deltas interleaved round-robin across 3 sessions
  const sessions = ['session-A', 'session-B', 'session-C']
  const tokens = ['T1 ', 'T2 ', 'T3']

  for (const token of tokens) {
    for (const session of sessions) {
      supervisor.emit('event', {
        ownerId: session,
        event: {
          type: 'message_update',
          assistantMessageEvent: {
            type: 'text_delta',
            contentIndex: 0,
            delta: `${session}:${token}`
          }
        } as PiEvent
      })
    }
  }

  // Await 8ms batch flush timer
  await flushBatch()

  const rawDeliveries = window.sent.filter((s) => s.channel === 'runtime:event')
  const deliveries = unwrapRuntimeEvents(window.sent)

  // Under per-owner coalescing, exactly 3 single-event deliveries should occur (1 per session)
  assert.equal(
    rawDeliveries.length,
    3,
    `Expected 3 coalesced deliveries for 3 sessions, got ${rawDeliveries.length}`
  )

  for (const session of sessions) {
    const event = deliveries.find((d) => d.ownerId === session)
    assert.ok(event, `Delivery for ${session} must be present`)
    const expectedText = `${session}:T1 ${session}:T2 ${session}:T3`
    assert.equal(
      (event.event as any).assistantMessageEvent.delta,
      expectedText,
      `Text for ${session} should match concatenated tokens`
    )
  }
})

test('IPC: coalesced thinking deltas keep the latest redaction snapshot', async () => {
  const window = new MockBrowserWindow()
  const supervisor = new EventEmitter()
  bridgeRuntime(createTestContext(window, supervisor))

  for (const redacted of [false, true]) {
    const thinking = redacted ? 'Redacted' : 'Before'
    const partial = { role: 'assistant', content: [{ type: 'thinking', thinking, redacted }] }
    supervisor.emit('event', {
      ownerId: 'session-thinking',
      event: {
        type: 'message_update',
        message: partial,
        assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: thinking, partial }
      }
    })
  }

  await flushBatch()
  const deliveries = unwrapRuntimeEvents(window.sent)
  assert.equal(deliveries.length, 1)
  const payload = deliveries[0].event.assistantMessageEvent as { delta: string; partial: { content: { redacted: boolean }[] } }
  assert.equal(payload.delta, 'BeforeRedacted')
  assert.equal(payload.partial.content[0].redacted, true)
})

test('IPC: synchronous flush ahead of structural events guarantees zero event-order inversion and preserves other sessions', async () => {
  const window = new MockBrowserWindow()
  const supervisor = new EventEmitter()
  bridgeRuntime(createTestContext(window, supervisor))

  supervisor.emit('event', {
    ownerId: 'session-A',
    event: {
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Finished work.' }
    } as PiEvent
  })

  supervisor.emit('event', {
    ownerId: 'session-B',
    event: {
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Still thinking...' }
    } as PiEvent
  })

  // Session A emits structural agent_settled immediately without awaiting batch timer
  supervisor.emit('event', {
    ownerId: 'session-A',
    event: {
      type: 'agent_settled',
      aborted: false
    } as PiEvent
  })

  // Selective per-owner flush: Session A flushed synchronously; Session B stays buffered until timer
  const syncEvents = unwrapRuntimeEvents(window.sent)
  assert.deepEqual(
    syncEvents.map((e) => `${e.ownerId}:${e.event.type}`),
    ['session-A:message_update', 'session-A:agent_settled'],
    'Only session-A deltas must flush synchronously ahead of session-A structural event'
  )

  await flushBatch()

  const deliveries = unwrapRuntimeEvents(window.sent)

  const settledIndex = deliveries.findIndex(
    (d) => d.ownerId === 'session-A' && d.event.type === 'agent_settled'
  )
  const aTextIndex = deliveries.findIndex(
    (d) => d.ownerId === 'session-A' && d.event.type === 'message_update'
  )
  const bTextIndex = deliveries.findIndex(
    (d) => d.ownerId === 'session-B' && d.event.type === 'message_update'
  )

  assert.ok(aTextIndex >= 0, 'Session A text delta must be delivered')
  assert.ok(settledIndex >= 0, 'Session A agent_settled must be delivered')
  assert.ok(bTextIndex > settledIndex, 'Session B delta should arrive later on batch timer')
  assert.ok(
    aTextIndex < settledIndex,
    `Text delta (index ${aTextIndex}) must precede agent_settled (index ${settledIndex})`
  )
})

test('IPC: tool_execution_update replaces earlier snapshots in-place with multi-session isolation', async () => {
  const window = new MockBrowserWindow()
  const supervisor = new EventEmitter()
  bridgeRuntime(createTestContext(window, supervisor))

  supervisor.emit('event', {
    ownerId: 'session-A',
    event: {
      type: 'tool_execution_update',
      toolCallId: 'call-1',
      partialResult: 'A step 1'
    } as PiEvent
  })
  supervisor.emit('event', {
    ownerId: 'session-B',
    event: {
      type: 'tool_execution_update',
      toolCallId: 'call-1',
      partialResult: 'B step 1'
    } as PiEvent
  })
  supervisor.emit('event', {
    ownerId: 'session-A',
    event: {
      type: 'tool_execution_update',
      toolCallId: 'call-1',
      partialResult: 'A step 2 (final)'
    } as PiEvent
  })
  supervisor.emit('event', {
    ownerId: 'session-B',
    event: {
      type: 'tool_execution_update',
      toolCallId: 'call-1',
      partialResult: 'B step 2 (final)'
    } as PiEvent
  })

  await flushBatch()

  const deliveries = unwrapRuntimeEvents(window.sent).filter(
    (e) => e.event.type === 'tool_execution_update'
  )

  assert.equal(deliveries.length, 2, 'Earlier tool updates must be replaced in-place')

  const aUpdate = deliveries.find((d) => d.ownerId === 'session-A')
  const bUpdate = deliveries.find((d) => d.ownerId === 'session-B')

  assert.equal((aUpdate?.event as any).partialResult, 'A step 2 (final)')
  assert.equal((bUpdate?.event as any).partialResult, 'B step 2 (final)')
})

test('IPC: stream coalescing does not mutate input event objects in-place', async () => {
  const window = new MockBrowserWindow()
  const supervisor = new EventEmitter()
  bridgeRuntime(createTestContext(window, supervisor))

  const inputEvent1: PiEvent = {
    type: 'message_update',
    assistantMessageEvent: {
      type: 'text_delta',
      contentIndex: 0,
      delta: 'Initial '
    }
  } as any

  const inputEvent2: PiEvent = {
    type: 'message_update',
    assistantMessageEvent: {
      type: 'text_delta',
      contentIndex: 0,
      delta: 'Appended'
    }
  } as any

  supervisor.emit('event', {
    ownerId: 'session-immutability',
    event: inputEvent1
  })
  supervisor.emit('event', {
    ownerId: 'session-immutability',
    event: inputEvent2
  })

  await flushBatch()

  // The original objects passed in must not have been mutated
  const sub1 = (inputEvent1 as any).assistantMessageEvent
  const sub2 = (inputEvent2 as any).assistantMessageEvent
  assert.equal(sub1.delta, 'Initial ', 'Original inputEvent1 must remain untouched')
  assert.equal(sub2.delta, 'Appended', 'Original inputEvent2 must remain untouched')

  const deliveries = unwrapRuntimeEvents(window.sent)
  assert.equal(deliveries.length, 1)
  assert.equal(
    (deliveries[0].event as any).assistantMessageEvent.delta,
    'Initial Appended',
    'Delivered event must contain the coalesced text'
  )
})

test('IPC: intra-session transition separation strictly preserves ordering between thinking and text in a batch', async () => {
  const window = new MockBrowserWindow()
  const supervisor = new EventEmitter()
  bridgeRuntime(createTestContext(window, supervisor))

  // In the same session: thinking_delta followed by text_delta
  supervisor.emit('event', {
    ownerId: 'session-transition',
    event: {
      type: 'message_update',
      assistantMessageEvent: {
        type: 'thinking_delta',
        contentIndex: 0,
        delta: 'thought'
      }
    } as PiEvent
  })

  supervisor.emit('event', {
    ownerId: 'session-transition',
    event: {
      type: 'message_update',
      assistantMessageEvent: {
        type: 'text_delta',
        contentIndex: 0,
        delta: 'answer'
      }
    } as PiEvent
  })

  await flushBatch()

  const rawDeliveries = window.sent.filter((s) => s.channel === 'runtime:event')
  assert.equal(rawDeliveries.length, 1, 'Incompatible items within one owner window arrive in one batch IPC')
  assert.ok(Array.isArray(rawDeliveries[0].payload), 'Batch with >1 item is sent as RuntimeEvent[]')

  const deliveries = unwrapRuntimeEvents(window.sent).filter(
    (e) => e.ownerId === 'session-transition'
  )

  // Must not coalesce thinking_delta and text_delta together; must deliver both in strict order
  assert.equal(deliveries.length, 2, 'Incompatible event types for the same session must remain separate')
  assert.equal((deliveries[0].event as any).assistantMessageEvent.type, 'thinking_delta')
  assert.equal((deliveries[1].event as any).assistantMessageEvent.type, 'text_delta')
})

test('IPC: toolcall_delta coalesces per contentIndex without crossing incompatible indices', async () => {
  const window = new MockBrowserWindow()
  const supervisor = new EventEmitter()
  bridgeRuntime(createTestContext(window, supervisor))

  supervisor.emit('event', {
    ownerId: 'sess-tc',
    event: {
      type: 'message_update',
      assistantMessageEvent: { type: 'toolcall_delta', contentIndex: 0, delta: '{"cmd":' }
    } as PiEvent
  })
  supervisor.emit('event', {
    ownerId: 'sess-tc',
    event: {
      type: 'message_update',
      assistantMessageEvent: { type: 'toolcall_delta', contentIndex: 0, delta: '"ls"}' }
    } as PiEvent
  })
  supervisor.emit('event', {
    ownerId: 'sess-tc',
    event: {
      type: 'message_update',
      assistantMessageEvent: { type: 'toolcall_delta', contentIndex: 1, delta: '{}' }
    } as PiEvent
  })

  await flushBatch()

  const events = unwrapRuntimeEvents(window.sent)
  assert.equal(events.length, 2)
  assert.equal((events[0].event as any).assistantMessageEvent.contentIndex, 0)
  assert.equal((events[0].event as any).assistantMessageEvent.delta, '{"cmd":"ls"}')
  assert.equal((events[1].event as any).assistantMessageEvent.contentIndex, 1)
  assert.equal((events[1].event as any).assistantMessageEvent.delta, '{}')
})

test('IPC: runtime:queue events, batched runtime:stderr, and recreated window cleanup', async () => {
  let currentWindow = new MockBrowserWindow()
  const supervisor = new EventEmitter()
  bridgeRuntime({
    supervisor: supervisor as any,
    settings: {
      getCached: () => ({ desktopNotifications: false })
    } as any,
    getWindow: () => currentWindow as any,
    terminals: {} as any,
    memory: new EventEmitter() as any,
    remote: {} as any,
    remoteReady: Promise.resolve(),
    scheduledTasks: new EventEmitter() as any
  })

  const queuePayload: RuntimeQueueEvent = {
    ownerId: 'sess-2',
    cwd: 'E:/repo',
    queued: true,
    position: 1,
    holderOwnerId: 'sess-1',
    externalHolder: false
  }
  supervisor.emit('queued', queuePayload)

  supervisor.emit('stderr', { ownerId: 'sess-2', line: 'warn 1' })
  supervisor.emit('stderr', { ownerId: 'sess-2', line: 'warn 2' })
  supervisor.emit('rekey', { from: 'sess-2', to: 'E:/sessions/s2.jsonl', replace: true })

  assert.deepEqual(
    currentWindow.sent.map((m) => [m.channel, m.payload]),
    [
      ['runtime:queue', queuePayload],
      ['runtime:stderr', { ownerId: 'sess-2', line: 'warn 1\nwarn 2' }],
      ['runtime:rekey', { from: 'sess-2', to: 'E:/sessions/s2.jsonl', replace: true }]
    ]
  )

  // Switch to a recreated window, buffer events, and close it before timer fires.
  currentWindow.isDestroyedVal = true
  const recreated = new MockBrowserWindow()
  currentWindow = recreated

  supervisor.emit('event', {
    ownerId: 'sess-new',
    event: {
      type: 'message_delta',
      delta: 'should drop on close'
    } as PiEvent
  })
  recreated.emit('closed')
  recreated.isDestroyedVal = true

  await flushBatch()
  assert.equal(recreated.sent.length, 0, 'Closed recreated window must drop pending buffered events')
})
