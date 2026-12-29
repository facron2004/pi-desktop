import test from 'node:test'
import assert from 'node:assert/strict'
import { CONTEXT_BREAKDOWN_STATUS_KEY } from '@shared/types'
import { contextBreakdownExtension } from '../src/main/pi/context-breakdown'

type Handler = (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown

function installExtension() {
  const handlers = new Map<string, Handler>()
  const statuses = new Map<string, string>()
  const notifications: Array<{ text: string; level: string }> = []
  let contextTokens: number | null = null
  let model: { provider: string; id: string; contextWindow?: number } = {
    provider: 'magpie',
    id: 'trae-cn/kimi-k3.2-flash-max',
    contextWindow: 1_000_000
  }

  const ctx = {
    hasUI: true,
    get model() {
      return model
    },
    getContextUsage: () => (contextTokens === null ? undefined : { tokens: contextTokens }),
    ui: {
      setStatus: (key: string, value: string) => statuses.set(key, value),
      notify: (text: string, level: string) => notifications.push({ text, level })
    }
  }

  const api = {
    on: (name: string, handler: Handler) => handlers.set(name, handler)
  }

  const source = contextBreakdownExtension().replace('export default function registerContextBreakdown', 'return function registerContextBreakdown')
  const register = new Function(source)() as (extensionApi: typeof api) => void
  register(api)

  return {
    statuses,
    notifications,
    setModel: (next: typeof model) => { model = next },
    setContextTokens: (tokens: number | null) => { contextTokens = tokens },
    emit: (name: string, event: Record<string, unknown> = {}) => handlers.get(name)?.(event, ctx)
  }
}

function makePayload(systemText: string, messages: unknown[], tools: unknown[] = [{ name: 'read' }]) {
  return {
    system: systemText,
    tools,
    messages
  }
}

function assistantEnd(options: {
  provider?: string
  model?: string
  input: number
  cacheRead: number
  cacheWrite?: number
  output?: number
  reasoning?: number
  timestamp: number
  stopReason?: string
}) {
  return {
    message: {
      role: 'assistant',
      provider: options.provider ?? 'magpie',
      model: options.model ?? 'trae-cn/kimi-k3.2-flash-max',
      stopReason: options.stopReason ?? 'stop',
      timestamp: options.timestamp,
      usage: {
        input: options.input,
        cacheRead: options.cacheRead,
        cacheWrite: options.cacheWrite ?? 0,
        ...(options.output !== undefined ? { output: options.output } : {}),
        ...(options.reasoning !== undefined ? { reasoning: options.reasoning } : {})
      }
    }
  }
}

test('context breakdown publishes system, tool and message token estimates', () => {
  const ext = installExtension()
  ext.setContextTokens(null)
  ext.emit('before_provider_request', {
    payload: makePayload('S'.repeat(400), [{ role: 'user', content: 'U'.repeat(200) }], [{ name: 'read', desc: 'T'.repeat(100) }])
  })
  const raw = ext.statuses.get(CONTEXT_BREAKDOWN_STATUS_KEY)
  assert.ok(raw, 'expected context breakdown status to be published')
  const parsed = JSON.parse(raw) as { systemPrompt: number; toolDefinitions: number; conversationMessages: number; total: number }
  assert.equal(parsed.systemPrompt, 100)
  assert.ok(parsed.toolDefinitions > 20)
  assert.ok(parsed.conversationMessages > 40)
  assert.equal(parsed.total, parsed.systemPrompt + parsed.toolDefinitions + parsed.conversationMessages)
})

test('detects silent upstream context-window truncation once per model without false positives', () => {
  const ext = installExtension()
  ext.emit('session_start')
  const sys = 'System prompt'.repeat(100)
  const msg1 = [{ role: 'user', content: 'A'.repeat(20_000) }]
  const msg2 = [...msg1, { role: 'assistant', content: 'B'.repeat(4_000) }, { role: 'user', content: 'C'.repeat(4_000) }]
  const msg3 = [...msg2, { role: 'assistant', content: 'D'.repeat(4_000) }, { role: 'user', content: 'E'.repeat(4_000) }]

  // Turn 1: 228K prompt tokens, 96% cache read.
  ext.setContextTokens(228_000)
  ext.emit('before_provider_request', { payload: makePayload(sys, msg1) })
  ext.emit('message_end', assistantEnd({ input: 9_000, cacheRead: 219_000, timestamp: 1_000 }))
  assert.equal(ext.notifications.length, 0)

  // Turn 2 (15s later): payload grew by 8,000 visible chars, yet provider returned
  // 224K prompt tokens (< 228K) and cacheRead collapsed to 13,312 (5.9%).
  ext.setContextTokens(224_000)
  ext.emit('before_provider_request', { payload: makePayload(sys, msg2) })
  ext.emit('message_end', assistantEnd({ input: 210_688, cacheRead: 13_312, timestamp: 16_000 }))
  assert.equal(ext.notifications.length, 1)
  assert.equal(ext.notifications[0]?.level, 'warning')
  assert.match(ext.notifications[0]?.text ?? '', /~228K tokens/)
  assert.match(ext.notifications[0]?.text ?? '', /configured window: 1000K/)

  // A subsequent truncation on the same model does not spam another notification.
  ext.emit('before_provider_request', { payload: makePayload(sys, msg3) })
  ext.emit('message_end', assistantEnd({ input: 205_000, cacheRead: 13_312, timestamp: 30_000 }))
  assert.equal(ext.notifications.length, 1)
})

test('silent truncation detector ignores compression, reasoning pruning, TTL gaps, prefix changes and resets', () => {
  const sys = 'System prompt'.repeat(100)

  // 1. Client-side compression (visibleChars shrank): no warning.
  {
    const ext = installExtension()
    ext.emit('session_start')
    ext.emit('before_provider_request', { payload: makePayload(sys, [{ role: 'user', content: 'A'.repeat(30_000) }]) })
    ext.emit('message_end', assistantEnd({ input: 5_000, cacheRead: 220_000, timestamp: 1_000 }))
    ext.emit('before_provider_request', { payload: makePayload(sys, [{ role: 'user', content: 'A'.repeat(15_000) }]) })
    ext.emit('message_end', assistantEnd({ input: 150_000, cacheRead: 13_000, timestamp: 10_000 }))
    assert.equal(ext.notifications.length, 0, 'client compression must not trigger upstream truncation warning')
  }

  // 2. Finished-reasoning pruning (visibleChars grew, but totalSentChars shrank): no warning.
  {
    const ext = installExtension()
    ext.emit('session_start')
    ext.emit('before_provider_request', {
      payload: makePayload(sys, [
        { role: 'user', content: 'A'.repeat(10_000) },
        { role: 'assistant', content: 'B'.repeat(1_000), reasoning_content: 'R'.repeat(20_000) }
      ])
    })
    ext.emit('message_end', assistantEnd({ input: 5_000, cacheRead: 220_000, timestamp: 1_000 }))
    ext.emit('before_provider_request', {
      payload: makePayload(sys, [
        { role: 'user', content: 'A'.repeat(10_000) },
        { role: 'assistant', content: 'B'.repeat(1_000) },
        { role: 'user', content: 'C'.repeat(4_000) }
      ])
    })
    ext.emit('message_end', assistantEnd({ input: 190_000, cacheRead: 13_000, timestamp: 10_000 }))
    assert.equal(ext.notifications.length, 0, 'reasoning pruning must not trigger upstream truncation warning')
  }

  // 3. Long TTL gap (> 240s): no warning.
  {
    const ext = installExtension()
    ext.emit('session_start')
    const base = [{ role: 'user', content: 'A'.repeat(10_000) }]
    ext.emit('before_provider_request', { payload: makePayload(sys, base) })
    ext.emit('message_end', assistantEnd({ input: 5_000, cacheRead: 220_000, timestamp: 1_000 }))
    ext.emit('before_provider_request', { payload: makePayload(sys, [...base, { role: 'user', content: 'B'.repeat(5_000) }]) })
    ext.emit('message_end', assistantEnd({ input: 200_000, cacheRead: 13_000, timestamp: 300_000 }))
    assert.equal(ext.notifications.length, 0, 'TTL expiry over 240s must not trigger truncation warning')
  }

  // 4. System prompt or tool definition changed: no warning.
  {
    const ext = installExtension()
    ext.emit('session_start')
    const base = [{ role: 'user', content: 'A'.repeat(10_000) }]
    ext.emit('before_provider_request', { payload: makePayload(sys, base) })
    ext.emit('message_end', assistantEnd({ input: 5_000, cacheRead: 220_000, timestamp: 1_000 }))
    ext.emit('before_provider_request', { payload: makePayload(sys + ' changed', [...base, { role: 'user', content: 'B'.repeat(5_000) }]) })
    ext.emit('message_end', assistantEnd({ input: 200_000, cacheRead: 13_000, timestamp: 10_000 }))
    assert.equal(ext.notifications.length, 0, 'prefix change must not trigger truncation warning')
  }

  // 5. Small context (< 64K) or session_compact reset: no warning.
  {
    const ext = installExtension()
    ext.emit('session_start')
    const base = [{ role: 'user', content: 'A'.repeat(10_000) }]
    ext.emit('before_provider_request', { payload: makePayload(sys, base) })
    ext.emit('message_end', assistantEnd({ input: 5_000, cacheRead: 50_000, timestamp: 1_000 }))
    ext.emit('before_provider_request', { payload: makePayload(sys, [...base, { role: 'user', content: 'B'.repeat(5_000) }]) })
    ext.emit('message_end', assistantEnd({ input: 40_000, cacheRead: 5_000, timestamp: 10_000 }))
    assert.equal(ext.notifications.length, 0)

    ext.emit('before_provider_request', { payload: makePayload(sys, base) })
    ext.emit('message_end', assistantEnd({ input: 5_000, cacheRead: 220_000, timestamp: 20_000 }))
    ext.emit('session_compact')
    ext.emit('before_provider_request', { payload: makePayload(sys, [...base, { role: 'user', content: 'B'.repeat(5_000) }]) })
    ext.emit('message_end', assistantEnd({ input: 200_000, cacheRead: 13_000, timestamp: 30_000 }))
    assert.equal(ext.notifications.length, 0)
  }

  // 6. Error/aborted turns are ignored.
  {
    const ext = installExtension()
    ext.emit('session_start')
    const base = [{ role: 'user', content: 'A'.repeat(10_000) }]
    ext.emit('before_provider_request', { payload: makePayload(sys, base) })
    ext.emit('message_end', assistantEnd({ input: 5_000, cacheRead: 220_000, timestamp: 1_000 }))
    ext.emit('before_provider_request', { payload: makePayload(sys, [...base, { role: 'user', content: 'B'.repeat(5_000) }]) })
    ext.emit('message_end', assistantEnd({ input: 200_000, cacheRead: 0, timestamp: 10_000, stopReason: 'error' }))
    assert.equal(ext.notifications.length, 0)
  }
})

test('an answer stopped on the output cap warns once when reasoning ate the room, not for a plain long answer', () => {
  // The recorded shape from the real store: maxTokens 32000, stopReason
  // length, 30161 of 32000 output tokens private reasoning, 53 visible chars.
  const model = { provider: 'magpie', id: 'marvis/deepseek-v4.1-flash-external', contextWindow: 1_000_000, maxTokens: 32_000 }

  const answer = (over: Partial<Parameters<typeof assistantEnd>[0]> = {}) =>
    assistantEnd({ input: 1_000, cacheRead: 20_000, model: model.id, output: 32_000, reasoning: 30_161, timestamp: 1_000, stopReason: 'length', ...over })

  const ext = installExtension()
  ext.setModel(model)
  ext.emit('session_start')
  ext.emit('before_provider_request', { payload: makePayload('S'.repeat(400), [{ role: 'user', content: 'hi' }]) })
  ext.emit('message_end', answer())
  assert.equal(ext.notifications.length, 1, 'a cap stop with reasoning eating the room warns')
  assert.match(ext.notifications[0]!.text, /cut off at 32000 output tokens/)
  assert.equal(ext.notifications[0]!.level, 'warning')

  // The same model does not warn twice in one session.
  ext.emit('before_provider_request', { payload: makePayload('S'.repeat(400), [{ role: 'user', content: 'again' }]) })
  ext.emit('message_end', answer({ timestamp: 2_000 }))
  assert.equal(ext.notifications.length, 1, 'the warning fires once per model and session')

  // A plain long answer that hits its cap (no reasoning) is a different
  // problem and must not warn on this path.
  const plain = installExtension()
  plain.setModel(model)
  plain.emit('session_start')
  plain.emit('before_provider_request', { payload: makePayload('S'.repeat(400), [{ role: 'user', content: 'hi' }]) })
  plain.emit('message_end', answer({ reasoning: 0 }))
  assert.equal(plain.notifications.length, 0, 'a plain long answer hitting the cap does not warn here')

  // A cap stop without a known maxTokens cannot name a number to raise.
  const unknownCap = installExtension()
  unknownCap.setModel({ provider: 'magpie', id: 'some/unknown-cap', contextWindow: 1_000_000 })
  unknownCap.emit('session_start')
  unknownCap.emit('before_provider_request', { payload: makePayload('S'.repeat(400), [{ role: 'user', content: 'hi' }]) })
  unknownCap.emit('message_end', assistantEnd({ input: 1_000, cacheRead: 20_000, model: 'some/unknown-cap', output: 9_000, reasoning: 8_000, timestamp: 1_000, stopReason: 'length' }))
  assert.equal(unknownCap.notifications.length, 0)
})

test('cache_warming_decision warms large active streaming runs for Flash and unpriced models, never when idle', () => {
  const ext = installExtension()

  // Active run (continuationProbability === 1) with unpriced model (0/0) and >= 24K context -> warm.
  ext.setContextTokens(48_000)
  assert.deepEqual(
    ext.emit('cache_warming_decision', {
      action: 'stop',
      continuationProbability: 1,
      warmCost: 0,
      missCost: 0
    }),
    { action: 'warm' }
  )

  // Active run with low-cost Flash model ($0.002 warm <= $0.014 miss) -> warm.
  assert.deepEqual(
    ext.emit('cache_warming_decision', {
      action: 'stop',
      continuationProbability: 1,
      warmCost: 0.002,
      missCost: 0.014
    }),
    { action: 'warm' }
  )

  // Idle run (continuationProbability < 1) -> never override.
  assert.equal(
    ext.emit('cache_warming_decision', {
      action: 'stop',
      continuationProbability: 0.5,
      warmCost: 0,
      missCost: 0
    }),
    undefined
  )

  // Already decided to warm -> no override needed.
  assert.equal(
    ext.emit('cache_warming_decision', {
      action: 'warm',
      continuationProbability: 1,
      warmCost: 0.01,
      missCost: 0.1
    }),
    undefined
  )

  // Uneconomical warm (warmCost > missCost) -> never override.
  assert.equal(
    ext.emit('cache_warming_decision', {
      action: 'stop',
      continuationProbability: 1,
      warmCost: 0.05,
      missCost: 0.02
    }),
    undefined
  )

  // Small context (< 24K) -> never warm.
  ext.setContextTokens(16_000)
  assert.equal(
    ext.emit('cache_warming_decision', {
      action: 'stop',
      continuationProbability: 1,
      warmCost: 0,
      missCost: 0
    }),
    undefined
  )
})
