import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { readSessionMessages } from '../src/main/sessions'

const fixture = path.join(process.cwd(), 'tests', 'fixtures', 'sessions', 'branch.jsonl')

test('the saved session sample restores the active branch and is not rewritten', async () => {
  const before = readFileSync(fixture)
  const messages = await readSessionMessages(fixture)
  assert.equal(messages[0]?.entryId, 'm1')
  assert.deepEqual(
    messages.map((message) => message.content),
    ['hello', 'hi']
  )
  assert.deepEqual(readFileSync(fixture), before)
})

test('a run-start marker reaches the projection, so a prompt after a tool result stays a prompt', async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { RUN_START_CUSTOM_TYPE } = await import('@shared/types')
  const { itemsFromMessages } = await import('../src/renderer/src/lib/thread')
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-session-run-start-'))
  const file = path.join(dir, 'session.jsonl')
  const at = 1_760_000_000_000
  const entries = [
    { type: 'session', version: 3, id: 'run-start', timestamp: new Date(at).toISOString(), cwd: process.cwd() },
    {
      type: 'message', id: 'm1', parentId: null, timestamp: new Date(at).toISOString(),
      message: { role: 'user', content: [{ type: 'text', text: 'goal' }], timestamp: at }
    },
    {
      type: 'message', id: 'm2', parentId: 'm1', timestamp: new Date(at + 1000).toISOString(),
      message: {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'call-1', name: 'desktop_goal_finish', arguments: {} }],
        timestamp: at + 1000
      }
    },
    {
      type: 'message', id: 'm3', parentId: 'm2', timestamp: new Date(at + 2000).toISOString(),
      message: {
        role: 'toolResult', toolCallId: 'call-1', toolName: 'desktop_goal_finish',
        content: [{ type: 'text', text: 'done' }], isError: false, timestamp: at + 2000
      }
    },
    {
      type: 'custom', id: 'm4', parentId: 'm3', timestamp: new Date(at + 3000).toISOString(),
      customType: RUN_START_CUSTOM_TYPE, data: { at: at + 3000 }
    },
    {
      type: 'message', id: 'm5', parentId: 'm4', timestamp: new Date(at + 60_000).toISOString(),
      message: { role: 'user', content: [{ type: 'text', text: 'next prompt' }], timestamp: at + 60_000 }
    },
    {
      type: 'message', id: 'm6', parentId: 'm5', timestamp: new Date(at + 61_000).toISOString(),
      message: { role: 'assistant', content: [{ type: 'text', text: 'next answer' }], timestamp: at + 61_000 }
    }
  ]
  try {
    writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n')
    const messages = await readSessionMessages(file)
    const marker = messages.findIndex(
      (message) => (message as { role?: string }).role === 'custom' &&
        (message as { customType?: string }).customType === RUN_START_CUSTOM_TYPE
    )
    assert.ok(marker > 0, 'the marker is part of the projection')
    assert.equal(messages[marker - 1]?.role, 'toolResult')
    assert.equal(messages[marker + 1]?.role, 'user')

    const users = itemsFromMessages(messages as never).filter((item) => item.kind === 'user')
    assert.equal(users.length, 2)
    assert.equal(users[1]?.kind === 'user' ? users[1].steering : 'missing', undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
